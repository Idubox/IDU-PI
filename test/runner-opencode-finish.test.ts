import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	OPENCODE_BACKGROUND_SILENCE_MS,
	OPENCODE_FINISH_GRACE_MS,
	OpenCodeFinishTracker,
} from "../src/opencode-finish.js";
import type { RunRecord, SessionTreeEntry } from "../src/types.js";

const SESSION_ID = "ses_opencode_finish_test";

function text(value: string, sessionID = SESSION_ID) {
	return { type: "text", sessionID, part: { type: "text", text: value } };
}

function finish(reason: string, sessionID = SESSION_ID) {
	return {
		type: "step_finish",
		sessionID,
		part: {
			reason,
			tokens: { input: 120, output: 30, reasoning: 5, cache: { read: 10, write: 0 } },
		},
	};
}

function backgroundWait(sessionID = SESSION_ID) {
	return {
		type: "background_wait",
		sessionID,
		jobs: [{ id: "sh_test", kind: "shell", title: "pnpm test" }],
	};
}

function emitEvents(events: object[]): string {
	return events.map((event) => `emit(${JSON.stringify(event)});`).join("\n");
}

function writeFakeCli(workDir: string, body: string): string {
	const script = join(workDir, "fake-opencode.mjs");
	writeFileSync(
		script,
		[
			'import { writeSync } from "node:fs";',
			'const emit = (event) => writeSync(1, JSON.stringify(event) + "\\n");',
			"const keepAlive = () => setInterval(() => {}, 1000);",
			body,
			"",
		].join("\n"),
	);
	return script;
}

interface RunOptions {
	harness?: string;
	body: string;
	runId?: string;
	timeoutMs?: number;
	hardCapMs?: number;
	graceMs?: number;
	backgroundMs?: number;
	probeMs?: number;
	watchdogMs?: number;
}

function runRunner(t: TestContext, options: RunOptions) {
	const root = mkdtempSync(join(tmpdir(), "idu-runner-opencode-"));
	t.after(() => {
		try {
			const pattern = `'*${root.replace(/'/g, "''")}*'`;
			spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like ${pattern} } | ForEach-Object { try { [Diagnostics.Process]::GetProcessById([int]$_.ProcessId).Kill() } catch {} }`], { encoding: "utf8", windowsHide: true, timeout: 15000 });
		} catch {
			// best effort cleanup
		}
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
		} catch {
			// best effort cleanup
		}
	});
	const iduHome = join(root, "home");
	const workDir = join(root, "work");
	for (const dir of ["logs", "sessions", "runtime"]) mkdirSync(join(iduHome, dir), { recursive: true });
	mkdirSync(workDir, { recursive: true });

	const runId = options.runId ?? "IDU-OC-TEST";
	const logPath = join(iduHome, "logs", `${runId}.log`);
	const sessionPath = join(iduHome, "sessions", `${runId}.json`);
	const pidPath = join(iduHome, "runtime", `${runId}.pid`);
	const runnerPidPath = join(iduHome, "runtime", `${runId}.runner.pid`);
	const specPath = join(iduHome, "runtime", `${runId}.spec.json`);
	const script = writeFakeCli(workDir, options.body);
	const spec = {
		runId,
		sessionId: "sess-opencode-finish",
		harness: options.harness ?? "opencode",
		command: process.execPath,
		args: [script],
		workingDir: workDir,
		env: { IDU_HOME: iduHome },
		logPath,
		sessionPath,
		pidPath,
		runnerPidPath,
		specPath,
		startedAt: new Date().toISOString(),
		timeoutMs: options.timeoutMs ?? 20_000,
		hardCapMs: options.hardCapMs ?? 60_000,
		streams: false,
		openCodeFinishGraceMs: options.graceMs ?? 120,
		openCodeBackgroundSilenceMs: options.backgroundMs ?? 120,
		openCodeProbeIntervalMs: options.probeMs ?? 150,
		watchdogIntervalMs: options.watchdogMs ?? 25,
	};
	writeFileSync(specPath, JSON.stringify(spec));

	const result = spawnSync(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", specPath], {
		env: { ...process.env, IDU_HOME: iduHome },
		encoding: "utf8",
		timeout: 25_000,
		windowsHide: true,
	});
	const record = JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
	let treeEntry: SessionTreeEntry | undefined;
	try {
		const line = readFileSync(join(iduHome, "sessions", "tree.jsonl"), "utf8").trim().split("\n").at(-1)!;
		treeEntry = (JSON.parse(line) as { entry: SessionTreeEntry }).entry;
	} catch {
		// the tree is best-effort
	}
	return { result, record, treeEntry, workDir };
}

/** Ends only a process this test started: its command line still points inside the test's work folder. */
function killTestProcess(workDir: string, pidFile: string): void {
	let pid = 0;
	try {
		pid = Number(readFileSync(join(workDir, pidFile), "utf8"));
	} catch {
		return;
	}
	if (!Number.isInteger(pid) || pid <= 0) return;
	try {
		const pattern = `'*${workDir.replace(/'/g, "''")}*'`;
		spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CommandLine -like ${pattern}) { [Diagnostics.Process]::GetProcessById(${pid}).Kill() }`], { encoding: "utf8", windowsHide: true, timeout: 15000 });
	} catch {
		// best effort cleanup
	}
}

test("OpenCode runner closes a lingering process after step_finish stop and keeps answer, usage and session", (t) => {
	const { result, record, treeEntry } = runRunner(t, {
		body: `${emitEvents([text("All done."), finish("stop")])}\nkeepAlive();`,
		graceMs: 120,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(record.status, "completed");
	assert.equal(record.exitCode, 0);
	assert.match(record.resultSummary ?? "", /All done\./);
	assert.equal(record.usage?.captured, true);
	assert.equal(record.usage?.tokens.inputTokens, 120);
	assert.equal(record.usage?.tokens.outputTokens, 30);
	assert.match(record.notice ?? "", /closed after it had finished/i);
	assert.equal(record.error, undefined);
	assert.equal(treeEntry?.turnCount, 1);
	assert.equal(treeEntry?.nativeSessionId, SESSION_ID);
});

test("OpenCode runner does not close while a tool call is open", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([
			text("Working on it"),
			{ type: "tool_use", sessionID: SESSION_ID, part: { id: "call_1", tool: "shell", state: { status: "running" } } },
			finish("stop"),
		])}\nkeepAlive();`,
		graceMs: 80,
		timeoutMs: 550,
	});
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCode runner does not close after step_finish reason tool-calls", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([text("Let me check"), finish("tool-calls")])}\nkeepAlive();`,
		graceMs: 80,
		timeoutMs: 550,
	});
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCode runner uses the long background_wait limit instead of the short finish grace", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([text("Waiting for tests"), finish("stop"), backgroundWait()])}\nkeepAlive();`,
		graceMs: 80,
		backgroundMs: 5_000,
		timeoutMs: 650,
	});
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCode runner closes background_wait after long silence with the waiting-job note", (t) => {
	const { result, record } = runRunner(t, {
		body: `${emitEvents([text("Background answer."), finish("stop"), backgroundWait()])}\nkeepAlive();`,
		graceMs: 5_000,
		backgroundMs: 120,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(record.status, "completed");
	assert.equal(record.exitCode, 0);
	assert.match(record.resultSummary ?? "", /Background answer\./);
	assert.match(record.notice ?? "", /background job was left waiting and was closed/i);
});

test("OpenCode runner resets the background_wait silence timer on new output", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([text("Waiting for tests"), finish("stop"), backgroundWait()])}
setTimeout(() => emit(${JSON.stringify(backgroundWait())}), 400);
keepAlive();`,
		graceMs: 5_000,
		backgroundMs: 900,
		timeoutMs: 1_100,
	});
	// Without the reset it would have closed after ~900 ms of silence; with it,
	// the 1.1 s execution timeout arrives before the second 900 ms silence ends.
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCode runner leaves a process that exits by itself untouched", (t) => {
	const { result, record } = runRunner(t, {
		body: `${emitEvents([text("Exiting normally."), finish("stop")])}\nprocess.exit(0);`,
		graceMs: 5_000,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(record.status, "completed");
	assert.equal(record.exitCode, 0);
	assert.match(record.resultSummary ?? "", /Exiting normally\./);
	assert.equal(record.notice, undefined);
});

test("OpenCode runner does not close when the answer is empty", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([finish("stop")])}\nkeepAlive();`,
		graceMs: 80,
		timeoutMs: 550,
	});
	assert.equal(record.status, "timeout");
});

test("OpenCode runner behaves as before when stream parsing fails", (t) => {
	const { record } = runRunner(t, {
		body: `${emitEvents([text("Answer before bad line"), finish("stop")])}\nwriteSync(1, '{"broken\\n');\nkeepAlive();`,
		graceMs: 80,
		timeoutMs: 550,
	});
	assert.equal(record.status, "timeout");
});

test("non-OpenCode harnesses keep their previous watchdog behavior", (t) => {
	const { record } = runRunner(t, {
		harness: "claude",
		body: `${emitEvents([text("All done."), finish("stop")])}\nkeepAlive();`,
		graceMs: 80,
		timeoutMs: 550,
	});
	assert.equal(record.status, "timeout");
});

test("OpenCode runner waits while a descendant tool is at work, then closes once it is gone", (t) => {
	const spawned = `
if (process.argv.includes("--version")) process.exit(0);
const { spawn } = await import("node:child_process");
const { writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const childFile = join(process.cwd(), "slow-child.cjs");
const pidFile = join(process.cwd(), "slow.pid");
writeFileSync(childFile, 'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid)); setTimeout(() => {}, 1500);');
spawn(process.execPath, [childFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
${emitEvents([text("All done."), finish("stop")])}
keepAlive();`;
	const { result, record, workDir } = runRunner(t, { body: spawned, graceMs: 100, probeMs: 150, timeoutMs: 12_000 });
	t.after(() => killTestProcess(workDir, "slow.pid"));
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(record.status, "completed");
	assert.match(record.notice ?? "", /closed after it had finished/i);
});

test("OpenCode runner closes the finished run but leaves a shared service descendant alive", (t) => {
	const spawned = `
if (process.argv.includes("--version")) process.exit(0);
const { spawn } = await import("node:child_process");
const { writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const svcFile = join(process.cwd(), "shared-svc.cjs");
const pidFile = join(process.cwd(), "svc.pid");
writeFileSync(svcFile, 'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid)); setInterval(() => {}, 1000);');
spawn(process.execPath, [svcFile, "opencode", "serve", "--service"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
${emitEvents([text("Finished."), finish("stop")])}
keepAlive();`;
	const { result, record, workDir } = runRunner(t, { body: spawned, graceMs: 100, probeMs: 150, timeoutMs: 12_000 });
	t.after(() => killTestProcess(workDir, "svc.pid"));
	assert.equal(result.status, 0, result.stderr || result.stdout);
	assert.equal(record.status, "completed");
	assert.match(record.notice ?? "", /closed after it had finished/i);
	let pid = 0;
	try {
		pid = Number(readFileSync(join(workDir, "svc.pid"), "utf8"));
	} catch {
		// checked below
	}
	assert.ok(pid > 0, "the simulated shared service started");
	const alive = (() => { try { process.kill(pid, 0); return true; } catch { return false; } })();
	assert.equal(alive, true, "the shared service is left alone");
});

test("OpenCode runner keeps waiting on a background job while it is alive, up to the run timeout", (t) => {
	const spawned = `
if (process.argv.includes("--version")) process.exit(0);
const { spawn } = await import("node:child_process");
const { writeFileSync } = await import("node:fs");
const { join } = await import("node:path");
const jobFile = join(process.cwd(), "job.cjs");
const pidFile = join(process.cwd(), "job.pid");
writeFileSync(jobFile, 'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid)); setInterval(() => {}, 1000);');
spawn(process.execPath, [jobFile], { detached: true, stdio: "ignore", windowsHide: true }).unref();
${emitEvents([text("Waiting."), finish("stop"), backgroundWait()])}
keepAlive();`;
	const { record, workDir } = runRunner(t, { body: spawned, graceMs: 100, backgroundMs: 100, probeMs: 150, timeoutMs: 1_400 });
	t.after(() => killTestProcess(workDir, "job.pid"));
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCode runner does not close when new events arrive during the probe, including another step", (t) => {
	const later = [
		{ type: "step_start", sessionID: SESSION_ID, part: { type: "step-start" } },
		text("One more thing."),
		finish("tool-calls"),
	];
	// Only on Windows does looking at the processes take long enough for something to arrive meanwhile; elsewhere it arrives just before.
	const arrivesMs = process.platform === "win32" ? 220 : 40;
	const spawned = `${emitEvents([text("First answer."), finish("stop")])}
setTimeout(() => { ${emitEvents(later)} }, ${arrivesMs});
keepAlive();`;
	const { record } = runRunner(t, { body: spawned, graceMs: 100, probeMs: 150, timeoutMs: 1_500 });
	assert.equal(record.status, "timeout");
	assert.equal(record.errorClass, "EXECUTION_TIMEOUT");
});

test("OpenCodeFinishTracker parses incrementally and only accepts a finished, non-empty, tool-free stream", () => {
	assert.equal(OPENCODE_FINISH_GRACE_MS, 20_000);
	assert.equal(OPENCODE_BACKGROUND_SILENCE_MS, 600_000);

	const feedLines = (lines: object[]) => {
		const tracker = new OpenCodeFinishTracker();
		const payload = lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
		// Split in the middle of a line to prove partial chunks are buffered.
		const cut = Math.floor(payload.length / 2);
		tracker.feed(payload.slice(0, cut));
		tracker.feed(payload.slice(cut));
		return tracker;
	};

	assert.equal(feedLines([text("hi"), finish("stop")]).finishKind(), "stop");
	assert.equal(feedLines([text("hi"), finish("tool-calls")]).finishKind(), null);
	assert.equal(feedLines([text("hi"), finish("length")]).finishKind(), null);
	assert.equal(feedLines([text("hi"), finish("error")]).finishKind(), null);
	assert.equal(feedLines([finish("stop")]).finishKind(), null);
	assert.equal(feedLines([text("hi"), finish("stop"), backgroundWait()]).finishKind(), "background_wait");
	assert.equal(feedLines([text("hi"), finish("stop"), backgroundWait(), text("more")]).finishKind(), null);
	assert.equal(feedLines([text("hi"), finish("tool-calls"), backgroundWait()]).finishKind(), null);
	assert.equal(
		feedLines([
			text("hi"),
			{ type: "tool_use", sessionID: SESSION_ID, part: { id: "c1", tool: "shell", state: { status: "running" } } },
			finish("stop"),
		]).finishKind(),
		null,
	);
	assert.equal(
		feedLines([
			text("hi"),
			{ type: "tool_use", sessionID: SESSION_ID, part: { id: "c1", tool: "shell", state: { status: "running" } } },
			{ type: "tool_use", sessionID: SESSION_ID, part: { id: "c1", tool: "shell", state: { status: "completed" } } },
			finish("stop"),
		]).finishKind(),
		"stop",
	);

	const half = new OpenCodeFinishTracker();
	half.feed(`${JSON.stringify(text("hi"))}\n${JSON.stringify(finish("stop"))}\n`);
	assert.equal(half.finishKind(), "stop");
	half.feed('{"type":"step_st');
	assert.equal(half.finishKind(), null, "another step is being written: it goes on");

	const broken = new OpenCodeFinishTracker();
	broken.feed(`${JSON.stringify(text("hi"))}\n${JSON.stringify(finish("stop"))}\n{"broken\n`);
	assert.equal(broken.disabled, true);
	assert.equal(broken.finishKind(), null);
});
