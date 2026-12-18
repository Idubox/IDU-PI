import assert from "node:assert/strict";
import test from "node:test";
import {
	readPodaUsageReport,
	validatePodaCacheProfile,
	type PodaCachePolicy,
	type PodaUsageCounting,
	type PodaUsageReadOptions,
} from "../src/poda/p07-5-usage-report.js";

const BASE: PodaUsageReadOptions = { counting: "single", cachePolicy: "conservative", bodyBytes: 8_219, maxBytesPerToken: 5, streamEnded: true, truncated: false };
const usage = (fields: unknown) => `data: ${JSON.stringify({ id: "r", model: "m", choices: [], usage: fields })}`;
const text = (content = "more text") => `data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta: { content } }] })}`;
const DONE = "data: [DONE]";
const read = (lines: readonly string[], options: Partial<PodaUsageReadOptions> = {}) => readPodaUsageReport(lines.join("\n\n"), { ...BASE, ...options });
const whole = { prompt_tokens: 2_000, completion_tokens: 10, total_tokens: 2_010, prompt_tokens_details: { cached_tokens: 0 } };
const charged = (lines: readonly string[], options: Partial<PodaUsageReadOptions> = {}) => {
	const report = read(lines, options);
	return report.usable ? [report.gross, report.fresh] : report.reason;
};

test("one whole report that ends the answer is charged by its figures", () => {
	assert.deepEqual(charged([text("ok"), usage(whole), DONE]), [2_010, 2_010]);
	assert.deepEqual(charged([text("ok"), usage(whole)]), [2_010, 2_010], "the provider closed the stream itself");
	// The same report repeated is still one report.
	assert.deepEqual(charged([usage(whole), usage(whole), DONE]), [2_010, 2_010]);
	// The event that carries the report may carry text too: its report counts it.
	const withText = `data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta: { content: "end" }, finish_reason: "stop" }], usage: whole })}`;
	assert.deepEqual(charged([withText, DONE]), [2_010, 2_010]);
	// A closing event without generated content does not reopen the answer.
	const closing = `data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta: {}, finish_reason: "stop" }] })}`;
	assert.deepEqual(charged([usage(whole), closing, DONE]), [2_010, 2_010]);
});

test("the seven cases of the independent review are unusable or charged safely", () => {
	assert.equal(charged([usage(whole), usage({ prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 })]), "several different reports for one answer");
	assert.equal(charged([usage(whole), usage({ prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 })], { counting: "cumulative" }), "input changed between cumulative reports");
	assert.equal(charged([usage({ prompt_tokens: 2_000 }), usage({ completion_tokens: 10 })]), "several different reports for one answer");
	assert.equal(charged([usage({ prompt_tokens: 2_000 }), usage({ completion_tokens: 10 })], { counting: "cumulative" }), "a later report without input");
	const cached = (a: number | null, b: number | null) => usage({ ...whole, prompt_tokens_details: a === null ? undefined : { cached_tokens: a }, cache_read_input_tokens: b ?? undefined });
	assert.equal(charged([cached(500, 0), cached(1_500, null)]), "two different cached values in one report");
	assert.equal(charged([cached(0, null), cached(null, 1_500)], { counting: "cumulative" }), "cached changed between cumulative reports");
	// A written cache larger than the input cannot be inside it: it is charged as outside, never as inside.
	assert.deepEqual(charged([usage({ ...whole, cache_creation_input_tokens: 5_000 })]), [7_010, 7_010]);
	assert.equal(read([usage({ ...whole, cache_creation_input_tokens: 5_000 })], { cachePolicy: "inside_input" }).profileContradicted, true);
	assert.equal(charged([usage({ prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 10 })]), "a sum beyond exact integers");
	assert.equal(charged([usage({ prompt_tokens: Number.MAX_SAFE_INTEGER - 10, completion_tokens: 11, total_tokens: Number.MAX_SAFE_INTEGER })]), "a sum beyond exact integers");
	assert.equal(charged([usage({ ...whole, completion_tokens: 1, total_tokens: 2_001 }), text()], { streamEnded: false }), "generated content after the last report");
	assert.equal(charged([usage({ ...whole, completion_tokens: 1, total_tokens: 2_001 }), text()]), "generated content after the last report");
	// 7 and 7b: a cached part that may be outside the input is charged as outside, unless a profile says otherwise.
	const apart = { prompt_tokens: 2_000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 1_500 } };
	assert.deepEqual(charged([usage(apart), DONE]), [3_510, 2_010]);
	assert.deepEqual(charged([usage({ ...apart, total_tokens: 2_010 }), DONE]), [3_510, 2_010]);
	assert.deepEqual(charged([usage({ ...apart, total_tokens: 3_510 }), DONE]), [3_510, 2_010]);
});

test("a cancelled answer counts only with [DONE] after its last report", () => {
	const cancelled = { streamEnded: false };
	assert.deepEqual(charged([usage(whole), DONE], cancelled), [2_010, 2_010]);
	assert.equal(charged([usage(whole)], cancelled), "no evidence that the answer finished");
	assert.equal(charged([text()], cancelled), "no usage report");
	assert.equal(charged([usage(whole), text(), DONE], cancelled), "generated content after the last report");
	assert.equal(charged([usage(whole), DONE, usage(whole)], cancelled), "data after [DONE]");
	assert.equal(charged([usage(whole), DONE], { truncated: true }), "a stream longer than what was kept");
});

test("anything generated after the last report makes it partial", () => {
	const after = (delta: object) => [usage(whole), `data: ${JSON.stringify({ id: "r", model: "m", choices: [{ delta }] })}`, DONE];
	for (const [name, delta] of Object.entries({
		text: { content: "x" },
		reasoning: { reasoning_content: "thinking" },
		"tool call": { tool_calls: [{ index: 0, function: { name: "read" } }] },
		"tool arguments only": { tool_calls: [{ index: 0, function: { arguments: "{\"path\":\"a\"}" } }] },
		refusal: { refusal: "no" },
		"text parts": { content: [{ type: "text", text: "x" }] },
	})) assert.equal(charged(after(delta)), "generated content after the last report", name);
	assert.equal(charged([usage(whole), `data: ${JSON.stringify({ choices: [{ text: "legacy" }] })}`, DONE]), "generated content after the last report");
	assert.equal(charged([usage(whole), "data: {not json", DONE]), "an event that is not JSON");
	assert.equal(charged([usage(whole), `data: ${JSON.stringify({ id: "other", choices: [] })}`, DONE]), "two different id values in one answer");
	assert.equal(charged([usage(whole), `data: ${JSON.stringify({ model: "other", choices: [] })}`, DONE]), "two different model values in one answer");
});

test("a copy of the report never counts what was generated after the first one", () => {
	const repeated = (extra: object) => `data: ${JSON.stringify({ id: "r", model: "m", usage: whole, ...extra })}`;
	const tool = { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "{\"path\":\"a\"}" } }] } }] };
	const content = { choices: [{ delta: { content: "x".repeat(20_000) } }] };
	for (const counting of ["single", "cumulative"] as const) {
		for (const [name, lines] of Object.entries({
			"content, then an identical report": [usage(whole), text("x".repeat(20_000)), usage(whole), DONE],
			"tool arguments, then an identical report": [usage(whole), `data: ${JSON.stringify({ id: "r", model: "m", ...tool })}`, usage(whole), DONE],
			"content inside the event that repeats the report": [usage(whole), repeated(content), DONE],
			"tool arguments inside the event that repeats the report": [usage(whole), repeated(tool), DONE],
		})) assert.equal(read(lines, { counting }).usable, false, `${counting}: ${name}`);
	}
	assert.equal(charged([usage(whole), text(), usage(whole), DONE]), "generated content after the report, followed by a copy of it");
	assert.equal(charged([usage(whole), text(), usage(whole), DONE], { counting: "cumulative" }), "generated content that the next cumulative report does not count");
	// A cumulative report that grows after the content counts it; a copy without content is harmless.
	const at = (output: number) => usage({ ...whole, completion_tokens: output, total_tokens: 2_000 + output });
	assert.deepEqual(charged([at(4), text(), at(10), DONE], { counting: "cumulative" }), [2_010, 2_010]);
	assert.deepEqual(charged([usage(whole), usage(whole), DONE]), [2_010, 2_010]);
	const step = (input: number, output: number) => usage({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output });
	assert.equal(charged([step(2_000, 4), text(), step(0, 0), DONE], { counting: "incremental" }), "generated content that no increment counts");
});

test("each report is checked alone", () => {
	for (const [name, fields] of Object.entries({
		negative: { ...whole, prompt_tokens: -1 },
		fraction: { ...whole, completion_tokens: 0.5 },
		text: { ...whole, total_tokens: "2010" },
		"not an object": "2010",
		"details not an object": { ...whole, prompt_tokens_details: 5 },
		"total alone": { total_tokens: 2_010 },
		"total of something else": { ...whole, total_tokens: 2_011 },
		"two cached values": { ...whole, cache_read_input_tokens: 1 },
	})) assert.equal(read([usage(fields), DONE]).usable, false, name);
	assert.equal(charged([usage({ ...whole, prompt_tokens: 0, total_tokens: 10 }), DONE]), "an input of zero");
	assert.equal(charged([usage({ completion_tokens: 10 }), DONE]), "a report without input or output");
	assert.equal(charged([usage({ ...whole, prompt_tokens: null, completion_tokens: null, total_tokens: null })]), "a report without input or output");
});

test("cumulative reports may only grow, increments are added", () => {
	const at = (output: number) => usage({ ...whole, completion_tokens: output, total_tokens: 2_000 + output });
	assert.deepEqual(charged([at(1), text(), at(5), text(), at(10), DONE], { counting: "cumulative" }), [2_010, 2_010]);
	assert.equal(charged([at(5), at(1), DONE], { counting: "cumulative" }), "output changed between cumulative reports");
	assert.equal(charged([at(1), at(10), DONE]), "several different reports for one answer");
	const step = (input: number, output: number) => usage({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output });
	assert.deepEqual(charged([step(2_000, 4), text(), step(0, 6), DONE], { counting: "incremental" }), [2_010, 2_010]);
	assert.equal(charged([step(2_000, 4), usage({ prompt_tokens: 0, completion_tokens: 6 }), DONE], { counting: "incremental" }), "a total in some increments only");
	assert.equal(charged([step(Number.MAX_SAFE_INTEGER - 5, 0), step(10, 0), DONE], { counting: "incremental" }), "the input or its cache in more than one increment");
	assert.equal(charged([step(2_000, 4), usage({ prompt_tokens: 0, completion_tokens: 6, total_tokens: 6, prompt_tokens_details: { cached_tokens: 1_900 } }), DONE], { counting: "incremental" }), "the input or its cache in more than one increment");
	assert.equal(charged([step(0, Number.MAX_SAFE_INTEGER - 5), step(2_000, 10), DONE], { counting: "incremental" }), "a sum beyond exact integers");
});

test("a cache profile charges the cached part as inside only while nothing contradicts it", () => {
	const profile = { cachePolicy: "inside_input" as const };
	const cached = { prompt_tokens: 2_000, completion_tokens: 10, total_tokens: 2_010, prompt_tokens_details: { cached_tokens: 1_500 } };
	assert.deepEqual(charged([usage(cached), DONE], profile), [2_010, 510]);
	const outside = read([usage({ ...cached, total_tokens: 3_510 }), DONE], profile);
	assert.deepEqual([outside.gross, outside.fresh, outside.profileContradicted], [3_510, 2_010, true]);
	// Too few input tokens for the body: the cached part was probably outside.
	const thin = read([usage({ ...cached, prompt_tokens: 1_500, total_tokens: 1_510, prompt_tokens_details: { cached_tokens: 900 } }), DONE], profile);
	assert.deepEqual([thin.gross, thin.fresh, thin.profileContradicted], [2_410, 1_510, true]);
});

test("a cache profile is refused when it has no provenance, has expired or lasts too long", () => {
	const now = Date.parse("2026-12-17T00:00:00Z");
	const good = { semantics: "inside_input" as const, provenance: "71 requests of 2026-12-17", measuredAt: "2026-12-17T00:00:00Z", expiresAt: "2026-12-24T00:00:00Z" };
	assert.deepEqual(validatePodaCacheProfile(good, now), []);
	assert.match(validatePodaCacheProfile({ ...good, provenance: " " }, now).join(), /provenance/);
	assert.match(validatePodaCacheProfile({ ...good, expiresAt: "2026-12-16T00:00:00Z" }, now).join(), /expired/);
	assert.match(validatePodaCacheProfile({ ...good, expiresAt: "2027-06-01T00:00:00Z" }, now).join(), /at most 14 days/);
	assert.deepEqual(validatePodaCacheProfile({ ...good, measuredAt: "2026-12-16T23:59:59.500Z" }, now), []);
	// Each case is refused for its own reason, not by accident of another rule.
	for (const [name, change, reason] of [
		["measured in the future", { measuredAt: "2026-12-25T00:00:00Z", expiresAt: "2026-12-30T00:00:00Z" }, /measured in the future/],
		["expires before it was measured, both in the future", { measuredAt: "2026-12-25T00:00:00Z", expiresAt: "2026-12-20T00:00:00Z" }, /expires before it was measured/],
		["expires when it was measured", { measuredAt: "2026-12-16T00:00:00Z", expiresAt: "2026-12-16T00:00:00Z" }, /expires before it was measured/],
		["expires before it was measured, in the past", { measuredAt: "2026-12-16T00:00:00Z", expiresAt: "2026-12-10T00:00:00Z" }, /expires before it was measured/],
		["not an ISO time", { measuredAt: "Dec 17 2026", expiresAt: "Dec 20 2026" }, /measuredAt must be a UTC time.*expiresAt must be a UTC time/],
		["a day that does not exist", { measuredAt: "2026-02-30T00:00:00Z" }, /measuredAt must be a UTC time/],
		["a date without time or zone", { expiresAt: "2026-12-20" }, /expiresAt must be a UTC time/],
		["a local time", { expiresAt: "2026-12-20T00:00:00+03:00" }, /expiresAt must be a UTC time/],
		["not a string", { measuredAt: 1_766_000_000_000 }, /measuredAt must be a UTC time/],
		["other semantics", { semantics: "outside" }, /semantics must be inside_input/],
	] as const) assert.match(validatePodaCacheProfile({ ...good, ...change } as never, now).join("; "), reason, name);
	assert.match(validatePodaCacheProfile(good, Number.NaN).join(), /no valid current time/);
});

// Random answers from a provider that knows its true cost, then broken on purpose.
function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}
type Truth = { gross: number; fresh: number; outside: boolean; totalShowsOutside: boolean; cached: number };
function answer(next: () => number, counting: PodaUsageCounting): { lines: string[]; truth: Truth } {
	const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
	const outside = next() < 0.3;
	const realInput = int(1_700, 2_300);
	const cached = next() < 0.6 ? int(1, Math.floor(realInput * 0.9)) : 0;
	const written = outside && next() < 0.3 ? int(1, Math.min(300, realInput - cached - 1)) : 0;
	const output = int(1, 200);
	const input = outside ? realInput - cached - written : realInput;
	const totalStyle = ["none", "parts", "full"][int(0, 2)];
	const total = (reportedInput: number, reportedOutput: number, parts: number) =>
		totalStyle === "none" ? undefined : reportedInput + reportedOutput + (totalStyle === "full" && outside ? parts : 0);
	const fields = (reportedInput: number, reportedOutput: number, first: boolean) => ({
		prompt_tokens: reportedInput,
		completion_tokens: reportedOutput,
		total_tokens: total(reportedInput, reportedOutput, first ? cached + written : 0),
		...(first || counting !== "incremental" ? { prompt_tokens_details: { cached_tokens: cached }, ...(written ? { cache_creation_input_tokens: written } : {}) } : {}),
	});
	const lines = [text("start")];
	if (counting === "single") lines.push(usage(fields(input, output, true)));
	else if (counting === "cumulative") {
		// Content comes before each report, so every report counts at least one more token.
		const steps = [int(0, output - 1), output];
		for (const value of steps) lines.push(text(), usage(fields(input, value, true)));
	} else {
		const first = int(0, output - 1);
		lines.push(usage(fields(input, first, true)), text(), usage(fields(0, output - first, false)));
	}
	lines.push(DONE);
	return {
		lines,
		truth: { gross: realInput + output, fresh: realInput - cached + output, outside, totalShowsOutside: totalStyle === "full" && outside && cached + written > 0, cached },
	};
}

test("random valid answers keep their figures, and are never charged below their true cost", () => {
	const next = random(20261217);
	const seen = { exact: 0, conservativeAbove: 0, profileBelow: 0 };
	for (let round = 0; round < 3_000; round += 1) {
		const counting = (["single", "cumulative", "incremental"] as const)[round % 3];
		const { lines, truth } = answer(next, counting);
		const conservative = read(lines, { counting });
		assert.equal(conservative.usable, true, `${round}: ${conservative.reason}`);
		assert.ok(conservative.gross! >= truth.gross && conservative.fresh! >= truth.fresh, `${round}: conservative charged below the truth`);
		if (conservative.gross === truth.gross && conservative.fresh === truth.fresh) seen.exact += 1;
		else {
			seen.conservativeAbove += 1;
			// The only excess is a cached part that the report cannot place.
			assert.equal(conservative.gross! - truth.gross, truth.outside ? 0 : truth.cached, `${round}: unexpected excess`);
		}
		const profiled = read(lines, { counting, cachePolicy: "inside_input" as PodaCachePolicy });
		assert.equal(profiled.usable, true);
		if (!truth.outside) assert.deepEqual([profiled.gross, profiled.fresh], [truth.gross, truth.fresh], `${round}: profile on an inside provider`);
		else if (profiled.gross! < truth.gross) seen.profileBelow += 1; // case 7b: the profile is wrong and nothing shows it
	}
	assert.ok(seen.exact > 1_000 && seen.conservativeAbove > 300 && seen.profileBelow > 0, JSON.stringify(seen));
});

test("random breakage never makes a report look cheaper than the answer was", () => {
	const next = random(424242);
	const breakers: Record<string, (lines: string[]) => { lines: string[]; options?: Partial<PodaUsageReadOptions>; unusable?: boolean }> = {
		"cancelled before [DONE]": (lines) => ({ lines: lines.slice(0, -1), options: { streamEnded: false }, unusable: true }),
		"text after the report": (lines) => ({ lines: [...lines.slice(0, -1), text(), DONE], unusable: true }),
		"tool arguments after the report": (lines) => ({ lines: [...lines.slice(0, -1), `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ function: { arguments: "{}" } }] } }] })}`, DONE], unusable: true }),
		// For increments a smaller report is one more increment: it can only add.
		"a smaller report at the end": (lines) => ({ lines: [...lines.slice(0, -1), usage({ prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }), DONE], unusable: !lines.some((line) => line.includes('"prompt_tokens":0')) }),
		"another response mixed in": (lines) => ({ lines: [...lines.slice(0, -1), `data: ${JSON.stringify({ id: "x2", choices: [] })}`, DONE], unusable: true }),
		"data after [DONE]": (lines) => ({ lines: [...lines, text()], unusable: true }),
		"a cached value added at the end": (lines) => ({ lines: [...lines.slice(0, -1), usage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, prompt_tokens_details: { cached_tokens: 1_900 } }), DONE], unusable: true }),
		"content, then a copy of the last report": (lines) => {
			const last = lines.filter((line) => line.includes('"usage"')).at(-1)!;
			return { lines: [...lines.slice(0, -1), text("x".repeat(500)), last, DONE], unusable: !last.includes('"prompt_tokens":0') };
		},
		"a fraction": (lines) => ({ lines: lines.map((line) => line.replace(/"completion_tokens":(\d+)/, '"completion_tokens":$1.5')), unusable: true }),
		"a negative count": (lines) => ({ lines: lines.map((line) => line.replace(/"prompt_tokens":(\d+)/, '"prompt_tokens":-$1')), unusable: true }),
		"shuffled events": (lines) => ({ lines: [...lines.slice(0, -1)].sort(() => next() - 0.5).concat(DONE) }),
		"a report dropped": (lines) => ({ lines: lines.filter((line, index) => !(line.includes('"usage"') && index === lines.findIndex((item) => item.includes('"usage"')))) }),
	};
	let unusable = 0;
	for (let round = 0; round < 3_000; round += 1) {
		const counting = (["single", "cumulative", "incremental"] as const)[round % 3];
		const { lines, truth } = answer(next, counting);
		const names = Object.keys(breakers);
		const name = names[Math.floor(next() * names.length)];
		const broken = breakers[name](lines);
		for (const cachePolicy of ["conservative", "inside_input"] as const) {
			const report = read(broken.lines, { counting, cachePolicy, ...broken.options });
			if (broken.unusable) assert.equal(report.usable, false, `${round} ${name}: should be unusable`);
			if (!report.usable) {
				unusable += 1;
				continue;
			}
			// Usable after breaking: never below the truth, except the known gap of a wrong cache profile.
			if (cachePolicy === "inside_input" && truth.outside && !truth.totalShowsOutside) continue;
			// A dropped increment really loses figures; it stays a known limit of incremental counting.
			if (name === "a report dropped" && counting === "incremental") continue;
			assert.ok(report.gross! >= truth.gross, `${round} ${name} ${cachePolicy}: ${report.gross} < ${truth.gross}`);
		}
	}
	assert.ok(unusable > 2_000, String(unusable));
});
