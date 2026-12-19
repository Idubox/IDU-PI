import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	P06A_BUDGET,
	P06A_COUNTERBALANCED_REPEAT_PLAN,
	P06A_EXECUTORS,
	P06A_POLICY,
	P06A_POLICY_VERSION,
	P06B_BUDGET,
	P06B_POLICY,
	P06B_POLICY_VERSION,
	P06B_RUN_ID,
	P06_DEVELOPMENT_PROVIDER_IDENTITY,
	P06_PROVIDER_BINDINGS,
	P06_TASKS,
	P06_TASK_IDS,
	P06_VERIFIER_ID,
	applyP06ReferenceSolution,
	assertP06EngramNamespacesIsolated,
	createP06EngramNamespace,
	createP06TaskFixture,
	evaluateP06GenerativeContinuationGate,
	evaluateP06PairStart,
	evaluateP06TaskBBlockStart,
	evaluateP06TaskRunUsage,
	verifyP06TaskDetailed,
	type P06BlockUsageState,
	type P06QuotaState,
} from "../src/poda/p06-prep.js";
import {
	buildP06CodexInstrumentationFromRollout,
	buildP06PiInstrumentationFromAggregate,
	buildP06VerificationSummary,
	normalizeP06Verification,
	parseP06CliStream,
} from "../src/poda/p06-instrumentation.js";
import {
	buildTraditionalCodexConfigToml,
	buildTraditionalCodexInvocation,
	checkP06WorkerEnvCredentialIsolation,
	evaluateP06LivePreflight,
	evaluateP06TaskBLivePreflight,
	runP06OfflineReadiness,
	runP06TaskBOfflineReadiness,
	writeP06HistoricalCorrectionsAppendOnly,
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
		providerAttestation: {
			commandcode: {
				provider: P06_PROVIDER_BINDINGS.commandcode.provider,
				endpoint: P06_PROVIDER_BINDINGS.commandcode.endpoint,
				requestedModel: P06_PROVIDER_BINDINGS.commandcode.requestedModel,
				accountLabel: "cc-test",
				subscriptionLabel: "cc-sub-test",
			},
			codex: {
				provider: P06_PROVIDER_BINDINGS.openaiCodex.provider,
				endpoint: P06_PROVIDER_BINDINGS.openaiCodex.endpoint,
				requestedModel: P06_PROVIDER_BINDINGS.openaiCodex.requestedModel,
				accountLabel: "cx-test",
				subscriptionLabel: "cx-sub-test",
			},
			workerEnvIsolatedFromDevelopmentOpenCodeGo: true,
			forbiddenWorkerEnvKeysDetected: [],
			noProviderOrAccountCrossBinding: true,
			silentFallbackForbidden: true,
		},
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
		(o) => {
			o.providerAttestation!.commandcode.provider = "opencode-go";
		},
		(o) => {
			o.providerAttestation!.commandcode.endpoint = "https://example.invalid/v1";
		},
		(o) => {
			o.providerAttestation!.codex.requestedModel = "deepseek-v4.1-flash";
		},
		(o) => {
			o.providerAttestation!.codex.accountLabel = "cc-test";
			o.accounts.codexLabel = "cc-test";
		},
		(o) => {
			o.providerAttestation!.commandcode.subscriptionLabel = null;
		},
		(o) => {
			o.providerAttestation!.workerEnvIsolatedFromDevelopmentOpenCodeGo = false;
			o.providerAttestation!.forbiddenWorkerEnvKeysDetected = ["OPENCODE_API_KEY"];
		},
		(o) => {
			o.providerAttestation!.noProviderOrAccountCrossBinding = false;
		},
		(o) => {
			o.providerAttestation!.silentFallbackForbidden = false;
		},
	];
	for (const mutate of cases) {
		const observed = structuredClone(good);
		mutate(observed);
		const res = evaluateP06LivePreflight(observed);
		assert.equal(res.passed, false, `expected failure for ${mutate.toString()}`);
		assert.ok(res.failures.length > 0);
	}
	const taskB = evaluateP06TaskBLivePreflight(good);
	assert.equal(taskB.passed, true, taskB.failures.join("; "));
	assert.equal(taskB.checks.task_b_block_headroom_with_reserves, true);
	assert.equal(taskB.checks.task_a_pair_headroom_with_reserves, undefined);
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

test("P06-A.1: instrumentation separates CLI events, turn events, model calls and tool calls; cache records first/subsequent evolution", () => {
	const stdout = [
		JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
		JSON.stringify({ type: "turn.started" }),
		JSON.stringify({ type: "item.started" }),
		JSON.stringify({ type: "item.completed" }),
		JSON.stringify({ type: "item.started" }),
		JSON.stringify({ type: "item.completed" }),
		JSON.stringify({
			type: "turn.completed",
			usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 30, output_tokens_details: { reasoning_tokens: 0 } },
		}),
	].join("\n");
	const cli = parseP06CliStream(stdout);
	assert.equal(cli.cliEvents, 7);
	assert.equal(cli.threadStartedEvents, 1);
	assert.equal(cli.turnCompletedEvents, 1);
	assert.equal(cli.itemStartedEvents, 2);
	assert.equal(cli.itemCompletedEvents, 2);
	assert.equal(cli.lastTurnCompletedUsage?.inputTokens, 1200);

	const rollout = [
		JSON.stringify({ type: "session_meta", payload: { id: "thread-1", cli_version: "0.177.4" } }),
		JSON.stringify({
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 },
					total_token_usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 10 },
				},
			},
		}),
		JSON.stringify({
			type: "event_msg",
			payload: {
				type: "token_count",
				info: {
					last_token_usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 30, reasoning_output_tokens: 0 },
					total_token_usage: { input_tokens: 2200, cached_input_tokens: 1300, output_tokens: 80, reasoning_output_tokens: 10 },
				},
			},
		}),
		JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec" } }),
		JSON.stringify({ type: "response_item", payload: { type: "custom_tool_call", name: "exec" } }),
	].join("\n");
	const inst = buildP06CodexInstrumentationFromRollout(rollout, { cli });
	assert.equal(inst.activity.cliEvents, 7);
	assert.equal(inst.activity.turnCompletedEvents, 1);
	assert.equal(inst.activity.nativeTurnEvents, 1);
	assert.equal(inst.activity.modelCallsObserved, 2);
	assert.equal(inst.activity.modelCallsEvidence, "codex_rollout_token_usage_records");
	assert.equal(inst.activity.toolCallsObserved, 2);
	assert.equal(inst.activity.toolCallsEvidence, "codex_rollout_tool_call_items");
	assert.equal(inst.cache.semantics, "codex_inclusive");
	assert.equal(inst.cache.perCallCertainty, "native_per_call");
	assert.equal(inst.cache.firstStepCacheReuseRatio, 0.4);
	assert.equal(inst.cache.cacheEvolution.length, 2);
	assert.equal(inst.cache.firstCall?.newTokens, 650);
	assert.equal(inst.cache.subsequentCalls.newTokens, 330);
	assert.equal(inst.cache.phases.initialization.newTokens, 650);
	assert.equal(inst.cache.phases.execution.newTokens, 330);
	assert.equal(inst.cache.phases.continuity.calls, 0);
	assert.equal(inst.cache.totals.grossTokens, 2280);
	assert.equal(inst.cache.totals.newTokens, 980);
	assert.equal(inst.cache.totals.cachedInputTokens, 1300);
	assert.equal(inst.cache.totals.outputTokens, 80);
	assert.equal(inst.cache.totals.reasoningTokens, 10);

	const pi = buildP06PiInstrumentationFromAggregate({
		tokens: { inputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0 },
		streamTurnEvents: 1,
	});
	assert.equal(pi.cache.semantics, "pi_additive");
	assert.equal(pi.cache.perCallCertainty, "aggregate_only");
	assert.equal(pi.cache.totals.grossTokens, 110);
	assert.equal(pi.cache.totals.newTokens, 30);
	assert.equal(pi.cache.totals.cachedInputTokens, 80);
	assert.equal(pi.activity.turnEndEvents, 1);
	assert.equal(pi.activity.nativeTurnEvents, 1);
	assert.equal(pi.activity.modelCallsObserved, null);
	assert.equal(pi.activity.modelCallsEvidence, "pi_turn_end_not_proven_1to1");
});

test("P06-A.1: verification verdict representation is canonical and every executed verification is counted", () => {
	const traditional = normalizeP06Verification(
		{ passed: true, defectsCount: 0, evidenceRefs: ["hidden-a-1"], notes: ["ok"] },
		{ source: "offline_runner_verifier", verifierId: P06_VERIFIER_ID, executed: true, usesModelInference: false },
	);
	const podaController = normalizeP06Verification(
		{ executed: true, verifiedPass: true, defectsCount: 0, verifierId: P06_VERIFIER_ID, evidenceRefs: ["hidden-a-1"], notes: ["ok"] },
		{ source: "controller_verifier", usesModelInference: false },
	);
	const podaExternal = normalizeP06Verification(
		{ passed: true, defectsCount: 0 },
		{ source: "external_runner_verifier", verifierId: P06_VERIFIER_ID, executed: true, usesModelInference: false },
	);
	assert.equal(traditional.verdict, "PASS");
	assert.equal(podaController.verdict, "PASS");
	assert.equal(podaExternal.verdict, "PASS");
	const single = buildP06VerificationSummary([traditional], { verifierId: P06_VERIFIER_ID });
	assert.equal(single.verdict, "PASS");
	assert.equal(single.executionsCount, 1);
	const poda = buildP06VerificationSummary([podaController, podaExternal], { verifierId: P06_VERIFIER_ID });
	assert.equal(poda.verdict, "PASS");
	assert.equal(poda.executionsCount, 2);
	assert.equal(poda.executions.length, 2);
	assert.equal(poda.passed, true);
	assert.deepEqual(poda.verifierIds, [P06_VERIFIER_ID]);
	const failed = normalizeP06Verification({ executed: true, verifiedPass: false, defectsCount: 2 }, { source: "controller_verifier", verifierId: P06_VERIFIER_ID });
	assert.equal(failed.verdict, "FAIL");
	assert.equal(buildP06VerificationSummary([failed]).verdict, "FAIL");
	assert.equal(buildP06VerificationSummary([]).verdict, "NOT_RUN");
});

test("P06-A.1: provider/account/credential isolation rejects OpenCode Go credentials in experimental worker env", () => {
	const dirty = checkP06WorkerEnvCredentialIsolation({
		PATH: "x",
		OPENCODE_API_KEY: "secret-not-persisted",
		OPENCODE_AUTH_TOKEN: "secret-not-persisted",
		OPENCODE_SESSION_ID: "session-id-not-credential",
		COMMANDCODE_API_KEY: "allowed-only-for-assigned-commandcode-worker",
	});
	assert.equal(dirty.isolated, false);
	assert.deepEqual(dirty.forbiddenKeysDetected, ["OPENCODE_API_KEY", "OPENCODE_AUTH_TOKEN"]);
	const clean = checkP06WorkerEnvCredentialIsolation({
		PATH: "x",
		OPENCODE_SESSION_ID: "session-id-not-credential",
		COMMANDCODE_API_KEY: "allowed-only-for-assigned-commandcode-worker",
	});
	assert.equal(clean.isolated, true);
	assert.deepEqual(clean.forbiddenKeysDetected, []);
});

test("P06-A.1/P06-B: independent Task B policy, cumulative budget, fixed order and control_failure authorization gate", () => {
	assert.equal(P06B_POLICY_VERSION, "p06b-policy/v1");
	assert.equal(P06B_RUN_ID, "p06-b-live-01");
	assert.equal(P06B_POLICY.runId, "p06-b-live-01");
	assert.deepEqual([...P06B_POLICY.armOrder], ["poda", "traditional"]);
	assert.deepEqual(P06B_POLICY.executorPolicy.table["p06-task-b"], {
		traditional: "codex-gpt-6.3-astra",
		poda: "pi-commandcode-deepseek-v4.1-flash",
	});
	assert.equal(P06B_POLICY.fairness.traditionalDelegationOptional, true);
	assert.equal(P06B_POLICY.fairness.traditionalDelegationFullyAvailable, true);
	assert.equal(P06B_POLICY.authorization.controlFailureRequiresNewAuthorizationBeforeAnyGenerativeRun, true);
	assert.equal(P06B_POLICY.forbidden.silentFallbackBetweenProviders, true);
	assert.equal(P06B_POLICY.forbidden.providerOrAccountCrossBinding, true);
	assert.equal(P06B_POLICY.cachePolicy.providerCachesAssumedEquivalent, false);
	assert.equal(P06B_POLICY.cachePolicy.noGenerativeWarmupWithoutAuthorization, true);
	assert.equal(P06B_POLICY.cachePolicy.counterbalancedTaskARepeatPreparedNotExecuted, true);
	assert.equal(P06_PROVIDER_BINDINGS.openaiCodex.provider, "openai-codex");
	assert.equal(P06_PROVIDER_BINDINGS.openaiCodex.endpoint, "https://chatgpt.com/backend-api/codex/responses");
	assert.equal(P06_PROVIDER_BINDINGS.openaiCodex.requestedModel, "gpt-6.3-astra");
	assert.equal(P06_PROVIDER_BINDINGS.commandcode.provider, "commandcode");
	assert.equal(P06_PROVIDER_BINDINGS.commandcode.endpoint, "https://api.commandcode.ai/provider/v1");
	assert.equal(P06_PROVIDER_BINDINGS.commandcode.requestedModel, "deepseek/deepseek-v4.1-flash");
	assert.equal(P06_DEVELOPMENT_PROVIDER_IDENTITY.provider, "opencode-go");
	assert.equal(P06_DEVELOPMENT_PROVIDER_IDENTITY.requestedModel, "deepseek-v4.1-flash");
	assert.notEqual(P06_DEVELOPMENT_PROVIDER_IDENTITY.provider, P06_PROVIDER_BINDINGS.commandcode.provider);
	assert.equal(P06A_COUNTERBALANCED_REPEAT_PLAN.status, "prepared_not_executed");
	assert.deepEqual([...P06A_COUNTERBALANCED_REPEAT_PLAN.proposedCounterbalancedOrder], ["poda", "traditional"]);
	assert.equal(P06A_COUNTERBALANCED_REPEAT_PLAN.executed, false);

	assert.equal(P06B_BUDGET.additionalUsd, 0);
	assert.equal(P06B_BUDGET.reserve5hPct, 20);
	assert.equal(P06B_BUDGET.reserveWeeklyPct, 25);
	assert.deepEqual(P06B_BUDGET.providerCapsPerBlock["openai-codex"], { max5hPp: 5, maxWeeklyPp: 2 });
	assert.deepEqual(P06B_BUDGET.providerCapsPerBlock.commandcode, { max5hPp: 5, maxWeeklyPp: 2 });
	assert.equal(P06B_BUDGET.block.maxTaskRuns, 2);
	assert.equal(P06B_BUDGET.block.maxGenerativeProcesses, 8);
	assert.equal(P06B_BUDGET.block.maxGrossTokens, 1_600_000);
	assert.equal(P06B_BUDGET.block.maxNewTokens, 320_000);
	assert.equal(P06B_BUDGET.block.maxWallClockMs, 600_000);
	assert.equal(P06B_BUDGET.block.maxNativeActivityEvents, 120);
	assert.equal(P06B_BUDGET.taskRun.maxGrossTokens, 800_000);
	assert.equal(P06B_BUDGET.taskRun.maxNewTokens, 160_000);
	assert.equal(P06B_BUDGET.taskRun.maxWallClockMs, 300_000);
	assert.equal(P06B_BUDGET.taskRun.maxGenerativeProcesses, 4);
	assert.equal(P06B_BUDGET.taskRun.maxNativeActivityEvents, 60);

	const quota = baseQuota();
	const block = baseBlockUsage();
	const none = { traditional: false, poda: false };
	assert.equal(
		evaluateP06TaskBBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: none, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		false,
	);
	assert.equal(
		evaluateP06TaskBBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: none, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		true,
	);
	assert.equal(
		evaluateP06TaskBBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: true }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		true,
	);
	assert.ok(
		evaluateP06TaskBBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: { traditional: false, poda: true }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).reasons.some((r) =>
			r.includes("already completed"),
		),
	);
	assert.ok(
		evaluateP06TaskBBlockStart({ arm: "poda", blockUsage: { ...block, taskRunsStarted: 2 }, quota, completedArms: none, priorControlFailure: false, newAuthorizationReference: "auth-1" }).reasons.some((r) =>
			r.includes("block.maxTaskRuns"),
		),
	);
	assert.ok(
		evaluateP06TaskBBlockStart({ arm: "poda", blockUsage: block, quota: { ...quota, commandcode: { remaining5hPct: 24.9, remainingWeeklyPct: 80 } }, completedArms: none, priorControlFailure: false, newAuthorizationReference: "auth-1" }).reasons.some((r) =>
			r.includes("short-window reserve margin"),
		),
	);
	assert.ok(
		evaluateP06TaskBBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: none, priorControlFailure: true, newAuthorizationReference: null }).reasons.some((r) =>
			r.includes("control_failure requires a new explicit operator authorization"),
		),
	);
	assert.ok(
		evaluateP06TaskBBlockStart({
			arm: "poda",
			blockUsage: block,
			quota,
			completedArms: none,
			priorControlFailure: true,
			newAuthorizationReference: "auth-2",
			priorAuthorizationReference: "auth-1",
			priorRunId: "p06-b-live-01",
			newRunId: "p06-b-live-01",
		}).reasons.some((r) => r.includes("new RunId")),
	);
	assert.equal(
		evaluateP06TaskBBlockStart({
			arm: "poda",
			blockUsage: block,
			quota,
			completedArms: none,
			priorControlFailure: true,
			newAuthorizationReference: "auth-2",
			priorAuthorizationReference: "auth-1",
			priorRunId: "p06-b-live-01",
			newRunId: "p06-b-live-02",
		}).allowed,
		true,
	);
	assert.equal(evaluateP06GenerativeContinuationGate({ priorControlFailure: false, newAuthorizationReference: null }).allowed, true);
	assert.equal(evaluateP06GenerativeContinuationGate({ priorControlFailure: true, newAuthorizationReference: "same", priorAuthorizationReference: "same" }).allowed, false);
});

test("P06-B: offline readiness runs Task B PODA then traditional with corrected instrumentation and append-only historical corrections", async () => {
	const root = tmp("p06-b-readiness-");
	try {
		const result = await runP06TaskBOfflineReadiness({ rootDir: root });
		assert.equal(result.readyForAuthorization, true, result.failures.join("; "));
		assert.equal(result.offlineSimulation, true);
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.policyVersion, "p06b-policy/v1");
		assert.equal(result.targetBlockRunId, "p06-b-live-01");
		assert.equal(result.runs.length, 2);
		assert.deepEqual(
			result.runs.map((r) => `${r.taskId}:${r.arm}:${r.executorId}`),
			[
				"p06-task-b:poda:pi-commandcode-deepseek-v4.1-flash",
				"p06-task-b:traditional:codex-gpt-6.3-astra",
			],
		);
		const [poda, traditional] = result.runs;
		assert.ok(poda.passed && traditional.passed);
		assert.equal(poda.verification.verdict, "PASS");
		assert.equal(poda.verification.executionsCount, 2);
		assert.equal(traditional.verification.verdict, "PASS");
		assert.equal(traditional.verification.executionsCount, 1);
		assert.equal(poda.usage.cache?.semantics, "pi_additive");
		assert.equal(poda.usage.cache?.perCallCertainty, "aggregate_only");
		assert.equal(poda.usage.activity?.turnEndEvents, 1);
		assert.equal(poda.usage.activity?.nativeTurnEvents, 1);
		assert.equal(poda.usage.activity?.modelCallsObserved, null);
		assert.equal(poda.usage.activity?.modelCallsEvidence, "pi_turn_end_not_proven_1to1");
		assert.equal(traditional.usage.cache?.semantics, "codex_inclusive");
		assert.equal(traditional.usage.cache?.perCallCertainty, "native_per_call");
		assert.equal(traditional.usage.cache?.firstCall?.cachedInputTokens, 9000);
		assert.equal(traditional.usage.activity?.cliEvents, 2);
		assert.equal(traditional.usage.activity?.turnCompletedEvents, 1);
		assert.equal(traditional.usage.activity?.nativeTurnEvents, 1);
		assert.equal(traditional.usage.activity?.modelCallsObserved, 1);
		assert.equal(traditional.usage.activity?.toolCallsObserved, 1);
		assert.equal(traditional.usage.grossTokens, 12500);
		assert.equal(traditional.usage.newTokens, 3500);
		assert.equal(poda.usage.grossTokens, 30);
		assert.equal(poda.usage.newTokens, 30);
		assert.equal(result.engramIsolation.isolated, true);
		assert.ok(result.engramIsolation.namespaces.every((n) => n.projectId.startsWith("p06-b-")));

		const report = readFileSync(join(root, "artifacts", "REPORT.md"), "utf8");
		assert.match(report, /PODA P06-B - offline readiness report/);
		assert.match(report, /READY FOR OPERATOR AUTHORIZATION/);
		assert.match(report, /Frozen arm order/);
		assert.match(report, /zero experimental generative calls/);
		assert.match(report, /historical-corrections\.appendonly\.jsonl/);
		const frozen = JSON.parse(readFileSync(join(root, "artifacts", "frozen-policy.json"), "utf8"));
		assert.equal(frozen.policyVersion, "p06b-policy/v1");
		assert.equal(frozen.budget.block.maxTaskRuns, 2);
		assert.equal(frozen.cachePolicy.providerCachesAssumedEquivalent, false);

		const correctionsPath = result.historicalCorrectionsPath;
		const firstContent = readFileSync(correctionsPath, "utf8");
		const lines = firstContent.trim().split(/\r?\n/).map((l) => JSON.parse(l));
		assert.equal(lines.length, 6);
		assert.ok(lines.some((r) => r.correctionId === "p06-a1-historical-event-units"));
		assert.ok(lines.some((r) => r.correctionId === "p06-a1-historical-postflight-presentation"));
		assert.ok(lines.every((r) => r.appendOnly === true && r.historicalArtifactsModified === false));
		// Re-invoking the append-only writer must not overwrite or duplicate existing records.
		writeP06HistoricalCorrectionsAppendOnly(join(root, "artifacts"));
		assert.equal(readFileSync(correctionsPath, "utf8"), firstContent);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
