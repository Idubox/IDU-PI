/**
 * PODA survival - health of one provider target.
 *
 * A target is the whole combination that answers: provider, account, endpoint,
 * model, effort and harness. Two targets never share figures.
 *
 * Only what the provider did counts against it. A refusal of our own broker, a
 * slow tool or a busy computer is recorded and left out. Every limit comes from
 * a profile; the functions are pure and take the time as an argument.
 */

export interface PodaProviderTarget {
	readonly provider: string;
	readonly account: string;
	readonly endpoint: string;
	readonly model: string;
	readonly effort: string | null;
	readonly harness: string;
}

export function podaProviderTargetKey(target: PodaProviderTarget): string {
	return JSON.stringify([
		target.provider,
		target.account,
		target.endpoint,
		target.model,
		target.effort,
		target.harness,
	]);
}

export interface PodaProviderSample {
	readonly at: string;
	readonly outcome: "completed" | "incomplete" | "http_error" | "disconnected" | "timeout" | "cancelled";
	/** Who produced a failure. The broker answers 402 and 422 by itself. */
	readonly origin: "provider" | "broker" | "harness" | "local" | "operator" | "unknown";
	readonly httpStatus?: number | null;
	readonly retryAfterMs?: number | null;
	/** The provider said that the plan is spent, not only that requests came too fast. */
	readonly quotaExhausted?: boolean;
	readonly quotaResetsAt?: string | null;
	readonly timeToFirstTokenMs?: number | null;
	/** Only the time in which the model was writing: no tools, no waits of the harness. */
	readonly generationMs?: number | null;
	readonly toolMs?: number | null;
	readonly harnessWaitMs?: number | null;
	readonly longestStreamGapMs?: number | null;
	readonly outputTokens?: number | null;
	/** The computer or the network of the operator was busy: the speed says nothing. */
	readonly localCongestion?: boolean;
	/** The work unit moved forward. */
	readonly usefulProgress?: boolean;
}

export type PodaProviderFailureKind =
	| "none"
	| "transient"
	| "rate_limited"
	| "quota_exhausted"
	| "invalid_credentials"
	| "parameter_incompatible"
	| "internal_rejection"
	| "local_problem"
	| "cancelled"
	| "unknown";

export function classifyPodaProviderFailure(sample: PodaProviderSample): PodaProviderFailureKind {
	if (sample.outcome === "completed") return "none";
	if (sample.outcome === "cancelled" || sample.origin === "operator") return "cancelled";
	if (sample.origin === "broker") return "internal_rejection";
	if (sample.origin === "harness" || sample.origin === "local") return "local_problem";
	const status = sample.httpStatus ?? null;
	// Without knowing who answered, 402 may be our own budget: never a provider fault.
	if (status === 402) return sample.origin === "provider" ? "quota_exhausted" : "unknown";
	if (sample.origin === "unknown") return "unknown";
	if (sample.quotaExhausted) return "quota_exhausted";
	if (status === 429) return "rate_limited";
	if (status === 401 || status === 403) return "invalid_credentials";
	if (status === 400 || status === 404 || status === 422) return "parameter_incompatible";
	return "transient";
}

export interface PodaProviderHealthProfile {
	readonly schemaVersion: 1;
	readonly id: string;
	/** Where these limits come from. They are starting values, not facts of any provider. */
	readonly provenance: string;
	readonly recentSamples: number;
	readonly minRecentSamples: number;
	readonly minReferenceSamples: number;
	readonly maxSamples: number;
	readonly maxSampleAgeMs: number;
	/** Fall against the reference that makes an answer slow. `minRecentSamples` slow ones degrade a target. */
	readonly degradeDropPct: number;
	/** A degraded target is healthy again only when its median falls less than this. */
	readonly recoverDropPct: number;
	readonly maxStreamGapMs: number;
	/** Share of recent requests that failed which counts as degraded. */
	readonly degradeFailureRate: number;
	readonly failuresToOpen: number;
	readonly baseCooldownMs: number;
	readonly maxCooldownMs: number;
	readonly trialsToClose: number;
	/** Time without faults before a recovered target counts as healthy. */
	readonly recoveryHoldMs: number;
}

export const PODA_DEFAULT_HEALTH_PROFILE: PodaProviderHealthProfile = Object.freeze({
	schemaVersion: 1,
	id: "default/v1",
	provenance: "initial engineering values, checked only with simulated providers",
	recentSamples: 5,
	minRecentSamples: 4,
	minReferenceSamples: 5,
	maxSamples: 200,
	maxSampleAgeMs: 6 * 3_600_000,
	degradeDropPct: 50,
	recoverDropPct: 25,
	maxStreamGapMs: 45_000,
	degradeFailureRate: 0.4,
	failuresToOpen: 3,
	baseCooldownMs: 60_000,
	maxCooldownMs: 3_600_000,
	trialsToClose: 2,
	recoveryHoldMs: 300_000,
});

export type PodaProviderHealthStatus =
	| "unknown"
	| "healthy"
	| "degraded"
	/** Closed after repeated faults, or until somebody repairs it. */
	| "unavailable"
	/** Closed because the provider asked for time, or its quota is spent. */
	| "cooling_down"
	| "half_open"
	| "recovered";

export interface PodaProviderHealthState {
	readonly schemaVersion: 1;
	readonly target: PodaProviderTarget;
	readonly samples: readonly PodaProviderSample[];
	/** Median speed of the healthy period. It does not move while the target is degraded. */
	readonly referenceTokensPerSecond: number | null;
	readonly degraded: boolean;
	readonly consecutiveFailures: number;
	readonly closed: {
		readonly status: "unavailable" | "cooling_down";
		readonly reason: PodaProviderFailureKind;
		readonly since: string;
		/** Null when time alone does not repair it. */
		readonly retryAt: string | null;
	} | null;
	/** Times it closed without a full recovery in between. */
	readonly closures: number;
	readonly trialSuccesses: number;
	readonly recoveredAt: string | null;
	/** Faults before the last recovery no longer count as recent. */
	readonly evidenceSince: string | null;
}

export function createPodaProviderHealth(target: PodaProviderTarget): PodaProviderHealthState {
	return {
		schemaVersion: 1,
		target,
		samples: [],
		referenceTokensPerSecond: null,
		degraded: false,
		consecutiveFailures: 0,
		closed: null,
		closures: 0,
		trialSuccesses: 0,
		recoveredAt: null,
		evidenceSince: null,
	};
}

export function median(values: readonly number[]): number | null {
	if (values.length === 0) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Writing speed of one answer, or null when it cannot be known or is not comparable. */
export function podaSampleTokensPerSecond(sample: PodaProviderSample): number | null {
	if (sample.outcome !== "completed" || sample.localCongestion) return null;
	const { generationMs, outputTokens } = sample;
	if (!generationMs || generationMs <= 0 || !outputTokens || outputTokens < PODA_MIN_TOKENS_FOR_SPEED) return null;
	const speed = (outputTokens * 1000) / generationMs;
	return Number.isFinite(speed) && speed > 0 ? speed : null;
}

/** Shorter answers take a few network packets: their speed is mostly noise. */
export const PODA_MIN_TOKENS_FOR_SPEED = 32;

const speeds = (samples: readonly PodaProviderSample[]): number[] =>
	samples.flatMap((sample) => podaSampleTokensPerSecond(sample) ?? []);

function dropPct(reference: number | null, value: number | null): number | null {
	return reference === null || value === null || reference <= 0 ? null : (1 - value / reference) * 100;
}

const isProviderFault = (kind: PodaProviderFailureKind): boolean =>
	kind === "transient" || kind === "rate_limited" || kind === "quota_exhausted" || kind === "invalid_credentials";

/** Samples that say something about the provider. */
const isEvidence = (sample: PodaProviderSample): boolean => {
	const kind = classifyPodaProviderFailure(sample);
	return kind === "none" || isProviderFault(kind);
};

function recentEvidence(state: PodaProviderHealthState, now: number, profile: PodaProviderHealthProfile) {
	return state.samples
		.filter(
			(sample) =>
				isEvidence(sample) &&
				now - Date.parse(sample.at) <= profile.maxSampleAgeMs &&
				(state.evidenceSince === null || Date.parse(sample.at) >= Date.parse(state.evidenceSince)),
		)
		.slice(-profile.recentSamples);
}

export interface PodaProviderHealthView {
	readonly status: PodaProviderHealthStatus;
	readonly admitsRequest: boolean;
	/** Only a trial: one request, then look again. */
	readonly trial: boolean;
	readonly retryAt: string | null;
	readonly recentTokensPerSecond: number | null;
	readonly referenceTokensPerSecond: number | null;
	readonly speedDropPct: number | null;
	readonly medianTimeToFirstTokenMs: number | null;
	readonly failureRate: number | null;
	/** Requests that moved the work forward per minute of provider time. */
	readonly usefulRequestsPerMinute: number | null;
	readonly evidenceSamples: number;
	readonly lastSampleAt: string | null;
	readonly reasons: readonly string[];
}

export function viewPodaProviderHealth(
	state: PodaProviderHealthState,
	nowIso: string,
	profile: PodaProviderHealthProfile,
): PodaProviderHealthView {
	const now = Date.parse(nowIso);
	const recent = recentEvidence(state, now, profile);
	const recentSpeed = median(speeds(recent));
	const failures = recent.filter((sample) => sample.outcome !== "completed").length;
	const providerMs = recent.reduce((sum, sample) => sum + (sample.timeToFirstTokenMs ?? 0) + (sample.generationMs ?? 0), 0);
	const reasons: string[] = [];
	let status: PodaProviderHealthStatus;
	if (state.closed) {
		const { retryAt, reason, status: closed } = state.closed;
		const open = retryAt !== null && now >= Date.parse(retryAt);
		status = open ? "half_open" : closed;
		reasons.push(open ? `closed by ${reason}; one trial is allowed` : `closed by ${reason}${retryAt ? ` until ${retryAt}` : ""}`);
	} else if (state.degraded) {
		status = "degraded";
		const drop = dropPct(state.referenceTokensPerSecond, recentSpeed);
		if (drop !== null && drop > 0) reasons.push(`median speed is ${drop.toFixed(1)}% below the reference`);
		if (failures > 0) reasons.push(`${failures} of ${recent.length} recent requests failed`);
	} else if (state.recoveredAt && now - Date.parse(state.recoveredAt) < profile.recoveryHoldMs) {
		status = "recovered";
		reasons.push(`recovered at ${state.recoveredAt}; it is still being watched`);
	} else if (recent.length < profile.minRecentSamples) {
		status = "unknown";
		reasons.push(`${recent.length} recent samples, ${profile.minRecentSamples} needed`);
	} else status = "healthy";
	const drop = dropPct(state.referenceTokensPerSecond, recentSpeed);
	return {
		status,
		admitsRequest: status !== "unavailable" && status !== "cooling_down",
		trial: status === "half_open",
		retryAt: state.closed?.retryAt ?? null,
		recentTokensPerSecond: recentSpeed,
		referenceTokensPerSecond: state.referenceTokensPerSecond,
		speedDropPct: drop === null ? null : Math.round(drop * 10) / 10,
		medianTimeToFirstTokenMs: median(recent.flatMap((sample) => sample.timeToFirstTokenMs ?? [])),
		failureRate: recent.length === 0 ? null : failures / recent.length,
		usefulRequestsPerMinute:
			providerMs > 0 ? (recent.filter((sample) => sample.usefulProgress).length * 60_000) / providerMs : null,
		evidenceSamples: recent.length,
		lastSampleAt: state.samples.at(-1)?.at ?? null,
		reasons,
	};
}

export function recordPodaProviderSample(
	state: PodaProviderHealthState,
	sample: PodaProviderSample,
	profile: PodaProviderHealthProfile,
): PodaProviderHealthState {
	const now = Date.parse(sample.at);
	if (!Number.isFinite(now)) throw new Error("a provider sample needs a valid time");
	const last = state.samples.at(-1);
	if (last && now < Date.parse(last.at)) throw new Error("provider samples must arrive in order");
	const kind = classifyPodaProviderFailure(sample);
	const base = { ...state, samples: [...state.samples, sample].slice(-profile.maxSamples) };
	if (kind !== "none" && !isProviderFault(kind)) return base;

	if (isProviderFault(kind)) {
		const consecutiveFailures = state.consecutiveFailures + 1;
		const immediate = kind !== "transient" && !(kind === "rate_limited" && !sample.retryAfterMs);
		const failedTrial = state.closed !== null;
		if (!immediate && !failedTrial && consecutiveFailures < profile.failuresToOpen) {
			return withDegradation({ ...base, consecutiveFailures }, now, profile);
		}
		const backoff = Math.min(profile.maxCooldownMs, profile.baseCooldownMs * 2 ** Math.min(state.closures, 30));
		const quotaReset = sample.quotaResetsAt ? Date.parse(sample.quotaResetsAt) : Number.NaN;
		const retryAt =
			kind === "invalid_credentials"
				? null
				: kind === "quota_exhausted"
					? Number.isFinite(quotaReset)
						? quotaReset
						: sample.retryAfterMs
							? now + sample.retryAfterMs
							: null
					: // The provider decides the minimum; our own wait never shortens it.
						now + Math.max(backoff, sample.retryAfterMs ?? 0);
		return {
			...base,
			consecutiveFailures,
			closures: state.closures + 1,
			trialSuccesses: 0,
			recoveredAt: null,
			closed: {
				status: (kind === "rate_limited" || kind === "quota_exhausted") && retryAt !== null ? "cooling_down" : "unavailable",
				reason: kind,
				since: sample.at,
				retryAt: retryAt === null ? null : new Date(retryAt).toISOString(),
			},
		};
	}

	if (state.closed) {
		const trialSuccesses = state.trialSuccesses + 1;
		if (trialSuccesses < profile.trialsToClose) return { ...base, consecutiveFailures: 0, trialSuccesses };
		return {
			...base,
			consecutiveFailures: 0,
			closed: null,
			trialSuccesses: 0,
			recoveredAt: sample.at,
			evidenceSince: sample.at,
			degraded: false,
		};
	}
	const held = state.recoveredAt !== null && now - Date.parse(state.recoveredAt) >= profile.recoveryHoldMs;
	return withDegradation(
		{ ...base, consecutiveFailures: 0, ...(held ? { recoveredAt: null, closures: 0 } : {}) },
		now,
		profile,
	);
}

/** Moves the degraded flag and, only while healthy, the reference speed. */
function withDegradation(
	state: PodaProviderHealthState,
	now: number,
	profile: PodaProviderHealthProfile,
): PodaProviderHealthState {
	const recent = recentEvidence(state, now, profile);
	const recentSpeeds = speeds(recent);
	const drop =
		recentSpeeds.length >= profile.minRecentSamples ? dropPct(state.referenceTokensPerSecond, median(recentSpeeds)) : null;
	const enough = recent.length >= profile.minRecentSamples;
	const failureRate = recent.filter((sample) => sample.outcome !== "completed").length / Math.max(1, recent.length);
	const gaps = recent.filter((sample) => (sample.longestStreamGapMs ?? 0) > profile.maxStreamGapMs).length;
	const failing = enough && (failureRate >= profile.degradeFailureRate || gaps / recent.length >= profile.degradeFailureRate);
	// A fall counts when almost every recent answer is slow, so a speed that goes up and down does not.
	const slow = recentSpeeds.filter((speed) => dropPct(state.referenceTokensPerSecond, speed)! >= profile.degradeDropPct).length;
	const slowing = state.degraded ? drop! >= profile.recoverDropPct : slow >= profile.minRecentSamples;
	const degraded =
		failing || (drop === null ? state.degraded && !(enough && state.referenceTokensPerSecond === null) : slowing);
	if (degraded) return { ...state, degraded };
	// The reference looks at everything before the recent samples, so a slow start of
	// a fall does not lower it.
	const healthy = speeds(state.samples.slice(0, -profile.recentSamples));
	return {
		...state,
		degraded,
		referenceTokensPerSecond:
			healthy.length >= profile.minReferenceSamples
				? median(healthy)
				: (state.referenceTokensPerSecond ??
					(speeds(state.samples).length >= profile.minReferenceSamples ? median(speeds(state.samples)) : null)),
	};
}

export interface PodaRetryDecision {
	readonly action: "retry" | "stop";
	readonly waitMs: number;
	readonly reason: string;
}

/** Retries are counted and bounded here, so the harness must not add its own. */
export function decidePodaRetry(params: {
	readonly failure: PodaProviderFailureKind;
	readonly attempt: number;
	readonly maxAttempts: number;
	readonly retryAfterMs?: number | null;
	readonly baseDelayMs: number;
	readonly maxWaitMs: number;
}): PodaRetryDecision {
	if (params.failure !== "transient" && params.failure !== "rate_limited") {
		return { action: "stop", waitMs: 0, reason: `${params.failure} is not repaired by a retry` };
	}
	if (params.attempt >= params.maxAttempts) {
		return { action: "stop", waitMs: 0, reason: `${params.attempt} attempts of ${params.maxAttempts} used` };
	}
	const waitMs = Math.max(params.baseDelayMs * 2 ** (params.attempt - 1), params.retryAfterMs ?? 0);
	if (!(waitMs <= params.maxWaitMs)) {
		return { action: "stop", waitMs, reason: `the provider asks for ${waitMs} ms and at most ${params.maxWaitMs} ms are allowed` };
	}
	return { action: "retry", waitMs, reason: `attempt ${params.attempt + 1} of ${params.maxAttempts}` };
}
