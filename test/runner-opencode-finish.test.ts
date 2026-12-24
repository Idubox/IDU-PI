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
	watchdogMs?: number;
}

function runRunner(t: TestContext, options: RunOptions) {
	const root = mkdtempSync(join(tmpdir(), "idu-runner-opencode-"));
	t.after(() => {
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
	return { result, record, treeEntry };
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

	const broken = new OpenCodeFinishTracker();
	broken.feed(`${JSON.stringify(text("hi"))}\n${JSON.stringify(finish("stop"))}\n{"broken\n`);
	assert.equal(broken.disabled, true);
	assert.equal(broken.finishKind(), null);
});
