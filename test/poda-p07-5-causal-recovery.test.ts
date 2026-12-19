import test from "node:test";
import assert from "node:assert/strict";
import {
	createPodaSupervisedAttemptTracker,
	type PodaSupervisedAttemptSignal,
} from "../src/poda/p07-5-mission-runtime.js";
import {
	mergePodaTurnRequestTelemetry,
	type PodaPiRequestObservation,
} from "../src/poda/p07-5-request-telemetry.js";
import type { PodaBrokerAccountingRecord } from "../src/poda/p07-5-operational-broker.js";
import {
	createEmptyPodaCausalRecoveryLedger,
	finalizePodaCausalRecoveryLedger,
	recordPodaCausalAttempt,
} from "../src/poda/p07-5-causal-recovery-ledger.js";

function piObservation(
	overrides: Partial<PodaPiRequestObservation> = {},
): PodaPiRequestObservation {
	return {
		schemaVersion: 1,
		requestOrdinal: 1,
		responseId: "chatcmpl-r1",
		stopReason: "toolUse",
		rawStopReason: "tool_calls",
		finishReason: null,
		errorPresent: false,
		errorHttpStatus: null,
		publicTextPresent: false,
		publicTextBytes: 0,
		thinkingBlockPresent: false,
		usage: { input: 100, cached: 0, cacheWrite: 0, output: 20, reasoning: 0 },
		toolCalls: { emitted: 0, complete: 0, truncated: 0, executed: 0, rejected: 0 },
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
		requestId: "brk-r1",
		status: "completed",
		httpStatus: 200,
		maxTokens: { requested: 8192, effective: 8192, clamped: false, admitted: true },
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
		outputLimitRequest: { field: "max_completion_tokens", value: 8192 },
		usage: {
			input: 100,
			cached: 0,
			cacheWrite: null,
			output: 20,
			reasoning: 0,
			gross: 120,
			newTokens: 120,
			observed: true,
			simulated: false,
		},
		usageObserved: true,
		usageFieldPresence: {
			promptTokens: true,
			completionTokens: true,
			cachedTokens: true,
			cacheWriteTokens: false,
			reasoningTokens: true,
		},
		observedIdentity: {
			provider: "commandcode",
			model: "deepseek/deepseek-v4.1-flash",
			sessionId: "s1",
			executionId: "e1",
			responseId: "chatcmpl-r1",
		},
		transport: {
			attempt: true,
			providerAttempted: true,
			phases: [
				{ phase: "provider_headers_received", atMs: 10, statusCode: 200 },
				{ phase: "first_byte_received", atMs: 12 },
				{ phase: "provider_stream_end", atMs: 20 },
				{ phase: "stream_completed", atMs: 21 },
			],
			proxyConnectOk: true,
			tlsHandshakeOk: true,
			requestSent: true,
			responseHeadersReceived: true,
			firstByteReceived: true,
			usageObserved: true,
			streamingObserved: true,
			failurePhase: null,
		},
		...overrides,
	} as PodaBrokerAccountingRecord;
}

function signal(overrides: Partial<PodaSupervisedAttemptSignal> = {}): PodaSupervisedAttemptSignal {
	return {
		executorOk: true,
		verificationExecuted: true,
		verifiedPass: false,
		defectsCount: 2,
		defectNotes: ["defect-a", "defect-b"],
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-r1",
		maxOutputTokensPerRequest: 8192,
		lastAssistantStopReason: "toolUse",
		lastAssistantRawStopReason: "tool_calls",
		lastAssistantFinishReason: null,
		assistantVisibleTextBytes: 40,
		observedReasoningTokens: 0,
		observedOutputTokens: 20,
		toolCallEventsObserved: 0,
		configFingerprintSha256: "config-v1",
		...overrides,
	};
}

function merge(pi: PodaPiRequestObservation[], broker: PodaBrokerAccountingRecord[]) {
	return mergePodaTurnRequestTelemetry({
		piObservations: pi,
		brokerRecords: broker,
		requestedEffort: "off",
		configuredMaxOutputTokensPerRequest: 8192,
		endpointAcceptance: "supported",
	});
}

test("causal recovery scenario 1: truncated error without recovery becomes terminal immediate cause", () => {
	const truncatedPi = piObservation({
		requestOrdinal: 1,
		responseId: "chatcmpl-trunc",
		stopReason: "length",
		rawStopReason: "length",
		finishReason: "length",
		toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 },
		usage: { input: 100, cached: 0, cacheWrite: 0, output: 8192, reasoning: 0 },
	});
	const truncatedBroker = brokerRecord({
		requestId: "brk-trunc",
		observedIdentity: {
			provider: "commandcode",
			model: "deepseek/deepseek-v4.1-flash",
			sessionId: "s1",
			executionId: "e1",
			responseId: "chatcmpl-trunc",
		},
		usage: { input: 100, cached: 0, cacheWrite: null, output: 8192, reasoning: 0, gross: 8292, newTokens: 8292, observed: true, simulated: false },
	});
	const telemetry = merge([truncatedPi], [truncatedBroker]);
	assert.equal(telemetry[0]?.termination, "truncated_tool_call");
	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(
		signal({
			assistantVisibleTextBytes: 0,
			toolCallEventsObserved: 1,
			requestTelemetry: telemetry,
		}),
	);
	assert.equal(assessment.truncatedToolCallDetected, true);
	assert.equal(assessment.stopReason, "truncated_tool_call");
	let ledger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "unit-1",
		criterionRef: "criterion-1",
		promptSha256: "prompt-1",
		requestTelemetry: telemetry,
		assessment,
		verification: {
			executed: true,
			verifiedPass: false,
			defectsCount: 2,
			notes: ["defect-a", "defect-b"],
			evidenceRefs: ["verification:e1"],
		},
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-r1",
		at: "2026-12-16T00:00:01.000Z",
	});
	assert.equal(ledger.errors.length, 1);
	assert.equal(ledger.errors[0]?.status, "pending");
	assert.ok(ledger.events.some((event) => event.type === "error_observed"));
	assert.ok(ledger.events.some((event) => event.type === "error_status_changed"));
	ledger = finalizePodaCausalRecoveryLedger(ledger, {
		attempt: 1,
		stopReason: "truncated_tool_call",
		at: "2026-12-16T00:00:02.000Z",
	});
	const terminal = ledger.terminalConditions.at(-1)!;
	assert.equal(terminal.immediateCause.kind, "truncated_tool_call");
	assert.equal(terminal.immediateCause.errorId, ledger.errors[0]?.errorId);
	assert.equal(terminal.immediateCause.requestOrdinal, 1);
	assert.equal(terminal.immediateCause.brokerRequestId, "brk-trunc");
	assert.equal(terminal.partialRecoveryErrorIds.length, 0);
	assert.equal(terminal.verifiedRecoveryErrorIds.length, 0);
	assert.equal(ledger.errors[0]?.status, "terminal");
});

test("causal recovery scenario 2: truncation followed by partial progress is partial, not verified; an unrelated completed request alone does not recover it", () => {
	const telemetry = merge(
		[
			piObservation({
				requestOrdinal: 1,
				responseId: "chatcmpl-1",
				stopReason: "length",
				rawStopReason: "length",
				finishReason: "length",
				toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 },
				usage: { input: 100, cached: 0, cacheWrite: 0, output: 8192, reasoning: 0 },
			}),
			piObservation({
				requestOrdinal: 2,
				responseId: "chatcmpl-2",
				stopReason: "toolUse",
				rawStopReason: "tool_calls",
				toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 1, rejected: 0 },
				usage: { input: 150, cached: 100, cacheWrite: 0, output: 400, reasoning: 0 },
			}),
		],
		[
			brokerRecord({
				requestId: "brk-1",
				observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-1" },
				usage: { input: 100, cached: 0, cacheWrite: null, output: 8192, reasoning: 0, gross: 8292, newTokens: 8292, observed: true, simulated: false },
			}),
			brokerRecord({
				requestId: "brk-2",
				observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-2" },
				usage: { input: 150, cached: 100, cacheWrite: null, output: 400, reasoning: 0, gross: 550, newTokens: 450, observed: true, simulated: false },
			}),
		],
	);
	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(
		signal({
			changedFiles: ["src/poda/observer/observer-model.ts"],
			mutatingToolSuccesses: 1,
			workspaceStateSha256: "ws-r2",
			lastAssistantStopReason: "toolUse",
			toolCallEventsObserved: 1,
			requestTelemetry: telemetry,
		}),
	);
	assert.equal(assessment.verifiableProgress, true);
	assert.equal(assessment.truncatedToolCallDetected, true);
	assert.equal(assessment.stopReason, null);
	let ledger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "unit-1",
		criterionRef: "observer-model",
		promptSha256: "prompt-1",
		requestTelemetry: telemetry,
		assessment,
		verification: {
			executed: true,
			verifiedPass: false,
			defectsCount: 1,
			notes: ["defect-a"],
			evidenceRefs: ["verification:e1"],
		},
		changedFiles: ["src/poda/observer/observer-model.ts"],
		mutatingToolSuccesses: 1,
		workspaceStateSha256: "ws-r2",
		at: "2026-12-16T00:01:01.000Z",
	});
	const error = ledger.errors.find((entry) => entry.kind === "truncated_tool_call")!;
	assert.equal(error.status, "recovery_partial");
	assert.equal(error.linkedEvidence.mutatingToolSuccesses, 1);
	assert.deepEqual(error.linkedEvidence.changedFiles, ["src/poda/observer/observer-model.ts"]);
	assert.equal(error.linkedEvidence.workspaceStateSha256, "ws-r2");
	assert.equal(error.linkedEvidence.criterionVerified, null);
	assert.equal(ledger.errors.some((entry) => entry.status === "recovery_verified"), false);
	ledger = finalizePodaCausalRecoveryLedger(ledger, {
		attempt: 1,
		stopReason: "stopped",
		at: "2026-12-16T00:01:02.000Z",
	});
	assert.equal(ledger.terminalConditions.at(-1)?.partialRecoveryErrorIds.includes(error.errorId), true);
	assert.equal(ledger.terminalConditions.at(-1)?.verifiedRecoveryErrorIds.length, 0);

	// A later completed request with no mutating/content progress does not count as recovery.
	const successfulOnlyTelemetry = merge(
		[piObservation({ requestOrdinal: 1, responseId: "chatcmpl-1", stopReason: "length", rawStopReason: "length", finishReason: "length", toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 } })],
		[brokerRecord({ requestId: "brk-1", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-1" } })],
	);
	let noRecoveryLedger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "unit-1",
		criterionRef: "criterion-1",
		promptSha256: "prompt-1",
		requestTelemetry: successfulOnlyTelemetry,
		assessment: createPodaSupervisedAttemptTracker().evaluateAttempt(
			signal({ assistantVisibleTextBytes: 0, toolCallEventsObserved: 1, requestTelemetry: successfulOnlyTelemetry }),
		),
		verification: { executed: false, verifiedPass: null, defectsCount: null, notes: [], evidenceRefs: [] },
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-1",
		at: "2026-12-16T00:01:03.000Z",
	});
	const pendingError = noRecoveryLedger.errors[0]!;
	const successfulOnly = merge(
		[piObservation({ requestOrdinal: 2, responseId: "chatcmpl-2", stopReason: "stop", toolCalls: { emitted: 0, complete: 0, truncated: 0, executed: 0, rejected: 0 }, publicTextPresent: true, publicTextBytes: 10 })],
		[brokerRecord({ requestId: "brk-2", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-2" } })],
	);
	noRecoveryLedger = recordPodaCausalAttempt(noRecoveryLedger, {
		attempt: 2,
		workUnitId: "unit-1",
		criterionRef: "criterion-1",
		promptSha256: "prompt-2",
		requestTelemetry: successfulOnly,
		assessment: createPodaSupervisedAttemptTracker().evaluateAttempt(
			signal({ requestTelemetry: successfulOnly }),
		),
		verification: { executed: false, verifiedPass: null, defectsCount: null, notes: [], evidenceRefs: [] },
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-1",
		at: "2026-12-16T00:01:04.000Z",
	});
	assert.equal(
		noRecoveryLedger.errors.find((entry) => entry.errorId === pendingError.errorId)?.status,
		"pending",
	);
});

test("causal recovery scenario 3: verified recovery requires independent evidence for the corresponding criterion", () => {
	const truncatedTelemetry = merge(
		[piObservation({ requestOrdinal: 1, responseId: "chatcmpl-1", stopReason: "length", rawStopReason: "length", finishReason: "length", toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 } })],
		[brokerRecord({ requestId: "brk-1", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-1" } })],
	);
	const tracker1 = createPodaSupervisedAttemptTracker();
	const assessment1 = tracker1.evaluateAttempt(
		signal({ assistantVisibleTextBytes: 0, toolCallEventsObserved: 1, requestTelemetry: truncatedTelemetry }),
	);
	let ledger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "observer-model",
		criterionRef: "buildObserverView",
		promptSha256: "prompt-1",
		requestTelemetry: truncatedTelemetry,
		assessment: assessment1,
		verification: { executed: true, verifiedPass: false, defectsCount: 3, notes: ["defect-a"], evidenceRefs: ["verification:e1"] },
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-1",
		at: "2026-12-16T00:02:01.000Z",
	});
	const recoveryTelemetry = merge(
		[piObservation({ requestOrdinal: 1, responseId: "chatcmpl-2", stopReason: "toolUse", rawStopReason: "tool_calls", toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 1, rejected: 0 } })],
		[brokerRecord({ requestId: "brk-2", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "chatcmpl-2" } })],
	);
	const tracker2 = createPodaSupervisedAttemptTracker();
	const assessment2 = tracker2.evaluateAttempt(
		signal({
			changedFiles: ["src/poda/observer/observer-model.ts"],
			mutatingToolSuccesses: 1,
			verifiedPass: false,
			defectsCount: 1,
			defectNotes: ["remaining-criterion"],
			requestTelemetry: recoveryTelemetry,
			workspaceStateSha256: "ws-2",
		}),
	);
	ledger = recordPodaCausalAttempt(ledger, {
		attempt: 2,
		workUnitId: "observer-model",
		criterionRef: "buildObserverView",
		promptSha256: "prompt-2",
		requestTelemetry: recoveryTelemetry,
		assessment: assessment2,
		verification: {
			executed: true,
			verifiedPass: false,
			defectsCount: 1,
			notes: ["remaining-criterion"],
			evidenceRefs: ["verification:e2"],
			criterionResults: [
				{ criterion: "buildObserverView", passed: true, evidenceRefs: ["verification:criterion:buildObserverView"] },
			],
		},
		changedFiles: ["src/poda/observer/observer-model.ts"],
		mutatingToolSuccesses: 1,
		workspaceStateSha256: "ws-2",
		at: "2026-12-16T00:02:02.000Z",
	});
	const recovered = ledger.errors.find((entry) => entry.kind === "truncated_tool_call")!;
	assert.equal(recovered.status, "recovery_verified");
	assert.equal(recovered.linkedEvidence.criterionVerified, true);
	assert.deepEqual(recovered.linkedEvidence.independentEvidenceRefs, ["verification:criterion:buildObserverView"]);
	assert.deepEqual(recovered.linkedEvidence.changedFiles, ["src/poda/observer/observer-model.ts"]);

	// A different criterion pass does not verify this error.
	let mismatchLedger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "observer-model",
		criterionRef: "renderObserverHtml",
		promptSha256: "prompt-1",
		requestTelemetry: truncatedTelemetry,
		assessment: assessment1,
		verification: { executed: true, verifiedPass: false, defectsCount: 1, notes: ["defect"], evidenceRefs: ["verification:e1"] },
		changedFiles: [],
		mutatingToolSuccesses: 0,
		workspaceStateSha256: "ws-1",
		at: "2026-12-16T00:02:03.000Z",
	});
	mismatchLedger = recordPodaCausalAttempt(mismatchLedger, {
		attempt: 2,
		workUnitId: "observer-model",
		criterionRef: "renderObserverHtml",
		promptSha256: "prompt-2",
		requestTelemetry: recoveryTelemetry,
		assessment: assessment2,
		verification: {
			executed: true,
			verifiedPass: false,
			defectsCount: 1,
			notes: ["remaining"],
			evidenceRefs: ["verification:e2"],
			criterionResults: [{ criterion: "buildObserverView", passed: true, evidenceRefs: ["verification:other"] }],
		},
		changedFiles: ["src/poda/observer/observer-model.ts"],
		mutatingToolSuccesses: 1,
		workspaceStateSha256: "ws-2",
		at: "2026-12-16T00:02:04.000Z",
	});
	assert.equal(
		mismatchLedger.errors.find((entry) => entry.kind === "truncated_tool_call")?.status,
		"recovery_partial",
	);
});

test("telemetry scenario 5: early client close with observed usage and complete executed tool is classified by tool result, preserving broker accounting", () => {
	const pi = piObservation({
		requestOrdinal: 1,
		responseId: "d5d688ef7a45628cf7ecb802c7088745",
		stopReason: "toolUse",
		rawStopReason: "tool_calls",
		publicTextPresent: true,
		publicTextBytes: 39,
		toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 1, rejected: 0 },
		usage: { input: 11757, cached: 0, cacheWrite: 0, output: 759, reasoning: 0 },
	});
	const broker = brokerRecord({
		requestId: "brk-5c48d85e-6",
		status: "cancelled",
		httpStatus: 0,
		reason: null,
		interruptionReason: "client_close",
		maxTokens: { requested: 8192, effective: 8192, clamped: false, admitted: true },
		observedIdentity: {
			provider: "commandcode",
			model: "deepseek/deepseek-v4.1-flash",
			sessionId: "s1",
			executionId: "e1",
			responseId: "d5d688ef7a45628cf7ecb802c7088745",
		},
		usage: { input: 11757, cached: 0, cacheWrite: null, output: 759, reasoning: 0, gross: 12516, newTokens: 12516, observed: true, simulated: false },
		usageFieldPresence: {
			promptTokens: true,
			completionTokens: true,
			cachedTokens: true,
			cacheWriteTokens: false,
			reasoningTokens: true,
		},
		transport: {
			attempt: true,
			providerAttempted: true,
			phases: [
				{ phase: "broker_request_received", atMs: 1 },
				{ phase: "http_request_sent", atMs: 10 },
				{ phase: "provider_headers_received", atMs: 20, statusCode: 200 },
				{ phase: "first_byte_received", atMs: 21 },
				{ phase: "cancelled", atMs: 30, reason: "client_close" },
			],
			proxyConnectOk: true,
			tlsHandshakeOk: true,
			requestSent: true,
			responseHeadersReceived: true,
			firstByteReceived: true,
			usageObserved: true,
			streamingObserved: true,
			failurePhase: null,
		},
	});
	const merged = merge([pi], [broker]);
	assert.equal(merged.length, 1);
	const record = merged[0]!;
	assert.equal(record.brokerStatus, "cancelled");
	assert.equal(record.termination, "completed_with_tool_action");
	assert.equal(record.outcome.transportClose.cause, "client_close");
	assert.equal(record.outcome.transportClose.closedEarly, true);
	assert.equal(record.outcome.transportClose.usageObserved, true);
	assert.equal(record.outcome.generation.completed, true);
	assert.equal(record.outcome.generation.lengthTerminated, false);
	assert.equal(record.outcome.toolResult.completeToolObserved, true);
	assert.equal(record.outcome.toolResult.executedToolObserved, true);
	assert.equal(record.outcome.toolResult.clientClosedAfterCompleteTool, true);
	// Reconciled broker accounting values are unchanged.
	assert.equal(record.usage.input, 11757);
	assert.equal(record.usage.cached, 0);
	assert.equal(record.usage.output, 759);
	assert.equal(record.usage.gross, 12516);
	assert.equal(record.usage.newTokens, 12516);
	assert.equal(record.usage.cacheEvidence.cached, "observed_zero");

	const cancelledWithoutTool = merge(
		[piObservation({ requestOrdinal: 1, responseId: "r-cancel", stopReason: "aborted", toolCalls: { emitted: 0, complete: 0, truncated: 0, executed: 0, rejected: 0 } })],
		[brokerRecord({ requestId: "brk-cancel", status: "cancelled", httpStatus: 0, reason: "controller_cancel", interruptionReason: "controller_cancel", observedIdentity: { provider: null, model: null, sessionId: "s1", executionId: "e1", responseId: "r-cancel" } })],
	);
	assert.equal(cancelledWithoutTool[0]?.termination, "cancelled");
});

test("telemetry scenario 6: cache=0 observed is distinct from absent or unknown cache field", () => {
	const observedZero = merge(
		[piObservation({ requestOrdinal: 1, responseId: "r-zero", usage: { input: 100, cached: 0, cacheWrite: 0, output: 20, reasoning: 0 } })],
		[brokerRecord({ requestId: "brk-zero", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "r-zero" }, usage: { input: 100, cached: 0, cacheWrite: null, output: 20, reasoning: 0, gross: 120, newTokens: 120, observed: true, simulated: false }, usageFieldPresence: { promptTokens: true, completionTokens: true, cachedTokens: true, cacheWriteTokens: false, reasoningTokens: true } })],
	);
	assert.equal(observedZero[0]?.usage.cached, 0);
	assert.equal(observedZero[0]?.usage.cacheEvidence.cached, "observed_zero");
	assert.equal(observedZero[0]?.usage.cacheEvidence.providerFieldPresence.cached, true);

	const absentField = merge(
		[piObservation({ requestOrdinal: 1, responseId: "r-absent", usage: { input: 100, cached: 0, cacheWrite: 0, output: 20, reasoning: 0 } })],
		[brokerRecord({ requestId: "brk-absent", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "r-absent" }, usage: { input: 100, cached: 0, cacheWrite: null, output: 20, reasoning: 0, gross: 120, newTokens: 120, observed: true, simulated: false }, usageFieldPresence: { promptTokens: true, completionTokens: true, cachedTokens: false, cacheWriteTokens: false, reasoningTokens: true } })],
	);
	assert.equal(absentField[0]?.usage.cacheEvidence.cached, "field_absent_unknown");
	assert.match(String(absentField[0]?.usage.cacheEvidence.note), /not treated as observed zero/);

	const unknownField = merge(
		[piObservation({ requestOrdinal: 1, responseId: "r-unknown", usage: { input: 100, cached: 0, cacheWrite: 0, output: 20, reasoning: 0 } })],
		[brokerRecord({ requestId: "brk-unknown", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "r-unknown" }, usage: { input: 100, cached: 0, cacheWrite: null, output: 20, reasoning: 0, gross: 120, newTokens: 120, observed: true, simulated: false }, usageFieldPresence: undefined })],
	);
	assert.equal(unknownField[0]?.usage.cacheEvidence.cached, "unknown");

	const positiveCache = merge(
		[piObservation({ requestOrdinal: 1, responseId: "r-positive", usage: { input: 100, cached: 1408, cacheWrite: 0, output: 20, reasoning: 0 } })],
		[brokerRecord({ requestId: "brk-positive", observedIdentity: { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash", sessionId: "s1", executionId: "e1", responseId: "r-positive" }, usage: { input: 100, cached: 1408, cacheWrite: null, output: 20, reasoning: 0, gross: 120, newTokens: 120, observed: true, simulated: false }, usageFieldPresence: { promptTokens: true, completionTokens: true, cachedTokens: false, cacheWriteTokens: false, reasoningTokens: true } })],
	);
	assert.equal(positiveCache[0]?.usage.cacheEvidence.cached, "observed_positive");
});

test("causal recovery scenario 4 / R5 fixture: request 4 truncation is a partially recovered antecedent; request 7 budget rejection is the immediate terminal cause", () => {
	const R5_DEFECTS = [
		"protected evaluator exited 1",
		"required file missing from candidate workspace: src/poda/observer/index.ts",
		"required file missing from candidate workspace: src/poda/observer/observer-render.ts",
		"required file missing from candidate workspace: src/poda/observer/observer-html.ts",
		"required file missing from candidate workspace: test/poda-observer.test.ts",
		"observer scenario full failed",
		"observer scenario unavailable failed",
		"observer scenario not_mounted failed",
		"observer scenario unknown failed",
		"truncated tool call detected",
	];
	const piObservations: PodaPiRequestObservation[] = [
		piObservation({ requestOrdinal: 1, responseId: "chatcmpl-bfb4a0e74b9b6ea57075d778b52b0533", stopReason: "toolUse", rawStopReason: "tool_calls", publicTextPresent: true, publicTextBytes: 84, toolCalls: { emitted: 5, complete: 5, truncated: 0, executed: 5, rejected: 0 }, usage: { input: 1448, cached: 0, cacheWrite: 0, output: 188, reasoning: 0 } }),
		piObservation({ requestOrdinal: 2, responseId: "chatcmpl-0933021317203f1702e24b082e978207", stopReason: "toolUse", rawStopReason: "tool_calls", publicTextPresent: true, publicTextBytes: 80, toolCalls: { emitted: 2, complete: 2, truncated: 0, executed: 0, rejected: 2 }, usage: { input: 8851, cached: 1408, cacheWrite: 0, output: 111, reasoning: 0 } }),
		piObservation({ requestOrdinal: 3, responseId: "chatcmpl-dc70dcf99193489aff8c551f97b3f68b", stopReason: "toolUse", rawStopReason: "tool_calls", toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 0, rejected: 1 }, usage: { input: 198, cached: 10240, cacheWrite: 0, output: 36, reasoning: 0 } }),
		piObservation({ requestOrdinal: 4, responseId: "chatcmpl-31303d4d8aeefdca27dc5aac811a072a", stopReason: "length", rawStopReason: "length", finishReason: "length", publicTextPresent: true, publicTextBytes: 798, toolCalls: { emitted: 1, complete: 0, truncated: 1, executed: 0, rejected: 1 }, usage: { input: 128, cached: 10368, cacheWrite: 0, output: 8192, reasoning: 0 } }),
		piObservation({ requestOrdinal: 5, responseId: "chatcmpl-23bf288f6988816ec3982c9bac7fc2bf", stopReason: "toolUse", rawStopReason: "tool_calls", publicTextPresent: true, publicTextBytes: 133, toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 1, rejected: 0 }, usage: { input: 266, cached: 10496, cacheWrite: 0, output: 971, reasoning: 0 } }),
		piObservation({ requestOrdinal: 6, responseId: "d5d688ef7a45628cf7ecb802c7088745", stopReason: "toolUse", rawStopReason: "tool_calls", publicTextPresent: true, publicTextBytes: 39, toolCalls: { emitted: 1, complete: 1, truncated: 0, executed: 1, rejected: 0 }, usage: { input: 11757, cached: 0, cacheWrite: 0, output: 759, reasoning: 0 } }),
		piObservation({ requestOrdinal: 7, responseId: null, stopReason: "error", rawStopReason: null, finishReason: null, errorPresent: true, errorHttpStatus: 402, usage: { input: 0, cached: 0, cacheWrite: 0, output: 0, reasoning: 0 } }),
	];
	const baseIdentity = (responseId: string | null) => ({
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		sessionId: "s1",
		executionId: "e1",
		responseId,
	});
	const brokerRecords: PodaBrokerAccountingRecord[] = [
		brokerRecord({ requestId: "brk-e8288d07-1", bodyBytes: 5591, observedIdentity: baseIdentity("chatcmpl-bfb4a0e74b9b6ea57075d778b52b0533"), usage: { input: 1448, cached: 0, cacheWrite: null, output: 188, reasoning: 0, gross: 1636, newTokens: 1636, observed: true, simulated: false } }),
		brokerRecord({ requestId: "brk-2d5e707a-2", bodyBytes: 42398, observedIdentity: baseIdentity("chatcmpl-0933021317203f1702e24b082e978207"), usage: { input: 8851, cached: 1408, cacheWrite: null, output: 111, reasoning: 0, gross: 10370, newTokens: 8962, observed: true, simulated: false } }),
		brokerRecord({ requestId: "brk-b1757d7d-3", bodyBytes: 43167, observedIdentity: baseIdentity("chatcmpl-dc70dcf99193489aff8c551f97b3f68b"), usage: { input: 198, cached: 10240, cacheWrite: null, output: 36, reasoning: 0, gross: 10474, newTokens: 234, observed: true, simulated: false } }),
		brokerRecord({ requestId: "brk-2d45a15a-4", bodyBytes: 43455, observedIdentity: baseIdentity("chatcmpl-31303d4d8aeefdca27dc5aac811a072a"), usage: { input: 128, cached: 10368, cacheWrite: null, output: 8192, reasoning: 0, gross: 18688, newTokens: 8320, observed: true, simulated: false } }),
		brokerRecord({ requestId: "brk-72e49bd4-5", bodyBytes: 44652, observedIdentity: baseIdentity("chatcmpl-23bf288f6988816ec3982c9bac7fc2bf"), usage: { input: 266, cached: 10496, cacheWrite: null, output: 971, reasoning: 0, gross: 11733, newTokens: 1237, observed: true, simulated: false } }),
		brokerRecord({
			requestId: "brk-5c48d85e-6",
			bodyBytes: 49058,
			status: "cancelled",
			httpStatus: 0,
			reason: null,
			interruptionReason: "client_close",
			observedIdentity: baseIdentity("d5d688ef7a45628cf7ecb802c7088745"),
			usage: { input: 11757, cached: 0, cacheWrite: null, output: 759, reasoning: 0, gross: 12516, newTokens: 12516, observed: true, simulated: false },
			usageFieldPresence: undefined,
			transport: {
				attempt: true,
				providerAttempted: true,
				phases: [
					{ phase: "provider_headers_received", atMs: 10, statusCode: 200 },
					{ phase: "first_byte_received", atMs: 12 },
					{ phase: "cancelled", atMs: 20, reason: "client_close" },
				],
				proxyConnectOk: true,
				tlsHandshakeOk: true,
				requestSent: true,
				responseHeadersReceived: true,
				firstByteReceived: true,
				usageObserved: true,
				streamingObserved: true,
				failurePhase: null,
			},
		}),
		brokerRecord({
			requestId: "brk-6fb8210d-7",
			status: "rejected",
			reason: "budget_exceeded",
			httpStatus: 402,
			bodyBytes: 52145,
			maxTokens: { requested: 8192, effective: null, clamped: false, admitted: false },
			usage: undefined,
			usageObserved: false,
			usageFieldPresence: undefined,
			inputAdmission: {
				known: true,
				bytes: 52145,
				ceiling: 52209,
				templateOverheadTokens: 64,
				safetyMarginTokens: 128,
				verifiedUpperBound: false,
				policy: "no_verified_provider_tokenizer_bound; precautionary byte ceiling plus template overhead; not a guaranteed token upper bound",
			},
			remainingGrossForOutput: 282374,
			remainingNewForOutput: 47095,
			admissibleOutputGross: 282246,
			admissibleOutputNew: -5242,
			observedIdentity: baseIdentity(null),
			transport: null,
		}),
	];
	const telemetry = merge(piObservations, brokerRecords);
	assert.equal(telemetry.length, 7);
	assert.equal(telemetry[3]?.termination, "truncated_tool_call");
	assert.equal(telemetry[5]?.termination, "completed_with_tool_action");
	assert.equal(telemetry[5]?.outcome.transportClose.cause, "client_close");
	assert.equal(telemetry[5]?.usage.cacheEvidence.cached, "unknown");
	assert.equal(telemetry[6]?.termination, "budget_admission_rejected");
	assert.equal(telemetry[6]?.admission.bodyBytes, 52145);
	assert.equal(telemetry[6]?.admission.inputAdmission?.ceiling, 52209);
	assert.equal(telemetry[6]?.admission.remainingNewForOutput, 47095);
	assert.equal(telemetry[6]?.admission.admissibleOutputNew, -5242);
	assert.equal(telemetry[6]?.admission.reason, "budget_exceeded");
	assert.equal(telemetry[6]?.admission.decision, "rejected");
	const totalGross = telemetry.reduce((sum, record) => sum + (record.usage.gross ?? 0), 0);
	const totalNew = telemetry.reduce((sum, record) => sum + (record.usage.newTokens ?? 0), 0);
	assert.equal(totalGross, 65417);
	assert.equal(totalNew, 32905);

	const tracker = createPodaSupervisedAttemptTracker();
	const assessment = tracker.evaluateAttempt(
		signal({
			changedFiles: ["src/poda/observer/observer-model.ts"],
			mutatingToolSuccesses: 2,
			workspaceStateSha256: "ws-r5",
			lastAssistantStopReason: "error",
			lastAssistantRawStopReason: null,
			lastAssistantFinishReason: null,
			assistantVisibleTextBytes: 1134,
			toolCallEventsObserved: 11,
			defectsCount: R5_DEFECTS.length,
			defectNotes: R5_DEFECTS,
			requestTelemetry: telemetry,
		}),
	);
	assert.equal(assessment.truncatedToolCallDetected, true);
	assert.equal(assessment.budgetAdmissionRejected, true);
	assert.equal(assessment.verifiableProgress, true);
	assert.equal(assessment.stopReason, "budget_admission_rejected");

	let ledger = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		attempt: 1,
		workUnitId: "observer-model",
		criterionRef: "observer-model",
		promptSha256: "prompt-r5",
		requestTelemetry: telemetry,
		assessment,
		verification: {
			executed: true,
			verifiedPass: false,
			defectsCount: R5_DEFECTS.length,
			notes: R5_DEFECTS,
			evidenceRefs: ["verification:r5:stage-build", "verification:r5:evaluator"],
		},
		changedFiles: ["src/poda/observer/observer-model.ts"],
		mutatingToolSuccesses: 2,
		workspaceStateSha256: "ws-r5",
		at: "2026-12-16T00:04:01.000Z",
	});
	const req4 = ledger.errors.find((entry) => entry.errorId === "err-a1-r4-truncated_tool_call")!;
	const req7 = ledger.errors.find((entry) => entry.errorId === "err-a1-r7-budget_admission_rejected")!;
	assert.equal(req4.status, "recovery_partial");
	assert.equal(req4.reason, "truncated_tool_call");
	assert.equal(req4.linkedEvidence.mutatingToolSuccesses, 2);
	assert.deepEqual(req4.linkedEvidence.changedFiles, ["src/poda/observer/observer-model.ts"]);
	assert.equal(req7.status, "pending");
	ledger = finalizePodaCausalRecoveryLedger(ledger, {
		attempt: 1,
		stopReason: "budget_admission_rejected",
		at: "2026-12-16T00:04:02.000Z",
	});
	const terminal = ledger.terminalConditions.at(-1)!;
	assert.equal(terminal.immediateCause.kind, "budget_admission_rejected");
	assert.equal(terminal.immediateCause.errorId, req7.errorId);
	assert.equal(terminal.immediateCause.requestOrdinal, 7);
	assert.equal(terminal.immediateCause.brokerRequestId, "brk-6fb8210d-7");
	assert.equal(terminal.partialRecoveryErrorIds.includes(req4.errorId), true);
	assert.equal(terminal.contributingCauseErrorIds.includes(req4.errorId), true);
	assert.equal(terminal.contributingCauseErrorIds.includes(req7.errorId), false);
	assert.equal(terminal.verifiedRecoveryErrorIds.length, 0);
	assert.equal(terminal.historicalDefects.length, 1);
	assert.deepEqual(terminal.historicalDefects[0]?.notes, R5_DEFECTS);
	assert.equal(ledger.errors.find((entry) => entry.errorId === req7.errorId)?.status, "terminal");
	// All historical events remain in append-only order.
	assert.ok(ledger.events.some((event) => event.type === "error_observed" && (event.payload as { errorId?: string }).errorId === req4.errorId));
	assert.ok(ledger.events.some((event) => event.type === "error_status_changed" && (event.payload as { errorId?: string }).errorId === req4.errorId && (event.payload as { to?: string }).to === "recovery_partial"));
	assert.ok(ledger.events.some((event) => event.type === "error_status_changed" && (event.payload as { errorId?: string }).errorId === req7.errorId && (event.payload as { to?: string }).to === "terminal"));
	assert.equal(ledger.events.at(-1)?.type, "terminal_classified");
});

test("unit defects and refused tools are errors, and only the check of the unit closes a defect", () => {
	const base = {
		workUnitId: "observer-render",
		criterionRef: "renderObserverTerminal",
		promptSha256: "a".repeat(64),
		assessment: {
			processSuccess: true, functionalSuccess: false, verifiableProgress: true, effectiveContentChange: true, defectsChanged: false, defectsReduced: false,
			defectSignatureSha256: "b".repeat(64), workspaceStateSha256: null, generationLimitExhausted: false, truncatedToolCallDetected: false,
			budgetAdmissionRejected: false, terminationClasses: [], stagnationStreak: 0, stopReason: null,
		},
		verification: null,
		changedFiles: ["src/poda/observer/observer-render.ts"],
		mutatingToolSuccesses: 1,
		workspaceStateSha256: null,
		at: "2026-12-17T08:26:16.000Z",
	};
	const request = (ordinal: number, executed: number, refusals: readonly string[] = [], termination = "completed_with_tool_action") =>
		({
			requestOrdinal: ordinal,
			brokerRequestId: `brk-${ordinal}`,
			termination,
			toolCalls: {
				emitted: 1, complete: 1, truncated: 0, executed, rejected: refusals.length,
				...(refusals.length > 0 ? { refusals: refusals.map((error) => ({ toolName: "edit", path: "x.ts", error })) } : {}),
			},
		}) as never;
	const checked = (failures: readonly string[], workUnitId = base.workUnitId) => [{ workUnitId, criterionRef: null, failures }];
	const at = (state: ReturnType<typeof createEmptyPodaCausalRecoveryLedger>) => Object.fromEntries(state.errors.map((error) => [error.reason, error.status]));

	const first = recordPodaCausalAttempt(createEmptyPodaCausalRecoveryLedger(), {
		...base,
		attempt: 1,
		// A refusal counts too when the same request had public text.
		requestTelemetry: [request(1, 0, ["first"], "completed_with_public_text"), request(2, 1), request(3, 0, ["second"]), request(4, 0, ["third"])],
		workUnitChecks: checked(["type error", "missing text"]),
	});
	// A write after the first refusal is partial recovery. Another refused call after the second one is not.
	assert.deepEqual(at(first), { "edit x.ts: first": "recovery_partial", "edit x.ts: second": "pending", "edit x.ts: third": "pending", "type error": "pending", "missing text": "pending" });
	assert.deepEqual(first.errors.slice(0, 3).map((error) => error.requestOrdinal), [1, 3, 4]);

	// Progress alone, or a check of another unit, closes nothing.
	const unchecked = recordPodaCausalAttempt(first, { ...base, attempt: 2, requestTelemetry: [request(1, 1)] });
	assert.equal(at(unchecked)["type error"], "pending");
	const otherUnit = recordPodaCausalAttempt(unchecked, { ...base, workUnitId: "observer-html", criterionRef: "renderObserverHtml", attempt: 3, requestTelemetry: [], workUnitChecks: checked([], "observer-html") });
	assert.equal(at(otherUnit)["type error"], "pending");
	const second = recordPodaCausalAttempt(otherUnit, { ...base, attempt: 4, requestTelemetry: [request(1, 1)], workUnitChecks: checked(["missing text"]) });
	assert.deepEqual([at(second)["type error"], at(second)["missing text"]], ["recovery_verified", "pending"]);
	assert.equal(second.errors.filter((error) => error.kind === "work_unit_defect").length, 2, "the same defect is one error");
	// A defect that comes back is open again, and its history stays. A corrective turn
	// runs under another unit, and its check closes the defects of every unit it covers.
	const third = recordPodaCausalAttempt(second, { ...base, workUnitId: "observer-html", criterionRef: null, attempt: 5, requestTelemetry: [], workUnitChecks: [...checked(["type error"]), ...checked([], "observer-html")] });
	assert.deepEqual([at(third)["type error"], at(third)["missing text"]], ["pending", "recovery_verified"]);
	const terminal = finalizePodaCausalRecoveryLedger(third, { attempt: 5, stopReason: "work_unit_criteria_unmet", at: base.at }).terminalConditions.at(-1)!;
	// The open defect and the three refused calls contribute to the stop; the closed defect does not.
	assert.deepEqual(
		terminal.contributingCauseErrorIds.map((id) => id.replace(/-[0-9a-f]{10}$/, "")),
		["err-a1-r1-tool_call_refused-1", "err-a1-r3-tool_call_refused-1", "err-a1-r4-tool_call_refused-1", "err-unit-observer-render"],
	);
	assert.ok(third.events.length > second.events.length);
});
