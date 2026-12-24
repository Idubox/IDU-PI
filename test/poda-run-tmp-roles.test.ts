import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { buildWorkerSpawnEnv } from "../src/runner.js";
import { cleanupRunTmp, gitBashTmpMatches, prepareRunTmp, runTmpDirFor, runTmpRoot, STALE_RUN_TMP_MS, sweepStaleRunTmp } from "../src/run-tmp.js";
import { callDelegateTool, isCodeFile, namedSlotsFromEnv, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { recursiveDeleteWarnings } from "../src/poda/terminal/delete-warning.js";
import { namedAgentSlots } from "../src/poda/terminal/conversation.js";
import { writeIduDoMcpConfig, idupiOrchestratorPort } from "../src/poda/terminal/orchestrator.js";
import { opencodeCleanConfig } from "../src/poda/terminal/clean-clis.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";

const RUN = "IDU-20261221120000-work-1-abcd";

function removeTree(path: string): void {
	let info;
	try {
		info = lstatSync(path);
	} catch {
		return;
	}
	if (info.isSymbolicLink()) {
		try {
			unlinkSync(path);
		} catch {
			try {
				rmdirSync(path);
			} catch {
				// best effort in test cleanup
			}
		}
		return;
	}
	if (info.isDirectory()) {
		for (const entry of readdirSync(path)) removeTree(join(path, entry));
		try {
			rmdirSync(path);
		} catch {
			// best effort in test cleanup
		}
		return;
	}
	try {
		unlinkSync(path);
	} catch {
		// best effort in test cleanup
	}
}

function temp(t: TestContext, prefix = "poda-run-tmp-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => removeTree(dir));
	return dir;
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "design-2", harness: "antigravity", model: "m", effort: null, role: "Diseño", canWrite: true },
	{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "opencode", model: "m", effort: null, role: "Exploración", canWrite: false },
];

function fakePort(calls: { slot: string; text?: string; contextFiles?: readonly string[] }[], reply: Partial<PodaAgentReply> = {}, onSend?: (params: { slot: string; text: string; contextFiles?: readonly string[] }) => void): PodaAgentPort {
	return {
		list: () => AGENTS,
		send: (params): PodaAgentCall => {
			calls.push({ slot: params.slot, text: params.text, contextFiles: params.contextFiles });
			onSend?.(params);
			return {
				cancel: () => {},
				done: Promise.resolve({
					ok: true,
					text: "hecho",
					slot: params.slot,
					harness: "opencode",
					model: "m",
					sessionId: null,
					durationMs: 1000,
					tokens: null,
					notes: [],
					...reply,
				}),
			};
		},
	};
}

test("run-tmp: each run gets its own folder and TEMP/TMP/TMPDIR without duplicate case keys", (t) => {
	const home = temp(t);
	const prepared = prepareRunTmp(RUN, home);
	assert.equal(prepared.dir, join(runTmpRoot(home), RUN));
	assert.ok(prepared.dir && existsSync(prepared.dir));
	assert.equal(prepareRunTmp("../escape", home).dir, null);
	assert.equal(runTmpDirFor("../escape", home), null);

	const env = buildWorkerSpawnEnv(
		{ harness: "pi", args: [], env: { Temp: "old-1", temp: "old-2", TMP: "old-3", tmpdir: "old-4", KEEP: "yes" } },
		{ TMP: "base-tmp", PATH: "p" },
		undefined,
		home,
		prepared.dir,
	);
	assert.deepEqual([env.TEMP, env.TMP, env.TMPDIR], [prepared.dir, prepared.dir, prepared.dir]);
	assert.deepEqual(Object.keys(env).filter((key) => /^(temp|tmp|tmpdir)$/i.test(key)).sort(), ["TEMP", "TMP", "TMPDIR"]);
	assert.equal(env.KEEP, "yes");

	// If the folder cannot be created the run keeps the normal environment.
	const brokenHome = temp(t);
	mkdirSync(join(brokenHome, "runtime"), { recursive: true });
	writeFileSync(join(brokenHome, "runtime", "run-tmp"), "not a folder");
	const failed = prepareRunTmp(RUN, brokenHome);
	assert.equal(failed.dir, null);
	assert.ok(failed.error);
	const normal = buildWorkerSpawnEnv({ harness: "pi", args: [], env: {} }, { TEMP: "C:/normal-temp" }, undefined, brokenHome, failed.dir);
	assert.equal(normal.TEMP, "C:/normal-temp");
});

test("run-tmp: Git Bash /tmp check is real, and /tmp counts as own only when cygpath points to the run folder", (t) => {
	const home = temp(t);
	const dir = prepareRunTmp(RUN, home).dir!;
	const matches = gitBashTmpMatches(dir);
	const log = JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "rm -rf /tmp/src" } });
	const warnings = recursiveDeleteWarnings(log, home, RUN, home);
	assert.equal(warnings.length, matches ? 0 : 1);
	const inside = JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: `rm -rf ${dir}/src` } });
	assert.deepEqual(recursiveDeleteWarnings(inside, home, RUN, home), []);
});

test("run-tmp: cleanup removes only the exact run folder, removes junctions without their target, and sweep removes stale folders", (t) => {
	const home = temp(t);
	const dir = prepareRunTmp(RUN, home).dir!;
	mkdirSync(join(dir, "nested"));
	writeFileSync(join(dir, "nested", "a.txt"), "x");
	const target = join(home, "target");
	mkdirSync(target);
	writeFileSync(join(target, "keep.txt"), "keep");
	const link = join(dir, "link-to-target");
	if (process.platform === "win32") symlinkSync(target, link, "junction");
	else symlinkSync(target, link, "dir");

	assert.equal(cleanupRunTmp(RUN, home), true);
	assert.equal(existsSync(dir), false);
	assert.equal(existsSync(join(target, "keep.txt")), true);

	const invalid = join(runTmpRoot(home), "not-a-run");
	mkdirSync(invalid, { recursive: true });
	writeFileSync(join(invalid, "keep"), "1");
	assert.equal(cleanupRunTmp("not-a-run", home), false);
	assert.equal(cleanupRunTmp("../target", home), false);
	assert.ok(existsSync(join(invalid, "keep")));
	assert.ok(existsSync(target));

	const linkRunId = "IDU-20261221120001-design-2-abcd";
	const linkPath = join(runTmpRoot(home), linkRunId);
	if (process.platform === "win32") symlinkSync(target, linkPath, "junction");
	else symlinkSync(target, linkPath, "dir");
	assert.equal(cleanupRunTmp(linkRunId, home), true);
	assert.equal(existsSync(linkPath), false);
	assert.equal(existsSync(join(target, "keep.txt")), true);

	const oldId = "IDU-20260101000000-work-1-old1";
	const freshId = "IDU-20261221120002-work-1-new1";
	const oldDir = prepareRunTmp(oldId, home).dir!;
	const freshDir = prepareRunTmp(freshId, home).dir!;
	const old = new Date(Date.now() - STALE_RUN_TMP_MS - 60_000);
	utimesSync(oldDir, old, old);
	assert.equal(sweepStaleRunTmp({ home }), 1);
	assert.equal(existsSync(oldDir), false);
	assert.equal(existsSync(freshDir), true);
});

test("run-tmp: sweep keeps an old folder whose run record is still active", (t) => {
	const home = temp(t);
	const activeId = "IDU-20260101000000-work-1-live";
	const activeDir = prepareRunTmp(activeId, home).dir!;
	const old = new Date(Date.now() - STALE_RUN_TMP_MS - 60_000);
	utimesSync(activeDir, old, old);
	mkdirSync(join(home, "sessions"), { recursive: true });
	const recordPath = join(home, "sessions", `${activeId}.json`);
	writeFileSync(recordPath, JSON.stringify({ runId: activeId, status: "running", runnerPid: process.pid, pid: process.pid }));
	assert.equal(sweepStaleRunTmp({ home }), 0);
	assert.equal(existsSync(activeDir), true, "an active run keeps its temporary folder");
	writeFileSync(recordPath, JSON.stringify({ runId: activeId, status: "completed", runnerPid: process.pid, pid: process.pid }));
	assert.equal(sweepStaleRunTmp({ home }), 1);
	assert.equal(existsSync(activeDir), false);
});

test("idu_do: warns with a shortened command when a recursive delete targets outside the project and the run temp folder", async (t) => {
	const home = temp(t);
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
	});
	const project = temp(t);
	const runDir = prepareRunTmp(RUN, home).dir!;
	const log = temp(t, "poda-log-");
	const logPath = join(log, "run.log");
	// Outside whatever Git Bash says of /tmp, which depends on the machine.
	const longCommand = `rm -rf ${join(home, "y".repeat(220))}`;
	writeFileSync(
		logPath,
		[
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: `rm -rf ${runDir}/ok` } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: `rm -rf ${join(project, "dist")}` } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: longCommand } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: `rm -rf /tmp/${"x".repeat(12)}` } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "powershell", args: { command: `Remove-Item -Recurse -Force ${join(home, "elsewhere")}` } }),
			JSON.stringify({ type: "tool_execution_start", toolName: "cmd", args: { command: `rd /s /q ${join(home, "elsewhere2")}` } }),
		].join("\n"),
	);
	const calls: { slot: string }[] = [];
	const result = await callDelegateTool(
		{ need: "limpia", agent: "explore-1" },
		{ port: fakePort(calls, { runId: RUN, logPath }), workingDir: project, clean: false },
	);
	const said = result.content[0]!.text;
	assert.equal(result.isError, undefined, "it only warns");
	assert.match(said, /Aviso: borrado recursivo fuera del proyecto y de su carpeta temporal:/);
	assert.ok(!said.includes(`${runDir}/ok`), "the run temp folder is its own");
	assert.ok(!said.includes(join(project, "dist")), "the project is its own");
	// Only its end: with a long temp folder the middle of the path is cut, and what is deleted still has to be told.
	assert.match(said, /Remove-Item -Recurse -Force .*[\\/]elsewhere$/m);
	assert.match(said, /rd \/s \/q .*[\\/]elsewhere2$/m);
	assert.match(said, /rm -rf .*…y+$/m, "the end of a long command stays");
	assert.ok(said.includes("…"), "the long command is shortened");
	assert.ok(!said.includes(longCommand), "the whole long command is not copied");
	const tmpWarning = said.includes(`/tmp/${"x".repeat(10)}`);
	assert.equal(tmpWarning, !gitBashTmpMatches(runDir), "/tmp counts as own only when the Git Bash check was positive");
});

test("idu_do: a writing role other than work is refused for code files unless the user named that exact slot", async (t) => {
	const project = temp(t);
	const calls: { slot: string }[] = [];
	const options: DelegateToolOptions = { port: fakePort(calls), workingDir: project, clean: false };
	for (const agent of ["design-2", "design"]) {
		const result = await callDelegateTool({ need: "haz", agent, files: ["src/a.ts"] }, options);
		assert.equal(result.isError, true);
		assert.match(result.content[0]!.text, /no es para código, usa work-\*/);
	}
	assert.equal(calls.length, 0, "nothing was started");
	for (const file of ["a.css", "a.svg", "a.html", "a.md", "img.png"]) {
		assert.equal((await callDelegateTool({ need: "haz", agent: "design-2", files: [file] }, options)).isError, undefined, file);
	}
	assert.equal((await callDelegateTool({ need: "haz", agent: "work-1", files: ["a.ts"] }, options)).isError, undefined);
	calls.length = 0;
	const allowed = await callDelegateTool({ need: "haz", agent: "design-2", files: ["a.ts"] }, { ...options, namedSlots: ["design-2"] });
	assert.equal(allowed.isError, undefined);
	assert.equal(calls[0]!.slot, "design-2");
	assert.equal(isCodeFile("src/a.ts"), true);
	assert.equal(isCodeFile("a.css"), false);
	assert.deepEqual(namedAgentSlots("usa @design-2", ["design-2", "work-1"]), ["design-2"]);
	assert.deepEqual(namedAgentSlots("design-20", ["design-2", "design-20"]), ["design-20"]);
});

test("roles: named slots travel by environment to idu_do and every orchestrator CLI, never as message text", async (t) => {
	const dir = temp(t);
	const config = JSON.parse(readFileSync(writeIduDoMcpConfig(dir, { namedSlots: ["design-2"] }), "utf8")) as { mcpServers: Record<string, { env: Record<string, string> }> };
	assert.equal(config.mcpServers["idu-pi"]!.env.PODA_DO_NAMED_SLOTS, "design-2");
	const previous = process.env.PODA_DO_NAMED_SLOTS;
	process.env.PODA_DO_NAMED_SLOTS = "design-2, Work-1";
	try {
		assert.deepEqual(namedSlotsFromEnv(process.env), ["design-2", "work-1"]);
	} finally {
		if (previous === undefined) delete process.env.PODA_DO_NAMED_SLOTS;
		else process.env.PODA_DO_NAMED_SLOTS = previous;
	}

	const prepared = opencodeCleanConfig({ serverPath: "server.js", policy: { PODA_DO_NAMED_SLOTS: "design-2" }, nodePath: process.execPath, cwdRoot: join(dir, "cwd-root") });
	try {
		const file = join(prepared.env.XDG_CONFIG_HOME, "opencode", "opencode.json");
		const written = JSON.parse(readFileSync(file, "utf8")) as { mcp: Record<string, { environment: Record<string, string> }> };
		assert.equal(written.mcp["idu-pi"]!.environment.PODA_DO_NAMED_SLOTS, "design-2");
	} finally {
		prepared.cleanup();
	}

	const home = temp(t);
	const oldHome = process.env.IDU_HOME;
	const oldScenario = process.env.FAKE_SCENARIO;
	process.env.IDU_HOME = home;
	process.env.FAKE_SCENARIO = "ok";
	t.after(() => {
		for (const [name, value] of [["IDU_HOME", oldHome], ["FAKE_SCENARIO", oldScenario]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const fakeOpencode = join(process.cwd(), "test", "poda-terminal-fake-opencode.mjs");
	const port = idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: [fakeOpencode, ...args] }) });
	const reply = await port.send({
		config: { cli: "opencode", profile: "principal", model: "commandcode/deepseek/deepseek-v4.1-flash", effort: "auto" },
		text: "usa @design-2 para esto",
		sessionId: null,
		workingDir: dir,
		onActivity: () => {},
		namedSlots: ["design-2"],
		terminalId: "ab",
		turnId: "9",
	}).done;
	assert.equal(reply.ok, true, reply.text);
	const seen = JSON.parse(reply.text) as { env: Record<string, string> };
	assert.equal(seen.env.PODA_DO_NAMED_SLOTS, "design-2");
	assert.ok(!Object.values(seen.env).some((value) => value.includes("usa @design-2")), "the message text is never sent as a slot list");
});

function gitRepo(t: TestContext, files: Record<string, string>): string | null {
	const repo = temp(t);
	const git = (args: string[]) => spawnSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
	if (git(["init"]).status !== 0) return null;
	for (const [path, content] of Object.entries(files)) {
		const full = join(repo, path);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content);
	}
	if (Object.keys(files).length > 0) {
		git(["add", "."]);
		if (git(["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-m", "init"]).status !== 0) return null;
	}
	return repo;
}

test("idu_do: warns when a writing run removes files, declarations or tests, and stays quiet otherwise", async (t) => {
	const repo = gitRepo(t, {
		"src/a.ts": "export function foo() { return 1; }\nexport const bar = 2;\n",
		"test/a.test.ts": 'test("x", () => {});\n',
		"src/old.ts": "export const gone = 1;\n",
	});
	if (!repo) return;
	const calls: { slot: string }[] = [];
	const result = await callDelegateTool(
		{ need: "limpia", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => {
				writeFileSync(join(repo, "src", "a.ts"), "export const bar = 2;\n");
				writeFileSync(join(repo, "test", "a.test.ts"), 'it("y", () => {});\n');
				unlinkSync(join(repo, "src", "old.ts"));
			}),
			workingDir: repo,
			clean: false,
		},
	);
	const said = result.content[0]!.text;
	assert.equal(result.isError, undefined, said);
	assert.match(said, /Aviso: work-1 quitó cosas que existían:/);
	assert.match(said, /foo \(src\/a\.ts\)/);
	assert.match(said, /prueba "x" \(test\/a\.test\.ts\)/);
	assert.match(said, /src\/old\.ts/);
	assert.match(said, /Comprueba que se pidió\./);

	const quietRepo = gitRepo(t, { "src/a.ts": "export function keep() {}\n" });
	if (!quietRepo) return;
	const quiet = await callDelegateTool(
		{ need: "añade", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => writeFileSync(join(quietRepo, "src", "a.ts"), "export function keep() {}\nexport const added = 1;\n")),
			workingDir: quietRepo,
			clean: false,
		},
	);
	assert.doesNotMatch(quiet.content[0]!.text, /quitó cosas/);

	const readerRepo = gitRepo(t, { "src/a.ts": "export function keep() {}\n" });
	if (!readerRepo) return;
	const reader = await callDelegateTool(
		{ need: "mira", agent: "explore-1" },
		{
			port: fakePort(calls, {}, () => unlinkSync(join(readerRepo, "src", "a.ts"))),
			workingDir: readerRepo,
			clean: false,
		},
	);
	assert.doesNotMatch(reader.content[0]!.text, /quitó cosas/, "a run that does not write gets no removal warning");
});

test("idu_do: removal warning uses names captured at the start for dirty files and redacts and bounds them", async (t) => {
	const repo = gitRepo(t, { "src/a.ts": "export const keep = 1;\n" });
	if (!repo) return;
	writeFileSync(join(repo, "src", "a.ts"), "export const keep = 1;\nexport const d0 = 0;\nexport const d1 = 1;\nexport const d2 = 2;\nexport const d3 = 3;\n");
	mkdirSync(join(repo, "test"), { recursive: true });
	writeFileSync(join(repo, "test", "secret.test.ts"), 'test("API_KEY=supersecreto123456789", () => {});\n');
	writeFileSync(join(repo, "zzz.ts"), "export const e0 = 0;\nexport const e1 = 1;\nexport const e2 = 2;\n");
	const calls: { slot: string }[] = [];
	const result = await callDelegateTool(
		{ need: "limpia", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => {
				writeFileSync(join(repo, "src", "a.ts"), "export const keep = 1;\n");
				writeFileSync(join(repo, "test", "secret.test.ts"), "");
				writeFileSync(join(repo, "zzz.ts"), "");
			}),
			workingDir: repo,
			clean: false,
		},
	);
	const said = result.content[0]!.text;
	assert.match(said, /Aviso: work-1 quitó cosas que existían:/);
	assert.match(said, /d0/);
	assert.match(said, /prueba ".*(?:REDACTED|\*\*\*)/);
	assert.equal(said.includes("supersecreto123456789"), false, "the secret is redacted");
	assert.match(said, /\(\+2\)/);
});

test("idu_do: removal warning ignores names moved to another changed file and notes overlap", async (t) => {
	const repo = gitRepo(t, {
		"src/a.ts": "export function foo() {}\n",
		"test/a.test.ts": 'test("x", () => {});\n',
	});
	if (!repo) return;
	const calls: { slot: string }[] = [];
	const moved = await callDelegateTool(
		{ need: "mueve", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => {
				writeFileSync(join(repo, "src", "a.ts"), "export const other = 1;\n");
				writeFileSync(join(repo, "src", "b.ts"), "export function foo() {}\n");
				writeFileSync(join(repo, "test", "a.test.ts"), "");
				writeFileSync(join(repo, "test", "b.test.ts"), 'it("x", () => {});\n');
			}),
			workingDir: repo,
			clean: false,
		},
	);
	assert.doesNotMatch(moved.content[0]!.text, /quitó cosas/);

	const overlapRepo = gitRepo(t, { "src/old.ts": "export const old = 1;\n" });
	if (!overlapRepo) return;
	const overlap = await callDelegateTool(
		{ need: "borra", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => unlinkSync(join(overlapRepo, "src", "old.ts"))),
			workingDir: overlapRepo,
			clean: false,
			writing: { count: 1 },
		},
	);
	const said = overlap.content[0]!.text;
	assert.match(said, /quitó cosas que existían/);
	assert.match(said, /puede ser de otro agente/i);
});

test("roles: a non-work writer that changes code files gets a warning line, while work does not", async (t) => {
	const repo = temp(t);
	const init = spawnSync("git", ["init"], { cwd: repo, encoding: "utf8", windowsHide: true });
	if (init.status !== 0) return;
	const calls: { slot: string }[] = [];
	const design = await callDelegateTool(
		{ need: "haz", agent: "design-2" },
		{
			port: fakePort(calls, {}, () => {
				mkdirSync(join(repo, "src"), { recursive: true });
				writeFileSync(join(repo, "src", "new.ts"), "export const x = 1;\n");
			}),
			workingDir: repo,
			clean: false,
		},
	);
	assert.match(design.content[0]!.text, /Aviso: design-2 no es work y cambió archivos de código: src\/new\.ts/);

	const repo2 = temp(t);
	const init2 = spawnSync("git", ["init"], { cwd: repo2, encoding: "utf8", windowsHide: true });
	assert.equal(init2.status, 0);
	const work = await callDelegateTool(
		{ need: "haz", agent: "work-1" },
		{
			port: fakePort(calls, {}, () => writeFileSync(join(repo2, "w.ts"), "x")),
			workingDir: repo2,
			clean: false,
		},
	);
	assert.doesNotMatch(work.content[0]!.text, /no es work/);
});
