import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	P06A_BUDGET,
	P06A_EXECUTORS,
	P06A_POLICY,
	P06A_POLICY_VERSION,
	P06_TASKS,
	P06_TASK_IDS,
	applyP06ReferenceSolution,
	assertP06EngramNamespacesIsolated,
	createP06EngramNamespace,
	createP06TaskFixture,
	evaluateP06PairStart,
	evaluateP06TaskRunUsage,
	verifyP06TaskDetailed,
	type P06BlockUsageState,
	type P06QuotaState,
} from "../src/poda/p06-prep.js";
import {
	buildTraditionalCodexConfigToml,
	buildTraditionalCodexInvocation,
	evaluateP06LivePreflight,
	runP06OfflineReadiness,
	type P06LivePreflightObserved,
} from "../src/poda/p06-runner.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("P06-A: new D0 fixtures start failing and pass deterministic independent verification after reference repair", () => {
	for (const taskId of P06_TASK_IDS) {
		const dir = tmp(`p06-${taskId}-`);
		try {
			const def = createP06TaskFixture(taskId, dir);
			assert.equal(def.dataClass, "D0");
			assert.ok(def.prompt.length > 100);
			const before = verifyP06TaskDetailed(taskId, dir);
			assert.equal(before.passed, false, `${taskId} starter must not pass the oracle`);
			assert.ok(before.defectsCount > 0);
			for (const f of def.files) {
				const content = readFileSync(join(dir, f), "utf8");
				assert.ok(!content.includes("hidden-a-") && !content.includes("hidden-b-"), "hidden vectors must not be in workspace");
			}
			applyP06ReferenceSolution(taskId, dir);
			const after = verifyP06TaskDetailed(taskId, dir);
			assert.equal(after.passed, true, `${taskId} reference solution must pass: ${after.notes.join("; ")}`);
			assert.equal(after.visibleTestsPassed, true);
			assert.ok(after.hiddenVectorResults.every((v) => v.passed));
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

test("P06-A: frozen policy, executor table, budgets and correction rules match the authorized design", () => {
	assert.equal(P06A_POLICY_VERSION, "p06a-policy/v1");
	assert.deepEqual([...P06A_POLICY.taskOrder], ["p06-task-a", "p06-task-b"]);
	assert.deepEqual(P06A_POLICY.executorPolicy.table["p06-task-a"], {
		traditional: "codex-gpt-6.3-astra",
		poda: "codex-gpt-6.3-astra",
	});
	assert.deepEqual(P06A_POLICY.executorPolicy.table["p06-task-b"], {
		traditional: "codex-gpt-6.3-astra",
		poda: "pi-commandcode-deepseek-v4.1-flash",
	});
	assert.equal(P06A_POLICY.fairness.traditionalDelegationOptional, true);
	assert.equal(P06A_POLICY.fairness.traditionalCapabilities.includes("persistent_native_sessions"), true);
	assert.equal(P06A_POLICY.fairness.traditionalCapabilities.includes("coordinated_engram"), true);
	assert.equal(P06A_POLICY.corrections.allowedWithinAuthorizedTaskRun, true);
	assert.equal(P06A_POLICY.corrections.automaticMissionRetriesForbidden, true);
	assert.equal(P06_TASKS["p06-task-a"].purpose, "architecture_and_coordination");
	assert.equal(P06_TASKS["p06-task-b"].purpose, "full_economic_system");
	assert.equal(P06A_BUDGET.additionalUsd, 0);
	assert.equal(P06A_BUDGET.reserve5hPct, 20);
	assert.equal(P06A_BUDGET.reserveWeeklyPct, 25);
	assert.equal(P06A_BUDGET.providerCapsPerBlock["openai-codex"].max5hPp, 5);
	assert.equal(P06A_BUDGET.providerCapsPerBlock["openai-codex"].maxWeeklyPp, 2);
	assert.equal(P06A_BUDGET.providerCapsPerBlock.commandcode.max5hPp, 5);
	assert.equal(P06A_BUDGET.providerCapsPerBlock.commandcode.maxWeeklyPp, 2);
	assert.equal(P06A_BUDGET.taskRun.maxGrossTokens, 800_000);
	assert.equal(P06A_BUDGET.taskRun.maxNewTokens, 160_000);
	assert.equal(P06A_BUDGET.taskRun.maxWallClockMs, 300_000);
	assert.equal(P06A_BUDGET.taskRun.maxGenerativeProcesses, 4);
	assert.equal(P06A_BUDGET.traditional.orchestratorMaxGrossTokens, 400_000);
	assert.equal(P06A_BUDGET.traditional.delegatedWorkersMaxProcesses, 3);
	assert.equal(P06A_BUDGET.poda.controllerGenerativeProcesses, 0);
	assert.equal(P06A_BUDGET.poda.executorMaxGrossTokens, 800_000);
});

test("P06-A: task-run budget evaluator enforces role and cumulative caps", () => {
	const okTraditional = {
		taskId: "p06-task-a" as const,
		arm: "traditional" as const,
		generativeProcesses: 2,
		grossTokens: 300_000,
		newTokens: 60_000,
		wallClockMs: 150_000,
		nativeActivityEvents: 20,
		additionalUsd: 0,
		orchestrator: { generativeProcesses: 1, grossTokens: 180_000, newTokens: 35_000, wallClockMs: 100_000, nativeActivityEvents: 15 },
		workers: { generativeProcesses: 1, grossTokens: 120_000, newTokens: 25_000, wallClockMs: 50_000, nativeActivityEvents: 5 },
	};
	assert.deepEqual(evaluateP06TaskRunUsage(okTraditional), []);
	assert.ok(
		evaluateP06TaskRunUsage({
			...okTraditional,
			grossTokens: P06A_BUDGET.taskRun.maxGrossTokens + 1,
		}).includes("taskRun.grossTokens 800001>800000"),
	);
	assert.ok(evaluateP06TaskRunUsage({ ...okTraditional, newTokens: 160_001 }).some((v) => v.startsWith("taskRun.newTokens")));
	assert.ok(evaluateP06TaskRunUsage({ ...okTraditional, wallClockMs: 300_001 }).some((v) => v.startsWith("taskRun.wallClockMs")));
	assert.ok(evaluateP06TaskRunUsage({ ...okTraditional, nativeActivityEvents: 61 }).some((v) => v.startsWith("taskRun.nativeActivityEvents")));
	assert.ok(evaluateP06TaskRunUsage({ ...okTraditional, generativeProcesses: 5 }).some((v) => v.startsWith("taskRun.generativeProcesses")));
	assert.ok(evaluateP06TaskRunUsage({ ...okTraditional, additionalUsd: 0.01 }).some((v) => v.includes("additionalUsd")));
	assert.ok(
		evaluateP06TaskRunUsage({
			...okTraditional,
			orchestrator: { ...okTraditional.orchestrator, generativeProcesses: 2 },
		}).includes("traditional.orchestrator.processes"),
	);
	assert.ok(
		evaluateP06TaskRunUsage({
			...okTraditional,
			workers: { ...okTraditional.workers, grossTokens: 400_001 },
		}).includes("traditional.workers.grossTokens"),
	);
	const okPoda = {
		taskId: "p06-task-b" as const,
		arm: "poda" as const,
		generativeProcesses: 1,
		grossTokens: 100_000,
		newTokens: 20_000,
		wallClockMs: 60_000,
		nativeActivityEvents: 5,
		additionalUsd: 0,
		controller: { generativeProcesses: 0, grossTokens: 0, newTokens: 0, wallClockMs: 0, nativeActivityEvents: 0 },
		executor: { generativeProcesses: 1, grossTokens: 100_000, newTokens: 20_000, wallClockMs: 60_000, nativeActivityEvents: 5 },
	};
	assert.deepEqual(evaluateP06TaskRunUsage(okPoda), []);
	assert.ok(
		evaluateP06TaskRunUsage({
			...okPoda,
			controller: { ...okPoda.controller, grossTokens: 1 },
		}).includes("poda.controller.grossTokens"),
	);
});

function baseBlockUsage(): P06BlockUsageState {
	return {
		taskRunsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: {
			openaiCodex: { shortPp: 0, weeklyPp: 0 },
			commandcode: { shortPp: 0, weeklyPp: 0 },
		},
	};
}
function baseQuota(): P06QuotaState {
	return {
		fresh: true,
		openaiCodex: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		commandcode: { remaining5hPct: 80, remainingWeeklyPct: 80 },
	};
}

test("P06-A: pair-start gate enforces Task A priority, reserve margin, unknown fail-closed, block caps and $0", () => {
	const block = baseBlockUsage();
	const quota = baseQuota();
	const notDone = { traditional: false, poda: false };
	assert.equal(
		evaluateP06PairStart({ taskId: "p06-task-b", arm: "traditional", blockUsage: block, quota, taskACompletedArms: notDone }).allowed,
		false,
	);
	const taskBReasons = evaluateP06PairStart({ taskId: "p06-task-b", arm: "poda", blockUsage: block, quota, taskACompletedArms: notDone }).reasons;
	assert.ok(taskBReasons.some((r) => r.includes("Task B blocked until Task A is completed in both arms")));
	const doneA = { traditional: true, poda: true };
	assert.equal(
		evaluateP06PairStart({ taskId: "p06-task-b", arm: "poda", blockUsage: block, quota, taskACompletedArms: doneA }).allowed,
		true,
	);
	// Worst-case reserve margin: cap 5 / reserve 20 => need remaining >= 25 when block unused.
	const lowShort: P06QuotaState = { ...quota, openaiCodex: { remaining5hPct: 24.99, remainingWeeklyPct: 80 } };
	assert.ok(
		evaluateP06PairStart({ taskId: "p06-task-a", arm: "traditional", blockUsage: block, quota: lowShort, taskACompletedArms: doneA }).reasons.some((r) =>
			r.includes("short-window reserve margin"),
		),
	);
	const lowWeekly: P06QuotaState = { ...quota, openaiCodex: { remaining5hPct: 80, remainingWeeklyPct: 26.99 } };
	assert.ok(
		evaluateP06PairStart({ taskId: "p06-task-a", arm: "poda", blockUsage: block, quota: lowWeekly, taskACompletedArms: doneA }).reasons.some((r) =>
			r.includes("weekly reserve margin"),
		),
	);
	// After block usage, remaining allowance shrinks.
	const usedBlock: P06BlockUsageState = {
		...block,
		providerUsagePp: { openaiCodex: { shortPp: 4, weeklyPp: 1 }, commandcode: { shortPp: 0, weeklyPp: 0 } },
	};
	const quotaAfter: P06QuotaState = { ...quota, openaiCodex: { remaining5hPct: 22, remainingWeeklyPct: 26 } };
	// remaining allowance = 1 short / 1 weekly => need 21 short / 26 weekly -> passes at 22/26
	assert.equal(
		evaluateP06PairStart({ taskId: "p06-task-a", arm: "traditional", blockUsage: usedBlock, quota: quotaAfter, taskACompletedArms: doneA }).allowed,
		true,
	);
	// Unknown or stale quota fails closed.
	assert.ok(
		evaluateP06PairStart({ taskId: "p06-task-a", arm: "traditional", blockUsage: block, quota: { ...quota, fresh: false }, taskACompletedArms: doneA }).reasons.some((r) =>
			r.includes("not fresh"),
		),
	);
	assert.ok(
		evaluateP06PairStart({
			taskId: "p06-task-a",
			arm: "traditional",
			blockUsage: block,
			quota: { ...quota, commandcode: { remaining5hPct: null, remainingWeeklyPct: null } },
			taskACompletedArms: doneA,
		}).allowed,
	);
	assert.ok(
		evaluateP06PairStart({
			taskId: "p06-task-b",
			arm: "poda",
			blockUsage: block,
			quota: { ...quota, commandcode: { remaining5hPct: null, remainingWeeklyPct: null } },
			taskACompletedArms: doneA,
		}).reasons.some((r) => r.includes("commandcode quota")),
	);
	// Block cap, additional USD and unknown provider usage fail closed.
	assert.ok(
		evaluateP06PairStart({
			taskId: "p06-task-a",
			arm: "traditional",
			blockUsage: { ...block, taskRunsStarted: 4 },
			quota,
			taskACompletedArms: doneA,
		}).reasons.some((r) => r.includes("block.maxTaskRuns")),
	);
	assert.ok(
		evaluateP06PairStart({
			taskId: "p06-task-a",
			arm: "traditional",
			blockUsage: { ...block, additionalUsd: 0.01 },
			quota,
			taskACompletedArms: doneA,
		}).reasons.some((r) => r.includes("additional USD")),
	);
	assert.ok(
		evaluateP06PairStart({
			taskId: "p06-task-a",
			arm: "traditional",
			blockUsage: { ...block, providerUsagePp: { openaiCodex: { shortPp: null, weeklyPp: 0 }, commandcode: { shortPp: 0, weeklyPp: 0 } } },
			quota,
			taskACompletedArms: doneA,
		}).reasons.some((r) => r.includes("quota usage unknown")),
	);
});

test("P06-A: Engram namespaces are unique, inside the run root and separate from the real Engram store", () => {
	const root = tmp("p06-engram-");
	try {
		const namespaces = [
			createP06EngramNamespace(root, "traditional", "p06-task-a"),
			createP06EngramNamespace(root, "poda", "p06-task-a"),
			createP06EngramNamespace(root, "traditional", "p06-task-b"),
			createP06EngramNamespace(root, "poda", "p06-task-b"),
		];
		assert.equal(new Set(namespaces.map((n) => n.projectId)).size, 4);
		assert.equal(new Set(namespaces.map((n) => n.dataDir)).size, 4);
		assert.equal(new Set(namespaces.map((n) => n.env.ENGRAM_DATA_DIR)).size, 4);
		const ok = assertP06EngramNamespacesIsolated(namespaces, root);
		assert.equal(ok.isolated, true, ok.reasons.join("; "));
		const dup = assertP06EngramNamespacesIsolated([namespaces[0], namespaces[0]], root);
		assert.equal(dup.isolated, false);
		const real = join(root, ".engram");
		const overlap = assertP06EngramNamespacesIsolated([{ ...namespaces[0], dataDir: join(real, "project") }], root, real);
		assert.equal(overlap.isolated, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P06-A: traditional Codex route config and safe invocation contract", () => {
	const toml = buildTraditionalCodexConfigToml();
	assert.ok(toml.includes("[mcp_servers.idu-pi]"));
	assert.ok(toml.includes("mcp-server.js"));
	assert.ok(toml.includes("[mcp_servers.engram]"));
	assert.ok(toml.includes("--tools=agent"));
	assert.ok(toml.includes('model = "gpt-6.3-astra"'));
	assert.ok(toml.includes('model_reasoning_effort = "medium"'));
	assert.ok(toml.includes('service_tier = "fast"'));
	assert.ok(toml.includes('sandbox_mode = "workspace-write"'));
	assert.ok(toml.includes('approval_policy = "never"'));
	const live = buildTraditionalCodexInvocation({ taskId: "p06-task-a", prompt: P06_TASKS["p06-task-a"].prompt });
	assert.equal(live.command, "codex");
	assert.ok(live.args.includes("exec"));
	assert.ok(live.args.includes("--json"));
	assert.ok(!live.args.includes("--dangerously-bypass-approvals-and-sandbox"));
});

function goodPreflightObserved(): P06LivePreflightObserved {
	return {
		observedAt: new Date().toISOString(),
		piVersion: "1.10.0",
		codexVersion: "codex-cli 0.177.4",
		codexLoginOk: true,
		commandCodeGate: {
			safe: true,
			remaining5hPct: 80,
			remainingWeeklyPct: 80,
			purchasedCredits: 0,
			monthlyCredits: 30,
			belowThreshold: false,
			windowLimitsLimited: true,
		},
		commandCodeSubscription: { httpStatus: 200, planId: "individual-goat", active: true },
		commandCodeModels: { httpStatus: 200, exactModelPresent: true },
		codexQuota: {
			harness: "codex",
			stale: false,
			unknownReason: null,
			remaining5hPct: 80,
			remainingWeeklyPct: 80,
			plan: "plus",
		},
		codexWham: { httpStatus: 200, plan: "plus", hasCredits: false },
		codexAuth: { hasAccessToken: true, hasOpenAiApiKey: false, expMinutesRemaining: 1000 },
		codexCatalog: { exactSlugFound: true, supportedInApi: true, hasMedium: true, hasFast: true },
		accounts: { commandCodeLabel: "cc-test", codexLabel: "cx-test" },
	};
}

test("P06-A: live preflight evaluator passes fresh environment and fails closed on quotas/credentials/models", () => {
	const good = goodPreflightObserved();
	const ok = evaluateP06LivePreflight(good);
	assert.equal(ok.passed, true, ok.failures.join("; "));
	assert.equal(ok.checks.provider_headroom_openaiCodex, true);
	assert.equal(ok.checks.provider_headroom_commandcode, true);
	const cases: Array<(o: P06LivePreflightObserved) => void> = [
		(o) => {
			o.piVersion = "1.9.0";
		},
		(o) => {
			o.codexVersion = "codex-cli 0.177.3";
		},
		(o) => {
			o.commandCodeGate.safe = false;
		},
		(o) => {
			o.codexQuota.stale = true;
		},
		(o) => {
			o.codexQuota.remaining5hPct = 24.9;
		},
		(o) => {
			o.commandCodeGate.remainingWeeklyPct = 26.9;
		},
		(o) => {
			o.codexWham.hasCredits = true;
		},
		(o) => {
			o.codexAuth.expMinutesRemaining = 10;
		},
		(o) => {
			o.codexCatalog.hasFast = false;
		},
		(o) => {
			o.accounts.codexLabel = null;
		},
	];
	for (const mutate of cases) {
		const observed = structuredClone(good);
		mutate(observed);
		const res = evaluateP06LivePreflight(observed);
		assert.equal(res.passed, false, `expected failure for ${mutate.toString()}`);
		assert.ok(res.failures.length > 0);
	}
});

test("P06-A: offline readiness runs both pairs through real routes with simulated transports and zero generative calls", async () => {
	const root = tmp("p06-readiness-");
	try {
		const result = await runP06OfflineReadiness({ rootDir: root });
		assert.equal(result.readyForAuthorization, true, result.failures.join("; "));
		assert.equal(result.offlineSimulation, true);
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.runs.length, 4);
		assert.deepEqual(
			result.runs.map((r) => `${r.taskId}:${r.arm}:${r.executorId}`),
			[
				"p06-task-a:traditional:codex-gpt-6.3-astra",
				"p06-task-a:poda:codex-gpt-6.3-astra",
				"p06-task-b:traditional:codex-gpt-6.3-astra",
				"p06-task-b:poda:pi-commandcode-deepseek-v4.1-flash",
			],
		);
		assert.ok(result.runs.every((r) => r.passed && r.verification.passed));
		assert.equal(result.engramIsolation.isolated, true);
		const report = readFileSync(join(root, "artifacts", "REPORT.md"), "utf8");
		assert.match(report, /READY FOR OPERATOR AUTHORIZATION/);
		assert.match(report, /strong aggregate match, pending individual confirmation/);
		const engramDirs = result.engramIsolation.namespaces.map((n) => n.dataDirLabel);
		assert.equal(new Set(engramDirs).size, 4);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
