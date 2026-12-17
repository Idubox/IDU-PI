/**
 * PODA v0.1 - per-request telemetry merge and classification.
 *
 * Pi produces one assistant message per provider request and the broker
 * records one accounting row per HTTP request. This module correlates both by
 * responseId (with an ordered fallback for rejected requests whose Pi error
 * message has no responseId), preserves every request independently, and
 * classifies terminal conditions without storing private reasoning text or
 * prompt bodies.
 */
import type { PodaBrokerAccountingRecord } from "./p07-5-operational-broker.js";
import {
	classifyPodaBrokerOutcome,
	type PodaBrokerOutcomeClass,
} from "./p07-5-preventive-pause.js";

export type PodaRequestTermination =
	| "completed_with_public_text"
	| "completed_with_tool_action"
	| "generation_limit_exhausted"
	| "truncated_tool_call"
	| "budget_admission_rejected"
	| "preventive_pause"
	| "provider_error"
	| "cancelled"
	| "unknown";

/** A complete tool call that Pi ran and that failed, such as an edit whose old text matches nothing. */
export interface PodaToolRefusal {
	readonly toolName: string;
	readonly path: string | null;
	readonly error: string;
}

export interface PodaPiRequestObservation {
	readonly schemaVersion: 1;
	readonly requestOrdinal: number;
	readonly responseId: string | null;
	readonly stopReason: string | null;
	readonly rawStopReason: string | null;
	readonly finishReason: string | null;
	readonly errorPresent: boolean;
	readonly errorHttpStatus: number | null;
	readonly publicTextPresent: boolean;
	readonly publicTextBytes: number;
	readonly thinkingBlockPresent: boolean;
	readonly usage: {
		readonly input: number | null;
		readonly cached: number | null;
		readonly cacheWrite: number | null;
		readonly output: number | null;
		readonly reasoning: number | null;
	};
	readonly toolCalls: {
		readonly emitted: number;
		readonly complete: number;
		readonly truncated: number;
		readonly executed: number;
		readonly rejected: number;
		readonly refusals?: readonly PodaToolRefusal[];
	};
	readonly observedThinkingLevel: string | null;
	readonly observedProviderThinkingLevel: string | null;
}

export interface PodaRequestTelemetry {
	readonly schemaVersion: 1;
	readonly requestOrdinal: number;
	readonly brokerRequestId: string | null;
	readonly brokerStatus: string | null;
	readonly brokerReason: string | null;
	/** Broker-side class of the request; `unknown` without a broker record. */
	readonly outcomeClass: PodaBrokerOutcomeClass;
	readonly preventivePause: PodaBrokerAccountingRecord["preventivePause"] | null;
	readonly responseId: string | null;
	readonly stopReason: string | null;
	readonly rawStopReason: string | null;
	readonly finishReason: string | null;
	readonly errorPresent: boolean;
	readonly errorHttpStatus: number | null;
	/** Upstream provider HTTP status when recorded by broker transport evidence (distinct from broker/Pi error status). */
	readonly providerHttpStatus: number | null;
	/** Bytes reported for an ignored/unpersisted provider error body, or `null` when not reported. */
	readonly providerErrorBodyBytes: number | null;
	readonly outputLimit: {
		readonly requested: number | null;
		readonly effective: number | null;
		readonly clamped: boolean | null;
		readonly admitted: boolean | null;
	};
	readonly reasoning: {
		readonly requestedEffort: string | null;
		readonly parameterSent: {
			readonly present: boolean | null;
			readonly field: string | null;
			readonly value: string | null;
			readonly allFields: readonly { readonly field: string; readonly value: string }[];
		};
		readonly effectiveEffort: {
			readonly status: "observed" | "unknown";
			readonly value: string | null;
			readonly source: string | null;
		};
		readonly endpointAcceptance: string | null;
		readonly provenance: {
			readonly requested: "mission_reasoning_profile";
			readonly parameterSent: "broker_request_body_capture" | null;
			readonly endpointAcceptance: string | null;
			readonly effectiveEffort: "pi_assistant_message_providerThinkingLevel" | null;
			readonly profileSource: string | null;
		};
	};
	readonly usage: {
		readonly source: "pi_message_usage" | "broker_accounting_fallback" | "unknown";
		readonly inputSemantics:
			| "pi_additive_exclusive_cache"
			| "provider_prompt_tokens_inclusive_cache"
			| "mixed_or_unknown";
		readonly input: number | null;
		readonly cached: number | null;
		readonly cacheWrite: number | null;
		readonly output: number | null;
		readonly reasoning: number | null;
		readonly gross: number | null;
		readonly newTokens: number | null;
		readonly observedProviderUsage: boolean | null;
		readonly conservativeReservationCharge: {
			readonly gross: number;
			readonly newTokens: number;
		} | null;
		readonly note: string | null;
		readonly cacheEvidence: {
			readonly cached:
				| "observed_zero"
				| "observed_positive"
				| "field_absent_unknown"
				| "unknown";
			readonly cacheWrite:
				| "observed_zero"
				| "observed_positive"
				| "field_absent_unknown"
				| "unknown";
			readonly providerFieldPresence: {
				readonly cached: boolean | null;
				readonly cacheWrite: boolean | null;
			};
			readonly note: string | null;
		};
	};
	readonly admission: {
		readonly bodyBytes: number | null;
		readonly inputAdmission: {
			readonly known: boolean | null;
			readonly bytes: number | null;
			readonly ceiling: number | null;
			readonly templateOverheadTokens: number | null;
			readonly safetyMarginTokens: number | null;
			readonly verifiedUpperBound: boolean | null;
			readonly policy: string | null;
		} | null;
		readonly reservation: {
			readonly gross: number;
			readonly newTokens: number;
		} | null;
		readonly remainingGrossForOutput: number | null;
		readonly remainingNewForOutput: number | null;
		readonly admissibleOutputGross: number | null;
		readonly admissibleOutputNew: number | null;
		readonly requestedOutputTokens: number | null;
		readonly effectiveOutputTokens: number | null;
		readonly clamped: boolean | null;
		readonly decision: "admitted" | "paused" | "rejected" | "unknown";
		readonly reason: string | null;
	};
	readonly outcome: {
		readonly transportClose: {
			readonly brokerStatus: string | null;
			readonly closedEarly: boolean | null;
			readonly cause:
				| "provider_stream_end"
				| "client_close"
				| "budget_rejected"
				| "preventive_pause"
				| "provider_failure"
				| "none"
				| "unknown";
			readonly reason: string | null;
			readonly usageObserved: boolean | null;
		};
		readonly generation: {
			readonly stopReason: string | null;
			readonly rawStopReason: string | null;
			readonly finishReason: string | null;
			readonly lengthTerminated: boolean | null;
			readonly completed: boolean | null;
		};
		readonly toolResult: {
			readonly emitted: number | null;
			readonly complete: number | null;
			readonly truncated: number | null;
			readonly executed: number | null;
			readonly rejected: number | null;
			readonly completeToolObserved: boolean;
			readonly executedToolObserved: boolean;
			readonly clientClosedAfterCompleteTool: boolean;
		};
	};
	readonly publicTextPresent: boolean | null;
	readonly publicTextBytes: number | null;
	readonly thinkingBlockPresent: boolean | null;
	readonly toolCalls: {
		readonly emitted: number | null;
		readonly complete: number | null;
		readonly truncated: number | null;
		readonly executed: number | null;
		readonly rejected: number | null;
		/** Why Pi refused each complete call of this request. */
		readonly refusals?: readonly PodaToolRefusal[];
	};
	readonly observedThinkingLevel: string | null;
	readonly observedProviderThinkingLevel: string | null;
	readonly budgetAdmissionRejected: boolean;
	readonly budgetRejectionReason: string | null;
	readonly termination: PodaRequestTermination;
}

function numberOrNull(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function sanitizeShortText(value: unknown, maxLength = 64): string | null {
	if (value === undefined || value === null) return null;
	const text = (typeof value === "string" ? value : JSON.stringify(value))
		.replace(/[\u0000-\u001f\u007f]+/g, " ")
		.trim()
		.slice(0, maxLength);
	return text.length > 0 ? text : null;
}

function extractWireParameter(record: PodaBrokerAccountingRecord | null): PodaRequestTelemetry["reasoning"]["parameterSent"] {
	const raw = record?.reasoning as Record<string, unknown> | undefined;
	const parameter = raw?.parameterSent as Record<string, unknown> | undefined;
	const allFieldsRaw = parameter?.fields;
	const allFields = Array.isArray(allFieldsRaw)
		? allFieldsRaw
				.map((entry) => {
					const field = sanitizeShortText((entry as Record<string, unknown>)?.field, 64);
					const value = sanitizeShortText((entry as Record<string, unknown>)?.value, 64);
					return field && value !== null ? { field, value } : null;
				})
				.filter((entry): entry is { field: string; value: string } => entry !== null)
		: [];
	const present =
		typeof parameter?.present === "boolean"
			? parameter.present
			: allFields.length > 0
				? true
				: record
					? null
					: null;
	const field =
		sanitizeShortText(parameter?.field, 64) ??
		allFields[0]?.field ??
		null;
	const value =
		sanitizeShortText(parameter?.value, 64) ??
		allFields[0]?.value ??
		null;
	return {
		present,
		field,
		value,
		allFields,
	};
}

function brokerUsageFieldPresence(broker: PodaBrokerAccountingRecord | null): {
	readonly cached: boolean | null;
	readonly cacheWrite: boolean | null;
} {
	const raw = (broker as Record<string, unknown> | null)?.usageFieldPresence as
		| Record<string, unknown>
		| undefined;
	return {
		cached: typeof raw?.cachedTokens === "boolean" ? raw.cachedTokens : null,
		cacheWrite: typeof raw?.cacheWriteTokens === "boolean" ? raw.cacheWriteTokens : null,
	};
}

function classifyCacheEvidence(
	value: number | null,
	fieldPresent: boolean | null,
): "observed_zero" | "observed_positive" | "field_absent_unknown" | "unknown" {
	if (value !== null && value > 0) return "observed_positive";
	if (fieldPresent === false) return "field_absent_unknown";
	if (value === 0 && fieldPresent === true) return "observed_zero";
	return "unknown";
}

function buildAdmissionEvidence(
	broker: PodaBrokerAccountingRecord | null,
	brokerStatus: string | null,
	budgetAdmissionRejected: boolean,
	brokerReason: string | null,
): PodaRequestTelemetry["admission"] {
	if (!broker) {
		return Object.freeze({
			bodyBytes: null,
			inputAdmission: null,
			reservation: null,
			remainingGrossForOutput: null,
			remainingNewForOutput: null,
			admissibleOutputGross: null,
			admissibleOutputNew: null,
			requestedOutputTokens: null,
			effectiveOutputTokens: null,
			clamped: null,
			decision: "unknown" as const,
			reason: null,
		});
	}
	const raw = broker as Record<string, unknown>;
	const rawAdmission = raw.inputAdmission as Record<string, unknown> | undefined;
	const rawReservation = raw.reservation as Record<string, unknown> | undefined;
	const reservationGross = numberOrNull(rawReservation?.gross);
	const reservationNew = numberOrNull(rawReservation?.newTokens);
	const maxTokens = raw.maxTokens as Record<string, unknown> | undefined;
	return Object.freeze({
		bodyBytes: numberOrNull(raw.bodyBytes) ?? numberOrNull(rawAdmission?.bytes),
		inputAdmission: rawAdmission
			? Object.freeze({
					known: typeof rawAdmission.known === "boolean" ? rawAdmission.known : null,
					bytes: numberOrNull(rawAdmission.bytes),
					ceiling: numberOrNull(rawAdmission.ceiling),
					templateOverheadTokens: numberOrNull(rawAdmission.templateOverheadTokens),
					safetyMarginTokens: numberOrNull(rawAdmission.safetyMarginTokens),
					verifiedUpperBound:
						typeof rawAdmission.verifiedUpperBound === "boolean"
							? rawAdmission.verifiedUpperBound
							: null,
					policy: sanitizeShortText(rawAdmission.policy, 160),
				})
			: null,
		reservation:
			reservationGross !== null && reservationNew !== null
				? Object.freeze({ gross: reservationGross, newTokens: reservationNew })
				: null,
		remainingGrossForOutput: numberOrNull(raw.remainingGrossForOutput),
		remainingNewForOutput: numberOrNull(raw.remainingNewForOutput),
		admissibleOutputGross: numberOrNull(raw.admissibleOutputGross),
		admissibleOutputNew: numberOrNull(raw.admissibleOutputNew),
		requestedOutputTokens: numberOrNull(maxTokens?.requested),
		effectiveOutputTokens: numberOrNull(maxTokens?.effective),
		clamped: typeof maxTokens?.clamped === "boolean" ? maxTokens.clamped : null,
		decision:
			brokerStatus === "rejected"
				? ("rejected" as const)
				: brokerStatus === "paused"
				? ("paused" as const)
				: brokerStatus === "completed" || brokerStatus === "failed" || brokerStatus === "cancelled"
					? ("admitted" as const)
					: ("unknown" as const),
		reason: budgetAdmissionRejected
			? sanitizeShortText(brokerReason, 120) ?? "budget_admission_rejected"
			: sanitizeShortText(brokerReason, 120),
	});
}

function buildMergedRequest(params: {
	readonly ordinal: number;
	readonly pi: PodaPiRequestObservation | null;
	readonly broker: PodaBrokerAccountingRecord | null;
	readonly requestedEffort: string | null;
	readonly configuredMaxOutputTokensPerRequest: number | null;
	readonly endpointAcceptance: string | null;
}): PodaRequestTelemetry {
	const { pi, broker } = params;
	const brokerReasoning = broker?.reasoning as Record<string, unknown> | undefined;
	const requestedEffort =
		sanitizeShortText(brokerReasoning?.requestedEffort, 64) ??
		params.requestedEffort;
	const parameterSent = extractWireParameter(broker);
	const piEffectiveValue =
		pi && typeof pi.observedProviderThinkingLevel === "string" && pi.observedProviderThinkingLevel.length > 0
			? pi.observedProviderThinkingLevel
			: null;
	const effectiveEffort =
		piEffectiveValue !== null
			? {
					status: "observed" as const,
					value: piEffectiveValue,
					source: "pi_assistant_message_providerThinkingLevel",
				}
			: {
					status: "unknown" as const,
					value: null,
					source: null,
				};
	const brokerMax = broker?.maxTokens as Record<string, unknown> | undefined;
	const brokerStatus = typeof broker?.status === "string" ? broker.status : null;
	const brokerReason = typeof broker?.reason === "string" ? broker.reason : null;
	const budgetAdmissionRejected =
		brokerStatus === "rejected" &&
		(brokerReason === "budget_exceeded" ||
			brokerReason === "admission_input_bound_unknown" ||
			brokerReason === "input_admission_bound_unknown");
	const maxRequested = broker
		? numberOrNull(brokerMax?.requested)
		: params.configuredMaxOutputTokensPerRequest;
	const maxEffective = broker ? numberOrNull(brokerMax?.effective) : null;
	const maxClamped = typeof brokerMax?.clamped === "boolean" ? brokerMax.clamped : null;
	const maxAdmitted = broker
		? brokerStatus === "rejected" || brokerStatus === "paused"
			? false
			: brokerStatus === "completed" || brokerStatus === "failed" || brokerStatus === "cancelled"
				? true
				: null
		: null;
	const piUsage = pi?.usage;
	const brokerUsage = broker?.usage as Record<string, unknown> | undefined;
	const piFailed =
		pi !== null &&
		(pi.errorPresent || pi.stopReason === "error" || pi.stopReason === "aborted");
	const piUsableUsage =
		piUsage !== null &&
		piUsage !== undefined &&
		!piFailed &&
		[piUsage.input, piUsage.cached, piUsage.cacheWrite, piUsage.output, piUsage.reasoning].some(
			(value) => value !== null && value !== undefined,
		);
	const brokerUsageObserved =
		broker !== null &&
		(broker.usageObserved === true || brokerUsage?.observed === true);
	const usePiUsage =
		piUsableUsage &&
		(broker === null ||
			brokerUsageObserved ||
			brokerStatus === "completed");
	const useBrokerObservedUsage =
		!usePiUsage &&
		brokerUsageObserved &&
		brokerUsage !== undefined;
	const unobservedFailureUsage =
		!usePiUsage &&
		!useBrokerObservedUsage &&
		brokerStatus !== "paused" &&
		(brokerStatus === "failed" ||
			brokerStatus === "cancelled" ||
			piFailed ||
			(broker === null && piFailed));
	const input = usePiUsage
		? piUsage!.input
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.input)
			: null;
	const cached = usePiUsage
		? piUsage!.cached
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.cached)
			: null;
	const cacheWrite = usePiUsage
		? piUsage!.cacheWrite
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.cacheWrite)
			: null;
	const output = usePiUsage
		? piUsage!.output
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.output)
			: null;
	const reasoning = usePiUsage
		? piUsage!.reasoning
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.reasoning)
			: null;
	const piGross =
		usePiUsage &&
		input !== null &&
		cached !== null &&
		cacheWrite !== null &&
		output !== null
			? input + cached + cacheWrite + output
			: null;
	const piNew =
		usePiUsage && input !== null && cacheWrite !== null && output !== null
			? input + cacheWrite + output
			: null;
	const gross = usePiUsage
		? piGross
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.gross)
			: null;
	const newTokens = usePiUsage
		? piNew
		: useBrokerObservedUsage
			? numberOrNull(brokerUsage?.newTokens)
			: null;
	const observedProviderUsage = usePiUsage || useBrokerObservedUsage
		? true
		: unobservedFailureUsage
			? false
			: null;
	const conservativeGross = numberOrNull(brokerUsage?.gross);
	const conservativeNew = numberOrNull(brokerUsage?.newTokens);
	const conservativeReservationCharge =
		observedProviderUsage === false &&
		conservativeGross !== null &&
		conservativeNew !== null &&
		(conservativeGross > 0 || conservativeNew > 0)
			? { gross: conservativeGross, newTokens: conservativeNew }
			: null;
	const usageNote =
		observedProviderUsage === false
			? "provider usage unobserved; any ledger gross/new tokens are a conservative reservation charge, not confirmed real consumption; Pi error usage=0 is not proof of zero consumption"
			: null;
	const publicTextPresent = pi ? pi.publicTextPresent : null;
	const publicTextBytes = pi ? pi.publicTextBytes : null;
	const toolCalls = pi
		? { ...pi.toolCalls }
		: { emitted: null, complete: null, truncated: null, executed: null, rejected: null };
	const errorPresent =
		pi !== null
			? pi.errorPresent
			: brokerStatus === "failed" || brokerStatus === "rejected";
	const errorHttpStatus =
		pi?.errorHttpStatus ??
		(typeof broker?.httpStatus === "number" && broker?.status !== "completed"
			? broker.httpStatus
			: null);
	const transport = broker?.transport as
		| { readonly phases?: readonly Record<string, unknown>[] }
		| null
		| undefined;
	const transportPhases = Array.isArray(transport?.phases) ? transport!.phases! : [];
	const providerHeadersPhase = transportPhases.find(
		(phase) => phase.phase === "provider_headers_received",
	);
	const providerErrorBodyPhase = transportPhases.find(
		(phase) => phase.phase === "provider_error_body_ignored",
	);
	const providerStatusFromReason = /provider_status_(\d{3})/.exec(brokerReason ?? "");
	const providerHttpStatus =
		numberOrNull(providerHeadersPhase?.statusCode) ??
		(providerStatusFromReason ? Number(providerStatusFromReason[1]) : null);
	const providerErrorBodyBytes = numberOrNull(providerErrorBodyPhase?.bytes);
	const provenanceProfileSource =
		sanitizeShortText(brokerReasoning?.evidenceProvenance, 200) ??
		sanitizeShortText(brokerReasoning?.acceptanceSource, 200);
	const stopReason = pi?.stopReason ?? null;
	const rawStopReason = pi?.rawStopReason ?? null;
	const finishReason = pi?.finishReason ?? null;
	const termination = classifyPodaRequestTermination({
		brokerStatus,
		brokerReason,
		budgetAdmissionRejected,
		stopReason,
		rawStopReason,
		finishReason,
		publicTextPresent,
		publicTextBytes,
		toolCalls,
		errorPresent,
		observedUsage: observedProviderUsage === true,
	});
	const fieldPresence = brokerUsageFieldPresence(broker);
	const cacheEvidence: PodaRequestTelemetry["usage"]["cacheEvidence"] = Object.freeze({
		cached: classifyCacheEvidence(cached, fieldPresence.cached),
		cacheWrite: classifyCacheEvidence(cacheWrite, fieldPresence.cacheWrite),
		providerFieldPresence: Object.freeze({
			cached: fieldPresence.cached,
			cacheWrite: fieldPresence.cacheWrite,
		}),
		note:
			classifyCacheEvidence(cached, fieldPresence.cached) === "field_absent_unknown" ||
			classifyCacheEvidence(cached, fieldPresence.cached) === "unknown"
				? "cached=0 is not treated as observed zero unless provider field-presence evidence confirms the cached-token field was present"
				: null,
	});
	const transportPhaseNames = transportPhases.map((phase) =>
		typeof phase.phase === "string" ? phase.phase : "",
	);
	const cancelledPhase = transportPhases.find((phase) => phase.phase === "cancelled");
	const interruptionReason =
		typeof broker?.interruptionReason === "string" ? broker.interruptionReason : null;
	const providerStreamEndObserved = transportPhaseNames.includes("provider_stream_end");
	let transportCause: PodaRequestTelemetry["outcome"]["transportClose"]["cause"] = "unknown";
	let closedEarly: boolean | null = null;
	if (!broker) {
		transportCause = "none";
		closedEarly = null;
	} else if (brokerStatus === "rejected") {
		transportCause = budgetAdmissionRejected ? "budget_rejected" : "unknown";
		closedEarly = false;
	} else if (brokerStatus === "paused") {
		transportCause = "preventive_pause";
		closedEarly = false;
	} else if (brokerStatus === "failed") {
		transportCause = "provider_failure";
		closedEarly = false;
	} else if (brokerStatus === "cancelled") {
		const cancelReason =
			interruptionReason ??
			(typeof cancelledPhase?.reason === "string" ? cancelledPhase.reason : null);
		transportCause = cancelReason === "client_close" ? "client_close" : "unknown";
		closedEarly = true;
	} else if (brokerStatus === "completed") {
		transportCause = providerStreamEndObserved ? "provider_stream_end" : "unknown";
		closedEarly = false;
	}
	const lengthTerminated =
		stopReason !== null || rawStopReason !== null || finishReason !== null
			? [stopReason, rawStopReason, finishReason].some((value) => value === "length")
			: null;
	const generationCompleted =
		stopReason === null && rawStopReason === null && finishReason === null
			? null
			: lengthTerminated === true ||
					stopReason === "error" ||
					stopReason === "aborted" ||
					finishReason === "length"
				? false
				: ["toolUse", "tool_calls", "stop", "end_turn"].includes(stopReason ?? "") ||
						["stop", "tool_calls", "end_turn"].includes(finishReason ?? "")
					? true
					: null;
	const completeToolObserved = (toolCalls.complete ?? 0) > 0;
	const executedToolObserved = (toolCalls.executed ?? 0) > 0;
	const outcome: PodaRequestTelemetry["outcome"] = Object.freeze({
		transportClose: Object.freeze({
			brokerStatus,
			closedEarly,
			cause: transportCause,
			reason: sanitizeShortText(
				interruptionReason ??
					(typeof cancelledPhase?.reason === "string" ? cancelledPhase.reason : null) ??
					brokerReason,
				120,
			),
			usageObserved: observedProviderUsage,
		}),
		generation: Object.freeze({
			stopReason,
			rawStopReason,
			finishReason,
			lengthTerminated,
			completed: generationCompleted,
		}),
		toolResult: Object.freeze({
			emitted: toolCalls.emitted,
			complete: toolCalls.complete,
			truncated: toolCalls.truncated,
			executed: toolCalls.executed,
			rejected: toolCalls.rejected,
			completeToolObserved,
			executedToolObserved,
			clientClosedAfterCompleteTool:
				transportCause === "client_close" &&
				observedProviderUsage === true &&
				completeToolObserved &&
				executedToolObserved &&
				(toolCalls.truncated ?? 0) === 0,
		}),
	});
	const admission = buildAdmissionEvidence(
		broker,
		brokerStatus,
		budgetAdmissionRejected,
		brokerReason,
	);
	const usageSource: PodaRequestTelemetry["usage"]["source"] = usePiUsage
		? "pi_message_usage"
		: useBrokerObservedUsage
			? "broker_accounting_fallback"
			: "unknown";
	const inputSemantics: PodaRequestTelemetry["usage"]["inputSemantics"] = usePiUsage
		? "pi_additive_exclusive_cache"
		: useBrokerObservedUsage
			? "provider_prompt_tokens_inclusive_cache"
			: "mixed_or_unknown";
	const resolvedEndpointAcceptance =
		sanitizeShortText(brokerReasoning?.endpointAcceptance, 64) ??
		params.endpointAcceptance;
	const reasoningProvenance: PodaRequestTelemetry["reasoning"]["provenance"] = {
		requested: "mission_reasoning_profile",
		parameterSent: broker ? "broker_request_body_capture" : null,
		endpointAcceptance:
			broker && brokerReasoning
				? resolvedEndpointAcceptance === "supported"
					? "probe_002_preserved_evidence_manifest_http_200_acceptance_off_only"
					: "mission_profile_metadata_not_endpoint_verified"
				: null,
		effectiveEffort:
			piEffectiveValue !== null ? "pi_assistant_message_providerThinkingLevel" : null,
		profileSource: provenanceProfileSource,
	};
	return Object.freeze({
		schemaVersion: 1 as const,
		requestOrdinal: params.ordinal,
		brokerRequestId:
			typeof broker?.requestId === "string" ? broker.requestId : null,
		brokerStatus,
		brokerReason,
		outcomeClass: broker ? classifyPodaBrokerOutcome(broker) : "unknown",
		preventivePause: broker?.preventivePause ?? null,
		responseId:
			pi?.responseId ??
			(typeof broker?.observedIdentity?.responseId === "string"
				? broker.observedIdentity.responseId
				: null),
		stopReason,
		rawStopReason,
		finishReason,
		errorPresent,
		errorHttpStatus,
		providerHttpStatus,
		providerErrorBodyBytes,
		outputLimit: {
			requested: maxRequested,
			effective: maxEffective,
			clamped: maxClamped,
			admitted: maxAdmitted,
		},
		reasoning: {
			requestedEffort,
			parameterSent,
			effectiveEffort,
			endpointAcceptance: resolvedEndpointAcceptance,
			provenance: reasoningProvenance,
		},
		usage: {
			source: usageSource,
			inputSemantics,
			input,
			cached,
			cacheWrite,
			output,
			reasoning,
			gross,
			newTokens,
			observedProviderUsage,
			conservativeReservationCharge,
			note: usageNote,
			cacheEvidence,
		},
		admission,
		outcome,
		publicTextPresent,
		publicTextBytes,
		thinkingBlockPresent: pi ? pi.thinkingBlockPresent : null,
		toolCalls,
		observedThinkingLevel: pi?.observedThinkingLevel ?? null,
		observedProviderThinkingLevel: pi?.observedProviderThinkingLevel ?? null,
		budgetAdmissionRejected,
		budgetRejectionReason: budgetAdmissionRejected ? brokerReason : null,
		termination,
	});
}

export function classifyPodaRequestTermination(input: {
	readonly brokerStatus?: string | null;
	readonly brokerReason?: string | null;
	readonly budgetAdmissionRejected?: boolean;
	readonly stopReason?: string | null;
	readonly rawStopReason?: string | null;
	readonly finishReason?: string | null;
	readonly publicTextPresent?: boolean | null;
	readonly publicTextBytes?: number | null;
	readonly toolCalls?: {
		readonly emitted: number | null;
		readonly complete: number | null;
		readonly truncated: number | null;
		readonly executed: number | null;
		readonly rejected: number | null;
	} | null;
	readonly errorPresent?: boolean;
	readonly observedUsage?: boolean;
}): PodaRequestTermination {
	const budgetRejected =
		input.budgetAdmissionRejected === true ||
		(input.brokerStatus === "rejected" &&
			(input.brokerReason === "budget_exceeded" ||
				input.brokerReason === "admission_input_bound_unknown" ||
				input.brokerReason === "input_admission_bound_unknown"));
	if (budgetRejected) return "budget_admission_rejected";
	if (input.brokerStatus === "paused") return "preventive_pause";
	const lengthTerminated = [
		input.stopReason,
		input.rawStopReason,
		input.finishReason,
	].some((value) => value === "length");
	const truncated = input.toolCalls?.truncated ?? 0;
	const emitted = input.toolCalls?.emitted ?? 0;
	const executed = input.toolCalls?.executed ?? 0;
	const hasVisibleText =
		input.publicTextPresent === true || (input.publicTextBytes ?? 0) > 0;
	if (lengthTerminated) {
		if (truncated > 0 || emitted > 0) return "truncated_tool_call";
		if (!hasVisibleText && executed === 0) return "generation_limit_exhausted";
	}
	if (truncated > 0) return "truncated_tool_call";
	if (
		input.brokerStatus === "failed" ||
		input.stopReason === "error" ||
		input.errorPresent === true
	) {
		return "provider_error";
	}
	if (input.brokerStatus === "cancelled" || input.stopReason === "aborted") {
		const completeToolObserved = (input.toolCalls?.complete ?? 0) > 0;
		const executedToolObserved = (input.toolCalls?.executed ?? 0) > 0;
		if (
			input.brokerStatus === "cancelled" &&
			input.stopReason === "toolUse" &&
			input.observedUsage === true &&
			completeToolObserved &&
			executedToolObserved &&
			truncated === 0
		) {
			// The transport closed after the provider stream already delivered usage
			// and Pi received and executed a complete tool call. Preserve the broker
			// accounting status, but classify the request outcome by its completed
			// tool action instead of reporting a generic cancellation.
			return "completed_with_tool_action";
		}
		return "cancelled";
	}
	if (hasVisibleText) return "completed_with_public_text";
	if (emitted > 0 || executed > 0) return "completed_with_tool_action";
	return "unknown";
}

export function mergePodaTurnRequestTelemetry(params: {
	readonly piObservations: readonly PodaPiRequestObservation[];
	readonly brokerRecords: readonly PodaBrokerAccountingRecord[];
	readonly requestedEffort: string | null;
	readonly configuredMaxOutputTokensPerRequest: number | null;
	readonly endpointAcceptance?: string | null;
}): PodaRequestTelemetry[] {
	const usedPi = new Set<number>();
	const result: PodaRequestTelemetry[] = [];
	const pi = params.piObservations;
	const add = (piIndex: number | null, broker: PodaBrokerAccountingRecord | null) => {
		result.push(
			buildMergedRequest({
				ordinal: result.length + 1,
				pi: piIndex !== null ? pi[piIndex] ?? null : null,
				broker,
				requestedEffort: params.requestedEffort,
				configuredMaxOutputTokensPerRequest: params.configuredMaxOutputTokensPerRequest,
				endpointAcceptance: params.endpointAcceptance ?? null,
			}),
		);
	};
	for (const broker of params.brokerRecords) {
		const responseId =
			typeof broker.observedIdentity?.responseId === "string"
				? broker.observedIdentity.responseId
				: null;
		let piIndex = responseId
			? pi.findIndex((entry, index) => !usedPi.has(index) && entry.responseId === responseId)
			: -1;
		if (piIndex < 0) {
			piIndex = pi.findIndex(
				(entry, index) =>
					!usedPi.has(index) &&
					entry.responseId === null &&
					(entry.stopReason === "error" ||
						broker.status === "rejected" ||
						broker.status === "paused" ||
						broker.status === "failed"),
			);
		}
		if (piIndex < 0) {
			piIndex = pi.findIndex(
				(entry, index) => !usedPi.has(index) && entry.responseId === null,
			);
		}
		if (piIndex >= 0) usedPi.add(piIndex);
		add(piIndex >= 0 ? piIndex : null, broker);
	}
	for (let index = 0; index < pi.length; index += 1) {
		if (usedPi.has(index)) continue;
		add(index, null);
	}
	return result;
}

export interface PodaRequestTerminationSummary {
	readonly terminationClasses: readonly PodaRequestTermination[];
	readonly generationLimitExhausted: boolean;
	readonly truncatedToolCallDetected: boolean;
	readonly budgetAdmissionRejected: boolean;
	/** The last request was held by the broker before sending; it is not an error. */
	readonly preventivelyPaused: boolean;
	readonly orderedTerminations: readonly {
		readonly requestOrdinal: number;
		readonly brokerRequestId: string | null;
		readonly termination: PodaRequestTermination;
		readonly reason: string | null;
	}[];
	readonly latestTermination: PodaRequestTermination | null;
	readonly latestErrorTermination: PodaRequestTermination | null;
	readonly latestErrorRequestOrdinal: number | null;
}

const PODA_REQUEST_ERROR_TERMINATIONS: readonly PodaRequestTermination[] = [
	"generation_limit_exhausted",
	"truncated_tool_call",
	"budget_admission_rejected",
	"provider_error",
];

export function summarizePodaRequestTerminations(
	records: readonly PodaRequestTelemetry[],
): PodaRequestTerminationSummary {
	const terminationClasses = [
		...new Set(records.map((record) => record.termination)),
	];
	const orderedTerminations = records.map((record) => ({
		requestOrdinal: record.requestOrdinal,
		brokerRequestId: record.brokerRequestId,
		termination: record.termination,
		reason: record.budgetRejectionReason ?? record.brokerReason,
	}));
	const errors = orderedTerminations.filter((entry) =>
		PODA_REQUEST_ERROR_TERMINATIONS.includes(entry.termination),
	);
	const latestError = errors.at(-1) ?? null;
	return {
		terminationClasses,
		generationLimitExhausted: terminationClasses.includes("generation_limit_exhausted"),
		truncatedToolCallDetected: terminationClasses.includes("truncated_tool_call"),
		budgetAdmissionRejected: terminationClasses.includes("budget_admission_rejected"),
		preventivelyPaused: orderedTerminations.at(-1)?.termination === "preventive_pause",
		orderedTerminations,
		latestTermination: orderedTerminations.at(-1)?.termination ?? null,
		latestErrorTermination: latestError?.termination ?? null,
		latestErrorRequestOrdinal: latestError?.requestOrdinal ?? null,
	};
}

export function extractPodaHttpStatusFromError(errorMessage: unknown): number | null {
	if (typeof errorMessage !== "string") return null;
	const match = /^\s*(\d{3})\b/.exec(errorMessage);
	if (!match) return null;
	const status = Number(match[1]);
	return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
