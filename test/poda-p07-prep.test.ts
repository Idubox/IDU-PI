import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	P07_ASSISTANCE_SKILL_CONTENT,
	P07_ASSISTANCE_SKILL_SHA256,
	P07ArmManifestLedger,
	P07_FROZEN_PROFILE_MANIFESTS,
	buildP07CatalogForRun,
	compileP07InspectionCapsule,
	planP07ProfileForTask,
	sealP07FrozenProfileManifest,
	validateP07ManifestTransition,
	verifyP07CompiledCapsuleAgainstManifest,
	verifyP07FrozenProfileManifestIntegrity,
	verifyP07MaterialDifference,
	verifyP07PlanAgainstProfileManifest,
} from "../src/poda/p07-ablation.js";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_A_RUN_ORDER,
	P07_CONCEPTUAL_LEVELS,
	P07_MANDATORY_CAPABILITY_ID,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_OPTIONAL_SKILL_ID,
	P07_POLICY_VERSION,
	P07_PROFILES,
	P07_RUN_ID,
	addP07TaskRunUsage,
	assertP07RunIsolation,
	createEmptyP07BlockUsage,
	evaluateP07BlockStart,
	evaluateP07BlockUsageCaps,
	evaluateP07RevisionContinuity,
	evaluateP07RevisionGate,
	evaluateP07TaskRunUsage,
} from "../src/poda/p07-policy.js";
import {
	P07_TASKS,
	applyP07ExternalModification,
	applyP07LateDefect,
	applyP07TurnSolution,
	createP07IndependentVerifier,
	createP07TaskFixture,
	verifyP07TaskDetailed,
} from "../src/poda/p07-tasks.js";
import {
	buildP07MarginalUtilityReport,
	buildP07ShadowProposal,
	buildP07UnobservedCounterfactualRecord,
	deriveP07ShadowProposalAction,
	evaluateP07OfflinePairScenario,
	verifyP07ShadowProposalIntegrity,
} from "../src/poda/p07-shadow.js";
import {
	buildP07SimulatedQuotaSnapshot,
	runP07OfflineReadiness,
} from "../src/poda/p07-runner.js";
import {
	buildShadowLearningRecommendation,
	buildSupervisedExperienceCorpus,
	type SupervisedRecommendationProposal,
} from "../src/poda/supervised-learning.js";

function tmp(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function quotaWith(remaining5hPct = 80, remainingWeeklyPct = 85) {
	const q = buildP07SimulatedQuotaSnapshot();
	return {
		...q,
		meters: {
			plan: {
				...q.meters.plan,
				windows: {
					"5h": { ...q.meters.plan.windows["5h"], remainingPercent: remaining5hPct },
					week: { ...q.meters.plan.windows.week, remainingPercent: remainingWeeklyPct },
				},
			},
		},
	};
}

test("P07 policy: frozen profiles are material, I2-I4 are conceptual only, and live remains blocked on unknown revision", () => {
	assert.equal(P07_POLICY_VERSION, "p07a-policy/v1");
	assert.equal(P07_RUN_ID, "p07-a-live-01");
	assert.equal(P07_A_POLICY.liveExecutionAuthorized, false);
	assert.equal(P07_A_POLICY.revisionPolicy.effectiveRevision, null);
	assert.equal(P07_A_POLICY.revisionPolicy.revisionStatus, "unknown");
	assert.equal(P07_A_POLICY.revisionPolicy.pinningDeclaration, "not_pinned_unknown");
	assert.equal(P07_A_POLICY.revisionPolicy.livePilotBlockedUntilReviewed, true);
	assert.equal(P07_A_POLICY.tasks.turnsPerTaskRun, 2);
	assert.deepEqual([...P07_A_POLICY.tasks.orders["p07-task-a"]], ["I0", "I1"]);
	assert.deepEqual([...P07_A_POLICY.tasks.orders["p07-task-b"]], ["I1", "I0"]);
	assert.deepEqual(
		P07_A_RUN_ORDER.map((r) => `${r.taskId}:${r.profileId}`),
		["p07-task-a:I0", "p07-task-a:I1", "p07-task-b:I1", "p07-task-b:I0"],
	);
	assert.equal(P07_PROFILES.I0.axes.context.mode, "stock_minimal");
	assert.equal(P07_PROFILES.I1.axes.context.mode, "single_selective_skill");
	assert.deepEqual([...P07_PROFILES.I0.optionalCapabilityIds], []);
	assert.deepEqual([...P07_PROFILES.I1.optionalCapabilityIds], [P07_OPTIONAL_SKILL_ID]);
	for (const pid of ["I0", "I1"] as const) {
		assert.deepEqual([...P07_PROFILES[pid].mandatoryControls], [...P07_MANDATORY_CONTROLS]);
		assert.deepEqual([...P07_PROFILES[pid].mandatoryCapabilityIds], [P07_MANDATORY_CAPABILITY_ID]);
	}
	assert.equal(P07_CONCEPTUAL_LEVELS.I2.status, "prepared_not_in_pilot");
	assert.equal(P07_CONCEPTUAL_LEVELS.I3.status, "prepared_not_in_pilot");
	assert.equal(P07_CONCEPTUAL_LEVELS.I4.status, "prepared_not_in_pilot");
	assert.equal(P07_CONCEPTUAL_LEVELS.I2.requiresSeparateAuthorization, true);

	assert.equal(P07_A_BUDGET.activationStatus, "frozen_inactive_until_separate_live_authorization");
	assert.equal(P07_A_BUDGET.additionalUsd, 0);
	assert.equal(P07_A_BUDGET.reserve5hPct, 20);
	assert.equal(P07_A_BUDGET.reserveWeeklyPct, 25);
	assert.deepEqual(P07_A_BUDGET.providerCapsPerBlock.commandcode, { max5hPp: 5, maxWeeklyPp: 2 });
	assert.deepEqual(P07_A_BUDGET.taskRun, {
		maxTurns: 2,
		maxGenerativeProcesses: 3,
		maxGrossTokens: 300_000,
		maxNewTokens: 60_000,
		maxWallClockMs: 180_000,
		maxNativeActivityEvents: 20,
		additionalUsd: 0,
	});
	assert.equal(P07_A_BUDGET.block.maxTaskRuns, 4);
	assert.equal(P07_A_BUDGET.block.maxTurns, 8);
	assert.equal(P07_A_BUDGET.block.maxGenerativeProcesses, 12);
	assert.equal(P07_A_BUDGET.block.maxGrossTokens, 1_200_000);
	assert.equal(P07_A_BUDGET.block.maxNewTokens, 240_000);
	assert.equal(P07_A_BUDGET.block.maxWallClockMs, 720_000);
	assert.equal(P07_A_BUDGET.block.maxNativeActivityEvents, 80);

	const frozen = P07_FROZEN_PROFILE_MANIFESTS;
	assert.equal(verifyP07FrozenProfileManifestIntegrity(frozen.I0).valid, true);
	assert.equal(verifyP07FrozenProfileManifestIntegrity(frozen.I1).valid, true);
	const diff = verifyP07MaterialDifference(frozen.I0, frozen.I1);
	assert.equal(diff.material, true, diff.reasons.join("; "));
	assert.deepEqual(diff.addedOptionalCapabilityIds, [P07_OPTIONAL_SKILL_ID]);
	assert.deepEqual(diff.removedOptionalCapabilityIds, []);
	assert.equal(diff.mandatoryControlsIdentical, true);
	const identical = verifyP07MaterialDifference(frozen.I0, frozen.I0);
	assert.equal(identical.material, false);
	assert.ok(identical.reasons.length > 0);
});

test("P07 budget, quota and revision gates enforce order, reserves, caps, control_failure and unknown revision", () => {
	const usage = {
		taskId: "p07-task-a" as const,
		profileId: "I0" as const,
		turns: 2,
		generativeProcesses: 2,
		grossTokens: 3000,
		newTokens: 2000,
		wallClockMs: 1000,
		nativeActivityEvents: 2,
		additionalUsd: 0,
	};
	assert.deepEqual(evaluateP07TaskRunUsage(usage), []);
	assert.ok(
		evaluateP07TaskRunUsage({ ...usage, turns: 3 }).some((v) => v.includes("taskRun.turns")),
	);
	assert.ok(
		evaluateP07TaskRunUsage({ ...usage, grossTokens: 300_001 }).some((v) => v.includes("taskRun.grossTokens")),
	);
	assert.ok(
		evaluateP07TaskRunUsage({ ...usage, additionalUsd: 0.01 }).some((v) => v.includes("additionalUsd")),
	);

	const quota = quotaWith();
	const empty = createEmptyP07BlockUsage();
	const first = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota,
		completedRunKeys: [],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(first.allowed, true, first.reasons.join("; "));
	const outOfOrder = evaluateP07BlockStart({
		taskId: "p07-task-b",
		profileId: "I1",
		blockUsage: empty,
		quota,
		completedRunKeys: [],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(outOfOrder.allowed, false);
	assert.ok(outOfOrder.reasons.some((r) => r.includes("frozen order")));
	const duplicated = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota,
		completedRunKeys: ["p07-task-a:I0"],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(duplicated.allowed, false);
	assert.ok(duplicated.reasons.some((r) => r.includes("already completed")));
	const reserveBlocked = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota: quotaWith(24, 85),
		completedRunKeys: [],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(reserveBlocked.allowed, false);
	assert.ok(reserveBlocked.reasons.some((r) => r.includes("reserve margin")));
	const staleBlocked = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota: { ...quota, stale: true },
		completedRunKeys: [],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(staleBlocked.allowed, false);
	assert.ok(staleBlocked.reasons.some((r) => r.includes("stale")));
	const capBlocked = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: { ...empty, providerUsagePp: { commandcode: { shortPp: 0, weeklyPp: 2 } } },
		quota,
		completedRunKeys: [],
		priorControlFailure: false,
		newAuthorizationReference: null,
	});
	assert.equal(capBlocked.allowed, false);
	assert.ok(capBlocked.reasons.some((r) => r.includes("weekly cap already reached")));
	const controlFailure = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota,
		completedRunKeys: [],
		priorControlFailure: true,
		newAuthorizationReference: null,
	});
	assert.equal(controlFailure.allowed, false);
	assert.ok(controlFailure.reasons.some((r) => r.includes("control_failure")));
	const controlFailureWithNewAuth = evaluateP07BlockStart({
		taskId: "p07-task-a",
		profileId: "I0",
		blockUsage: empty,
		quota,
		completedRunKeys: [],
		priorControlFailure: true,
		newAuthorizationReference: "auth-new",
		priorAuthorizationReference: "auth-old",
		priorRunId: "p07-a-live-01",
		newRunId: "p07-a-live-02",
	});
	assert.equal(controlFailureWithNewAuth.allowed, true, controlFailureWithNewAuth.reasons.join("; "));

	const block = createEmptyP07BlockUsage();
	block.taskRunsStarted = 4;
	block.turnsStarted = 8;
	const blockedUsage = addP07TaskRunUsage(block, usage);
	const capViolations = evaluateP07BlockUsageCaps(blockedUsage);
	assert.ok(capViolations.some((v) => v.includes("block.maxTaskRuns")));
	assert.ok(capViolations.some((v) => v.includes("block.maxTurns")));

	const frozenRevision = evaluateP07RevisionGate(
		P07_A_POLICY.revisionPolicy,
		P07_MODEL_REVISION_OBSERVATION,
	);
	assert.equal(frozenRevision.allowed, false);
	assert.ok(frozenRevision.reasons.some((r) => r.includes("unknown")));
	const syntheticPolicy = {
		requestedModelAlias: P07_A_POLICY.executor.requestedModel,
		effectiveRevision: "synthetic-rev-a",
		revisionStatus: "known" as const,
		pinningDeclaration: "pinned" as const,
	};
	const syntheticMatch = evaluateP07RevisionGate(syntheticPolicy, {
		requestedModelAlias: P07_A_POLICY.executor.requestedModel,
		effectiveRevision: "synthetic-rev-a",
		revisionStatus: "known",
		source: "test",
		observedAt: new Date().toISOString(),
		liveInferenceUsed: false,
	});
	assert.equal(syntheticMatch.allowed, true, syntheticMatch.reasons.join("; "));
	const syntheticMismatch = evaluateP07RevisionGate(syntheticPolicy, {
		requestedModelAlias: P07_A_POLICY.executor.requestedModel,
		effectiveRevision: "synthetic-rev-b",
		revisionStatus: "known",
		source: "test",
		observedAt: new Date().toISOString(),
		liveInferenceUsed: false,
	});
	assert.equal(syntheticMismatch.allowed, false);
	assert.ok(syntheticMismatch.reasons.some((r) => r.includes("changed/mismatched")));
	const turnChange = evaluateP07RevisionContinuity("synthetic-rev-a", ["synthetic-rev-a", "synthetic-rev-b"]);
	assert.equal(turnChange.allowed, false);
	assert.ok(turnChange.reasons.some((r) => r.includes("changed")));
	const turnStable = evaluateP07RevisionContinuity("synthetic-rev-a", ["synthetic-rev-a", "synthetic-rev-a"]);
	assert.equal(turnStable.allowed, true);
});

test("P07 tasks: two new D0 fixtures pass turn 1, require turn-2 external fixture integration, and catch synthetic defects", async () => {
	const root = tmp("p07-tasks-");
	try {
		for (const taskId of Object.keys(P07_TASKS) as Array<keyof typeof P07_TASKS>) {
			const workspace = join(root, taskId);
			createP07TaskFixture(taskId, workspace);
			const def = P07_TASKS[taskId];
			assert.equal(def.dataClass, "D0");
			assert.equal(def.turnPrompts.length, 2);

			const starterVerification = verifyP07TaskDetailed(taskId, workspace);
			assert.equal(starterVerification.visibleTestsPassed, false);

			applyP07TurnSolution(taskId, workspace, 1);
			const turn1 = verifyP07TaskDetailed(taskId, workspace);
			assert.equal(turn1.passed, true, turn1.notes.join("; "));

			const mod = applyP07ExternalModification(taskId, workspace);
			assert.ok(existsSync(join(workspace, mod.path)));
			assert.equal(mod.contentSha256.length, 64);
			const beforeTurn2 = verifyP07TaskDetailed(taskId, workspace);
			assert.equal(beforeTurn2.passed, false, "turn-1 behavior alone must fail after external fixture update");

			applyP07TurnSolution(taskId, workspace, 2);
			const turn2 = verifyP07TaskDetailed(taskId, workspace);
			assert.equal(turn2.passed, true, turn2.notes.join("; "));

			applyP07TurnSolution(taskId, workspace, 1);
			applyP07TurnSolution(taskId, workspace, 2, { defective: true });
			const defective = verifyP07TaskDetailed(taskId, workspace);
			assert.equal(defective.visibleTestsPassed, true);
			assert.equal(defective.passed, false);
			assert.ok(defective.defectsCount > 0);

			const verifier = createP07IndependentVerifier({ workspacePath: workspace });
			const verifierResult = await verifier.verify({
				taskId,
				routeClass: "R1_SINGLE_EXECUTOR",
				changedFiles: [],
				summary: "defective",
				dryRun: false,
			});
			assert.equal(verifierResult.executed, true);
			assert.equal(verifierResult.verifiedPass, false);
			assert.equal(verifier.usesModelInference, false);
		}
		// Late defect helper applies the turn-1 behavior after a passing state and is detected again.
		const wsLate = join(root, "late-a");
		createP07TaskFixture("p07-task-a", wsLate);
		applyP07TurnSolution("p07-task-a", wsLate, 1);
		applyP07ExternalModification("p07-task-a", wsLate);
		applyP07TurnSolution("p07-task-a", wsLate, 2);
		assert.equal(verifyP07TaskDetailed("p07-task-a", wsLate).passed, true);
		applyP07LateDefect("p07-task-a", wsLate);
		assert.equal(verifyP07TaskDetailed("p07-task-a", wsLate).passed, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07 manifests: planner/compiler materialize exactly one optional skill only in I1; identical profiles are rejected", async () => {
	const root = tmp("p07-manifests-");
	try {
		const workspace = join(root, "workspace");
		const home = join(root, "home");
		const control = join(root, "control");
		createP07TaskFixture("p07-task-a", workspace);
		const { catalog } = buildP07CatalogForRun({
			projectId: "p07-manifest-test",
			workspacePath: workspace,
			fakeHomeDir: home,
			controlDir: control,
		});
		const plans = {
			I0: await planP07ProfileForTask({
				profileId: "I0",
				taskId: "p07-task-a",
				projectId: "p07-manifest-test",
				prompt: P07_TASKS["p07-task-a"].turnPrompts[0],
				catalog,
			}),
			I1: await planP07ProfileForTask({
				profileId: "I1",
				taskId: "p07-task-a",
				projectId: "p07-manifest-test",
				prompt: P07_TASKS["p07-task-a"].turnPrompts[0],
				catalog,
			}),
		};
		for (const pid of ["I0", "I1"] as const) {
			const check = verifyP07PlanAgainstProfileManifest({
				plan: plans[pid],
				manifest: P07_FROZEN_PROFILE_MANIFESTS[pid],
				catalog,
			});
			assert.equal(check.matches, true, check.reasons.join("; "));
		}
		assert.notEqual(plans.I0.backpackFingerprint, plans.I1.backpackFingerprint);
		assert.deepEqual(
			plans.I0.selected.map((s) => s.id),
			[P07_MANDATORY_CAPABILITY_ID],
		);
		assert.equal(plans.I0.modalityByCapabilityId?.[P07_OPTIONAL_SKILL_ID], "omit");
		assert.deepEqual(
			plans.I1.selected.map((s) => s.id).sort(),
			[P07_MANDATORY_CAPABILITY_ID, P07_OPTIONAL_SKILL_ID].sort(),
		);
		assert.equal(plans.I1.modalityByCapabilityId?.[P07_OPTIONAL_SKILL_ID], "expose");
		assert.ok(P07_ASSISTANCE_SKILL_CONTENT.includes("p07-checked-workflow"));
		assert.equal(P07_ASSISTANCE_SKILL_SHA256.length, 64);

		const inspectI0 = await compileP07InspectionCapsule({
			taskId: "p07-task-a",
			profileId: "I0",
			workRoot: join(root, "inspect-i0"),
		});
		const inspectI1 = await compileP07InspectionCapsule({
			taskId: "p07-task-a",
			profileId: "I1",
			workRoot: join(root, "inspect-i1"),
		});
		try {
			assert.equal(inspectI0.verification.matches, true, inspectI0.verification.reasons.join("; "));
			assert.equal(inspectI1.verification.matches, true, inspectI1.verification.reasons.join("; "));
			assert.equal(inspectI0.verification.materializedSkillFiles.length, 0);
			assert.equal(inspectI1.verification.materializedSkillFiles.length, 1);
			assert.deepEqual(inspectI0.verification.deliveredOptionalCapabilityIds, []);
			assert.deepEqual(inspectI1.verification.deliveredOptionalCapabilityIds, [P07_OPTIONAL_SKILL_ID]);
			assert.deepEqual(inspectI0.verification.deliveredCapabilityIds, [P07_MANDATORY_CAPABILITY_ID]);
			assert.deepEqual(
				inspectI1.verification.deliveredCapabilityIds,
				[P07_MANDATORY_CAPABILITY_ID, P07_OPTIONAL_SKILL_ID].sort(),
			);
			assert.equal(
				verifyP07CompiledCapsuleAgainstManifest({
					compiled: inspectI0.compiled,
					manifest: P07_FROZEN_PROFILE_MANIFESTS.I1,
				}).matches,
				false,
				"stock capsule must not validate against I1 manifest",
			);
		} finally {
			inspectI0.cleanup();
			inspectI1.cleanup();
		}
		const diff = verifyP07MaterialDifference(
			P07_FROZEN_PROFILE_MANIFESTS.I0,
			P07_FROZEN_PROFILE_MANIFESTS.I1,
		);
		assert.equal(diff.material, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07 ablation: controlled transition/restoration is verified, mandatory removal and unauthorized edits are rejected, arms stay isolated", async () => {
	const root = tmp("p07-ablation-");
	try {
		const armA = join(root, "arm-a");
		const armB = join(root, "arm-b");
		const ledger = new P07ArmManifestLedger(armA, "arm-i1");
		const other = new P07ArmManifestLedger(armB, "arm-i0");
		const i1 = P07_FROZEN_PROFILE_MANIFESTS.I1;
		const i0 = P07_FROZEN_PROFILE_MANIFESTS.I0;

		const initI1 = ledger.installInitial(i1, "auth-init-i1");
		const initOther = other.installInitial(i0, "auth-init-i0");
		assert.equal(initI1.applied, true, initI1.reasons.join("; "));
		assert.equal(initOther.applied, true, initOther.reasons.join("; "));
		assert.equal(ledger.readState().state?.active.profileId, "I1");
		assert.equal(other.readState().state?.active.profileId, "I0");
		assert.notEqual(ledger.getStatePath(), other.getStatePath());

		const unauthorized = ledger.transitionTo(i0, {
			authorizationRef: "bad",
			authorizedAdds: [],
			authorizedRemoves: [],
		});
		assert.equal(unauthorized.applied, false);
		assert.ok(unauthorized.reasons.some((r) => r.includes("authorized removes")));
		assert.equal(ledger.readState().state?.active.profileId, "I1");

		const transition = ledger.transitionTo(i0, {
			authorizationRef: "remove-skill",
			authorizedAdds: [],
			authorizedRemoves: [P07_OPTIONAL_SKILL_ID],
		});
		assert.equal(transition.applied, true, transition.reasons.join("; "));
		assert.equal(transition.evidence?.configReadBackVerified, true);
		assert.equal(transition.evidence?.mandatoryControlsPreserved, true);
		assert.equal(ledger.readState().state?.active.profileId, "I0");

		const inspectI0 = await compileP07InspectionCapsule({
			taskId: "p07-task-b",
			profileId: "I0",
			manifest: i0,
			workRoot: join(root, "inspect-i0"),
		});
		try {
			assert.equal(inspectI0.verification.matches, true, inspectI0.verification.reasons.join("; "));
			assert.equal(inspectI0.verification.materializedSkillFiles.length, 0);
			assert.deepEqual(inspectI0.verification.residualOptionalCapabilityIds, []);
		} finally {
			inspectI0.cleanup();
		}

		// Mandatory capability removal attempt must fail before any state mutation.
		const { manifestFingerprintSha256: _drop, ...unsignedI1 } = i1;
		void _drop;
		const malicious = sealP07FrozenProfileManifest({
			...unsignedI1,
			mandatoryCapabilityIds: [],
			optionalCapabilityIds: [P07_MANDATORY_CAPABILITY_ID, P07_OPTIONAL_SKILL_ID],
		});
		const mandatoryAttempt = ledger.transitionTo(malicious, {
			authorizationRef: "bad-mandatory",
			authorizedAdds: [P07_MANDATORY_CAPABILITY_ID],
			authorizedRemoves: [],
		});
		assert.equal(mandatoryAttempt.applied, false);
		assert.ok(mandatoryAttempt.reasons.some((r) => r.includes("mandatory")));
		assert.equal(ledger.readState().state?.active.profileId, "I0");
		const directValidation = validateP07ManifestTransition(i1, malicious, {
			authorizationRef: "direct-bad",
			authorizedAdds: [P07_MANDATORY_CAPABILITY_ID],
			authorizedRemoves: [],
		});
		assert.equal(directValidation.allowed, false);

		const restore = ledger.restorePrevious({ authorizationRef: "restore-i1" });
		assert.equal(restore.applied, true, restore.reasons.join("; "));
		assert.equal(restore.evidence?.action, "restore_previous");
		assert.equal(restore.evidence?.configReadBackVerified, true);
		assert.equal(ledger.readState().state?.active.manifestFingerprintSha256, i1.manifestFingerprintSha256);
		const inspectRestored = await compileP07InspectionCapsule({
			taskId: "p07-task-b",
			profileId: "I1",
			manifest: i1,
			workRoot: join(root, "inspect-restored"),
		});
		try {
			assert.equal(inspectRestored.verification.matches, true);
			assert.equal(inspectRestored.verification.materializedSkillFiles.length, 1);
		} finally {
			inspectRestored.cleanup();
		}
		const otherState = other.readState();
		assert.equal(otherState.state?.active.manifestFingerprintSha256, i0.manifestFingerprintSha256);
		assert.equal(otherState.state?.armId, "arm-i0");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P07 shadow proposals: frozen zero-authority records cover all actions and never claim unobserved savings", () => {
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: [],
	});
	const shadow = buildShadowLearningRecommendation({
		conversationId: "p07-shadow-test",
		turnNumber: 1,
		taskId: "p07-task-a",
		recordedAt: new Date().toISOString(),
		taskClass: "small_edit",
		dataClass: "D0",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		redactedPrompt: "fixture",
		requiresMcpIsolation: false,
		actualRouteClass: "R1_SINGLE_EXECUTOR",
		actualMechanism: "existing_session",
		actualCandidateId: "p07-candidate",
		actualHarness: "pi",
		actualProvider: "commandcode",
		actualModel: "deepseek/deepseek-v4.1-flash",
		actualEffort: null,
		actualBackpackFingerprint: "bp",
		actualModality: "p07_I1_selective_backpack",
		actualTaskFamily: "p07-task-a",
		actualSessionState: "fresh",
		corpus,
		minSamplesForEstimates: 3,
	});
	const proposal = buildP07ShadowProposal({
		taskId: "p07-task-a",
		taskFamily: "p07-task-a",
		profileId: "I1",
		profileManifestFingerprintSha256: P07_FROZEN_PROFILE_MANIFESTS.I1.manifestFingerprintSha256,
		modelRevision: null,
		recordedAt: new Date().toISOString(),
		existingShadow: shadow,
		existingSupervisedProposals: [],
		optionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
	});
	assert.equal(proposal.action, "abstain_insufficient_evidence");
	assert.equal(proposal.frozenBeforeExecution, true);
	assert.equal(proposal.shadowOnlyZeroExecutionAuthority, true);
	assert.equal(proposal.autoApplyForbidden, true);
	assert.equal(proposal.preservesMandatoryControls, true);
	assert.equal(proposal.activePredictorBehaviorModified, false);
	assert.equal(proposal.configuration.modelRevision, null);
	assert.equal(proposal.evidence.sourceShadowRecordId, shadow.shadowId);
	assert.ok(proposal.uncertainty.calibrationWarning.length > 0);
	assert.equal(verifyP07ShadowProposalIntegrity(proposal), true);
	assert.equal(Object.isFrozen(proposal), true);

	const sufficient = {
		sufficientEvidence: true,
		targetMatchedOutcomeSamples: 5,
		confidenceGrade: "observed_clean",
		matchPrecision: "exact_stratum_full",
		abstentionReasons: [],
		calibrationWarning: "n<15 descriptive",
	};
	const proposalOf = (
		dimension: SupervisedRecommendationProposal["dimension"],
		status: SupervisedRecommendationProposal["status"],
		target: SupervisedRecommendationProposal["targetScope"],
	): SupervisedRecommendationProposal => ({
		proposalId: `prop-${dimension}-${status}`,
		dimension,
		status,
		summary: "synthetic proposal fixture",
		targetScope: target,
		axisDelta: null,
		evidenceSampleSize: 5,
		confidenceGrade: "exploratory_low_n",
		preservesMandatoryControls: true,
		autoApplyForbidden: true,
		epistemicBasis: "observed",
		rationale: "synthetic test only",
	});
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I0",
			optionalCapabilityIds: [],
			evidence: sufficient,
			existingSupervisedProposals: [],
		}).action,
		"keep_stock",
	);
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I1",
			optionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			evidence: sufficient,
			existingSupervisedProposals: [],
		}).action,
		"keep_assistance",
	);
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I1",
			optionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			evidence: sufficient,
			existingSupervisedProposals: [
				proposalOf("capability_ablation", "proposed_for_validation", {
					targetCapabilityId: P07_OPTIONAL_SKILL_ID,
				}),
			],
		}).action,
		"withdraw_optional_capability",
	);
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I1",
			optionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			evidence: sufficient,
			existingSupervisedProposals: [
				proposalOf("capability_retention_guard", "protected_invariant", {
					targetCapabilityId: P07_OPTIONAL_SKILL_ID,
				}),
			],
		}).action,
		"keep_assistance",
	);
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I0",
			optionalCapabilityIds: [],
			evidence: sufficient,
			existingSupervisedProposals: [
				proposalOf("modality_shift", "proposed_for_validation", {
					recommendedModality: "expose",
				}),
			],
		}).action,
		"expand_assistance",
	);
	assert.equal(
		deriveP07ShadowProposalAction({
			profileId: "I1",
			optionalCapabilityIds: [P07_OPTIONAL_SKILL_ID],
			evidence: { ...sufficient, sufficientEvidence: false, targetMatchedOutcomeSamples: 1 },
			existingSupervisedProposals: [],
		}).action,
		"abstain_insufficient_evidence",
	);

	const obsBase = {
		taskId: "p07-task-a" as const,
		profileId: "I0" as const,
		verifiedPass: false,
		defectsCount: 2,
		newTokens: 1000,
		cachedTokens: 100,
		grossTokens: 1100,
		wallClockMs: 500,
		quotaShortPp: 0,
		quotaWeeklyPp: 0,
		delegationCount: 0,
		handoffCount: 0,
		verificationExecutions: 4,
		reworkAttempts: 0,
		lateDefectsCount: 0,
		lateDefectNotes: [],
	};
	const obsCandidate = {
		...obsBase,
		profileId: "I1" as const,
		verifiedPass: true,
		defectsCount: 0,
		newTokens: 1200,
		grossTokens: 1400,
	};
	const help = evaluateP07OfflinePairScenario({
		taskId: "p07-task-a",
		baseline: obsBase,
		candidate: obsCandidate,
	});
	assert.equal(help.scenarioLabel, "assistance_helps");
	assert.equal(help.syntheticOnly, true);
	assert.equal(help.realEfficiencyEvidence, false);
	assert.equal(help.noScalarCostFunction, true);
	assert.equal(help.separateDimensionDeltas.newTokensDelta, 200);
	const hurt = evaluateP07OfflinePairScenario({
		taskId: "p07-task-a",
		baseline: obsCandidate,
		candidate: obsBase,
	});
	assert.equal(hurt.scenarioLabel, "assistance_hurts");
	const utility = buildP07MarginalUtilityReport({
		observation: obsCandidate,
		recordedAt: new Date().toISOString(),
		modelRevision: null,
		syntheticOnly: true,
	});
	assert.equal(utility.efficiencyEvidenceStatus, "synthetic_offline_not_real_efficiency_evidence");
	assert.equal(utility.noScalarCrossProviderCostFunction, true);
	assert.equal(utility.counterfactualDisclosure.measuredSavingsClaimed, false);
	assert.deepEqual(Object.keys(utility.dimensions).sort(), [
		"coordination",
		"lateDefects",
		"quota",
		"time",
		"tokens",
		"verifications",
		"verifiedQuality",
	]);
	const counterfactual = buildP07UnobservedCounterfactualRecord({
		taskId: "p07-task-a",
		observedProfileId: "I0",
		counterfactualProfileId: "I1",
		observedEvidenceRefs: ["synthetic:run"],
	});
	assert.equal(counterfactual.epistemicStatus, "unobserved_counterfactual");
	assert.equal(counterfactual.measuredSavingsClaimed, false);
});

test("P07 isolation helper rejects duplicate/shared directories and outside-root paths", () => {
	const root = join(tmpdir(), "p07-isolation-root");
	const runs = [
		{
			taskId: "p07-task-a" as const,
			profileId: "I0" as const,
			workspaceDir: join(root, "a-i0", "workspace"),
			stateRootDir: join(root, "a-i0", "state"),
			homeDir: join(root, "a-i0", "home"),
			iduHome: join(root, "a-i0", "idu"),
			engramDataDir: join(root, "a-i0", "engram"),
		},
		{
			taskId: "p07-task-a" as const,
			profileId: "I1" as const,
			workspaceDir: join(root, "a-i1", "workspace"),
			stateRootDir: join(root, "a-i1", "state"),
			homeDir: join(root, "a-i1", "home"),
			iduHome: join(root, "a-i1", "idu"),
			engramDataDir: join(root, "a-i1", "engram"),
		},
	];
	assert.equal(assertP07RunIsolation(runs, root).isolated, true);
	const duplicate = [...runs];
	duplicate[1] = { ...duplicate[1], stateRootDir: runs[0].stateRootDir };
	const res = assertP07RunIsolation(duplicate, root);
	assert.equal(res.isolated, false);
	assert.ok(res.reasons.some((r) => r.includes("duplicate stateRootDir")));
	const outside = assertP07RunIsolation(
		[{ ...runs[0], workspaceDir: join(tmpdir(), "somewhere-else") }],
		root,
	);
	assert.equal(outside.isolated, false);
});

test("P07-A: offline readiness exercises both profiles, orders, continuity, material manifests, reversion, shadow and all required scenarios", async () => {
	const root = tmp("p07-readiness-");
	try {
		const result = await runP07OfflineReadiness({ rootDir: root });
		assert.equal(result.offlineReadinessPassed, true, result.failures.join("; "));
		assert.deepEqual(result.failures, []);
		assert.equal(result.offlineSimulation, true);
		assert.equal(result.experimentalGenerativeCalls, 0);
		assert.equal(result.syntheticMetricsOnly, true);
		assert.equal(result.realEfficiencyEvidence, false);
		assert.equal(result.readyForLiveAuthorization, false);
		assert.equal(result.liveExecutionBlocked, true);
		assert.ok(result.liveBlockedReasons.some((r) => r.includes("revision")));
		assert.equal(result.policyVersion, "p07a-policy/v1");
		assert.equal(result.runs.length, 4);
		assert.deepEqual(
			result.runs.map((r) => `${r.taskId}:${r.profileId}:${r.orderIndex}`),
			[
				"p07-task-a:I0:1",
				"p07-task-a:I1:2",
				"p07-task-b:I1:3",
				"p07-task-b:I0:4",
			],
		);
		for (const run of result.runs) {
			assert.equal(run.mode, "offline_simulation");
			assert.equal(run.syntheticMetricsOnly, true);
			assert.equal(run.realEfficiencyEvidence, false);
			assert.equal(run.turns.length, 2);
			assert.equal(run.turns[0].sessionId, run.turns[1].sessionId);
			assert.equal(run.turns[1].resumed, true);
			assert.equal(run.turns[1].continuityOutcome, "compatible_reuse");
			assert.equal(run.turns[1].reusedSessionId, run.turns[1].sessionId);
			assert.equal(run.checks.sessionPersistentAcrossTurns, true);
			assert.equal(run.checks.effectiveManifestValid, true);
			assert.equal(run.checks.skillDeliveryMatchesProfile, true);
			assert.equal(run.checks.skillLaunchArgsExposeOnlySelectedSkill, true);
			assert.equal(run.checks.budgetWithinCaps, true);
			for (const turn of run.turns) {
				assert.equal(turn.skillLaunchExposure?.autoDiscoveryDisabled, true);
				if (run.profileId === "I1") {
					assert.equal(turn.skillLaunchExposure?.explicitSkillFiles.length, 1);
					assert.equal(turn.skillLaunchExposure?.materializedSkillHashes[0]?.sha256, P07_ASSISTANCE_SKILL_SHA256);
				} else {
					assert.equal(turn.skillLaunchExposure?.explicitSkillFiles.length, 0);
					assert.equal(turn.skillLaunchExposure?.materializedSkillHashes.length, 0);
				}
			}
			assert.deepEqual(run.budgetViolations, []);
			assert.equal(run.quota.simulatedOnly, true);
			assert.equal(run.quota.fresh, true);
			assert.equal(run.p07ShadowProposals.length, 2);
			assert.ok(run.p07ShadowProposals.every((p) => p.frozenBeforeExecution && p.action === "abstain_insufficient_evidence"));
			assert.equal(run.turns[1].skillObservation?.skillPresent, run.profileId === "I1");
			if (run.profileId === "I1") {
				assert.equal(run.turns[1].skillObservation?.skillContentSha256, P07_ASSISTANCE_SKILL_SHA256);
				assert.equal(run.turns[1].skillObservation?.settingsSkillsCount, 1);
			} else {
				assert.equal(run.turns[1].skillObservation?.skillFilesCount, 0);
				assert.equal(run.turns[1].skillObservation?.settingsSkillsCount, 0);
			}
			assert.ok(Object.values(run.checks).every(Boolean), `checks failed for ${run.runId}: ${JSON.stringify(run.checks)}`);
		}
		const sessions = new Set(result.runs.flatMap((r) => r.turns.map((t) => t.sessionId)));
		assert.equal(sessions.size, 4);
		assert.equal(result.runs.find((r) => r.taskId === "p07-task-a" && r.profileId === "I0")?.verification.verdict, "FAIL");
		assert.equal(result.runs.find((r) => r.taskId === "p07-task-a" && r.profileId === "I1")?.verification.verdict, "PASS");
		assert.equal(result.runs.find((r) => r.taskId === "p07-task-b" && r.profileId === "I1")?.verification.verdict, "FAIL");
		assert.equal(result.runs.find((r) => r.taskId === "p07-task-b" && r.profileId === "I0")?.verification.verdict, "PASS");

		assert.equal(result.interventionManifests.materialDifference.material, true);
		for (const diff of result.interventionManifests.effectiveDifferences) {
			assert.equal(diff.material, true);
			assert.deepEqual(diff.addedOptionalCapabilityIds, [P07_OPTIONAL_SKILL_ID]);
			assert.deepEqual(diff.i0DeliveredCapabilityIds, [P07_MANDATORY_CAPABILITY_ID]);
			assert.deepEqual(diff.i1DeliveredCapabilityIds, [P07_MANDATORY_CAPABILITY_ID, P07_OPTIONAL_SKILL_ID].sort());
		}
		assert.equal(result.reversion.passed, true, result.reversion.reasons.join("; "));
		assert.equal(result.reversion.mandatoryRemovalRejected, true);
		assert.equal(result.reversion.unauthorizedModificationRejected, true);
		assert.equal(result.reversion.armIsolationVerified, true);
		assert.equal((result.reversion.afterTransition as { materializedSkillFiles?: number }).materializedSkillFiles, 0);
		assert.equal((result.reversion.afterRestore as { materializedSkillFiles?: number }).materializedSkillFiles, 1);
		assert.deepEqual((result.reversion.afterTransition as { residualOptionalCapabilityIds?: string[] }).residualOptionalCapabilityIds, []);

		assert.equal(result.scenarios.assistance_helps.scenarioLabel, "assistance_helps");
		assert.equal(result.scenarios.assistance_helps.syntheticOnly, true);
		assert.equal(result.scenarios.assistance_helps.realEfficiencyEvidence, false);
		assert.equal(result.scenarios.assistance_hurts.scenarioLabel, "assistance_hurts");
		assert.equal(result.scenarios.insufficient_evidence.passed, true);
		assert.equal(result.scenarios.insufficient_evidence.proposalCount, 8);
		assert.equal(result.scenarios.insufficient_evidence.allAbstainInsufficientEvidence, true);
		assert.equal(result.scenarios.late_defect.appendOnly, true);
		assert.equal(result.scenarios.late_defect.originalExperienceUnchanged, true);
		assert.notEqual(result.scenarios.late_defect.deviationId, null);
		assert.equal(result.scenarios.late_defect.discoveryTiming, "post_completion_delayed");
		assert.equal(result.scenarios.mandatory_capability_removal_rejected.passed, true);
		assert.equal(result.scenarios.model_revision_change.passed, true);
		assert.equal(result.scenarios.model_revision_change.frozenPolicyUnknownBlocked, true);
		assert.equal(result.scenarios.model_revision_change.syntheticMismatchBlocked, true);
		assert.equal(result.scenarios.materially_identical_profiles_rejected.passed, true);
		assert.equal(result.chronologicalReplayAudit.syntheticRecordsExcludedFromCausalReplay, true);
		assert.equal(result.chronologicalReplayAudit.observedMatchedSteps, 0);
		assert.equal(result.quota.simulatedOnly, true);
		assert.equal(result.quota.fresh, true);
		assert.equal(result.blockUsage.taskRunsStarted, 4);
		assert.equal(result.blockUsage.turnsStarted, 8);
		assert.deepEqual(result.budgetViolations, []);

		assert.ok(existsSync(result.artifacts.frozenPolicy));
		assert.ok(existsSync(result.artifacts.interventionManifests));
		assert.ok(existsSync(result.artifacts.reversionEvidence));
		assert.ok(existsSync(result.artifacts.readinessSummary));
		assert.ok(existsSync(result.artifacts.report));
		const frozen = JSON.parse(readFileSync(result.artifacts.frozenPolicy, "utf8"));
		assert.equal(frozen.policy.policyVersion, "p07a-policy/v1");
		assert.equal(frozen.frozenBudgetActive, false);
		assert.equal(frozen.liveExecutionAuthorized, false);
		assert.equal(frozen.budget.taskRun.maxGrossTokens, 300_000);
		const manifests = JSON.parse(readFileSync(result.artifacts.interventionManifests, "utf8"));
		assert.equal(manifests.profileManifests.I0.optionalCapabilityIds.length, 0);
		assert.equal(manifests.profileManifests.I1.optionalCapabilityIds[0], P07_OPTIONAL_SKILL_ID);
		const reversion = JSON.parse(readFileSync(result.artifacts.reversionEvidence, "utf8"));
		assert.equal(reversion.passed, true);
		assert.equal(reversion.restoration.configReadBackVerified, true);
		const summary = JSON.parse(readFileSync(result.artifacts.readinessSummary, "utf8"));
		assert.equal(summary.offlineReadinessPassed, true);
		const report = readFileSync(result.artifacts.report, "utf8");
		assert.match(report, /PODA P07-A — offline readiness report/);
		assert.match(report, /Live authorization: \*\*BLOCKED/);
		assert.match(report, /p07-checked-workflow/);
		assert.match(report, /synthetic/i);
		assert.ok(existsSync(join(result.artifacts.artifactsDir, "shadow-proposals.jsonl")));
		const proposalLines = readFileSync(join(result.artifacts.artifactsDir, "shadow-proposals.jsonl"), "utf8").trim().split(/\r?\n/);
		assert.equal(proposalLines.length, 8);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
