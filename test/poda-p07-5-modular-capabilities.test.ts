import test from "node:test";
import assert from "node:assert/strict";
import {
	buildPodaCommandCodeReasoningProfile,
	buildPodaSimulatedReasoningProfile,
	PODA_COMMANDCODE_THINKING_LEVEL_MAP,
	PODA_WRITING_THINKING_LEVEL_MAP,
	summarizePodaReasoningObservation,
	validatePodaReasoningProfile,
} from "../src/poda/p07-5-reasoning-profile.js";
import {
	mergePodaTurnRequestTelemetry,
	summarizePodaRequestTerminations,
	type PodaPiRequestObservation,
} from "../src/poda/p07-5-request-telemetry.js";
import {
	createPodaSupervisedAttemptTracker,
	sanitizePodaDefectFeedback,
	type PodaSupervisedAttemptSignal,
} from "../src/poda/p07-5-mission-runtime.js";
import type { PodaBrokerAccountingRecord } from "../src/poda/p07-5-operational-broker.js";
import {
	PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS,
	PODA_CEREBELO_CONTEXT_DECISION_CONTRACT,
	PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
	PODA_CONTEXT_CAPABILITY_INVENTORY,
	PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
	PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
	PODA_PI_DEFAULT_KEEP_RECENT_TOKENS,
	derivePodaContextUsageObservation,
} from "../src/poda/p07-5-context-compaction-contract.js";

function piObservation(
	overrides: Partial<PodaPiRequestObservation> = {},
): PodaPiRequestObservation {
	return {
		schemaVersion: 1,
		requestOrdinal: 1,
		responseId: "r1",
		stopReason: "toolUse",
		rawStopReason: "tool_calls",
		finishReason: null,
		errorPresent: false,
		errorHttpStatus: null,
		publicTextPresent: false,
		publicTextBytes: 0,
		thinkingBlockPresent: false,
		usage: {
			input: 10,
			cached: 0,
			cacheWrite: 0,
			output: 5,
			reasoning: null,
		},
		toolCalls: {
			emitted: 0,
			complete: 0,
			truncated: 0,
			executed: 0,
			rejected: 0,
		},
		observedThinkingLevel: "off",
		observedProviderThinkingLevel: null,
		...overrides,
	};
}

function brokerRecord(
	overrides: Record<string, unknown> = {},
): PodaBrokerAccountingRecord {
	return {
		schemaVersion: 1,
		requestId: "brk-1",
		status: "completed",
		httpStatus: 200,
		maxTokens: { requested: 8192, effective: 8192, clamped: false, admitted: true },
		reasoning: {
			requestedEffort: "off",
			parameterSent: {
				present: true,
				field: "reasoning_effort",
				value: "none",
				fields: [{ field: "reasoning_effort", value: "none" }],
			},
			effectiveEffort: { status: "unknown", value: null, source: null },
			endpointAcceptance: "unknown",
		},
		outputLimitRequest: { field: "max_completion_tokens", value: 8192 },
		usage: {
			input: 10,
			cached: 0,
			output: 5,
			reasoning: null,
			gross: 15,
			newTokens: 15,
			observed: true,
			simulated: false,
		},
		observedIdentity: {
			provider: "poda-fake-upstream",
			model: "poda-fake-chat",
			sessionId: "s1",
			executionId: "e1",
			responseId: "r1",
		},
		...overrides,
	} as PodaBrokerAccountingRecord;
}

function attemptSignal(
	overrides: Partial<PodaSupervisedAttemptSignal> = {},
): PodaSupervisedAttemptSignal {
	return {
		executorOk: true,
		verificationExecuted: true,
		verifiedPass: false,
		defectsCount: 2,
		defectNotes: ["defect-a", "defect-b"],
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "workspace-sha",
		maxOutputTokensPerRequest: 8192,
		lastAssistantStopReason: "stop",
		lastAssistantRawStopReason: "stop",
		lastAssistantFinishReason: null,
		assistantVisibleTextBytes: 12,
		observedReasoningTokens: 0,
		observedOutputTokens: 64,
		toolCallEventsObserved: 0,
		configFingerprintSha256: "config-sha",
		...overrides,
	};
}

test("Phase A modular reasoning profiles separate announced, verified, requested, effective and unknown values", () => {
	const off = buildPodaCommandCodeReasoningProfile({ effort: "off" });
	const low = buildPodaCommandCodeReasoningProfile({ effort: "low" });
	assert.equal(off.requested.effort, "off");
	assert.equal(off.requested.wireParameter?.field, "reasoning_effort");
	assert.equal(off.requested.wireParameter?.value, "off");
	assert.equal(off.requested.wireParameter?.status, "verified_supported");
	assert.equal(low.requested.effort, "low");
	assert.equal(low.requested.wireParameter?.value, "low");
	assert.equal(low.requested.wireParameter?.status, "candidate_experimental_unverified");
	assert.equal(PODA_WRITING_THINKING_LEVEL_MAP.off, "none");
	assert.equal(PODA_COMMANDCODE_THINKING_LEVEL_MAP.off, "off");
	assert.equal(PODA_COMMANDCODE_THINKING_LEVEL_MAP.low, "low");
	assert.equal(off.pi.thinkingLevelMap.off, "off");
	assert.equal(off.pi.thinkingLevelMap.low, "low");
	assert.equal(off.capabilities.verified.endpointReasoningEffortAcceptance, "supported");
	assert.equal(off.capabilities.verified.reasoningEffortParameter, "supported");
	assert.equal(off.capabilities.verified.modelReasoning, "unknown");
	assert.equal(off.capabilities.verified.effectiveEffortObservability, "unknown");
	assert.equal(off.capabilities.verified.piOpenAiReasoningEffortEmission, "supported");
	assert.match(String(off.capabilities.announced.source), /not_commandcode_endpoint/);
	assert.equal(off.capabilities.unknown.includes("commandcode_endpoint_reasoning_effort_acceptance"), false);
	assert.ok(off.capabilities.unknown.includes("commandcode_effective_effort_observability"));
	assert.ok(off.capabilities.unknown.includes("commandcode_supported_effort_values"));
	assert.ok(off.capabilities.unknown.includes("commandcode_other_effort_value_acceptance"));
	assert.ok(off.capabilities.unknown.includes("effective_provider_effort"));
	assert.ok(off.notes.some((note) => /Probe 002/.test(note)));
	assert.equal(low.capabilities.verified.endpointReasoningEffortAcceptance, "unknown");
	assert.equal(low.capabilities.verified.reasoningEffortParameter, "unknown");
	assert.equal(low.capabilities.verified.endpointObservationEvidence, null);
	assert.ok(low.capabilities.unknown.includes("commandcode_endpoint_reasoning_effort_acceptance"));
	assert.ok(low.capabilities.unknown.includes("effective_provider_effort"));
	const evidence = off.capabilities.verified.endpointObservationEvidence;
	assert.ok(evidence);
	assert.equal(evidence.probeRunId, "poda-reasoning-write-probe-20261215-02");
	assert.equal(evidence.authorizationReference, "PODA-REASONING-WRITE-PROBE-002");
	assert.equal(evidence.model, "deepseek/deepseek-v4.1-flash");
	assert.equal(evidence.provider, "commandcode");
	assert.equal(evidence.harness, "pi");
	assert.equal(evidence.harnessVersion, "1.10.0");
	assert.equal(evidence.endpoint, "https://api.commandcode.ai/provider/v1/chat/completions");
	assert.equal(evidence.observedDate, "2026-12-15");
	assert.equal(evidence.approvedRevision, "ff0eaf3f3df5da8b3cd4fb33a7fd327b366d0add");
	assert.equal(evidence.requestsObserved, 2);
	assert.deepEqual([...evidence.httpStatuses], [200, 200]);
	assert.equal(evidence.wireParameter.field, "reasoning_effort");
	assert.equal(evidence.wireParameter.value, "off");
	assert.equal(evidence.wireParameter.acceptedHttp, true);
	assert.deepEqual([...evidence.reportedReasoningTokens], [0, 0]);
	assert.equal(evidence.observedBehavior, "compatible_with_reasoning_disabled_reported_tokens_zero");
	assert.equal(evidence.effectiveInternalEffort, "unknown");
	assert.equal(evidence.generalModelReasoningCapabilityDemonstrated, false);
	assert.equal(evidence.otherEffortValuesTested, false);
	assert.equal(evidence.otherProvidersTested, false);
	assert.equal(evidence.source, "probe_002_preserved_evidence_manifest");
	assert.equal(
		evidence.preservedEvidenceManifestSha256,
		"08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c",
	);
	const otherModel = buildPodaCommandCodeReasoningProfile({
		effort: "off",
		model: "other/model",
	});
	assert.equal(otherModel.capabilities.verified.endpointReasoningEffortAcceptance, "unknown");
	assert.equal(otherModel.capabilities.verified.endpointObservationEvidence, null);
	assert.equal(otherModel.requested.wireParameter?.status, "candidate_experimental_unverified");
	const otherHarnessVersion = buildPodaCommandCodeReasoningProfile({
		effort: "off",
		harnessVersion: "1.9.0",
	});
	assert.equal(
		otherHarnessVersion.capabilities.verified.endpointReasoningEffortAcceptance,
		"unknown",
	);
	assert.equal(otherHarnessVersion.capabilities.verified.endpointObservationEvidence, null);
	assert.equal(
		otherHarnessVersion.requested.wireParameter?.status,
		"candidate_experimental_unverified",
	);
	assert.equal(off.pi.modelReasoningFlag, true);
	assert.equal(off.pi.thinkingLevelMap.minimal, null);
	assert.equal(off.pi.compat.supportsReasoningEffort, true);
	assert.equal(off.pi.compat.thinkingFormat, "openai");
	assert.equal(validatePodaReasoningProfile(off).valid, true);
	assert.equal(validatePodaReasoningProfile(low).valid, true);

	const invalid = {
		...off,
		pi: {
			...off.pi,
			compat: { ...off.pi.compat, supportsReasoningEffort: false },
		},
	};
	assert.equal(validatePodaReasoningProfile(invalid).valid, false);
	assert.ok(validatePodaReasoningProfile(invalid).reasons.some((reason) => /would omit it/.test(reason)));

	const unsupported = buildPodaSimulatedReasoningProfile({
		effort: "low",
		supportsReasoningEffort: false,
	});
	assert.equal(unsupported.requested.effort, "low");
	assert.equal(unsupported.requested.wireParameter, null);
	assert.equal(unsupported.pi.compat.supportsReasoningEffort, false);
	assert.equal(unsupported.capabilities.verified.endpointReasoningEffortAcceptance, "unsupported");
	assert.equal(validatePodaReasoningProfile(unsupported).valid, true);
	assert.ok(unsupported.notes.some((note) => /does not claim reasoning is disabled/.test(note)));

	const observedUnknown = summarizePodaReasoningObservation({
		profile: low,
		observations: [{ observedThinkingLevel: "low", observedProviderThinkingLevel: null }],
	});
	assert.deepEqual(observedUnknown.observed.observedThinkingLevels, ["low"]);
	assert.equal(observedUnknown.observed.effectiveEffort.status, "unknown");
	assert.equal(observedUnknown.effective.piCliThinkingLevel, "low");
	const observedValue = summarizePodaReasoningObservation({
		profile: low,
		observations: [{ observedThinkingLevel: "low", observedProviderThinkingLevel: "low" }],
	});
	assert.equal(observedValue.observed.effectiveEffort.status, "observed");
	assert.equal(observedValue.observed.effectiveEffort.value, "low");
});

test("Phase A Probe 002 off acceptance provenance stays bounded and effective effort remains unknown", () => {
	const merged = mergePodaTurnRequestTelemetry({
		piObservations: [piObservation({ observedProviderThinkingLevel: null })],
		brokerRecords: [
			brokerRecord({
				reasoning: {
					requestedEffort: "off",
					parameterSent: {
						present: true,
						field: "reasoning_effort",
						value: "off",
						fields: [{ field: "reasoning_effort", value: "off" }],
					},
					effectiveEffort: { status: "unknown", value: null, source: null },
					endpointAcceptance: "supported",
				},
			}),
		],
		requestedEffort: "off",
		configuredMaxOutputTokensPerRequest: 8192,
		endpointAcceptance: "supported",
	});
	assert.equal(merged.length, 1);
	const record = merged[0]!;
	assert.equal(record.reasoning.endpointAcceptance, "supported");
	assert.equal(
		record.reasoning.provenance.endpointAcceptance,
		"probe_002_preserved_evidence_manifest_http_200_acceptance_off_only",
	);
	assert.equal(record.reasoning.parameterSent?.value, "off");
	assert.equal(record.reasoning.effectiveEffort.status, "unknown");
});

test("Phase F R3 fixture: length after successful reads is generation_limit_exhausted per request and not masked by earlier tool activity", () => {
	const observations = [
		piObservation({
			requestOrdinal: 1,
			responseId: "r3-1",
			stopReason: "toolUse",
			rawStopReason: "tool_calls",
			publicTextPresent: false,
			publicTextBytes: 0,
			toolCalls: { emitted: 5, complete: 5, truncated: 0, executed: 5, rejected: 0 },
			usage: { input: 1435, cached: 0, cacheWrite: 0, output: 175, reasoning: 0 },
		}),
		piObservation({
			requestOrdinal: 2,
			responseId: "r3-2",
			stopReason: "length",
			rawStopReason: "length",
			finishReason: "length",
			thinkingBlockPresent: true,
			toolCalls: { emitted: 0, complete: 0, truncated: 0, executed: 0, rejected: 0 },
			usage: { input: 8343, cached: 1408, cacheWrite: 0, output: 512, reasoning: 512 },
		}),
	];
	const brokerRecords = [
		brokerRecord({
			requestId: "brk-r3-1",
			maxTokens: { requested: 512, effective: 512, clamped: false, admitted: true },
			observedIdentity: {
				provider: "poda-fake-upstream",
				model: "poda-fake-chat",
				sessionId: "s1",
				executionId: "e1",
				responseId: "r3-1",
			},
			usage: { input: 1435, cached: 0, output: 175, gross: 1610, newTokens: 1610, observed: true, simulated: true },
		}),
		brokerRecord({
			requestId: "brk-r3-2",
			maxTokens: { requested: 512, effective: 512, clamped: false, admitted: true },
			reasoning: {
				requestedEffort: "off",
				parameterSent: { present: false, field: null, value: null, fields: [] },
				effectiveEffort: { status: "unknown", value: null, source: null },
				endpointAcceptance: "unknown",
			},
			observedIdentity: {
				provider: "poda-fake-upstream",
				model: "poda-fake-chat",
				sessionId: "s1",
				executionId: "e1",
				responseId: "r3-2",
			},
			usage: { input: 9751, cached: 1408, output: 512, gross: 10263, newTokens: 8855, observed: true, simulated: true },
		}),
	];
	const merged = mergePodaTurnRequestTelemetry({
		piObservations: observations,
		brokerRecords,
		requestedEffort: "off",
		configuredMaxOutputTokensPerRequest: 512,
		endpointAcceptance: "unknown",
	});
	assert.equal(merged.length, 2);
	assert.equal(merged[0]?.termination, "completed_with_tool_action");
	assert.equal(merged[0]?.toolCalls.executed, 5);
	assert.equal(merged[1]?.termination, "generation_limit_exhausted");
	assert.equal(merged[1]?.stopReason, "length");
	assert.equal(merged[1]?.usage.reasoning, 512);
	assert.equal(merged[1]?.usage.input, 8343);
	assert.equal(merged[1]?.usage.cached, 1408);
	assert.equal(merged[1]?.usage.output, 512);
	assert.equal(merged[1]?.outputLimit.requested, 512);
	assert.equal(merged[1]?.outputLimit.effective, 512);
	assert.equal(summarizePodaRequestTerminations(merged).generationLimitExhausted, true);

	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(
		attemptSignal({
			// Deliberately mimic old aggregate masking: earlier reads exist, last stop is length.
			toolCallEventsObserved: 5,
			lastAssistantStopReason: "length",
			lastAssistantRawStopReason: "length",
			assistantVisibleTextBytes: 0,
			requestTelemetry: merged,
		}),
	);
	assert.equal(assessment.generationLimitExhausted, true);
	assert.equal(assessment.stopReason, "generation_limit_exhausted");
});

test("Phase F R4 fixture: truncated tool call, later budget rejection, historical stopReason preservation and distinct classifications", () => {
	const piObservations = [
		piObservation({
			requestOrdinal: 1,
			responseId: "r4-3",
			stopReason: "length",
			rawStopReason: "length",
			finishReason: "length",
			thinkingBlockPresent: true,
			toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 },
			usage: { input: 621, cached: 9728, cacheWrite: 0, output: 8192, reasoning: 3819 },
		}),
		piObservation({
			requestOrdinal: 2,
			responseId: null,
			stopReason: "error",
			rawStopReason: null,
			finishReason: null,
			errorPresent: true,
			errorHttpStatus: 402,
			usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: null },
		}),
	];
	const brokerRecords = [
		brokerRecord({
			requestId: "brk-r4-3",
			maxTokens: { requested: 8192, effective: 8192, clamped: false, admitted: true },
			observedIdentity: {
				provider: null,
				model: "deepseek/deepseek-v4.1-flash",
				sessionId: "s1",
				executionId: "e1",
				responseId: "r4-3",
			},
			usage: { input: 10349, cached: 9728, output: 8192, reasoning: 3819, gross: 18541, newTokens: 8813, observed: true, simulated: false },
		}),
		brokerRecord({
			requestId: "brk-r4-4",
			status: "rejected",
			reason: "budget_exceeded",
			httpStatus: 402,
			maxTokens: { requested: 8192, effective: null, clamped: false, admitted: false },
			reasoning: {
				requestedEffort: "off",
				parameterSent: { present: true, field: "reasoning_effort", value: "none", fields: [{ field: "reasoning_effort", value: "none" }] },
				effectiveEffort: { status: "unknown", value: null, source: null },
				endpointAcceptance: "unknown",
			},
			observedIdentity: {
				provider: null,
				model: null,
				sessionId: "s1",
				executionId: "e1",
			},
			usage: undefined,
		}),
	];
	const merged = mergePodaTurnRequestTelemetry({
		piObservations,
		brokerRecords,
		requestedEffort: "off",
		configuredMaxOutputTokensPerRequest: 8192,
		endpointAcceptance: "unknown",
	});
	assert.equal(merged.length, 2);
	assert.equal(merged[0]?.responseId, "r4-3");
	assert.equal(merged[0]?.stopReason, "length");
	assert.equal(merged[0]?.termination, "truncated_tool_call");
	assert.equal(merged[0]?.toolCalls.truncated, 1);
	assert.equal(merged[0]?.toolCalls.rejected, 1);
	assert.equal(merged[0]?.toolCalls.executed, 0);
	assert.equal(merged[0]?.usage.reasoning, 3819);
	assert.equal(merged[1]?.brokerRequestId, "brk-r4-4");
	assert.equal(merged[1]?.brokerStatus, "rejected");
	assert.equal(merged[1]?.stopReason, "error");
	assert.equal(merged[1]?.errorHttpStatus, 402);
	assert.equal(merged[1]?.termination, "budget_admission_rejected");
	assert.equal(merged[1]?.budgetAdmissionRejected, true);
	assert.equal(merged[1]?.budgetRejectionReason, "budget_exceeded");
	assert.equal(merged[1]?.outputLimit.requested, 8192);
	assert.equal(merged[1]?.outputLimit.effective, null);
	assert.equal(merged[1]?.outputLimit.admitted, false);
	// The later error does not erase the earlier request's historical stopReason.
	assert.notEqual(merged[0]?.stopReason, merged[1]?.stopReason);
	const summary = summarizePodaRequestTerminations(merged);
	assert.equal(summary.truncatedToolCallDetected, true);
	assert.equal(summary.budgetAdmissionRejected, true);
	assert.equal(summary.generationLimitExhausted, false);
	assert.equal(summary.latestErrorTermination, "budget_admission_rejected");
	assert.equal(summary.orderedTerminations.length, 2);

	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(
		attemptSignal({
			lastAssistantStopReason: "error",
			lastAssistantRawStopReason: null,
			toolCallEventsObserved: 1,
			requestTelemetry: merged,
		}),
	);
	assert.equal(assessment.truncatedToolCallDetected, true);
	assert.equal(assessment.budgetAdmissionRejected, true);
	assert.equal(assessment.stopReason, "budget_admission_rejected");

	const budgetOnly = merged.filter((record) => record.termination === "budget_admission_rejected");
	const budgetTracker = createPodaSupervisedAttemptTracker();
	const budgetAssessment = budgetTracker.evaluateAttempt(
		attemptSignal({
			lastAssistantStopReason: "error",
			toolCallEventsObserved: 0,
			requestTelemetry: budgetOnly,
		}),
	);
	assert.equal(budgetAssessment.budgetAdmissionRejected, true);
	assert.equal(budgetAssessment.truncatedToolCallDetected, false);
	assert.equal(budgetAssessment.stopReason, "budget_admission_rejected");
});

test("Phase F tracker: successful small write and legitimate incremental progress vs identical write and stagnation", () => {
	const successTracker = createPodaSupervisedAttemptTracker();
	const smallWrite = successTracker.evaluateAttempt(
		attemptSignal({
			changedFiles: ["temperature.mjs"],
			mutatingToolSuccesses: 1,
			verifiedPass: true,
			defectsCount: 0,
			defectNotes: [],
		}),
	);
	assert.equal(smallWrite.processSuccess, true);
	assert.equal(smallWrite.functionalSuccess, true);
	assert.equal(smallWrite.verifiableProgress, true);
	assert.equal(smallWrite.stopReason, "criteria_satisfied");

	const progressTracker = createPodaSupervisedAttemptTracker();
	const incremental1 = progressTracker.evaluateAttempt(
		attemptSignal({
			changedFiles: ["src/poda/observer/a.ts"],
			mutatingToolSuccesses: 1,
			defectsCount: 2,
			defectNotes: ["defect-a", "defect-b"],
		}),
	);
	assert.equal(incremental1.verifiableProgress, true);
	assert.equal(incremental1.stagnationStreak, 0);
	const incremental2 = progressTracker.evaluateAttempt(
		attemptSignal({
			changedFiles: [],
			mutatingToolSuccesses: 0,
			defectsCount: 1,
			defectNotes: ["defect-a"],
		}),
	);
	assert.equal(incremental2.defectsChanged, true);
	assert.equal(incremental2.defectsReduced, true);
	assert.equal(incremental2.verifiableProgress, true);
	assert.equal(incremental2.stagnationStreak, 0);

	const stagnationTracker = createPodaSupervisedAttemptTracker();
	const identical1 = stagnationTracker.evaluateAttempt(
		attemptSignal({
			changedFiles: [],
			mutatingToolSuccesses: 1,
			defectNotes: ["defect-a", "defect-b"],
			defectsCount: 2,
		}),
	);
	assert.equal(identical1.effectiveContentChange, false);
	assert.equal(identical1.verifiableProgress, false);
	assert.equal(identical1.stagnationStreak, 1);
	assert.equal(identical1.stopReason, null);
	const identical2 = stagnationTracker.evaluateAttempt(
		attemptSignal({
			changedFiles: [],
			mutatingToolSuccesses: 1,
			defectNotes: ["defect-a", "defect-b"],
			defectsCount: 2,
		}),
	);
	assert.equal(identical2.verifiableProgress, false);
	assert.equal(identical2.stagnationStreak, 2);
	assert.equal(identical2.stopReason, "no_verifiable_progress");
});

test("Phase D context/compaction inventory and future Cerebelo contract are read-only, complete and preserve configured values", () => {
	assert.equal(PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS, 128_000);
	assert.equal(PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS, 1_000_000);
	assert.equal(PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS, 16_384);
	assert.equal(PODA_PI_DEFAULT_KEEP_RECENT_TOKENS, 20_000);
	assert.equal(PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS, 111_616);
	assert.equal(PODA_CONTEXT_CAPABILITY_INVENTORY.configured.contextWindowTokens, 128_000);
	assert.equal(PODA_CONTEXT_CAPABILITY_INVENTORY.verified.contextWindowTokens, null);
	assert.equal(PODA_CONTEXT_CAPABILITY_INVENTORY.compaction.settingsOverridesAppliedByPoda, false);
	assert.equal(
		PODA_CONTEXT_CAPABILITY_INVENTORY.compaction.autoCompactionThresholdTokensWithConfiguredWindow,
		111_616,
	);
	const actions = PODA_CEREBELO_CONTEXT_DECISION_CONTRACT.actions.map((item) => item.action);
	assert.deepEqual(actions, [
		"continue_session",
		"compact",
		"reduce_context",
		"recover_from_engram",
		"adjust_effort_or_output",
		"stop",
	]);
	assert.equal(
		PODA_CEREBELO_CONTEXT_DECISION_CONTRACT.actions.every(
			(item) => item.contractOnly === true && item.implemented === false,
		),
		true,
	);
	assert.equal(PODA_CEREBELO_CONTEXT_DECISION_CONTRACT.adaptiveCompactionIndependentDevelopmentLine, true);

	const usage = derivePodaContextUsageObservation({
		latestUsage: { input: 621, cached: 9728, cacheWrite: 0 },
		nativeCompactionEvents: [
			{ type: "compaction_start", reason: "threshold" },
			{
				type: "compaction_end",
				reason: "threshold",
				aborted: false,
				willRetry: false,
				errorPresent: false,
				tokensBefore: 150000,
				estimatedTokensAfter: 32000,
			},
		],
	});
	assert.equal(usage.observedContextTokens, 10349);
	assert.equal(usage.observedUtilizationPct, 8.09);
	assert.equal(usage.nearCompactionThreshold, false);
	assert.equal(usage.observedContextTokens! > 0, true);
	assert.equal(usage.nativeCompactionEvents.length, 2);
	assert.equal(usage.nativeCompactionEvents[1]?.tokensBefore, 150000);
	assert.equal(JSON.stringify(usage).includes("summary"), false);
	const nearThreshold = derivePodaContextUsageObservation({
		latestUsage: { input: 112000, cached: 0, cacheWrite: 0 },
	});
	assert.equal(nearThreshold.nearCompactionThreshold, true);
	const unknown = derivePodaContextUsageObservation({ latestUsage: null });
	assert.equal(unknown.observedContextTokens, null);
	assert.equal(unknown.nearCompactionThreshold, null);
	assert.equal(unknown.observationSource, "unknown");
});

test("Phase C feedback sanitization collapses repeated observer scenario lines without dropping relevant defects", () => {
	const feedback = sanitizePodaDefectFeedback(
		[
			"protected evaluator exited 1",
			"observer scenario full failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
			"observer scenario unavailable failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
			"observer scenario not_mounted failed: candidate result not ok: Cannot find module '/workspace/dist/src/poda/observer/index.js'",
			"protected evaluator exited 1",
			"required file missing from candidate workspace: temperature.mjs",
		],
		2000,
	);
	assert.equal(feedback.length, 3);
	assert.ok(feedback.includes("- protected evaluator exited 1"));
	assert.ok(feedback.includes("- required file missing from candidate workspace: temperature.mjs"));
	const grouped = feedback.find((line) => line.includes("observer scenarios failed"));
	assert.ok(grouped);
	assert.match(grouped!, /observer scenarios failed \(3\): full, unavailable, not_mounted/);
	assert.match(grouped!, /Cannot find module '\/workspace\/dist\/src\/poda\/observer\/index\.js'/);
});

test("Phase B/E failed HTTP response keeps provider_error, upstream 400 evidence and conservative charge distinct from real usage", () => {
	const piError = piObservation({
		requestOrdinal: 1,
		responseId: null,
		stopReason: "error",
		rawStopReason: null,
		finishReason: null,
		errorPresent: true,
		errorHttpStatus: 502,
		usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: null },
	});
	const brokerFailure = brokerRecord({
		requestId: "brk-probe-1",
		status: "failed",
		reason: "provider_http_status: provider_status_400",
		httpStatus: 502,
		usageObserved: false,
		transport: {
			attempt: true,
			providerAttempted: true,
			phases: [
				{ phase: "provider_headers_received", atMs: 496, statusCode: 400 },
				{ phase: "provider_error_body_ignored", atMs: 496, bytes: 167 },
				{ phase: "transport_failed", atMs: 497, reason: "provider_http_status: provider_status_400" },
			],
			proxyConnectOk: true,
			tlsHandshakeOk: true,
			requestSent: true,
			responseHeadersReceived: true,
			firstByteReceived: false,
			usageObserved: false,
			streamingObserved: false,
			failurePhase: "provider_http_status",
		},
		observedIdentity: {
			provider: null,
			model: null,
			sessionId: "s1",
			executionId: "e1",
		},
		usage: { observed: false, simulated: false, gross: 11872, newTokens: 11872 },
		settlement: "conservative_reservation_charge",
		reasoning: {
			requestedEffort: "off",
			parameterSent: { present: true, field: "reasoning_effort", value: "off", fields: [{ field: "reasoning_effort", value: "off" }] },
			effectiveEffort: { status: "unknown", value: null, source: null },
			endpointAcceptance: "unknown",
			evidenceProvenance: "verified-helper-test-profile",
		},
	});
	const merged = mergePodaTurnRequestTelemetry({
		piObservations: [piError],
		brokerRecords: [brokerFailure],
		requestedEffort: "off",
		configuredMaxOutputTokensPerRequest: 8192,
		endpointAcceptance: "unknown",
	});
	assert.equal(merged.length, 1);
	const record = merged[0]!;
	assert.equal(record.termination, "provider_error");
	assert.equal(record.errorHttpStatus, 502);
	assert.equal(record.providerHttpStatus, 400);
	assert.equal(record.providerErrorBodyBytes, 167);
	assert.equal(record.reasoning.parameterSent.value, "off");
	assert.equal(record.reasoning.provenance.requested, "mission_reasoning_profile");
	assert.equal(record.reasoning.provenance.parameterSent, "broker_request_body_capture");
	assert.equal(record.reasoning.provenance.endpointAcceptance, "mission_profile_metadata_not_endpoint_verified");
	assert.equal(record.reasoning.provenance.effectiveEffort, null);
	assert.equal(record.usage.source, "unknown");
	assert.equal(record.usage.observedProviderUsage, false);
	assert.equal(record.usage.input, null);
	assert.equal(record.usage.output, null);
	assert.equal(record.usage.reasoning, null);
	assert.equal(record.usage.gross, null);
	assert.equal(record.usage.newTokens, null);
	assert.deepEqual(record.usage.conservativeReservationCharge, { gross: 11872, newTokens: 11872 });
	assert.match(String(record.usage.note), /not proof of zero consumption/);
});
