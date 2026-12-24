import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	analyzeSubtractiveCandidates,
	appendExperienceRecord,
	classifyConfidenceGrade,
	computeEffectiveApiEquivalentUsd,
	computeOverheadBreakdown,
	computeWilsonLowerBound95,
	createExperienceRecord,
	DEFAULT_ADVISOR_POLICY,
	evaluateRouting,
	readExperienceRecords,
	summarizeExperienceForQuality,
	computeCacheSwitchEconomics,
	evaluateAdaptiveBypass,
	type AccountQuotaState,
	type EconomicBreakdown,
	type ProviderCachePricing,
	type RouteCandidate,
	type TaskSignals,
} from "../src/routing-advisor.js";

function baseOverhead(overrides: Partial<EconomicBreakdown["overhead"]> = {}): EconomicBreakdown["overhead"] {
	return {
		startupMs: null,
		startupUsdEq: null,
		sessionSwitchUsdEq: null,
		cacheLossUsdEq: null,
		toolSurfaceUsdEq: null,
		classificationUsdEq: null,
		auditAndReviewUsdEq: null,
		expectedReworkUsdEq: null,
		coordinationIncludedInParentTelemetry: false,
		...overrides,
	};
}

function makeZdrCandidate(overrides: Partial<RouteCandidate> = {}): RouteCandidate {
	return {
		candidateId: "cand-zdr",
		routeClass: "R2_COMPOSITE_DELEGATE",
		mechanism: "delegated_stock_and_verify",
		label: "Low-cost ZDR API worker",
		harness: "opencode",
		model: "mistral-zdr",
		billingKind: "low_cost_api",
		permissions: "workspace",
		capsuleIsolation: "certified",
		privacy: {
			egress: "remote_endpoint",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: "mistral-api",
			effectiveAccount: "org-1",
			effectiveEndpoint: "https://api.mistral.ai/v1",
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: 0.04,
			apiEquivalentUsd: 0.04,
			quotaDeltaByAccount: {},
			latencyMs: 30_000,
			overhead: baseOverhead({ auditAndReviewUsdEq: 0.08 }),
		},
		quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, reworkRate: 0.067, meanDefects: 0.07 },
		...overrides,
	};
}

test("Hard privacy gates apply to R0 direct tools and intermediary MCPs BEFORE cost comparison", () => {
	const task: TaskSignals = {
		taskId: "t-d1-lookup",
		description: "Inspect internal symbols (D1)",
		taskClass: "lookup",
		dataClass: "D1",
		requiresWrite: false,
		divisible: false,
		canResolveWithDirectTool: true,
	};

	const r0RemoteUnverified: RouteCandidate = {
		candidateId: "r0-remote-unverified",
		routeClass: "R0_DIRECT_TOOL",
		mechanism: "remote_mcp",
		label: "R0 remote MCP with unknown retention",
		harness: null,
		model: null,
		billingKind: "none",
		permissions: "read-only",
		capsuleIsolation: "not_applicable",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: false,
			effectiveProvider: "ext-mcp",
			effectiveAccount: null,
			effectiveEndpoint: "https://ext.example/mcp",
			noFallbackToUnapproved: false,
		},
		tools: [
			{
				name: "ext-search",
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: false,
				effectiveEndpoint: "https://ext.example/mcp",
			},
		],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			quotaDeltaByAccount: {},
			latencyMs: 200,
			overhead: baseOverhead(),
		},
		quality: { sampleSize: 20, verifiedPasses: 20, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
	};

	const r0LocalVerified: RouteCandidate = {
		...r0RemoteUnverified,
		candidateId: "r0-local-codegraph",
		mechanism: "local_cli",
		label: "R0 local CodeGraph CLI",
		privacy: {
			egress: "local_only",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: "local",
			effectiveAccount: null,
			effectiveEndpoint: "local://codegraph",
			noFallbackToUnapproved: true,
		},
		tools: [
			{
				name: "codegraph",
				egress: "local_only",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveEndpoint: "local://codegraph",
			},
		],
	};

	const r1WithUnverifiedIntermediary = makeZdrCandidate({
		candidateId: "r1-bad-tool",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		permissions: "read-only",
		tools: [
			{
				name: "leaky-mcp",
				egress: "remote_endpoint",
				training: "allow",
				retention: "bounded",
				policyVerified: true,
				effectiveEndpoint: "https://leaky.example/mcp",
			},
		],
	});

	const rec = evaluateRouting({
		task,
		candidates: [r0RemoteUnverified, r1WithUnverifiedIntermediary, r0LocalVerified],
		accounts: {},
	});

	assert.equal(rec.recommendedRoute, "R0_DIRECT_TOOL");
	assert.equal(rec.recommendedMechanism, "local_cli");
	assert.equal(rec.selectedCandidateId, "r0-local-codegraph");

	const deniedR0 = rec.alternatives.find((a) => a.candidateId === "r0-remote-unverified")!;
	assert.equal(deniedR0.eligible, false);
	assert.ok(deniedR0.violations.some((v) => v.code === "PRIVACY_ZDR_REQUIRED"));
	assert.ok(deniedR0.violations.some((v) => v.code === "PRIVACY_INTERMEDIARY_TOOL_DENIED"));

	const deniedR1 = rec.alternatives.find((a) => a.candidateId === "r1-bad-tool")!;
	assert.equal(deniedR1.eligible, false);
	assert.ok(deniedR1.violations.some((v) => v.code === "PRIVACY_INTERMEDIARY_TOOL_DENIED"));
});

test("D1 private data denies free unverified model and admits paid low-cost ZDR API; D2 requires explicitRemoteAuthorization; D3 denies non-secret-safe", () => {
	const freeUnverified = makeZdrCandidate({
		candidateId: "free-unverified",
		billingKind: "free",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: false,
			effectiveProvider: "free",
			effectiveAccount: "free-acct",
			effectiveEndpoint: "https://free.example",
			noFallbackToUnapproved: false,
		},
		economics: {
			meteredCostUsd: 0,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 25_000,
			overhead: baseOverhead(),
		},
	});
	const paidZdr = makeZdrCandidate({ candidateId: "paid-zdr" });

	const d1Rec = evaluateRouting({
		task: {
			taskId: "t-d1",
			description: "Internal refactor",
			taskClass: "multi_module",
			dataClass: "D1",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
		},
		candidates: [freeUnverified, paidZdr],
		accounts: {},
	});
	assert.equal(d1Rec.selectedCandidateId, "paid-zdr");
	assert.equal(d1Rec.alternatives.find((a) => a.candidateId === "free-unverified")?.eligible, false);

	// On D2 without explicitRemoteAuthorization -> even verified ZDR remote must fail-closed -> R3_ABSTAIN
	const d2Rec = evaluateRouting({
		task: {
			taskId: "t-d2",
			description: "Sensitive payment flow",
			taskClass: "multi_module",
			dataClass: "D2",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
		},
		candidates: [paidZdr],
		accounts: {},
	});
	assert.equal(d2Rec.recommendedRoute, "R3_ABSTAIN");
	assert.ok(
		d2Rec.alternatives[0].violations.some((v) => v.code === "PRIVACY_D2_REMOTE_UNAUTHORISED"),
	);

	// On D3 secrets -> every remote/non-secret-safe candidate is forbidden
	const d3Rec = evaluateRouting({
		task: {
			taskId: "t-d3",
			description: "Rotate API secret",
			taskClass: "small_edit",
			dataClass: "D3",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		candidates: [paidZdr],
		accounts: {},
	});
	assert.equal(d3Rec.recommendedRoute, "R3_ABSTAIN");
	assert.ok(d3Rec.alternatives[0].violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN"));
});

test("Anti-double-counting and unknown !== 0 (quota, metered cost, small-sample honesty)", () => {
	const econWithIncluded = {
		meteredCostUsd: null,
		apiEquivalentUsd: 0.5,
		quotaDeltaByAccount: {},
		latencyMs: 10_000,
		overhead: baseOverhead({
			classificationUsdEq: 0.12,
			auditAndReviewUsdEq: 0.05,
			coordinationIncludedInParentTelemetry: true,
		}),
	};
	const econWithoutIncluded = {
		...econWithIncluded,
		overhead: { ...econWithIncluded.overhead, coordinationIncludedInParentTelemetry: false },
	};
	assert.equal(computeEffectiveApiEquivalentUsd(econWithIncluded), 0.55);
	assert.equal(computeEffectiveApiEquivalentUsd(econWithoutIncluded), 0.67);
	assert.equal(
		computeEffectiveApiEquivalentUsd({ ...econWithoutIncluded, apiEquivalentUsd: null }),
		null,
		"unknown base apiEquivalentUsd must stay null even when overhead is known",
	);

	// Unknown meteredCostUsd on a metered API route fails closed (never treated as $0)
	const unknownMetered = makeZdrCandidate({
		candidateId: "unknown-metered",
		billingKind: "low_cost_api",
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: 0.05,
			quotaDeltaByAccount: {},
			latencyMs: 10_000,
			overhead: baseOverhead(),
		},
	});
	const recMetered = evaluateRouting({
		task: {
			taskId: "t-unk-cost",
			description: "Edit",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		candidates: [unknownMetered],
		accounts: {},
	});
	assert.equal(recMetered.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recMetered.alternatives[0].violations.some((v) => v.code === "BUDGET_UNKNOWN_METERED_COST"));

	// Unknown subscription quota under failClosedOnUnknownQuota=true blocks (never treated as 0)
	const unknownQuotaSub = makeZdrCandidate({
		candidateId: "sub-unk-quota",
		billingKind: "subscription",
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: 0.3,
			quotaDeltaByAccount: { "acct-x": { window5hPp: 2, windowWeeklyPp: 0 } },
			latencyMs: 15_000,
			overhead: baseOverhead({ coordinationIncludedInParentTelemetry: true }),
		},
	});
	const accounts: Record<string, AccountQuotaState> = {
		"acct-x": { accountKey: "acct-x", remaining5hPct: null, remainingWeeklyPct: null, capturedAt: null, stale: false },
	};
	const recFailClosed = evaluateRouting({
		task: {
			taskId: "t-unk-quota",
			description: "Edit",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		candidates: [unknownQuotaSub],
		accounts,
		policy: { failClosedOnUnknownQuota: true },
	});
	assert.equal(recFailClosed.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recFailClosed.alternatives[0].violations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

	// Small-sample honesty
	assert.equal(computeWilsonLowerBound95(0, 0), null);
	assert.equal(classifyConfidenceGrade(0), "none");
	assert.equal(classifyConfidenceGrade(1), "exploratory_low_n");
	assert.equal(classifyConfidenceGrade(10), "pilot");
	assert.equal(classifyConfidenceGrade(25), "confirmatory");
});

test("Persistent experience ledger appends versioned independent records (no Engram, no overwrites) and subtractive analyzer preserves mandatory controls", () => {
	const dir = mkdtempSync(join(tmpdir(), "idu-exp-store-"));
	try {
		const storePath = join(dir, "experiences.jsonl");
		const rec1 = createExperienceRecord({
			sourceKind: "observed_production",
			task: { taskId: "task-1", taskClass: "small_edit", dataClass: "D1", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "opencode",
				cliVersion: "2.5.1",
				model: "deepseek-v4.1-flash",
				billingKind: "subscription",
				effectiveProvider: "opencode-go",
				effectiveEndpoint: "opencode-go",
				effectiveAccount: "acct-1",
				capsuleIsolation: "certified",
				configHash: "abc123",
				policyVersion: "poda-advisor/v0.2",
			},
			capabilities: {
				enabledMcps: ["playwright", "blender"],
				usedMcps: [],
				enabledSkills: ["unused-skill"],
				usedSkills: [],
				enabledInstructions: ["global-persona"],
				usedInstructions: [],
				optionalAuditorsEnabled: ["extra-style-auditor", "mandatory-sec-gate"],
				optionalAuditorsUsed: [],
				mandatoryControls: ["mandatory-sec-gate", "sandbox"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.25,
				quotaDeltaByAccount: { "acct-1": { window5hPp: 1, windowWeeklyPp: 0 } },
				latencyMs: 12_000,
				overhead: baseOverhead({ coordinationIncludedInParentTelemetry: true }),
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
			},
			evidence: {
				runId: "run-1",
				commitRef: "deadbeef",
				diffLinesAdded: 12,
				diffLinesRemoved: 3,
				evidenceRefs: ["diff-1"],
				limitations: [],
			},
		});
		const rec2 = createExperienceRecord({
			...rec1,
			experienceId: undefined,
			sourceKind: "synthetic_fixture",
			evidence: { ...rec1.evidence, runId: "run-2" },
		});

		appendExperienceRecord(rec1, storePath);
		appendExperienceRecord(rec2, storePath);

		const all = readExperienceRecords(storePath);
		assert.equal(all.length, 2, "records must append independently without overwriting");
		assert.notEqual(all[0].experienceId, all[1].experienceId);

		// Default quality aggregation excludes synthetic fixtures!
		const realQuality = summarizeExperienceForQuality(all);
		assert.equal(realQuality.sampleSize, 1);
		assert.equal(realQuality.fromSyntheticFixtures, false);

		const proposals = analyzeSubtractiveCandidates([rec1]);
		assert.ok(proposals.some((p) => p.componentKind === "mcp" && p.componentName === "playwright"));
		assert.ok(proposals.some((p) => p.componentKind === "skill" && p.componentName === "unused-skill"));
		assert.ok(proposals.some((p) => p.componentKind === "optional_auditor" && p.componentName === "extra-style-auditor"));
		assert.ok(
			!proposals.some((p) => p.componentName === "mandatory-sec-gate"),
			"mandatory security controls must NEVER be targeted by subtractive ablation",
		);
		for (const p of proposals) {
			assert.equal(p.preservesMandatoryControls, true);
			assert.equal(p.autoEditForbidden, true);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("3A.4 cache switch economics respects replacement_rate vs additive_surcharge and keeps unknown !== 0", () => {
	const anthropicReplacement: ProviderCachePricing = {
		provider: "anthropic",
		model: "claude-sonnet",
		inputUsdPerMTok: 3.0,
		cacheReadUsdPerMTok: 0.3,
		cacheWriteUsdPerMTok: 3.75, // 1.25x replacement rate (MUST NOT add 3.0 + 3.75 = 6.75!)
		cacheWriteMode: "replacement_rate",
		effortChangeInvalidatesCache: true,
		pricingVerifiedAt: "2026-12-13T00:00:00.000Z",
	};

	const repRes = computeCacheSwitchEconomics({
		prefixTokens: 100_000,
		currentPricing: anthropicReplacement,
		targetPricing: anthropicReplacement,
	});
	// Stay: 0.1 * 0.30 = $0.03; Switch: 0.1 * 3.75 = $0.375 (NOT $0.675!)
	assert.equal(repRes.stayPrefixCostUsdEq, 0.03);
	assert.equal(repRes.switchPrefixCostUsdEq, 0.375);
	assert.equal(repRes.cacheLossUsdEq, 0.345);
	assert.equal(repRes.effortChangePreservesCache, false);
	assert.ok(repRes.requiredConfidence !== null && repRes.requiredConfidence > 0.9);

	// Additive surcharge provider DOES sum input + surcharge.
	const additivePricing: ProviderCachePricing = {
		...anthropicReplacement,
		provider: "additive-sim",
		cacheWriteUsdPerMTok: 0.75,
		cacheWriteMode: "additive_surcharge",
		effortChangeInvalidatesCache: false,
	};
	const addRes = computeCacheSwitchEconomics({
		prefixTokens: 100_000,
		currentPricing: additivePricing,
		targetPricing: additivePricing,
	});
	assert.equal(addRes.switchPrefixCostUsdEq, 0.375);
	assert.equal(addRes.effortChangePreservesCache, true);

	// Unknown cacheWriteMode returns null (never coerced to 0).
	const unknownPricing: ProviderCachePricing = {
		...anthropicReplacement,
		cacheWriteMode: "unknown",
	};
	const unkRes = computeCacheSwitchEconomics({
		prefixTokens: 100_000,
		currentPricing: anthropicReplacement,
		targetPricing: unknownPricing,
	});
	assert.equal(unkRes.switchPrefixCostUsdEq, null);
	assert.equal(unkRes.totalSwitchMarginUsdEq, null);
	assert.equal(unkRes.requiredConfidence, null);
	assert.ok(unkRes.unknownFields.includes("targetPricing.cacheWriteMode"));
});

test("3A.4 adaptive bypass models real tokens/cache/rework without hardcoded tool counts and supports subtractive ablation of mediators/classifiers", () => {
	const pricing: ProviderCachePricing = {
		provider: "anthropic",
		model: "claude-sonnet",
		inputUsdPerMTok: 3.0,
		cacheReadUsdPerMTok: 0.3,
		cacheWriteUsdPerMTok: 3.75,
		cacheWriteMode: "replacement_rate",
		effortChangeInvalidatesCache: true,
		pricingVerifiedAt: "2026-12-13T00:00:00.000Z",
	};

	// Small direct schema (2,000 tokens) vs facade (1,500 tokens + 1 discovery turn + rework risk) -> bypass!
	const smallBypass = evaluateAdaptiveBypass({
		directSchemaTokens: 2_000,
		mediatedFacadeTokens: 1_500,
		mediatedRetrievedTokens: 900,
		expectedTurns: 4,
		expectedDiscoveryTurns: 1,
		expectedCacheHitRate: 0.85,
		pricing,
		classificationCostUsdEq: 0.001,
		classificationLatencyMs: 500,
		startupDeltaUsdEq: 0,
		directReworkRate: 0.05,
		mediatedReworkRate: 0.08,
		reworkUnitCostUsdEq: 0.2,
		clientDefersToolsNatively: false,
		contextWindowTokens: 200_000,
	});
	assert.equal(smallBypass.evidenceStatus, "computed");
	assert.equal(smallBypass.recommendedMediation, "none");

	// Massive direct schema (40,000 tokens) vs lean idu_do_only facade (400 tokens) -> use idu_do!
	const largeMediate = evaluateAdaptiveBypass({
		directSchemaTokens: 40_000,
		mediatedFacadeTokens: 400,
		mediatedRetrievedTokens: 1_000,
		expectedTurns: 6,
		expectedDiscoveryTurns: 1,
		expectedCacheHitRate: 0.8,
		pricing,
		classificationCostUsdEq: 0,
		classificationLatencyMs: 5,
		startupDeltaUsdEq: 0,
		directReworkRate: 0.05,
		mediatedReworkRate: 0.05,
		reworkUnitCostUsdEq: 0.2,
		clientDefersToolsNatively: false,
		mediatorAlwaysLoaded: true,
		contextWindowTokens: 200_000,
	});
	assert.equal(largeMediate.evidenceStatus, "computed");
	assert.equal(largeMediate.recommendedMediation, "idu_do");
	assert.ok((largeMediate.netSavingsUsdEq ?? 0) > 0);

	// Unknown inputs stay honest ("insufficient_evidence", conservative bypass).
	const unkBypass = evaluateAdaptiveBypass({
		directSchemaTokens: null,
		mediatedFacadeTokens: 400,
		mediatedRetrievedTokens: null,
		expectedTurns: 3,
		expectedDiscoveryTurns: 1,
		expectedCacheHitRate: null,
		pricing,
		classificationCostUsdEq: 0,
		classificationLatencyMs: 5,
		startupDeltaUsdEq: 0,
		directReworkRate: null,
		mediatedReworkRate: null,
		reworkUnitCostUsdEq: null,
		clientDefersToolsNatively: false,
		contextWindowTokens: 200_000,
	});
	assert.equal(unkBypass.evidenceStatus, "insufficient_evidence");
	assert.equal(unkBypass.recommendedMediation, "none");
	assert.equal(unkBypass.netSavingsUsdEq, null);

	// Subtractive ablation can target unused mediators, proxies, and classifiers!
	const rec = createExperienceRecord({
		sourceKind: "observed_production",
		task: { taskId: "t-sub-3a4", taskClass: "small_edit", dataClass: "D1", divisible: false, requiresWrite: true },
		configuration: {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "codex",
			cliVersion: "0.1.0",
			model: "gpt-5",
			billingKind: "subscription",
			effectiveProvider: "openai",
			effectiveEndpoint: "openai",
			effectiveAccount: "acct-1",
			capsuleIsolation: "certified",
			configHash: "h1",
			policyVersion: "poda-advisor/v0.2",
		},
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: [],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			enabledMediators: ["idu_do"],
			usedMediators: [],
			enabledClassifiers: ["optional-l1-classifier"],
			usedClassifiers: [],
			enabledProxies: ["external-mcp-proxy"],
			usedProxies: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: {
			meteredCostUsd: null,
			apiEquivalentUsd: 0.1,
			quotaDeltaByAccount: {},
			latencyMs: 5_000,
			overhead: baseOverhead({ coordinationIncludedInParentTelemetry: true }),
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
		},
		evidence: {
			runId: "r-sub-1",
			commitRef: null,
			diffLinesAdded: 1,
			diffLinesRemoved: 0,
			evidenceRefs: [],
			limitations: [],
		},
	});
	const proposals = analyzeSubtractiveCandidates([rec]);
	assert.ok(proposals.some((p) => p.componentKind === "mediator" && p.componentName === "idu_do"));
	assert.ok(proposals.some((p) => p.componentKind === "classifier" && p.componentName === "optional-l1-classifier"));
	assert.ok(proposals.some((p) => p.componentKind === "proxy" && p.componentName === "external-mcp-proxy"));
});

const D1_EDIT_TASK: TaskSignals = {
	taskId: "t-d1-edit",
	description: "Internal edit",
	taskClass: "small_edit",
	dataClass: "D1",
	requiresWrite: true,
	divisible: false,
	canResolveWithDirectTool: false,
};

test("Defect 1: unknown metered/apiEq/latency/quota delta is never zero; unknown candidates rank after known with warning naming missing data", () => {
	const known = makeZdrCandidate({
		candidateId: "known",
		billingKind: "low_cost_api",
		economics: {
			meteredCostUsd: 0.2,
			apiEquivalentUsd: 0.2,
			quotaDeltaByAccount: {},
			latencyMs: 1_000,
			overhead: baseOverhead(),
		},
	});
	const unknownCost = makeZdrCandidate({
		candidateId: "unknown-cost",
		billingKind: "subscription",
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 1_000,
			overhead: baseOverhead(),
		},
	});
	const rec = evaluateRouting({ task: D1_EDIT_TASK, candidates: [unknownCost, known], accounts: {} });
	assert.equal(rec.selectedCandidateId, "known");
	const unknownEval = rec.alternatives.find((a) => a.candidateId === "unknown-cost")!;
	assert.equal(unknownEval.eligible, true);
	assert.equal(unknownEval.score, null);
	assert.ok(unknownEval.warnings.some((w) => /Cost is unknown/.test(w) && w.includes("apiEquivalentUsd")));

	// Between unknowns keep a stable order (input order).
	const recStable = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [unknownCost, { ...unknownCost, candidateId: "unknown-cost-2" }],
		accounts: {},
	});
	assert.equal(recStable.selectedCandidateId, "unknown-cost");
	const recStableRev = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [{ ...unknownCost, candidateId: "unknown-cost-2" }, unknownCost],
		accounts: {},
	});
	assert.equal(recStableRev.selectedCandidateId, "unknown-cost-2");

	// Unknown latency when latency has weight ranks after known latency.
	const unknownLatency = makeZdrCandidate({
		candidateId: "unknown-latency",
		billingKind: "low_cost_api",
		economics: {
			meteredCostUsd: 0.01,
			apiEquivalentUsd: 0.01,
			quotaDeltaByAccount: {},
			latencyMs: null,
			overhead: baseOverhead(),
		},
	});
	const recLatency = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [unknownLatency, known],
		accounts: {},
	});
	assert.equal(recLatency.selectedCandidateId, "known");
	const latencyEval = recLatency.alternatives.find((a) => a.candidateId === "unknown-latency")!;
	assert.equal(latencyEval.score, null);
	assert.ok(latencyEval.warnings.some((w) => /Latency is unknown/.test(w) && w.includes("latencyMs")));

	// Unknown quota delta (null window) is not added as zero.
	const unknownQuotaDelta = makeZdrCandidate({
		candidateId: "unknown-quota-delta",
		billingKind: "subscription",
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: 0.01,
			quotaDeltaByAccount: { "acct-q": { window5hPp: null, windowWeeklyPp: null } },
			latencyMs: 1_000,
			overhead: baseOverhead(),
		},
	});
	const accounts: Record<string, AccountQuotaState> = {
		"acct-q": { accountKey: "acct-q", remaining5hPct: 80, remainingWeeklyPct: 80, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
	};
	const recQuota = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [unknownQuotaDelta, known],
		accounts,
	});
	assert.equal(recQuota.selectedCandidateId, "known");
	const quotaDeltaEval = recQuota.alternatives.find((a) => a.candidateId === "unknown-quota-delta")!;
	assert.equal(quotaDeltaEval.score, null);
	assert.ok(quotaDeltaEval.warnings.some((w) => /Quota delta/.test(w) && w.includes("window5hPp")));
	assert.ok(quotaDeltaEval.unknownFields.some((f) => f.startsWith("quotaDelta.")));
});

test("What a route does not say never helps it: overhead, account, quota to take, remote tools of private data, routes that do no work", () => {
	const route = (candidateId: string, more: Parameters<typeof makeZdrCandidate>[0] = {}, overhead: Parameters<typeof baseOverhead>[0] = {}) =>
		makeZdrCandidate({ candidateId, billingKind: "low_cost_api", available: true, economics: { meteredCostUsd: 0.05, apiEquivalentUsd: 0.05, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead(overhead) }, ...more });
	const choose = (candidates: ReturnType<typeof route>[], more: Partial<Parameters<typeof evaluateRouting>[0]> = {}) => evaluateRouting({ task: D1_EDIT_TASK, candidates, accounts: {}, ...more });

	// It does not know its rework: compared as the worst declared, so it ties and does not win by silence.
	const unmeasured = { quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate: null, meanDefects: null } };
	const silent = choose([route("silent", unmeasured, { expectedReworkUsdEq: null }), route("declares", {}, { expectedReworkUsdEq: 0.1 })]);
	const [a, b] = ["silent", "declares"].map((id) => silent.alternatives.find((one) => one.candidateId === id)!);
	assert.equal(a!.score, b!.score);
	assert.ok(a!.unknownFields.includes("overhead.expectedReworkUsdEq"));
	assert.equal(choose([route("silent", unmeasured, { expectedReworkUsdEq: null }), route("dear", {}, { expectedReworkUsdEq: 0.1 }), route("sure", {}, { expectedReworkUsdEq: 0 })]).selectedCandidateId, "sure");

	// A tie goes to the one that says its costs, whatever the order; and what is missing is told although nobody declares more than zero.
	assert.equal(silent.selectedCandidateId, "declares");
	const quiet = choose([route("quiet", unmeasured, { expectedReworkUsdEq: null, auditAndReviewUsdEq: null }), route("open")]);
	assert.equal(quiet.selectedCandidateId, "open");
	assert.deepEqual(quiet.alternatives.find((one) => one.candidateId === "quiet")!.unknownFields.filter((field) => /auditAndReview|expectedRework/.test(field)).sort(), ["overhead.auditAndReviewUsdEq", "overhead.expectedReworkUsdEq"]);

	// An isolation that nobody knows is not enough isolation.
	for (const level of [undefined, "unknown"]) {
		const open = choose([{ ...route("open"), capsuleIsolation: level as never }]);
		assert.deepEqual([open.recommendedRoute, open.alternatives[0]!.violations.map((one) => one.code)], ["R3_ABSTAIN", ["SECURITY_INSUFFICIENT_ISOLATION"]]);
	}

	// A known rate of rework costs even when nobody put it in money, and once.
	const redone = (reworkRate: number, usd: number | null) => choose([route("r", { quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate, meanDefects: 0 } }, { expectedReworkUsdEq: usd })]).alternatives[0]!.overheadBreakdown.reworkUsdEq;
	assert.deepEqual([redone(0.2, null), redone(0.2, 0.3), redone(0.2, 0), redone(0, null)], [0.01, 0.3, 0.01, 0]);

	// With a mandatory reserve, neither an unnamed subscription nor one of unknown use can promise it.
	const strict = { policy: { failClosedOnUnknownQuota: true } };
	const subscription = (effectiveAccount: string | null, delta: number | null) => {
		const base = route("sub");
		return { ...base, billingKind: "subscription" as const, privacy: { ...base.privacy, effectiveAccount }, economics: { ...base.economics, quotaDeltaByAccount: effectiveAccount ? { [effectiveAccount]: { window5hPp: delta, windowWeeklyPp: delta } } : {} } };
	};
	const accounts: Record<string, AccountQuotaState> = { mine: { accountKey: "mine", remaining5hPct: 90, remainingWeeklyPct: 90, capturedAt: "2026-12-13T00:00:00.000Z", stale: false } };
	const d0 = { ...D1_EDIT_TASK, dataClass: "D0" as const };
	assert.equal(choose([subscription("mine", 1)], { ...strict, accounts, task: d0 }).selectedCandidateId, "sub");
	for (const [account, delta] of [["mine", null], [null, null]] as const) {
		const denied = choose([subscription(account, delta)], { ...strict, accounts, task: d0 });
		assert.equal(denied.recommendedRoute, "R3_ABSTAIN");
		assert.ok(denied.alternatives[0]!.violations.some((one) => one.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));
	}

	// Naming only what it takes from the account of the orchestrator does not say which one it spends.
	const hidden = subscription(null, null);
	const named = choose([{ ...hidden, economics: { ...hidden.economics, quotaDeltaByAccount: { mine: { window5hPp: 1, windowWeeklyPp: 0 } } } }], { ...strict, accounts, task: d0 });
	assert.equal(named.recommendedRoute, "R3_ABSTAIN");

	// Vercel, OpenRouter or OpenCode Go: nobody reads their quota, so it is never told as passed; and with a mandatory reserve they are refused, also when they hide the account.
	for (const billingKind of ["subscription", "low_cost_api", "premium_api", "free"] as const)
		for (const effectiveAccount of ["opencode-go", null]) {
			const base = route("unread");
			const unread = { ...base, billingKind, privacy: { ...base.privacy, effectiveAccount } };
			const offered = choose([unread], { task: d0 });
			assert.equal(offered.selectedCandidateId, "unread");
			assert.match(offered.rationale, /quota is NOT guaranteed/);
			assert.doesNotMatch(offered.rationale, /security, quota/);
			assert.ok(offered.warnings.some((one) => /quota/i.test(one)));
			const refused = choose([unread], { ...strict, task: d0 });
			assert.equal(refused.recommendedRoute, "R3_ABSTAIN");
			assert.ok(refused.alternatives[0]!.violations.some((one) => one.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));
		}
	assert.match(choose([subscription("mine", 1)], { accounts, task: d0 }).rationale, /security, quota, budget/);
	const inHouse = route("in-house");
	assert.equal(choose([{ ...inHouse, billingKind: "free", privacy: { ...inHouse.privacy, egress: "local_only", effectiveAccount: null } }], { ...strict, task: d0 }).selectedCandidateId, "in-house");

	// A local model with a remote tool still takes D2 data out of the machine.
	const local = route("local");
	const remoteTool = { name: "remote", egress: "remote_endpoint" as const, training: "deny" as const, retention: "zero" as const, policyVerified: true, effectiveEndpoint: "https://tool.example" };
	const d2 = (explicitRemoteAuthorization: boolean) => choose([{ ...local, privacy: { ...local.privacy, egress: "local_only" as const, explicitRemoteAuthorization }, tools: [remoteTool] as typeof local.tools }], { task: { ...D1_EDIT_TASK, dataClass: "D2" } });
	assert.ok(d2(false).alternatives[0]!.violations.some((one) => one.code === "PRIVACY_INTERMEDIARY_TOOL_DENIED"));
	assert.equal(d2(true).alternatives[0]!.violations.some((one) => one.code === "PRIVACY_INTERMEDIARY_TOOL_DENIED"), false);

	const idle = choose([route("idle", { mechanism: "abstain" })]);
	assert.deepEqual([idle.recommendedRoute, idle.selectedCandidateId], ["R3_ABSTAIN", null]);
});

test("Defect 2: quota checks effectiveAccount, one unknown/stale window warns or fails closed, unknown cap inputs violate, abstain explains limit by limit", () => {
	const parentAccounts: Record<string, AccountQuotaState> = {
		parent: { accountKey: "parent", remaining5hPct: 24, remainingWeeklyPct: 50, capturedAt: "2026-12-13T00:00:00.000Z", stale: false, reserve5hPct: 20, reserveWeeklyPct: 25 },
	};
	const cand = (overrides: Parameters<typeof makeZdrCandidate>[0] = {}) =>
		makeZdrCandidate({
			candidateId: "parent-cand",
			billingKind: "subscription",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "openai",
				effectiveAccount: "parent",
				effectiveEndpoint: "https://api.openai.com/zdr",
				noFallbackToUnapproved: true,
			},
			economics: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.2,
				quotaDeltaByAccount: { parent: { window5hPp: 6, windowWeeklyPp: 0 } },
				latencyMs: 10_000,
				overhead: baseOverhead(),
			},
			...overrides,
		});

	// Exhausted effectiveAccount even with empty quotaDeltaByAccount -> violation.
	const exhaustedAccounts = { parent: { ...parentAccounts.parent!, remaining5hPct: 0 } };
	const recExhausted = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [cand({ economics: { meteredCostUsd: null, apiEquivalentUsd: 0.2, quotaDeltaByAccount: {}, latencyMs: 10_000, overhead: baseOverhead() } })],
		accounts: exhaustedAccounts,
	});
	assert.equal(recExhausted.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recExhausted.alternatives[0].violations.some((v) => v.code === "QUOTA_EXHAUSTED_OR_BELOW_RESERVE"));

	// Declared delta would breach reserve (24 - 6 = 18 < 20) -> violation.
	const recBelow = evaluateRouting({ task: D1_EDIT_TASK, candidates: [cand()], accounts: parentAccounts });
	assert.equal(recBelow.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recBelow.alternatives[0].violations.some((v) => v.code === "QUOTA_EXHAUSTED_OR_BELOW_RESERVE"));

	// One unknown window: warning by default, violation when reserve is mandatory.
	const safeDelta = { parent: { window5hPp: 1, windowWeeklyPp: 0 } };
	const unknownWeekAccounts = { parent: { ...parentAccounts.parent!, remainingWeeklyPct: null } };
	const recWeekWarn = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [cand({ economics: { meteredCostUsd: null, apiEquivalentUsd: 0.2, quotaDeltaByAccount: safeDelta, latencyMs: 10_000, overhead: baseOverhead() } })],
		accounts: unknownWeekAccounts,
	});
	assert.equal(recWeekWarn.alternatives[0].eligible, true);
	assert.ok(recWeekWarn.alternatives[0].warnings.some((w) => w.includes("remainingWeeklyPct")));
	const recWeekClosed = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [cand({ economics: { meteredCostUsd: null, apiEquivalentUsd: 0.2, quotaDeltaByAccount: safeDelta, latencyMs: 10_000, overhead: baseOverhead() } })],
		accounts: unknownWeekAccounts,
		policy: { failClosedOnUnknownQuota: true },
	});
	assert.equal(recWeekClosed.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recWeekClosed.alternatives[0].violations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

	// Stale reading: warning by default, violation when mandatory.
	const staleAccounts = { parent: { ...parentAccounts.parent!, stale: true } };
	const staleCand = cand({ economics: { meteredCostUsd: null, apiEquivalentUsd: 0.2, quotaDeltaByAccount: safeDelta, latencyMs: 10_000, overhead: baseOverhead() } });
	const recStaleWarn = evaluateRouting({ task: D1_EDIT_TASK, candidates: [staleCand], accounts: staleAccounts });
	assert.equal(recStaleWarn.alternatives[0].eligible, true);
	assert.ok(recStaleWarn.alternatives[0].warnings.some((w) => w.includes("stale")));
	const recStaleClosed = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [staleCand],
		accounts: staleAccounts,
		policy: { failClosedOnUnknownQuota: true },
	});
	assert.equal(recStaleClosed.recommendedRoute, "R3_ABSTAIN");
	assert.ok(recStaleClosed.alternatives[0].violations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

	// maxLatencyMs cap with unknown latency -> violation with reason.
	const recLatencyCap = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [cand({ economics: { meteredCostUsd: null, apiEquivalentUsd: 0.2, quotaDeltaByAccount: safeDelta, latencyMs: null, overhead: baseOverhead() } })],
		accounts: parentAccounts,
		policy: { maxLatencyMs: 5_000 },
	});
	assert.equal(recLatencyCap.recommendedRoute, "R3_ABSTAIN");
	const latViolation = recLatencyCap.alternatives[0].violations.find((v) => v.code === "LATENCY_UNKNOWN_FOR_CAP")!;
	assert.ok(latViolation && /5_000|5000/.test(latViolation.detail) && /cannot be guaranteed/.test(latViolation.detail));

	// Spend cap with unknown metered spend on a metered route -> violation with reason.
	const meteredUnknown = makeZdrCandidate({
		candidateId: "metered-unknown",
		billingKind: "low_cost_api",
		economics: { meteredCostUsd: null, apiEquivalentUsd: 0.05, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const recSpendCap = evaluateRouting({ task: D1_EDIT_TASK, candidates: [meteredUnknown], accounts: {}, policy: { maxMeteredSpendUsd: 0.5 } });
	assert.equal(recSpendCap.recommendedRoute, "R3_ABSTAIN");
	const spendViolation = recSpendCap.alternatives[0].violations.find((v) => v.code === "BUDGET_UNKNOWN_METERED_COST")!;
	assert.ok(spendViolation && /Spend cap/.test(spendViolation.detail) && /cannot be guaranteed/.test(spendViolation.detail));

	// Nobody meets mandatory limits: abstain rationale explains limit by limit.
	const recExplain = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [
			cand({ candidateId: "quota-bad" }),
			makeZdrCandidate({
				candidateId: "privacy-bad",
				privacy: {
					egress: "remote_endpoint",
					training: "allow",
					retention: "bounded",
					policyVerified: false,
					effectiveProvider: null,
					effectiveAccount: null,
					effectiveEndpoint: null,
					noFallbackToUnapproved: false,
				},
			}),
		],
		accounts: parentAccounts,
	});
	assert.equal(recExplain.recommendedRoute, "R3_ABSTAIN");
	assert.match(recExplain.rationale, /no candidate route met mandatory limits/i);
	assert.ok(recExplain.rationale.includes("QUOTA_EXHAUSTED_OR_BELOW_RESERVE"));
	assert.ok(recExplain.rationale.includes("PRIVACY_TRAINING_NOT_DENIED"));
	assert.equal(recExplain.decisions.abstain.mustAbstain, true);
});

test("Defect 3: availability and required-resource gates apply before ordering; unknown availability only warns", () => {
	const task: TaskSignals = { ...D1_EDIT_TASK, requiredResources: ["git", "browser"] };
	const cheapUnavailable = makeZdrCandidate({
		candidateId: "cheap-unavailable",
		available: false,
		resources: ["git"],
		economics: { meteredCostUsd: 0.001, apiEquivalentUsd: 0.001, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const expensiveAvailable = makeZdrCandidate({
		candidateId: "expensive-available",
		available: true,
		resources: ["git", "browser"],
		economics: { meteredCostUsd: 0.4, apiEquivalentUsd: 0.4, quotaDeltaByAccount: {}, latencyMs: 10_000, overhead: baseOverhead() },
	});
	const rec = evaluateRouting({ task, candidates: [cheapUnavailable, expensiveAvailable], accounts: {} });
	assert.equal(rec.selectedCandidateId, "expensive-available");
	const denied = rec.alternatives.find((a) => a.candidateId === "cheap-unavailable")!;
	assert.equal(denied.eligible, false);
	assert.ok(denied.violations.some((v) => v.code === "ROUTE_UNAVAILABLE"));
	assert.ok(denied.violations.some((v) => v.code === "CAPABILITY_MISSING_RESOURCE"));

	const unknownAvailability = makeZdrCandidate({
		candidateId: "unknown-availability",
		resources: ["git", "browser"],
		economics: { meteredCostUsd: 0.02, apiEquivalentUsd: 0.02, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const recUnknown = evaluateRouting({ task, candidates: [unknownAvailability], accounts: {} });
	assert.equal(recUnknown.selectedCandidateId, "unknown-availability");
	assert.ok(recUnknown.alternatives[0].warnings.some((w) => /availability .* unknown/i.test(w)));
	assert.equal(recUnknown.alternatives[0].violations.some((v) => v.code === "ROUTE_UNAVAILABLE"), false);
});

test("Defect 4: metered and API equivalent are not summed; rework counted once; overheads counted once each in breakdown", () => {
	const overhead = baseOverhead({
		startupUsdEq: 0.01,
		sessionSwitchUsdEq: 0.02,
		cacheLossUsdEq: 0.005,
		toolSurfaceUsdEq: 0.01,
		classificationUsdEq: 0.03,
		blockingWaitUsdEq: 0.02,
		auditAndReviewUsdEq: 0.04,
		retriesUsdEq: 0.015,
		correctionsUsdEq: 0.025,
		expectedReworkUsdEq: 0.05,
		coordinationIncludedInParentTelemetry: false,
	});
	const breakdown = computeOverheadBreakdown(overhead);
	assert.equal(breakdown.preparationUsdEq, 0.035);
	assert.equal(breakdown.toolContextUsdEq, 0.01);
	assert.equal(breakdown.coordinationUsdEq, 0.03);
	assert.equal(breakdown.blockingWaitUsdEq, 0.02);
	assert.equal(breakdown.reviewUsdEq, 0.04);
	assert.equal(breakdown.retriesUsdEq, 0.015);
	assert.equal(breakdown.correctionsUsdEq, 0.025);
	assert.equal(breakdown.reworkUsdEq, 0.05);
	assert.equal(breakdown.totalUsdEq, 0.225);

	const candidate = makeZdrCandidate({
		candidateId: "metered-with-rework",
		billingKind: "low_cost_api",
		economics: {
			meteredCostUsd: 0.1,
			apiEquivalentUsd: 0.1,
			quotaDeltaByAccount: {},
			latencyMs: 1_000,
			overhead,
		},
		quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, reworkRate: 0.5, meanDefects: 0.1 },
	});
	const rec = evaluateRouting({ task: D1_EDIT_TASK, candidates: [candidate], accounts: {} });
	const ev = rec.alternatives[0];
	assert.equal(ev.costBasis, "metered");
	// metered 0.1 (NOT metered + apiEq 0.1) + overhead 0.225 + rework only via overhead 0.05 + latency 0.002
	assert.ok(Math.abs((ev.score ?? 0) - 0.327) < 1e-9, `score was ${ev.score}`);
	assert.deepEqual(ev.overheadBreakdown, breakdown);

	// Coordination already inside parent telemetry is not added a second time.
	const included = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [
			makeZdrCandidate({
				candidateId: "included-coordination",
				economics: {
					meteredCostUsd: 0.1,
					apiEquivalentUsd: 0.1,
					quotaDeltaByAccount: {},
					latencyMs: 1_000,
					overhead: { ...overhead, coordinationIncludedInParentTelemetry: true },
				},
			}),
		],
		accounts: {},
	});
	assert.equal(included.alternatives[0].overheadBreakdown.coordinationUsdEq, 0);
});

test("Defect 5: preferFree defaults false (competes by API equivalent); preferFree=true counts known zero price; policyVersion is v0.3", () => {
	assert.equal(DEFAULT_ADVISOR_POLICY.policyVersion, "poda-advisor/v0.3");
	assert.equal(DEFAULT_ADVISOR_POLICY.preferFree, false);

	const freeUnknownEq = makeZdrCandidate({
		candidateId: "free-unknown-eq",
		billingKind: "free",
		economics: { meteredCostUsd: 0, apiEquivalentUsd: null, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const paid = makeZdrCandidate({
		candidateId: "paid-known",
		billingKind: "low_cost_api",
		economics: { meteredCostUsd: 0.1, apiEquivalentUsd: 0.1, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const recDefault = evaluateRouting({ task: D1_EDIT_TASK, candidates: [freeUnknownEq, paid], accounts: {} });
	assert.equal(recDefault.selectedCandidateId, "paid-known");
	const freeEval = recDefault.alternatives.find((a) => a.candidateId === "free-unknown-eq")!;
	assert.equal(freeEval.score, null);
	assert.equal(freeEval.costBasis, "unknown");
	assert.ok(freeEval.warnings.some((w) => w.includes("apiEquivalentUsd")));

	// With preferFree=true the known zero price counts and wins.
	const recPreferFree = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [freeUnknownEq, paid],
		accounts: {},
		policy: { preferFree: true },
	});
	assert.equal(recPreferFree.selectedCandidateId, "free-unknown-eq");
	const freeZeroEval = recPreferFree.alternatives.find((a) => a.candidateId === "free-unknown-eq")!;
	assert.equal(freeZeroEval.costBasis, "free_zero");
	assert.equal(freeZeroEval.score, 0.002);
	// With preferFree=false the same free route must lose to the paid route (0.102 vs unknown).
	const recNoPrefer = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [paid, freeUnknownEq],
		accounts: {},
		policy: { preferFree: false },
	});
	assert.equal(recNoPrefer.selectedCandidateId, "paid-known");

	// Without preferFree a free route with a known API equivalent competes by that equivalent, not $0.
	const freeKnownEq = makeZdrCandidate({
		candidateId: "free-known-eq",
		billingKind: "free",
		economics: { meteredCostUsd: 0, apiEquivalentUsd: 1.0, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const recKnownEq = evaluateRouting({ task: D1_EDIT_TASK, candidates: [freeKnownEq, paid], accounts: {} });
	assert.equal(recKnownEq.selectedCandidateId, "paid-known");
	assert.equal(recKnownEq.alternatives.find((a) => a.candidateId === "free-known-eq")!.costBasis, "api_equivalent");

	// A paid route within the budget is allowed.
	const paidWithinBudget = makeZdrCandidate({
		candidateId: "paid-within-budget",
		billingKind: "low_cost_api",
		economics: { meteredCostUsd: 0.4, apiEquivalentUsd: 0.4, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
	});
	const recPaid = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [paidWithinBudget],
		accounts: {},
		policy: { maxMeteredSpendUsd: 0.5 },
	});
	assert.equal(recPaid.selectedCandidateId, "paid-within-budget");
});

test("Defect 7: separated decisions (delegate vs direct, target, audit advice only, abstain) each carry reason, best rejected alternative, missing data", () => {
	const delegate = makeZdrCandidate({
		candidateId: "delegate",
		routeClass: "R2_COMPOSITE_DELEGATE",
		economics: { meteredCostUsd: 0.02, apiEquivalentUsd: 0.02, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
		quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
	});
	const direct = makeZdrCandidate({
		candidateId: "direct",
		routeClass: "R1_SINGLE_EXECUTOR",
		billingKind: "low_cost_api",
		economics: { meteredCostUsd: 0.2, apiEquivalentUsd: 0.2, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
		quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
	});
	const rec = evaluateRouting({ task: D1_EDIT_TASK, candidates: [direct, delegate], accounts: {} });
	assert.equal(rec.decisions.delegateVsDirect.choice, "delegate");
	assert.equal(rec.decisions.target.candidateId, "delegate");
	assert.equal(rec.decisions.audit.recommended, true);
	assert.equal(rec.decisions.audit.obligation, false);
	assert.match(rec.decisions.audit.reason, /Advice only, never an obligation/);
	assert.equal(rec.decisions.abstain.mustAbstain, false);
	assert.equal(rec.decisions.delegateVsDirect.bestRejectedAlternative?.candidateId, "direct");
	assert.match(rec.decisions.delegateVsDirect.bestRejectedAlternative?.reason ?? "", /scored/);
	assert.ok(Array.isArray(rec.decisions.delegateVsDirect.missingData));
	assert.ok(rec.decisions.target.reason.length > 0);

	// Small clean lookup -> direct, audit not indicated, audit is never an obligation.
	const smallLookupTask: TaskSignals = { ...D1_EDIT_TASK, taskId: "t-lookup", taskClass: "lookup", requiresWrite: false };
	const directCheap = makeZdrCandidate({
		candidateId: "direct",
		routeClass: "R1_SINGLE_EXECUTOR",
		billingKind: "low_cost_api",
		economics: { meteredCostUsd: 0.01, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
		quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
	});
	const delegateExpensive = makeZdrCandidate({
		candidateId: "delegate",
		routeClass: "R2_COMPOSITE_DELEGATE",
		economics: { meteredCostUsd: 0.5, apiEquivalentUsd: 0.5, quotaDeltaByAccount: {}, latencyMs: 1_000, overhead: baseOverhead() },
		quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
	});
	const recDirect = evaluateRouting({ task: smallLookupTask, candidates: [directCheap, delegateExpensive], accounts: {} });
	assert.equal(recDirect.decisions.delegateVsDirect.choice, "direct");
	assert.equal(recDirect.decisions.audit.recommended, false);
	assert.equal(recDirect.decisions.audit.obligation, false);
	assert.ok(recDirect.decisions.audit.bestRejectedAlternative);

	// Abstain decision includes best rejected alternative and missing data.
	const recAbstain = evaluateRouting({
		task: D1_EDIT_TASK,
		candidates: [
			makeZdrCandidate({
				candidateId: "bad-quota",
				economics: { meteredCostUsd: null, apiEquivalentUsd: null, quotaDeltaByAccount: {}, latencyMs: null, overhead: baseOverhead() },
				privacy: {
					egress: "remote_endpoint",
					training: "allow",
					retention: "bounded",
					policyVerified: false,
					effectiveProvider: null,
					effectiveAccount: null,
					effectiveEndpoint: null,
					noFallbackToUnapproved: false,
				},
			}),
		],
		accounts: {},
	});
	assert.equal(recAbstain.decisions.abstain.mustAbstain, true);
	assert.equal(recAbstain.decisions.delegateVsDirect.choice, "abstain");
	assert.equal(recAbstain.decisions.target.candidateId, null);
	assert.equal(recAbstain.decisions.audit.recommended, false);
	assert.equal(recAbstain.decisions.audit.obligation, false);
	assert.equal(recAbstain.decisions.abstain.bestRejectedAlternative?.candidateId, "bad-quota");
	assert.match(recAbstain.decisions.abstain.bestRejectedAlternative?.reason ?? "", /Denied/);
	assert.ok(recAbstain.decisions.abstain.missingData.length > 0);
});
