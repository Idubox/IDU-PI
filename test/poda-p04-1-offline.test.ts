import test from "node:test";
import assert from "node:assert/strict";
import { createExperienceRecord, type ExperienceRecord } from "../src/routing-advisor.js";
import {
	buildP032F2HistoricalCorrectionRecord,
	buildP033F2v2PartialPilotAvailabilityRecord,
	createTelemetryCorrectionRecord,
} from "../src/poda/prediction-circuit.js";
import {
	buildSupervisedExperienceCorpus,
	generateSupervisedProposals,
	predictTaskOutcome,
	runChronologicalOfflineReplay,
	selectMultiProviderCandidates,
} from "../src/poda/supervised-learning.js";
import type { DiscoveredModelCandidate } from "../src/optimizer/types.js";
import type { QuotaSnapshot } from "../src/types.js";

function makeExp(overrides: Partial<ExperienceRecord> & { experienceId: string; recordedAt: string }): ExperienceRecord {
	const base = createExperienceRecord({
		experienceId: overrides.experienceId,
		recordedAt: overrides.recordedAt,
		sourceKind: overrides.sourceKind ?? "observed_production",
		task: overrides.task ?? {
			taskId: "t-1",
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
			effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
			effectiveAccount: "opencode-zen-public-free",
			capsuleIsolation: "certified",
			configHash: "cfg-1",
			policyVersion: "p03.3-f2v2",
		},
		capabilities: overrides.capabilities ?? {
			enabledMcps: ["codegraph"],
			usedMcps: ["codegraph"],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: ["mandatory-safety", "project-rules-unknown"],
			usedInstructions: [],
			unverifiableInstructions: ["mandatory-safety", "project-rules-unknown"],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: overrides.consumption ?? {
			meteredCostUsd: 0,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 49_000,
			tokens: {
				inputTokens: 21_000,
				outputTokens: 2_600,
				reasoningTokens: 1_900,
				reasoningAccountingMode: "additive_disjoint",
				cacheReadTokens: 165_000,
				cacheWriteTokens: 0,
				grossTokens: 190_500,
				newTokens: 25_500,
				cacheReuseRatio: 0.88,
				firstStepCacheReuseRatio: 0.06,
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
			runId: "run-1",
			commitRef: "ac88afb",
			diffLinesAdded: null,
			diffLinesRemoved: null,
			evidenceRefs: ["ref-1"],
			limitations: [],
		},
	});
	return base;
}

test("P04.1 #1: Experience corpus ingests T01/T02/T02b + P01-P03, applies telemetry deltas, and excludes compromised/synthetic records", () => {
	const f2v1Corr = buildP032F2HistoricalCorrectionRecord(() => "2026-12-13T21:40:00.000Z");
	const f2v2AvailCorr = buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z");

	const expF2v1 = makeExp({
		experienceId: "exp-ff7fc3a0-21e1-4728-845e-20d2498bc18d",
		recordedAt: "2026-12-13T21:07:00.000Z",
		outcome: {
			verifiedPass: false,
			visiblePass: true,
			hiddenPass: true,
			defectsCount: 1,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: "model_failure",
		},
	});
	const exp429 = makeExp({
		experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
		recordedAt: "2026-12-13T22:39:36.726Z",
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: ["mandatory-safety"],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			mandatoryControls: ["independent_verifier"],
		},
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
	const expCodex = makeExp({
		experienceId: "exp-codex-resume",
		recordedAt: "2026-12-13T18:00:00.000Z",
		configuration: {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "existing_session",
			harness: "codex",
			cliVersion: "0.177.3",
			model: "gpt-6.3-astra",
			billingKind: "subscription",
			effectiveProvider: "openai-codex",
			effectiveEndpoint: "codex-subscription-fast",
			effectiveAccount: "codex-plus",
			capsuleIsolation: "stock_with_residuals",
			configHash: "cfg-cx",
			policyVersion: "p02.1.3",
		},
	});
	const telCorr = createTelemetryCorrectionRecord({
		targetRunId: "p02.1.3",
		targetExperienceIds: ["exp-codex-resume"],
		harness: "codex",
		nativeSessionId: "019b18f3-0000-7000-8000-000000000001",
		correctionReason: "Reconcile cumulative resume delta",
		provenance: "codex_rollout_jsonl",
		originalReported: { cumulativeGrossTokens: 120_000, cumulativeNewTokens: 20_000, internalInferences: 8 },
		correctedValues: {
			turnBreakdowns: [
				{
					stepLabel: "turn-2",
					incrementalGrossTokens: 91_506,
					incrementalNewTokens: 13_170,
					incrementalModelCalls: 8,
				},
			],
			cumulativeGrossTokens: 91_506,
			cumulativeNewTokens: 13_170,
			internalInferences: 8,
		},
		nowFn: () => "2026-12-13T18:05:00.000Z",
	});
	const tamperedTelCorr = { ...telCorr, recordHashSha256: "0000badhash" };
	const expSynthetic = makeExp({
		experienceId: "exp-synth-1",
		recordedAt: "2026-12-13T22:55:00.000Z",
		sourceKind: "synthetic_fixture",
	});

	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: true,
		experiences: [expF2v1, exp429, expCodex, expSynthetic],
		telemetryCorrections: [telCorr, tamperedTelCorr],
		historicalCorrections: [f2v1Corr, f2v2AvailCorr],
	});

	assert.equal(corpus.ignoredCorruptedCorrections, 1);
	assert.ok(corpus.normalizedEntries.length >= 14); // 10 historical T01/T02/T02b + 4 added
	const f2v1Norm = corpus.normalizedEntries.find((e) => e.record.experienceId === expF2v1.experienceId);
	assert.equal(f2v1Norm?.bucket, "compromised_excluded_from_causal");
	assert.equal(f2v1Norm?.causalEligible, false);

	const norm429 = corpus.normalizedEntries.find((e) => e.record.experienceId === exp429.experienceId);
	assert.equal(norm429?.bucket, "incomplete_or_unknown");
	assert.equal(norm429?.failureAttribution, "provider_availability");
	assert.equal(norm429?.providerRateLimited429, true);

	const normCodex = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-codex-resume");
	assert.equal(normCodex?.bucket, "corrected_observed");
	assert.equal(normCodex?.effectiveGrossTokens, 91_506);
	assert.equal(normCodex?.effectiveNewTokens, 13_170);

	const normSynth = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-synth-1");
	assert.equal(normSynth?.bucket, "simulated_or_synthetic");
	assert.equal(normSynth?.causalEligible, false);
});

test("P04.1 #2: Deterministic predictor keeps null under insufficient/compromised evidence and labels descriptive ranges honestly", () => {
	const cleanRuns = [
		makeExp({ experienceId: "exp-clean-1", recordedAt: "2026-12-13T22:01:00.000Z" }),
		makeExp({ experienceId: "exp-clean-2", recordedAt: "2026-12-13T22:02:00.000Z" }),
		makeExp({
			experienceId: "exp-clean-3",
			recordedAt: "2026-12-13T22:03:00.000Z",
			consumption: {
				meteredCostUsd: 0,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 53_000,
				tokens: {
					inputTokens: 20_000,
					outputTokens: 2_500,
					reasoningTokens: 2_400,
					reasoningAccountingMode: "additive_disjoint",
					cacheReadTokens: 170_000,
					cacheWriteTokens: 0,
					grossTokens: 194_900,
					newTokens: 24_900,
					cacheReuseRatio: 0.89,
					firstStepCacheReuseRatio: 0.06,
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
		}),
	];
	const synthOnlyCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: cleanRuns.map((r, i) => ({ ...r, experienceId: `s-${i}`, sourceKind: "synthetic_fixture" })),
	});
	const predSynth = predictTaskOutcome(synthOnlyCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "opencode",
		provider: "opencode",
		model: "opencode/deepseek-v4.1-flash-free",
	});
	assert.equal(predSynth.sufficientEvidence, false);
	assert.equal(predSynth.successProbability, null);
	assert.equal(predSynth.newTokens, null);

	const f2v2AvailCorr = buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z");
	const realCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [
			...cleanRuns,
			makeExp({
				experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
				recordedAt: "2026-12-13T22:39:36.726Z",
			}),
		],
		historicalCorrections: [f2v2AvailCorr],
	});

	const predValid = predictTaskOutcome(realCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "opencode",
		provider: "opencode",
		model: "opencode/deepseek-v4.1-flash-free",
	});
	assert.equal(predValid.sufficientEvidence, true);
	assert.equal(predValid.eligibleOutcomeSampleSize, 3);
	assert.equal(predValid.successProbability?.observedRate, 1);
	assert.equal(predValid.newTokens?.semantics, "exploratory_descriptive_range_not_calibrated_pi");
	assert.equal(predValid.providerAvailability.rateLimit429Count, 1);
	assert.equal(predValid.providerAvailability.observedAttempts, 4);
	assert.equal(predValid.providerAvailability.availabilityRate, 0.75);

	// Different harness/provider sharing commercial name "deepseek-v4.1-flash" MUST NOT receive opencode's statistics!
	const predOtherProvider = predictTaskOutcome(realCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "commandcode",
		provider: "command-code",
		model: "deepseek/deepseek-v4.1-flash",
	});
	assert.equal(predOtherProvider.sufficientEvidence, false);
	assert.equal(predOtherProvider.successProbability, null);
	assert.equal(predOtherProvider.matchPrecision, "task_and_route_only");
});

test("P04.1 #3: 5-stage multi-provider selector handles free, subscriptions (CommandCode/Codex/OpenCode Go), cheap APIs, privacy & isolation", () => {
	const candidates: DiscoveredModelCandidate[] = [
		{
			harness: "opencode",
			provider: "opencode",
			modelId: "deepseek-v4.1-flash-free",
			profileModel: "opencode/deepseek-v4.1-flash-free",
			displayName: "DeepSeek V4.1 Flash Free",
			billingModel: "api",
			source: "cli-list",
			contextWindow: 200_000,
		},
		{
			harness: "commandcode",
			provider: "command-code",
			modelId: "deepseek/deepseek-v4.1-flash",
			profileModel: "deepseek/deepseek-v4.1-flash",
			displayName: "CommandCode DeepSeek V4.1 Flash",
			billingModel: "plan",
			source: "local-config",
			contextWindow: 200_000,
		},
		{
			harness: "opencode",
			provider: "openrouter",
			modelId: "deepseek/deepseek-v4.1-flash-1017",
			profileModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
			displayName: "OpenRouter DeepSeek V4.1 Flash 1017",
			billingModel: "api",
			source: "cli-list",
			contextWindow: 200_000,
			inlinePricing: { inputPer1M: 0.02, outputPer1M: 0.2 },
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
		{
			harness: "opencode",
			provider: "opencode-go",
			modelId: "beam-contributor",
			profileModel: "opencode-go/beam-contributor",
			displayName: "Beam Contributor (Open)",
			billingModel: "plan",
			source: "cli-list",
			contextWindow: 128_000,
		},
		{
			harness: "kimi",
			provider: "nan",
			modelId: "mimo-v2.6-flash",
			profileModel: "nan/mimo-v2.6-flash",
			displayName: "NAN MiMo",
			billingModel: "api",
			source: "local-config",
			contextWindow: 128_000,
		},
	];
	const quotas: QuotaSnapshot[] = [
		{
			source: "cmdc",
			harness: "commandcode",
			billingModel: "plan",
			plan: null,
			capturedAt: "2026-12-13T22:50:00.000Z",
			stale: false,
			unknownReason: null,
			meters: {
				plan: {
					id: "plan",
					label: "plan",
					windows: {
						"5h": { remainingPercent: 100, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
						week: { remainingPercent: 96.92, resetsAt: null, resetsInSeconds: null, windowSeconds: 604800 },
					},
				},
			},
		},
		{
			source: "codex",
			harness: "codex",
			billingModel: "plan",
			plan: "plus",
			capturedAt: "2026-12-13T22:50:00.000Z",
			stale: false,
			unknownReason: null,
			meters: {
				plan: {
					id: "plan",
					label: "plus",
					windows: {
						"5h": { remainingPercent: 100, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
						week: { remainingPercent: 93, resetsAt: null, resetsInSeconds: null, windowSeconds: 604800 },
					},
				},
			},
		},
	];

	const availClis = new Set(["opencode", "commandcode", "codex"]); // kimi deliberately missing -> rejected at stage available!
	const corpus429 = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [
			makeExp({
				experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
				recordedAt: "2026-12-13T22:39:36.726Z",
			}),
		],
		historicalCorrections: [buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z")],
	});

	// Strict P04.2 rule: WITHOUT explicit privacy attestations, positive tariff alone does NOT unlock D1!
	const resD1Unattested = selectMultiProviderCandidates({
		dataClass: "D1",
		taskClass: "multi_module",
		requiresMcpIsolation: true,
		candidates,
		availableClis: availClis,
		quotas,
		corpus: corpus429,
	});
	assert.equal(
		resD1Unattested.allEvaluated.find((c) => c.provider === "openrouter")?.billingAndTariffVerified,
		true,
	);
	assert.equal(
		resD1Unattested.allEvaluated.find((c) => c.provider === "openrouter")?.stagePass.authorized,
		false,
	);

	// S1 MCP isolation required WITH explicit no-training attestations -> commandcode (`partial` isolation) MUST fail stage 5 (`compatible`),
	// while codex/opencode stay compatible, and non-throttled openrouter cheap API / codex outrank HTTP-429 opencode-zen free!
	const resS1 = selectMultiProviderCandidates({
		dataClass: "D1",
		taskClass: "multi_module",
		requiresMcpIsolation: true,
		baseline: {
			harness: "opencode",
			provider: "opencode",
			model: "opencode/deepseek-v4.1-flash-free",
			effort: "medium",
		},
		candidates,
		availableClis: availClis,
		verifiedPrivacyOverrides: {
			"commandcode:command-code:deepseek/deepseek-v4.1-flash": {
				noTrainingVerified: true,
				zdrVerified: true,
			},
			"opencode/deepseek-v4.1-flash-free": {
				noTrainingVerified: true,
				zdrVerified: true,
			},
			"openrouter/deepseek/deepseek-v4.1-flash-1017": {
				noTrainingVerified: true,
				zdrVerified: true,
			},
			"codex:openai-codex:gpt-6.3-astra": {
				noTrainingVerified: true,
				zdrVerified: true,
			},
		},
		quotas,
		corpus: corpus429,
	});

	const cmdc = resS1.allEvaluated.find((c) => c.harness === "commandcode");
	assert.equal(cmdc?.stagePass.authorized, true);
	assert.equal(cmdc?.stagePass.compatible, false); // partial isolation rejected when S1 MCP requested
	assert.equal(cmdc?.axesVsBaseline.harnessChanged, true);
	assert.equal(cmdc?.axesVsBaseline.providerChanged, true);
	assert.equal(cmdc?.axesVsBaseline.modelChanged, false);

	const kimi = resS1.allEvaluated.find((c) => c.harness === "kimi");
	assert.equal(kimi?.stagePass.available, false);

	const openContrib = resS1.allEvaluated.find((c) => c.profileModel === "opencode-go/beam-contributor");
	assert.equal(openContrib?.stagePass.authorized, false); // open training disallowed on D1!

	const orCheap = resS1.orderedCompatible.find((c) => c.provider === "openrouter");
	const zenFree = resS1.orderedCompatible.find((c) => c.provider === "opencode");
	assert.ok(orCheap && zenFree);
	assert.ok((orCheap.expectedScore ?? 0) > (zenFree.expectedScore ?? 0));
	assert.equal(orCheap.axesVsBaseline.harnessChanged, false);
	assert.equal(orCheap.axesVsBaseline.providerChanged, true);
	assert.ok(orCheap.commercialNameWarning !== null);

	// D3 -> zero remote candidates pass authorization; unverified local runtime also blocked until explicitly verified!
	const localCand: DiscoveredModelCandidate = {
		harness: "opencode",
		provider: "local",
		modelId: "local/qwen38",
		profileModel: "local/qwen38",
		displayName: "Local Qwen38",
		billingModel: "api",
		source: "local-config",
		contextWindow: 128_000,
	};
	const resD3Unverified = selectMultiProviderCandidates({
		dataClass: "D3",
		taskClass: "small_edit",
		candidates: [...candidates, localCand],
		availableClis: availClis,
		quotas,
	});
	assert.equal(resD3Unverified.orderedCompatible.length, 0);

	const resD3VerifiedLocal = selectMultiProviderCandidates({
		dataClass: "D3",
		taskClass: "small_edit",
		candidates: [...candidates, localCand],
		availableClis: availClis,
		verifiedLocalProviders: new Set(["local"]),
		quotas,
	});
	assert.equal(resD3VerifiedLocal.orderedCompatible.length, 1);
	assert.equal(resD3VerifiedLocal.orderedCompatible[0].privacyPolicy, "local_verified");
});

test("P04.1 #4: Subtractive/constructive proposals protect mandatory/low-frequency controls and respect insufficient evidence", () => {
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [
			makeExp({
				experienceId: "exp-1",
				recordedAt: "2026-12-13T22:00:00.000Z",
				capabilities: {
					enabledMcps: ["security-scanner", "docs-helper"],
					usedMcps: [],
					enabledSkills: [],
					usedSkills: [],
					enabledInstructions: ["mandatory-safety", "unobserved-guide"],
					usedInstructions: [],
					unverifiableInstructions: ["mandatory-safety", "unobserved-guide"],
					optionalAuditorsEnabled: ["independent-sec-auditor"],
					optionalAuditorsUsed: [],
					mandatoryControls: ["independent_verifier"],
				},
			}),
			makeExp({
				experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
				recordedAt: "2026-12-13T22:39:36.726Z",
			}),
		],
		historicalCorrections: [buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z")],
	});

	const evalRes = selectMultiProviderCandidates({
		dataClass: "D0",
		taskClass: "multi_module",
		candidates: [
			{
				harness: "opencode",
				provider: "openrouter",
				modelId: "deepseek/deepseek-v4.1-flash-1017",
				profileModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
				displayName: "OpenRouter 1017",
				billingModel: "api",
				source: "cli-list",
				contextWindow: 200_000,
				inlinePricing: { inputPer1M: 0.02, outputPer1M: 0.2 },
			},
		],
		availableClis: new Set(["opencode"]),
		corpus,
	});

	const out = generateSupervisedProposals({
		corpus,
		taskClass: "multi_module",
		candidateEvaluation: evalRes,
		minSamplesPerArm: 3,
	});

	const secGuard = out.proposals.find((p) => p.targetScope.targetCapabilityId === "mcp:security-scanner");
	const audGuard = out.proposals.find((p) => p.targetScope.targetCapabilityId === "optional_auditor:independent-sec-auditor");
	assert.equal(secGuard?.status, "protected_invariant");
	assert.equal(audGuard?.status, "protected_invariant");

	const unobsHoldOrAbl = out.proposals.find((p) => (p.targetScope.targetCapabilityId ?? "").includes("unobserved-guide"));
	assert.equal(unobsHoldOrAbl, undefined); // unverifiable instructions never produce subtractive candidates!

	const docsHold = out.proposals.find((p) => p.targetScope.targetCapabilityId === "mcp:docs-helper");
	assert.equal(docsHold?.status, "hold_insufficient_evidence"); // n=1 < 3!

	const provProp = out.proposals.find((p) => p.dimension === "provider_or_model_validation");
	assert.equal(provProp?.epistemicBasis, "unobserved_counterfactual");
	assert.equal(provProp?.autoApplyForbidden, true);
	assert.equal(provProp?.preservesMandatoryControls, true);
});

test("P04.1 #5: Chronological offline replay enforces zero future leakage and never conflates counterfactuals with observed results", () => {
	const seq = [
		makeExp({ experienceId: "exp-s1", recordedAt: "2026-12-13T10:00:00.000Z" }),
		makeExp({
			experienceId: "exp-205a1725-1dd3-4379-954a-1898fec95c2f",
			recordedAt: "2026-12-13T11:00:00.000Z",
		}),
		makeExp({ experienceId: "exp-s3", recordedAt: "2026-12-13T12:00:00.000Z" }),
		makeExp({ experienceId: "exp-s4", recordedAt: "2026-12-13T13:00:00.000Z" }),
		makeExp({
			experienceId: "exp-s5-d3",
			recordedAt: "2026-12-13T14:00:00.000Z",
			task: { taskId: "t-d3", taskClass: "small_edit", dataClass: "D3", divisible: false, requiresWrite: false },
		}),
	];
	// Synthetic fixture injected in the past MUST be filtered out cleanly
	const synthPast = makeExp({
		experienceId: "exp-synth-past",
		recordedAt: "2026-12-13T09:00:00.000Z",
		sourceKind: "synthetic_fixture",
	});

	const replay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: false,
		experiences: [...seq.slice().reverse(), synthPast], // Intentionally out-of-order input!
		historicalCorrections: [buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T11:01:00.000Z")],
		minSamplesForEstimates: 3,
		candidates: [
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
				harness: "opencode",
				provider: "openrouter",
				modelId: "deepseek/deepseek-v4.1-flash-1017",
				profileModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
				displayName: "OpenRouter 1017",
				billingModel: "api",
				source: "cli-list",
				contextWindow: 200_000,
				inlinePricing: { inputPer1M: 0.02, outputPer1M: 0.2 },
			},
		],
		availableClis: new Set(["opencode"]),
	});

	assert.equal(replay.zeroFutureLeakageGuaranteed, true);
	assert.equal(replay.counterfactualsNeverMarkedObserved, true);
	assert.equal(replay.totalChronologicalSteps, 5); // Synthetic filtered out!

	// Step 1 knows ZERO future steps
	assert.equal(replay.steps[0].experienceId, "exp-s1");
	assert.equal(replay.steps[0].priorSampleCount, 0);
	assert.equal(replay.steps[0].preStepPrediction.sufficientEvidence, false);
	assert.equal(replay.steps[0].preStepPrediction.successProbability, null);

	// Step 2 happened BEFORE step 2's 429 occurred -> preStepPrediction at t=2 has ZERO 429s!
	assert.equal(replay.steps[1].preStepPrediction.providerAvailability.rateLimit429Count, 0);

	// Step 3 occurs AFTER step 2's 429 + correction -> recommends healthy non-throttled alternative -> tagged counterfactual!
	assert.equal(replay.steps[2].preStepPrediction.providerAvailability.rateLimit429Count, 1);
	assert.equal(replay.steps[2].epistemicStatus, "unobserved_counterfactual");
	assert.ok((replay.steps[2].recommendedCandidateId ?? "").includes("openrouter"));

	// Step 5 (D3 remote) -> R3_ABSTAIN -> counterfactual!
	assert.equal(replay.steps[4].abstained, true);
	assert.equal(replay.steps[4].recommendedAction, "R3_ABSTAIN");
	assert.equal(replay.steps[4].epistemicStatus, "unobserved_counterfactual");
});
