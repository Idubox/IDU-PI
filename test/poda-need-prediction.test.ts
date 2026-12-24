import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { needWords } from "../src/poda/terminal/armario.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, stopAllRuns, type ArmarioStore } from "../src/poda/terminal/delegate-server.js";
import { needHash, wordHashes, type PodaDelegationLedger, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { attributeDefects } from "../src/poda/terminal/learning.js";
import { allowedPaths, forbiddenReason } from "../src/poda/terminal/manos.js";
import { predictFiles, type GitRunner } from "../src/poda/terminal/need-prediction.js";

interface Repo {
	readonly dir: string;
	readonly write: (path: string, content: string) => void;
	readonly commit: (message?: string) => void;
}

function repo(t: TestContext): Repo {
	const dir = mkdtempSync(join(tmpdir(), "poda-need-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir, stdio: "ignore", windowsHide: true });
	git("init");
	const write = (path: string, content: string): void => {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	};
	return {
		dir,
		write,
		commit: (message = "init") => {
			git("add", "-A");
			git("commit", "--no-verify", "-m", message);
		},
	};
}

function ledgerOf(records: PodaDelegationRecord[]): PodaDelegationLedger {
	return { record: (entry) => void records.push(entry), history: () => records };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "pi", model: "m", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "explore-1", harness: "pi", model: "m", effort: null, role: "Exploración", canWrite: false },
];

function portOf(sent: { readonly text: string; readonly files?: readonly string[] }[] = [], options: { readonly offer?: string[]; readonly skills?: string[] } = {}): PodaAgentPort {
	return {
		list: () => AGENTS,
		...(options.offer ? { offer: () => options.offer! } : {}),
		...(options.skills ? { skills: () => options.skills! } : {}),
		send: ({ slot, text, contextFiles }): PodaAgentCall => {
			sent.push({ text, ...(contextFiles ? { files: contextFiles } : {}) });
			const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: "pi", model: "m", sessionId: "s", durationMs: 10, tokens: null, notes: [] };
			return { cancel: () => {}, done: Promise.resolve(reply) };
		},
	};
}

function storeOf(): ArmarioStore {
	return { history: () => [], record: () => {}, readLog: () => "" };
}

const resultText = (result: Awaited<ReturnType<typeof callDelegateTool>>): string => result.content[0]!.text;

test("need prediction: named file, declared symbol with its line, and deterministic order", async (t) => {
	const box = repo(t);
	box.write("src/calc.ts", "// math\n\nexport function computeTotal(items: number[]): number {\n\treturn items.length;\n}\n");
	box.write("src/other.ts", "export const nothing = 1;\n");
	box.write("README.md", "# Demo\n");
	box.commit();

	const named = await predictFiles({ workingDir: box.dir, need: "mira src/calc.ts por favor" });
	assert.equal(named[0]!.path, "src/calc.ts");
	assert.equal(named[0]!.reason, "named in the need");
	assert.equal(named[0]!.strong, true);

	const declared = await predictFiles({ workingDir: box.dir, need: "cambia computeTotal en el cálculo" });
	const calc = declared.find((file) => file.path === "src/calc.ts");
	assert.ok(calc, "the file that declares the symbol is predicted");
	assert.equal(calc.line, 3, "the declaration line is the one shown");
	assert.match(calc.reason, /declares "computeTotal"/);
	assert.equal(calc.strong, true);

	const again = await predictFiles({ workingDir: box.dir, need: "cambia computeTotal en el cálculo" });
	assert.deepEqual(again.map((file) => file.path), declared.map((file) => file.path), "the order is deterministic");
});

test("need prediction: a Spanish need is resolved to English code through earlier delegations", async (t) => {
	const box = repo(t);
	box.write("src/word-wrap.ts", "export function wrapWords(text: string) { return text; }\n");
	box.write("src/unrelated.ts", "export const other = 1;\n");
	box.commit();
	const earlier = "arregla el corte de palabras en el editor del chat";
	const record: PodaDelegationRecord = {
		v: 1,
		at: new Date().toISOString(),
		kind: "run",
		parent: "poda-terminal:s:1",
		asked: "work-1",
		slot: "work-1",
		words: wordHashes(needWords(earlier)),
		needHash: needHash(earlier),
		files: 0,
		labels: [],
		runId: "r1",
		changed: ["src/word-wrap.ts"],
		exclusive: true,
		wrote: true,
		ok: true,
	};
	const predicted = await predictFiles({ workingDir: box.dir, need: earlier, history: [record] });
	assert.equal(predicted[0]!.path, "src/word-wrap.ts");
	assert.match(predicted[0]!.reason, /history/);
	// A non-exclusive run teaches nothing. The general Spanish-English word table still finds word-wrap lexically,
	// so what must not appear is the history signal (or any history boost).
	const ignored = await predictFiles({ workingDir: box.dir, need: earlier, history: [{ ...record, exclusive: false }] });
	const lexical = ignored.find((file) => file.path === "src/word-wrap.ts");
	assert.equal(lexical?.reason.includes("history") ?? false, false);
	if (lexical) assert.ok(lexical.score < predicted[0]!.score);
});

test("need prediction: a frequent term does not hide a rare one later in path order", async (t) => {
	const box = repo(t);
	const frequent = Array.from({ length: 4_200 }, (_, index) => `// common filler line ${index}`).join("\n");
	box.write("src/a-frequent.ts", `${frequent}\n`);
	box.write("src/z-rare.ts", "export const zebrakiwi = 1;\n");
	box.commit();
	const predicted = await predictFiles({ workingDir: box.dir, need: "common zebrakiwi" });
	assert.equal(predicted[0]?.path, "src/z-rare.ts", "the rare term in the later path is counted, not cut behind 4,000 frequent lines");
	assert.match(predicted[0]!.reason, /zebrakiwi|matches/);
});

test("need prediction: docs below code for a code need, first for a documentation need", async (t) => {
	const box = repo(t);
	box.write("src/widget.ts", "export function parseWidget() { return 1; }\n");
	box.write("docs/widget-guide.md", "# Widget guide\n\nHow the widget is documented.\n");
	box.commit();
	const code = await predictFiles({ workingDir: box.dir, need: "arregla el bug de parseWidget en el código" });
	assert.equal(code[0]?.path, "src/widget.ts");
	const docs = await predictFiles({ workingDir: box.dir, need: "documenta el widget en la documentación" });
	assert.equal(docs[0]?.path, "docs/widget-guide.md");
});

test("need prediction: one weak common word declared or present is not strong", async (t) => {
	const box = repo(t);
	for (let index = 0; index < 6; index++) {
		box.write(`src/rows-${index}.ts`, index === 0 ? "export function rows() { return []; }\n" : "export const rowValue = 1; // rows\n");
	}
	box.commit();
	const predicted = await predictFiles({ workingDir: box.dir, need: "revisa rows" });
	const declared = predicted.find((file) => file.path === "src/rows-0.ts");
	assert.ok(declared, "the declaring file is still predicted");
	assert.equal(predicted.some((file) => file.strong), false, "a common word is not strong enough for an agent hint");
});

test("need prediction: the time bound is respected with a slow git", async (t) => {
	const box = repo(t);
	box.write("alpha.ts", "export const alpha = 1;\n");
	const silent: GitRunner = (_dir, args, timeoutMs) => {
		if (args.includes("ls-files")) return Promise.resolve({ ok: true, stdout: "alpha.ts\0" });
		return new Promise((resolve) => {
			const timer = setTimeout(() => resolve({ ok: false, stdout: "" }), timeoutMs + 5_000);
			timer.unref?.();
		});
	};
	const started = Date.now();
	const predicted = await predictFiles({ workingDir: box.dir, need: "arregla alpha", timeoutMs: 120, runGit: silent });
	const elapsed = Date.now() - started;
	assert.ok(Array.isArray(predicted));
	assert.ok(elapsed < 2_500, `prediction returned within the bound and not after the slow git (${elapsed}ms)`);
});

test("need prediction: the words go in one search, escaped, after -e and before --", async (t) => {
	const box = repo(t);
	box.write("alpha.ts", "export const alpha = 1;\n");
	box.write("beta.ts", "export const beta = 1;\n");
	const calls: string[][] = [];
	const recording: GitRunner = (_dir, args) => {
		calls.push([...args]);
		if (args.includes("ls-files")) return Promise.resolve({ ok: true, stdout: "alpha.ts\0beta.ts\0" });
		return Promise.resolve({ ok: false, stdout: "" });
	};
	await predictFiles({ workingDir: box.dir, need: "alpha beta --gamma c++extra(x", runGit: recording });
	assert.equal(calls.length, 4, "the list, the history, the lines and one search, however many words there are");
	const greps = calls.filter((args) => args.includes("grep"));
	for (const args of greps) assert.equal(args[args.length - 1], "--", "every grep ends with the -- separator");
	const searches = greps.filter((args) => args.includes("-i"));
	assert.equal(searches.length, 1);
	const search = searches[0]!;
	assert.equal(search.filter((arg) => arg === "-e").length, 1);
	const pattern = search[search.indexOf("-e") + 1]!;
	assert.equal(search.indexOf("-e") + 2, search.length - 1, "nothing of the need goes outside the value of -e");
	assert.match(pattern, /^\(.*\)$/, "no need word becomes an option");
	assert.match(pattern, /[(|]alpha[|)]/);
	assert.match(pattern, /[(|]beta[|)]/);
	assert.doesNotThrow(() => new RegExp(pattern), "what has a meaning in a pattern is escaped");
});

const plainGit: GitRunner = (dir, args) =>
	new Promise((resolve) => execFile("git", ["-C", dir, ...args], { encoding: "utf8", windowsHide: true }, (error, stdout) => resolve({ ok: !error, stdout })));

test("need prediction: when the lines do not fit, counting each word gives the same answer", async (t) => {
	const box = repo(t);
	box.write("src/quota.ts", "// quota: reads the quota\nexport function readQuota() { return 1; }\nconst quotaLimit = readQuota();\n");
	box.write("src/runner.ts", "import { readQuota } from './quota.js';\r\nexport class Runner { limit = readQuota(); }\r\n");
	box.write("src/mañana.ts", "export const runner = 'Quota';\n");
	box.write("docs/quota.md", "# Quota\n\nThe runner asks for it.\n");
	box.write("src/none.ts", "export const nothing = 1;\n");
	box.commit();
	box.write("src/new-runner.ts", "export interface NewRunner { quota: number }\n");
	const need = "el runner no lee readQuota ni NewRunner";
	const once = await predictFiles({ workingDir: box.dir, need, runGit: plainGit });
	let asked = 0;
	const each = await predictFiles({
		workingDir: box.dir,
		need,
		runGit: (dir, args, timeoutMs, maxBuffer) => {
			asked++;
			const whole = args.includes("-n") && args.includes("-i") && !args.some((arg) => arg.includes("interface"));
			return whole ? Promise.resolve({ ok: false, stdout: "src/none.ts:1:quota cut in the mid" }) : plainGit(dir, args, timeoutMs, maxBuffer);
		},
	});
	assert.ok(asked > 5, "each word was counted apart");
	assert.ok(once.length >= 4);
	assert.ok(once.some((file) => file.path === "src/new-runner.ts"), "a file that is not committed yet is found too");
	assert.deepEqual(each, once);
});

test("need prediction: the paths that may be edited are the same as asking for each one", (t) => {
	const box = repo(t);
	const outside = mkdtempSync(join(tmpdir(), "poda-need-out-"));
	t.after(() => rmSync(outside, { recursive: true, force: true }));
	writeFileSync(join(outside, "a.ts"), "");
	for (const path of ["a.ts", "src/a.ts", "src/deep/b.ts", "src/id_rsa", ".env", "src/.env.local", ".github/workflows/x.yml", ".github/x.md", "dist/a.js", "hooks/x.sh", ".hidden/x.ts", "pnpm-lock.yaml", "src/a~1.ts", ".claude/x.md"]) box.write(path, "x");
	symlinkSync(outside, join(box.dir, "linked"), "junction");
	symlinkSync(join(box.dir, ".claude"), join(box.dir, "src", "inner"), "junction");
	const paths = ["a.ts", "src/a.ts", "SRC/A.ts", "src/deep/b.ts", "src/deep/gone.ts", "gone/x.ts", "src/id_rsa", ".env", "src/.env.local", ".github/workflows/x.yml", ".github/x.md", "dist/a.js", "hooks/x.sh", ".hidden/x.ts", "pnpm-lock.yaml", "src/a~1.ts", "linked/a.ts", "src/inner/x.md", "src/deep", "../x.ts", "src/a.ts."];
	const one = paths.filter((path) => forbiddenReason(box.dir, join(box.dir, path)) === null);
	assert.deepEqual(allowedPaths(box.dir, paths), one);
	assert.ok(one.includes("src/a.ts") && one.includes("src/deep/b.ts"));
	assert.equal(one.includes("linked/a.ts") || one.includes("src/inner/x.md"), false, "a folder that is a link does not open another place");
	// Nothing is remembered from one call to the next.
	rmSync(join(box.dir, "src", "deep"), { recursive: true });
	symlinkSync(outside, join(box.dir, "src", "deep"), "junction");
	writeFileSync(join(outside, "b.ts"), "");
	assert.equal(allowedPaths(box.dir, ["src/deep/b.ts"]).length, 0);
	assert.deepEqual(allowedPaths(box.dir, paths, () => false), [], "it stops when the time is over");
});

test("need without agent: compact prediction, next files on the same need, remaining tools and then nothing left", async (t) => {
	const box = repo(t);
	for (let n = 0; n < 9; n++) box.write(`src/file${n}.ts`, `export function sharedNeedle${n}() { return ${n}; }\n`);
	box.commit();
	const records: PodaDelegationRecord[] = [];
	const options = { port: portOf([], { offer: ["engram", "codegraph"], skills: ["release", "notes"] }), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(records) };
	const first = resultText(await callDelegateTool({ need: "cambia sharedNeedle" }, options));
	const filesOf = (text: string): string[] => [...text.matchAll(/^ {2}([^\s:]+):(\d+) — /gm)].map((match) => match[1]!);
	const firstFiles = filesOf(first);
	assert.equal(firstFiles.length, 6);
	assert.match(first, /^Files:\n {2}src\/file\d\.ts:\d+ — /m);
	assert.match(first, /^Tools: none predicted\.$/m);
	assert.match(first, /same `need` again for more/);
	assert.doesNotMatch(first, /Agents \(slot, CLI, model/, "the full agent table stays for the call with neither");
	const predicts = () => records.filter((record) => record.kind === "direct" && record.direct === "predict");
	assert.deepEqual(predicts().map((record) => record.predicted), [firstFiles], "only the first 6 files really shown are recorded");

	const second = resultText(await callDelegateTool({ need: "cambia sharedNeedle" }, options));
	const secondFiles = filesOf(second);
	assert.equal(secondFiles.length, 3);
	assert.equal(secondFiles.some((path) => firstFiles.includes(path)), false, "the same need gives the next files, not repeated");
	assert.match(second, /Tools: servers codegraph, engram; skills notes, release/);
	assert.deepEqual(predicts().map((record) => record.predicted), [firstFiles, secondFiles], "the next files are a new record when shown");

	const third = resultText(await callDelegateTool({ need: "cambia sharedNeedle" }, options));
	assert.equal(filesOf(third).length, 0);
	assert.match(third, /Nothing more is predicted for this need/);
	assert.match(third, /explore agent/);
	assert.equal(predicts().length, 2, "showing no more files records no more predictions");
});

test("need without agent: codegraph is named for a code need when the project has .codegraph", async (t) => {
	const box = repo(t);
	mkdirSync(join(box.dir, ".codegraph"), { recursive: true });
	box.write("src/app.ts", "export function app() {}\n");
	box.commit();
	const options = { port: portOf([], { offer: ["codegraph"], skills: [] }), workingDir: box.dir, clean: true, armario: storeOf() };
	const text = resultText(await callDelegateTool({ need: "arregla el bug en src/app.ts" }, options));
	assert.match(text, /server codegraph \(armario \{"server":"codegraph"\}\)/);
});

test("need prediction: without git it returns nothing and never throws", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-no-git-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	assert.deepEqual(await predictFiles({ workingDir: dir, need: "cambia a" }), []);
});

test("need prediction: secrets, hidden folders, lockfiles and build output are never listed", async (t) => {
	const box = repo(t);
	box.write("src/note.ts", "export const NEEDLE = 1;\n");
	box.write(".env", "NEEDLE=secret\n");
	box.write(".env.local", "NEEDLE=secret\n");
	box.write("keys/id_rsa", "NEEDLE\n");
	box.write("pnpm-lock.yaml", "NEEDLE\n");
	box.write("dist/out.js", "NEEDLE\n");
	box.write("node_modules/pkg/a.js", "NEEDLE\n");
	box.write(".hidden/secret.ts", "NEEDLE\n");
	box.write("secret.pem", "NEEDLE\n");
	box.commit();
	const predicted = await predictFiles({ workingDir: box.dir, need: "NEEDLE en el proyecto" });
	assert.deepEqual(predicted.map((file) => file.path), ["src/note.ts"]);
});

test("need prediction: a malicious need is only data to git, never a shell command or an option", async (t) => {
	const box = repo(t);
	box.write("src/note.ts", "export const safe = 1;\n");
	box.commit();
	const need = "--output=owned $(echo x > pwned.txt) `echo y > pwned2.txt` src/note.ts";
	const predicted = await predictFiles({ workingDir: box.dir, need });
	assert.ok(predicted.some((file) => file.path === "src/note.ts"));
	assert.equal(existsSync(join(box.dir, "pwned.txt")), false);
	assert.equal(existsSync(join(box.dir, "pwned2.txt")), false);
	assert.equal(existsSync(join(box.dir, "owned")), false);
	await assert.doesNotReject(() => predictFiles({ workingDir: box.dir, need: "--output=owned $(echo x) `echo y` --" }));
});

const FAKE_SERVER = `
const fs = require("node:fs");
if (process.env.PID_FILE) fs.writeFileSync(process.env.PID_FILE, String(process.pid));
let buffer = "";
process.stdin.setEncoding("utf8");
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	let at;
	while ((at = buffer.indexOf("\\n")) >= 0) {
		const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
		if (!line.trim()) continue;
		const m = JSON.parse(line);
		if (m.method === "initialize") send({ id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
		else if (m.method === "tools/list") send({ id: m.id, result: { tools: [
			{ name: "echo", description: "Says it back", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
			{ name: "wipe", description: "Deletes", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
			{ name: "plain", description: "Unknown", inputSchema: { type: "object" } },
			{ name: "hang", description: "Never answers", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
		] } });
		else if (m.method === "tools/call" && m.params.name === "hang") {}
		else if (m.method === "tools/call") send({ id: m.id, result: { content: [{ type: "text", text: "echo:" + (m.params.arguments.text ?? "") }] } });
	}
});
process.stdin.on("end", () => process.exit(0));
`;

function waitFor(check: () => boolean, ms: number): Promise<boolean> {
	return new Promise((resolve) => {
		const until = Date.now() + ms;
		const tick = (): void => {
			if (check()) return resolve(true);
			if (Date.now() >= until) return resolve(false);
			setTimeout(tick, 25);
		};
		tick();
	});
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("armario property: read-only use of a server and skill, refusals, redaction, cut and closed at the end", async (t) => {
	const box = repo(t);
	const root = mkdtempSync(join(tmpdir(), "poda-armario-orch-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const iduHome = join(root, "idu");
	mkdirSync(join(home, ".pi", "agent"), { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	const script = join(root, "fake-mcp.cjs");
	const pidFile = join(root, "server.pid");
	writeFileSync(script, FAKE_SERVER);
	writeFileSync(join(home, ".pi", "agent", "mcp.json"), JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [script], env: { PID_FILE: pidFile } } } }));
	box.write("AGENTS.md", "Lee primero.\n");
	mkdirSync(join(box.dir, ".agents", "skills", "release"), { recursive: true });
	writeFileSync(join(box.dir, ".agents", "skills", "release", "SKILL.md"), "---\nname: release\ndescription: Release steps\n---\nTag it.");
	const oldEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, IDU_HOME: process.env.IDU_HOME };
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.env.IDU_HOME = iduHome;
	t.after(() => {
		for (const [key, value] of Object.entries(oldEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	const records: PodaDelegationRecord[] = [];
	const options = { port: portOf([], { offer: ["fake"], skills: ["release"] }), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(records) };

	const echo = await callDelegateTool({ armario: { server: "fake", tool: "echo", arguments: { text: "hola" } } }, options);
	assert.equal(echo.isError, undefined);
	assert.equal(resultText(echo), "echo:hola");
	assert.ok(records.some((record) => record.kind === "direct" && record.direct === "armario" && record.asked === "fake:echo" && record.ok === true));
	assert.equal(existsSync(pidFile), true, "the server was started");

	const secret = await callDelegateTool({ armario: { server: "fake", tool: "echo", arguments: { text: "API_KEY=supersecreto123456789" } } }, options);
	assert.equal(resultText(secret).includes("supersecreto123456789"), false, "results are redacted");
	const huge = "x".repeat(25_000);
	const cut = await callDelegateTool({ armario: { server: "fake", tool: "echo", arguments: { text: huge } } }, options);
	assert.ok(resultText(cut).length <= 20_000, "results are cut to 20,000 characters");

	const wipe = await callDelegateTool({ armario: { server: "fake", tool: "wipe" } }, options);
	assert.equal(wipe.isError, true);
	const plain = await callDelegateTool({ armario: { server: "fake", tool: "plain" } }, options);
	assert.equal(plain.isError, true);
	assert.match(resultText(plain), /does not say it only reads/);
	assert.ok(records.some((record) => record.direct === "armario" && record.asked === "fake:wipe" && record.ok === false));

	const skill = await callDelegateTool({ armario: { skill: "release" } }, options);
	assert.match(resultText(skill), /Tag it\./);
	assert.ok(records.some((record) => record.direct === "armario" && record.asked === "skill:release" && record.ok === true));

	const combined = await callDelegateTool({ armario: { skill: "release" }, need: "x" }, options);
	assert.equal(combined.isError, true);
	const unclean = await callDelegateTool({ armario: { skill: "release" } }, { ...options, clean: false });
	assert.equal(unclean.isError, true);

	// An abort of a hanging tool answers at once, stops its server and leaves nothing behind.
	const abort = new AbortController();
	const hanging = callDelegateTool({ armario: { server: "fake", tool: "hang" } }, options, { signal: abort.signal });
	await new Promise((resolve) => setTimeout(resolve, 150));
	const before = Date.now();
	abort.abort();
	const cancelled = await hanging;
	assert.equal(cancelled.isError, true);
	assert.match(resultText(cancelled), /Cancelled/);
	assert.ok(Date.now() - before < 5_000, "the aborted call does not hang");
	const pid = Number(readFileSync(pidFile, "utf8"));
	await waitFor(() => !alive(pid), 10_000);

	await stopAllRuns(options);
	assert.equal(await waitFor(() => !alive(pid), 10_000), true, "the broker closes its server when the turn ends");
});

test("agents get one short guess only when the evidence is strong and no files were given", async (t) => {
	const box = repo(t);
	box.write("src/special.ts", "export function unicornMagic() { return 1; }\n");
	box.write("jirafa-notes.md", "notas sueltas\n");
	box.commit();

	// Strong: a declared symbol.
	const strongSent: { text: string }[] = [];
	const strongRecords: PodaDelegationRecord[] = [];
	const strongNeed = "cambia unicornMagic";
	const strong = await callDelegateTool({ need: strongNeed, agent: "work-1" }, { port: portOf(strongSent), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(strongRecords) });
	assert.equal(strong.isError, undefined);
	assert.match(strongSent[0]!.text, /^cambia unicornMagic\n\nPODA's guess of where to look \(it may be wrong\): src\/special\.ts$/);
	const runRecord = strongRecords.find((record) => record.kind === "run")!;
	assert.equal(runRecord.needHash, needHash(strongNeed));
	assert.deepEqual(runRecord.words, wordHashes(needWords(strongNeed)));
	assert.ok(strongRecords.some((record) => record.kind === "direct" && record.direct === "predict" && (record.predicted ?? []).includes("src/special.ts")));

	// Weak: only one file-name term matches.
	const weakSent: { text: string }[] = [];
	await callDelegateTool({ need: "revisa jirafa", agent: "work-1" }, { port: portOf(weakSent), workingDir: box.dir, clean: true, armario: storeOf() });
	assert.equal(weakSent[0]!.text, "revisa jirafa", "weak evidence adds nothing");

	// Files given: no guess and no prediction.
	const filesSent: { text: string }[] = [];
	const filesRecords: PodaDelegationRecord[] = [];
	await callDelegateTool({ need: "cambia unicornMagic", agent: "work-1", files: ["src/special.ts"] }, { port: portOf(filesSent), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(filesRecords) });
	assert.equal(filesSent[0]!.text, "cambia unicornMagic");
	assert.equal(filesRecords.some((record) => record.kind === "direct" && record.direct === "predict"), false);
});

test("prediction records: predict, the first hit in the turn for look, edit or files, and no blame on them", async (t) => {
	const box = repo(t);
	box.write("src/a.ts", "export const a = 1;\n");
	box.write("src/b.ts", "export const b = 1;\n");
	box.write("src/c.ts", "export const c = 1;\n");
	box.commit();
	const records: PodaDelegationRecord[] = [];
	const sent: { text: string }[] = [];
	const options = { port: portOf(sent), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(records), manos: true };

	await callDelegateTool({ need: "mira src/a.ts" }, options);
	await callDelegateTool({ look: "src/a.ts" }, options);
	await callDelegateTool({ look: "src/a.ts", }, options);
	assert.equal(records.filter((record) => record.direct === "hit" && record.file === "src/a.ts").length, 1, "a hit is recorded once per turn");
	assert.ok(records.some((record) => record.kind === "direct" && record.direct === "predict" && (record.predicted ?? []).includes("src/a.ts")));

	await callDelegateTool({ need: "mira src/b.ts" }, options);
	const edited = await callDelegateTool({ action: "edit", edit: { file: "src/b.ts", old: "1", new: "2" } }, options);
	assert.equal(edited.isError, undefined, resultText(edited));
	assert.equal(records.filter((record) => record.direct === "hit" && record.file === "src/b.ts").length, 1);
	const hit = records.find((record) => record.direct === "hit" && record.file === "src/b.ts")!;
	assert.equal(hit.changed, undefined, "a hit is not an edit");

	await callDelegateTool({ need: "mira src/c.ts" }, options);
	await callDelegateTool({ need: "cambia algo", agent: "work-1", files: ["src/c.ts"] }, options);
	assert.equal(records.filter((record) => record.direct === "hit" && record.file === "src/c.ts").length, 1);
	assert.equal(records.some((record) => record.direct === "hit" && record.changed !== undefined), false);

	const now = Date.now();
	const parent = "poda-terminal:s:1";
	const fakePredict: PodaDelegationRecord = {
		v: 1,
		at: new Date(now - 1_000).toISOString(),
		kind: "direct",
		direct: "predict",
		parent,
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		ok: true,
		predicted: ["src/a.ts"],
		file: "src/a.ts",
		changed: ["src/a.ts"],
		wrote: true,
	};
	const blamed = attributeDefects([fakePredict], parent, now, "revisa", "High: bug in src/a.ts", false);
	assert.equal(blamed.orchestrator, 0, "prediction, hit and armario records are never counted as edits");
});

test("prediction records: only files really shown can be hits, and an aborted prediction is not cached", async (t) => {
	const box = repo(t);
	for (let n = 0; n < 9; n++) box.write(`src/file${n}.ts`, `export function sharedNeedle${n}() { return ${n}; }\n`);
	box.commit();
	const records: PodaDelegationRecord[] = [];
	const needPredictions = new Map();
	const options = { port: portOf([], { offer: [], skills: [] }), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(records), needPredictions };
	const filesOf = (text: string): string[] => [...text.matchAll(/^ {2}([^\s:]+):(\d+) — /gm)].map((match) => match[1]!);
	const first = resultText(await callDelegateTool({ need: "cambia sharedNeedle" }, options));
	const shown = filesOf(first);
	const unshown = Array.from({ length: 9 }, (_, n) => `src/file${n}.ts`).find((path) => !shown.includes(path))!;
	assert.ok(unshown);
	await callDelegateTool({ look: unshown }, options);
	assert.equal(records.some((record) => record.direct === "hit" && record.file === unshown), false, "a file not shown is not a hit");
	const second = resultText(await callDelegateTool({ need: "cambia sharedNeedle" }, options));
	assert.ok(filesOf(second).includes(unshown), "the next files are shown on the second call");
	await callDelegateTool({ look: unshown }, options);
	assert.equal(records.filter((record) => record.direct === "hit" && record.file === unshown).length, 1, "a file shown can be a hit");

	// An aborted call leaves the prediction out of the cache for that need.
	const abortedRecords: PodaDelegationRecord[] = [];
	const cache = new Map();
	const abortedOptions = { port: portOf([], { offer: [], skills: [] }), workingDir: box.dir, clean: true, armario: storeOf(), ledger: ledgerOf(abortedRecords), needPredictions: cache };
	const controller = new AbortController();
	const cancelled = callDelegateTool({ need: "cambia sharedNeedle otra" }, abortedOptions, { signal: controller.signal });
	controller.abort();
	assert.match(resultText(await cancelled), /Cancelled/);
	assert.equal(cache.size, 0, "an aborted prediction is not cached");
	const later = resultText(await callDelegateTool({ need: "cambia sharedNeedle otra" }, abortedOptions));
	assert.match(later, /^Files:\n {2}src\/file\d\.ts:\d+ — /m);
	assert.equal(cache.size, 1, "the next call computes and caches the prediction");
});
