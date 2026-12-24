import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { cleanupPodaSandboxLeftovers, cleanupPodaSandboxRun, podaSandboxAvailable, podaSandboxHelper, prepareSandboxNode, runInPodaSandbox, SANDBOX_NODE_FLAGS } from "../src/poda/sandbox/windows-sandbox.js";
import { OBSERVER_UNIT_FILES } from "./fixtures/poda-observer-units.js";
import { PODA_OBSERVER_UNIT_CHECKS } from "../src/poda/p07-5-observer-unit-checks.js";
import { runPodaWorkUnitModuleChecks } from "../src/poda/p07-5-work-unit-check.js";

const skip = podaSandboxAvailable() ? false : "PODA's sandbox needs Windows and poda-sandbox.exe (pnpm build with Go)";

/**
 * One copy of Node for the whole file, linked into the home of each test: the tests go one after another, so they never share it at
 * once, and each home still has its own runs. Never a link to the installed Node: what a run is given to read would change on it.
 */
const nodeHome = mkdtempSync(join(tmpdir(), "poda-sandbox-node-"));
after(() => rmSync(nodeHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

function sandbox(): { root: string; iduHome: string; cleanup: () => void } {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-"));
	const iduHome = join(root, "idu");
	const copies = join(iduHome, "poda", "sandbox", "node", process.version);
	mkdirSync(copies, { recursive: true });
	linkSync(prepareSandboxNode(nodeHome), join(copies, "node.exe"));
	return { root, iduHome, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Whether the folder's permissions still name the AppContainer. */
function grantedTo(path: string, sid: string): boolean {
	return execFileSync("icacls", [path], { encoding: "utf8", windowsHide: true }).includes(sid);
}

const PROBE = `
const fs = require("node:fs"); const net = require("node:net"); const { spawn } = require("node:child_process");
const [ro, rw, outside, port] = process.argv.slice(2);
const r = {};
const attempt = (key, act) => { try { act(); r[key] = "allowed"; } catch (e) { r[key] = "denied"; } };
attempt("readGiven", () => fs.readFileSync(ro + "/data.txt"));
attempt("writeReadOnly", () => fs.writeFileSync(ro + "/x.txt", "x"));
attempt("writeGiven", () => fs.writeFileSync(rw + "/x.txt", "x"));
attempt("readOutside", () => fs.readFileSync(outside + "/secret.txt"));
attempt("readIduHome", () => fs.readdirSync(process.argv[6]));
r.secret = process.env.HOST_SECRET === undefined ? "absent" : "present";
const connect = (host, p) => new Promise((done) => {
  const socket = net.connect({ host, port: p });
  const timer = setTimeout(() => { socket.destroy(); done("denied"); }, 3000);
  socket.on("connect", () => { clearTimeout(timer); socket.destroy(); done("allowed"); });
  socket.on("error", () => { clearTimeout(timer); done("denied"); });
});
(async () => {
  r.internet = await connect("1.1.1.1", 443);
  r.hostLoopback = await connect("127.0.0.1", Number(port));
  // As the module's notes say: files as its standard streams and LOCALAPPDATA in its environment.
  fs.writeFileSync(rw + "/grandchild.in", "");
  const stdio = [fs.openSync(rw + "/grandchild.in", "r"), fs.openSync(rw + "/grandchild.out", "w"), fs.openSync(rw + "/grandchild.err", "w")];
  const child = spawn(process.execPath, [...process.execArgv, "-e", "setTimeout(() => {}, 600000)"], { stdio, env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: process.env.LOCALAPPDATA } });
  child.unref();
  fs.writeFileSync(rw + "/grandchild.pid", String(child.pid));
  process.stdout.write(JSON.stringify(r));
})();
`;

test("PODA's sandbox gives only what it was told and leaves nothing behind", { skip }, async () => {
	const box = sandbox();
	const ro = join(box.root, "ro");
	const rw = join(box.root, "rw");
	const outside = join(box.root, "outside");
	for (const dir of [ro, rw, outside]) mkdirSync(dir);
	writeFileSync(join(ro, "data.txt"), "given");
	writeFileSync(join(ro, "probe.cjs"), PROBE);
	writeFileSync(join(outside, "secret.txt"), "canary");
	const server = createServer((socket) => socket.end()).listen(0, "127.0.0.1");
	await new Promise((ready) => server.once("listening", ready));
	const previous = process.env.HOST_SECRET;
	process.env.HOST_SECRET = "s3cret";
	try {
		const port = (server.address() as { port: number }).port;
		const result = await runInPodaSandbox({ args: [join(ro, "probe.cjs"), ro, rw, outside, String(port), "", box.iduHome], cwd: rw, readDirs: [ro], writeDirs: [rw], maxProcesses: 8, memoryMb: 512, iduHome: box.iduHome });
		assert.equal(result.exitCode, 0, result.stderr);
		assert.deepEqual(JSON.parse(result.stdout), {
			readGiven: "allowed",
			writeReadOnly: "denied",
			writeGiven: "allowed",
			readOutside: "denied",
			readIduHome: "denied",
			secret: "absent",
			internet: "denied",
			hostLoopback: "denied",
		});
		assert.equal(result.report?.appContainer, true);
		assert.equal(result.report?.processesAfterTheJobEnded, 0, "what it started ended with it");
		const grandchild = Number(readFileSync(join(rw, "grandchild.pid"), "utf8"));
		assert.throws(() => process.kill(grandchild, 0), "the process it left running is gone");
		assert.equal(result.cleaned, true);
		assert.equal(grantedTo(ro, result.report!.sid), false, "what was granted was taken back");
		assert.equal(grantedTo(join(ro, "data.txt"), result.report!.sid), false, "inside the folders too");
		assert.equal(grantedTo(rw, result.report!.sid), false);
		assert.deepEqual(readdirSync(join(box.iduHome, "poda", "sandbox", "runs")), [], "no run is left");
	} finally {
		if (previous === undefined) delete process.env.HOST_SECRET;
		else process.env.HOST_SECRET = previous;
		server.close();
		box.cleanup();
	}
});

test("a run that is stopped ends at once and still takes back what it granted", { skip }, async () => {
	const box = sandbox();
	const rw = join(box.root, "rw");
	mkdirSync(rw);
	writeFileSync(join(rw, "wait.cjs"), "setTimeout(() => {}, 600000);");
	try {
		const controller = new AbortController();
		const started = Date.now();
		setTimeout(() => controller.abort(), 1500);
		const result = await runInPodaSandbox({ args: [join(rw, "wait.cjs")], cwd: rw, writeDirs: [rw], signal: controller.signal, iduHome: box.iduHome });
		assert.equal(result.exitCode, null);
		assert.ok(Date.now() - started < 20_000);
		assert.equal(result.cleaned, true);
		assert.equal(grantedTo(rw, result.report!.sid), false);
	} finally {
		box.cleanup();
	}
});

test("runs that share a folder keep each other's grants: changes to its access list never overwrite one another", { skip }, async () => {
	const box = sandbox();
	const shared = join(box.root, "shared");
	mkdirSync(shared);
	// Enough files that writing the list down the folder takes a while, as it does for Pi's package.
	for (let index = 0; index < 400; index++) writeFileSync(join(shared, `f${index}.txt`), "x");
	writeFileSync(join(shared, "read.cjs"), "setTimeout(() => { require('node:fs').readFileSync(__dirname + '/f0.txt'); console.log('read'); }, 300);");
	try {
		const runs = await Promise.all(
			Array.from({ length: 6 }, (_, index) => {
				const rw = join(box.root, `rw${index}`);
				mkdirSync(rw);
				return runInPodaSandbox({ args: [join(shared, "read.cjs")], cwd: rw, readDirs: [shared], writeDirs: [rw], signal: AbortSignal.timeout(120_000), iduHome: box.iduHome });
			}),
		);
		for (const run of runs) {
			assert.equal(run.exitCode, 0, run.stderr);
			assert.equal(run.stdout.trim(), "read");
			assert.equal(run.cleaned, true);
			assert.equal(grantedTo(shared, run.report!.sid), false);
		}
	} finally {
		box.cleanup();
	}
});

test("a folder with a link or junction in it is never granted, nor one that holds the user's home", { skip }, async () => {
	const box = sandbox();
	const given = join(box.root, "given");
	const outside = join(box.root, "outside");
	mkdirSync(given);
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.txt"), "canary");
	symlinkSync(outside, join(given, "door"), "junction");
	writeFileSync(join(given, "run.cjs"), "");
	try {
		const linked = await runInPodaSandbox({ args: [join(given, "run.cjs")], cwd: given, readDirs: [given], iduHome: box.iduHome });
		assert.notEqual(linked.exitCode, 0);
		assert.match(linked.stderr, /link or junction/);
		assert.equal(linked.report, null, "refused before anything was granted");
		assert.equal(execFileSync("icacls", [join(outside, "secret.txt")], { encoding: "utf8", windowsHide: true }).includes("S-1-15-2-"), false);
		const home = await runInPodaSandbox({ args: [join(given, "run.cjs")], cwd: given, readDirs: [dirname(homedir())], iduHome: box.iduHome });
		assert.match(home.stderr, /holds the user's home/);
		assert.deepEqual(readdirSync(join(box.iduHome, "poda", "sandbox", "runs")), []);
	} finally {
		box.cleanup();
	}
});

test("a cleanup never takes back what a live run still uses", { skip }, async () => {
	const box = sandbox();
	const rw = join(box.root, "rw");
	mkdirSync(rw);
	writeFileSync(join(rw, "wait.cjs"), "setTimeout(() => {}, 600000);");
	const controller = new AbortController();
	try {
		const running = runInPodaSandbox({ args: [join(rw, "wait.cjs")], cwd: rw, writeDirs: [rw], signal: controller.signal, iduHome: box.iduHome });
		const runs = join(box.iduHome, "poda", "sandbox", "runs");
		let report = "";
		for (let wait = 0; wait < 100 && !report; wait++) {
			await new Promise((next) => setTimeout(next, 100));
			const [run] = existsSync(runs) ? readdirSync(runs) : [];
			if (run && existsSync(join(runs, run, "report.json")) && JSON.parse(readFileSync(join(runs, run, "report.json"), "utf8")).pid) report = join(runs, run, "report.json");
		}
		const { sid } = JSON.parse(readFileSync(report, "utf8")) as { sid: string };
		assert.equal(await cleanupPodaSandboxRun(report), false);
		assert.deepEqual(await cleanupPodaSandboxLeftovers({ iduHome: box.iduHome, olderThanMs: 0 }), { found: 1, cleaned: 0 });
		assert.equal(grantedTo(rw, sid), true, "the live run keeps its folder");
		controller.abort();
		const result = await running;
		assert.equal(result.cleaned, true);
		assert.equal(grantedTo(rw, sid), false);
	} finally {
		controller.abort();
		box.cleanup();
	}
});

test("what a killed helper left granted is taken back later", { skip }, async () => {
	const box = sandbox();
	const rw = join(box.root, "rw");
	mkdirSync(rw);
	writeFileSync(join(rw, "wait.cjs"), "setTimeout(() => {}, 600000);");
	const runDir = join(box.iduHome, "poda", "sandbox", "runs", "poda.leftover-test");
	mkdirSync(runDir, { recursive: true });
	const report = join(runDir, "report.json");
	const node = prepareSandboxNode(box.iduHome);
	writeFileSync(join(runDir, "spec.json"), JSON.stringify({ name: `poda.leftover.${process.pid}`, command: node, args: [...SANDBOX_NODE_FLAGS, join(rw, "wait.cjs")], cwd: rw, env: {}, readDirs: [dirname(node)], writeDirs: [rw], report }));
	try {
		const helper = spawn(podaSandboxHelper()!, ["run", join(runDir, "spec.json")], { stdio: "ignore", windowsHide: true });
		const exited = new Promise((done) => helper.once("exit", done));
		for (let wait = 0; wait < 100 && !(existsSync(report) && JSON.parse(readFileSync(report, "utf8")).pid); wait++) await new Promise((next) => setTimeout(next, 100));
		const { sid } = JSON.parse(readFileSync(report, "utf8")) as { sid: string };
		assert.equal(grantedTo(rw, sid), true);
		helper.kill();
		await exited;
		assert.equal(grantedTo(rw, sid), true, "a helper killed could not take it back itself");
		assert.deepEqual(await cleanupPodaSandboxLeftovers({ iduHome: box.iduHome, olderThanMs: 0 }), { found: 1, cleaned: 1 });
		assert.equal(grantedTo(rw, sid), false);
		assert.equal(existsSync(runDir), false);
	} finally {
		box.cleanup();
	}
});

/** TypeScript and the Node types, copied whole: pnpm's links point at a store the sandbox is not given. */
function dependencies(root: string): string {
	const deps = join(root, "deps", "node_modules");
	const types = realpathSync(join(process.cwd(), "node_modules", "@types", "node"));
	// pnpm keeps what @types/node needs beside it, not at the top.
	const undici = dirname(createRequire(join(types, "package.json")).resolve("undici-types/package.json"));
	for (const [name, from] of [["typescript", join(process.cwd(), "node_modules", "typescript")], ["@types/node", types], ["undici-types", undici]] as const) cpSync(from, join(deps, name), { recursive: true, dereference: true });
	return deps;
}

test("the unit check runs in PODA's sandbox, without Docker, as it does in a container", { skip }, async () => {
	const box = sandbox();
	const workspace = join(box.root, "workspace");
	for (const name of ["poda-observer-contract.ts", "poda-event-journal.ts"]) {
		mkdirSync(join(workspace, "src/poda"), { recursive: true });
		cpSync(join(process.cwd(), "src/poda", name), join(workspace, "src/poda", name));
	}
	for (const [path, text] of Object.entries(OBSERVER_UNIT_FILES.helpers)) {
		mkdirSync(dirname(join(workspace, path)), { recursive: true });
		writeFileSync(join(workspace, path), String(text));
	}
	const deps = dependencies(box.root);
	const before = readdirSync(workspace, { recursive: true }).sort();
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = box.iduHome;
	try {
		const run = (id: string, dependencySourceDir = deps) =>
			runPodaWorkUnitModuleChecks({ checks: PODA_OBSERVER_UNIT_CHECKS[id]!, workspacePath: workspace, dependencySourceDir, evidenceDir: mkdtempSync(join(box.root, "evidence-")), isolation: "poda-sandbox" });
		const [passed] = await run("observer-helpers");
		assert.deepEqual(passed!.failures, []);
		assert.equal(passed!.conclusive, true);
		assert.equal(passed!.casesPassed, passed!.casesTotal);
		const [missing] = await run("observer-render");
		assert.deepEqual([missing!.conclusive, missing!.passed], [true, false]);
		const [broken] = await run("observer-helpers", workspace);
		assert.deepEqual([broken!.conclusive, broken!.passed], [false, false]);
		assert.deepEqual(readdirSync(workspace, { recursive: true }).sort(), before, "the workspace is only read");
	} finally {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
		box.cleanup();
	}
});
