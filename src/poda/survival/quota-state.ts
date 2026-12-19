/**
 * PODA survival - quota of a subscription across all its windows.
 *
 * Reuses the readings of `src/quota.ts`, which are always REMAINING percent. A
 * percentage from anywhere else counts only when its profile says what it means
 * and where that was verified; otherwise the window is unknown, never zero.
 *
 * Nothing here reads an account. Quotas of different accounts are never added.
 */
import type { QuotaSnapshot } from "../../types.js";
import type { PodaLiveBillingSnapshot } from "../p07-5-live-billing.js";

export type PodaQuotaPercentMeaning = "used" | "remaining" | "unknown";

export interface PodaQuotaWindowProfile {
	readonly id: string;
	/** A fixed window gives everything back at its reset; a rolling one, little by little. */
	readonly kind: "rolling" | "fixed" | "unknown";
	readonly percentMeaning: PodaQuotaPercentMeaning;
	/** Where the meaning of the percentage was checked. */
	readonly meaningEvidence: string;
	/** Percent points that a mission must leave untouched. */
	readonly reservePct: number;
}

export interface PodaQuotaProfile {
	readonly schemaVersion: 1;
	readonly id: string;
	readonly provider: string;
	readonly accountKey: string;
	/** From the shortest to the longest. */
	readonly windows: readonly PodaQuotaWindowProfile[];
	/** An older reading is stale: its windows become unknown, except a low one before its reset. */
	readonly maxAgeSeconds: number;
	/** What to do with a window without a usable figure. */
	readonly unknownPolicy: "refuse" | "last_resort";
	/** Windows that must be known. An unknown window outside this list only adds a warning. */
	readonly requiredWindows: readonly string[];
}

export interface PodaQuotaWindowReading {
	readonly id: string;
	readonly reportedPct: number | null;
	readonly resetsAt: string | null;
}

/** A balance, not a window: its relation with any percentage is unknown unless a source states it. */
export interface PodaQuotaCredit {
	readonly id: string;
	readonly kind: "included" | "additional" | "accumulable" | "expiring" | "unknown";
	readonly remainingUsd: number | null;
	readonly expiresAt: string | null;
}

export interface PodaQuotaObservation {
	readonly accountKey: string;
	readonly capturedAt: string;
	readonly stale: boolean;
	readonly windows: readonly PodaQuotaWindowReading[];
	readonly credits: readonly PodaQuotaCredit[];
	readonly unknownReason: string | null;
}

export interface PodaQuotaWindowState {
	readonly id: string;
	readonly state: "ok" | "below_reserve" | "exhausted" | "unknown";
	readonly remainingPct: number | null;
	readonly reservePct: number;
	/** Remaining above the reserve. */
	readonly spendablePct: number | null;
	readonly resetsAt: string | null;
	readonly secondsToReset: number | null;
	/** Percent points per hour over the latest readings of this window. */
	readonly currentRatePpPerHour: number | null;
	/** The same over every reading, resets left out. */
	readonly historicalRatePpPerHour: number | null;
	/** When the spendable part ends at the current rate, if that comes before the reset. */
	readonly reserveReachedAt: string | null;
	/** Spendable points that would be lost at the reset at the current rate. */
	readonly expiringPct: number | null;
	/** This window refuses the next work: spent, not enough for it, or required and unknown. */
	readonly blocks: boolean;
	readonly reasons: readonly string[];
}

export interface PodaQuotaState {
	readonly accountKey: string;
	readonly capturedAt: string | null;
	readonly windows: readonly PodaQuotaWindowState[];
	readonly credits: readonly PodaQuotaCredit[];
	/** The window that limits first. Null when none is known. */
	readonly bindingWindowId: string | null;
	readonly admissible: boolean;
	readonly confidence: "known" | "partial" | "unknown";
	readonly reasons: readonly string[];
}

const HOUR_MS = 3_600_000;
const round = (value: number): number => Math.round(value * 100) / 100;

/** IDU-PI snapshots already carry remaining percent, whatever the source showed. */
export function podaQuotaObservationFromSnapshot(params: {
	readonly snapshot: QuotaSnapshot;
	readonly accountKey: string;
	readonly meterId?: string;
	readonly billing?: Pick<PodaLiveBillingSnapshot, "monthlyCredits" | "purchasedCredits"> | null;
}): PodaQuotaObservation {
	const meters = Object.values(params.snapshot.meters);
	const meter = params.meterId
		? params.snapshot.meters[params.meterId]
		: meters.length === 1
			? meters[0]
			: undefined;
	return {
		accountKey: params.accountKey,
		capturedAt: params.snapshot.capturedAt,
		// `stale` there only means "from the cache"; the age decides here.
		stale: false,
		windows: Object.entries(meter?.windows ?? {}).map(([id, window]) => ({
			id,
			reportedPct: window.remainingPercent,
			resetsAt: window.resetsAt,
		})),
		credits: params.billing
			? [
					{ id: "monthlyCredits", kind: "included", remainingUsd: params.billing.monthlyCredits ?? null, expiresAt: null },
					{ id: "purchasedCredits", kind: "additional", remainingUsd: params.billing.purchasedCredits ?? null, expiresAt: null },
				]
			: [],
		unknownReason: params.snapshot.unknownReason ?? (meter ? null : "the snapshot does not say which meter pays"),
	};
}

const PANEL_WINDOWS: readonly (readonly [RegExp, string])[] = [
	[/^5-Hour Limit$/i, "5h"],
	[/^Weekly Limit$/i, "week"],
	[/^Monthly Limit$/i, "month"],
	[/^Daily Limit$/i, "day"],
	[/^Hourly Limit$/i, "hour"],
];

/**
 * Reads lines such as `5-Hour Limit: 45%` + `Resets in 4h 6m`. It keeps the
 * percentage as it was shown. A date without year or zone stays unknown.
 */
export function parsePodaQuotaPanel(params: {
	readonly text: string;
	readonly accountKey: string;
	readonly capturedAt: string;
}): PodaQuotaObservation {
	const capturedAt = Date.parse(params.capturedAt);
	if (!Number.isFinite(capturedAt)) throw new Error("a quota reading needs a valid time");
	const windows: PodaQuotaWindowReading[] = [];
	const pattern = /([A-Za-z0-9-]+ Limit):\s*(\d+(?:\.\d+)?)%(?:\s*(Resets in\s+((?:\d+\s*[dhm]\s*)+)|Renews[^\n]*))?/g;
	for (const match of params.text.matchAll(pattern)) {
		const id = PANEL_WINDOWS.find(([label]) => label.test(match[1]!))?.[1];
		if (!id) continue;
		const seconds = match[4]
			? [...match[4].matchAll(/(\d+)\s*([dhm])/g)].reduce(
					(sum, part) => sum + Number(part[1]) * { d: 86_400, h: 3600, m: 60 }[part[2] as "d" | "h" | "m"],
					0,
				)
			: null;
		windows.push({
			id,
			reportedPct: Number(match[2]),
			resetsAt: seconds === null ? null : new Date(capturedAt + seconds * 1000).toISOString(),
		});
	}
	return {
		accountKey: params.accountKey,
		capturedAt: params.capturedAt,
		stale: false,
		windows,
		credits: [],
		unknownReason: windows.length === 0 ? "no quota line recognised" : null,
	};
}

function remainingOf(window: PodaQuotaWindowProfile, reading: PodaQuotaWindowReading | undefined): number | null {
	const value = reading?.reportedPct;
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) return null;
	if (window.percentMeaning === "unknown") return null;
	return window.percentMeaning === "used" ? 100 - value : value;
}

const MAX_DATE_MS = 8.64e15;

/** Points spent per hour between readings; a rise means that the window was renewed. */
function rateOf(points: readonly { readonly at: number; readonly remaining: number }[]): number | null {
	let spent = 0;
	let elapsed = 0;
	for (let index = 1; index < points.length; index += 1) {
		const drop = points[index - 1]!.remaining - points[index]!.remaining;
		if (drop < 0) continue;
		spent += drop;
		elapsed += points[index]!.at - points[index - 1]!.at;
	}
	return elapsed > 0 ? (spent * HOUR_MS) / elapsed : null;
}

export function evaluatePodaQuota(params: {
	readonly profile: PodaQuotaProfile;
	/** Any order. Readings of other accounts are ignored. */
	readonly observations: readonly PodaQuotaObservation[];
	readonly now: string;
	/** Expected cost of the next work in points of each window. Absent means unknown. */
	readonly demandPct?: Readonly<Record<string, number>>;
}): PodaQuotaState {
	const { profile } = params;
	const now = Date.parse(params.now);
	if (!Number.isFinite(now)) throw new Error("a quota evaluation needs a valid time");
	const observations = params.observations
		.filter((entry) => entry.accountKey === profile.accountKey && Date.parse(entry.capturedAt) <= now)
		.sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt));
	const latest = observations.at(-1) ?? null;
	const ageSeconds = latest ? (now - Date.parse(latest.capturedAt)) / 1000 : null;
	const fresh = latest !== null && !latest.stale && ageSeconds! <= profile.maxAgeSeconds;

	const windows = profile.windows.map((window): PodaQuotaWindowState => {
		const reading = latest?.windows.find((entry) => entry.id === window.id);
		const reasons: string[] = [];
		let remaining = remainingOf(window, reading);
		const resetAt = reading?.resetsAt ? Date.parse(reading.resetsAt) : Number.NaN;
		const renewed = Number.isFinite(resetAt) && resetAt <= now;
		if (!reading) reasons.push(`${window.id}: no reading`);
		else if (window.percentMeaning === "unknown") {
			reasons.push(`${window.id}: the source does not say if ${reading.reportedPct ?? "?"}% is used or remaining`);
		} else if (remaining === null) reasons.push(`${window.id}: the source gave no valid percentage`);
		if (remaining !== null && renewed) {
			remaining = null;
			reasons.push(`${window.id}: the window was renewed after the last reading`);
		}
		// What is left only goes down until the reset, so an old low reading still holds.
		if (remaining !== null && !fresh && !(remaining <= window.reservePct && Number.isFinite(resetAt))) {
			remaining = null;
			reasons.push(`${window.id}: the reading is ${Math.round(ageSeconds ?? 0)} s old`);
		}
		const points = observations.flatMap((entry) => {
			const value = remainingOf(window, entry.windows.find((candidate) => candidate.id === window.id));
			return value === null ? [] : [{ at: Date.parse(entry.capturedAt), remaining: value }];
		});
		const current = rateOf(points.slice(-3));
		const historical = rateOf(points);
		const spendable = remaining === null ? null : Math.max(0, remaining - window.reservePct);
		const secondsToReset = Number.isFinite(resetAt) && !renewed ? (resetAt - now) / 1000 : null;
		const reserveReached =
			spendable !== null && current !== null && current > 0 ? now + (spendable / current) * HOUR_MS : null;
		const untilReset =
			secondsToReset !== null && current !== null ? (current * secondsToReset) / 3600 : null;
		return {
			id: window.id,
			state:
				remaining === null
					? "unknown"
					: remaining <= 0
						? "exhausted"
						: remaining <= window.reservePct
							? "below_reserve"
							: "ok",
			remainingPct: remaining === null ? null : round(remaining),
			reservePct: window.reservePct,
			spendablePct: spendable === null ? null : round(spendable),
			resetsAt: renewed ? null : (reading?.resetsAt ?? null),
			secondsToReset,
			currentRatePpPerHour: current === null ? null : round(current),
			historicalRatePpPerHour: historical === null ? null : round(historical),
			reserveReachedAt:
				reserveReached !== null && reserveReached < (secondsToReset === null ? MAX_DATE_MS : resetAt)
					? new Date(reserveReached).toISOString()
					: null,
			blocks:
				remaining === null
					? profile.requiredWindows.includes(window.id) && profile.unknownPolicy === "refuse"
					: remaining <= window.reservePct || (params.demandPct?.[window.id] ?? 0) > spendable!,
			expiringPct:
				spendable !== null && untilReset !== null && window.kind !== "rolling" ? round(Math.max(0, spendable - untilReset)) : null,
			reasons,
		};
	});

	const reasons = windows.flatMap((window) => window.reasons);
	if (latest?.unknownReason) reasons.push(latest.unknownReason);
	for (const window of windows.filter((entry) => entry.blocks)) {
		reasons.push(
			window.state === "unknown"
				? `${window.id}: required and unknown`
				: window.state === "ok"
					? `${window.id}: the next work needs ${params.demandPct![window.id]} points and ${window.spendablePct} are spendable`
					: `${window.id}: ${window.remainingPct}% left, reserve ${window.reservePct}%`,
		);
	}
	const known = windows.filter((window) => window.spendablePct !== null);
	return {
		accountKey: profile.accountKey,
		capturedAt: latest?.capturedAt ?? null,
		windows,
		credits: latest?.credits ?? [],
		bindingWindowId:
			known.length === 0
				? null
				: known.reduce((low, window) => (window.spendablePct! < low.spendablePct! ? window : low)).id,
		admissible: !windows.some((window) => window.blocks),
		confidence: known.length === 0 ? "unknown" : known.length === windows.length ? "known" : "partial",
		reasons,
	};
}

export interface PodaQuotaAttribution {
	readonly windowId: string;
	readonly observedPp: number | null;
	readonly missionPp: number | null;
	/** Spent by somebody else on the same account, or not explained. */
	readonly unattributedPp: number | null;
}

/** Splits what an account lost between two readings. A renewal in between makes it unknown. */
export function attributePodaQuotaUse(params: {
	readonly before: PodaQuotaState;
	readonly after: PodaQuotaState;
	/** Conservative estimate of the mission, per window. */
	readonly missionPp: Readonly<Record<string, number>>;
}): readonly PodaQuotaAttribution[] {
	return params.after.windows.map((after) => {
		const before = params.before.windows.find((window) => window.id === after.id);
		const missionPp = params.missionPp[after.id] ?? null;
		const comparable =
			before?.remainingPct != null && after.remainingPct !== null && after.remainingPct <= before.remainingPct;
		const observedPp = comparable ? round(before!.remainingPct! - after.remainingPct!) : null;
		return {
			windowId: after.id,
			observedPp,
			missionPp,
			unattributedPp: observedPp === null || missionPp === null ? null : round(Math.max(0, observedPp - missionPp)),
		};
	});
}
