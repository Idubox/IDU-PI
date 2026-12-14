import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	P06_CLAUDE_BUDGET,
	P06_CLAUDE_CONCEPTUAL_NAME,
	P06_CLAUDE_HISTORICAL_POLICY_VERSIONS,
	P06_CLAUDE_MISSION,
	P06_CLAUDE_POLICY,
	P06_CLAUDE_POLICY_VERSION,
	P06_CLAUDE_PREFLIGHT_REQUIREMENTS,
	P06_CLAUDE_PROVIDER_BINDING,
	P06_CLAUDE_RUN_ID,
	P06_CLAUDE_VERIFIER_ID,
	applyP06ClaudeExternalModification,
	applyP06ClaudeReferenceSolution,
	applyP06ClaudeSimulatedTurnSolution,
	createP06ClaudeMissionFixture,
	evaluateP06ClaudeBlockStart,
	evaluateP06ClaudeTaskRunUsage,
	manifestHashP06ClaudeFixture,
	verifyP06ClaudeMissionDetailed,
	type P06ClaudeBlockUsageState,
	type P06ClaudeQuotaState,
	type P06ClaudeRoleUsage,
	type P06ClaudeTaskRunUsage,
} from "../src/poda/p06-claude-prep.js";
import {
	evaluateP06ClaudePreflight,
	runP06ClaudeOfflineReadiness,
	type P06ClaudePreflightObserved,
} from "../src/poda/p06-claude-runner.js";
import { runP06ClaudeOfflineIntegration } from "../src/poda/p06-claude-integration.js";
import {
	buildP06ClaudeInstrumentationFromStream,
	buildP06ClaudeInstrumentationFromTurns,
	parseP06ClaudeCliStream,
} from "../src/poda/p06-instrumentation.js";
import {
	createP06ClaudeExternalQuotaResponder,
	createP06ClaudeQuotaReader,
	evaluateP06ClaudePostTurnQuota,
	evaluateP06ClaudePreventiveQuotaGate,
	evaluateP06ClaudeQuotaMeasurement,
	extractP06ClaudeQuotaWindowPct,
	type P06ClaudeNonGenerativeQuotaSource,
} from "../src/poda/p06-claude-quota.js";
import {
	runP06ClaudeVerifierIsolationNegativeCheck,
	sanitizeP06ClaudeWorkerEnv,
	verifyP06ClaudeArmIsolation,
	verifyP06ClaudeCredentialIsolationNegativeCheck,
} from "../src/poda/p06-claude-isolation.js";
import {
	REAL_HARNESS_DRIVERS,
	computeCacheReuseMetrics,
	computeObservedGrossTokens,
	computeObservedNewTokens,
	countClaudeAssistantMessageIds,
} from "../src/poda/real-executor.js";
import { buildWorkerArgs } from "../src/cmdline.js";
import type { IduConfig, IduProfile, QuotaSnapshot } from "../src/types.js";
import { P06_MODEL_REVISION_OBSERVATIONS } from "../src/poda/p06-model-revisions.js";
import { createExperienceRecord, type ExperienceRecord } from "../src/routing-advisor.js";
import { buildSupervisedExperienceCorpus, predictTaskOutcome } from "../src/poda/supervised-learning.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function sampleClaudeStream(turn: number, sessionId: string, cacheRead: number): string {
	const usage = {
		input_tokens: 8200,
		cache_creation_input_tokens: 700,
		cache_read_input_tokens: cacheRead,
		output_tokens: 380,
	};
	return [
		JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-opus-5-5-high" }),
		JSON.stringify({
			type: "assistant",
			session_id: sessionId,
			message: {
				id: `msg-test-${turn}`,
				model: "claude-opus-5-5-high",
				role: "assistant",
				content: [
					{ type: "text", text: "ok" },
					{ type: "tool_use", id: `tool-${turn}`, name: "Edit", input: { file_path: "src/ledger.js" } },
				],
				usage,
			},
		}),
		JSON.stringify({ type: "result", subtype: "success", session_id: sessionId, is_error: false, usage }),
	].join("\n") + "\n";
}

function sampleQuotaSnapshot(overrides: { capturedAt?: string; remaining5h?: number; remainingWeekly?: number; stale?: boolean } = {}): QuotaSnapshot {
	const now = Date.now();
	return {
		source: "offline_simulated_non_generative",
		harness: "claude",
		billingModel: "plan",
		plan: "offline test plan",
		meters: {
			plan: {
				id: "plan",
				label: "Claude Code subscription",
				windows: {
					"5h": {
						remainingPercent: overrides.remaining5h ?? 85,
						resetsAt: new Date(now + 3600_000).toISOString(),
						resetsInSeconds: 3600,
						windowSeconds: 18000,
					},
					week: {
						remainingPercent: overrides.remainingWeekly ?? 80,
						resetsAt: new Date(now + 86400_000).toISOString(),
						resetsInSeconds: 86400,
						windowSeconds: 604800,
					},
				},
			},
		},
		capturedAt: overrides.capturedAt ?? new Date(now).toISOString(),
		stale: overrides.stale ?? false,
		unknownReason: null,
	};
}

function sampleSource(overrides: Parameters<typeof sampleQuotaSnapshot>[0] = {}): P06ClaudeNonGenerativeQuotaSource {
	return {
		provenance: { verified: true, mechanism: "offline_test_only_non_generative_source", evidenceRef: "test" },
		read: async () => sampleQuotaSnapshot(overrides),
	};
}

test("P06-CLAUDE v2: mission fixture, staged simulated turns and confined verifier", () => {
	const dir = tmp("p06-claude-mission-");
	try {
		createP06ClaudeMissionFixture(dir);
		assert.equal(P06_CLAUDE_MISSION.dataClass, "D0");
		assert.equal(P06_CLAUDE_MISSION.turns.length, 3);
		assert.equal(P06_CLAUDE_MISSION.externalModifications.length, 2);
		const starter = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(starter.passed, false);
		assert.equal(starter.childSandbox.nodePermissionModel, true);
		assert.ok(starter.osProcessesLaunched >= 5);
		applyP06ClaudeSimulatedTurnSolution(dir, 1);
		const turn1 = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(turn1.visibleTestsPassed, true);
		assert.equal(turn1.passed, false);
		applyP06ClaudeExternalModification(dir, 2);
		applyP06ClaudeSimulatedTurnSolution(dir, 2);
		const turn2 = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(turn2.visibleTestsPassed, true);
		assert.equal(turn2.passed, false);
		applyP06ClaudeExternalModification(dir, 3);
		applyP06ClaudeSimulatedTurnSolution(dir, 3);
		const final = verifyP06ClaudeMissionDetailed(dir);
		assert.equal(final.passed, true, final.notes.join("; "));
		assert.equal(final.visibleTestsPassed, true);
		assert.equal(final.hiddenVectorResults.length, 4);
		assert.ok(final.hiddenVectorResults.every((v) => v.passed));
		assert.equal(final.defectsCount, 0);
		assert.match(manifestHashP06ClaudeFixture(), /^[a-f0-9]{64}$/);
		// Reference path remains valid.
		const dir2 = tmp("p06-claude-ref-");
		try {
			createP06ClaudeMissionFixture(dir2);
			applyP06ClaudeExternalModification(dir2, 2);
			applyP06ClaudeExternalModification(dir2, 3);
			applyP06ClaudeReferenceSolution(dir2);
			assert.equal(verifyP06ClaudeMissionDetailed(dir2).passed, true);
		} finally {
			rmSync(dir2, { recursive: true, force: true });
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P06-CLAUDE v2: frozen policy preserves v1 history, separates tracks, fixes fungible budget and quota/revision policies", () => {
	assert.equal(P06_CLAUDE_CONCEPTUAL_NAME, "P06-CLAUDE");
	assert.equal(P06_CLAUDE_POLICY_VERSION, "p06-claude-policy/v2");
	assert.ok(P06_CLAUDE_HISTORICAL_POLICY_VERSIONS.includes("p06-claude-policy/v1"));
	assert.equal(P06_CLAUDE_RUN_ID, "p06-claude-live-01");
	assert.notEqual(P06_CLAUDE_RUN_ID, "p06-b-live-01");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.provider, "anthropic");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.requestedModel, "claude-opus-5-5-high");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.effort, "high");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.bindingReality, "requested_declaration_only_until_live_runtime_evidence");
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.apiKeyFallbackForbidden, true);
	assert.equal(P06_CLAUDE_PROVIDER_BINDING.generativeUsageProbeForbidden, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.architecture_same_main_model.fairness.sharedFungiblePerArmBudget, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.architecture_same_main_model.fairness.roleSubcapsDoNotConstrainDirectTraditionalExecution, true);
	assert.equal(P06_CLAUDE_POLICY.tracks.economic_different_executors.poda.requiresSeparateAuthorization, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.noGenerativeWarmups, true);
	assert.equal(P06_CLAUDE_POLICY.cachePolicy.nEqualsOneLimitationExplicit, true);
	assert.equal(P06_CLAUDE_POLICY.quotaPolicy.verifiedLiveSource, null);
	assert.ok(P06_CLAUDE_POLICY.quotaPolicy.probeCommandForbidden.includes("claude -p"));
	assert.equal(P06_CLAUDE_POLICY.quotaPolicy.liveQuotaSourceStatus, "unverified_no_verified_non_generative_source_provided");
	assert.equal(P06_CLAUDE_POLICY.modelRevisionPolicy.predictorNeverTreatsDifferentRevisionsAsAutomaticallyEquivalent, true);
	assert.equal(P06_CLAUDE_POLICY.predictorShadowOnly, true);
	assert.equal(P06_CLAUDE_POLICY.noAutonomousLearning, true);
	assert.ok(P06_CLAUDE_PREFLIGHT_REQUIREMENTS.freshPreflight.some((s) => s.includes("verified non-generative control-plane source")));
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
	assert.equal(P06_CLAUDE_BUDGET.traditional.sharedFungibleTaskRunBudget, true);
	assert.equal(P06_CLAUDE_BUDGET.traditional.roleSubcapsApplied, false);
	assert.equal("orchestratorMaxGrossTokens" in P06_CLAUDE_BUDGET.traditional, false);
	assert.equal("delegatedWorkersMaxGrossTokens" in P06_CLAUDE_BUDGET.traditional, false);
	assert.equal(P06_CLAUDE_BUDGET.block.maxTaskRuns, 2);
	assert.equal(P06_CLAUDE_BUDGET.block.maxGrossTokens, 800_000);
	assert.equal(P06_CLAUDE_BUDGET.block.maxNewTokens, 160_000);
	assert.equal(P06_CLAUDE_MISSION.verifierId, P06_CLAUDE_VERIFIER_ID);
	assert.equal(P06_MODEL_REVISION_OBSERVATIONS.opencodeGoDevelopment.announcedVersion, "1214");
	assert.equal(P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.effectiveRevisionClassification, "unknown");
});

function baseClaudeQuota(overrides: Partial<P06ClaudeQuotaState> = {}): P06ClaudeQuotaState {
	return {
		fresh: true,
		sourceVerifiedNonGenerative: true,
		capturedAt: new Date().toISOString(),
		boundRunId: P06_CLAUDE_RUN_ID,
		boundAccountLabel: "claude-test",
		boundSubscriptionLabel: "claude-sub-test",
		claude: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		"openai-codex": { remaining5hPct: 80, remainingWeeklyPct: 80 },
		commandcode: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		...overrides,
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

function role(overrides: Partial<P06ClaudeRoleUsage> = {}): P06ClaudeRoleUsage {
	return {
		generativeProcesses: 1,
		osProcesses: 1,
		nativeSessions: 1,
		turns: 3,
		grossTokens: 150_000,
		newTokens: 30_000,
		wallClockMs: 30_000,
		nativeActivityEvents: 10,
		modelCallsObserved: 3,
		toolCallsObserved: 2,
		verificationExecutions: 0,
		...overrides,
	};
}

function directTraditionalUsage(overrides: Partial<P06ClaudeTaskRunUsage> = {}): P06ClaudeTaskRunUsage {
	return {
		taskId: P06_CLAUDE_MISSION.taskId,
		arm: "traditional",
		generativeProcesses: 1,
		osProcesses: 1,
		nativeSessions: 1,
		turns: 3,
		grossTokens: 360_000,
		newTokens: 70_000,
		wallClockMs: 210_000,
		accumulatedProcessMs: 200_000,
		nativeActivityEvents: 25,
		verificationExecutions: 3,
		verificationOsProcesses: 15,
		modelCallsObserved: 3,
		toolCallsObserved: 2,
		additionalUsd: 0,
		delegationUsed: false,
		orchestrator: role({ grossTokens: 360_000, newTokens: 70_000, wallClockMs: 200_000, nativeActivityEvents: 25 }),
		...overrides,
	};
}

function podaUsage(overrides: Partial<P06ClaudeTaskRunUsage> = {}): P06ClaudeTaskRunUsage {
	return {
		taskId: P06_CLAUDE_MISSION.taskId,
		arm: "poda",
		generativeProcesses: 1,
		osProcesses: 1,
		nativeSessions: 1,
		turns: 3,
		grossTokens: 120_000,
		newTokens: 25_000,
		wallClockMs: 90_000,
		accumulatedProcessMs: 90_000,
		nativeActivityEvents: 8,
		verificationExecutions: 1,
		verificationOsProcesses: 5,
		modelCallsObserved: 3,
		toolCallsObserved: 2,
		additionalUsd: 0,
		controller: role({ generativeProcesses: 0, osProcesses: 0, nativeSessions: 0, turns: 0, grossTokens: 0, newTokens: 0, wallClockMs: 0, nativeActivityEvents: 0, modelCallsObserved: 0, toolCallsObserved: 0 }),
		executor: role({ grossTokens: 120_000, newTokens: 25_000, wallClockMs: 90_000, nativeActivityEvents: 8 }),
		...overrides,
	};
}

test("P06-CLAUDE v2: fungible budget allows direct traditional and coordinated usage, rejects missing/inconsistent role records", () => {
	assert.deepEqual(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage()), []);
	assert.deepEqual(evaluateP06ClaudeTaskRunUsage(podaUsage()), []);
	// Coordinated traditional exceeding old 200k orchestrator subcap is allowed under shared 400k cap.
	const coordinated = directTraditionalUsage({
		generativeProcesses: 2,
		osProcesses: 2,
		nativeSessions: 2,
		grossTokens: 350_000,
		newTokens: 68_000,
		accumulatedProcessMs: 50_000,
		nativeActivityEvents: 14,
		modelCallsObserved: 4,
		toolCallsObserved: 3,
		delegationUsed: true,
		orchestrator: role({ grossTokens: 250_000, newTokens: 48_000, wallClockMs: 30_000 }),
		workers: role({ turns: 1, grossTokens: 100_000, newTokens: 20_000, wallClockMs: 20_000, nativeActivityEvents: 4, modelCallsObserved: 1, toolCallsObserved: 1 }),
	});
	assert.deepEqual(evaluateP06ClaudeTaskRunUsage(coordinated), []);
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ grossTokens: 400_001, orchestrator: role({ grossTokens: 400_001, newTokens: 70_000, wallClockMs: 200_000, nativeActivityEvents: 25 }) })).some((v) => v.startsWith("taskRun.grossTokens")));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ newTokens: 80_001, orchestrator: role({ grossTokens: 360_000, newTokens: 80_001, wallClockMs: 200_000, nativeActivityEvents: 25 }) })).some((v) => v.startsWith("taskRun.newTokens")));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ turns: 4 })).some((v) => v.startsWith("taskRun.turns")));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ additionalUsd: 0.01 })).some((v) => v.includes("additionalUsd")));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ verificationExecutions: 0 })).some((v) => v.includes("verificationExecutions")));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ orchestrator: undefined })).includes("traditional.orchestrator.record.missing"));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ delegationUsed: true })).includes("traditional.workers.record.missing_when_delegation_used"));
	assert.ok(evaluateP06ClaudeTaskRunUsage(directTraditionalUsage({ grossTokens: 359_999 })).includes("traditional.roleAccounting.grossTokens.mismatch"));
	assert.ok(evaluateP06ClaudeTaskRunUsage(podaUsage({ controller: undefined })).includes("poda.controller.record.missing"));
	assert.ok(evaluateP06ClaudeTaskRunUsage(podaUsage({ executor: undefined })).includes("poda.executor.record.missing"));
	assert.ok(evaluateP06ClaudeTaskRunUsage(podaUsage({ controller: role({ generativeProcesses: 1, grossTokens: 1, newTokens: 0, turns: 0, wallClockMs: 0, nativeActivityEvents: 0, osProcesses: 1, nativeSessions: 0, modelCallsObserved: 0, toolCallsObserved: 0 }) })).includes("poda.controller.generativeProcesses"));
});

test("P06-CLAUDE v2: block gate enforces order, reserves, control_failure and bound verified non-generative quota", () => {
	const quota = baseClaudeQuota();
	const block = baseClaudeBlock();
	const nowMs = Date.now();
	assert.equal(evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1", newRunId: P06_CLAUDE_RUN_ID, nowMs }).allowed, true);
	assert.equal(evaluateP06ClaudeBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1", newRunId: P06_CLAUDE_RUN_ID, nowMs }).allowed, false);
	assert.equal(evaluateP06ClaudeBlockStart({ arm: "poda", blockUsage: block, quota, completedArms: { traditional: true, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1", newRunId: P06_CLAUDE_RUN_ID, nowMs }).allowed, true);
	for (const badQuota of [
		{ ...quota, sourceVerifiedNonGenerative: false },
		{ ...quota, capturedAt: new Date(nowMs - 60_000).toISOString() },
		{ ...quota, boundRunId: "other-run" },
		{ ...quota, boundAccountLabel: "cc-wrong" },
		{ ...quota, boundSubscriptionLabel: "" },
	]) {
		assert.equal(evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota: badQuota, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1", newRunId: P06_CLAUDE_RUN_ID, nowMs }).allowed, false);
	}
	assert.ok(evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota: { ...quota, claude: { remaining5hPct: 24.9, remainingWeeklyPct: 80 } }, completedArms: { traditional: false, poda: false }, priorControlFailure: false, newAuthorizationReference: "auth-1", newRunId: P06_CLAUDE_RUN_ID, nowMs }).reasons.some((r) => r.includes("short-window reserve margin")));
	assert.ok(evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: true, newAuthorizationReference: null, newRunId: P06_CLAUDE_RUN_ID, nowMs }).reasons.some((r) => r.includes("control_failure requires a new explicit operator authorization")));
	assert.ok(evaluateP06ClaudeBlockStart({ arm: "traditional", blockUsage: block, quota, completedArms: { traditional: false, poda: false }, priorControlFailure: true, newAuthorizationReference: "auth-2", priorAuthorizationReference: "auth-1", priorRunId: "p06-claude-live-01", newRunId: "p06-claude-live-01", nowMs }).reasons.some((r) => r.includes("new RunId")));
});

function goodClaudePreflightObserved(): P06ClaudePreflightObserved {
	const now = new Date().toISOString();
	return {
		observedAt: now,
		claudeVersion: "2.1.341 (Claude Code)",
		claudeLoginOk: true,
		claudeAuth: { hasSubscriptionSession: true, hasApiKey: false },
		claudeCatalog: { requestedAliasFound: true, effortHighSupported: true },
		claudeEffectiveRuntime: { modelId: "claude-opus-5-5-high", effort: "high", observedAt: now, evidenceRef: "live-preflight-test" },
		claudeQuota: {
			fresh: true,
			source: "external_non_generative_control_plane",
			sourceVerifiedNonGenerative: true,
			capturedAt: now,
			boundRunId: P06_CLAUDE_RUN_ID,
			accountLabel: "claude-test",
			subscriptionLabel: "claude-sub-test",
			plan: "max",
			remaining5hPct: 80,
			remainingWeeklyPct: 80,
		},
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

test("P06-CLAUDE v2: preflight evaluator passes clean declaration and fails closed on effective runtime, non-generative quota, bindings and isolation", () => {
	const good = goodClaudePreflightObserved();
	const ok = evaluateP06ClaudePreflight(good);
	assert.equal(ok.passed, true, ok.failures.join("; "));
	const cases: Array<(o: P06ClaudePreflightObserved) => void> = [
		(o) => { o.claudeVersion = null; },
		(o) => { o.claudeLoginOk = false; },
		(o) => { o.claudeAuth.hasApiKey = true; },
		(o) => { o.claudeCatalog.requestedAliasFound = false; },
		(o) => { o.claudeCatalog.effortHighSupported = false; },
		(o) => { o.claudeEffectiveRuntime.modelId = "claude-opus-5"; },
		(o) => { o.claudeEffectiveRuntime.effort = "medium"; },
		(o) => { o.claudeEffectiveRuntime.evidenceRef = null; },
		(o) => { o.claudeQuota.sourceVerifiedNonGenerative = false; },
		(o) => { o.claudeQuota.capturedAt = new Date(Date.now() - 60_000).toISOString(); },
		(o) => { o.claudeQuota.boundRunId = "wrong-run"; },
		(o) => { o.claudeQuota.accountLabel = "cc-wrong"; },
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

test("P06-CLAUDE v2: Claude real driver flags, token/cache semantics and instrumentation", () => {
	assert.equal(REAL_HARNESS_DRIVERS.claude.streamEventType, "result");
	assert.equal(REAL_HARNESS_DRIVERS.claude.streamEventKind, "claude_result");
	assert.equal(REAL_HARNESS_DRIVERS.claude.defaultMinIsolation, "stock_with_residuals");
	assert.equal(REAL_HARNESS_DRIVERS.claude.isValidNativeSessionId("123e4567-e89b-42d3-a456-426614174000"), true);
	assert.equal(REAL_HARNESS_DRIVERS.claude.isValidNativeSessionId("poda-sess-1234abcd"), false);
	assert.equal(REAL_HARNESS_DRIVERS.claude.defaultQuotaReader, undefined);

	const profile: IduProfile = { harness: "claude", provider: "anthropic", model: "claude-opus-5-5-high", effort: "high", permissions: "workspace" };
	const config: IduConfig = { version: "2.4.0", oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false }, defaultTimeoutMs: 60000, maxConcurrentWorkers: 1, clis: {} };
	const uuid = "123e4567-e89b-42d3-a456-426614174000";
	const fresh = buildWorkerArgs(profile, "hi", [], config, { sessionId: uuid, isResumed: false, stock: true, homeDir: tmp("claude-home-") });
	const argsFresh = fresh.args;
	assert.equal(argsFresh[argsFresh.indexOf("--model") + 1], "claude-opus-5-5-high");
	assert.equal(argsFresh[argsFresh.indexOf("--effort") + 1], "high");
	assert.equal(argsFresh[argsFresh.indexOf("--session-id") + 1], uuid);
	assert.equal(argsFresh.includes("--resume"), false);
	assert.equal(argsFresh[argsFresh.indexOf("--output-format") + 1], "stream-json");
	assert.equal(argsFresh.includes("--strict-mcp-config"), true);
	const resumed = buildWorkerArgs(profile, "hi", [], config, { sessionId: uuid, isResumed: true, stock: true, homeDir: tmp("claude-home-") });
	assert.equal(resumed.args[resumed.args.indexOf("--resume") + 1], uuid);
	assert.equal(resumed.args.includes("--session-id"), false);

	const tokens = {
		inputTokens: 8200,
		outputTokens: 380,
		reasoningTokens: null,
		cacheReadTokens: 9400,
		cacheWriteTokens: 700,
		totalTokens: null,
	};
	assert.equal(computeObservedGrossTokens(tokens, "claude"), 8200 + 9400 + 700 + 380);
	assert.equal(computeObservedNewTokens(tokens, "claude"), 8200 + 700 + 380);
	const cache = computeCacheReuseMetrics(tokens, "claude");
	assert.equal(cache.denominatorKind, "claude_additive");
	assert.equal(cache.cacheWarmth, "observed_warm");
	const stream1 = sampleClaudeStream(1, uuid, 0);
	const stream2 = sampleClaudeStream(2, uuid, 9400);
	assert.equal(countClaudeAssistantMessageIds(stream1), 1);
	const parsed = parseP06ClaudeCliStream(stream1);
	assert.equal(parsed.resultEvents, 1);
	assert.equal(parsed.assistantMessages.length, 1);
	assert.equal(parsed.toolUseBlocks, 1);
	const instr = buildP06ClaudeInstrumentationFromTurns([
		{ stdout: stream1, resumedSession: false },
		{ stdout: stream2, resumedSession: true },
	]);
	assert.equal(instr.activity.nativeTurnEvents, 2);
	assert.equal(instr.activity.modelCallsObserved, 2);
	assert.equal(instr.activity.modelCallsEvidence, "claude_assistant_message_ids");
	assert.equal(instr.activity.toolCallsObserved, 2);
	assert.equal(instr.cache.semantics, "claude_additive");
	assert.equal(instr.cache.totals.calls, 2);
	assert.equal(instr.cache.totals.grossTokens, (8200 + 700 + 380) + (8200 + 9400 + 700 + 380));
	assert.equal(instr.cache.firstCall?.calls, 1);
	assert.equal(instr.cache.subsequentCalls.calls, 1);
	assert.equal(instr.cache.phases.initialization.calls, 1);
	assert.equal(instr.cache.phases.continuity.calls, 1);
	const single = buildP06ClaudeInstrumentationFromStream({ stdout: stream1 });
	assert.equal(single.cache.perCallCertainty, "native_per_call");
});

test("P06-CLAUDE v2: external disk-IPC quota control plane requires verified non-generative source and stage checks", async () => {
	const root = tmp("p06-claude-quota-");
	try {
		const runId = P06_CLAUDE_RUN_ID;
		const accountLabel = "claude-test";
		const subscriptionLabel = "claude-sub-test";
		const dir = join(root, "ipc");
		const responder = createP06ClaudeExternalQuotaResponder({ dir, experimentRunId: runId, accountLabel, subscriptionLabel, source: sampleSource() });
		const reader = createP06ClaudeQuotaReader({ dir, experimentRunId: runId, arm: "traditional", turnNumber: 1, accountLabel, subscriptionLabel, phase: "pre_turn", timeoutMs: 2000 });
		const pending = reader.readMeasurement();
		await new Promise((r) => setImmediate(r));
		assert.equal(await responder.pollOnce(), 1);
		const m = await pending;
		assert.equal(m.ok, true);
		assert.equal(m.provenance.nonGenerative.verified, true);
		assert.equal(m.provenance.transport, "control_plane_file_ipc");
		assert.deepEqual(extractP06ClaudeQuotaWindowPct(m.snapshot), { remaining5hPct: 85, remainingWeeklyPct: 80, meterId: "plan" });
		assert.equal(evaluateP06ClaudeQuotaMeasurement(m, { runId, arm: "traditional", turnNumber: 1, accountLabel, subscriptionLabel, phase: "pre_turn" }).ok, true);
		assert.equal(evaluateP06ClaudeQuotaMeasurement(m, { runId, arm: "poda", turnNumber: 1, accountLabel, subscriptionLabel, phase: "pre_turn" }).ok, false);

		// Missing verified source fails closed.
		const dir2 = join(root, "ipc-no-source");
		const responder2 = createP06ClaudeExternalQuotaResponder({ dir: dir2, experimentRunId: runId, accountLabel, subscriptionLabel });
		const reader2 = createP06ClaudeQuotaReader({ dir: dir2, experimentRunId: runId, arm: "traditional", turnNumber: 0, accountLabel, subscriptionLabel, phase: "preflight", timeoutMs: 2000 });
		const pending2 = reader2.readMeasurement();
		await new Promise((r) => setImmediate(r));
		assert.equal(await responder2.pollOnce(), 1);
		await assert.rejects(pending2, /CLAUDE_QUOTA_SOURCE_NOT_VERIFIED/);
		assert.ok(responder2.rejectedRequests.some((r) => r.reason === "CLAUDE_QUOTA_SOURCE_NOT_VERIFIED"));

		// Stale snapshot rejected by responder.
		const dir3 = join(root, "ipc-stale");
		const responder3 = createP06ClaudeExternalQuotaResponder({ dir: dir3, experimentRunId: runId, accountLabel, subscriptionLabel, source: sampleSource({ capturedAt: new Date(Date.now() - 120_000).toISOString() }) });
		const reader3 = createP06ClaudeQuotaReader({ dir: dir3, experimentRunId: runId, arm: "traditional", turnNumber: 1, accountLabel, subscriptionLabel, phase: "pre_turn", timeoutMs: 2000 });
		const pending3 = reader3.readMeasurement();
		await new Promise((r) => setImmediate(r));
		await responder3.pollOnce();
		await assert.rejects(pending3, /MEASUREMENT_STALE_OR_UNAVAILABLE/);

		// Account mismatch rejected by responder.
		const dir4 = join(root, "ipc-account");
		const responder4 = createP06ClaudeExternalQuotaResponder({ dir: dir4, experimentRunId: runId, accountLabel: "claude-other", subscriptionLabel, source: sampleSource() });
		const reader4 = createP06ClaudeQuotaReader({ dir: dir4, experimentRunId: runId, arm: "traditional", turnNumber: 1, accountLabel, subscriptionLabel, phase: "pre_turn", timeoutMs: 2000 });
		const pending4 = reader4.readMeasurement();
		await new Promise((r) => setImmediate(r));
		await responder4.pollOnce();
		await assert.rejects(pending4, /ACCOUNT_OR_SUBSCRIPTION_MISMATCH/);

		// Preventive reserve gate and post-turn delta/reactive stop.
		const preventive = evaluateP06ClaudePreventiveQuotaGate({ remaining5hPct: 24, remainingWeeklyPct: 80, providerUsedShortPp: 0, providerUsedWeeklyPp: 0, max5hPp: 5, maxWeeklyPp: 2, reserve5hPct: 20, reserveWeeklyPct: 25 });
		assert.equal(preventive.allowed, false);
		const before = structuredClone(m);
		const after = structuredClone(m);
		after.turnNumber = 1;
		after.phase = "post_turn";
		after.snapshot = sampleQuotaSnapshot({ remaining5h: 80, remainingWeekly: 80 });
		const postOk = evaluateP06ClaudePostTurnQuota({ before, after, providerPriorUsedShortPp: 0, providerPriorUsedWeeklyPp: 0, max5hPp: 5, maxWeeklyPp: 2 });
		assert.equal(postOk.status, "within_cap");
		assert.equal(postOk.billedRequestsCannotBeUndone, true);
		after.snapshot = sampleQuotaSnapshot({ remaining5h: 72, remainingWeekly: 80 });
		const postExceeded = evaluateP06ClaudePostTurnQuota({ before, after, providerPriorUsedShortPp: 0, providerPriorUsedWeeklyPp: 0, max5hPp: 5, maxWeeklyPp: 2 });
		assert.equal(postExceeded.status, "cap_exceeded_stop_further_turns");
		after.snapshot = sampleQuotaSnapshot({ remaining5h: 90, remainingWeekly: 80 });
		const postReset = evaluateP06ClaudePostTurnQuota({ before, after, providerPriorUsedShortPp: 0, providerPriorUsedWeeklyPp: 0, max5hPp: 5, maxWeeklyPp: 2 });
		assert.equal(postReset.status, "unknown_stop_further_turns");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P06-CLAUDE v2: isolation negative checks prove credential purge, overlap rejection and verifier confinement", () => {
	const cred = verifyP06ClaudeCredentialIsolationNegativeCheck();
	assert.equal(cred.passed, true);
	assert.equal(cred.removedAllForbidden, true);
	assert.equal(cred.cleanEnvHasNoCredentialShape, true);
	const sanitized = sanitizeP06ClaudeWorkerEnv({ PATH: "p", ANTHROPIC_API_KEY: "x", OPENCODE_GO_API_KEY: "y", COMMANDCODE_API_KEY: "z" });
	assert.equal("ANTHROPIC_API_KEY" in sanitized.env, false);
	assert.equal("OPENCODE_GO_API_KEY" in sanitized.env, false);
	assert.equal("COMMANDCODE_API_KEY" in sanitized.env, false);
	assert.deepEqual(sanitized.removedKeys, ["ANTHROPIC_API_KEY", "COMMANDCODE_API_KEY", "OPENCODE_GO_API_KEY"]);

	const root = tmp("p06-claude-iso-");
	try {
		const overlap = verifyP06ClaudeArmIsolation({
			armA: { arm: "traditional", workspace: join(root, "same"), engramDataDir: join(root, "same", "engram"), engramProjectId: "p", engramProjectEnv: "p" },
			armB: { arm: "poda", workspace: join(root, "same"), engramDataDir: join(root, "same", "engram"), engramProjectId: "p", engramProjectEnv: "p" },
			realEngramDir: join(root, "other", ".engram"),
		});
		assert.equal(overlap.isolated, false);
		assert.ok(overlap.reasons.length >= 2);
		const good = verifyP06ClaudeArmIsolation({
			armA: { arm: "traditional", workspace: join(root, "a"), engramDataDir: join(root, "a", "engram"), engramProjectId: "p-a", engramProjectEnv: "p-a" },
			armB: { arm: "poda", workspace: join(root, "b"), engramDataDir: join(root, "b", "engram"), engramProjectId: "p-b", engramProjectEnv: "p-b" },
			realEngramDir: join(root, "real", ".engram"),
		});
		assert.equal(good.isolated, true, good.reasons.join("; "));
		const negative = runP06ClaudeVerifierIsolationNegativeCheck({ rootDir: join(root, "verifier-negative") });
		assert.equal(negative.passed, true, JSON.stringify(negative));
		assert.equal(negative.readOracleDenied, true);
		assert.equal(negative.writeOutsideDenied, true);
		assert.equal(negative.childProcessDenied, true);
		assert.equal(negative.verifierRejectedMaliciousCode, true);
		assert.equal(negative.oracleSentinelUnchanged, true);
		assert.equal(negative.outsideMarkerAbsent, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P06-CLAUDE v2: offline integration traverses both arms for 3 turns with continuity, external mods, delegation and accounting", async () => {
	const root = tmp("p06-claude-integration-");
	try {
		const result = await runP06ClaudeOfflineIntegration({ rootDir: root });
		assert.equal(result.passed, true, result.failures.join("; "));
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.claudeExperimentalInferenceCalls, 0);
		assert.deepEqual(result.runs.map((r) => r.arm), ["traditional", "poda"]);
		for (const run of result.runs) {
			assert.equal(run.passed, true, `${run.arm} checks: ${JSON.stringify(run.checks)}`);
			assert.equal(run.turnsExecuted, 3);
			assert.equal(run.nativeSessionPersisted, true);
			assert.equal(run.nativeSessionTranscriptLines, 3);
			assert.ok(run.argsContinuityEvidence.some((e) => e.includes("--session-id") || e.includes("session-id=")));
			assert.ok(run.argsContinuityEvidence.some((e) => e.startsWith("turn2:resume=")));
			assert.ok(!run.argsContinuityEvidence.some((e) => e.includes("ARG_VALIDATION_FAILED")));
			assert.equal(run.externalModificationsApplied.join(","), "2,3");
			assert.equal(run.verificationResults.length, 3);
			assert.equal(run.verificationResults[2].passed, true);
			assert.equal(run.verificationResults[2].defectsCount, 0);
			assert.equal(run.verificationExecutions, 3);
			assert.equal(run.budgetViolations.length, 0);
			assert.ok(run.quotaPhases.filter((q) => q.phase === "pre_turn").length === 3);
			assert.ok(run.quotaPhases.some((q) => q.phase === "post_mission"));
			assert.ok(run.usage.grossTokens <= 400_000);
			assert.ok(run.usage.newTokens <= 80_000);
			assert.ok(run.usage.generativeProcesses <= 4);
		}
		const traditional = result.runs[0];
		assert.equal(traditional.usage.generativeProcesses, 4);
		assert.equal(traditional.usage.orchestrator?.generativeProcesses, 3);
		assert.equal(traditional.usage.workers?.generativeProcesses, 1);
		assert.equal(traditional.checks.delegationAvailableAndCounted, true);
		assert.equal(traditional.usage.nativeSessions, 2);
		const poda = result.runs[1];
		assert.equal(poda.usage.generativeProcesses, 3);
		assert.equal(poda.usage.controller?.generativeProcesses, 0);
		assert.equal(poda.usage.controller?.grossTokens, 0);
		assert.equal(poda.usage.nativeSessions, 1);
		assert.equal(poda.checks.controllerZeroInference, true);
		assert.equal(poda.checks.resumedRouteUsed, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P06-CLAUDE v2: predictor never treats different or unknown model revisions as automatically equivalent", () => {
	const baseConfig = {
		routeClass: "R1_SINGLE_EXECUTOR" as const,
		mechanism: "new_stock_session" as const,
		harness: "pi",
		cliVersion: "1.10.0",
		model: "deepseek/deepseek-v4.1-flash",
		billingKind: "subscription" as const,
		effectiveProvider: "commandcode",
		effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
		effectiveAccount: "commandcode-subscription",
		capsuleIsolation: "stock_with_residuals" as const,
		configHash: "cfg-rev",
		policyVersion: "p06-claude-policy/v2",
	};
	const make = (id: string, recordedAt: string, modelRevision: string | null): ExperienceRecord =>
		createExperienceRecord({
			experienceId: id,
			recordedAt,
			sourceKind: "observed_production",
			task: { taskId: `t-${id}`, taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: { ...baseConfig, modelRevision },
			capabilities: {
				enabledMcps: [],
				usedMcps: [],
				enabledSkills: [],
				usedSkills: [],
				enabledInstructions: [],
				usedInstructions: [],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["independent_verifier"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
				tokens: {
					inputTokens: 1000,
					outputTokens: 200,
					reasoningTokens: 50,
					reasoningAccountingMode: "unknown",
					cacheReadTokens: 500,
					cacheWriteTokens: 0,
					grossTokens: 1750,
					newTokens: 1250,
					cacheReuseRatio: 0.33,
					firstStepCacheReuseRatio: null,
					semantics: "pi_additive",
				},
				overhead: {
					startupMs: 0,
					startupUsdEq: 0,
					sessionSwitchUsdEq: 0,
					cacheLossUsdEq: 0,
					toolSurfaceUsdEq: 0,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: 0,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
				verificationExecuted: true,
				processTermination: "completed",
				missionCompleted: true,
				interruptionCause: null,
				functionalQualityStatus: "verified_pass",
			},
			evidence: { runId: `run-${id}`, commitRef: null, diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
		});
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: [
			make("rev-1214", "2026-12-14T15:00:00.000Z", "1214"),
			make("rev-1017", "2026-12-14T15:01:00.000Z", "1017"),
			make("rev-unknown", "2026-12-14T15:02:00.000Z", null),
		],
	});
	const baseQuery = { taskClass: "small_edit" as const, dataClass: "D0" as const, routeClass: "R1_SINGLE_EXECUTOR" as const, harness: "pi", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", minEvidenceSamples: 1 };
	const pred1214 = predictTaskOutcome(corpus, { ...baseQuery, modelRevision: "1214" });
	assert.equal(pred1214.eligibleOutcomeSampleSize, 1);
	assert.equal(pred1214.successProbability?.passes, 1);
	assert.ok(pred1214.precisionDowngradeReasons.some((r) => r.includes("different or unknown model revision")));
	const pred1017 = predictTaskOutcome(corpus, { ...baseQuery, modelRevision: "1017" });
	assert.equal(pred1017.eligibleOutcomeSampleSize, 1);
	const predUnknown = predictTaskOutcome(corpus, { ...baseQuery, modelRevision: null });
	assert.equal(predUnknown.eligibleOutcomeSampleSize, 1);
	assert.equal(predUnknown.successProbability?.passes, 1);
});

test("P06-CLAUDE v2: offline readiness reports fixture/integration ready, zero inference and LIVE blocked from persisted artifacts", async () => {
	const root = tmp("p06-claude-readiness-v2-");
	try {
		const result = await runP06ClaudeOfflineReadiness({ rootDir: root });
		assert.equal(result.fixtureReady, true, result.failures.join("; "));
		assert.equal(result.offlineIntegrationReady, true, result.failures.join("; "));
		assert.equal(result.liveExecutionReady, false);
		assert.equal(result.liveAuthorized, false);
		assert.equal(result.readyForAuthorization, false);
		assert.ok(result.authorizationBlockers.length >= 3);
		assert.equal(result.offlineSimulation, true);
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.claudeExperimentalInferenceCalls, 0);
		assert.equal(result.policyVersion, "p06-claude-policy/v2");
		assert.equal(result.conceptualName, "P06-CLAUDE");
		assert.equal(result.targetBlockRunId, "p06-claude-live-01");
		assert.deepEqual(result.missionChecks.runs.map((r) => r.arm), ["traditional", "poda"]);
		assert.ok(result.missionChecks.runs.every((r) => r.passed && !r.starterVerificationPassed && r.finalVerification.visibleTestsPassed));
		assert.ok(result.missionChecks.runs.every((r) => r.finalVerification.hiddenVectorResults.length === 4 && r.finalVerification.hiddenVectorResults.every((h) => h.passed)));
		assert.equal(result.engramIsolation.isolated, true);
		assert.equal(result.isolationNegativeChecks.verifierSandbox.passed, true);
		assert.equal(result.isolationNegativeChecks.credentialEnv.passed, true);
		assert.equal(result.isolationNegativeChecks.armAndEngramNamespaceGuard.isolated, false);
		assert.equal(result.quotaSourceStatus.verifiedLiveNonGenerativeSourceConfigured, false);
		assert.equal(result.quotaSourceStatus.liveExecutionBlocked, true);
		assert.equal(existsSync(join(root, "artifacts", "REPORT.md")), true);
		assert.equal(existsSync(join(root, "artifacts", "frozen-policy.json")), true);
		assert.equal(existsSync(join(root, "artifacts", "readiness-summary.json")), true);
		assert.equal(existsSync(join(root, "artifacts", "offline-integration-summary.json")), true);
		assert.equal(existsSync(join(root, "artifacts", "isolation-negative-checks.json")), true);
		assert.equal(existsSync(join(root, "artifacts", "quota-source-status.json")), true);
		assert.equal(existsSync(join(root, "artifacts", "model-revision-observations.json")), true);
		const report = readFileSync(join(root, "artifacts", "REPORT.md"), "utf8");
		assert.match(report, /PODA P06-CLAUDE v2/);
		assert.match(report, /BLOCKED for P06-CLAUDE-LIVE/);
		assert.match(report, /C4 Quotas \| \*\*UNRESOLVED/);
		assert.match(report, /liveExecutionReady: \*\*false\*\*/);
		assert.match(report, /DeepSeek V4\.1 Flash 1214/);
		assert.match(report, /classification: unknown/);
		const frozen = JSON.parse(readFileSync(join(root, "artifacts", "frozen-policy.json"), "utf8"));
		assert.equal(frozen.policyVersion, "p06-claude-policy/v2");
		assert.ok(frozen.historicalPolicyVersions.includes("p06-claude-policy/v1"));
		assert.equal(frozen.budget.additionalUsd, 0);
		assert.equal(frozen.budget.traditional.sharedFungibleTaskRunBudget, true);
		assert.equal(frozen.quotaPolicy.verifiedLiveSource, null);
		assert.equal(frozen.providerBinding.requestedModel, "claude-opus-5-5-high");
		assert.equal(frozen.externalModificationPayloadHashes["2"]["config/overrides.json"].length, 64);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
