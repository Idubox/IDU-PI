/**
 * PODA survival - does a percentage of a panel mean used or remaining?
 *
 * It compares what the operator saw with one reading of the account taken at the
 * same moment. It reads no account: both sides are given. A figure that fits
 * both meanings, or neither, stays unknown.
 */
import { isPodaTime } from "./survival-ledger.js";

export interface PodaQuotaRawReading {
	readonly source: string;
	readonly capturedAt: string;
	readonly windows: readonly { readonly id: string; readonly used: number | null; readonly cap: number | null; readonly resetsAt: string | null }[];
	/** Credits left. Null when the source did not give them. */
	readonly creditsLeft: { readonly monthly: number | null; readonly purchased: number | null; readonly free: number | null };
}

export interface PodaPanelObservation {
	readonly observedAt: string;
	readonly windows: readonly { readonly id: string; readonly pct: number; readonly note?: string }[];
}

export interface PodaPanelWindowComparison {
	readonly id: string;
	readonly panelPct: number;
	readonly readingUsedPct: number | null;
	readonly unit: "credits";
	readonly denominator: { readonly value: number | null; readonly source: "reported" | "stated_by_operator" | "unknown" };
	readonly meaning: "used" | "remaining" | "unknown";
	readonly confidence: "observed_once" | "none";
	/** Pools that would explain the figure when the denominator is not reported. */
	readonly impliedPool: { readonly ifUsed: number | null; readonly ifRemaining: number | null } | null;
	readonly resetsAt: string | null;
	readonly reasons: readonly string[];
}

export interface PodaPanelComparison {
	readonly schemaVersion: 1;
	readonly source: string;
	readonly capturedAt: string;
	readonly observedAt: string;
	readonly secondsApart: number;
	readonly comparable: boolean;
	readonly windows: readonly PodaPanelWindowComparison[];
}

const round = (value: number): number => Math.round(value * 100) / 100;
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const record = (value: unknown): Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Body of `GET /alpha/billing/credits`. Anything that is not a figure is null, never zero. */
export function podaRawReadingFromCommandCode(payload: unknown, capturedAt: string): PodaQuotaRawReading {
	const root = record(payload);
	const credits = record(root.credits);
	const limits = record(root.windowLimits ?? credits.windowLimits);
	return {
		source: "commandcode GET /alpha/billing/credits",
		capturedAt,
		windows: (
			[
				["5h", "fiveHour"],
				["week", "weekly"],
			] as const
		).map(([id, key]) => {
			const window = record(limits[key]);
			const reset = amount(window.resetAt);
			return { id, used: amount(window.used), cap: amount(window.cap) || null, resetsAt: reset ? new Date(reset).toISOString() : null };
		}),
		creditsLeft: { monthly: amount(credits.monthlyCredits), purchased: amount(credits.purchasedCredits), free: amount(credits.freeCredits) },
	};
}

export function comparePodaPanelWithReading(params: {
	readonly reading: PodaQuotaRawReading;
	readonly panel: PodaPanelObservation;
	/** Use between both moments moves the figures, so they must be close. */
	readonly maxSecondsApart: number;
	/** Credits that the plan includes each cycle, when the operator knows them. */
	readonly planMonthlyCredits?: number | null;
}): PodaPanelComparison {
	const { reading, panel } = params;
	if (!isPodaTime(reading.capturedAt) || !isPodaTime(panel.observedAt)) throw new Error("both moments need a complete date with its zone");
	for (const window of panel.windows) {
		if (!(window.pct >= 0 && window.pct <= 100)) throw new Error(`panel figure of ${window.id} is not a percentage`);
	}
	const secondsApart = Math.abs(Date.parse(reading.capturedAt) - Date.parse(panel.observedAt)) / 1000;
	const comparable = secondsApart <= params.maxSecondsApart;
	return {
		schemaVersion: 1,
		source: reading.source,
		capturedAt: reading.capturedAt,
		observedAt: panel.observedAt,
		secondsApart,
		comparable,
		windows: panel.windows.map((seen): PodaPanelWindowComparison => {
			const reasons: string[] = [];
			const window = reading.windows.find((entry) => entry.id === seen.id);
			const { monthly, purchased, free } = reading.creditsLeft;
			const left = seen.id === "month" && monthly !== null && purchased !== null && free !== null ? monthly + purchased + free : null;
			const plan = amount(params.planMonthlyCredits) || null;
			// Same pool as the /usage screen of command-code 1.96.3: the plan, plus purchased and free credits.
			const monthPool = left !== null && plan !== null ? Math.max(plan, monthly!) + purchased! + free! : null;
			const pool = seen.id === "month" ? monthPool : (window?.cap ?? null);
			const used = seen.id === "month" ? (pool !== null && left !== null ? pool - left : null) : (window?.used ?? null);
			const usedPct = used !== null && pool !== null && used >= 0 ? (used / pool) * 100 : null;
			// The panel shows whole points and may round either way.
			const near = (value: number): boolean => Math.abs(value - seen.pct) <= 1;
			const fitsUsed = usedPct !== null && near(usedPct);
			const fitsRemaining = usedPct !== null && near(100 - usedPct);
			if (!comparable) reasons.push(`the two moments are ${Math.round(secondsApart)} s apart`);
			if (/resetting/i.test(seen.note ?? "")) reasons.push("the window was being renewed in the panel");
			if (usedPct === null) reasons.push(seen.id === "month" ? "the credits of a whole cycle are not in the reading" : "the reading has no use and cap for it");
			else if (fitsUsed && fitsRemaining) reasons.push("near 50% both meanings fit: repeat it at another moment");
			else if (!fitsUsed && !fitsRemaining) reasons.push("neither meaning fits: another account, an old panel or another denominator");
			const meaning = reasons.length > 0 ? "unknown" : fitsUsed ? "used" : "remaining";
			const share = seen.pct / 100;
			return {
				id: seen.id,
				panelPct: seen.pct,
				readingUsedPct: usedPct === null ? null : round(usedPct),
				unit: "credits",
				denominator: { value: pool, source: pool === null ? "unknown" : seen.id === "month" ? "stated_by_operator" : "reported" },
				meaning,
				confidence: meaning === "unknown" ? "none" : "observed_once",
				impliedPool:
					seen.id === "month" && left !== null
						? { ifUsed: share < 1 ? round(left / (1 - share)) : null, ifRemaining: share > 0 ? round(left / share) : null }
						: null,
				resetsAt: window?.resetsAt ?? null,
				reasons,
			};
		}),
	};
}
