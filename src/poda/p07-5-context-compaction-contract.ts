/**
 * PODA v0.1 - context, native Pi compaction and future Cerebelo decision contract.
 *
 * This module is intentionally read-only and contract-only. It inventories the
 * native values already in use without changing them automatically and does
 * not implement a new compactor or memory system.
 */
export const PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS = 128_000;
export const PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS = 1_000_000;
export const PODA_ANNOUNCED_CONTEXT_WINDOW_VARIANTS = Object.freeze([
	1_000_000,
	1_048_576,
] as const);
export const PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;
export const PODA_PI_DEFAULT_KEEP_RECENT_TOKENS = 20_000;
export const PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS =
	PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS - PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS;

export const PODA_CONTEXT_CAPABILITY_INVENTORY = Object.freeze({
	schemaVersion: 1,
	modelAlias: "deepseek/deepseek-v4.1-flash",
	announced: Object.freeze({
		contextWindowTokensApprox: PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS,
		variantsObservedTokens: PODA_ANNOUNCED_CONTEXT_WINDOW_VARIANTS,
		status: "announced_model_family_catalog_only_not_commandcode_verified",
		source:
			"pi_1.10.0_bundled_provider_catalog_deepseek_v4.1_flash_other_providers; CommandCode endpoint announcement not independently verified",
	}),
	configured: Object.freeze({
		contextWindowTokens: PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
		maxOutputTokensPerRequest: 8192,
		source:
			"src/poda/p07-5-docker-pi-executor.ts models.json contextWindow/maxTokens; mission-scoped policy values, not verified provider limits",
	}),
	verified: Object.freeze({
		contextWindowTokens: null,
		status: "unknown_no_provider_tokenizer_or_context_probe_without_authorization",
	}),
	compaction: Object.freeze({
		engine: "pi_native_auto_compaction",
		enabledByPiDefault: true,
		settingsOverridesAppliedByPoda: false,
		reserveTokensDefault: PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
		keepRecentTokensDefault: PODA_PI_DEFAULT_KEEP_RECENT_TOKENS,
		autoCompactionThresholdTokensWithConfiguredWindow:
			PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
		thresholdFormula: "contextTokens > contextWindow - reserveTokens",
		triggerReasons: Object.freeze(["manual", "threshold", "overflow"] as const),
		jsonEvents: Object.freeze(["compaction_start", "compaction_end"] as const),
		sessionEntryType: "compaction",
		recoveryBehavior:
			"Pi may perform one compact-and-retry recovery after context overflow or early final stopReason length; this is native Pi behavior, not a new PODA compactor.",
	}),
	contextUsageObservability: Object.freeze({
		nativeRpcMethod: "get_session_stats.contextUsage (tokens/contextWindow/percent when RPC mode is used)",
		jsonModeEstimate:
			"latest assistant message usage input + cacheRead + cacheWrite (Pi additive semantics); mark as observed usage estimate, not a verified tokenizer count",
		afterCompaction: "contextUsage tokens/percent may be null until a fresh post-compaction assistant response reports usage",
	}),
	engramMemory: Object.freeze({
		workerMount: "/memory read-only native memory arm",
		controllerOwnedWrites: true,
		workerProposalPath: "memory/worker-proposals.jsonl (controller-owned records)",
		liveEngramProcessInWorker: false,
		newMemorySystemImplemented: false,
	}),
});

export interface PodaNativeCompactionEvent {
	readonly type: "compaction_start" | "compaction_end";
	readonly reason: string | null;
	readonly aborted?: boolean | null;
	readonly willRetry?: boolean | null;
	readonly errorPresent?: boolean | null;
	readonly tokensBefore?: number | null;
	readonly estimatedTokensAfter?: number | null;
}

export interface PodaPiAssistantUsageForContext {
	readonly input?: number | null;
	readonly cached?: number | null;
	readonly cacheWrite?: number | null;
}

export interface PodaContextUsageObservation {
	readonly schemaVersion: 1;
	readonly announcedContextWindowTokensApprox: number;
	readonly configuredContextWindowTokens: number;
	readonly verifiedContextWindowTokens: null;
	readonly compactionReserveTokens: number;
	readonly autoCompactionThresholdTokens: number;
	readonly observedContextTokens: number | null;
	readonly observedUtilizationPct: number | null;
	readonly observationSource:
		| "latest_pi_assistant_usage_additive"
		| "unknown";
	readonly nearCompactionThreshold: boolean | null;
	readonly nativeCompactionEvents: readonly PodaNativeCompactionEvent[];
}

export function derivePodaContextUsageObservation(params: {
	readonly latestUsage?: PodaPiAssistantUsageForContext | null;
	readonly nativeCompactionEvents?: readonly PodaNativeCompactionEvent[];
} = {}): PodaContextUsageObservation {
	const usage = params.latestUsage ?? null;
	const input = typeof usage?.input === "number" && Number.isFinite(usage.input) ? usage.input : null;
	const cached =
		typeof usage?.cached === "number" && Number.isFinite(usage.cached) ? usage.cached : null;
	const cacheWrite =
		typeof usage?.cacheWrite === "number" && Number.isFinite(usage.cacheWrite)
			? usage.cacheWrite
			: null;
	const observedContextTokens =
		input !== null && cached !== null && cacheWrite !== null
			? input + cached + cacheWrite
			: null;
	return Object.freeze({
		schemaVersion: 1 as const,
		announcedContextWindowTokensApprox: PODA_ANNOUNCED_CONTEXT_WINDOW_TOKENS,
		configuredContextWindowTokens: PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
		verifiedContextWindowTokens: null,
		compactionReserveTokens: PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
		autoCompactionThresholdTokens: PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
		observedContextTokens,
		observedUtilizationPct:
			observedContextTokens === null
				? null
				: Math.round((observedContextTokens / PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS) * 10_000) / 100,
		observationSource:
			observedContextTokens === null ? "unknown" : "latest_pi_assistant_usage_additive",
		nearCompactionThreshold:
			observedContextTokens === null
				? null
				: observedContextTokens > PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
		nativeCompactionEvents: Object.freeze(
			(params.nativeCompactionEvents ?? []).map((event) =>
				Object.freeze({
					type: event.type,
					reason: event.reason,
					...(event.aborted !== undefined ? { aborted: event.aborted } : {}),
					...(event.willRetry !== undefined ? { willRetry: event.willRetry } : {}),
					...(event.errorPresent !== undefined ? { errorPresent: event.errorPresent } : {}),
					...(event.tokensBefore !== undefined ? { tokensBefore: event.tokensBefore } : {}),
					...(event.estimatedTokensAfter !== undefined
						? { estimatedTokensAfter: event.estimatedTokensAfter }
						: {}),
				}),
			),
		),
	});
}

export type PodaCerebeloContextAction =
	| "continue_session"
	| "compact"
	| "reduce_context"
	| "recover_from_engram"
	| "adjust_effort_or_output"
	| "stop";

export interface PodaCerebeloContextDecisionDescriptor {
	readonly action: PodaCerebeloContextAction;
	readonly contractOnly: true;
	readonly implemented: false;
	readonly requiredEvidence: readonly string[];
	readonly guardrails: readonly string[];
}

export const PODA_CEREBELO_CONTEXT_DECISION_CONTRACT = Object.freeze({
	schemaVersion: 1,
	status: "contract_prepared_not_implemented",
	adaptiveCompactionIndependentDevelopmentLine: true,
	singleAuthority: "controller_cerebelo_future_decision_only",
	noAutomaticChangesNow: true,
	actions: Object.freeze([
		Object.freeze({
			action: "continue_session",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["session_id", "remaining_budget", "context_observation", "no_active_cancellation"],
			guardrails: ["do_not_consume_inference_to_observe", "preserve_existing_limits"],
		}),
		Object.freeze({
			action: "compact",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["configured_window", "observed_context_tokens_or_native_context_usage", "reserve_tokens", "fresh_quota_budget_admission"],
			guardrails: ["no_new_compactor_implemented_here", "native_pi_compaction_events_must_be_observed", "human_authorized_adaptive_compaction_line_separate"],
		}),
		Object.freeze({
			action: "reduce_context",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["context_observation", "candidate_reduction_set", "no_protected_evidence_loss"],
			guardrails: ["do_not_mutate_session_without_future_authorization", "keep_protected_verifier_and_audit_evidence"],
		}),
		Object.freeze({
			action: "recover_from_engram",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["engram_availability_permission", "requested_memory_reference", "worker_read_only_boundary"],
			guardrails: ["no_new_memory_system", "controller_owns_writes", "no_implicit_worker_writes"],
		}),
		Object.freeze({
			action: "adjust_effort_or_output",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["reasoning_profile_capabilities_requested_effective_observed", "telemetry_termination", "mission_budget"],
			guardrails: ["not_a_universal_preference", "no_provider_or_model_fallback", "no_silent_config_change_inside_authorized_mission"],
		}),
		Object.freeze({
			action: "stop",
			contractOnly: true,
			implemented: false,
			requiredEvidence: ["termination_class", "stagnation_or_budget_signal", "preserved_telemetry"],
			guardrails: ["stop_before_another_dispatch_when_exhausted", "no_automatic_repeat_identical_prompt"],
		}),
	] satisfies readonly PodaCerebeloContextDecisionDescriptor[]),
});
