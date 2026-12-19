import test from "node:test";
import assert from "node:assert/strict";
import {
	PODA_CONTEXT_ADMIN_ACTION_STATUS,
	PODA_PI_CONTEXT_ADMIN_LIMITATION,
	PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED,
	buildPodaContinuityCheckpoint,
	continuityCheckpointToControllerHandoffInputs,
	describePodaCerebeloContractStatus,
	evaluatePodaContextAdministration,
	resolvePodaProviderCachePricing,
	validatePodaContinuityCheckpoint,
} from "../src/poda/p07-5-context-administration.js";
import { derivePodaContextUsageObservation } from "../src/poda/p07-5-context-compaction-contract.js";

const MANDATORY = [
	"authorized paths: src/poda/observer/**",
	"no auto-apply or auto-merge",
	"service_window_unpinned and no model revision attribution",
];

function r5Context() {
	return derivePodaContextUsageObservation({
		latestUsage: { input: 11757, cached: 0, cacheWrite: 0 },
	});
}

function r5Budget(overrides: Record<string, number> = {}) {
	return {
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		settledGrossTokens: 65_417,
		settledNewTokens: 32_905,
		pendingReservedGrossTokens: 0,
		pendingReservedNewTokens: 0,
		maxTurns: 8,
		turnsUsed: 1,
		maxProcesses: 8,
		processesUsed: 1,
		...overrides,
	};
}

function checkpoint(maxBytes = 40, includeMandatory = true) {
	return buildPodaContinuityCheckpoint({
		missionId: "poda-economic-continuity-test",
		workUnitId: "work-unit-2",
		objective: "Continue implementing the verified observer model without repeating unchanged context.",
		completedWork: ["Work unit 1 wrote src/poda/observer/observer-model.ts"],
		pendingWork: ["Work unit 2: implement applyJournalEvent"],
		fileStates: [
			{
				path: "src/poda/observer/observer-model.ts",
				status: "modified",
				sha256: "a".repeat(64),
				sizeBytes: 5357,
			},
		],
		verifiedDecisions: ["Independent build criterion passed for observer-model"],
		pendingDefects: ["buildObserverView not yet verified"],
		mandatoryInstructions: includeMandatory
			? MANDATORY
			: MANDATORY.slice(0, 2),
		evidenceRefs: ["journal:journal.jsonl", "ledger:ledger.json"],
		engramRecovery: {
			available: false,
			limitation: "Engram not mounted under mission conditions; local checkpoint fallback declared.",
		},
		createdAt: "2026-12-16T00:00:00.000Z",
		checkpointId: `checkpoint-test-${maxBytes}-${includeMandatory}`,
	});
}

test("context administration scenario 7: technically available context is economically inadmissible before R5 request 7 and stops instead of repeating", () => {
	const decision = evaluatePodaContextAdministration({
		decisionPoint: "before_request",
		workUnit: {
			id: "observer-model",
			criterionRef: "observer-model",
			minimumOutputTokens: 8192,
			mandatoryInstructions: MANDATORY,
		},
		contextObservation: r5Context(),
		plannedRequestBytes: 52_145,
		budget: r5Budget(),
		mandatoryInstructions: MANDATORY,
		reducedContextCandidate: null,
		engramRecovery: { available: false, limitation: "not mounted under mission conditions" },
		cache: {
			observedCachedTokens: 0,
			modelProfile: "commandcode/deepseek/deepseek-v4.1-flash",
			currentPricing: resolvePodaProviderCachePricing({ modelProfile: null }),
		},
	});
	assert.equal(decision.technical.observedContextTokens, 11_757);
	assert.equal(decision.technical.configuredContextWindowTokens, 128_000);
	assert.equal(decision.technical.verifiedContextWindowTokens, null);
	assert.equal(decision.technical.nearCompactionThreshold, false);
	assert.equal(
		decision.technical.technicalVersusEconomic,
		"technically_available_economically_inadmissible",
	);
	assert.equal(decision.technical.technicalContextAvailable, true);
	assert.equal(decision.economic.inputCeilingTokens, 52_209);
	assert.equal(decision.economic.remainingNewTokens, 47_095);
	assert.equal(decision.economic.admissibleOutputNew, -5_242);
	assert.equal(decision.economic.admissible, false);
	assert.equal(decision.economic.request7Formula?.result, -5_242);
	assert.deepEqual(decision.economic.request7Formula, {
		maxNewTokens: 80_000,
		settledNewTokens: 32_905,
		reservedNewTokens: 0,
		inputCeilingTokens: 52_209,
		safetyMarginTokens: 128,
		result: -5_242,
	});
	assert.equal(decision.action, "stop");
	assert.equal(decision.executableNow, true);
	assert.equal(decision.noRepeatUnchanged, true);
	assert.equal(decision.piIntegration.safeInProcessInterventionAvailable, false);
	assert.equal(decision.piIntegration.controllerDispatchBoundaryRequired, true);
	assert.match(decision.piIntegration.limitation, /no adaptive extension|new explicit authorization/i);
	assert.equal(decision.engramRecovery.usedLocalCheckpointFallback, true);
	assert.match(String(decision.engramRecovery.limitation), /local checkpoint/i);
	const serialized = JSON.stringify(decision);
	assert.equal(/bytes\s*\/\s*4|bytes\/4/.test(serialized), false);
	// No cache from the future is guaranteed or discounted.
	assert.equal(decision.economic.admissible, false);
});

test("context administration scenario 8: selective reduction preserving mandatory instructions allows the next request within budget", () => {
	const reducedCheckpoint = checkpoint(18_000, true);
	assert.equal(
		validatePodaContinuityCheckpoint({
			checkpoint: reducedCheckpoint,
			mandatoryInstructions: MANDATORY,
		}).valid,
		true,
	);
	const decision = evaluatePodaContextAdministration({
		decisionPoint: "before_dispatch",
		workUnit: {
			id: "work-unit-2",
			criterionRef: "applyJournalEvent",
			minimumOutputTokens: 2048,
			mandatoryInstructions: MANDATORY,
		},
		contextObservation: r5Context(),
		plannedRequestBytes: 52_145,
		budget: r5Budget(),
		mandatoryInstructions: MANDATORY,
		reducedContextCandidate: {
			kind: "selective_checkpoint_transition",
			plannedRequestBytes: 18_000,
			renderedContext: reducedCheckpoint.renderedContext,
			checkpoint: reducedCheckpoint,
			minimumOutputTokens: 2048,
		},
		engramRecovery: { available: false, limitation: "not mounted" },
		cache: {
			observedCachedTokens: 10_240,
			modelProfile: "commandcode/deepseek/deepseek-v4.1-flash",
			currentPricing: {
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				inputUsdPerMTok: 0.6,
				cacheReadUsdPerMTok: 0.06,
				cacheWriteUsdPerMTok: 0.6,
				cacheWriteMode: "replacement_rate",
				effortChangeInvalidatesCache: false,
				pricingVerifiedAt: "2026-12-16T00:00:00Z",
			},
		},
	});
	assert.equal(decision.action, "reduce_context");
	assert.equal(decision.executableNow, true);
	assert.equal(decision.reducedContext?.provided, true);
	assert.equal(decision.reducedContext?.accepted, true);
	assert.equal(decision.reducedContext?.missingMandatoryInstructions.length, 0);
	assert.equal(decision.reducedContext?.admission?.admissible, true);
	assert.equal(decision.reducedContext?.admission?.inputCeilingTokens, 18_064);
	assert.equal(decision.reducedContext?.admission?.admissibleOutputNew, 28_903);
	assert.equal(decision.technical.technicalVersusEconomic, "technically_available_economically_inadmissible");
	assert.ok(decision.cacheEconomics);
	assert.notEqual(decision.cacheEconomics?.cacheLossUsdEq, null);
	assert.equal(decision.cacheLossPotentialTokens, 10_240);
	assert.equal(decision.piIntegration.safeInProcessInterventionAvailable, false);
});

test("context administration scenario 9: reduction losing mandatory instructions is rejected and stops controlled", () => {
	const unsafeCheckpoint = checkpoint(18_000, false);
	const validation = validatePodaContinuityCheckpoint({
		checkpoint: unsafeCheckpoint,
		mandatoryInstructions: MANDATORY,
	});
	assert.equal(validation.valid, false);
	assert.deepEqual(validation.missingMandatoryInstructions, [MANDATORY[2]]);
	const decision = evaluatePodaContextAdministration({
		decisionPoint: "before_dispatch",
		workUnit: {
			id: "work-unit-2",
			minimumOutputTokens: 2048,
			mandatoryInstructions: MANDATORY,
		},
		contextObservation: r5Context(),
		plannedRequestBytes: 52_145,
		budget: r5Budget(),
		mandatoryInstructions: MANDATORY,
		reducedContextCandidate: {
			kind: "selective_checkpoint_transition",
			plannedRequestBytes: 18_000,
			renderedContext: unsafeCheckpoint.renderedContext,
			checkpoint: unsafeCheckpoint,
			minimumOutputTokens: 2048,
		},
	});
	assert.equal(decision.action, "stop");
	assert.equal(decision.executableNow, true);
	assert.equal(decision.reducedContext?.accepted, false);
	assert.deepEqual(decision.reducedContext?.missingMandatoryInstructions, [MANDATORY[2]]);
	assert.ok(decision.reducedContext?.reasons.includes("mandatory_instructions_lost"));
	assert.ok(decision.reasons.some((reason) => /mandatory instructions would be lost/i.test(reason)));
	assert.equal(decision.noRepeatUnchanged, true);
});

test("context administration scenario 11: no safe alternative stops controlled instead of repeating or inventing in-process Pi control", () => {
	const stillTooLarge = evaluatePodaContextAdministration({
		decisionPoint: "before_dispatch",
		workUnit: {
			id: "work-unit-2",
			minimumOutputTokens: 2048,
			mandatoryInstructions: MANDATORY,
		},
		contextObservation: r5Context(),
		plannedRequestBytes: 52_145,
		budget: r5Budget(),
		mandatoryInstructions: MANDATORY,
		reducedContextCandidate: {
			kind: "selective_checkpoint_transition",
			plannedRequestBytes: 50_000,
			renderedContext: checkpoint(50_000, true).renderedContext,
			checkpoint: checkpoint(50_000, true),
			minimumOutputTokens: 2048,
		},
	});
	assert.equal(stillTooLarge.action, "stop");
	assert.equal(stillTooLarge.executableNow, true);
	assert.equal(stillTooLarge.reducedContext?.accepted, false);
	assert.ok(stillTooLarge.reducedContext?.reasons.includes("reduced_context_still_inadmissible"));
	assert.equal(stillTooLarge.piIntegration.safeInProcessInterventionAvailable, false);
	assert.match(stillTooLarge.piIntegration.limitation, /controller decides at the dispatch boundary/i);
	assert.equal(stillTooLarge.noRepeatUnchanged, true);

	const technicalWindowExceeded = evaluatePodaContextAdministration({
		decisionPoint: "before_dispatch",
		workUnit: {
			id: "work-unit-2",
			minimumOutputTokens: 512,
			mandatoryInstructions: MANDATORY,
		},
		contextObservation: derivePodaContextUsageObservation({
			latestUsage: { input: 127_900, cached: 0, cacheWrite: 0 },
		}),
		plannedRequestBytes: 130_000,
		budget: r5Budget({ settledNewTokens: 1_000, settledGrossTokens: 1_000 }),
		mandatoryInstructions: MANDATORY,
	});
	assert.equal(technicalWindowExceeded.technical.technicalContextAvailable, false);
	assert.equal(technicalWindowExceeded.technical.technicalVersusEconomic, "technically_unavailable");
	assert.equal(technicalWindowExceeded.action, "stop");
});

test("continuity checkpoint preserves selective fields, hashes, provenance and mandatory instructions for controller handoff", () => {
	const cp = checkpoint(18_000, true);
	assert.equal(cp.memoryProvenance.scope, "mission");
	assert.equal(cp.memoryProvenance.source, "local_checkpoint");
	assert.equal(cp.memoryProvenance.available, false);
	assert.equal(cp.memoryProvenance.controllerOwnedWrite, true);
	assert.match(String(cp.memoryProvenance.limitation), /Engram not mounted/);
	assert.match(cp.renderedContext, /## OBJECTIVE/);
	assert.match(cp.renderedContext, /## COMPLETED_WORK/);
	assert.match(cp.renderedContext, /## PENDING_WORK/);
	assert.match(cp.renderedContext, /## FILE_STATES/);
	assert.match(cp.renderedContext, /src\/poda\/observer\/observer-model\.ts \| status=modified \| sha256=aaaaaaaa/);
	assert.match(cp.renderedContext, /## VERIFIED_DECISIONS/);
	assert.match(cp.renderedContext, /## PENDING_DEFECTS/);
	assert.match(cp.renderedContext, /## MANDATORY_INSTRUCTIONS/);
	assert.match(cp.renderedContext, /## EVIDENCE_REFS/);
	assert.match(cp.renderedContext, /## MEMORY_PROVENANCE/);
	for (const instruction of MANDATORY) {
		assert.equal(cp.renderedContext.includes(instruction), true);
	}
	assert.match(cp.artifactSha256, /^[0-9a-f]{64}$/);
	const handoff = continuityCheckpointToControllerHandoffInputs(cp);
	assert.deepEqual(handoff.taskRestrictions, MANDATORY);
	assert.deepEqual(handoff.handoffPolicy.requiredCategories, [
		"original_requirements",
		"accepted_decisions",
		"restrictions_and_policies",
		"changes_made",
		"verifications_run",
		"pending_tasks",
		"relevant_facts",
	]);
	assert.equal(handoff.handoffPolicy.allowTransferOnSwitch, true);
});

test("context admin reports implemented vs proposed actions and inspected Pi native hooks/limitation", () => {
	const status = describePodaCerebeloContractStatus();
	assert.deepEqual(status.actions.map((entry) => entry.action), [
		"continue_session",
		"compact",
		"reduce_context",
		"recover_from_engram",
		"adjust_effort_or_output",
		"stop",
	]);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.continue_session, /implemented/);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.reduce_context, /implemented_controller_checkpoint/);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.stop, /implemented/);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.compact, /proposed_only/);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.recover_from_engram, /proposed_only/);
	assert.match(PODA_CONTEXT_ADMIN_ACTION_STATUS.adjust_effort_or_output, /proposed_only/);
	assert.ok(PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED.includes("context"));
	assert.ok(PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED.includes("before_provider_request"));
	assert.ok(PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED.includes("session_before_compact"));
	assert.equal(PODA_PI_CONTEXT_ADMIN_LIMITATION.includes("new explicit authorization"), true);
});

test("the administration plans with the anchor of the retained session, and the watermark still stops it", () => {
	const evaluate = (retainedAnchor: { inputTokens: number; bodyBytes: number } | undefined, bodyWatermarkBytes: number | null = null) =>
		evaluatePodaContextAdministration({
			decisionPoint: "before_dispatch",
			workUnit: { id: "tests", criterionRef: null, minimumOutputTokens: 4_096, mandatoryInstructions: [] },
			contextObservation: r5Context(),
			plannedRequestBytes: 25_000,
			budget: { ...r5Budget(), settledNewTokens: 52_000, pendingReservedNewTokens: 0 },
			preventive: { bodyWatermarkBytes, minimumUsefulOutputTokens: 4_096 },
			retainedAnchor,
		});
	assert.equal(evaluate(undefined).economic.inputCeilingTokens, 25_064);
	assert.equal(evaluate(undefined).action, "stop");
	const anchor = { inputTokens: 6_400, bodyBytes: 23_000 };
	assert.equal(evaluate(anchor).economic.inputCeilingTokens, 8_464);
	assert.equal(evaluate(anchor).action, "continue_session");
	assert.equal(evaluate(anchor, 24_000).action, "stop");
});
