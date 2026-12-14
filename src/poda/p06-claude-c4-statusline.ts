/**
 * P06-CLAUDE C4 statusLine evaluation and sanitizer (offline only).
 *
 * Official docs: statusLine runs locally without consuming API tokens, but
 * rate_limits appears only after the session's first API response, each window
 * may be independently absent/dropped after reset, and updates are event-driven
 * (optional refreshInterval). Print/stream-json behavior is not documented for
 * statusLine. Therefore it cannot alone guarantee preventive pre-first-response
 * quota caps; it can only be a reactive post-response observation.
 */
import { createHash } from "node:crypto";

export const P06_CLAUDE_C4_STATUSLINE_DOC_REF = "https://code.claude.com/docs/en/statusline";
export const P06_CLAUDE_C4_USAGE_PANEL_REF = "https://claude.ai/settings/usage";

export const P06_CLAUDE_STATUSLINE_CAPABILITY = Object.freeze({
	documentedSource: P06_CLAUDE_C4_STATUSLINE_DOC_REF,
	interactiveModeDocumented: true,
	printStreamJsonModeDocumented: false,
	printStreamJsonStatus: "not_documented_not_verified_not_relied_upon",
	runsLocallyWithoutApiTokens: true,
	runsAtSessionStartIncludingResume: true,
	rateLimitsPresentOnlyAfterFirstApiResponse: true,
	windowsIndependentlyOptional: true,
	windowsDroppedAfterResetsAt: true,
	refreshIntervalMinSeconds: 1,
	eventDrivenDebouncedAt300ms: true,
	continuousUpdatesGuaranteed: false,
	payloadIncludesAccountOrSubscriptionBinding: false,
	payloadIncludesRateLimitObservationTimestamp: false,
	payloadModelIdEffortSessionPresent: true,
	promptCachePresentAfterFirstApiResponse: true,
	usefulForReactivePostResponseObservation: true,
	supportsPreventivePreFirstCallGuaranteeAlone: false,
	supportsPreventivePreTurnGuaranteeBeforeFirstResponse: false,
	supportsPreventivePreTurnAfterPriorResponse: "possible_only_if_prior_observation_fresh_and_binding_supplied_out_of_band_not_guaranteed",
	currentQuotaPolicyV2Relaxed: false,
	liveC4Status: "blocked_no_verified_non_generative_preflight_source",
	operatorPanelInvestigation:
		"https://claude.ai/settings/usage is an authenticated manual web panel; no credentials/private endpoints were used to query it programmatically.",
});

export interface SanitizedClaudeStatusLineObservation {
	schemaVersion: 1;
	source: "claude_statusline";
	observedAt: string;
	modelId: string | null;
	effortLevel: string | null;
	version: string | null;
	sessionIdHash: string | null;
	rateLimits: {
		fiveHour: { usedPercentage: number; remainingPercentage: number; resetsAtEpochSeconds: number; resetsAtIso: string };
		sevenDay: { usedPercentage: number; remainingPercentage: number; resetsAtEpochSeconds: number; resetsAtIso: string };
	} | null;
	spendLimit: {
		usedPercentage: number | null;
		resetsAtEpochSeconds: number | null;
		usedUsd: number | null;
		limitUsd: number | null;
		period: string | null;
	} | null;
	promptCache: {
		warm: boolean | null;
		cachingObserved: boolean | null;
		ttl: string | null;
		hitRatio: number | null;
		requests: number | null;
		misses: number | null;
		cacheWriteTokens: number | null;
	} | null;
	measurementOrigin: "cli_statusline_last_api_response";
	measurementOriginTimestampPresent: false;
	accountBindingPresent: false;
	subscriptionBindingPresent: false;
	rawFieldsExcluded: string[];
}

function isRecord(v: unknown): v is Record<string, any> {
	return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function num(v: unknown, min: number, max: number): number | null {
	return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null;
}

export function sanitizeClaudeStatusLinePayload(
	raw: unknown,
	options: { observedAt?: string } = {},
): { ok: boolean; failures: string[]; observation: SanitizedClaudeStatusLineObservation | null } {
	const failures: string[] = [];
	const observedAt = options.observedAt ?? new Date().toISOString();
	const observedMs = Date.parse(observedAt);
	if (!isRecord(raw)) {
		return { ok: false, failures: ["statusline_payload_not_object"], observation: null };
	}
	const rate = isRecord(raw.rate_limits) ? raw.rate_limits : null;
	if (!rate) failures.push("rate_limits_absent_before_first_api_response_or_non_subscriber");
	let fiveHour: SanitizedClaudeStatusLineObservation["rateLimits"] extends infer R
		? R extends { fiveHour: infer F }
			? F | null
			: never
		: never = null;
	let sevenDay: SanitizedClaudeStatusLineObservation["rateLimits"] extends infer R
		? R extends { sevenDay: infer S }
			? S | null
			: never
		: never = null;
	if (rate) {
		const five = isRecord(rate.five_hour) ? rate.five_hour : null;
		const seven = isRecord(rate.seven_day) ? rate.seven_day : null;
		const parseWindow = (w: Record<string, any> | null, label: string) => {
			if (!w) {
				failures.push(`${label}_absent`);
				return null;
			}
			const used = num(w.used_percentage, 0, 100);
			const resetsAt = typeof w.resets_at === "number" && Number.isFinite(w.resets_at) && w.resets_at > 0 ? w.resets_at : null;
			if (used === null) failures.push(`${label}_used_percentage_invalid`);
			if (resetsAt === null) failures.push(`${label}_resets_at_invalid`);
			if (resetsAt !== null) {
				const resetsAtMs = resetsAt * 1000;
				if (!Number.isFinite(observedMs) || resetsAtMs <= observedMs) failures.push(`${label}_reset_window_expired_or_past`);
			}
			if (used === null || resetsAt === null) return null;
			return {
				usedPercentage: used,
				remainingPercentage: Math.round(Math.max(0, Math.min(100, 100 - used)) * 100) / 100,
				resetsAtEpochSeconds: resetsAt,
				resetsAtIso: new Date(resetsAt * 1000).toISOString(),
			};
		};
		fiveHour = parseWindow(five, "five_hour");
		sevenDay = parseWindow(seven, "seven_day");
	}
	const spendRaw = rate && isRecord(rate.spend_limit) ? rate.spend_limit : null;
	const spendLimit = spendRaw
		? {
				usedPercentage: num(spendRaw.used_percentage, 0, 1000),
				resetsAtEpochSeconds:
					typeof spendRaw.resets_at === "number" && Number.isFinite(spendRaw.resets_at) && spendRaw.resets_at > 0
						? spendRaw.resets_at
						: null,
				usedUsd:
					typeof spendRaw.used_usd === "number" && Number.isFinite(spendRaw.used_usd) && spendRaw.used_usd >= 0
						? spendRaw.used_usd
						: null,
				limitUsd:
					typeof spendRaw.limit_usd === "number" && Number.isFinite(spendRaw.limit_usd) && spendRaw.limit_usd >= 0
						? spendRaw.limit_usd
						: null,
				period: typeof spendRaw.period === "string" ? spendRaw.period : null,
			}
		: null;
	const pcRaw = isRecord(raw.prompt_cache) ? raw.prompt_cache : null;
	const promptCache = pcRaw
		? {
				warm: typeof pcRaw.warm === "boolean" ? pcRaw.warm : null,
				cachingObserved: typeof pcRaw.caching_observed === "boolean" ? pcRaw.caching_observed : null,
				ttl: typeof pcRaw.ttl === "string" ? pcRaw.ttl : null,
				hitRatio: num(pcRaw.hit_ratio, 0, 1),
				requests: typeof pcRaw.requests === "number" && pcRaw.requests >= 0 ? pcRaw.requests : null,
				misses: typeof pcRaw.misses === "number" && pcRaw.misses >= 0 ? pcRaw.misses : null,
				cacheWriteTokens:
					typeof pcRaw.cache_write_tokens === "number" && pcRaw.cache_write_tokens >= 0
						? pcRaw.cache_write_tokens
						: null,
			}
		: null;
	const sessionRaw = typeof raw.session_id === "string" && raw.session_id.trim() ? raw.session_id.trim() : null;
	const observation: SanitizedClaudeStatusLineObservation = {
		schemaVersion: 1,
		source: "claude_statusline",
		observedAt,
		modelId: isRecord(raw.model) && typeof raw.model.id === "string" ? raw.model.id : null,
		effortLevel: isRecord(raw.effort) && typeof raw.effort.level === "string" ? raw.effort.level : null,
		version: typeof raw.version === "string" ? raw.version : null,
		sessionIdHash: sessionRaw ? createHash("sha256").update(sessionRaw).digest("hex").slice(0, 12) : null,
		rateLimits: fiveHour && sevenDay ? { fiveHour, sevenDay } : null,
		spendLimit,
		promptCache,
		measurementOrigin: "cli_statusline_last_api_response",
		measurementOriginTimestampPresent: false,
		accountBindingPresent: false,
		subscriptionBindingPresent: false,
		rawFieldsExcluded: ["cwd", "workspace", "transcript_path", "session_id", "prompt_id", "model.display_name", "cost"],
	};
	const passed = failures.length === 0 && observation.rateLimits !== null;
	return { ok: passed, failures, observation };
}

/**
 * Produces an external-IPC-shaped observation for evaluation only. Binding fields
 * are supplied out-of-band (run config + claude auth status) because statusLine
 * itself carries neither account nor subscription. It is intentionally marked
 * reactive/not accepted as a preventive preflight source under v2 policy.
 */
export function buildClaudeStatusLineIpcObservation(
	observation: SanitizedClaudeStatusLineObservation,
	binding: {
		experimentRunId: string;
		arm: "traditional" | "poda";
		turnNumber: number;
		accountLabel: string;
		subscriptionLabel: string;
	},
): {
	schemaVersion: 1;
	transport: "control_plane_file_ipc";
	source: "claude_statusline";
	sourceKind: "reactive_after_response_observation";
	bindingSource: "out_of_band_auth_status_and_run_config";
	experimentRunId: string;
	arm: "traditional" | "poda";
	turnNumber: number;
	provider: "anthropic";
	accountLabel: string;
	subscriptionLabel: string;
	capturedAt: string;
	measurementOriginTimestampPresent: false;
	acceptedAsPreventivePreflightSource: false;
	observation: SanitizedClaudeStatusLineObservation;
} {
	return {
		schemaVersion: 1,
		transport: "control_plane_file_ipc",
		source: "claude_statusline",
		sourceKind: "reactive_after_response_observation",
		bindingSource: "out_of_band_auth_status_and_run_config",
		experimentRunId: binding.experimentRunId,
		arm: binding.arm,
		turnNumber: binding.turnNumber,
		provider: "anthropic",
		accountLabel: binding.accountLabel,
		subscriptionLabel: binding.subscriptionLabel,
		capturedAt: observation.observedAt,
		measurementOriginTimestampPresent: false,
		acceptedAsPreventivePreflightSource: false,
		observation,
	};
}
