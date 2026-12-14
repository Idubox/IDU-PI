import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	P06_CLAUDE_BUDGET,
	P06_CLAUDE_CONCEPTUAL_NAME,
	P06_CLAUDE_MISSION,
	P06_CLAUDE_POLICY,
	P06_CLAUDE_POLICY_VERSION,
	P06_CLAUDE_PREFLIGHT_REQUIREMENTS,
	P06_CLAUDE_PROVIDER_BINDING,
	P06_CLAUDE_RUN_ID,
	P06_CLAUDE_VERIFIER_ID,
	applyP06ClaudeExternalModification,
	applyP06ClaudeReferenceSolution,
	createP06ClaudeMissionFixture,
	evaluateP06ClaudeBlockStart,
	evaluateP06ClaudeTaskRunUsage,
	manifestHashP06ClaudeFixture,
	verifyP06ClaudeMissionDetailed,
	type P06ClaudeBlockUsageState,
	type P06ClaudeQuotaState,
} from "../src/poda/p06-claude-prep.js";
import {
	evaluateP06ClaudePreflight,
	runP06ClaudeOfflineReadiness,
	type P06ClaudePreflightObserved,
} from "../src/poda/p06-claude-runner.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("P06-CLAUDE: new multi-turn mission starter fails; external modifications apply; reference solution passes visible + hidden", () => {
	const dir = tmp("p06-claude-mission-");
	try {
		createP06ClaudeMissionFixture(dir);
		assert.equal(P06_CLAUDE_MISSION.dataClass, "D0");
		assert.equal(P06_CLAUDE_MISSION.turns.length, 3);
		assert.equal(P06_CLAUDE_MISSION.externalModifications.length, 2);
		assert.equal(existsSync(join(dir, "config", "overrides.json")), true);
		const starter = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(starter.passed, false);
		assert.ok(starter.defectsCount > 0);
		const stage2 = applyP06ClaudeExternalModification(dir, 2);
		assert.deepEqual(stage2.sort(), ["config/overrides.json", "test/visible.test.mjs"]);
		const stage3 = applyP06ClaudeExternalModification(dir, 3);
		assert.deepEqual(stage3.sort(), ["docs/INCIDENT.md", "test/visible.test.mjs"]);
		assert.match(readFileSync(join(dir, "config", "overrides.json"), "utf8"), /feeCapCents/);
		const mid = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(mid.passed, false);
		applyP06ClaudeReferenceSolution(dir);
		const final = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(final.passed, true, final.notes.join("; "));
		assert.equal(final.visibleTestsPassed, true);
		assert.equal(final.hiddenVectorResults.length, 4);
		assert.ok(final.hiddenVectorResults.every((v) => v.passed));
		assert.equal(final.defectsCount, 0);
		assert.equal(final.evidenceRefs.includes(`fixture:${P06_CLAUDE_MISSION.taskId}`), true);
		const manifest = manifestHashP06ClaudeFixture();
		assert.match(manifest, /^[a-f0-9]{64}$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P06-CLAUDE: frozen policy separates same-main-model architecture track from different-executor economic track and keeps Claude/main/global constraints", () => {
	assert.equal(P06_CLAUDE_CONCEPTUAL_NAME, "P06-CLAUDE");
	assert.equal(P06_CLAUDE_POLICY_VERSION, "p06-claude-policy/v1");
	assert.equal(P06_CLAUDE_RUN_ID, "p06-claude-live-01");
	assert.notEqual(P06_CLAUDE_RUN_ID, "p06-b-live-01");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.provider, "anthropic");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.requestedModel, "claude-opus-5-5-high");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.displayName, "Claude Opus 5.5 High");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.effort, "high");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.accountLabelPrefix, "claude-");
	assert.equal(P06_CLAUDE_POLICY.minimalPilot.track, "architecture_same_main_model");
	assert.equal(P06_CLAUDE_POLICY.minimalPilot.taskRuns, 2);
	assert.equal(P06_CLAUDE_POLICY.minimalPilot.turnsPerRun, 3);
	assert.deepEqual([...P06_CLAUDE_POLICY.minimalPilot.armOrder], ["traditional", "poda"]);
	assert.equal(P06_CLAUDE_POLICY.minimalPilot.counterbalancedSecondPair.status, "prepared_not_executed");
	assert.equal(P06_CLAUDE_POLICY.minimalPilot.counterbalancedSecondPair.requiresSeparateAuthorization, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.architecture_same_main_model.traditional.orchestrator.requestedModel, "claude-opus-5-5-high");
	assert.equal(P06_CLAUDE_POLICY.tracks.architecture_same_main_model.poda.executorTable["p06-claude-mission"], "claude-opus-5-5-high");
	assert.equal(P06_CLAUDE_POLICY.tracks.architecture_same_main_model.fairness.traditionalDelegationNotForced, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.economic_different_executors.poda.requiresSeparateAuthorization, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.economic_different_executors.poda.notPartOfMinimalPilot, true);
	assert.equal(P06_CLAUDE_POLICY.providerAndSubscriptionSeparation.developmentOpenCodeGo.provider, "opencode-go");
	assert.equal(P06_CLAUDE_POLICY.providerAndSubscriptionSeparation.experimentalProviders.length, 3);
	assert.equal(P06_CLAUDE_POLICY.providerAndSubscriptionSeparation.forbidProviderOrAccountCrossBinding, true);
	assert.equal(P06_CLAUDE_POLICY.providerAndSubscriptionSeparation.forbidSilentFallback, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.reuseCorrectedInstrumentation, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.recordFirstCallAndCacheState, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.recordTransferCostAndExecutorChanges, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.noGenerativeWarmups, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.doNotAssumeNewSessionsAreCold, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.newAdaptivePolicyImplemented, false);
	assert.equal(P06_CLAUDE_POLICY.predictorShadowOnly, true);
	assert.equal(P06_CLAUDE_POLICY.noAutonomousLearning, true);
	assert.equal(P06_CLAUDE_POLICY.authorization.explicitSeparateOperatorAuthorizationRequired, true);
	assert.equal(P06_CLAUDE_POLICY.authorization.claudeQuotaRenewalAt20ChileDoesNotAutoStart, true);
	assert.equal(P06_CLAUDE_POLICY.renewal.claudeQuotaRenewalChileTime, "20:00");
	assert.equal(P06_CLAUDE_POLICY.renewal.autoExecuteOnRenewalForbidden, true);
	assert.ok(P06_CLAUDE_POLICY.stopConditions.some((s) => s.includes("control_failure")));
	assert.ok(P06_CLAUDE_POLICY.stopConditions.some((s) => s.includes("no_fallback")));
	assert.ok(P06_CLAUDE_PREFLIGHT_REQUIREMENTS.freshPreflight.some((s) => s.includes("Claude Opus 5.5 High")));

	assert.equal(P06_CLAUDE_BUDGET.additionalUsd, 0);
	assert.equal(P06_CLAUDE_BUDGET.reserve5hPct, 20);
	assert.equal(P06_CLAUDE_BUDGET.reserveWeeklyPct, 25);
	assert.deepEqual(P06_CLAUDE_BUDGET.providerCapsPerBlock.claude, { max5hPp: 5, maxWeeklyPp: 2 });
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxTurns, 3);
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxGenerativeProcesses, 4);
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxGrossTokens, 400_000);
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxNewTokens, 80_000);
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxWallClockMs, 240_000);
	assert.equal(P06_CLAUDE_BUDGET.taskRun.maxNativeActivityEvents, 30);
	assert.equal(P06_CLAUDE_BUDGET.block.maxTaskRuns, 2);
	assert.equal(P06_CLAUDE_BUDGET.block.maxTurns, 6);
	assert.equal(P06_CLAUDE_BUDGET.block.maxGenerativeProcesses, 8);
	assert.equal(P06_CLAUDE_BUDGET.block.maxGrossTokens, 800_000);
	assert.equal(P06_CLAUDE_BUDGET.block.maxNewTokens, 160_000);
	assert.equal(P06_CLAUDE_BUDGET.block.maxWallClockMs, 480_000);
	assert.equal(P06_CLAUDE_BUDGET.block.maxNativeActivityEvents, 60);
	assert.equal(P06_CLAUDE_MISSION.verifierId, P06_CLAUDE_VERIFIER_ID);
});

function baseClaudeQuota(): P06ClaudeQuotaState {
	return {
		fresh: true,
		claude: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		"openai-codex": { remaining5hPct: 80, remainingWeeklyPct: 80 },
		commandcode: { remaining5hPct: 80, remainingWeeklyPct: 80 },
	};
}

function baseClaudeBlock(): P06ClaudeBlockUsageState {
	return {
		taskRunsStarted: 0,
		turnsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: {
			claude: { shortPp: 0, weeklyPp: 0 },
			"openai-codex": { shortPp: 0, weeklyPp: 0 },
			commandcode: { shortPp: 0, weeklyPp: 0 },
		},
	};
}

test("P06-CLAUDE: task/block budget gates and control_failure authorization are fail-closed", () => {
	const okUsage = {
		taskId: "p06-claude-mission",
		arm: "poda" as const,
		turns: 3,
		generativeProcesses: 1,
		grossTokens: 120_000,
		newTokens: 25_000,
		wallClockMs: 90_000,
		nativeActivityEvents: 8,
		additionalUsd: 0,
		controller: { generativeProcesses: 0, turns: 0, grossTokens: 0, newTokens: 0, wallClockMs: 0, nativeActivityEvents: 0 },
		executor: { generativeProcesses: 1, turns: 3, grossTokens: 120_000, newTokens: 25_000, wallClockMs: 90_000, nativeActivityEvents: 8 },
	};
	assert.deepEqual(evaluateP06ClaudeTaskRunUsage(okUsage), []);
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, turns: 4 }).some((v) => v.startsWith("taskRun.turns")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, grossTokens: 400_001 }).some((v) => v.startsWith("taskRun.grossTokens")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, newTokens: 80_001 }).some((v) => v.startsWith("taskRun.newTokens")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, wallClockMs: 240_001 }).some((v) => v.startsWith("taskRun.wallClockMs")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, nativeActivityEvents: 31 }).some((v) => v.startsWith("taskRun.nativeActivityEvents")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, generativeProcesses: 5 }).some((v) => v.startsWith("taskRun.generativeProcesses")));
	assert.ok(evaluateP06ClaudeTaskRunUsage({ ...okUsage, additionalUsd: 0.01 }).some((v) => v.includes("additionalUsd")));
	assert.ok(
		evaluateP06ClaudeTaskRunUsage({
			...okUsage,
			controller: { ...okUsage.controller, grossTokens: 1 },
		}).includes("poda.controller.grossTokens"),
	);

	const quota = baseClaudeQuota();
	const block = baseClaudeBlock();
	assert.equal(
		evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		true,
	);
	assert.equal(
		evaluateP06ClaudeBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		false,
	);
	assert.equal(
		evaluateP06ClaudeBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: { traditional: true, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).allowed,
		true,
	);
	assert.ok(
		evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota: { ...quota, claude: { remaining5hPct: 24.9, remainingWeeklyPct: 80 } }, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1" }).reasons.some((r) =>
			r.includes("short-window reserve margin"),
		),
	);
	assert.ok(
		evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: true, newAuthorizationReference: null }).reasons.some((r) =>
			r.includes("control_failure requires a new explicit operator authorization"),
		),
	);
	assert.ok(
		evaluateP06ClaudeBlockStart({
			arm: "traditional",
			blockUsage: block,
			quota,
			completedArms: { traditional: false, poda: false },
			priorControlFailure: true,
			newAuthorizationReference: "auth-2",
			priorAuthorizationReference: "auth-1",
			priorRunId: "p06-claude-live-01",
			newRunId: "p06-claude-live-01",
		}).reasons.some((r) => r.includes("new RunId")),
	);
});

function goodClaudePreflightObserved(): P06ClaudePreflightObserved {
	return {
		observedAt: new Date().toISOString(),
		claudeVersion: "2.1.341 (Claude Code)",
		claudeLoginOk: true,
		claudeAuth: { hasSubscriptionSession: true, hasApiKey: false },
		claudeCatalog: { exactModelFound: true, effortHighSupported: true },
		claudeQuota: { fresh: true, source: "operator_attested_cli_snapshot", plan: "max", remaining5hPct: 80, remainingWeeklyPct: 80 },
		accounts: { claudeLabel: "claude-test" },
		providerAttestation: {
			claude: {
				provider: "anthropic",
				endpoint: "claude-code-oauth-subscription",
				requestedModel: "claude-opus-5-5-high",
				accountLabel: "claude-test",
				subscriptionLabel: "claude-sub-test",
			},
			workerEnvIsolatedFromOtherExperimentalAndDevelopmentProviders: true,
			forbiddenEnvKeysDetected: [],
			noProviderOrAccountCrossBinding: true,
			silentFallbackForbidden: true,
		},
		infra: {
			iduPiMcpReal: true,
			engramMcpReal: true,
			hiddenOracleOutsideWorkspace: true,
			noSimulatedTransport: true,
			descendantControlActive: true,
			worktreeClean: true,
			mainIntact: true,
			correctedInstrumentationActive: true,
		},
	};
}

test("P06-CLAUDE: preflight evaluator passes clean environment and fails closed on auth/model/provider/credential/infra issues", () => {
	const good = goodClaudePreflightObserved();
	const ok = evaluateP06ClaudePreflight(good);
	assert.equal(ok.passed, true, ok.failures.join("; "));
	assert.equal(ok.checks.claude_block_headroom_with_reserves, true);
	const cases: Array<(o: P06ClaudePreflightObserved) => void> = [
		(o) => { o.claudeVersion = null; },
		(o) => { o.claudeLoginOk = false; },
		(o) => { o.claudeAuth.hasApiKey = true; },
		(o) => { o.claudeCatalog.exactModelFound = false; },
		(o) => { o.claudeQuota.fresh = false; },
		(o) => { o.claudeQuota.remaining5hPct = 24.9; },
		(o) => { o.providerAttestation.claude.provider = "opencode-go"; },
		(o) => { o.providerAttestation.claude.endpoint = "https://api.example.invalid"; },
		(o) => { o.providerAttestation.claude.requestedModel = "deepseek/deepseek-v4.1-flash"; },
		(o) => { o.providerAttestation.claude.accountLabel = "cc-other"; },
		(o) => { o.providerAttestation.workerEnvIsolatedFromOtherExperimentalAndDevelopmentProviders = false; o.providerAttestation.forbiddenEnvKeysDetected = ["OPENCODE_API_KEY"]; },
		(o) => { o.providerAttestation.noProviderOrAccountCrossBinding = false; },
		(o) => { o.providerAttestation.silentFallbackForbidden = false; },
		(o) => { o.infra.iduPiMcpReal = false; },
		(o) => { o.infra.engramMcpReal = false; },
		(o) => { o.infra.hiddenOracleOutsideWorkspace = false; },
		(o) => { o.infra.noSimulatedTransport = false; },
		(o) => { o.infra.correctedInstrumentationActive = false; },
	];
	for (const mutate of cases) {
		const observed = structuredClone(good);
		mutate(observed);
		const res = evaluateP06ClaudePreflight(observed);
		assert.equal(res.passed, false, `expected failure for ${mutate.toString()}`);
		assert.ok(res.failures.length > 0);
	}
});

test("P06-CLAUDE: offline readiness validates both arms on the new mission with zero generative calls and frozen artifacts", () => {
	const root = tmp("p06-claude-readiness-");
	try {
		const result = runP06ClaudeOfflineReadiness({ rootDir: root });
		assert.equal(result.readyForAuthorization, true, result.failures.join("; "));
		assert.equal(result.offlineSimulation, true);
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.claudeExperimentalInferenceCalls, 0);
		assert.equal(result.policyVersion, "p06-claude-policy/v1");
		assert.equal(result.conceptualName, "P06-CLAUDE");
		assert.equal(result.targetBlockRunId, "p06-claude-live-01");
		assert.deepEqual(result.runs.map((r) => r.arm), ["traditional", "poda"]);
		assert.ok(result.runs.every((r) => r.passed && !r.starterVerificationPassed && r.finalVerification.visibleTestsPassed));
		assert.ok(result.runs.every((r) => r.finalVerification.hiddenVectorResults.length === 4 && r.finalVerification.hiddenVectorResults.every((h) => h.passed)));
		assert.ok(result.runs.every((r) => r.turnsPrepared === 3 && r.externalModificationsApplied.join(",") === "2,3"));
		assert.equal(result.engramIsolation.isolated, true);
		const report = readFileSync(join(root, "artifacts", "REPORT.md"), "utf8");
		assert.match(report, /PODA P06-CLAUDE - offline readiness report/);
		assert.match(report, /READY FOR SPECIFIC OPERATOR AUTHORIZATION/);
		assert.match(report, /zero experimental generative calls/);
		assert.match(report, /20:00 Chile/);
		assert.match(report, /architecture comparison with same main model/);
		assert.match(report, /economic comparison with different executors/);
		const frozen = JSON.parse(readFileSync(join(root, "artifacts", "frozen-policy.json"), "utf8"));
		assert.equal(frozen.policyVersion, "p06-claude-policy/v1");
		assert.equal(frozen.minimalPilot.taskRuns, 2);
		assert.equal(frozen.budget.additionalUsd, 0);
		assert.equal(frozen.providerBinding.requestedModel, "claude-opus-5-5-high");
		assert.equal(frozen.externalModificationPayloadHashes["2"]["config/overrides.json"].length, 64);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
