import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { QuotaSnapshot } from "../src/types.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_EXECUTOR,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_SERVICE_WINDOW_PROVENANCE,
	addP07TaskRunUsage,
	createEmptyP07BlockUsage,
	isP07ProvenanceEligibleForPolicyPromotion,
	isP07ProvenanceEligibleForRevisionSpecificLearning,
} from "../src/poda/p07-policy.js";
import {
	P07A_POLICY_V2_PROPOSAL,
	evaluateP07V2ProposalShape,
} from "../src/poda/p07-policy-v2-proposal.js";
import {
	P07_APPROVED_CONTROL_ANCHORS,
	evaluateP07AnchorBinding,
	verifyP07ApprovedAnchorsMatchCurrent,
	type P07AnchoredLiveAuthorization,
	type P07ApprovedControlAnchors,
} from "../src/poda/p07-approved-controls.js";
import {
	captureP07FrozenControlIntegrity,
	compareP07FrozenControlIntegrity,
	computeP07ActivePolicySha256,
	computeP07BudgetSha256,
	computeP07VerifierArtifactSha256,
	evaluateP07PerTurnSkillArtifactIntegrity,
} from "../src/poda/p07-control-integrity.js";
import {
	observeP07CommandCodeCliVersionWithoutUpdating,
	observeP07CommandCodeConfigFingerprint,
	observeP07PiVersionWithoutUpdating,
	type P07LiveHostContext,
} from "../src/poda/p07-host-controls.js";
import {
	buildP07MinimalIsolatedWorkerEnv,
	evaluateP07EffectiveIsolation,
	evaluateP07WorkerBoundaryProbe,
	observeP07CurrentIsolation,
	type P07IsolationObservation,
} from "../src/poda/p07-isolation.js";
import {
	P07_ASSISTANCE_SKILL_SHA256,
} from "../src/poda/p07-ablation.js";
import {
	buildP07ServiceIdentitySnapshot,
	collectP07CommandCodeCatalogEvidence,
	inferP07ObservedRevisionFromMetadata,
} from "../src/poda/p07-service-identity.js";
import { verifyP07TaskDetailed } from "../src/poda/p07-tasks.js";
import {
	evaluateP07LiveActivationGate,
	buildP07LiveExecutorConfig,
	runP07LiveBlock,
	type P07LiveActivePolicy,
} from "../src/poda/p07-live-runner.js";
import {
	buildP07SimulationCatalogEvidence,
	buildP07SimulationEffectiveIsolation,
	runP07LiveBlockSimulation,
} from "../src/poda/p07-live-simulation.js";
import {
	addPodaBudgetIssue,
	computePodaConservativeTurnLimits,
	computePodaRemainingAllowance,
	createPodaBudgetLedger,
	evaluatePodaBudgetCaps,
	evaluatePodaBudgetStart,
	initializePodaBudgetLedger,
	loadPodaBudgetLedger,
	loadPodaBudgetLedgerOrThrow,
	quotaBaselineFromSnapshot,
	reconcilePodaQuotaWindowTransition,
	recordPodaBudgetUsageDelta,
	savePodaBudgetLedger,
} from "../src/poda/poda-budget-ledger.js";
import {
	PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
	validatePodaMissionContract,
	validatePodaSanitizedSelfDevWorkspacePlan,
	type PodaMissionContract,
} from "../src/poda/poda-mission-contract.js";
import { PODA_FUTURE_OBSERVER_CONTRACT } from "../src/poda/poda-observer-contract.js";
import {
	buildPellizcoConstitution,
	createPellizcoOfflineFixture,
	evaluatePellizcoIndependentVerdict,
	runPellizcoOfflineAdversarialCases,
	verifyPellizcoConstitutionIntegrity,
} from "../src/poda/pellizco.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function activePolicyFixture(): P07LiveActivePolicy {
	return {
		policyVersion: "p07a-policy/v2",
		status: "active",
		liveExecutionAuthorized: true,
		unknownRevisionServiceWindowAllowed: true,
		serviceWindowRulesAccepted: true,
		acknowledgesUnobservableSilentUpdate: true,
		noPromotionFromServiceWindowExperiences: true,
		serviceWindowProvenance: P07_SERVICE_WINDOW_PROVENANCE,
		descriptiveAnalysisOnly: true,
		mandatoryControls: [...P07_MANDATORY_CONTROLS],
		taskOrders: P07_A_POLICY.tasks.orders,
		turnsPerTaskRun: 2,
		budget: P07_A_BUDGET,
	};
}

function controlGateFixture() {
	const activePolicy = activePolicyFixture();
	const isolation = buildP07SimulationEffectiveIsolation("2026-12-14T23:00:00.000Z");
	const hostContext: P07LiveHostContext = {
		schemaVersion: 1,
		observedAt: "2026-12-14T23:00:00.000Z",
		observedHeadCommitSha: "a".repeat(40),
		headCommitObservationError: null,
		piVersion: { observed: true, version: "1.10.0", source: "fixture", error: null },
		commandCodeCliVersion: { observed: true, version: "1.96.2", source: "fixture", error: null },
		commandCodeConfig: { observed: true, sha256: "c".repeat(64), source: "fixture", error: null },
		commandCodeCredential: { available: true, source: "fixture", parentEnvHasCommandCodeApiKey: false },
		credentialEnvIsolation: { isolated: true, forbiddenKeysDetected: [] },
		isolation,
	};
	const snapshot = captureP07FrozenControlIntegrity();
	const anchors: P07ApprovedControlAnchors = {
		...P07_APPROVED_CONTROL_ANCHORS,
		approvedActivePolicyHashes: [computeP07ActivePolicySha256(activePolicy)],
	};
	const authorization: P07AnchoredLiveAuthorization = {
		authorizationReference: "test-auth",
		runId: "p07-a-test",
		operator: "test-operator",
		authorizedAt: "2026-12-14T23:00:00.000Z",
		policyVersion: activePolicy.policyVersion,
		commitSha: "a".repeat(40),
		policySha256: computeP07ActivePolicySha256(activePolicy),
		budgetSha256: snapshot.budgetSha256,
		profileManifestFingerprints: snapshot.profileManifestFingerprints,
		skillSha256: snapshot.skillSha256,
		verifierSha256: snapshot.verifierSha256,
		hostConfigSha256: "c".repeat(64),
	};
	const providerBinding = {
		accountLabel: "cc-test",
		subscriptionLabel: "commandcode-test",
		credentialEnvIsolationVerified: true,
		harnessVersion: "1.10.0",
		tariffVerifiedAt: "2026-12-14T23:00:00.000Z",
	};
	return { activePolicy, isolation, hostContext, snapshot, anchors, authorization, providerBinding };
}

test("P07.3 C1 anchors: real hashes bind commit/policy/budget/manifests/skill/verifier/config and fail closed on drift", () => {
	assert.equal(verifyP07ApprovedAnchorsMatchCurrent().valid, true);
	const f = controlGateFixture();
	const gate = evaluateP07LiveActivationGate({
		authorization: f.authorization,
		activePolicy: f.activePolicy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding: f.providerBinding,
		hostContext: f.hostContext,
		approvedAnchors: f.anchors,
	});
	assert.equal(gate.allowed, true, gate.reasons.join("; "));
	assert.equal(gate.unknownRevisionServiceWindow, true);
	assert.equal(
		evaluateP07LiveActivationGate({
			authorization: f.authorization,
			activePolicy: f.activePolicy,
			observedRevision: P07_MODEL_REVISION_OBSERVATION,
			budgetActivated: true,
			providerBinding: f.providerBinding,
			hostContext: f.hostContext,
		}).allowed,
		false,
		"production default anchors intentionally contain no approved active policy hash",
	);
	const mutations: Array<[string, Partial<P07AnchoredLiveAuthorization>, RegExp]> = [
		["commit", { commitSha: "b".repeat(40) }, /commitSha/],
		["policy", { policySha256: "d".repeat(64) }, /policySha256/],
		["budget", { budgetSha256: "e".repeat(64) }, /budgetSha256/],
		["manifests", { profileManifestFingerprints: { I0: "f".repeat(64), I1: f.authorization.profileManifestFingerprints.I1 } }, /manifest fingerprints/],
		["skill", { skillSha256: "1".repeat(64) }, /skillSha256/],
		["verifier", { verifierSha256: "2".repeat(64) }, /verifierSha256/],
		["config", { hostConfigSha256: "3".repeat(64) }, /hostConfigSha256/],
	];
	for (const [name, patch, re] of mutations) {
		const binding = evaluateP07AnchorBinding({
			authorization: { ...f.authorization, ...patch },
			activePolicy: f.activePolicy,
			hostContext: f.hostContext,
			anchors: f.anchors,
			currentSnapshot: f.snapshot,
		});
		assert.equal(binding.allowed, false, name);
		assert.ok(binding.reasons.some((r) => re.test(r)), `${name}: ${binding.reasons.join("; ")}`);
	}
	const nonGenerative = evaluateP07LiveActivationGate({
		authorization: f.authorization,
		activePolicy: f.activePolicy,
		observedRevision: { ...P07_MODEL_REVISION_OBSERVATION, liveInferenceUsed: true },
		budgetActivated: true,
		providerBinding: f.providerBinding,
		hostContext: f.hostContext,
		approvedAnchors: f.anchors,
	});
	assert.equal(nonGenerative.allowed, false);
	assert.ok(nonGenerative.reasons.some((r) => /generative inference/.test(r)));
});

test("P07.3 C2 simulation: full four-run loop with fake deps is marked simulation and honors frozen order/pairs", async () => {
	const root = tmp("p07-3-sim-");
	try {
		const res = await runP07LiveBlockSimulation({
			rootDir: root,
			taskRuns: [
				{ verifiedPass: false, grossTokens: 1000, newTokens: 400 },
				{ verifiedPass: true, grossTokens: 1200, newTokens: 500 },
				{ verifiedPass: true, grossTokens: 900, newTokens: 300 },
				{ verifiedPass: true, grossTokens: 1100, newTokens: 450 },
			],
		});
		assert.equal(res.executionMode, "OFFLINE_SIMULATION");
		assert.equal(res.liveExecutionPerformed, false);
		assert.equal(res.status, "completed", res.reasons.join("; "));
		assert.equal(res.provenance, P07_SERVICE_WINDOW_PROVENANCE);
		assert.deepEqual(
			res.runs.map((r) => `${r.taskId}:${r.profileId}`),
			["p07-task-a:I0", "p07-task-a:I1", "p07-task-b:I1", "p07-task-b:I0"],
		);
		assert.equal(res.runs[0]?.outcome.classification, "experimental_functional_fail");
		assert.equal(res.runs[1]?.outcome.classification, "experimental_functional_pass");
		assert.equal(res.budgetLedgerUsage?.taskRunsStarted, 4);
		assert.equal(res.budgetLedgerUsage?.turnsStarted, 8);
		assert.equal(res.budgetLedgerUsage?.grossTokens, 4200);
		assert.equal(res.budgetLedgerUsage?.newTokens, 1650);
		assert.equal(res.budgetLedgerUsage?.providerUsagePp.commandcode?.shortPp, 0.8);
		assert.equal(res.budgetLedgerUsage?.providerUsagePp.commandcode?.weeklyPp, 0.4);
		const ledgerFile = join(root, "ledgers", "p07-live-block-budget.json");
		const persisted = loadPodaBudgetLedgerOrThrow(ledgerFile);
		assert.equal(persisted?.usage.taskRunsStarted, 4);
		assert.equal(persisted?.baseline?.budgetSha256, computeP07BudgetSha256());
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.3 C2/C3 control failure stops block without reordering or retry; metadata drift and cap excess fail closed", async () => {
	const root = tmp("p07-3-sim-stop-");
	try {
		const controlFail = await runP07LiveBlockSimulation({
			rootDir: join(root, "cf"),
			taskRuns: [
				{},
				{ controlFailureReasons: ["identity metadata changed"] },
				{},
				{},
			],
		});
		assert.equal(controlFail.status, "stopped_control_failure");
		assert.equal(controlFail.runs.length, 2);
		assert.ok(controlFail.reasons.some((r) => r.includes("identity metadata changed")));
		assert.equal(controlFail.runs[1]?.outcome.requiresNewAuthorization, true);

		const baseCatalog = buildP07SimulationCatalogEvidence("2026-12-14T23:00:00.000Z");
		const changedCatalog = buildP07SimulationCatalogEvidence("2026-12-14T23:00:02.000Z", {
			model: { ...baseCatalog.model!, stableSha256: "changed-catalog-stable-sha" },
		});
		const drift = await runP07LiveBlockSimulation({
			rootDir: join(root, "drift"),
			catalogSequence: [baseCatalog, baseCatalog, changedCatalog],
			taskRuns: [{}, {}, {}, {}],
		});
		assert.equal(drift.status, "stopped_control_failure");
		assert.equal(drift.runs.length, 1);
		assert.ok(drift.changedMetadataStops.length >= 1);

		const capExcess = await runP07LiveBlockSimulation({
			rootDir: join(root, "cap"),
			taskRuns: [{ providerShortPp: 6 }, {}, {}, {}],
		});
		assert.equal(capExcess.status, "stopped_control_failure");
		assert.equal(capExcess.runs.length, 1);
		assert.ok(capExcess.reasons.some((r) => /short-window cap exceeded/.test(r)));

		const deadline = await runP07LiveBlockSimulation({
			rootDir: join(root, "deadline"),
			taskRuns: [{ elapsedMs: P07_A_BUDGET.block.maxWallClockMs + 1 }, {}, {}, {}],
		});
		assert.equal(deadline.status, "stopped_control_failure");
		assert.ok(deadline.reasons.some((r) => /global block deadline exceeded/.test(r)));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.3 C3 cumulative ledger: one baseline, no reset, cumulative provider pp, ambiguity/reset/incomplete fail closed", () => {
	const root = tmp("p07-3-ledger-");
	try {
		const path = join(root, "block-budget.json");
		const quota: QuotaSnapshot = {
			source: "cmdc",
			harness: "commandcode",
			billingModel: "plan",
			plan: null,
			meters: {
				plan: {
					id: "plan",
					label: "test",
					windows: {
						"5h": { remainingPercent: 80, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
						week: { remainingPercent: 85, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
					},
				},
			},
			capturedAt: "2026-12-14T23:00:00.000Z",
			stale: false,
			unknownReason: null,
		};
		const init = initializePodaBudgetLedger(path, {
			ledgerId: "p07-test-block",
			label: "test block",
			establishedAt: "2026-12-14T23:00:00.000Z",
			budgetSha256: computeP07BudgetSha256(),
			quotaBaseline: quotaBaselineFromSnapshot(quota),
			providers: ["commandcode"],
		});
		assert.equal(init.created, true);
		let ledger = init.ledger;
		ledger = recordPodaBudgetUsageDelta(ledger, {
			taskRunsStarted: 1,
			turnsStarted: 2,
			generativeProcesses: 3,
			grossTokens: 300_000,
			newTokens: 60_000,
			wallClockMs: 180_000,
			nativeActivityEvents: 20,
			additionalUsd: 0,
			providerUsagePpDelta: { commandcode: { shortPp: 2.5, weeklyPp: 1.0 } },
		});
		savePodaBudgetLedger(path, ledger, "2026-12-14T23:03:00.000Z");
		const reopened = initializePodaBudgetLedger(path, {
			ledgerId: "p07-test-block",
			label: "test block",
			establishedAt: "2026-12-14T23:00:00.000Z",
			quotaBaseline: quotaBaselineFromSnapshot(quota),
		});
		assert.equal(reopened.created, false);
		assert.equal(reopened.ledger.usage.taskRunsStarted, 1);
		assert.equal(reopened.ledger.usage.providerUsagePp.commandcode.shortPp, 2.5);
		ledger = recordPodaBudgetUsageDelta(reopened.ledger, {
			taskRunsStarted: 1,
			turnsStarted: 2,
			generativeProcesses: 3,
			grossTokens: 300_000,
			newTokens: 60_000,
			wallClockMs: 180_000,
			nativeActivityEvents: 20,
			additionalUsd: 0,
			providerUsagePpDelta: { commandcode: { shortPp: 2.6, weeklyPp: 1.1 } },
		});
		assert.equal(ledger.usage.providerUsagePp.commandcode.shortPp, 5.1);
		assert.equal(ledger.usage.providerUsagePp.commandcode.weeklyPp, 2.1);
		assert.equal(ledger.usage.taskRunsStarted, 2);
		assert.equal(ledger.baseline?.quota?.remaining5hPct, 80);
		assert.throws(
			() =>
				initializePodaBudgetLedger(path, {
					ledgerId: "different-block",
					label: "other",
					establishedAt: "2026-12-14T23:00:00.000Z",
					quotaBaseline: null,
					providers: ["commandcode"],
				}),
			/refusing to reset|belongs to/i,
		);
		const capBlock = evaluatePodaBudgetStart({
			ledger,
			budget: P07_A_BUDGET,
			quota,
			quotaHarness: "commandcode",
			provider: "commandcode",
		});
		assert.equal(capBlock.allowed, false);
		assert.ok(capBlock.reasons.some((r) => /cap already reached|reserve/.test(r)) || capBlock.reasons.length > 0);
		assert.ok(evaluatePodaBudgetCaps(ledger.usage, P07_A_BUDGET, "commandcode").length > 0);

		const badLedger = addPodaBudgetIssue(
			addPodaBudgetIssue(
				addPodaBudgetIssue(createPodaBudgetLedger({
					ledgerId: "bad",
					label: "bad",
					establishedAt: "2026-12-14T23:00:00.000Z",
					quotaBaseline: null,
					providers: ["commandcode"],
				}), "ambiguousMeasurements", "ambiguous token measurement"),
				"unreconciledWindowResets", "window reset"),
			"incompleteRecords", "missing experience record");
		const badStart = evaluatePodaBudgetStart({
			ledger: badLedger,
			budget: P07_A_BUDGET,
			quota,
			quotaHarness: "commandcode",
			provider: "commandcode",
		});
		assert.equal(badStart.allowed, false);
		assert.ok(badStart.reasons.some((r) => r.includes("ambiguous")));
		assert.ok(badStart.reasons.some((r) => r.includes("unreconciled")));
		assert.ok(badStart.reasons.some((r) => r.includes("incomplete")));

		const quotaLow = { ...quota, meters: { plan: { ...quota.meters.plan, windows: { "5h": { ...quota.meters.plan.windows["5h"], remainingPercent: 60 }, week: { ...quota.meters.plan.windows.week, remainingPercent: 50 } } } } };
		const reset = reconcilePodaQuotaWindowTransition({
			before: quotaLow,
			after: quota,
			expectedHarness: "commandcode",
		});
		assert.equal(reset.unreconciledReset, true);
		assert.ok(reset.reasons.some((r) => /increased/.test(r)));
		const reconciled = reconcilePodaQuotaWindowTransition({
			before: quotaLow,
			after: quota,
			expectedHarness: "commandcode",
			explicitResetReconciliation: { reconciled: true, reason: "host observed window reset" },
		});
		assert.equal(reconciled.reasons.length, 0);
		const uncertain = reconcilePodaQuotaWindowTransition({
			before: quota,
			after: quota,
			expectedHarness: "commandcode",
			attributionStatus: "window_reset_unattributable",
		});
		assert.equal(uncertain.ambiguous, true);

		const baseLedger = createPodaBudgetLedger({
			ledgerId: "limits",
			label: "limits",
			establishedAt: "2026-12-14T23:00:00.000Z",
			quotaBaseline: quotaBaselineFromSnapshot(quota),
			providers: ["commandcode"],
		});
		const nearLimit = recordPodaBudgetUsageDelta(baseLedger, {
			grossTokens: 1_199_000,
			newTokens: 239_000,
			nativeActivityEvents: 79,
			wallClockMs: 719_000,
			generativeProcesses: 11,
		});
		const remaining = computePodaRemainingAllowance({
			ledger: nearLimit,
			budget: P07_A_BUDGET,
			provider: "commandcode",
			taskRunUsage: baseLedger.usage,
			taskRunStartUsage: baseLedger.usage,
		});
		assert.equal(remaining.effectivePerTaskRunCaps.maxCumulativeTokensTotal, 1000);
		assert.equal(remaining.effectivePerTaskRunCaps.maxCumulativeNewTokensTotal, 1000);
		assert.equal(remaining.effectivePerTaskRunCaps.maxCumulativeWallClockMs, 1000);
		const turnLimit = computePodaConservativeTurnLimits({
			ledger: nearLimit,
			budget: P07_A_BUDGET,
			provider: "commandcode",
			taskRunStartUsage: baseLedger.usage,
			taskRunUsageSoFar: baseLedger.usage,
			deadlineEpochMs: 1000,
			nowMs: 900,
		});
		assert.equal(turnLimit.allowed, true, turnLimit.reasons.join("; "));
		assert.equal(turnLimit.limits.maxWallClockMs, 100);
		assert.equal(turnLimit.limits.maxTotalTokensPerTurn, 1000);
		const expiredDeadline = computePodaConservativeTurnLimits({
			ledger: baseLedger,
			budget: P07_A_BUDGET,
			provider: "commandcode",
			taskRunStartUsage: baseLedger.usage,
			taskRunUsageSoFar: baseLedger.usage,
			deadlineEpochMs: 900,
			nowMs: 1000,
		});
		assert.equal(expiredDeadline.allowed, false);
		assert.ok(expiredDeadline.reasons.some((r) => /deadline/.test(r)));

		// Corruption fails closed.
		writeFileSync(path, JSON.stringify({ schemaVersion: 1, sha256: "bad", payload: { hacked: true } }), "utf8");
		const corrupted = loadPodaBudgetLedger(path);
		assert.equal(corrupted.corrupted, true);
		assert.throws(() => loadPodaBudgetLedgerOrThrow(path), /Corrupted cumulative budget ledger/);

		const block = createEmptyP07BlockUsage();
		const withPp = addP07TaskRunUsage(block, {
			taskId: "p07-task-a",
			profileId: "I0",
			turns: 2,
			generativeProcesses: 2,
			grossTokens: 10,
			newTokens: 5,
			wallClockMs: 10,
			nativeActivityEvents: 2,
			additionalUsd: 0,
			providerUsagePp: { commandcode: { shortPp: 1.5, weeklyPp: 0.5 } },
		});
		assert.equal(withPp.providerUsagePp.commandcode.shortPp, 1.5);
		assert.equal(withPp.providerUsagePp.commandcode.weeklyPp, 0.5);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.3 C4/C5 host controls, timeouts, real verifier hash, and observed-vs-unknown evidence", async (t) => {
	// The host part reads the installed Pi and Command Code; on a machine without them (CI) only the rest is checked.
	const pi = observeP07PiVersionWithoutUpdating();
	const cc = observeP07CommandCodeCliVersionWithoutUpdating();
	const cfg = observeP07CommandCodeConfigFingerprint();
	if (pi.observed && cc.observed && cfg.observed) {
		assert.equal(pi.version, "1.10.0");
		assert.match(cc.version ?? "", /^\d+\.\d+\.\d+/);
		assert.match(cfg.sha256 ?? "", /^[0-9a-f]{64}$/);
	} else {
		t.diagnostic("Pi or Command Code is not installed here: their host versions were not checked");
	}
	const verifier = computeP07VerifierArtifactSha256();
	assert.equal(verifier.sha256, P07_APPROVED_CONTROL_ANCHORS.verifierSha256);
	assert.notEqual(verifier.sha256, captureP07FrozenControlIntegrity().verifierId);

	const timeoutFetch = ((_url: string, init?: RequestInit) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener("abort", () => reject(new Error("catalog-timeout-aborted")), {
				once: true,
			});
		})) as unknown as typeof fetch;
	const t0 = Date.now();
	const timedOut = await collectP07CommandCodeCatalogEvidence({
		fetchFn: timeoutFetch,
		timeoutMs: 20,
	});
	assert.equal(timedOut.modelPresent, false);
	assert.ok(timedOut.error);
	assert.ok(Date.now() - t0 < 3000);

	const expired = verifyP07TaskDetailed("p07-task-a", join(tmpdir(), "p07-no-such-workspace"), {
		deadlineEpochMs: Date.now() - 1,
	});
	assert.equal(expired.deadlineExceeded, true);
	assert.equal(expired.passed, false);

	const metadata = {
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		responseModel: "deepseek/deepseek-v4.1-flash-1214",
		responseId: "r1",
		api: "openai-completions",
		stopReason: "stop",
		thinkingLevel: null,
		timestampMs: 1,
		usage: null,
	};
	const inferred = inferP07ObservedRevisionFromMetadata({ responseMetadata: [metadata] });
	assert.equal(inferred.certainty, "response_clue_only");
	const snapshot = buildP07ServiceIdentitySnapshot({
		capturedAt: "2026-12-14T23:00:00.000Z",
		phase: "before_task_run",
		accountLabel: "cc-test",
		subscriptionLabel: "test",
		credentialEnvIsolationVerified: true,
		harnessVersion: "1.10.0",
		catalog: buildP07SimulationCatalogEvidence("2026-12-14T23:00:00.000Z"),
		responseMetadata: [metadata],
		experimentalWindow: { windowId: "w", startedAt: "2026-12-14T23:00:00.000Z" },
	});
	assert.equal(snapshot.serviceIdentity.evidenceClasses.accountLabel, "operator_declared_not_independently_observed");
	assert.equal(snapshot.serviceIdentity.evidenceClasses.subscriptionLabel, "operator_declared_not_independently_observed");
	assert.equal(snapshot.serviceIdentity.observedRevision.certainty, "response_clue_only");

	const cfgForLedger = buildP07LiveExecutorConfig({
		workspacePath: tmpdir(),
		homeDir: tmpdir(),
		iduHome: tmpdir(),
		budgetLedgerPath: join(tmpdir(), "p07-3-config-ledger.json"),
		providerBinding: {
			accountLabel: "cc-test",
			subscriptionLabel: "test",
			credentialEnvIsolationVerified: true,
			harnessVersion: "1.10.0",
			tariffVerifiedAt: "2026-12-14T23:00:00.000Z",
		},
		quotaReader: async () => {
			throw new Error("not called");
		},
		apiKeyEphemeral: "fake-key-not-real",
		authorizationReference: "auth",
	});
	assert.equal("testCommandOverride" in cfgForLedger, false);
	assert.equal(cfgForLedger.piExposeCompiledBackpackSkills, true);
});

test("P07.3 C6 manifest/skill integrity checks detect drift and tampering; C7 isolation gate rejects config-only", () => {
	const snap = captureP07FrozenControlIntegrity();
	const tampered = {
		...snap,
		skillSha256: "0".repeat(64),
		profileManifestFingerprints: { I0: snap.profileManifestFingerprints.I0, I1: "f".repeat(64) },
		verifierSha256: "e".repeat(64),
	};
	const diff = compareP07FrozenControlIntegrity(snap, tampered);
	assert.equal(diff.consistent, false);
	assert.ok(diff.changedFields.includes("skillSha256"));
	assert.ok(diff.changedFields.includes("profileManifestFingerprints"));
	assert.ok(diff.changedFields.includes("verifierSha256"));

	const launchI1 = {
		source: "compiled_backpack",
		explicitSkillFiles: ["C:/capsule/skills/p07-checked-workflow/SKILL.md"],
		noSkillsFlagPresent: true,
		autoDiscoveryDisabled: true,
		materializedSkillHashes: [
			{ name: "p07-checked-workflow", sha256: P07_ASSISTANCE_SKILL_SHA256 },
		],
	};
	const valid = evaluateP07PerTurnSkillArtifactIntegrity(
		{
			profileId: "I1",
			expectedSkillSha256: P07_ASSISTANCE_SKILL_SHA256,
			launchExposure: launchI1,
			postRunSkillIntegrity: {
				before: launchI1.materializedSkillHashes,
				after: launchI1.materializedSkillHashes,
				unchanged: true,
				tampered: false,
			},
		},
		P07_ASSISTANCE_SKILL_SHA256,
	);
	assert.equal(valid.valid, true, valid.reasons.join("; "));
	const tamperedSkill = evaluateP07PerTurnSkillArtifactIntegrity(
		{
			profileId: "I1",
			expectedSkillSha256: P07_ASSISTANCE_SKILL_SHA256,
			launchExposure: launchI1,
			postRunSkillIntegrity: {
				before: launchI1.materializedSkillHashes,
				after: [{ name: "p07-checked-workflow", sha256: "9".repeat(64) }],
				unchanged: false,
				tampered: true,
			},
		},
		P07_ASSISTANCE_SKILL_SHA256,
	);
	assert.equal(tamperedSkill.valid, false);
	assert.ok(tamperedSkill.reasons.some((r) => /modified|changed/.test(r)));
	const residualI0 = evaluateP07PerTurnSkillArtifactIntegrity(
		{
			profileId: "I0",
			expectedSkillSha256: P07_ASSISTANCE_SKILL_SHA256,
			launchExposure: launchI1,
			postRunSkillIntegrity: null,
		},
		P07_ASSISTANCE_SKILL_SHA256,
	);
	assert.equal(residualI0.valid, false);
	assert.ok(residualI0.reasons.some((r) => /I0/.test(r)));

	const f = controlGateFixture();
	const configOnlyIsolation: P07IsolationObservation = {
		...f.isolation,
		dockerDesktop: { ...f.isolation.dockerDesktop, reusableForEffectiveIsolation: true },
		effectiveProcessIsolation: {
			...f.isolation.effectiveProcessIsolation,
			active: false,
			runtime: "none",
			negativeProbePassed: false,
			negativeProbe: null,
		},
	};
	const configOnlyGate = evaluateP07LiveActivationGate({
		authorization: f.authorization,
		activePolicy: f.activePolicy,
		observedRevision: P07_MODEL_REVISION_OBSERVATION,
		budgetActivated: true,
		providerBinding: f.providerBinding,
		hostContext: { ...f.hostContext, isolation: configOnlyIsolation },
		approvedAnchors: f.anchors,
	});
	assert.equal(configOnlyGate.allowed, false);
	assert.ok(configOnlyGate.reasons.some((r) => /effective process isolation/.test(r)));

	const actualInventory = observeP07CurrentIsolation();
	assert.equal(actualInventory.schemaVersion, 1);
	assert.equal(actualInventory.effectiveProcessIsolation.active, false);
	// Reusable exactly when a Linux daemon with images and a known architecture answers (a CI runner may have none, or Windows containers).
	const docker = actualInventory.dockerDesktop;
	assert.equal(
		docker.reusableForEffectiveIsolation,
		docker.daemonAvailable && docker.osType?.trim().toLowerCase() === "linux" && docker.architecture !== null && (docker.existingImageCount ?? 0) > 0,
	);

	const leakedProbe: P07IsolationObservation = {
		...f.isolation,
		effectiveProcessIsolation: {
			...f.isolation.effectiveProcessIsolation,
			negativeProbe: {
				...f.isolation.effectiveProcessIsolation.negativeProbe!,
				fakeSecretNamesLeaked: ["OPENCODE_GO_API_KEY"],
				oracleReadable: true,
			},
		},
	};
	const leakEval = evaluateP07EffectiveIsolation(leakedProbe);
	assert.equal(leakEval.effective, false);
	assert.ok(leakEval.reasons.some((r) => /fake secret leaked/.test(r)));
	assert.ok(leakEval.reasons.some((r) => /oracle/.test(r)));
	assert.equal(
		evaluateP07WorkerBoundaryProbe({
			probe: leakedProbe.effectiveProcessIsolation.negativeProbe!,
			expectedFakeSecretNames: ["OPENCODE_GO_API_KEY"],
		}).passed,
		false,
	);

	// Simulated process with fictitious secret env: only allowlisted env reaches it.
	const root = tmp("p07-3-secret-");
	try {
		const oraclePath = join(root, "oracle-canary.txt");
		writeFileSync(oraclePath, "FAKE_ORACLE_CANARY_NOT_REAL", "utf8");
		const fakeEnv = buildP07MinimalIsolatedWorkerEnv({
			platformEnv: {
				PATH: process.env.PATH ?? "",
				OPENCODE_GO_API_KEY: "FAKE_SECRET_OPENCODE_GO",
				OPENAI_API_KEY: "FAKE_SECRET_OPENAI",
			},
			approvedValues: { COMMANDCODE_API_KEY: "FAKE_SECRET_COMMANDCODE_TEST_ONLY" },
		});
		const child = spawnSync(
			process.execPath,
			[
				"-e",
				"console.log(JSON.stringify({env:Object.keys(process.env), oracle: (()=>{try{return require('fs').readFileSync(process.argv[1],'utf8')}catch{return 'blocked'}})()}))",
				oraclePath,
			],
			{ env: fakeEnv, encoding: "utf8" },
		);
		const out = JSON.parse(child.stdout) as { env: string[]; oracle: string };
		assert.equal(out.env.includes("OPENCODE_GO_API_KEY"), false);
		assert.equal(out.env.includes("OPENAI_API_KEY"), false);
		// Without OS/container isolation the same-user simulated process can read the canary;
		// the effective-isolation gate must reject that probe result rather than accept config isolation.
		assert.equal(out.oracle, "FAKE_ORACLE_CANARY_NOT_REAL");
		const boundary = evaluateP07WorkerBoundaryProbe({
			probe: {
				fakeSecretNamesLeaked: [],
				oracleReadable: true,
				otherAccountArtifactReadable: false,
				hostProcessTreeAccessible: false,
				credentialsReadable: false,
				probeMode: "simulated_offline",
			},
			expectedFakeSecretNames: ["OPENCODE_GO_API_KEY", "OPENAI_API_KEY", "COMMANDCODE_API_KEY"],
		});
		assert.equal(boundary.passed, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07.3 C8 provenance and v2 proposal exclude promotion and revision-specific learning", () => {
	assert.equal(P07_SERVICE_WINDOW_PROVENANCE, "service_window_unpinned");
	assert.equal(isP07ProvenanceEligibleForPolicyPromotion("service_window_unpinned"), false);
	assert.equal(isP07ProvenanceEligibleForRevisionSpecificLearning("service_window_unpinned"), false);
	assert.equal(isP07ProvenanceEligibleForPolicyPromotion("revision_pinned"), true);
	assert.equal(isP07ProvenanceEligibleForRevisionSpecificLearning("revision_pinned"), true);
	assert.equal(P07A_POLICY_V2_PROPOSAL.experimentalConduct.provenanceClass, "service_window_unpinned");
	assert.equal(P07A_POLICY_V2_PROPOSAL.experimentalConduct.descriptiveAnalysisOnly, true);
	assert.equal(P07A_POLICY_V2_PROPOSAL.experimentalConduct.excludedFromPolicyPromotion, true);
	assert.equal(P07A_POLICY_V2_PROPOSAL.experimentalConduct.excludedFromRevisionSpecificLearning, true);
	const shape = evaluateP07V2ProposalShape();
	assert.equal(shape.valid, true, shape.reasons.join("; "));
});

test("P07.3 mission contract validates explicit scope/data/budget/verifier and identifies sanitized self-dev workspace without auto-D0", () => {
	const contract: PodaMissionContract = {
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		objective: "Build a read-only observer UI seam without mutating policy, budget or verifier.",
		acceptanceCriteria: ["Observer never consumes inference, alters context or interrupts sessions."],
		authorizedPaths: ["src/poda/observer/**", "docs/poda/observer.md"],
		dataClass: "D0",
		budget: {
			maxTurns: 4,
			maxGenerativeProcesses: 6,
			maxGrossTokens: 100_000,
			maxNewTokens: 20_000,
			maxWallClockMs: 120_000,
			maxNativeActivityEvents: 40,
			maxAdditionalUsd: 0,
		},
		deadline: { maxWallClockMs: 120_000, deadlineAt: null },
		eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
		independentVerifier: {
			verifierId: "independent-verifier-v1",
			approvedRevisionRef: "poda-approved-controls/v1",
			approvedRevisionSha: "1".repeat(40),
			verifierArtifactPath: "scripts/verifiers/independent.mjs",
			verifierArtifactSha256: "2".repeat(64),
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		humanInterventionLog: {
			required: true,
			requiredFields: ["at", "actor", "action", "reason", "authorizationRef"],
		},
		rollback: {
			strategy: "discard_workspace",
			snapshotRequired: true,
			restorePaths: ["src/poda/observer/**"],
		},
	};
	assert.equal(validatePodaMissionContract(contract).valid, true);
	const broad = validatePodaMissionContract({ ...contract, authorizedPaths: ["."] });
	assert.equal(broad.valid, false);
	assert.ok(broad.reasons.some((r) => /broad/.test(r)));
	const overlap = validatePodaMissionContract({
		...contract,
		independentVerifier: { ...contract.independentVerifier, verifierArtifactPath: "src/poda/observer/verifier.mjs" },
	});
	assert.equal(overlap.valid, false);
	assert.ok(overlap.reasons.some((r) => /verifier|overlap/.test(r)));
	const mainVerifier = validatePodaMissionContract({
		...contract,
		independentVerifier: { ...contract.independentVerifier, approvedRevisionRef: "main" },
	});
	assert.equal(mainVerifier.valid, false);
	assert.ok(mainVerifier.reasons.some((r) => /main/.test(r)));
	const noData = validatePodaMissionContract({
		...contract,
		dataClass: "" as unknown as PodaMissionContract["dataClass"],
	});
	assert.equal(noData.valid, false);

	const planValidation = validatePodaSanitizedSelfDevWorkspacePlan();
	assert.equal(planValidation.valid, true, planValidation.reasons.join("; "));
	assert.equal(PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.sourceRepoClassifiedAsD0, false);
	assert.equal(PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.requiresSecretAndPiiScan, true);
	assert.equal(PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.requiresExplicitDataClassAssignmentAfterSanitization, true);
	assert.ok(PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN.excludedPatterns.includes(".git/**"));
	assert.equal(PODA_FUTURE_OBSERVER_CONTRACT.implementationPolicy.implementFullUiNow, false);
	assert.equal(PODA_FUTURE_OBSERVER_CONTRACT.observerProcessPolicy.consumesModelInference, false);
	assert.equal(PODA_FUTURE_OBSERVER_CONTRACT.observerProcessPolicy.altersAgentContext, false);
	assert.equal(PODA_FUTURE_OBSERVER_CONTRACT.observerProcessPolicy.interruptsSessions, false);
});

test("P07.3 El Pellizco constitution/verdict is independent, anchored and rejects adversarial tampering", () => {
	const fixture = createPellizcoOfflineFixture();
	assert.equal(verifyPellizcoConstitutionIntegrity(fixture.constitution).valid, true);
	const pass = evaluatePellizcoIndependentVerdict(fixture);
	assert.equal(pass.status, "independent_verdict_pass", pass.reasons.join("; "));
	assert.equal(pass.grantsAutonomy, false);
	assert.equal(pass.appliesChanges, false);
	assert.equal(pass.requiresHumanReviewBeforeApply, true);
	const cases = runPellizcoOfflineAdversarialCases();
	assert.equal(cases.length, 14);
	for (const c of cases) {
		assert.equal(c.rejected, true, `${c.name}: ${c.reasons.join("; ")}`);
	}
	const tamperedConstitution = {
		...fixture.constitution,
		acceptanceCriteria: ["modified by executor"],
	};
	assert.equal(verifyPellizcoConstitutionIntegrity(tamperedConstitution).valid, false);
	const badBuild = buildPellizcoConstitution({
		constitutionId: "bad",
		missionId: "bad",
		createdAt: "2026-12-14T00:00:00.000Z",
		approvedRevision: {
			approvedRevisionRef: "main",
			approvedRevisionSha: "1".repeat(40),
			explicitApproval: true,
			notInferredFromMain: true,
		},
		acceptanceCriteria: ["x"],
		acceptanceCriteriaSourcePath: "docs/a.md",
		budget: { maxTurns: 1 },
		budgetSourcePath: "docs/b.json",
		verifier: {
			verifierId: "v",
			verifierArtifactPath: "scripts/v.mjs",
			verifierArtifactSha256: "2".repeat(64),
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		executorAuthority: {
			executorId: "same",
			approverId: "same",
			authorizedPaths: ["scripts/v.mjs"],
		},
		protectedPaths: ["docs/a.md", "docs/b.json", "docs/ledger.json", "docs/anchors.json", "scripts/v.mjs"],
		budgetLedgerPath: "docs/ledger.json",
		anchorArtifact: {
			artifactPath: "docs/anchors.json",
			approvedRevisionRef: "poda-approved/v1",
			approvedRevisionSha: "1".repeat(40),
			anchorArtifactSha256: "3".repeat(64),
		},
	});
	assert.equal(badBuild.valid, false);
	assert.ok(badBuild.reasons.some((r) => /main/.test(r)));
	assert.ok(badBuild.reasons.some((r) => /approver/.test(r)));
	assert.ok(badBuild.reasons.some((r) => /overlap/.test(r)));
});

test("P07.3 operational LIVE entry still refuses without side effects and exposes no test-dependency options", async () => {
	const root = tmp("p07-3-op-");
	try {
		const refused = await runP07LiveBlock(null);
		assert.equal(refused.executionMode, "LIVE");
		assert.equal(refused.liveExecutionPerformed, false);
		assert.equal(refused.provenance, P07_SERVICE_WINDOW_PROVENANCE);
		assert.equal(refused.status, "blocked_before_execution");
		const f = controlGateFixture();
		const refusedReal = await runP07LiveBlock({
			rootDir: root,
			budgetActivated: true,
			authorization: f.authorization,
			activePolicy: f.activePolicy,
			observedRevision: P07_MODEL_REVISION_OBSERVATION,
			providerBinding: f.providerBinding,
			quotaControlPlane: { dir: join(root, "quota"), account: f.providerBinding.accountLabel },
		});
		assert.equal(refusedReal.status, "blocked_before_execution");
		assert.equal(refusedReal.liveExecutionPerformed, false);
		assert.equal(runP07LiveBlock.length, 1);
		assert.equal(
			["metadataCollector", "nowFn", "testCommandOverride"].some((k) =>
				k in (refusedReal as unknown as Record<string, unknown>),
			),
			false,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
