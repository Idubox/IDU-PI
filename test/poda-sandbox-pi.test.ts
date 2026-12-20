import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPodaOperationalBroker } from "../src/poda/p07-5-operational-broker.js";
import type { PodaBrokerScriptStep } from "../src/poda/p07-5-operational-broker.js";
import { PodaSandboxPiExecutor } from "../src/poda/p07-5-sandbox-pi-executor.js";
import { writePodaSandboxNode } from "../src/poda/sandbox/sandbox-node.js";
import { podaSandboxAvailable, podaSandboxShell } from "../src/poda/sandbox/windows-sandbox.js";
import type { PodaExecutorPlan } from "../src/poda/types.js";

const model = "deepseek/deepseek-v4.1-flash";
const sandbox = process.platform === "win32" && podaSandboxAvailable() && podaSandboxShell() !== null;

/** The installed Pi package, wherever npm keeps it on this machine; null when Pi is not installed. */
function piPackage(): string | null {
	if (process.platform !== "win32") return null;
	const root = spawnSync("npm.cmd", ["root", "-g"], { encoding: "utf8", shell: true, timeout: 30_000 });
	const dir = join((root.stdout ?? "").trim(), "@earendil-works", "pi-coding-agent");
	if (root.status !== 0 || !existsSync(join(dir, "package.json"))) return null;
	const version = (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version?: string }).version;
	return version === "1.10.0" ? dir : null;
}

const pi = sandbox ? piPackage() : null;
const skipPi = pi ? false : "needs Windows, poda-sandbox.exe, poda-sh.exe and Pi 1.10.0";

function plan(prompt: string): PodaExecutorPlan {
	return {
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		mediation: "none",
		sessionId: "poda-sandbox-pi",
		nativeSessionId: null,
		resumed: false,
		parentSessionId: null,
		identity: {} as PodaExecutorPlan["identity"],
		prompt,
		absenceCatchup: null,
		allowedMcps: [],
		dryRun: false,
	};
}

async function withBroker<T>(script: readonly PodaBrokerScriptStep[] | ((root: string) => readonly PodaBrokerScriptStep[]), run: (root: string, token: string, target: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-pi-"));
	const token = `worker-${Date.now()}-${"x".repeat(24)}`;
	const broker = await startPodaOperationalBroker({
		missionId: "poda-sandbox-pi",
		sessionId: "session-sandbox-pi",
		executionId: "exec-sandbox-pi",
		expectedModel: model,
		workerToken: token,
		tokenExpiresAtEpochMs: Date.now() + 180_000,
		deadlineEpochMs: Date.now() + 180_000,
		budget: { maxGrossTokens: 200_000, maxNewTokens: 100_000 },
		requestLimits: { maxBytes: 262_144, maxConcurrent: 1, maxRequests: 8 },
		missionDir: join(root, "broker"),
		isolation: "poda-sandbox",
		script: typeof script === "function" ? script(root) : script,
	});
	try {
		await broker.start();
		const value = await run(root, token, broker.pipeTarget()!);
		assert.ok(broker.readAccounting().some((record) => record.status === "completed"), JSON.stringify(broker.readAccounting()));
		return value;
	} finally {
		const evidence = await broker.stop();
		assert.equal(evidence.leftoversFound, false);
		rmSync(root, { recursive: true, force: true });
	}
}

function executor(root: string, token: string, target: string, extra: Partial<ConstructorParameters<typeof PodaSandboxPiExecutor>[0]> = {}) {
	const workspace = join(root, "mission", "workspace");
	mkdirSync(workspace, { recursive: true });
	return new PodaSandboxPiExecutor({
		missionId: "poda-sandbox-pi",
		workspacePath: workspace,
		missionDir: join(root, "mission"),
		brokerPipeTarget: target,
		workerToken: token,
		modelAlias: model,
		tools: ["read", "write", "edit", "bash"],
		maxOutputTokensPerRequest: 512,
		piPackageDir: pi!,
		maxWallClockMs: 120_000,
		...extra,
	});
}

test("PODA's sandbox: a real Pi turn reads, writes and runs bash through poda-sh, reaching the broker only by its relay", { skip: skipPi, timeout: 240_000 }, async () => {
	const script = (root: string): PodaBrokerScriptStep[] => [
		{
			type: "tool_calls",
			toolCalls: [
				{ id: "call_read", name: "read", arguments: { path: "seed.txt" } },
				// The memory arm is read where it is; the evidence keeps it as /memory/..., as in Docker.
				{ id: "call_memory", name: "read", arguments: { path: join(root, "mission", "memory-arm", "note.txt") } },
				// Relative to the workspace, where Pi runs: still recognised as the memory arm.
				{ id: "call_memory_relative", name: "read", arguments: { path: "../memory-arm/note.txt" } },
				// A path the run was not given: refused, and kept only as <external-path>.
				{ id: "call_outside", name: "read", arguments: { path: join(root, "broker", "outside.txt") } },
				{
					id: "call_bash",
					name: "bash",
					arguments: {
						// The agent's command runs in poda-sh, and its own Node spawns again with piped output.
						command: "echo from-bash > made-by-bash.txt && node -e \"require('child_process').exec('echo nested', (e, o) => require('fs').writeFileSync('nested.txt', e ? 'error: ' + e.message : o.trim()))\"",
						timeout: 60,
					},
				},
				{ id: "call_write", name: "write", arguments: { path: "written.txt", content: "written by Pi" } },
			],
			usage: { input: 200, cached: 0, output: 40 },
		},
		{ type: "message", text: "all done in the sandbox", usage: { input: 260, cached: 0, output: 12 } },
	];
	await withBroker(script, async (root, token, target) => {
		mkdirSync(join(root, "mission", "memory-arm"), { recursive: true });
		writeFileSync(join(root, "mission", "memory-arm", "note.txt"), "remembered");
		writeFileSync(join(root, "broker", "outside.txt"), "not for the run");
		const pi = executor(root, token, target, { memoryDir: join(root, "mission", "memory-arm") });
		writeFileSync(join(root, "mission", "workspace", "seed.txt"), "seed");
		const response = await pi.execute(plan("Read seed.txt, run the command and write the file."));
		const evidence = pi.turnEvidence[0]!;
		assert.equal(response.ok, true, `${response.summary}\n${JSON.stringify(evidence, null, 1).slice(0, 4000)}`);
		assert.match(response.summary, /all done in the sandbox/);
		assert.equal(readFileSync(join(root, "mission", "workspace", "made-by-bash.txt"), "utf8").trim(), "from-bash");
		assert.equal(readFileSync(join(root, "mission", "workspace", "written.txt"), "utf8"), "written by Pi");
		assert.equal(readFileSync(join(root, "mission", "workspace", "nested.txt"), "utf8"), "nested");
		assert.deepEqual(evidence.toolEvents.map((event) => `${event.toolName}:${event.path ?? "-"}:${event.isError ? "error" : "ok"}`), [
			"read:seed.txt:ok",
			"read:/memory/note.txt:ok",
			"read:/memory/note.txt:ok",
			"read:<external-path>:error",
			"bash:-:ok",
			"write:written.txt:ok",
		]);
		assert.deepEqual([...evidence.changedFiles].sort(), ["made-by-bash.txt", "nested.txt", "written.txt"]);

		// Measured from the host: the run, its grants, its single relay, and that nothing was left.
		const run = evidence.run!;
		assert.equal(evidence.isolation, "poda-sandbox");
		assert.equal(run.appContainer, true);
		assert.match(run.sid ?? "", /^S-1-15-2-/);
		assert.equal(run.cleaned, true);
		assert.equal(run.grantsTakenBack, true);
		assert.equal(run.forcedTermination, false);
		assert.equal(run.pipes.length, 1);
		assert.equal(run.pipes[0]!.target, target);
		// Pi keeps one connection alive for both requests.
		assert.ok(run.pipes[0]!.accepted >= 1, JSON.stringify(run.pipes));
		assert.equal(run.pipes[0]!.refused, 0);
		const writable = run.granted.filter((grant) => grant.write).map((grant) => grant.path);
		assert.ok(writable.every((path) => !path.includes("pi-coding-agent") && !path.endsWith("package.json")), JSON.stringify(run.granted));
		for (const readOnly of ["scripts", "memory-arm", "sandbox\\shell"]) {
			assert.ok(run.granted.some((grant) => grant.path.includes(readOnly)) && !writable.some((path) => path.includes(readOnly)), `${readOnly}: ${JSON.stringify(run.granted)}`);
		}
		assert.ok(run.envKeys.includes("PODA_WORKER_TOKEN") && !run.envKeys.some((key) => /KEY|SECRET|PASSWORD|CREDENTIAL/i.test(key)), run.envKeys.join(","));
		assert.deepEqual(response.capsuleResiduals?.[0], "windows_appcontainer_shared_kernel");
	});
});

test("PODA's sandbox: the native-activity limit stops a sandboxed Pi turn while its events stream", { skip: skipPi, timeout: 240_000 }, async () => {
	const script: PodaBrokerScriptStep[] = [
		{
			type: "tool_calls",
			toolCalls: [{ id: "call_slow", name: "bash", arguments: { command: "node -e \"setTimeout(() => {}, 60000)\"", timeout: 90 } }],
			usage: { input: 120, cached: 0, output: 20 },
		},
		{ type: "message", text: "never reached", usage: { input: 10, cached: 0, output: 2 } },
	];
	await withBroker(script, async (root, token, target) => {
		// One event allowed: the answer that asks for the tool; the tool call itself is over the limit.
		const pi = executor(root, token, target, { remainingNativeActivityEvents: () => 1 });
		const started = Date.now();
		const response = await pi.execute(plan("Run the slow command."));
		const evidence = pi.turnEvidence[0]!;
		assert.equal(response.ok, false);
		assert.equal(response.interruptionCause, "native_activity_limit");
		assert.ok(Date.now() - started < 60_000, "the turn waited for the slow command instead of stopping");
		assert.equal(evidence.run?.forcedTermination, true);
		assert.equal(evidence.run?.cleaned, true);
	});
});

test("the sandboxed Pi refuses a workspace that is one of its own folders, or outside its mission", { skip: sandbox ? false : "needs Windows and poda-sandbox.exe" }, () => {
	const root = mkdtempSync(join(tmpdir(), "poda-sandbox-pi-layout-"));
	try {
		const base = {
			missionId: "layout",
			missionDir: join(root, "mission"),
			brokerPipeTarget: "container:S-1-15-2-1-2-3/poda-broker-abc",
			workerToken: "t".repeat(32),
			modelAlias: model,
			tools: ["read"],
			piPackageDir: join(root, "no-pi"),
			maxWallClockMs: 1_000,
		};
		assert.throws(() => new PodaSandboxPiExecutor({ ...base, workspacePath: join(root, "mission", "pi-agent") }), /executor's own pi-agent/);
		assert.throws(() => new PodaSandboxPiExecutor({ ...base, workspacePath: join(root, "elsewhere") }), /mission's own folder/);
		assert.throws(() => new PodaSandboxPiExecutor({ ...base, workspacePath: `${join(root, "mission")}\\.` }), /mission's own folder/);
		assert.throws(() => new PodaSandboxPiExecutor({ ...base, workspacePath: join(root, "mission", "w"), brokerPipeTarget: "\\\\.\\pipe\\x" }), /sandboxed broker/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("sandbox Node: every form of child process gets its output through files, and IPC is refused", { skip: process.platform === "win32" ? false : "Windows only" }, () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-sandbox-node-"));
	try {
		const env = writePodaSandboxNode(join(dir, "scripts"), join(dir, "stdio"));
		const probe = join(dir, "probe.cjs");
		writeFileSync(
			probe,
			`const cp = require("node:child_process");
const out = {};
const node = process.execPath;
(async () => {
  out.spawn = await new Promise((done) => { const c = cp.spawn(node, ["-e", "console.log('o'); console.error('e'); process.exit(4)"]); let o = "", e = ""; c.stdout.on("data", (d) => (o += d)); c.stderr.on("data", (d) => (e += d)); c.on("close", (code) => done({ code, o, e })); });
  out.many = [];
  for (let i = 0; i < 5; i++) out.many.push(await new Promise((done) => cp.execFile(node, ["-e", "console.log(" + i + ")"], (err, so) => done(so.trim()))));
  out.exec = await new Promise((done) => cp.exec("echo from-cmd", (err, so) => done(so.trim())));
  out.spawnSync = String(cp.spawnSync(node, ["-e", "process.stdin.pipe(process.stdout)"], { input: "piped-in" }).stdout);
  try { cp.execFileSync(node, ["-e", "process.exit(2)"], { stdio: "pipe" }); } catch (e) { out.execFileSync = e.status; }
  out.execSync = String(cp.execSync("echo sync")).trim();
  try { cp.fork(__filename); } catch (e) { out.fork = e.code; }
  try { cp.execFileSync(node, ["-e", "process.stdout.write('x'.repeat(5000))"], { maxBuffer: 100 }); } catch (e) { out.maxBuffer = e.code; }
  out.destroyed = await new Promise((done) => { const c = cp.spawn(node, ["-e", "process.stdout.write('y'.repeat(3000000))"]); c.stdout.once('data', () => c.stdout.destroy()); c.on('close', (code) => done(code)); });
  out.lastBytes = await new Promise((done) => cp.execFile(node, ["-e", "setTimeout(() => process.stdout.write('tail'), 50)"], (err, so) => done(so)));
  console.log(JSON.stringify(out));
})();
`,
		);
		const run = spawnSync(process.execPath, [probe], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 60_000 });
		assert.equal(run.status, 0, run.stderr);
		const out = JSON.parse(run.stdout.trim().split(/\r?\n/).at(-1)!) as Record<string, unknown>;
		assert.deepEqual(out.spawn, { code: 4, o: "o\n", e: "e\n" });
		assert.deepEqual(out.many, ["0", "1", "2", "3", "4"]);
		assert.equal(out.exec, "from-cmd");
		assert.equal(out.spawnSync, "piped-in");
		assert.equal(out.execFileSync, 2);
		assert.equal(out.execSync, "sync");
		assert.equal(out.fork, "ERR_PODA_SANDBOX_IPC");
		assert.equal(out.maxBuffer, "ENOBUFS");
		assert.equal(out.lastBytes, "tail");
		assert.equal(out.destroyed, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("poda-sh runs the commands Pi's bash tool sends: -c, arguments, exit codes and pipes", { skip: podaSandboxShell() ? false : "needs poda-sh.exe" }, () => {
	const shell = podaSandboxShell()!;
	const run = (...args: string[]) => spawnSync(shell, args, { encoding: "utf8", timeout: 30_000 });
	const exit = run("-c", 'echo "a=$1 b=$2"; exit 5', "sh", "x", "y");
	assert.equal(exit.status, 5);
	assert.equal(exit.stdout.trim(), "a=x b=y");
	const piped = run("-c", "for i in 1 2 3; do echo n$i; done | cat");
	assert.equal(piped.status, 0);
	assert.deepEqual(piped.stdout.trim().split(/\r?\n/), ["n1", "n2", "n3"]);
	assert.equal(run("-c", "x=$(echo sub); test \"$x\" = sub").status, 0);
	assert.equal(run().status, 2);
});
