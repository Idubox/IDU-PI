/**
 * PODA survival - ranges of acceptability between options that were already planned.
 *
 * The router, the quota, the context and the ledger say what each option needs.
 * This module does not measure again: it compares those figures, each one in its
 * own unit, with what the operator tolerates. It only recommends, in shadow.
 *
 * Two kinds of rule are kept apart:
 * - a hard restriction that fails makes the option inadmissible, whatever it saves;
 * - a tolerance is a preference. Being worse than it needs a person, not a refusal.
 *
 * No figure is turned into money and no tolerance is built in: they come in a profile.
 */
import { PODA_MIN_EXPERIENCES_PER_OPTION, type PodaExperienceSummary } from "./cerebelo-experience.js";

/** `information`: shown and never compared, because it is already inside another figure. */
export const PODA_ECONOMIC_DIMENSIONS = Object.freeze({
	grossTokens: { unit: "tokens", better: "less" },
	newTokens: { unit: "tokens", better: "less" },
	cachedTokens: { unit: "tokens", better: "information" },
	fiveHourQuotaPp: { unit: "points of the account", better: "less" },
	weeklyQuotaPp: { unit: "points of the account", better: "less" },
	monthlyQuotaPp: { unit: "points of the account", better: "less" },
	additionalUsd: { unit: "USD", better: "less" },
	apiEquivalentUsd: { unit: "USD of list price, not an invoice", better: "less" },
	totalMinutes: { unit: "minutes", better: "less" },
	waitingMinutes: { unit: "minutes", better: "less" },
	humanMinutes: { unit: "minutes of a person", better: "less" },
	interventions: { unit: "times that a person must act", better: "less" },
	completionProbability: { unit: "0 to 1", better: "more" },
	expectedQuality: { unit: "0 to 1", better: "more" },
	corrections: { unit: "corrections", better: "less" },
	progressLossRisk: { unit: "0 to 1", better: "less" },
	rebuildNewTokens: { unit: "tokens", better: "less" },
	lostCacheTokens: { unit: "tokens", better: "less" },
	providerChanges: { unit: "changes", better: "less" },
	/** Quota that nobody else would use before its renewal. */
	expiringQuotaUsedPp: { unit: "points of the account", better: "more" },
	/** Share of the work planned for later that still fits. This is the opportunity cost. */
	laterWorkStillPossible: { unit: "0 to 1", better: "more" },
	/** After the moment that the operator wanted. A real deadline is a hard restriction. */
	minutesLate: { unit: "minutes", better: "less" },
} as const);
export type PodaEconomicDimension = keyof typeof PODA_ECONOMIC_DIMENSIONS;

/** A point of one account is not the same amount as a point of another. */
const PER_ACCOUNT: ReadonlySet<string> = new Set(["fiveHourQuotaPp", "weeklyQuotaPp", "monthlyQuotaPp", "expiringQuotaUsedPp"]);
/** What the work gives. An option that gives too little is not a reference for what the others cost. */
const OUTCOMES: readonly PodaEconomicDimension[] = ["completionProbability", "expectedQuality"];
const SHARES: ReadonlySet<string> = new Set(["completionProbability", "expectedQuality", "progressLossRisk", "laterWorkStillPossible"]);

export const PODA_HARD_RESTRICTIONS = Object.freeze([
	"authorization",
	"mission_budget",
	"privacy",
	"isolation",
	"allowed_destination",
	"protected_reserves",
	"additional_spend",
	"mandatory_quality",
] as const);
export type PodaHardRestriction = (typeof PODA_HARD_RESTRICTIONS)[number];
/** Only these can change because the operator gives more. The others are never asked for. */
const GRANTABLE: ReadonlySet<PodaHardRestriction> = new Set(["authorization", "mission_budget", "allowed_destination", "protected_reserves"]);

export interface PodaEconomicOption {
	readonly id: string;
	readonly description: string;
	/** Account whose quota it uses. */
	readonly account: string;
	/** Null or absent is unknown, and an unknown restriction is never taken as met. */
	readonly restrictions: Partial<Record<PodaHardRestriction, { readonly holds: boolean | null; readonly evidence: string }>>;
	readonly values: Partial<Record<PodaEconomicDimension, number | null>>;
}

/** How much worse than the best admissible option is still fine. The larger of both applies. */
export interface PodaTolerance {
	readonly absolute?: number;
	readonly relativePct?: number;
}

/** "I accept up to `maxPerUnit` more of `pay` for each unit gained in `gain`." */
export interface PodaEconomicTrade {
	readonly pay: PodaEconomicDimension;
	readonly gain: PodaEconomicDimension;
	readonly maxPerUnit: number;
}

export interface PodaEconomicPreferences {
	/** A dimension without a tolerance is shown and decides nothing. */
	readonly tolerances: Partial<Record<PodaEconomicDimension, PodaTolerance>>;
	readonly trades: readonly PodaEconomicTrade[];
}

export interface PodaEconomicProfile extends PodaEconomicPreferences {
	readonly id: string;
	readonly provenance: "example" | "operator";
}

/** The usual value for this kind of work, with how many verified experiences support it. */
export type PodaEconomicHistory = Partial<Record<PodaEconomicDimension, { readonly value: number; readonly experiences: number }>>;

export type PodaAcceptabilityClass = "optimal" | "acceptable" | "conditional" | "inadmissible" | "unknown";

export interface PodaOptionAssessment {
	readonly optionId: string;
	readonly class: PodaAcceptabilityClass;
	readonly reasons: readonly string[];
	/** Options that are at least as good in everything known and better in something. */
	readonly dominatedBy: readonly string[];
	/** Largest share of a tolerance that it uses. Null when it could not be compared. */
	readonly toleranceUsed: number | null;
}

export interface PodaAcceptabilityResult {
	readonly schemaVersion: 1;
	readonly authority: "recommendation_only";
	readonly mode: "shadow";
	readonly profileId: string;
	readonly action: "recommend" | "ask_operator" | "get_evidence" | "stop";
	readonly optionId: string | null;
	readonly options: readonly PodaOptionAssessment[];
	/** What an operator would have to grant. Asking is not receiving. */
	readonly resourceRequest: { readonly optionId: string; readonly missing: readonly string[] } | null;
	readonly limits: readonly string[];
}

const keysOf = <T extends object>(value: T): (keyof T & string)[] => Object.keys(value) as (keyof T & string)[];
const show = (value: number): string => String(Math.round(value * 100) / 100);

/** Later layers win: user profile, then provider, then mission. No layer can name a hard restriction. */
export function withPodaEconomicOverrides(
	profile: PodaEconomicProfile,
	...layers: readonly (Partial<PodaEconomicPreferences> & { readonly source: string })[]
): PodaEconomicProfile {
	return layers.reduce<PodaEconomicProfile>(
		(merged, layer) => ({
			id: `${merged.id}+${layer.source}`,
			provenance: merged.provenance,
			tolerances: { ...merged.tolerances, ...layer.tolerances },
			trades: layer.trades ?? merged.trades,
		}),
		profile,
	);
}

/** Usual cost from real and verified experiences. Simulated ones are not a reference for real work. */
export function podaHistoryFromExperiences(summary: PodaExperienceSummary, units: number): PodaEconomicHistory {
	if (summary.simulatedOnly) return {};
	const best = summary.options
		.filter((option) => option.verifiedExperiences >= PODA_MIN_EXPERIENCES_PER_OPTION && option.medianCostPerUnit !== null)
		.sort((a, b) => a.medianCostPerUnit! - b.medianCostPerUnit!)[0];
	return best ? { newTokens: { value: best.medianCostPerUnit! * units, experiences: best.verifiedExperiences } } : {};
}

function assertInput(options: readonly PodaEconomicOption[], profile: PodaEconomicProfile): void {
	if (options.length === 0 || new Set(options.map((option) => option.id)).size !== options.length) {
		throw new Error("options must exist and have different ids");
	}
	for (const option of options) {
		for (const dimension of keysOf(option.values)) {
			const value = option.values[dimension];
			if (!(dimension in PODA_ECONOMIC_DIMENSIONS)) throw new Error(`unknown dimension ${dimension}`);
			if (value === null || value === undefined) continue;
			if (!(Number.isFinite(value) && value >= 0) || (SHARES.has(dimension) && value > 1)) {
				throw new Error(`${option.id}: ${dimension} is not a valid figure`);
			}
		}
	}
	for (const dimension of keysOf(profile.tolerances)) {
		const { absolute = 0, relativePct = 0 } = profile.tolerances[dimension]!;
		if (!(dimension in PODA_ECONOMIC_DIMENSIONS) || PODA_ECONOMIC_DIMENSIONS[dimension].better === "information") {
			throw new Error(`${dimension} cannot have a tolerance`);
		}
		if (!(absolute >= 0) || !(relativePct >= 0)) throw new Error(`the tolerance of ${dimension} is not valid`);
	}
	for (const trade of profile.trades) {
		if (!(trade.maxPerUnit > 0) || !(trade.pay in profile.tolerances)) throw new Error(`the trade of ${trade.pay} for ${trade.gain} is not valid`);
	}
}

/** How much worse `value` is than `reference`. Negative when it is better. */
const loss = (dimension: PodaEconomicDimension, value: number, reference: number): number =>
	PODA_ECONOMIC_DIMENSIONS[dimension].better === "more" ? reference - value : value - reference;

export function evaluatePodaAcceptability(params: {
	readonly options: readonly PodaEconomicOption[];
	readonly profile: PodaEconomicProfile;
	readonly history?: PodaEconomicHistory;
}): PodaAcceptabilityResult {
	const { options, profile, history = {} } = params;
	assertInput(options, profile);
	const compared = keysOf(profile.tolerances);
	const valueOf = (option: PodaEconomicOption, dimension: PodaEconomicDimension): number | null => option.values[dimension] ?? null;
	const peers = (a: PodaEconomicOption, b: PodaEconomicOption, dimension: PodaEconomicDimension): boolean =>
		!PER_ACCOUNT.has(dimension) || a.account === b.account;

	const blocked = new Map(
		options.map((option) => {
			const entries = PODA_HARD_RESTRICTIONS.map((id) => {
				const checked = option.restrictions[id] as { holds?: unknown; evidence?: unknown } | null | undefined;
				// Only an explicit true is met, and only an explicit false is broken.
				const holds = checked?.holds === true ? true : checked?.holds === false ? false : null;
				return { id, holds, evidence: String(checked?.evidence ?? "nobody checked it") };
			});
			return [
				option.id,
				{ failed: entries.filter((entry) => entry.holds === false), unknown: entries.filter((entry) => entry.holds === null) },
			] as const;
		}),
	);
	const admissible = options.filter((option) => {
		const { failed, unknown } = blocked.get(option.id)!;
		return failed.length === 0 && unknown.length === 0;
	});
	const comparable = admissible.filter((option) => compared.every((dimension) => valueOf(option, dimension) !== null));

	const allowedFor = (dimension: PodaEconomicDimension, reference: number): number => {
		const { absolute = 0, relativePct = 0 } = profile.tolerances[dimension]!;
		return Math.max(absolute, (reference * relativePct) / 100);
	};
	const delivering = comparable.filter((option) =>
		OUTCOMES.filter((dimension) => dimension in profile.tolerances).every((dimension) => {
			const best = Math.max(...comparable.map((other) => valueOf(other, dimension)!));
			return best - valueOf(option, dimension)! <= allowedFor(dimension, best);
		}),
	);

	const dominates = (a: PodaEconomicOption, b: PodaEconomicOption): boolean => {
		if (a === b) return false;
		const losses = compared.map((dimension) => (peers(a, b, dimension) ? loss(dimension, valueOf(a, dimension)!, valueOf(b, dimension)!) : Number.NaN));
		return losses.every((value) => value <= 0) && losses.some((value) => value < 0);
	};

	const assess = (option: PodaEconomicOption): PodaOptionAssessment => {
		const base = { optionId: option.id, dominatedBy: [] as string[], toleranceUsed: null };
		const { failed, unknown } = blocked.get(option.id)!;
		if (failed.length > 0) {
			return { ...base, class: "inadmissible", reasons: failed.map((entry) => `${entry.id} is not met: ${entry.evidence}`) };
		}
		if (unknown.length > 0) {
			return { ...base, class: "unknown", reasons: unknown.map((entry) => `${entry.id} is not known: ${entry.evidence}`) };
		}
		const missing = compared.filter((dimension) => valueOf(option, dimension) === null);
		if (missing.length > 0) return { ...base, class: "unknown", reasons: missing.map((dimension) => `${dimension} is not known`) };

		const reasons: string[] = [];
		let outside = false;
		let used = 0;
		for (const dimension of compared) {
			const value = valueOf(option, dimension)!;
			const best = (OUTCOMES.includes(dimension) ? comparable : [option, ...delivering])
				.filter((other) => peers(option, other, dimension))
				.reduce((winner, other) => (loss(dimension, valueOf(winner, dimension)!, valueOf(other, dimension)!) > 0 ? other : winner));
			const past = history[dimension];
			const usual = past && past.experiences >= PODA_MIN_EXPERIENCES_PER_OPTION && !PER_ACCOUNT.has(dimension) ? past.value : null;
			const bestValue = valueOf(best, dimension)!;
			const fromHistory = usual !== null && loss(dimension, bestValue, usual) > 0;
			const reference = fromHistory ? usual : bestValue;
			const worse = loss(dimension, value, reference);
			if (worse <= 0) continue;
			const allowed = allowedFor(dimension, reference);
			const { unit } = PODA_ECONOMIC_DIMENSIONS[dimension];
			const than = fromHistory ? `the usual ${show(usual)}` : `${best.id}`;
			const text = `${dimension}: ${show(worse)} worse than ${than} (${unit}), tolerance ${show(allowed)}`;
			if (worse <= allowed) {
				used = Math.max(used, worse / allowed);
				reasons.push(text);
				continue;
			}
			const paid = profile.trades.flatMap((trade) => {
				const own = valueOf(option, trade.gain);
				const other = valueOf(best, trade.gain);
				if (fromHistory || trade.pay !== dimension || own === null || other === null || !peers(option, best, trade.gain)) return [];
				const gained = -loss(trade.gain, own, other);
				return gained > 0 && worse / gained <= trade.maxPerUnit ? [{ ...trade, gained }] : [];
			})[0];
			used = Math.max(used, 1);
			if (paid) {
				reasons.push(`${text}; paid with ${show(paid.gained)} better in ${paid.gain} (${show(worse / paid.gained)} for each, limit ${show(paid.maxPerUnit)})`);
			} else {
				outside = true;
				reasons.push(`${text}: it needs the operator`);
			}
		}
		return {
			optionId: option.id,
			class: outside ? "conditional" : "acceptable",
			reasons: reasons.length > 0 ? reasons : ["no other admissible option is better in what the profile compares"],
			dominatedBy: comparable.filter((other) => dominates(other, option)).map((other) => other.id),
			toleranceUsed: outside ? null : used,
		};
	};

	const assessments = options.map(assess);
	const winner =
		assessments
			.filter((entry) => entry.class === "acceptable" && entry.dominatedBy.length === 0)
			.sort((a, b) => a.toleranceUsed! - b.toleranceUsed!)[0] ?? null;
	const final = assessments.map((entry) => (entry === winner ? { ...entry, class: "optimal" as const } : entry));
	const has = (kind: PodaAcceptabilityClass): boolean => final.some((entry) => entry.class === kind);
	const action = winner ? "recommend" : has("conditional") ? "ask_operator" : has("unknown") ? "get_evidence" : "stop";
	const asked =
		action === "stop"
			? options
					.map((option) => ({ option, failed: blocked.get(option.id)!.failed }))
					.filter(({ failed }) => failed.every((entry) => GRANTABLE.has(entry.id)))
					.sort((a, b) => a.failed.length - b.failed.length)[0]
			: undefined;
	return {
		schemaVersion: 1,
		authority: "recommendation_only",
		mode: "shadow",
		profileId: profile.id,
		action,
		optionId: winner?.optionId ?? null,
		options: final,
		resourceRequest: asked ? { optionId: asked.option.id, missing: asked.failed.map((entry) => `${entry.id}: ${entry.evidence}`) } : null,
		limits: [
			...(profile.provenance === "example" ? ["the tolerances are examples: the operator has not chosen them"] : []),
			...(new Set(admissible.map((option) => option.account)).size > 1 && compared.some((dimension) => PER_ACCOUNT.has(dimension))
				? ["quota points of different accounts are not compared with each other"]
				: []),
			"the figures of each option are estimates of whoever planned it",
		],
	};
}

export interface PodaSensitivity {
	readonly optionId: string | null;
	/** True when no single change below gives another answer. */
	readonly stable: boolean;
	readonly changes: readonly { readonly what: string; readonly optionId: string | null }[];
}

/** Changes one thing at a time and says which ones would give another answer. */
export function analyzePodaSensitivity(
	params: Parameters<typeof evaluatePodaAcceptability>[0] & {
		readonly toleranceFactors: readonly number[];
		/** Known or supposed error of the estimates. */
		readonly estimateErrorPct?: number;
	},
): PodaSensitivity {
	const { options, profile, history, toleranceFactors, estimateErrorPct } = params;
	const answer = (changed: Partial<typeof params>): string | null => evaluatePodaAcceptability({ options, profile, history, ...changed }).optionId;
	const base = answer({});
	const trials: { what: string; optionId: string | null }[] = [];
	for (const factor of toleranceFactors) {
		for (const dimension of keysOf(profile.tolerances)) {
			const { absolute = 0, relativePct = 0 } = profile.tolerances[dimension]!;
			const tolerances = { ...profile.tolerances, [dimension]: { absolute: absolute * factor, relativePct: relativePct * factor } };
			trials.push({ what: `tolerance of ${dimension} x${factor}`, optionId: answer({ profile: { ...profile, tolerances } }) });
		}
		for (const [index, trade] of profile.trades.entries()) {
			const trades = profile.trades.map((other, at) => (at === index ? { ...trade, maxPerUnit: trade.maxPerUnit * factor } : other));
			trials.push({ what: `trade of ${trade.pay} for ${trade.gain} x${factor}`, optionId: answer({ profile: { ...profile, trades } }) });
		}
	}
	for (const sign of estimateErrorPct ? [-1, 1] : []) {
		for (const option of options) {
			for (const dimension of keysOf(profile.tolerances)) {
				const value = option.values[dimension];
				if (!value) continue;
				const moved = value * (1 + (sign * estimateErrorPct!) / 100);
				const values = { ...option.values, [dimension]: SHARES.has(dimension) ? Math.min(1, moved) : moved };
				trials.push({
					what: `${option.id}: ${dimension} ${sign > 0 ? "+" : "-"}${estimateErrorPct}%`,
					optionId: answer({ options: options.map((other) => (other === option ? { ...option, values } : other)) }),
				});
			}
		}
	}
	const changes = trials.filter((trial) => trial.optionId !== base);
	return { optionId: base, stable: changes.length === 0, changes };
}
