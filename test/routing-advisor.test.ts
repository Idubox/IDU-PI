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
	computeWilsonLowerBound95,
	createExperienceRecord,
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
