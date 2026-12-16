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

export type PodaRequestTermination =
	| "completed_with_public_text"
	| "completed_with_tool_action"
	| "generation_limit_exhausted"
	| "truncated_tool_call"
	| "budget_admission_rejected"
	| "provider_error"
	| "cancelled"
	| "unknown";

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
		? brokerStatus === "rejected"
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
	});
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
		},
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
}): PodaRequestTermination {
	const budgetRejected =
		input.budgetAdmissionRejected === true ||
		(input.brokerStatus === "rejected" &&
			(input.brokerReason === "budget_exceeded" ||
				input.brokerReason === "admission_input_bound_unknown" ||
				input.brokerReason === "input_admission_bound_unknown"));
	if (budgetRejected) return "budget_admission_rejected";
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

export function summarizePodaRequestTerminations(
	records: readonly PodaRequestTelemetry[],
): {
	readonly terminationClasses: readonly PodaRequestTermination[];
	readonly generationLimitExhausted: boolean;
	readonly truncatedToolCallDetected: boolean;
	readonly budgetAdmissionRejected: boolean;
} {
	const terminationClasses = [
		...new Set(records.map((record) => record.termination)),
	];
	return {
		terminationClasses,
		generationLimitExhausted: terminationClasses.includes("generation_limit_exhausted"),
		truncatedToolCallDetected: terminationClasses.includes("truncated_tool_call"),
		budgetAdmissionRejected: terminationClasses.includes("budget_admission_rejected"),
	};
}

export function extractPodaHttpStatusFromError(errorMessage: unknown): number | null {
	if (typeof errorMessage !== "string") return null;
	const match = /^\s*(\d{3})\b/.exec(errorMessage);
	if (!match) return null;
	const status = Number(match[1]);
	return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
}
