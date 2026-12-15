/**
 * PODA v0.1 - modular reasoning capability and configuration profile.
 *
 * Pi 1.10.0 controls reasoning through native `models.json` fields
 * (`reasoning`, `thinkingLevelMap`, `compat`) and the `--thinking` CLI flag.
 * This module keeps announced capabilities, verified capabilities, requested
 * configuration, effective generated configuration and unknown values
 * separate so that "no parameter sent" is never confused with "reasoning
 * disabled". It does not claim CommandCode accepts `reasoning_effort` until a
 * real authorized probe observes that endpoint's behavior.
 */
export const PODA_REASONING_EFFORTS = Object.freeze([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const);

export type PodaReasoningEffort = (typeof PODA_REASONING_EFFORTS)[number];
export type PodaCapabilityStatus = "supported" | "unsupported" | "unknown";

export interface PodaReasoningCapabilityClaim {
	readonly modelReasoning: PodaCapabilityStatus;
	readonly reasoningEffortParameter: PodaCapabilityStatus;
	readonly supportedEfforts: readonly PodaReasoningEffort[] | null;
	readonly source: string | null;
}

export interface PodaReasoningVerifiedCapabilities extends PodaReasoningCapabilityClaim {
	readonly piHarnessReasoningControls: PodaCapabilityStatus;
	readonly piOpenAiReasoningEffortEmission: PodaCapabilityStatus;
	readonly endpointReasoningEffortAcceptance: PodaCapabilityStatus;
	readonly effectiveEffortObservability: "observable" | "unknown";
	readonly acceptanceSource: string | null;
}

export interface PodaReasoningWireParameterExpectation {
	readonly field: "reasoning_effort";
	readonly value: string;
	readonly status:
		| "candidate_experimental_unverified"
		| "verified_supported"
		| "unsupported_omitted";
}

export interface PodaReasoningProfile {
	readonly schemaVersion: 1;
	readonly profileId: string;
	readonly model: string;
	readonly harness: "pi";
	readonly harnessVersion: string;
	readonly endpoint: {
		readonly identity: string;
		readonly api: "openai-completions";
		readonly route: "/provider/v1/chat/completions";
	};
	readonly capabilities: {
		readonly announced: PodaReasoningCapabilityClaim;
		readonly verified: PodaReasoningVerifiedCapabilities;
		readonly unknown: readonly string[];
	};
	readonly requested: {
		readonly effort: PodaReasoningEffort;
		readonly wireParameter: PodaReasoningWireParameterExpectation | null;
	};
	readonly pi: {
		readonly modelReasoningFlag: boolean;
		readonly thinkingLevelMap: Readonly<Record<PodaReasoningEffort, string | null>>;
		readonly compat: {
			readonly supportsReasoningEffort: boolean;
			readonly thinkingFormat: "openai";
		};
	};
	readonly notes: readonly string[];
}

export interface PodaReasoningProfileEvidence {
	readonly schemaVersion: 1;
	readonly profile: PodaReasoningProfile;
	readonly requested: PodaReasoningProfile["requested"];
	readonly effective: {
		readonly piModelsConfig: {
			readonly modelReasoningFlag: boolean;
			readonly thinkingLevelMap: Readonly<Record<PodaReasoningEffort, string | null>>;
			readonly compat: {
				readonly supportsReasoningEffort: boolean;
				readonly thinkingFormat: "openai";
			};
		};
		readonly piCliThinkingLevel: PodaReasoningEffort;
		readonly expectedWireParameter: PodaReasoningWireParameterExpectation | null;
	};
	readonly observed: {
		readonly observedThinkingLevels: readonly string[];
		readonly observedProviderThinkingLevels: readonly string[];
		readonly effectiveEffort: {
			readonly status: "observed" | "unknown";
			readonly value: string | null;
			readonly source: string | null;
		};
	};
	readonly unknown: readonly string[];
}

export const PODA_WRITING_THINKING_LEVEL_MAP: Readonly<
	Record<PodaReasoningEffort, string | null>
> = Object.freeze({
	off: "none",
	minimal: null,
	low: "low",
	medium: null,
	high: null,
	xhigh: null,
	max: null,
});

/**
 * CommandCode-specific mapping. CommandCode's OpenAI-compatible provider route
 * rejects reasoning_effort:"none" (HTTP 400) and accepts its own top-level
 * reasoning_effort:"off"; this mapping is scoped only to this profile and does
 * not alter the generic/other-provider mapping above. Endpoint acceptance and
 * effective effort remain unknown until observed for our account in Probe 002.
 */
export const PODA_COMMANDCODE_THINKING_LEVEL_MAP: Readonly<
	Record<PodaReasoningEffort, string | null>
> = Object.freeze({
	off: "off",
	minimal: null,
	low: "low",
	medium: null,
	high: null,
	xhigh: null,
	max: null,
});

export interface CreatePodaReasoningProfileInput {
	readonly profileId: string;
	readonly model: string;
	readonly harnessVersion?: string;
	readonly endpointIdentity: string;
	readonly announced: PodaReasoningCapabilityClaim;
	readonly verified: Omit<PodaReasoningVerifiedCapabilities, "reasoningEffortParameter"> & {
		readonly reasoningEffortParameter?: PodaCapabilityStatus;
	};
	readonly effort: PodaReasoningEffort;
	readonly modelReasoningFlag: boolean;
	readonly thinkingLevelMap: Readonly<Record<PodaReasoningEffort, string | null>>;
	readonly compatSupportsReasoningEffort: boolean;
	readonly wireParameterMode: "explicit" | "unsupported_omitted";
	readonly unknown?: readonly string[];
	readonly notes?: readonly string[];
}

function normalizeMapValue(value: string | null | undefined): string | null {
	if (value === null || value === undefined) return null;
	const text = String(value).trim();
	return text.length > 0 ? text.slice(0, 64) : null;
}

function freezeThinkingLevelMap(
	input: Readonly<Record<PodaReasoningEffort, string | null>>,
): Readonly<Record<PodaReasoningEffort, string | null>> {
	const out = {} as Record<PodaReasoningEffort, string | null>;
	for (const level of PODA_REASONING_EFFORTS) {
		out[level] = normalizeMapValue(input[level]);
	}
	return Object.freeze(out);
}

export function createPodaReasoningProfile(
	input: CreatePodaReasoningProfileInput,
): PodaReasoningProfile {
	if (!input.profileId.trim()) throw new Error("reasoning profileId is required");
	if (!input.model.trim()) throw new Error("reasoning profile model is required");
	if (!input.endpointIdentity.trim()) throw new Error("reasoning profile endpointIdentity is required");
	if (!(PODA_REASONING_EFFORTS as readonly string[]).includes(input.effort)) {
		throw new Error(`unsupported reasoning effort: ${String(input.effort)}`);
	}
	const thinkingLevelMap = freezeThinkingLevelMap(input.thinkingLevelMap);
	const mappedValue = thinkingLevelMap[input.effort];
	const effectiveEmissionPossible =
		input.modelReasoningFlag === true &&
		input.compatSupportsReasoningEffort === true &&
		mappedValue !== null;
	let requestedWireParameter: PodaReasoningWireParameterExpectation | null = null;
	if (input.wireParameterMode === "explicit") {
		if (!effectiveEmissionPossible || mappedValue === null) {
			throw new Error(
				`reasoning profile ${input.profileId} requests an explicit parameter but the effective Pi configuration would omit it (modelReasoningFlag=${input.modelReasoningFlag}, supportsReasoningEffort=${input.compatSupportsReasoningEffort}, mappedValue=${String(mappedValue)})`,
			);
		}
		requestedWireParameter = Object.freeze({
			field: "reasoning_effort" as const,
			value: mappedValue,
			status:
				input.verified.endpointReasoningEffortAcceptance === "supported"
					? ("verified_supported" as const)
					: ("candidate_experimental_unverified" as const),
		});
	} else if (effectiveEmissionPossible) {
		throw new Error(
			`reasoning profile ${input.profileId} declares unsupported_omitted but the effective Pi configuration would emit reasoning_effort`,
		);
	}
	const verifiedReasoningEffortParameter =
		input.verified.reasoningEffortParameter ??
		input.verified.endpointReasoningEffortAcceptance;
	const unknown = [
		...new Set(
			(input.unknown ?? []).map((entry) => String(entry).trim()).filter(Boolean),
		),
	];
	if (!unknown.includes("effective_provider_effort")) {
		unknown.push("effective_provider_effort");
	}
	if (verifiedReasoningEffortParameter !== "supported" && !unknown.includes("endpoint_reasoning_effort_acceptance")) {
		unknown.push("endpoint_reasoning_effort_acceptance");
	}
	return Object.freeze({
		schemaVersion: 1 as const,
		profileId: input.profileId.trim(),
		model: input.model.trim(),
		harness: "pi" as const,
		harnessVersion: input.harnessVersion ?? "1.10.0",
		endpoint: Object.freeze({
			identity: input.endpointIdentity.trim(),
			api: "openai-completions" as const,
			route: "/provider/v1/chat/completions" as const,
		}),
		capabilities: Object.freeze({
			announced: Object.freeze({
				modelReasoning: input.announced.modelReasoning,
				reasoningEffortParameter: input.announced.reasoningEffortParameter,
				supportedEfforts: input.announced.supportedEfforts
					? Object.freeze([...input.announced.supportedEfforts])
					: null,
				source: input.announced.source,
			}),
			verified: Object.freeze({
				modelReasoning: input.verified.modelReasoning,
				reasoningEffortParameter: verifiedReasoningEffortParameter,
				supportedEfforts: input.verified.supportedEfforts
					? Object.freeze([...input.verified.supportedEfforts])
					: null,
				source: input.verified.source,
				piHarnessReasoningControls: input.verified.piHarnessReasoningControls,
				piOpenAiReasoningEffortEmission: input.verified.piOpenAiReasoningEffortEmission,
				endpointReasoningEffortAcceptance: input.verified.endpointReasoningEffortAcceptance,
				effectiveEffortObservability: input.verified.effectiveEffortObservability,
				acceptanceSource: input.verified.acceptanceSource,
			}),
			unknown: Object.freeze(unknown),
		}),
		requested: Object.freeze({
			effort: input.effort,
			wireParameter: requestedWireParameter,
		}),
		pi: Object.freeze({
			modelReasoningFlag: input.modelReasoningFlag,
			thinkingLevelMap,
			compat: Object.freeze({
				supportsReasoningEffort: input.compatSupportsReasoningEffort,
				thinkingFormat: "openai" as const,
			}),
		}),
		notes: Object.freeze([...(input.notes ?? [])]),
	});
}

export function buildPodaCommandCodeReasoningProfile(params: {
	readonly effort: "off" | "low";
	readonly model?: string;
	readonly harnessVersion?: string;
}): PodaReasoningProfile {
	const effort = params.effort;
	return createPodaReasoningProfile({
		profileId: `commandcode-openai-compatible/${params.effort}`,
		model: params.model ?? "deepseek/deepseek-v4.1-flash",
		harnessVersion: params.harnessVersion ?? "1.10.0",
		endpointIdentity: "commandcode_provider_v1",
		announced: {
			// Pi's bundled provider catalog announces reasoning support for the
			// DeepSeek V4.1 Flash family on other providers. This is not a
			// CommandCode endpoint announcement.
			modelReasoning: "supported",
			reasoningEffortParameter: "unknown",
			supportedEfforts: null,
			source:
				"pi_1.10.0_bundled_provider_catalog_model_family_other_providers_only_not_commandcode_endpoint",
		},
		verified: {
			modelReasoning: "unknown",
			reasoningEffortParameter: "unknown",
			supportedEfforts: null,
			source: "commandcode_endpoint_not_probed_without_real_authorization",
			piHarnessReasoningControls: "supported",
			piOpenAiReasoningEffortEmission: "supported",
			endpointReasoningEffortAcceptance: "unknown",
			effectiveEffortObservability: "unknown",
			acceptanceSource:
				"pi_1.10.0_openai_completions_inspection_and_offline_simulated_provider_real_pi_capture_only",
		},
		effort,
		modelReasoningFlag: true,
		thinkingLevelMap: PODA_COMMANDCODE_THINKING_LEVEL_MAP,
		compatSupportsReasoningEffort: true,
		wireParameterMode: "explicit",
		unknown: [
			"commandcode_endpoint_reasoning_effort_acceptance",
			"commandcode_model_reasoning_capability",
			"commandcode_supported_effort_values",
			"commandcode_effective_effort_observability",
		],
		notes: [
			"CommandCode-specific profile maps logical off -> reasoning_effort:\"off\" and low -> reasoning_effort:\"low\"; the generic Pi/other-provider off mapping remains unchanged. External precedent (Hermes issue 150566) is not verification of our account; endpoint acceptance and effective effort remain unknown until a real authorized probe observes them.",
			"Pi harness reasoning controls and OpenAI-compatible reasoning_effort emission are verified offline with a simulated provider; effective provider effort remains unknown unless the provider supplies observable evidence.",
			"Writing-task profiles intentionally expose only off and low; this is mission-scoped and not a universal preference.",
		],
	});
}

export function buildPodaSimulatedReasoningProfile(params: {
	readonly effort: "off" | "low";
	readonly supportsReasoningEffort: boolean;
	readonly endpointIdentity?: string;
	readonly model?: string;
	readonly profileId?: string;
}): PodaReasoningProfile {
	const endpointAcceptance = params.supportsReasoningEffort ? "supported" : "unsupported";
	return createPodaReasoningProfile({
		profileId:
			params.profileId ??
			`simulated-openai-compatible/${params.effort}/${params.supportsReasoningEffort ? "parameter-supported" : "parameter-unsupported"}`,
		model: params.model ?? "poda-fake-chat",
		endpointIdentity: params.endpointIdentity ?? "poda-fake-upstream-openai-compatible",
		announced: {
			modelReasoning: "supported",
			reasoningEffortParameter: endpointAcceptance,
			supportedEfforts: params.supportsReasoningEffort ? ["off", "low"] : null,
			source: "offline_simulated_provider_fixture",
		},
		verified: {
			modelReasoning: "supported",
			reasoningEffortParameter: endpointAcceptance,
			supportedEfforts: params.supportsReasoningEffort ? ["off", "low"] : null,
			source: "offline_simulated_provider_real_pi_capture",
			piHarnessReasoningControls: "supported",
			piOpenAiReasoningEffortEmission: "supported",
			endpointReasoningEffortAcceptance: endpointAcceptance,
			effectiveEffortObservability: "unknown",
			acceptanceSource: "simulated_provider_request_body_capture",
		},
		effort: params.effort,
		modelReasoningFlag: true,
		thinkingLevelMap: PODA_WRITING_THINKING_LEVEL_MAP,
		compatSupportsReasoningEffort: params.supportsReasoningEffort,
		wireParameterMode: params.supportsReasoningEffort ? "explicit" : "unsupported_omitted",
		unknown: ["effective_provider_effort"],
		notes: [
			params.supportsReasoningEffort
				? "Simulated provider verifies explicit reasoning_effort emission through real Pi; effective provider effort remains unknown."
				: "Simulated provider fixture declares reasoning_effort unsupported; Pi omits the parameter and the profile does not claim reasoning is disabled.",
		],
	});
}

export function buildPodaLegacyReasoningProfile(params: {
	readonly model: string;
	readonly endpointIdentity: string;
	readonly harnessVersion?: string;
	readonly effort?: "off" | "low";
}): PodaReasoningProfile {
	const effort = params.effort ?? "off";
	return createPodaReasoningProfile({
		profileId: `legacy-explicit-${effort}/${params.endpointIdentity}`,
		model: params.model,
		harnessVersion: params.harnessVersion ?? "1.10.0",
		endpointIdentity: params.endpointIdentity,
		announced: {
			modelReasoning: "unknown",
			reasoningEffortParameter: "unknown",
			supportedEfforts: null,
			source: null,
		},
		verified: {
			modelReasoning: "unknown",
			reasoningEffortParameter: "unknown",
			supportedEfforts: null,
			source: "legacy caller omitted explicit reasoning profile; explicit off fallback used for consistency",
			piHarnessReasoningControls: "supported",
			piOpenAiReasoningEffortEmission: "supported",
			endpointReasoningEffortAcceptance: "unknown",
			effectiveEffortObservability: "unknown",
			acceptanceSource: null,
		},
		effort,
		modelReasoningFlag: true,
		thinkingLevelMap: PODA_WRITING_THINKING_LEVEL_MAP,
		compatSupportsReasoningEffort: true,
		wireParameterMode: "explicit",
		unknown: [
			"legacy_caller_endpoint_acceptance",
			"legacy_caller_model_reasoning_capability",
			"effective_provider_effort",
		],
		notes: [
			"Fallback for callers that did not provide an explicit profile; it preserves the legacy intended off state without treating parameter absence as proof of disabled reasoning.",
		],
	});
}

export function validatePodaReasoningProfile(value: unknown): {
	readonly valid: boolean;
	readonly reasons: readonly string[];
} {
	const reasons: string[] = [];
	try {
		const profile = value as Partial<PodaReasoningProfile> | null;
		if (!profile || typeof profile !== "object") return { valid: false, reasons: ["profile is not an object"] };
		if (profile.schemaVersion !== 1) reasons.push("profile schemaVersion must be 1");
		if (typeof profile.profileId !== "string" || !profile.profileId.trim()) reasons.push("profileId missing");
		if (typeof profile.model !== "string" || !profile.model.trim()) reasons.push("model missing");
		if (profile.harness !== "pi") reasons.push("harness must be pi");
		if (!profile.capabilities?.announced || !profile.capabilities?.verified || !Array.isArray(profile.capabilities?.unknown)) {
			reasons.push("capabilities announced/verified/unknown missing");
		}
		const effort = profile.requested?.effort;
		if (!effort || !(PODA_REASONING_EFFORTS as readonly string[]).includes(effort)) {
			reasons.push("requested effort invalid");
		}
		const pi = profile.pi;
		if (!pi || !pi.thinkingLevelMap || !pi.compat) reasons.push("pi configuration missing");
		if (pi) {
			const mapValue = effort ? pi.thinkingLevelMap[effort] : null;
			const emissionsPossible =
				pi.modelReasoningFlag === true &&
				pi.compat?.supportsReasoningEffort === true &&
				mapValue !== null &&
				mapValue !== undefined;
			const wire = profile.requested?.wireParameter;
			if (wireParameterStatus(wire) === "present") {
				if (!emissionsPossible) reasons.push("wire parameter declared but effective Pi config would omit it");
				if (wire?.field !== "reasoning_effort" || typeof wire.value !== "string" || wire.value.length === 0) {
					reasons.push("wireParameter field/value invalid");
				}
			}
			if (!wire && emissionsPossible && profile.requested?.effort) {
				// Unsupported_omitted profiles must disable Pi emission explicitly.
				reasons.push("Pi config would emit reasoning_effort but wireParameter is null");
			}
			if (wire && wire.status === "unsupported_omitted") reasons.push("wireParameter cannot be both present and unsupported_omitted");
		}
	} catch (err) {
		reasons.push(err instanceof Error ? err.message : String(err));
	}
	return { valid: reasons.length === 0, reasons };
}

function wireParameterStatus(
	wire: PodaReasoningProfile["requested"]["wireParameter"] | undefined,
): "present" | "absent" {
	return wire ? "present" : "absent";
}

export function summarizePodaReasoningObservation(params: {
	readonly profile: PodaReasoningProfile;
	readonly observations: readonly {
		readonly observedThinkingLevel?: string | null;
		readonly observedProviderThinkingLevel?: string | null;
	}[];
}): PodaReasoningProfileEvidence {
	const levels = [
		...new Set(
			params.observations
				.map((obs) => obs.observedThinkingLevel)
				.filter((value): value is string => typeof value === "string" && value.length > 0),
		),
	].sort();
	const providerLevels = [
		...new Set(
			params.observations
				.map((obs) => obs.observedProviderThinkingLevel)
				.filter((value): value is string => typeof value === "string" && value.length > 0),
		),
	].sort();
	const effectiveEffort =
		providerLevels.length > 0
			? Object.freeze({
					status: "observed" as const,
					value: providerLevels.length === 1 ? providerLevels[0]! : null,
					source: "pi_assistant_message_providerThinkingLevel",
				})
			: Object.freeze({
					status: "unknown" as const,
					value: null,
					source: null,
				});
	const orderedProviderLevels = [...new Set(
		params.observations
			.map((obs) => obs.observedProviderThinkingLevel)
			.filter((value): value is string => typeof value === "string" && value.length > 0),
	)];
	return Object.freeze({
		schemaVersion: 1 as const,
		profile: params.profile,
		requested: params.profile.requested,
		effective: Object.freeze({
			piModelsConfig: Object.freeze({
				modelReasoningFlag: params.profile.pi.modelReasoningFlag,
				thinkingLevelMap: params.profile.pi.thinkingLevelMap,
				compat: params.profile.pi.compat,
			}),
			piCliThinkingLevel: params.profile.requested.effort,
			expectedWireParameter: params.profile.requested.wireParameter,
		}),
		observed: Object.freeze({
			observedThinkingLevels: Object.freeze(levels),
			observedProviderThinkingLevels: Object.freeze(orderedProviderLevels),
			effectiveEffort,
		}),
		unknown: Object.freeze([...new Set([...params.profile.capabilities.unknown])]),
	});
}
