import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { formatReplayReportMarkdown, runOfflineReplay } from "../src/offline-replay.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLI_ENTRY = join(REPO_ROOT, "dist", "src", "cli.js");

function baseRecord(overrides: Record<string, unknown>): Record<string, unknown> {
	return {
		v: 1,
		at: "2026-12-20T10:00:00.000Z",
		kind: "turn",
		parent: null,
		asked: "",
		slot: null,
		words: [],
		needHash: "hash",
		files: 0,
		labels: [],
		...overrides,
	};
}

function turnRecord(parent: string, task: string, at: string): Record<string, unknown> {
	return baseRecord({
		at,
		kind: "turn",
		parent,
		task,
		turn: {
			cli: "opencode",
			model: "provider/model",
			effort: "high",
			ok: true,
			cancelled: false,
			violation: false,
			resumed: false,
			wallMs: 1_000,
			usage: null,
			quota: null,
		},
	});
}

function runRecord(overrides: Record<string, unknown>): Record<string, unknown> {
	return baseRecord({
		at: "2026-12-20T10:00:01.000Z",
		kind: "run",
		parent: "turn-a",
		asked: "work-1",
		slot: "work-1",
		ranSlot: "work-1",
		harness: "opencode",
		model: "provider/model",
		ok: true,
		outcome: "finished",
		durationMs: 1_000,
		wrote: true,
		...overrides,
	});
}

function account(costUsd: number, provider: string, accountName: string, billing = "api") {
	return {
		version: 1,
		harness: "opencode",
		newInput: 1_000,
		inputTotal: 1_000,
		cacheRead: null,
		cacheWrite: null,
		outputVisible: 500,
		reasoning: null,
		costUsd,
		costOrigin: "opencode",
		cacheAccounting: "separate",
		reasoningAccounting: "separate",
		billing,
		provider,
		account: accountName,
	};
}

function inventedLogLines(): Record<string, unknown>[] {
	return [
		// Task A: verified clean work (cost known).
		turnRecord("turn-a", "secret-task-alpha", "2026-12-20T10:00:00.000Z"),
		runRecord({
			parent: "turn-a",
			runId: "run-a",
			harness: "opencode",
			model: "provider/model-a",
			durationMs: 5_000,
			waited: { ms: 2_000, aloneMs: 2_000 },
			accounting: {
				...account(0.05, "acme-provider", "secret-account@example.com", "api"),
				provider: "acme-provider",
				account: "secret-account@example.com",
			},
			source: { provider: "acme-provider", account: "secret-account@example.com", group: "acme-group", billing: "api" },
			wrote: true,
			changed: ["C:\\secret\\alpha.ts"],
		}),
		runRecord({
			parent: "turn-a",
			runId: "run-audit",
			harness: "codex",
			model: "audit-model",
			ok: true,
			outcome: "finished",
			durationMs: 500,
			audited: "run-a",
			reviewed: ["run-a"],
			clean: true,
			verdict: "clean",
			defects: 0,
			wrote: false,
		}),

		// Task B: delegate failed and parent redid the work -> ONE task with rework.
		turnRecord("turn-b", "secret-task-beta", "2026-12-20T11:00:00.000Z"),
		runRecord({
			at: "2026-12-20T11:00:01.000Z",
			parent: "turn-b",
			runId: "run-b",
			harness: "opencode",
			model: "provider/model-b",
			outcome: "finished",
			durationMs: 4_000,
			waited: { ms: 1_000, aloneMs: 1_000 },
			accounting: account(0.02, "acme-provider", "secret-account@example.com", "subscription"),
			source: { provider: "acme-provider", account: "secret-account@example.com", group: "acme-group", billing: "subscription" },
			wrote: true,
			changed: ["C:\\secret\\beta.ts"],
		}),
		baseRecord({
			at: "2026-12-20T11:00:10.000Z",
			kind: "correction",
			parent: "turn-b",
		}),
		baseRecord({
			at: "2026-12-20T11:00:11.000Z",
			kind: "direct",
			parent: "turn-b",
			direct: "edit",
			file: "C:\\secret\\beta.ts",
			changed: ["C:\\secret\\beta.ts"],
		}),

		// Task C: infrastructure failure (failed run, no tokens, unknown cost).
		turnRecord("turn-c", "secret-task-gamma", "2026-12-20T12:00:00.000Z"),
		runRecord({
			at: "2026-12-20T12:00:01.000Z",
			parent: "turn-c",
			runId: "run-c",
			harness: "codex",
			model: "provider/model-c",
			ok: false,
			outcome: "failed",
			durationMs: 500,
			wrote: false,
		}),

		runRecord({
			at: "2026-12-20T12:05:00.000Z",
			parent: "turn-c",
			runId: "run-c2",
			harness: "codex",
			model: "provider/model-c",
			durationMs: 700,
			wrote: false,
		}),

		// Task D: stopped run (incomplete).
		turnRecord("turn-d", "secret-task-delta", "2026-12-20T13:00:00.000Z"),
		runRecord({
			at: "2026-12-20T13:00:01.000Z",
			parent: "turn-d",
			runId: "run-d",
			harness: "opencode",
			model: "provider/model-d",
			outcome: "stopped",
			stoppedBy: "budget",
			durationMs: 2_000,
			tokens: { input: 10, output: 0 },
			wrote: false,
		}),

		// Task E: record without tokens -> cost unknown (never 0).
		turnRecord("turn-e", "secret-task-epsilon", "2026-12-20T14:00:00.000Z"),
		runRecord({
			at: "2026-12-20T14:00:01.000Z",
			parent: "turn-e",
			runId: "run-e",
			harness: "opencode",
			model: "provider/model-e",
			outcome: "finished",
			durationMs: 1_000,
			waited: { ms: 500, aloneMs: 500 },
			wrote: false,
		}),

		// Task F: two agents with two requests of one turn -> two works.
		turnRecord("turn-f", "secret-task-zeta", "2026-12-20T15:00:00.000Z"),
		runRecord({
			at: "2026-12-20T15:00:01.000Z",
			parent: "turn-f",
			runId: "run-f1",
			harness: "opencode",
			model: "provider/model-f1",
			outcome: "finished",
			durationMs: 3_000,
			accounting: account(0.03, "provider-one", "secret-account-f1", "api"),
			source: { provider: "provider-one", account: "secret-account-f1", group: "group-f1", billing: "api" },
			wrote: true,
			changed: ["C:\\secret\\zeta.ts"],
		}),
		runRecord({
			at: "2026-12-20T15:00:02.000Z",
			parent: "turn-f",
			runId: "run-f2",
			needHash: "another",
			harness: "codex",
			model: "provider/model-f2",
			outcome: "finished",
			durationMs: 4_000,
			accounting: account(0.04, "provider-two", "secret-account-f2", "api"),
			source: { provider: "provider-two", account: "secret-account-f2", group: "group-f2", billing: "api" },
			wrote: true,
			changed: ["C:\\secret\\zeta2.ts"],
		}),
	];
}

function writeLedger(home: string, records: Record<string, unknown>[]): string {
	const path = join(home, "poda", "delegations.jsonl");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
	return path;
}

function snapshotTree(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!existsSync(root)) return out;
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile()) out[relative(root, full).replace(/\\/g, "/")] = readFileSync(full).toString("base64");
		}
	};
	walk(root);
	return out;
}

function runCli(argv: string[], env: NodeJS.ProcessEnv) {
	return spawnSync(process.execPath, [CLI_ENTRY, ...argv], {
		encoding: "utf8",
		env,
		timeout: 20_000,
		windowsHide: true,
	});
}

test("Local block: one row per piece of work, with its retries, its review and nothing guessed", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-local-replay-"));
	try {
		const ledger = writeLedger(sb, inventedLogLines());
		const report = runOfflineReplay({ dataset: "local", localLedgerPath: ledger });
		const block = report.localBlock!;
		assert.equal(block.datasetKind, "local_records");
		assert.equal(block.noRecords, false);
		assert.equal(report.experimentalBlock, null);
		assert.equal(report.syntheticBlock, null);
		assert.equal(block.scenarioCount, 7, "seven works: the audit is the review of one, and the second start of another is its retry");
		const of = (work: number, strategy: string) => block.cells.find((c) => c.scenarioId === "local-work-" + work && c.strategy === strategy)!;
		const seen = (work: number) => of(work, "current_dispatch");

		// Verified by an audit that says nothing of what it cost: the review is not known, not zero.
		assert.deepEqual([seen(1).verifiedCompletion, seen(1).defectsCount, seen(1).meteredCostUsd, seen(1).blockingMs, seen(1).elapsedMs, seen(1).failureKind, seen(1).reviewEffortUsdEq], [true, 0, 0.05, 2_000, 5_000, null, null]);
		// The user corrected it: a quality failure, with one more round and no invented number of defects.
		assert.deepEqual([seen(2).verifiedCompletion, seen(2).failureKind, seen(2).reworkAttempts, seen(2).defectsCount], [false, "quality", 1, null]);
		// It failed, and the same request sent again went well: one work with a retry, that nobody verified.
		assert.deepEqual([seen(3).agentRunCount, seen(3).reworkAttempts, seen(3).failureKind, seen(3).verifiedCompletion], [2, 1, null, null]);
		assert.equal(seen(4).failureKind, "incomplete");
		assert.deepEqual([seen(5).meteredCostUsd, seen(5).apiEquivalentUsd], [null, null], "without tokens the cost is not known");
		assert.deepEqual([seen(6).apiEquivalentUsd, seen(7).apiEquivalentUsd], [0.03, 0.04], "two requests of one turn are two works");

		for (const cell of block.cells) {
			if (cell.strategy === "fixed_direct") assert.deepEqual([cell.epistemicStatus, cell.elapsedMs, cell.apiEquivalentUsd, cell.verifiedCompletion], ["unknown", null, null, null]);
			assert.equal(cell.coordinationUsdEq, null, "not divided among works, so not known");
			if (cell.epistemicStatus !== "observed") assert.deepEqual([cell.verifiedCompletion, cell.defectsCount], [null, null]);
		}
		assert.deepEqual(block.summaries.current_dispatch.failures, { infrastructure: 0, incomplete: 1, quality: 1 });
		assert.equal(block.summaries.current_dispatch.distinctVerifiedTasks, 1);
		assert.equal(block.summaries.current_dispatch.apiEquivalentCostPerVerifiedTaskUsd, null, "one cost is missing");

		// Privacy: no task text, paths, session or run ids, or account names (providers and CLIs only).
		const serialized = JSON.stringify(block) + formatReplayReportMarkdown(report);
		for (const forbidden of ["secret-task", "C:\\\\secret", "run-a", "run-b", "turn-a", "secret-account", "acme-group", "group-f1"]) assert.equal(serialized.includes(forbidden), false, "local block leaked " + forbidden);
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});

test("Local advice sees only what was known before each work, and another agent's result stays unknown", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-local-advice-"));
	try {
		const line = (minute: number, slot: string, costUsd: number, outcome = "finished") => {
			const at = new Date(Date.parse("2026-12-20T10:00:00.000Z") + minute * 60_000).toISOString();
			return runRecord({ at, startedAt: at, parent: "screen:" + minute + ":1", needHash: "need-" + minute, runId: "r-" + minute, slot, ranSlot: slot, model: "provider/" + slot, outcome, durationMs: 1_000, waited: { ms: 0, aloneMs: 0 }, accounting: account(costUsd, "provider-" + slot, "private"), source: { provider: "provider-" + slot, account: "private", group: "private-" + slot, billing: "api" } });
		};
		const cheap = [1, 2, 3].map((minute) => line(minute, "work-1", 0.01));
		const dear = [4, 5, 6].map((minute) => line(minute, "work-2", 0.4));
		const advice = (records: Record<string, unknown>[]) => runOfflineReplay({ dataset: "local", localLedgerPath: writeLedger(sb, records) }).localBlock!.cells.filter((c) => c.strategy === "advisor_4route");

		const cells = advice([...cheap, ...dear, line(7, "work-2", 0.4), line(8, "work-1", 0.01)]);
		assert.deepEqual(cells.slice(0, 3).map((c) => c.epistemicStatus), ["unknown", "unknown", "unknown"], "nobody had history yet");
		assert.deepEqual([cells[6]!.epistemicStatus, cells[6]!.apiEquivalentUsd, cells[6]!.verifiedCompletion], ["unobserved_counterfactual", null, null], "it would have picked the cheap one, which did not do it");
		assert.deepEqual([cells[7]!.epistemicStatus, cells[7]!.apiEquivalentUsd], ["observed", 0.01], "it picks the one that did it");

		// Two failed starts in a row: not available, whatever it cost before.
		const down = advice([...cheap, ...dear, line(7, "work-1", 0, "not_started"), line(8, "work-1", 0, "not_started"), line(9, "work-2", 0.4)]);
		assert.equal(down.at(-1)!.epistemicStatus, "observed", "it picks the one that is there");
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});

test("Local block: an audit of both attempts is charged whole, and an attempt without a reading leaves the quota of the work unknown", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-local-two-"));
	try {
		const at = (minute: number) => new Date(Date.parse("2026-12-20T10:00:00.000Z") + minute * 60_000).toISOString();
		const source = { provider: "openai", account: "private", group: "codex", billing: "plan" };
		const quota = { before: { at: at(0), windows: { "5h": 90 } }, after: { at: at(2), windows: { "5h": 87 } } };
		const run = (minute: number, runId: string, more: Record<string, unknown> = {}) => runRecord({ at: at(minute), startedAt: at(minute - 1), parent: "screen:x:1", runId, durationMs: 60_000, accounting: account(0.05, "openai", "private", "plan"), source, ...more });
		const audit = run(6, "audit", { needHash: "audit", slot: "audit-1", ranSlot: "audit-1", accounting: account(0.1, "other", "private"), source: { ...source, provider: "other", group: "other" }, reviewed: ["one", "two"], clean: true, verdict: "clean", defects: 0, wrote: false });
		const seen = (records: Record<string, unknown>[]) => runOfflineReplay({ dataset: "local", localLedgerPath: writeLedger(sb, records) }).localBlock!;
		const both = seen([run(2, "one", { quota }), run(4, "two"), audit]).cells.find((c) => c.strategy === "current_dispatch")!;
		assert.equal(both.agentRunCount, 2);
		assert.equal(both.reviewEffortUsdEq, 0.1, "both runs it judged are of this work");
		assert.deepEqual(both.quotaDeltaByAccount, { openai: { window5hPp: null, windowWeeklyPp: null } });
		const alone = seen([run(2, "one", { quota })]);
		assert.equal(alone.cells.find((c) => c.strategy === "current_dispatch")!.quotaDeltaByAccount.openai!.window5hPp, 3);
		assert.match(formatReplayReportMarkdown(runOfflineReplay({ dataset: "local", localLedgerPath: writeLedger(sb, [run(2, "one")]) })), /`fixed_direct` \|.*\| N\/D \| N\/D \(1 missing\) \| N\/D \|/, "nobody counted the retries of what was not done");
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});

test("Local replay without a ledger says there are no records and exits 0; `all` never includes local", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-local-empty-"));
	try {
		const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: sb };
		delete env.PODA_LEARNING_DIR;
		const report = runOfflineReplay({ dataset: "local", localLedgerPath: join(sb, "poda", "delegations.jsonl") });
		assert.ok(report.localBlock);
		assert.equal(report.localBlock!.noRecords, true);
		assert.equal(report.localBlock!.scenarioCount, 0);
		assert.ok(report.localBlock!.limitations.some((l) => /No PODA delegation records/.test(l)));
		assert.match(formatReplayReportMarkdown(report), /No delegation records found/);

		const res = runCli(["replay", "--dataset", "local", "--json"], env);
		assert.equal(res.status, 0, res.stderr);
		const parsed = JSON.parse(res.stdout);
		assert.equal(parsed.localBlock.noRecords, true);
		assert.equal(parsed.localBlock.scenarioCount, 0);

		const allReport = runOfflineReplay({ dataset: "all", localLedgerPath: join(sb, "poda", "delegations.jsonl") });
		assert.equal(allReport.localBlock, null);
		const allCli = runCli(["replay", "--dataset", "all", "--json"], env);
		assert.equal(allCli.status, 0, allCli.stderr);
		assert.equal(JSON.parse(allCli.stdout).localBlock, null);
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});

test("`idu-pi advise` and `idu-pi replay` leave an isolated IDU_HOME byte-for-byte unchanged", () => {
	const sb = mkdtempSync(join(tmpdir(), "idu-byte-stable-"));
	try {
		mkdirSync(join(sb, "poda"), { recursive: true });
		writeFileSync(join(sb, "marker.txt"), "do not touch\n", "utf8");
		writeFileSync(join(sb, "poda", "delegations.jsonl"), `${inventedLogLines().map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
		const before = snapshotTree(sb);
		const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: sb };
		delete env.PODA_LEARNING_DIR;
		for (const argv of [
			["advise", "--scenario", "SYN-05-abstain-hard-limits", "--json"],
			["advise", "--help"],
			["replay", "--dataset", "all", "--json"],
			["replay", "--dataset", "experimental", "--json"],
			["replay", "--dataset", "synthetic", "--json"],
			["replay", "--dataset", "local", "--json"],
			["replay", "--help"],
		]) {
			const res = runCli(argv, env);
			assert.equal(res.status, 0, `${argv.join(" ")}: ${res.stderr}`);
		}
		const after = snapshotTree(sb);
		assert.deepEqual(after, before);
	} finally {
		rmSync(sb, { recursive: true, force: true });
	}
});

test("Dispatch code shape: terminal dispatch files do not import routing-advisor/offline-replay; pre-existing poda/controller.ts is the only poda evaluateRouting caller", () => {
	const terminalDir = join(REPO_ROOT, "src", "poda", "terminal");
	const dispatchFiles = [
		"role-pick.ts",
		"delegate-server.ts",
		"agy-acp-bridge.ts",
		"orchestrator.ts",
		"agents.ts",
		"advice.ts",
		"app.ts",
		"manos.ts",
		"delegations.ts",
	];
	for (const file of dispatchFiles) {
		const path = join(terminalDir, file);
		if (!existsSync(path)) continue;
		const text = readFileSync(path, "utf8");
		assert.equal(/routing-advisor|offline-replay/.test(text), false, `${file} must not import the advisor/replay`);
	}
	// Only the new local replay file inside terminal imports the advisor.
	for (const entry of readdirSync(terminalDir, { withFileTypes: true })) {
		if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name === "local-replay.ts") continue;
		const text = readFileSync(join(terminalDir, entry.name), "utf8");
		assert.equal(/routing-advisor|offline-replay/.test(text), false, `${entry.name} unexpectedly imports advisor/replay`);
	}
	// Truth check: the pre-existing poda/controller.ts does import/call evaluateRouting (not touched here).
	const controller = readFileSync(join(REPO_ROOT, "src", "poda", "controller.ts"), "utf8");
	assert.match(controller, /evaluateRouting/);
	const toolDir = join(REPO_ROOT, "src", "idu-tools");
	if (existsSync(toolDir)) {
		for (const entry of readdirSync(toolDir, { withFileTypes: true })) {
			if (!entry.isFile() || !entry.name.endsWith(".ts")) continue;
			const text = readFileSync(join(toolDir, entry.name), "utf8");
			assert.equal(/routing-advisor|offline-replay/.test(text), false, `src/idu-tools/${entry.name} imports advisor/replay`);
		}
	}
});
