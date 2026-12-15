/**
 * PODA v0.1 — effective CommandCode quota/billing cycle for a live mission.
 *
 * Reuses the existing P051 billing gate result fields (purchasedCredits,
 * belowThreshold, limited, monthly credits, reserves) and quota window parser.
 * It tracks a real baseline, fresh reads before/after every turn, cumulative
 * 5h/weekly consumption against 1pp/0.5pp caps and 20%/25% reserves, and fails
 * closed on stale/incomplete data, ambiguous resets or exceeded consumption.
 */
import type { QuotaSnapshot } from "../types.js";
import type { P051CommandCodeBillingGateResult } from "./p05-1-continuity-pilot.js";
import { readPodaQuotaWindows } from "./poda-budget-ledger.js";

export interface PodaLiveBillingLimits {
	readonly max5hPp: number;
	readonly maxWeeklyPp: number;
	readonly reserve5hPct: number;
	readonly reserveWeeklyPct: number;
	readonly minMonthlyCreditsUsd: number;
	readonly maxMeasurementAgeMs?: number;
}

export interface PodaLiveBillingSnapshot {
	readonly observedAt: string;
	readonly quotaCapturedAt: string;
	readonly billingCapturedAt: string;
	readonly remaining5hPct: number | null;
	readonly remainingWeeklyPct: number | null;
	readonly resetsAt5h: string | null;
	readonly resetsAtWeekly: string | null;
	readonly purchasedCredits: number | null;
	readonly monthlyCredits: number | null;
	readonly belowThreshold: boolean | null;
	readonly windowLimitsLimited: boolean | null;
	readonly httpStatus: number | null;
	readonly gateSafe: boolean;
	readonly gateReason: string | null;
	readonly reasons: readonly string[];
	readonly ok: boolean;
}

export interface PodaLiveBillingAttribution {
	/** Account-wide observed consumption from baseline to the latest snapshot (all intervals). */
	readonly observedAccount5hPp: number | null;
	readonly observedAccountWeeklyPp: number | null;
	/** Consumption measured only across before-turn -> after-turn mission intervals. */
	readonly missionAttributable5hPp: number | null;
	readonly missionAttributableWeeklyPp: number | null;
	/** Observed account consumption that cannot be attributed to mission turn intervals. */
	readonly unattributedOrAmbiguous5hPp: number | null;
	readonly unattributedOrAmbiguousWeeklyPp: number | null;
	readonly attributionStatus: "attributable" | "unattributed_or_ambiguous" | "unknown";
	readonly precautionaryPolicy: string;
}

export interface PodaLiveBillingTurnEvidence {
	readonly turn: number;
	readonly before: PodaLiveBillingSnapshot;
	readonly after: PodaLiveBillingSnapshot | null;
	readonly delta5hPp: number | null;
	readonly deltaWeeklyPp: number | null;
	readonly cumulative5hPp: number | null;
	readonly cumulativeWeeklyPp: number | null;
	readonly observedAccount5hPp: number | null;
	readonly observedAccountWeeklyPp: number | null;
	readonly missionAttributable5hPp: number | null;
	readonly missionAttributableWeeklyPp: number | null;
	readonly unattributedOrAmbiguous5hPp: number | null;
	readonly unattributedOrAmbiguousWeeklyPp: number | null;
	readonly reasons: readonly string[];
	readonly ok: boolean;
}

export interface PodaLiveBillingCycleEvidence {
	readonly schemaVersion: 1;
	readonly baseline: PodaLiveBillingSnapshot;
	readonly turns: readonly PodaLiveBillingTurnEvidence[];
	readonly final: PodaLiveBillingSnapshot | null;
	/** Conservative account-wide observed consumption (all intervals); not only turn deltas. */
	readonly cumulative5hPp: number | null;
	readonly cumulativeWeeklyPp: number | null;
	readonly attribution: PodaLiveBillingAttribution;
	readonly limits: PodaLiveBillingLimits;
	readonly accountCredentialFingerprintSha256: string;
	readonly accountLabel: string;
	readonly economicRisk: {
		readonly autoReloadStateVerifiable: false;
		readonly additionalUsdCap: 0;
		readonly note: string;
	};
	readonly ok: boolean;
	readonly reasons: readonly string[];
}

function parseResetWindowMs(value: string | null | undefined): number | null {
	if (typeof value !== "string" || value.trim().length === 0) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function snapshotOk(snapshot: QuotaSnapshot, gate: P051CommandCodeBillingGateResult, limits: PodaLiveBillingLimits, nowMs: number): PodaLiveBillingSnapshot {
	const reasons: string[] = [];
	const maxAge = limits.maxMeasurementAgeMs ?? 10 * 60_000;
	const windows = readPodaQuotaWindows(snapshot, "commandcode");
	reasons.push(...windows.reasons);
	const quotaAge = nowMs - Date.parse(snapshot.capturedAt);
	if (!Number.isFinite(quotaAge) || quotaAge < 0 || quotaAge > maxAge) {
		reasons.push("quota snapshot age is outside the fresh measurement window");
	}
	if (snapshot.stale) reasons.push("quota snapshot stale");
	const b = gate.billing;
	if (!gate.safe) reasons.push(gate.reason ?? "billing gate rejected");
	if (!b) reasons.push("billing check missing");
	else {
		const billingAge = nowMs - Date.parse(b.capturedAt);
		if (!Number.isFinite(billingAge) || billingAge < 0 || billingAge > maxAge) {
			reasons.push("billing check age is outside the fresh measurement window");
		}
		if (b.httpStatus !== 200) reasons.push(`billing HTTP ${b.httpStatus}`);
		if (b.purchasedCredits !== 0) reasons.push(`purchasedCredits=${String(b.purchasedCredits)} (expected 0)`);
		if (b.belowThreshold !== false) reasons.push(`belowThreshold=${String(b.belowThreshold)} (expected false)`);
		if (b.windowLimitsLimited !== true) reasons.push(`windowLimits.limited=${String(b.windowLimitsLimited)} (expected true)`);
		if (b.monthlyCredits === null || b.monthlyCredits < limits.minMonthlyCreditsUsd) {
			reasons.push(`monthlyCredits=${String(b.monthlyCredits)} below required $${limits.minMonthlyCreditsUsd}`);
		}
	}
	if (windows.remaining5hPct !== null && windows.remaining5hPct < limits.reserve5hPct) {
		reasons.push(`5h remaining ${windows.remaining5hPct}% below reserve ${limits.reserve5hPct}%`);
	}
	if (windows.remainingWeeklyPct !== null && windows.remainingWeeklyPct < limits.reserveWeeklyPct) {
		reasons.push(`weekly remaining ${windows.remainingWeeklyPct}% below reserve ${limits.reserveWeeklyPct}%`);
	}
	// Observed CommandCode `/v1/billing/credits` payload: the weekly window
	// carries an epoch-millisecond resetAt, while the 5h window can expose
	// percentages (used/cap) without a parseable resetAt. The weekly timestamp
	// is mandatory here; a 5h timestamp, when present, must be parseable and
	// future-dated. A missing 5h identifier is kept null (never invented) and
	// delta checks below still fail closed on any remaining-percent increase.
	const weeklyResetMs = parseResetWindowMs(windows.resetsAtWeekly);
	if (weeklyResetMs === null) {
		reasons.push("weekly quota reset window missing/unparseable");
	} else if (weeklyResetMs <= nowMs) {
		reasons.push("weekly quota reset window is not in the future");
	}
	if (windows.resetsAt5h !== null) {
		const fiveHourResetMs = parseResetWindowMs(windows.resetsAt5h);
		if (fiveHourResetMs === null) {
			reasons.push("5h quota reset window unparseable");
		} else if (fiveHourResetMs <= nowMs) {
			reasons.push("5h quota reset window is not in the future");
		}
	}
	return {
		observedAt: new Date(nowMs).toISOString(),
		quotaCapturedAt: snapshot.capturedAt,
		billingCapturedAt: b?.capturedAt ?? "",
		remaining5hPct: windows.remaining5hPct,
		remainingWeeklyPct: windows.remainingWeeklyPct,
		resetsAt5h: windows.resetsAt5h,
		resetsAtWeekly: windows.resetsAtWeekly,
		purchasedCredits: b?.purchasedCredits ?? null,
		monthlyCredits: b?.monthlyCredits ?? null,
		belowThreshold: b?.belowThreshold ?? null,
		windowLimitsLimited: b?.windowLimitsLimited ?? null,
		httpStatus: b?.httpStatus ?? null,
		gateSafe: gate.safe,
		gateReason: gate.reason,
		reasons: [...new Set(reasons)],
		ok: reasons.length === 0,
	};
}

export class PodaLiveBillingCycle {
	private baseline: PodaLiveBillingSnapshot | null = null;
	private previous: PodaLiveBillingSnapshot | null = null;
	private turns: PodaLiveBillingTurnEvidence[] = [];
	/** Conservative account-wide observed consumption from baseline. */
	private observed5h: number | null = 0;
	private observedWeekly: number | null = 0;
	/** Subset measured across before-turn -> after-turn intervals only. */
	private mission5h: number | null = 0;
	private missionWeekly: number | null = 0;
	private failedReasons: string[] = [];
	private finalSnapshot: PodaLiveBillingSnapshot | null = null;

	public constructor(
		private readonly limits: PodaLiveBillingLimits,
		private readonly accountLabel: string,
		private readonly credentialFingerprintSha256: string,
		private readonly nowFn: () => number = Date.now,
	) {}

	public async start(probe: () => Promise<{ quota: QuotaSnapshot; gate: P051CommandCodeBillingGateResult }>): Promise<{ ok: boolean; reasons: string[]; snapshot: PodaLiveBillingSnapshot }> {
		const { quota, gate } = await probe();
		const snapshot = snapshotOk(quota, gate, this.limits, this.nowFn());
		const reasons = [...snapshot.reasons];
		if (snapshot.remaining5hPct !== null && snapshot.remaining5hPct < this.limits.reserve5hPct + this.limits.max5hPp) {
			reasons.push(`baseline 5h remaining ${snapshot.remaining5hPct}% leaves insufficient reserve+cap`);
		}
		if (snapshot.remainingWeeklyPct !== null && snapshot.remainingWeeklyPct < this.limits.reserveWeeklyPct + this.limits.maxWeeklyPp) {
			reasons.push(`baseline weekly remaining ${snapshot.remainingWeeklyPct}% leaves insufficient reserve+cap`);
		}
		const ok = reasons.length === 0;
		if (!ok) this.failedReasons.push(...reasons);
		this.baseline = { ...snapshot, reasons: [...new Set(reasons)], ok };
		this.previous = this.baseline;
		return { ok, reasons: [...new Set(reasons)], snapshot: this.baseline };
	}

	private deltaStep(
		label: string,
		next: PodaLiveBillingSnapshot,
		previous: PodaLiveBillingSnapshot,
		allowRemainingIncrease = false,
	): { delta5h: number | null; deltaWeekly: number | null; reasons: string[] } {
		const reasons: string[] = [];
		const nextWeeklyMs = parseResetWindowMs(next.resetsAtWeekly);
		const previousWeeklyMs = parseResetWindowMs(previous.resetsAtWeekly);
		if (nextWeeklyMs === null || previousWeeklyMs === null) {
			reasons.push(`${label}: weekly quota reset window missing/unparseable`);
		} else if (previous.resetsAtWeekly !== next.resetsAtWeekly) {
			reasons.push(`${label}: weekly quota reset window changed (ambiguous reset)`);
		} else if (nextWeeklyMs <= Date.parse(next.observedAt)) {
			reasons.push(`${label}: weekly quota reset window is not in the future`);
		}

		const next5hRaw = next.resetsAt5h;
		const previous5hRaw = previous.resetsAt5h;
		const next5hMs = parseResetWindowMs(next5hRaw);
		const previous5hMs = parseResetWindowMs(previous5hRaw);
		if (next5hRaw !== null && next5hMs === null) {
			reasons.push(`${label}: 5h quota reset window unparseable`);
		} else if (previous5hRaw !== null && previous5hMs === null) {
			reasons.push(`${label}: previous 5h quota reset window unparseable`);
		} else if (previous5hRaw !== null && next5hRaw !== null && previous5hRaw !== next5hRaw) {
			reasons.push(`${label}: 5h quota reset window changed (ambiguous reset)`);
		} else if (previous5hRaw !== null && next5hRaw === null) {
			reasons.push(`${label}: 5h quota reset window disappeared (ambiguous reset)`);
		} else if (next5hRaw !== null && next5hMs !== null && next5hMs <= Date.parse(next.observedAt)) {
			reasons.push(`${label}: 5h quota reset window is not in the future`);
		}
		// If the provider omits the 5h timestamp on both readings (observed on
		// CommandCode's experimental account), the percent monotonicity check
		// below remains the fail-closed reset guard: any increase is rejected.
		// A first observed 5h timestamp (null -> value) is accepted only when
		// the percent did not increase and the timestamp is valid/future; it is
		// recorded as the window identifier from that point on.
		let delta5h: number | null = null;
		let deltaWeekly: number | null = null;
		if (next.remaining5hPct === null || previous.remaining5hPct === null) {
			reasons.push(`${label}: 5h remaining unknown`);
		} else {
			delta5h = Math.round((previous.remaining5hPct - next.remaining5hPct) * 100) / 100;
			if (delta5h < 0 && !allowRemainingIncrease) reasons.push(`${label}: 5h remaining increased (${previous.remaining5hPct}->${next.remaining5hPct}); reset ambiguous`);
			if (delta5h < 0) delta5h = 0;
		}
		if (next.remainingWeeklyPct === null || previous.remainingWeeklyPct === null) {
			reasons.push(`${label}: weekly remaining unknown`);
		} else {
			deltaWeekly = Math.round((previous.remainingWeeklyPct - next.remainingWeeklyPct) * 100) / 100;
			if (deltaWeekly < 0 && !allowRemainingIncrease) reasons.push(`${label}: weekly remaining increased (${previous.remainingWeeklyPct}->${next.remainingWeeklyPct}); reset ambiguous`);
			if (deltaWeekly < 0) deltaWeekly = 0;
		}
		return { delta5h, deltaWeekly, reasons };
	}

	private roundPp(value: number): number {
		return Math.round(value * 100) / 100;
	}

	private applyObservedDelta(
		delta5h: number | null,
		deltaWeekly: number | null,
		kind: "between_turn" | "turn" | "post_last_turn",
	): void {
		if (this.observed5h === null || delta5h === null) this.observed5h = null;
		else this.observed5h = this.roundPp(this.observed5h + delta5h);
		if (this.observedWeekly === null || deltaWeekly === null) this.observedWeekly = null;
		else this.observedWeekly = this.roundPp(this.observedWeekly + deltaWeekly);
		if (kind === "turn") {
			if (this.mission5h === null || delta5h === null) this.mission5h = null;
			else this.mission5h = this.roundPp(this.mission5h + delta5h);
			if (this.missionWeekly === null || deltaWeekly === null) this.missionWeekly = null;
			else this.missionWeekly = this.roundPp(this.missionWeekly + deltaWeekly);
		}
	}

	private attribution(): PodaLiveBillingAttribution {
		const unattributed5h =
			this.observed5h === null || this.mission5h === null
				? null
				: this.roundPp(Math.max(0, this.observed5h - this.mission5h));
		const unattributedWeekly =
			this.observedWeekly === null || this.missionWeekly === null
				? null
				: this.roundPp(Math.max(0, this.observedWeekly - this.missionWeekly));
		const unknown = this.observed5h === null || this.observedWeekly === null || this.mission5h === null || this.missionWeekly === null;
		const attributionStatus: PodaLiveBillingAttribution["attributionStatus"] = unknown
			? "unknown"
			: (unattributed5h ?? 0) > 0 || (unattributedWeekly ?? 0) > 0
				? "unattributed_or_ambiguous"
				: "attributable";
		return {
			observedAccount5hPp: this.observed5h,
			observedAccountWeeklyPp: this.observedWeekly,
			missionAttributable5hPp: this.mission5h,
			missionAttributableWeeklyPp: this.missionWeekly,
			unattributedOrAmbiguous5hPp: unattributed5h,
			unattributedOrAmbiguousWeeklyPp: unattributedWeekly,
			attributionStatus,
			precautionaryPolicy: "All observed account intervals (baseline, before/after turns and post-turn final) count against caps; consumption outside mission turn intervals is reported separately as unattributed/ambiguous and fails closed at the cap.",
		};
	}

	private appendObservedCapReasons(reasons: string[], mode: "pre_dispatch" | "post_turn" | "final"): void {
		if (this.observed5h === null || this.observedWeekly === null) {
			reasons.push(`cumulative observed account quota consumption unknown (${mode}; fail closed)`);
			return;
		}
		if (mode === "pre_dispatch") {
			if (this.observed5h >= this.limits.max5hPp) {
				reasons.push(`cumulative observed 5h consumption ${this.observed5h}pp reached cap ${this.limits.max5hPp}pp (precautionary account-wide; next turn blocked)`);
			}
			if (this.observedWeekly >= this.limits.maxWeeklyPp) {
				reasons.push(`cumulative observed weekly consumption ${this.observedWeekly}pp reached cap ${this.limits.maxWeeklyPp}pp (precautionary account-wide; next turn blocked)`);
			}
		} else {
			if (this.observed5h > this.limits.max5hPp) {
				reasons.push(`cumulative observed 5h consumption ${this.observed5h}pp exceeds ${this.limits.max5hPp}pp`);
			}
			if (this.observedWeekly > this.limits.maxWeeklyPp) {
				reasons.push(`cumulative observed weekly consumption ${this.observedWeekly}pp exceeds ${this.limits.maxWeeklyPp}pp`);
			}
		}
	}

	private applyDelta(turn: number, next: PodaLiveBillingSnapshot): PodaLiveBillingTurnEvidence {
		const previous = this.previous!;
		const reasons = [...next.reasons];
		const step = this.deltaStep("turn-delta", next, previous);
		reasons.push(...step.reasons);
		this.applyObservedDelta(step.delta5h, step.deltaWeekly, "turn");
		this.appendObservedCapReasons(reasons, "post_turn");
		const attribution = this.attribution();
		const evidence: PodaLiveBillingTurnEvidence = {
			turn,
			before: previous,
			after: next,
			delta5hPp: step.delta5h,
			deltaWeeklyPp: step.deltaWeekly,
			cumulative5hPp: this.observed5h,
			cumulativeWeeklyPp: this.observedWeekly,
			observedAccount5hPp: attribution.observedAccount5hPp,
			observedAccountWeeklyPp: attribution.observedAccountWeeklyPp,
			missionAttributable5hPp: attribution.missionAttributable5hPp,
			missionAttributableWeeklyPp: attribution.missionAttributableWeeklyPp,
			unattributedOrAmbiguous5hPp: attribution.unattributedOrAmbiguous5hPp,
			unattributedOrAmbiguousWeeklyPp: attribution.unattributedOrAmbiguousWeeklyPp,
			reasons: [...new Set(reasons)],
			ok: reasons.length === 0,
		};
		this.turns.push(evidence);
		this.previous = next;
		if (!evidence.ok) this.failedReasons.push(...evidence.reasons);
		return evidence;
	}

	public async beforeTurn(
		turn: number,
		probe: () => Promise<{ quota: QuotaSnapshot; gate: P051CommandCodeBillingGateResult }>,
	): Promise<{
		ok: boolean;
		reasons: string[];
		snapshot: PodaLiveBillingSnapshot;
		attribution: PodaLiveBillingAttribution;
	}> {
		const { quota, gate } = await probe();
		const snapshot = snapshotOk(quota, gate, this.limits, this.nowFn());
		const reasons = [...snapshot.reasons];
		const previous = this.previous;
		if (!previous) {
			reasons.push("billing baseline not established");
		} else {
			const step = this.deltaStep("pre-turn-delta", snapshot, previous);
			reasons.push(...step.reasons);
			this.applyObservedDelta(step.delta5h, step.deltaWeekly, "between_turn");
		}
		this.appendObservedCapReasons(reasons, "pre_dispatch");
		const attribution = this.attribution();
		if (attribution.attributionStatus === "unattributed_or_ambiguous") {
			// Precautionary policy: observed account consumption outside turn
			// intervals is still counted against the cap and surfaced explicitly.
			reasons.push("observed account consumption includes unattributed/ambiguous intervals; precautionary account-wide cap applied");
		}
		const ok = reasons.length === 0;
		this.previous = { ...snapshot, reasons: [...new Set(reasons)], ok };
		if (!ok) this.failedReasons.push(...reasons);
		return { ok, reasons: [...new Set(reasons)], snapshot: this.previous, attribution };
	}

	public async afterTurn(
		turn: number,
		probe: () => Promise<{ quota: QuotaSnapshot; gate: P051CommandCodeBillingGateResult }>,
	): Promise<PodaLiveBillingTurnEvidence> {
		const { quota, gate } = await probe();
		const snapshot = snapshotOk(quota, gate, this.limits, this.nowFn());
		return this.applyDelta(turn, snapshot);
	}

	public async finalize(
		probe: () => Promise<{ quota: QuotaSnapshot; gate: P051CommandCodeBillingGateResult }>,
	): Promise<{ ok: boolean; reasons: string[]; snapshot: PodaLiveBillingSnapshot | null; attribution: PodaLiveBillingAttribution }> {
		const { quota, gate } = await probe();
		const snapshot = snapshotOk(quota, gate, this.limits, this.nowFn());
		const reasons = [...snapshot.reasons];
		if (this.previous) {
			const step = this.deltaStep("final-delta", snapshot, this.previous);
			reasons.push(...step.reasons);
			this.applyObservedDelta(step.delta5h, step.deltaWeekly, "post_last_turn");
			this.appendObservedCapReasons(reasons, "final");
			this.previous = snapshot;
		}
		const attribution = this.attribution();
		if (attribution.attributionStatus === "unattributed_or_ambiguous") {
			reasons.push("observed account consumption includes unattributed/ambiguous intervals; precautionary account-wide record");
		}
		const ok = reasons.length === 0;
		this.finalSnapshot = { ...snapshot, reasons: [...new Set(reasons)], ok };
		if (!ok) this.failedReasons.push(...reasons);
		return { ok, reasons: [...new Set(reasons)], snapshot: this.finalSnapshot, attribution };
	}

	public evidence(): PodaLiveBillingCycleEvidence {
		const baseline = this.baseline;
		const reasons = [...new Set(this.failedReasons)];
		const attribution = this.attribution();
		return {
			schemaVersion: 1,
			baseline: baseline ?? snapshotOk(
				{ source: "cmdc", harness: "commandcode", billingModel: null, plan: null, meters: {}, capturedAt: new Date(0).toISOString(), stale: true, unknownReason: "baseline missing" },
				{ safe: false, reason: "baseline missing", billing: null, remaining5hPct: null, remainingWeeklyPct: null },
				this.limits,
				this.nowFn(),
			),
			turns: [...this.turns],
			final: this.finalSnapshot,
			cumulative5hPp: this.observed5h,
			cumulativeWeeklyPp: this.observedWeekly,
			attribution,
			limits: this.limits,
			accountCredentialFingerprintSha256: this.credentialFingerprintSha256,
			accountLabel: this.accountLabel,
			economicRisk: {
				autoReloadStateVerifiable: false,
				additionalUsdCap: 0,
				note: "CommandCode auto-reload endpoint is unavailable (HTTP 404); $0 additional spend is a policy cap monitored via purchasedCredits/belowThreshold, not a provider-guaranteed zero-overage state. Explicit operator authorization is required.",
			},
			ok: Boolean(baseline?.ok) && reasons.length === 0,
			reasons,
		};
	}
}

export function createPodaLiveBillingCycle(params: {
	readonly limits: PodaLiveBillingLimits;
	readonly accountLabel: string;
	readonly credentialFingerprintSha256: string;
	readonly nowFn?: () => number;
}): PodaLiveBillingCycle {
	return new PodaLiveBillingCycle(
		params.limits,
		params.accountLabel,
		params.credentialFingerprintSha256,
		params.nowFn,
	);
}
