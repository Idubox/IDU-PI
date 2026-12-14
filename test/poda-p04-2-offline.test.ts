import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import type { DiscoveredModelCandidate, ProviderAuthSummary } from "../src/optimizer/types.js";
import { PodaController } from "../src/poda/controller.js";
import { createPredictionRecord, buildP033F2v2PartialPilotAvailabilityRecord, createTelemetryCorrectionRecord } from "../src/poda/prediction-circuit.js";
import {
	buildCommandCodeAccessModeComparison,
	buildP042MultiProviderMatrix,
	buildSupervisedExperienceCorpus,
	evaluateEconomicCandidateScore,
	evaluatePredictorVsFixedRules,
	inspectCommandCodeResiduals,
	probeMultiProviderReadiness,
	runChronologicalOfflineReplay,
	selectMultiProviderCandidates,
	verifyShadowDeviationIntegrity,
	verifyShadowRecommendationIntegrity,
} from "../src/poda/supervised-learning.js";
import type { PodaExecutorAdapter, PodaVerifierAdapter } from "../src/poda/types.js";
import { DEFAULT_ADVISOR_POLICY, createExperienceRecord, type ExperienceRecord, type RouteCandidate } from "../src/routing-advisor.js";

function makeExp(overrides: Partial<ExperienceRecord> & { experienceId: string; recordedAt: string }): ExperienceRecord {
	return createExperienceRecord({
		experienceId: overrides.experienceId,
		recordedAt: overrides.recordedAt,
		sourceKind: overrides.sourceKind ?? "observed_production",
		task: overrides.task ?? {
			taskId: `task-${overrides.experienceId}`,
			taskClass: "multi_module",
			dataClass: "D0",
			divisible: false,
			requiresWrite: true,
		},
		configuration: overrides.configuration ?? {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			cliVersion: "2.5.1",
			model: "opencode/deepseek-v4.1-flash-free",
			billingKind: "free",
			effectiveProvider: "opencode",
			effectiveEndpoint: "https://opencode.ai/zen/v1",
			effectiveAccount: "opencode-free",
			capsuleIsolation: "certified",
			configHash: "cfg-s0",
			policyVersion: "p04.2",
		},
		capabilities: overrides.capabilities ?? {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: ["mandatory-safety"],
			usedInstructions: [],
			unverifiableInstructions: ["mandatory-safety"],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: overrides.consumption ?? {
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			quotaDeltaByAccount: {},
			latencyMs: 36_000,
			tokens: {
				inputTokens: 15_000,
				outputTokens: 1_900,
				reasoningTokens: 1_500,
				reasoningAccountingMode: "additive_disjoint",
				cacheReadTokens: 130_000,
				cacheWriteTokens: 0,
				grossTokens: 148_400,
				newTokens: 18_400,
				cacheReuseRatio: 0.87,
				firstStepCacheReuseRatio: 0.05,
				semantics: "opencode_additive",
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
		outcome: overrides.outcome ?? {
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
		evidence: overrides.evidence ?? {
			runId: `run-${overrides.experienceId}`,
			commitRef: null,
			diffLinesAdded: 12,
			diffLinesRemoved: 4,
			evidenceRefs: ["verified-fixture"],
			limitations: [],
		},
	});
}

test("P04.2 #1: Replay prevents tie-timestamp & delayed correction leakage", () => {
	const exp1 = makeExp({ experienceId: "exp-a", recordedAt: "2026-12-13T12:00:00.000Z" });
	// Identical recordedAt tie!
	const exp2 = makeExp({ experienceId: "exp-b", recordedAt: "2026-12-13T12:00:00.000Z" });
	const exp3 = makeExp({ experienceId: "exp-c", recordedAt: "2026-12-13T13:00:00.000Z" });

	const delayedTel = createTelemetryCorrectionRecord({
		targetRunId: "tie-check",
		targetExperienceIds: ["exp-b"],
		harness: "opencode",
		nativeSessionId: "019b18f3-0000-7000-8000-000000000002",
		correctionReason: "Delayed correction arriving at 12:30",
		provenance: "opencode_export_json",
		originalReported: { cumulativeGrossTokens: 148_400, cumulativeNewTokens: 18_400, internalInferences: 2 },
		correctedValues: {
			turnBreakdowns: [
				{
					stepLabel: "turn-1",
					incrementalGrossTokens: 150_000,
					incrementalNewTokens: 19_000,
					incrementalModelCalls: 2,
				},
			],
			cumulativeGrossTokens: 150_000,
			cumulativeNewTokens: 19_000,
			internalInferences: 2,
		},
		nowFn: () => "2026-12-13T12:30:00.000Z",
	});

	const replay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: false,
		experiences: [exp2, exp3, exp1],
		telemetryCorrections: [delayedTel],
		minSamplesForEstimates: 2,
	});

	assert.equal(replay.tieSafeOrderingVerified, true);
	assert.equal(replay.totalChronologicalSteps, 3);
	// Step 1 ("exp-a"): sees 0 priors and delayedTel excluded
	assert.equal(replay.steps[0].priorSampleCount, 0);
	assert.equal(replay.steps[0].excludedDelayedCorrectionsCount, 1);
	// Step 2 ("exp-b" shares exact timestamp 12:00 with exp-a): exp-a MUST be excluded from strict < prior!
	assert.equal(replay.steps[1].sameTimestampExcludedCount, 1);
	assert.equal(replay.steps[1].priorSampleCount, 0);
	assert.equal(replay.steps[1].excludedDelayedCorrectionsCount, 1);
	// Step 3 (13:00 > 12:00 and 12:30): sees BOTH exp-a & exp-b AND applied delayedTel
	assert.equal(replay.steps[2].priorSampleCount, 2);
	assert.equal(replay.steps[2].excludedDelayedCorrectionsCount, 0);
	assert.equal(replay.steps[2].preStepPrediction.sufficientEvidence, true);
	void createPredictionRecord;
});

test("P04.2 #2: Separates positive tariff from ZDR/no-training and rejects liveEndpointQueried as local egress proof", () => {
	const openRouterPaidOnly: DiscoveredModelCandidate = {
		harness: "opencode",
		provider: "openrouter",
		modelId: "deepseek/deepseek-v4.1-flash-1017",
		profileModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
		displayName: "OpenRouter 1017",
		billingModel: "api",
		source: "cli-list",
		contextWindow: 200_000,
		inlinePricing: { inputPer1M: 0.02, outputPer1M: 0.2 },
	};
	const localOllama: DiscoveredModelCandidate = {
		harness: "local",
		provider: "ollama",
		modelId: "qwen38",
		profileModel: "ollama/qwen38",
		displayName: "Local Ollama Qwen38",
		billingModel: "api",
		source: "local-config",
		contextWindow: 128_000,
	};
	const authSummary: ProviderAuthSummary[] = [
		{
			provider: "ollama",
			harnessHints: ["local"],
			authType: "api",
			source: "local-probe",
			authStatus: "active",
			liveEndpointQueried: true, // Reachable only, NOT local-only loopback egress proof!
			liveModelCount: 1,
		},
	];

	// 1. Positive price alone passes verified (tariff known), FAILS D1/D2 without explicit ZDR/no-training attestation!
	const resD1NoOverride = selectMultiProviderCandidates({
		dataClass: "D1",
		taskClass: "small_edit",
		candidates: [openRouterPaidOnly, localOllama],
		availableClis: new Set(["opencode"]),
		providers: authSummary,
	});
	const orD1 = resD1NoOverride.allEvaluated.find((c) => c.provider === "openrouter");
	assert.equal(orD1?.billingAndTariffVerified, true);
	assert.equal(orD1?.privacyGuarantees.noTrainingVerified, false);
	assert.equal(orD1?.privacyGuarantees.zdrVerified, false);
	assert.equal(orD1?.stagePass.verified, true);
	assert.equal(orD1?.stagePass.authorized, false);
	assert.ok(orD1?.blockingReasons.some((r) => r.includes("PRIVACY_ZDR_AND_NOTRAINING_REQUIRED")));

	const ollamaLiveOnly = resD1NoOverride.allEvaluated.find((c) => c.provider === "ollama");
	assert.equal(ollamaLiveOnly?.stagePass.available, false);
	assert.equal(ollamaLiveOnly?.privacyGuarantees.localOnlyEgressVerified, false);
	assert.ok(ollamaLiveOnly?.blockingReasons.some((r) => r.includes("LIVE_ENDPOINT_QUERIED_NOT_LOCAL_PROOF")));

	// 2. D2 requires BOTH noTrainingVerified AND zdrVerified
	const resD2Partial = selectMultiProviderCandidates({
		dataClass: "D2",
		taskClass: "small_edit",
		candidates: [openRouterPaidOnly],
		availableClis: new Set(["opencode"]),
		verifiedPrivacyOverrides: {
			"openrouter/deepseek/deepseek-v4.1-flash-1017": { noTrainingVerified: true, zdrVerified: false },
		},
	});
	assert.equal(resD2Partial.allEvaluated[0].stagePass.authorized, false);
	assert.ok(resD2Partial.allEvaluated[0].blockingReasons.some((r) => r.includes("PRIVACY_ZDR_AND_NOTRAINING_REQUIRED")));

	const resD2Full = selectMultiProviderCandidates({
		dataClass: "D2",
		taskClass: "small_edit",
		candidates: [openRouterPaidOnly, localOllama],
		availableClis: new Set(["opencode"]),
		verifiedPrivacyOverrides: {
			"openrouter/deepseek/deepseek-v4.1-flash-1017": { noTrainingVerified: true, zdrVerified: true },
		},
		verifiedLocalEgressProviders: new Set(["ollama"]),
	});
	assert.equal(resD2Full.orderedCompatible.length, 2);
	assert.equal(resD2Full.allEvaluated[1].privacyGuarantees.localOnlyEgressVerified, true);
});

test("P04.2 #3: Inspects CommandCode residuals (~/.commandcode/mcp.json + AGENTS.md) and separates 4 evidence dimensions", () => {
	const fakeHome = mkdtempSync(join(tmpdir(), "poda-cmdc-res-"));
	try {
		const cmdDir = join(fakeHome, ".commandcode");
		mkdirSync(cmdDir, { recursive: true });
		writeFileSync(
			join(cmdDir, "mcp.json"),
			JSON.stringify({ mcpServers: { engram: { url: "x" }, "idu-pi": { command: "node" }, blender: { command: "uvx" } } }),
		);
		writeFileSync(join(cmdDir, "AGENTS.md"), "# User Global Instructions\n");
		writeFileSync(join(cmdDir, "config.json"), JSON.stringify({ model: "tencent/hy4" }));

		const inspection = inspectCommandCodeResiduals({ homeDir: fakeHome });
		assert.equal(inspection.inspected, true);
		assert.deepEqual(inspection.activeUserMcps, ["engram", "idu-pi", "blender"]);
		assert.equal(inspection.recursiveOrchestratorMcpPresent, true);
		assert.equal(inspection.cliSupportsNoMcpFlag, false);
		assert.equal(inspection.effectiveIsolation, "partial");

		const sel = selectMultiProviderCandidates({
			dataClass: "D0",
			taskClass: "small_edit",
			candidates: [
				{
					harness: "commandcode",
					provider: "command-code",
					modelId: "deepseek/deepseek-v4.1-flash",
					profileModel: "deepseek/deepseek-v4.1-flash",
					displayName: "CMDC DeepSeek",
					billingModel: "plan",
					source: "local-config",
					contextWindow: 200_000,
				},
			],
			availableClis: new Set(["commandcode"]),
			commandCodeResiduals: inspection,
		});
		assert.equal(sel.allEvaluated[0].stagePass.compatible, false);
		assert.ok(sel.allEvaluated[0].blockingReasons.some((r) => r.includes("COMMANDCODE_RESIDUAL_MCP_EXPOSURE")));
	} finally {
		rmSync(fakeHome, { recursive: true, force: true });
	}

	// 4 orthogonal dimensions: HTTP 429 = availabilityEligible only; clean P01/P03 = all 4; synthetic = all 4 false
	const f2v2Corr = buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z");
	const exp429 = makeExp({
		experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
		recordedAt: "2026-12-13T22:39:36.726Z",
		outcome: {
			verifiedPass: false,
			visiblePass: false,
			hiddenPass: true,
			defectsCount: 1,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: "executor_nonzero_exit",
			processTermination: "nonzero_exit",
			missionCompleted: false,
		},
	});
	const expSynth = makeExp({ experienceId: "exp-synth", recordedAt: "2026-12-13T22:40:00.000Z", sourceKind: "synthetic_fixture" });
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: true,
		experiences: [exp429, expSynth, makeExp({ experienceId: "exp-ok", recordedAt: "2026-12-13T22:45:00.000Z" })],
		historicalCorrections: [f2v2Corr],
	});
	const n429 = corpus.normalizedEntries.find((e) => e.record.experienceId === exp429.experienceId);
	assert.equal(n429?.eligibilityDimensions.availabilityEligible, true);
	assert.equal(n429?.eligibilityDimensions.qualityEligible, false);
	assert.equal(n429?.eligibilityDimensions.consumptionEligible, false);
	assert.equal(n429?.eligibilityDimensions.causalEligible, false);

	const nOk = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-ok");
	assert.deepEqual(nOk?.eligibilityDimensions, {
		qualityEligible: true,
		consumptionEligible: true,
		availabilityEligible: true,
		causalEligible: true,
	});
	const nSynth = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-synth");
	assert.deepEqual(nSynth?.eligibilityDimensions, {
		qualityEligible: false,
		consumptionEligible: false,
		availabilityEligible: false,
		causalEligible: false,
	});
});

test("P04.2 #4: PodaController shadow mode logs counterfactual recommendations with ZERO execution authority", async () => {
	const stateRoot = mkdtempSync(join(tmpdir(), "poda-p042-ctrl-"));
	try {
		const workspace = join(stateRoot, "repo");
		mkdirSync(workspace, { recursive: true });
		let executedHarnessCalls = 0;

		const simOpenCodeExecutor: PodaExecutorAdapter = {
			adapterId: "sim-opencode-p042",
			harness: "opencode",
			cliVersion: "2.5.1",
			canApproveSecurity: false,
			dryRunSafe: true,
			execute: async () => {
				executedHarnessCalls += 1;
				return {
					ok: true,
					summary: "Simulated stock S0 execution completed.",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0.004,
					latencyMs: 1_200,
					changedFiles: [],
					commitRef: null,
					observedNewTokens: 5_000,
					observedGrossTokens: 20_000,
				};
			},
		};
		const verifier: PodaVerifierAdapter = {
			verifierId: "det-test-verifier",
			usesModelInference: false,
			verify: async () => ({
				executed: true,
				verifierId: "det-test-verifier",
				verifiedPass: true,
				defectsCount: 0,
				evidenceRefs: ["v:ok"],
				notes: [],
			}),
		};

		const corpusWith429 = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: [
				makeExp({
					experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
					recordedAt: "2026-12-13T22:39:36.726Z",
				}),
			],
			historicalCorrections: [buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:45:00.000Z")],
		});

		const baseAuthority = createDefaultControlPlaneAuthority({
			projectId: "p042-shadow-test",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
			policy: {
				...DEFAULT_ADVISOR_POLICY,
				policyVersion: "p04.2-shadow",
				mandatoryControls: ["independent_verifier"],
			},
		});

		const controller = new PodaController({
			conversationId: "conv-shadow-p042",
			projectId: "p042-shadow-test",
			workspacePath: workspace,
			stateRootDir: join(stateRoot, "poda-state"),
			dryRun: true,
			authority: { ...baseAuthority, autoEscalateDataFloorFromQuery: false },
			directResolvers: [
				{
					id: "r0:git-status",
					description: "Deterministic git status check",
					intent: "read",
					idempotent: true,
					endpointPolicy: {
						name: "git-status",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: null,
					},
					matches: (q) => q.toLowerCase().includes("git status"),
					execute: async () => ({ branch: "feat/issue-795-stock-capsule", clean: true }),
				},
			],
			executors: { opencode: simOpenCodeExecutor },
			verifier,
			shadowLearning: {
				enabled: true,
				corpus: corpusWith429,
				availableClis: new Set(["opencode", "codex"]),
				verifiedPrivacyOverrides: {
					"codex:openai-codex:gpt-6.3-astra": { noTrainingVerified: true, zdrVerified: true },
				},
				discoveredCandidates: [
					{
						harness: "opencode",
						provider: "opencode",
						modelId: "deepseek-v4.1-flash-free",
						profileModel: "opencode/deepseek-v4.1-flash-free",
						displayName: "Zen Free",
						billingModel: "api",
						source: "cli-list",
						contextWindow: 200_000,
					},
					{
						harness: "codex",
						provider: "openai-codex",
						modelId: "gpt-6.3-astra",
						profileModel: "gpt-6.3-astra",
						displayName: "GPT 6.3 Astra",
						billingModel: "plan",
						source: "local-config",
						contextWindow: 200_000,
					},
				],
			},
			nowFn: () => "2026-12-13T23:55:00.000Z",
		});

		const zeroOverhead = {
			startupMs: 0,
			startupUsdEq: 0,
			sessionSwitchUsdEq: 0,
			cacheLossUsdEq: 0,
			toolSurfaceUsdEq: 0,
			classificationUsdEq: 0,
			auditAndReviewUsdEq: 0,
			expectedReworkUsdEq: 0,
			coordinationIncludedInParentTelemetry: true,
		};

		const r0Cand: RouteCandidate = {
			candidateId: "r0:git-status",
			label: "r0:git-status",
			routeClass: "R0_DIRECT_TOOL",
			mechanism: "local_cli",
			harness: null,
			model: null,
			billingKind: "none",
			permissions: "read-only",
			capsuleIsolation: "not_applicable",
			privacy: {
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "local-os",
				effectiveAccount: null,
				effectiveEndpoint: null,
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: { meteredCostUsd: 0, apiEquivalentUsd: 0, quotaDeltaByAccount: {}, latencyMs: 25, overhead: zeroOverhead },
			quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, meanDefects: 0, reworkRate: 0 },
		};

		const stockCandidate: RouteCandidate = {
			candidateId: "cand-zen-s0",
			label: "OpenCode Zen Free S0",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: "opencode/deepseek-v4.1-flash-free",
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-free",
				effectiveEndpoint: "https://opencode.ai/zen/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: { meteredCostUsd: 0, apiEquivalentUsd: 0, quotaDeltaByAccount: {}, latencyMs: 30_000, overhead: zeroOverhead },
			quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, meanDefects: 0.06, reworkRate: 0.06 },
		};

		// Turn 1: R0 direct resolution -> shadow matches R0, 0 executors launched
		const t1 = await controller.handleTurn({
			prompt: "Check git status of workspace",
			taskClass: "lookup",
			requestedDataClass: "D0",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			candidates: [r0Cand, stockCandidate],
		});
		assert.equal(t1.route.recommendedRoute, "R0_DIRECT_TOOL");
		assert.equal(t1.shadowRecommendation?.shadowOnlyZeroExecutionAuthority, true);
		assert.equal(t1.shadowRecommendation?.predictorRecommendation.recommendedRoute, "R0_DIRECT_TOOL");

		// Turn 2: R1 -> controller STILL launches OpenCode Zen (`executedHarnessCalls === 1`), while shadow recommends non-throttled Codex counterfactual!
		const t2 = await controller.handleTurn({
			prompt: "Fix bug across modules",
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [stockCandidate],
		});
		assert.equal(t2.route.selectedCandidateId, "cand-zen-s0");
		assert.equal(executedHarnessCalls, 1);
		assert.equal(t2.shadowRecommendation?.decisionDiff.differs, true);
		assert.ok(t2.shadowRecommendation?.decisionDiff.changedAxes.includes("provider"));
		assert.equal(t2.shadowRecommendation?.predictorRecommendation.recommendedCandidateId, "codex:openai-codex:gpt-6.3-astra");
		assert.equal(t2.shadowRecommendation?.decisionDiff.epistemicStatus, "unobserved_counterfactual");
		assert.ok((t2.shadowRecommendation?.uncertaintyAndRisks.rateLimit429Count ?? 0) >= 1);

		// Turn 3: D3 privacy gate -> R3 abstention -> shadow keeps abstained: true and controller remains fail-closed
		const t3 = await controller.handleTurn({
			prompt: "Handle D3 secret keys",
			taskClass: "small_edit",
			requestedDataClass: "D3",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [stockCandidate],
		});
		assert.equal(t3.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(executedHarnessCalls, 1);
		assert.equal(t3.shadowRecommendation?.predictorRecommendation.abstained, true);

		const stored = controller.readShadowRecommendations();
		assert.equal(stored.integrityErrors.length, 0);
		assert.equal(stored.records.length, 3);
	} finally {
		rmSync(stateRoot, { recursive: true, force: true });
	}
});

test("P04.2 #5: Economic utility, multi-provider matrix, non-secret HTTP 429 probes & fixed-rule comparison", () => {
	// Economic score penalizes tight quota + long reset wait without biasing toward free
	const healthySub = evaluateEconomicCandidateScore({
		billingKind: "subscription",
		inPricePer1M: 0,
		outPricePer1M: 0,
		cachedReadPer1M: 0,
		quotaRemainingPct: { window5h: 100, week: 93, resetsInSeconds: 300 },
		providerAvailabilityRate: 0.99,
		expectedQualityProb: 0.85,
		isolation: "stock_with_residuals",
		estimatedNewTokens: 20_000,
		estimatedCachedReadTokens: 100_000,
		estimatedOutputTokens: 2_500,
		marginalSubscriptionUsd: 0.015,
		switchLossTokens: 0,
	});
	const throttledFree = evaluateEconomicCandidateScore({
		billingKind: "free",
		inPricePer1M: 0,
		outPricePer1M: 0,
		cachedReadPer1M: 0,
		quotaRemainingPct: { window5h: null, week: null, resetsInSeconds: null },
		providerAvailabilityRate: 0.6,
		expectedQualityProb: 0.7,
		isolation: "certified",
		estimatedNewTokens: 20_000,
		estimatedCachedReadTokens: 100_000,
		estimatedOutputTokens: 2_500,
		marginalSubscriptionUsd: 0,
		switchLossTokens: 0,
	});
	assert.ok(healthySub.economicUtilityScore > throttledFree.economicUtilityScore);

	// Canonical 5-arm matrix matches P04.2 scope
	const matrix = buildP042MultiProviderMatrix();
	assert.equal(matrix.length, 5);
	assert.deepEqual(
		matrix.map((m) => m.armId),
		["zen-free-baseline", "opencode-go-plan", "openrouter-cheap-api", "commandcode-subscription", "codex-higher-capacity"],
	);

	// Non-secret probes: redacts all secrets & flags Zen HTTP 429 + CommandCode residuals cleanly
	const probes = probeMultiProviderReadiness({
		executor: {
			checkCliVersion: (h) => ({
				available: ["opencode", "commandcode", "codex"].includes(h),
				version: h === "opencode" ? "2.5.1" : h === "commandcode" ? "1.96.1" : "0.177.3",
			}),
			checkAuthConfigured: () => true,
			checkEndpointHttpStatus: (_h, p) => (p === "opencode" ? 429 : 200),
		},
	});
	const zenProbe = probes.find((p) => p.armId === "zen-free-baseline");
	assert.equal(zenProbe?.secretsRedacted, true);
	assert.equal(zenProbe?.rateLimited429, true);
	assert.equal((probes.find((p) => p.armId === "commandcode-subscription")?.residualWarnings.length ?? 0) > 0, true);

	// Predictor vs fixed-rule evaluation preserves uncalibrated caveat & MAE strictly over observed steps
	const runs = [1, 2, 3, 4, 5].map((n) =>
		makeExp({
			experienceId: `exp-eval-${n}`,
			recordedAt: `2026-12-13T1${n}:00:00.000Z`,
		}),
	);
	const replay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: false,
		experiences: runs,
		minSamplesForEstimates: 3,
	});
	const evalMetrics = evaluatePredictorVsFixedRules(replay);
	assert.equal(evalMetrics.totalSteps, 5);
	assert.equal(evalMetrics.sufficientPredictionSteps, 2); // Steps 4 & 5 have priorSampleCount >= 3!
	assert.equal(evalMetrics.calibrationStatus, "uncalibrated_low_sample_exploratory");
	assert.equal(evalMetrics.evaluatedNumericErrorSteps, 2);
	assert.equal(evalMetrics.observedNewTokenMae, 0);
	assert.equal(evalMetrics.fixedBaselines.always_direct_or_r0.observedSteps, 0);
	assert.equal(evalMetrics.fixedBaselines.always_direct_or_r0.unobservedCounterfactualSteps, 5);
});

test("P04.2.1 #6: Anticipatory shadow prediction freezes & persists BEFORE execution; post-execution writes independent ShadowDeviationRecord without retrospective alteration", async () => {
	const stateRoot = mkdtempSync(join(tmpdir(), "poda-p0421-freeze-"));
	try {
		const workspace = join(stateRoot, "repo");
		mkdirSync(workspace, { recursive: true });
		let preExecSnapshotDuringRun: ReturnType<PodaController["readShadowRecommendations"]>["records"] = [];

		// Controller-owned executor mutates outcome (HTTP 429 fail + high tokens) AFTER shadow already froze!
		let returnRateLimitNext = false;
		const makeExec = (): PodaExecutorAdapter => ({
			adapterId: "exec-freeze-test",
			harness: "opencode",
			cliVersion: "2.5.1",
			canApproveSecurity: false,
			dryRunSafe: true,
			execute: async () => {
				// Proof: ShadowLearningRecommendationRecord MUST ALREADY be on disk BEFORE execution starts!
				preExecSnapshotDuringRun = ctrl.readShadowRecommendations().records;
				assert.ok(preExecSnapshotDuringRun.length >= 1);
				if (returnRateLimitNext) {
					return {
						ok: false,
						summary: "Simulated HTTP 429 rate-limit failure during run.",
						provenance: "simulated_adapter",
						nativeSessionId: null,
						observedCacheWarmth: "observed_cold",
						observedPrefixTokens: null,
						observedCacheReadTokens: null,
						observedCacheWriteTokens: null,
						meteredCostUsd: 0,
						apiEquivalentUsd: 0,
						latencyMs: 9_500,
						changedFiles: [],
						commitRef: null,
						observedNewTokens: 45_000,
						observedGrossTokens: 90_000,
						errorMessage: "HTTP 429 FreeUsageLimit",
					};
				}
				return {
					ok: true,
					summary: "Simulated clean completion.",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0.002,
					latencyMs: 1_500,
					changedFiles: [],
					commitRef: null,
					observedNewTokens: 3_000,
					observedGrossTokens: 12_000,
				};
			},
		});

		const baseAuthority = createDefaultControlPlaneAuthority({
			projectId: "p0421-freeze",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
			policy: {
				...DEFAULT_ADVISOR_POLICY,
				policyVersion: "p04.2.1-freeze",
				mandatoryControls: ["independent_verifier"],
			},
		});

		const priorRuns = [1, 2, 3].map((n) =>
			makeExp({
				experienceId: `exp-prior-${n}`,
				recordedAt: `2026-12-13T20:0${n}:00.000Z`,
			}),
		);
		const corpusBefore = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: priorRuns,
		});

		const ctrl = new PodaController({
			conversationId: "conv-freeze-p0421",
			projectId: "p0421-freeze",
			workspacePath: workspace,
			stateRootDir: join(stateRoot, "poda-state"),
			dryRun: true,
			authority: { ...baseAuthority, autoEscalateDataFloorFromQuery: false },
			catalog: undefined,
			executors: { opencode: makeExec() },
			verifier: {
				verifierId: "det-verifier",
				usesModelInference: false,
				verify: async () => ({
					executed: true,
					verifierId: "det-verifier",
					verifiedPass: !returnRateLimitNext,
					defectsCount: returnRateLimitNext ? 1 : 0,
					evidenceRefs: ["v"],
					notes: [],
				}),
			},
			shadowLearning: {
				enabled: true,
				corpus: corpusBefore,
				availableClis: new Set(["opencode"]),
				providers: [
					{
						provider: "opencode",
						harnessHints: ["opencode"],
						authType: "api",
						source: "cli-list",
						authStatus: "active",
						liveModelCount: 1,
					},
				],
				quotas: [
					{
						source: "codex",
						harness: "codex",
						billingModel: "plan",
						plan: "plus",
						capturedAt: "2026-12-13T22:48:49.000Z",
						stale: false,
						unknownReason: null,
						meters: {
							plan: {
								id: "plan",
								label: "plus",
								windows: {
									"5h": { remainingPercent: 100, resetsAt: null, resetsInSeconds: 18000, windowSeconds: 18000 },
									week: { remainingPercent: 93, resetsAt: null, resetsInSeconds: 488000, windowSeconds: 604800 },
								},
							},
						},
					},
				],
			},
			nowFn: () => "2026-12-13T23:59:00.000Z",
		});

		const cand: RouteCandidate = {
			candidateId: "cand-oc-zen",
			label: "Zen Free",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: "opencode/deepseek-v4.1-flash-free",
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-free",
				effectiveEndpoint: "https://opencode.ai/zen/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				quotaDeltaByAccount: {},
				latencyMs: 30_000,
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
			quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, meanDefects: 0, reworkRate: 0 },
		};

		// Turn 1: Clean outcome (newTokens = 3000)
		const turn1 = await ctrl.handleTurn({
			prompt: "Edit module cleanly",
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
		});
		assert.equal(turn1.shadowRecommendation?.frozenBeforeExecution, true);
		assert.equal(Object.isFrozen(turn1.shadowRecommendation), true);
		assert.equal(turn1.shadowRecommendation?.predictorPolicyIdentity.policyVersion, "p04.2.1");
		assert.equal(turn1.shadowRecommendation?.requestAndClassificationSnapshot.taskClass, "multi_module");
		assert.equal(turn1.shadowRecommendation?.providerAndQuotaSnapshot.providers.length, 1);
		assert.equal(turn1.shadowRecommendation?.providerAndQuotaSnapshot.quotas[0].windowWeeklyRemainingPct, 93);
		assert.equal(verifyShadowRecommendationIntegrity(turn1.shadowRecommendation!), true);

		// During Turn 1 execution, the pre-execution record ALREADY matched the persisted hash!
		assert.equal(preExecSnapshotDuringRun[0].shadowId, turn1.shadowRecommendation?.shadowId);
		assert.equal(preExecSnapshotDuringRun[0].recordHashSha256, turn1.shadowRecommendation?.recordHashSha256);

		// Turn 2: Outcome flips completely to failure (HTTP 429, 45k newTokens) ->
		// proves frozen prediction stayed identical & deviation recorded separately!
		returnRateLimitNext = true;
		const turn2 = await ctrl.handleTurn({
			prompt: "Edit module cleanly",
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
		});
		assert.equal(
			turn2.shadowRecommendation?.predictorRecommendation.preStepPrediction.newTokens?.median,
			turn1.shadowRecommendation?.predictorRecommendation.preStepPrediction.newTokens?.median,
		);
		// Turn 1 record in shadow-recommendations.jsonl remained untouched across Turn 2!
		const recStore = ctrl.readShadowRecommendations();
		assert.equal(recStore.records[0].recordHashSha256, turn1.shadowRecommendation?.recordHashSha256);

		const devStore = ctrl.readShadowDeviations();
		assert.equal(devStore.integrityErrors.length, 0);
		assert.equal(devStore.records.length, 2);
		assert.equal(verifyShadowDeviationIntegrity(devStore.records[0]), true);
		assert.equal(verifyShadowDeviationIntegrity(devStore.records[1]), true);
		assert.equal(devStore.records[0].linkedShadowHashSha256, turn1.shadowRecommendation?.recordHashSha256);
		assert.equal(devStore.records[0].predictionComparison.newTokensActualMinusPredictedMedian, 3000 - 18400);
		assert.equal(devStore.records[1].predictionComparison.newTokensActualMinusPredictedMedian, 45000 - 18400);
		assert.equal(devStore.records[1].retrospectiveRecalculationForbidden, true);
		assert.equal(devStore.records[1].autonomousLearningApplied, false);
	} finally {
		rmSync(stateRoot, { recursive: true, force: true });
	}
});

test("P04.2.1 #7: Strict ZDR/no-training on private code D1/D2 cannot be bypassed by tariff, subscription, or economic score", () => {
	const cheapZeroCand: DiscoveredModelCandidate = {
		harness: "opencode",
		provider: "opencode",
		modelId: "deepseek-v4.1-flash-free",
		profileModel: "opencode/deepseek-v4.1-flash-free",
		displayName: "Free Internal Catalog Model ($0)",
		billingModel: "api",
		source: "cli-list",
		contextWindow: 200_000,
		inlinePricing: { inputPer1M: 0, outputPer1M: 0 },
	};
	const cheapPaidCand: DiscoveredModelCandidate = {
		harness: "opencode",
		provider: "openrouter",
		modelId: "deepseek/deepseek-v4.1-flash-1017",
		profileModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
		displayName: "Ultra-cheap $0.02 API",
		billingModel: "api",
		source: "cli-list",
		contextWindow: 200_000,
		inlinePricing: { inputPer1M: 0.02, outputPer1M: 0.2 },
	};
	const subCodexCand: DiscoveredModelCandidate = {
		harness: "codex",
		provider: "openai-codex",
		modelId: "gpt-6.3-astra",
		profileModel: "gpt-6.3-astra",
		displayName: "Codex Paid Plan",
		billingModel: "plan",
		source: "local-config",
		contextWindow: 200_000,
	};

	// Without explicit ZDR+noTraining attestation, ALL THREE are rejected on BOTH D1 & D2 regardless of high prior quality/low price!
	const perfectCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [1, 2, 3, 4].map((n) => makeExp({ experienceId: `perf-${n}`, recordedAt: `2026-12-13T1${n}:00:00.000Z` })),
	});
	for (const dc of ["D1", "D2"] as const) {
		const res = selectMultiProviderCandidates({
			dataClass: dc,
			taskClass: "multi_module",
			candidates: [cheapZeroCand, cheapPaidCand, subCodexCand],
			availableClis: new Set(["opencode", "codex"]),
			corpus: perfectCorpus,
		});
		assert.equal(res.orderedCompatible.length, 0);
		for (const c of res.allEvaluated) {
			assert.equal(c.stagePass.authorized, false);
			assert.equal(c.expectedScore, null); // Eligibility MUST preempt economics!
		}
	}

	// Partial bounded-retention (`zdrVerified: false`) ALSO fails strict D1 default (`requireZdrForPrivate: true`)!
	const resPartialZdrOnD1 = selectMultiProviderCandidates({
		dataClass: "D1",
		taskClass: "multi_module",
		candidates: [cheapPaidCand],
		availableClis: new Set(["opencode"]),
		verifiedPrivacyOverrides: {
			"openrouter/deepseek/deepseek-v4.1-flash-1017": { noTrainingVerified: true, zdrVerified: false },
		},
	});
	assert.equal(resPartialZdrOnD1.orderedCompatible.length, 0);
	assert.ok(resPartialZdrOnD1.allEvaluated[0].blockingReasons.some((r) => r.includes("PRIVACY_ZDR_AND_NOTRAINING_REQUIRED")));
});

test("P04.2.1 #8: CommandCode isolated HOME/USERPROFILE vs project .mcp.json and OpenCode/Pi gateway comparison", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-cmdc-iso-home-"));
	try {
		const cleanHome = join(root, "clean-home");
		const cleanProj = join(root, "clean-proj");
		const dirtyProj = join(root, "dirty-proj");
		mkdirSync(join(cleanHome, ".commandcode"), { recursive: true });
		mkdirSync(cleanProj, { recursive: true });
		mkdirSync(dirtyProj, { recursive: true });
		writeFileSync(join(dirtyProj, ".mcp.json"), JSON.stringify({ mcpServers: { "idu-pi": { command: "node" } } }));

		const cleanRes = inspectCommandCodeResiduals({ homeDir: cleanHome, projectPath: cleanProj });
		assert.equal(cleanRes.supportsDedicatedHomeIsolation, true);
		assert.equal(cleanRes.activeUserMcps.length, 0);
		assert.equal(cleanRes.projectMcpJsonPresent, false);
		assert.equal(cleanRes.effectiveIsolation, "stock_with_residuals");

		const dirtyProjRes = inspectCommandCodeResiduals({ homeDir: cleanHome, projectPath: dirtyProj });
		assert.equal(dirtyProjRes.projectMcpJsonPresent, true);
		assert.equal(dirtyProjRes.effectiveIsolation, "partial");

		const accessModes = buildCommandCodeAccessModeComparison();
		assert.equal(accessModes.length, 5);
		assert.equal(accessModes.find((a) => a.accessModeId === "opencode-commandcode-gateway")?.capsuleIsolation, "certified");
		assert.equal(accessModes.find((a) => a.accessModeId === "opencode-commandcode-anth-gateway")?.capsuleIsolation, "incompatible");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
