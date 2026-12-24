import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { maybeServersSince, ownerlessServers } from "../src/leftover-servers.js";
import { isProcessAlive } from "../src/process-utils.js";
import type { LiveProcessInfo } from "../src/ecosystem/types.js";

test("only a language server whose owner is gone is a candidate, with what it opened", () => {
	const at = (ms: number): string => new Date(ms).toISOString();
	const proc = (pid: number, commandLine: string, over: Partial<LiveProcessInfo> = {}): LiveProcessInfo => ({
		pid, ppid: 99, bootId: "b", startTime: at(5_000), exePath: "", name: `p${pid}`, commandLine, rssBytes: 0, cpuPct: null, osUser: null, hasWindow: null, ...over,
	});
	const found = ownerlessServers([
		proc(1, "C:\\x\\opengrep.exe lsp --experimental"),
		proc(2, 'node "C:\\x\\cli.mjs" --stdio'),
		proc(3, '"C:\\x\\lua-language-server.exe" -E main.lua'),
		proc(4, "node server.js --port 3000"),
		proc(5, "node C:\\my-lsp-notes\\app.js"),
		proc(6, "node C:\\langserver-demo\\server.js --port 3000"),
		proc(10, "editor.exe", { startTime: at(2_000) }),
		proc(11, "x.exe lsp", { ppid: 10 }),
		proc(12, "reused-number.exe", { startTime: at(8_000) }),
		proc(13, "x.exe lsp", { ppid: 12 }),
		proc(20, "core.exe", { ppid: 1, startTime: at(6_000) }),
		proc(21, "older.exe", { ppid: 1, startTime: at(4_000) }),
		proc(30, '"C:\\x\\opencode.exe" serve --service', { ppid: 1, startTime: at(6_000) }),
		proc(31, "node of-the-service.js", { ppid: 30, startTime: at(7_000) }),
	]);
	assert.deepEqual(found.map((p) => p.pid), [1, 2, 3, 13, 20]);
});

test("what may be a language server is seen only from the moment that was asked for", { skip: process.platform !== "win32" && "Windows only" }, async (t) => {
	const before = Date.now() - 1_000;
	const server = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)", "--", "--stdio"], { stdio: "ignore", windowsHide: true });
	t.after(() => void server.kill());
	await new Promise((done) => server.once("spawn", done));
	assert.equal(await maybeServersSince(before), true);
	assert.equal(await maybeServersSince(Date.now() + 60_000), false, "an older one is not of this run");
});

test("a finished worker leaves no language server of its own running, and nothing else is closed", { skip: process.platform !== "win32" && "Windows only" }, () => {
	const home = mkdtempSync(join(tmpdir(), "idu-leftover-"));
	const pids: number[] = [];
	try {
		for (const dir of ["sessions", "logs", "runtime"]) mkdirSync(join(home, dir));
		const path = (dir: string, ext: string): string => join(home, dir, `IDU-LEFT-1.${ext}`);
		// Both ignore the end of their input, like the scanner that got stuck.
		writeFileSync(join(home, "stuck.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(home)} + "/" + process.argv[2] + ".pid", String(process.pid)); setTimeout(() => {}, 60000);`);
		writeFileSync(join(home, "worker.cjs"), `
			const { spawn } = require("node:child_process");
			// Through a launcher (cmd.exe): Node closes the launcher with the worker, never what it opened.
			for (const kind of ["lsp", "serve", "--stdio"]) spawn(\`"\${process.execPath}" ${join(home, "stuck.cjs").replaceAll("\\", "/")} \${kind}\`, [], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, shell: true, cwd: ${JSON.stringify(tmpdir())}, env: kind === "--stdio" ? { ...process.env, IDU_RUN_ID: "IDU-LEFT-10" } : process.env });
			console.log("done");
			setTimeout(() => process.exit(0), 1500);`);
		const base = { runId: "IDU-LEFT-1", sessionId: "s", command: process.execPath, args: [join(home, "worker.cjs")], startedAt: new Date().toISOString(), logPath: path("logs", "log") };
		writeFileSync(path("sessions", "json"), JSON.stringify({ ...base, request: { task: "t", profile: "p", workingDir: home }, profile: { harness: "pi" }, status: "running", exitCode: null }));
		writeFileSync(path("runtime", "spec.json"), JSON.stringify({
			...base, harness: "pi", workingDir: home, env: { IDU_HOME: home, IDU_WORKER: "true", IDU_RUN_ID: "IDU-LEFT-1" }, sessionPath: path("sessions", "json"),
			pidPath: path("runtime", "pid"), runnerPidPath: path("runtime", "runner.pid"), specPath: path("runtime", "spec.json"), timeoutMs: 0, hardCapMs: 0,
		}));
		const run = spawnSync(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", path("runtime", "spec.json")], { env: { ...process.env, IDU_HOME: home }, windowsHide: true, encoding: "utf8" });
		pids.push(...["lsp.pid", "serve.pid", "--stdio.pid"].map((name) => Number(readFileSync(join(home, name), "utf8"))));
		assert.equal(isProcessAlive(pids[0]), false, `the language server is closed ${run.stderr}`);
		assert.equal(isProcessAlive(pids[1]), true, "another program is left alone");
		assert.equal(isProcessAlive(pids[2]), true, "a server of another run, or of the user, is left alone");
		assert.equal(run.status, 0);
		assert.match(readFileSync(join(home, "leftovers.log"), "utf8"), /IDU-LEFT-1 closed node\.exe\n$/);
		assert.match(readFileSync(path("logs", "log"), "utf8"), /PROCESS CLOSED WITH CODE 0 ===\s*$/, "the log still ends with its closing mark");
	} finally {
		for (const pid of pids) if (isProcessAlive(pid)) process.kill(pid);
		rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
});
