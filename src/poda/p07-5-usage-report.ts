/**
 * PODA P07.5 - what one provider answer cost, read from its stream.
 *
 * Every `usage` object is checked on its own, then all of them together,
 * according to how the provider counts: one report, cumulative reports that
 * can only grow, or increments that are added. Pieces of two reports are
 * never mixed. A report that is not the last thing generated, an answer
 * without evidence that it finished, a contradiction between events and any
 * sum beyond exact integers make the answer unusable: the broker then charges
 * the whole reservation and nothing anchors the next request.
 *
 * The cached part is the one thing a report cannot always settle. When the
 * total does not show whether it is inside the input, the conservative policy
 * charges it as if it were outside. A cache profile may charge it as inside,
 * but only while the profile is in force and no request contradicts it.
 */

export type PodaUsageCounting = "single" | "cumulative" | "incremental";
export type PodaCachePolicy = "conservative" | "inside_input";

/** A measured fact about one provider. It expires, and one request that contradicts it ends it for the mission. */
export interface PodaCacheProfile {
	readonly semantics: "inside_input";
	readonly provenance: string;
	readonly measuredAt: string;
	readonly expiresAt: string;
}

export interface PodaUsageReading {
	readonly counting?: PodaUsageCounting;
	readonly cacheProfile?: PodaCacheProfile | null;
}

export interface PodaUsageReadOptions {
	readonly counting: PodaUsageCounting;
	readonly cachePolicy: PodaCachePolicy;
	readonly bodyBytes: number;
	readonly maxBytesPerToken: number;
	/** The provider closed the stream itself. A cancelled answer needs `[DONE]` instead. */
	readonly streamEnded: boolean;
	/** The broker stopped keeping the stream before its end. */
	readonly truncated: boolean;
}

export interface PodaUsageReport {
	readonly usable: boolean;
	readonly reason: string | null;
	readonly finished: boolean;
	readonly reports: number;
	readonly input: number | null;
	readonly cached: number | null;
	readonly cacheWrite: number | null;
	readonly output: number | null;
	readonly total: number | null;
	/** What is charged when usable. */
	readonly gross: number | null;
	readonly fresh: number | null;
	readonly cacheMeaning: "none" | "inside" | "outside" | "unknown" | null;
	/** The answer contradicts the cache profile: the broker stops using it. */
	readonly profileContradicted: boolean;
}

/** The broker runs this same source inside its container, so it uses nothing from outside the function. */
export function readPodaUsageReport(raw: string, options: PodaUsageReadOptions): PodaUsageReport {
	type Counts = { input: number | null; output: number | null; total: number | null; cached: number | null; cacheWrite: number | null };
	const fields = ["input", "output", "total", "cached", "cacheWrite"] as const;
	const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
	// Exact sums only: a sum that leaves the safe integers is not a figure.
	const add = (...values: number[]): number | null => {
		let sum = 0;
		for (const value of values) {
			sum += value;
			if (!Number.isSafeInteger(sum)) return null;
		}
		return sum;
	};
	const reports: Counts[] = [];
	// Whether something was generated between the previous report and this one.
	const contentBefore: boolean[] = [];
	let done = false;
	let generatedAfter = false;
	let responseId: string | null = null;
	let model: string | null = null;
	let profileContradicted = false;
	const result = (reason: string | null, counts?: Counts, gross?: number | null, fresh?: number | null, cacheMeaning?: PodaUsageReport["cacheMeaning"]): PodaUsageReport => ({
		usable: reason === null,
		reason,
		finished: done || options.streamEnded,
		reports: reports.length,
		input: counts?.input ?? null,
		cached: counts?.cached ?? null,
		cacheWrite: counts?.cacheWrite ?? null,
		output: counts?.output ?? null,
		total: counts?.total ?? null,
		gross: reason === null ? (gross ?? null) : null,
		fresh: reason === null ? (fresh ?? null) : null,
		cacheMeaning: reason === null ? (cacheMeaning ?? null) : null,
		profileContradicted,
	});
	// Anything a model writes: text, reasoning, refusals, tool calls and their arguments.
	const generates = (choices: unknown): boolean =>
		Array.isArray(choices) &&
		choices.some((choice) => {
			if (!isObject(choice)) return true;
			if (typeof choice.text === "string" && choice.text.length > 0) return true;
			return [choice.delta, choice.message].some(
				(part) =>
					part !== undefined &&
					part !== null &&
					(!isObject(part) ||
						Object.entries(part).some(([key, value]) => key !== "role" && value !== null && value !== "" && !(Array.isArray(value) && value.length === 0))),
			);
		});
	// One report alone: whole counts, one cached value, and a total that matches its own parts.
	const readOne = (usage: unknown): Counts | string => {
		if (!isObject(usage)) return "a usage report that is not an object";
		let bad = false;
		const count = (value: unknown): number | null => {
			if (value === undefined || value === null) return null;
			if (Number.isSafeInteger(value) && (value as number) >= 0) return value as number;
			bad = true;
			return null;
		};
		const details = usage.prompt_tokens_details;
		if (details !== undefined && details !== null && !isObject(details)) return "prompt_tokens_details is not an object";
		const counts: Counts = {
			input: count(usage.prompt_tokens),
			output: count(usage.completion_tokens),
			total: count(usage.total_tokens),
			cached: null,
			cacheWrite: count(usage.cache_creation_input_tokens),
		};
		const cachedA = count(isObject(details) ? details.cached_tokens : undefined);
		const cachedB = count(usage.cache_read_input_tokens);
		if (bad) return "a count that is not a whole number from zero";
		if (cachedA !== null && cachedB !== null && cachedA !== cachedB) return "two different cached values in one report";
		counts.cached = cachedA ?? cachedB;
		if (counts.total !== null) {
			if (counts.input === null || counts.output === null) return "a total without its parts";
			const inside = add(counts.input, counts.output);
			const outside = add(counts.input, counts.output, counts.cached ?? 0, counts.cacheWrite ?? 0);
			if (inside === null || outside === null) return "a sum beyond exact integers";
			if (counts.total !== inside && counts.total !== outside) return "a total that matches none of its parts";
		}
		return counts;
	};

	for (const line of String(raw).split(/\r?\n/)) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (!payload) continue;
		if (done) return result("data after [DONE]");
		if (payload === "[DONE]") {
			done = true;
			continue;
		}
		let event: unknown;
		try {
			event = JSON.parse(payload);
		} catch {
			return result("an event that is not JSON");
		}
		if (!isObject(event)) return result("an event that is not an object");
		if (typeof event.id === "string") {
			if (responseId !== null && responseId !== event.id) return result("two different id values in one answer");
			responseId = event.id;
		}
		if (typeof event.model === "string") {
			if (model !== null && model !== event.model) return result("two different model values in one answer");
			model = event.model;
		}
		const generated = generates(event.choices);
		if (event.usage !== undefined && event.usage !== null) {
			const report = readOne(event.usage);
			if (typeof report === "string") return result(report);
			// What this same event generates is before its own report: a later report must count it.
			contentBefore.push(reports.length > 0 && (generatedAfter || generated));
			reports.push(report);
			generatedAfter = false;
		} else if (reports.length > 0 && generated) generatedAfter = true;
	}

	if (reports.length === 0) return result("no usage report");
	let final: Counts;
	if (options.counting === "incremental") {
		// The input and its cache are known once: one increment states them all, together.
		const stating = reports.filter((report) => (report.input ?? 0) + (report.cached ?? 0) + (report.cacheWrite ?? 0) > 0);
		if (stating.length > 1) return result("the input or its cache in more than one increment");
		for (let index = 1; index < reports.length; index += 1) {
			if (contentBefore[index] && !((reports[index].output ?? 0) > 0)) return result("generated content that no increment counts");
		}
		const sum: Counts = { input: null, output: null, total: null, cached: null, cacheWrite: null };
		for (const field of fields) {
			const present = reports.filter((report) => report[field] !== null);
			if (field === "total" && present.length > 0 && present.length < reports.length) return result("a total in some increments only");
			if (present.length === 0) continue;
			const value = add(...present.map((report) => report[field] as number));
			if (value === null) return result("a sum beyond exact integers");
			sum[field] = value;
		}
		final = sum;
	} else {
		for (let index = 1; index < reports.length; index += 1) {
			const [before, after] = [reports[index - 1], reports[index]];
			if (options.counting === "single") {
				if (fields.some((field) => before[field] !== after[field])) return result("several different reports for one answer");
				// One report counts one answer: a copy of it does not count what came after the first.
				if (contentBefore[index]) return result("generated content after the report, followed by a copy of it");
				continue;
			}
			if (contentBefore[index] && (after.output ?? 0) <= (before.output ?? 0)) return result("generated content that the next cumulative report does not count");
			for (const field of fields) {
				if (before[field] === null) continue;
				if (after[field] === null) return result(`a later report without ${field}`);
				// The input and the cache are fixed for one answer; only what is generated grows.
				if (["input", "cached", "cacheWrite"].includes(field) ? after[field] !== before[field] : (after[field] as number) < (before[field] as number)) {
					return result(`${field} changed between cumulative reports`);
				}
			}
		}
		final = reports[reports.length - 1];
	}
	if (final.input === null || final.output === null) return result("a report without input or output", final);
	if (final.input === 0) return result("an input of zero", final);
	if (generatedAfter) return result("generated content after the last report", final);
	if (options.truncated) return result("a stream longer than what was kept", final);
	if (!done && !options.streamEnded) return result("no evidence that the answer finished", final);

	const input = final.input;
	const output = final.output;
	const cached = final.cached ?? 0;
	const written = final.cacheWrite ?? 0;
	const inside = add(input, output);
	const outside = add(input, output, cached, written);
	const outsideFresh = add(input, output, written);
	if (inside === null || outside === null || outsideFresh === null) return result("a sum beyond exact integers", final);
	if (cached + written === 0) return result(null, final, inside, inside, "none");
	if (final.total !== null && final.total === outside) {
		profileContradicted = options.cachePolicy === "inside_input";
		return result(null, final, outside, outsideFresh, "outside");
	}
	if (options.cachePolicy === "inside_input") {
		// The profile holds only while the report could be read that way.
		const consistent = cached <= input && written <= input - cached && input * options.maxBytesPerToken >= options.bodyBytes;
		if (consistent) return result(null, final, inside, add(input - cached, output), "inside");
		profileContradicted = true;
	}
	return result(null, final, outside, outsideFresh, "unknown");
}

/** Reasons to refuse a cache profile before a mission starts. */
export function validatePodaCacheProfile(profile: PodaCacheProfile, nowEpochMs: number): string[] {
	// Repeated here, not shared: the broker carries this function's source alone.
	const maxDays = 14;
	const reasons: string[] = [];
	// Only a full UTC time that names a real instant: no local times, no rolled-over days such as 30 February.
	const instant = (value: unknown): number | null => {
		if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(value)) return null;
		const ms = Date.parse(value);
		return Number.isFinite(ms) && new Date(ms).toISOString() === (value.length === 20 ? value.replace("Z", ".000Z") : value) ? ms : null;
	};
	if (!profile || typeof profile !== "object") return ["cacheProfile is not an object"];
	if (profile.semantics !== "inside_input") reasons.push("cacheProfile.semantics must be inside_input");
	if (typeof profile.provenance !== "string" || !profile.provenance.trim()) reasons.push("cacheProfile needs its provenance");
	const measured = instant(profile.measuredAt);
	const expires = instant(profile.expiresAt);
	if (measured === null) reasons.push("cacheProfile.measuredAt must be a UTC time such as 2026-12-17T00:00:00Z");
	if (expires === null) reasons.push("cacheProfile.expiresAt must be a UTC time such as 2026-12-24T00:00:00Z");
	if (!Number.isFinite(nowEpochMs)) reasons.push("no valid current time to check cacheProfile against");
	if (measured !== null && expires !== null && Number.isFinite(nowEpochMs)) {
		if (measured > nowEpochMs) reasons.push("cacheProfile was measured in the future");
		if (expires <= measured) reasons.push("cacheProfile expires before it was measured");
		if (expires <= nowEpochMs) reasons.push("cacheProfile has expired");
		if (expires - measured > maxDays * 86_400_000) reasons.push(`cacheProfile may last at most ${maxDays} days`);
	}
	return reasons;
}

/** A measurement ages: the provider can change how it counts without notice. */
export const PODA_CACHE_PROFILE_MAX_DAYS = 14;
