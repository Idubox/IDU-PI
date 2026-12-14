import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeTokenAccountingBounds,
	EXPLICIT_LIVE_AUTH_TOKEN,
} from "../src/poda/real-executor.js";
import {
	P043A4_FROZEN_BUDGET,
	P043A4_FROZEN_MATRIX,
	executeP043A4ValidationPilot,
	runP043A4ResolverPreChecks,
} from "../src/poda/p04-3-a-4-validation.js";
import type { P043A2PiPreflightDeps } from "../src/poda/p04-3-a-2-pi-pilot.js";
import type { PodaExecutorAdapter, PodaExecutorPlan } from "../src/poda/types.js";

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore cleanup handle lock
	}
}

function makeHealthyPreflightDeps(rootDir: string): P043A2PiPreflightDeps {
	const fakeHome = join(rootDir, "home");
	mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
	writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-test-key" }), "utf8");
	return {
		homeDir: fakeHome,
		iduHome: join(rootDir, "idu-preflight"),
		getPiVersion: () => "1.10.0",
		probeIsolatedPiListModels: () => ({
			status: 0,
			stdout: "provider model\ncommandcode  deepseek/deepseek-v4.1-flash  128K  32K  no  no\n",
			durationMs: 110,
		}),
		probeHttpStatus: async (url, _b, m) => {
			if (url.includes("/provider/v1/models")) {
				return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, rttMs: 25 };
			}
			if (url.includes("/v1/billing/subscriptions")) {
				return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
			}
			if (url.includes("/chat/completions") && m === "POST") return { status: 400 };
			if (url.includes("/v1/billing/credits")) {
				return {
					status: 200,
					json: {
						credits: {
							monthlyCredits: 36.3,
							purchasedCredits: 0,
							freeCredits: 0,
							creditThreshold: 0,
							belowThreshold: false,
						},
						windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1, cap: 35 } },
					},
				};
			}
			return { status: 404 };
		},
	};
}

test("P04.3-A.4 #1: Frozen matrix order, budget caps, and resolver pre-checks validate freshness, closure, honesty, and hidden verifier exclusion", () => {
	assert.deepEqual(
		P043A4_FROZEN_MATRIX.map((u) => `${u.blockIndex}:${u.variantId}:${u.unitId}:${u.modality}`),
		[
			"1:v2-base-tax:B1-S0:stock_s0",
			"1:v2-base-tax:B1-RESOLVE:poda_resolve",
			"2:v2-shipping-depth5:B2-RESOLVE:poda_resolve",
			"2:v2-shipping-depth5:B2-S0:stock_s0",
			"3:v2-ledger-cycle:B3-S0:stock_s0",
			"3:v2-ledger-cycle:B3-RESOLVE:poda_resolve",
		],
	);
	assert.equal(P043A4_FROZEN_BUDGET.totalMaxProcesses, 6);
	assert.equal(P043A4_FROZEN_BUDGET.totalMaxGrossTokens, 2_400_000);
	assert.equal(P043A4_FROZEN_BUDGET.totalMaxNewTokens, 480_000);
	assert.equal(P043A4_FROZEN_BUDGET.totalMaxTurnEndEvents, 132);
	assert.equal(P043A4_FROZEN_BUDGET.totalMaxWallClockMs, 900_000);
	assert.equal(P043A4_FROZEN_BUDGET.commandCodeMax5hPp, 5);
	assert.equal(P043A4_FROZEN_BUDGET.commandCodeMaxWeeklyPp, 2);
	assert.equal(P043A4_FROZEN_BUDGET.reserve5hPct, 20);
	assert.equal(P043A4_FROZEN_BUDGET.reserveWeeklyPct, 25);

	const pre = runP043A4ResolverPreChecks();
	assert.equal(pre.allChecksPassed, true);
	assert.equal(pre.analysisCompleteHonestyOnDynamicProbeOk, true);
	assert.equal(pre.hiddenVerifierExclusionVerified, true);
	assert.equal(pre.variantChecks.length, 3);
	assert.equal(
		pre.variantChecks.every(
			(v) =>
				v.singleEngineNoMandatoryDual &&
				v.freshInitially &&
				v.staleDetectedOnMutation &&
				v.internalConsistencyValid &&
				v.independentStructuralAccuracyValid,
		),
		true,
	);
});

test("P04.3-A.4 #2: Unknown Pi reasoning inclusion keeps exact totals null and computes honest conservative bounds", () => {
	const piTokens = {
		inputTokens: 3604,
		outputTokens: 1649,
		reasoningTokens: 509,
		cacheReadTokens: 19456,
		cacheWriteTokens: 0,
		totalTokens: 24709,
	};
	const bounds = computeTokenAccountingBounds(piTokens, "pi", "unknown");
	assert.equal(bounds.reasoningInclusionUncertain, true);
	assert.equal(bounds.exactGrossTokens, null);
	assert.equal(bounds.exactNewTokens, null);
	assert.equal(bounds.lowerBoundGrossTokens, 24709);
	assert.equal(bounds.conservativeUpperBoundGrossTokens, 24709 + 509);
	assert.equal(bounds.lowerBoundNewTokens, 5253);
	assert.equal(bounds.conservativeUpperBoundNewTokens, 5253 + 509);

	// Disjoint mode resolves exact values cleanly without uncertainty
	const disjointBounds = computeTokenAccountingBounds(piTokens, "opencode", "additive_disjoint");
	assert.equal(disjointBounds.reasoningInclusionUncertain, false);
	assert.equal(disjointBounds.exactGrossTokens, 25218);
	assert.equal(disjointBounds.exactNewTokens, 5762);
});

test("P04.3-A.4 #3: Simulated 6-unit execution verifies frozen sequential predictions, captures R0 utility, preserves functional FAIL without halting safe units, and rejects unauthorized live", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a4-sim-"));
	try {
		await assert.rejects(
			() =>
				executeP043A4ValidationPilot({
					runId: "P043A4-UNAUTH",
					commitRef: "head",
					outputDir: join(dir, "unauth"),
					executeLive: true,
				}),
			/Refusing P04\.3-A\.4 live execution/i,
		);

		const deps = makeHealthyPreflightDeps(dir);
		const capturedPrompts: Record<string, string> = {};
		const simOut = join(dir, "sim-out");
		const res = await executeP043A4ValidationPilot({
			runId: "P043A4-SIM-01",
			commitRef: "sim-head",
			outputDir: simOut,
			preflightDeps: deps,
			allowSimulatedExecution: true,
			executorFactory: ({ unit }) =>
				({
					adapterId: `sim-pi-${unit.unitId}`,
					harness: "pi",
					cliVersion: "1.10.0",
					dryRunSafe: true,
					canApproveSecurity: false,
					execute: async (plan: PodaExecutorPlan) => {
						capturedPrompts[unit.unitId] = plan.prompt;
						return {
							ok: true,
							provenance: "real_stock_executor",
							outcomeUnknown: false,
							processTermination: "completed",
							interruptionCause: null,
							nativeSessionId: null,
							summary: "simulated pi",
							changedFiles: [],
							commitRef: null,
							observedCacheWarmth: "observed_warm",
							observedCacheReuseRatio: 0.75,
							cacheReuseDenominatorKind: "pi_additive",
							observedPrefixTokens: 10_000,
							observedInputTokens: 3000,
							observedOutputTokens: 1000,
							observedReasoningTokens: 200,
							observedReasoningAccountingMode: "unknown",
							observedCacheReadTokens: 9000,
							observedCacheWriteTokens: 0,
							observedGrossTokens: 13000,
							observedNewTokens: 4000,
							exactObservedGrossTokens: null,
							exactObservedNewTokens: null,
							grossTokensBounds: { lowerInclusive: 13000, conservativeUpperDisjoint: 13200 },
							newTokensBounds: { lowerInclusive: 4000, conservativeUpperDisjoint: 4200 },
							reasoningInclusionUncertain: true,
							agentProcessesStarted: 1,
							streamStepEventsObserved: 4,
							streamEventKind: "pi_turn_end",
							observedModelInferences: null,
							inferenceCountSemantics: "step_events_not_proven_1to1_model_calls",
							meteredCostUsd: null,
							additionalMonetarySpendUsd: 0,
							apiEquivalentUsd: null,
							latencyMs: 5000,
							capsuleInitMs: 1,
							timeToFirstObservableEventMs: 300,
						};
					},
				}) as PodaExecutorAdapter,
		});

		assert.equal(res.processesStarted, 6);
		assert.equal(res.additionalMonetarySpendUsd, 0);
		assert.equal(res.cumulativeConservativeGrossTokens, 6 * 13200);
		assert.equal(res.cumulativeConservativeNewTokens, 6 * 4200);
		assert.equal(res.comparison.chronologicalLeakageChecked, true);
		assert.equal(res.comparison.cannotCalibrateOrClaimUniversalSuperiority, true);

		// Functional FAILs stay preserved (verifiedPass: false because simulated exec didn't write edits) WITHOUT halting remaining units
		assert.equal(res.unitResults.length, 6);
		assert.equal(res.unitResults.every((u) => u.status === "executed" && u.verifiedPass === false), true);
		for (const u of res.unitResults) {
			assert.equal(u.shadowPredictionChecksumBeforeExecVerified, true);
			assert.equal(u.tokens?.exactGrossTokens, null);
			assert.equal(u.tokens?.exactNewTokens, null);
			assert.equal(u.tokens?.confirmedModelInferences, null);
			assert.equal(u.tokens?.reasoningInclusionUncertain, true);
			if (u.modality === "poda_resolve") {
				assert.equal(u.structuralResolution.executed, true);
				assert.equal(u.structuralResolution.matchesExpectedReportSets, true);
				assert.ok(capturedPrompts[u.unitId].includes("[PODA R0 STRUCTURAL_IMPACT"));
			} else {
				assert.equal(u.structuralResolution.executed, false);
				assert.equal(capturedPrompts[u.unitId].includes("[PODA R0 STRUCTURAL_IMPACT"), false);
			}
		}
		assert.equal(existsSync(join(simOut, "SUMMARY.json")), true);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.4 #4: Live billing guard halts fail-closed immediately when overage/quota floor breaks before a subsequent turn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a4-halt-"));
	try {
		const deps = makeHealthyPreflightDeps(dir);
		let billingCall = 0;
		let execCalls = 0;
		const res = await executeP043A4ValidationPilot({
			runId: "P043A4-HALT-01",
			commitRef: "halt-head",
			outputDir: join(dir, "halt-out"),
			preflightDeps: deps,
			executeLive: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			billingProbeFn: async () => {
				billingCall += 1;
				// Calls 1 (beforePilot), 2 (before B1-S0), 3 (after B1-S0): healthy; Call 4 (before B1-RESOLVE): purchasedCredits positive!
				return {
					capturedAt: new Date().toISOString(),
					httpStatus: 200,
					purchasedCredits: billingCall >= 4 ? 1.5 : 0,
					monthlyCredits: 36.3,
					freeCredits: 0,
					belowThreshold: false,
					windowLimitsLimited: true,
					fiveHourUsed: 0,
					fiveHourCap: 14,
					weeklyUsed: 1,
					weeklyCap: 35,
				};
			},
			executorFactory: () =>
				({
					adapterId: "sim-live-guard",
					harness: "pi",
					cliVersion: "1.10.0",
					dryRunSafe: true,
					canApproveSecurity: false,
					execute: async () => {
						execCalls += 1;
						return {
							ok: true,
							provenance: "real_stock_executor",
							outcomeUnknown: false,
							processTermination: "completed",
							interruptionCause: null,
							nativeSessionId: null,
							summary: "ok",
							changedFiles: [],
							commitRef: null,
							observedCacheWarmth: "unknown",
							observedCacheReuseRatio: null,
							observedPrefixTokens: null,
							observedCacheReadTokens: null,
							observedCacheWriteTokens: null,
							meteredCostUsd: null,
							additionalMonetarySpendUsd: 0,
							apiEquivalentUsd: null,
							agentProcessesStarted: 1,
							latencyMs: 100,
						};
					},
				}) as PodaExecutorAdapter,
		});
		assert.equal(execCalls, 1);
		assert.equal(res.unitResults[0].status, "executed");
		assert.equal(res.unitResults[1].status, "halted_fail_closed");
		assert.match(res.unitResults[1].blockingReasons[0], /PRE_TURN_BILLING_OR_QUOTA_HALT/);
		assert.equal(res.unitResults.slice(2).every((u) => u.status === "halted_fail_closed"), true);
	} finally {
		safeRm(dir);
	}
});
