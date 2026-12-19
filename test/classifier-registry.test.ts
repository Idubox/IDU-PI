import test from "node:test";
import assert from "node:assert/strict";
import {
	buildEmpiricalPerformance,
	ClassifierRegistry,
	evaluateClassifierEligibility,
	minimizeClassificationInput,
	type ClassifierAdapter,
	type ClassifierDescriptor,
} from "../src/classifier-registry.js";
import { DEFAULT_ADVISOR_POLICY } from "../src/routing-advisor.js";

function makeMockAdapter(
	overrides: Partial<ClassifierDescriptor>,
	response?: { id: string; score: number; scoreKind: "heuristic_score" | "calibrated_probability" | "observed_evidence" },
): ClassifierAdapter {
	const descriptor: ClassifierDescriptor = {
		adapterId: "mock:l1-l2",
		label: "Mock Dual-Tier Classifier",
		kind: "low_cost_api",
		supportedTiers: ["L1_FAST_DISAMBIGUATION", "L2_HIGH_PRECISION_ARBITRATION"],
		billingKind: "low_cost_api",
		accountKey: null,
		privacy: {
			egress: "remote_endpoint",
			egressVerification: "declared_remote_contract",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: "verified-vendor",
			effectiveAccount: "acct-paid",
			effectiveEndpoint: "https://verified.example.invalid/v1",
			intermediaries: [],
			noFallbackToUnapproved: true,
			explicitRemoteAuthorization: false,
		},
		costModel: {
			startupMs: 0,
			startupUsdEq: 0,
			perCallMeteredUsd: 0.0005,
			perCallApiEquivalentUsd: 0.0005,
			expectedLatencyMs: 250,
			quotaDelta: { window5hPp: null, windowWeeklyPp: null },
		},
		empiricalPerformance: buildEmpiricalPerformance(18, 20, 0.95),
		optional: true,
		...overrides,
	};

	return {
		descriptor,
		async isAvailable() {
			return { available: true };
		},
		async classify(input) {
			const sel = response ?? {
				id: input.candidates[0]?.id ?? "none",
				score: 0.91,
				scoreKind: "calibrated_probability" as const,
			};
			return {
				adapterId: descriptor.adapterId,
				tierExecuted: input.requiredTier,
				scoreKind: sel.scoreKind,
				status: "selected",
				selections: [sel],
				topScore: sel.score,
				latencyMs: 12,
				meteredCostUsd: descriptor.costModel.perCallMeteredUsd,
				apiEquivalentUsd: descriptor.costModel.perCallApiEquivalentUsd,
				requiresClarification: false,
				warnings: [],
			};
		},
	};
}

test("3A.5 works 100% without GPU, Kev, Jev, or any external provider: L0 resolves clear matches and abstains cleanly when ambiguous", async () => {
	const registry = new ClassifierRegistry(); // Only built-in L0 deterministic!
	const candidates = [
		{ id: "git::status", summary: "Inspect git branch and dirty working tree status." },
		{ id: "db::migrate", summary: "Apply database schema migrations." },
	];

	// Clear match resolved by L0 at $0 with heuristic_score label.
	const clear = await registry.classify({
		taskId: "t-l0-clear",
		dataClass: "D2",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "check git dirty branch status",
		candidates,
	});
	assert.equal(clear.status, "selected");
	assert.equal(clear.adapterId, "l0:deterministic-bm25");
	assert.equal(clear.scoreKind, "heuristic_score");
	assert.equal(clear.selections[0].id, "git::status");
	assert.equal(clear.meteredCostUsd, 0);

	// Ambiguous query with NO eligible L1/L2 adapter -> abstains and asks for clarification!
	const ambiguous = await registry.classify({
		taskId: "t-l0-ambig",
		dataClass: "D1",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "do the thing",
		candidates,
	});
	assert.equal(ambiguous.status, "abstain");
	assert.equal(ambiguous.requiresClarification, true);
});

test("3A.5 privacy is policy-based, not location-based: verified remote ZDR allowed on D1/D2, unverified localhost blocked, diffs/secrets rejected", async () => {
	// 1. Unverified localhost fails closed on D1!
	const unverifiedLocal = makeMockAdapter({
		adapterId: "local:unverified-proxy",
		kind: "local_model",
		billingKind: "local",
		privacy: {
			egress: "local_only",
			egressVerification: "unverified",
			training: "unknown",
			retention: "unknown",
			policyVerified: false,
			effectiveProvider: "localhost",
			effectiveAccount: null,
			effectiveEndpoint: "http://127.0.0.1:8000",
			intermediaries: [],
			noFallbackToUnapproved: false,
		},
	});
	const localViolations = evaluateClassifierEligibility({
		descriptor: unverifiedLocal.descriptor,
		dataClass: "D1",
		policy: DEFAULT_ADVISOR_POLICY,
		accounts: {},
	});
	assert.ok(localViolations.some((v) => v.code === "PRIVACY_UNVERIFIED_POLICY"));

	// 2. Verified remote ZDR low-cost adapter IS eligible on D1 and (with remote auth) on D2, serving both L1 and L2!
	const remoteZdr = makeMockAdapter({
		adapterId: "remote:cheap-zdr-dual",
		supportedTiers: ["L1_FAST_DISAMBIGUATION", "L2_HIGH_PRECISION_ARBITRATION"],
	});
	const registry = new ClassifierRegistry();
	registry.register(unverifiedLocal);
	registry.register(remoteZdr);

	const candidates = [
		{ id: "cap-a", summary: "Alpha generic handler" },
		{ id: "cap-b", summary: "Beta generic handler" },
	];

	const d1L2 = await registry.classify({
		taskId: "t-d1-l2",
		dataClass: "D1",
		requiredTier: "L2_HIGH_PRECISION_ARBITRATION",
		intentText: "choose best generic handler",
		candidates,
	});
	assert.equal(d1L2.status, "selected");
	assert.equal(d1L2.adapterId, "remote:cheap-zdr-dual");
	assert.equal(d1L2.tierExecuted, "L2_HIGH_PRECISION_ARBITRATION");
	assert.equal(d1L2.scoreKind, "calibrated_probability");

	// D2 without explicitRemoteAuthorization -> abstains (remote blocked, unverified local blocked).
	const d2Blocked = await registry.classify({
		taskId: "t-d2-noauth",
		dataClass: "D2",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "choose best generic handler",
		candidates,
		explicitRemoteAuthorizationForD2: false,
	});
	assert.equal(d2Blocked.status, "abstain");

	// D2 WITH explicitRemoteAuthorization -> remote ZDR adapter selected!
	const d2Allowed = await registry.classify({
		taskId: "t-d2-auth",
		dataClass: "D2",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "choose best generic handler",
		candidates,
		explicitRemoteAuthorizationForD2: true,
	});
	assert.equal(d2Allowed.status, "selected");
	assert.equal(d2Allowed.adapterId, "remote:cheap-zdr-dual");

	// 3. Payload minimizer rejects raw git diffs and embedded secrets BEFORE any classifier runs.
	const diffBlocked = minimizeClassificationInput({
		taskId: "t-diff",
		dataClass: "D1",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "diff --git a/src/a.ts b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new",
		candidates,
	});
	assert.equal(diffBlocked.ok, false);
	assert.ok(diffBlocked.violations.some((v) => v.code === "PRIVACY_UNVERIFIED_POLICY"));

	const secretBlocked = minimizeClassificationInput({
		taskId: "t-secret",
		dataClass: "D1",
		requiredTier: "L1_FAST_DISAMBIGUATION",
		intentText: "use token sk-1234567890abcdef to call tool",
		candidates,
	});
	assert.equal(secretBlocked.ok, false);
	assert.ok(secretBlocked.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN"));
});

test("3A.5 intermediary privacy failure blocks otherwise-compliant remote classifier", () => {
	const badIntermediary = makeMockAdapter({
		adapterId: "remote:leaky-proxy",
		privacy: {
			egress: "remote_endpoint",
			egressVerification: "declared_remote_contract",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: "good-model",
			effectiveAccount: "acct-1",
			effectiveEndpoint: "https://proxy.example.invalid/v1",
			intermediaries: [
				{
					name: "unverified-router",
					training: "unknown",
					retention: "bounded",
					policyVerified: false,
				},
			],
			noFallbackToUnapproved: true,
		},
	});
	const violations = evaluateClassifierEligibility({
		descriptor: badIntermediary.descriptor,
		dataClass: "D1",
		policy: DEFAULT_ADVISOR_POLICY,
		accounts: {},
	});
	assert.ok(violations.some((v) => v.code === "PRIVACY_INTERMEDIARY_TOOL_DENIED"));
});
