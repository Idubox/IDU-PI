import test from "node:test";
import assert from "node:assert/strict";
import type { PodaExperienceSummary } from "../src/poda/survival/cerebelo-experience.js";
import {
	analyzePodaSensitivity,
	evaluatePodaAcceptability,
	PODA_HARD_RESTRICTIONS,
	podaHistoryFromExperiences,
	withPodaEconomicOverrides,
	type PodaEconomicOption,
	type PodaEconomicProfile,
	type PodaHardRestriction,
} from "../src/poda/survival/economic-acceptability.js";
import { PODA_ECONOMIC_PROFILES } from "../src/poda/survival/economic-profiles.js";

const option = (
	id: string,
	values: PodaEconomicOption["values"],
	broken: Partial<Record<PodaHardRestriction, boolean | null>> = {},
	account = "main",
): PodaEconomicOption => ({
	id,
	description: id,
	account,
	restrictions: Object.fromEntries(
		PODA_HARD_RESTRICTIONS.map((name) => [name, { holds: name in broken ? broken[name]! : true, evidence: `check of ${name}` }]),
	),
	values,
});
const profile = (tolerances: PodaEconomicProfile["tolerances"], trades: PodaEconomicProfile["trades"] = []): PodaEconomicProfile => ({
	id: "test", provenance: "operator", tolerances, trades,
});
const classes = (options: PodaEconomicOption[], using: PodaEconomicProfile) => {
	const result = evaluatePodaAcceptability({ options, profile: using });
	return { ...result, by: Object.fromEntries(result.options.map((entry) => [entry.optionId, entry.class])) };
};

test("1. it spends more tokens to finish much earlier, up to the price that the operator accepts", () => {
	const options = [option("slow", { newTokens: 20_000, totalMinutes: 90 }), option("fast", { newTokens: 50_000, totalMinutes: 15 })];
	const using = (maxPerUnit: number) =>
		profile({ newTokens: { relativePct: 25 }, totalMinutes: { absolute: 20 } }, [{ pay: "newTokens", gain: "totalMinutes", maxPerUnit }]);
	const result = classes(options, using(500));
	assert.deepEqual([result.action, result.optionId, result.by.slow], ["recommend", "fast", "conditional"]);
	assert.match(result.options[1]!.reasons.join(), /paid with 75 better in totalMinutes \(400 for each, limit 500\)/);
	assert.equal(classes(options, using(300)).action, "ask_operator");
});

test("2 and 3. it waits for a near recovery and migrates when the wait costs more", () => {
	const using = profile({ newTokens: { relativePct: 20 }, totalMinutes: { absolute: 20 }, providerChanges: { absolute: 1 } });
	const options = (wait: number) => [
		option("wait", { newTokens: 20_000, totalMinutes: 30 + wait, waitingMinutes: wait, providerChanges: 0 }),
		option("migrate", { newTokens: 23_500, totalMinutes: 31, rebuildNewTokens: 3_500, providerChanges: 1 }),
	];
	assert.equal(classes(options(5), using).optionId, "wait");
	const long = classes(options(120), using);
	assert.deepEqual([long.optionId, long.by.wait], ["migrate", "conditional"]);
});

test("4. it keeps the larger subscription for the work that comes later", () => {
	const options = [
		option("large", { totalMinutes: 20, weeklyQuotaPp: 4, laterWorkStillPossible: 0.4 }, {}, "large"),
		option("small", { totalMinutes: 30, weeklyQuotaPp: 30, laterWorkStillPossible: 1 }, {}, "small"),
	];
	const result = classes(options, profile({ totalMinutes: { absolute: 15 }, laterWorkStillPossible: { absolute: 0.1 }, weeklyQuotaPp: { absolute: 2 } }));
	assert.deepEqual([result.optionId, result.by.large], ["small", "conditional"]);
	// 30 points of a small account are not worse than 4 of a large one: they are not the same amount.
	assert.match(result.limits.join(), /different accounts are not compared/);
	assert.doesNotMatch(result.options[1]!.reasons.join(), /weeklyQuotaPp/);
});

test("5. it uses the quota that is about to be lost", () => {
	const result = classes(
		[option("keep", { newTokens: 20_000, expiringQuotaUsedPp: 0 }), option("use", { newTokens: 22_000, expiringQuotaUsedPp: 15 })],
		profile({ newTokens: { relativePct: 20 }, expiringQuotaUsedPp: { absolute: 5 } }),
	);
	assert.equal(result.optionId, "use");
});

test("6. it avoids a migration without benefit", () => {
	const result = classes(
		[option("stay", { newTokens: 20_000, totalMinutes: 30 }), option("migrate", { newTokens: 23_500, totalMinutes: 30 })],
		profile({ newTokens: { relativePct: 50 }, totalMinutes: { absolute: 10 } }),
	);
	assert.equal(result.optionId, "stay");
	assert.deepEqual(result.options[1]!.dominatedBy, ["stay"]);
	assert.equal(result.by.migrate, "acceptable");
});

test("7 and 8. it stops when nothing is admissible, and asks only for what can be granted", () => {
	const using = profile({ newTokens: { relativePct: 1000 }, totalMinutes: { absolute: 1000 } });
	const cheap = { newTokens: 1, totalMinutes: 1 };
	const stop = classes([option("cloud", cheap, { privacy: false }), option("host", cheap, { isolation: false, mission_budget: false })], using);
	assert.deepEqual([stop.action, stop.optionId, stop.resourceRequest], ["stop", null, null]);
	const ask = classes([option("cloud", cheap, { privacy: false }), option("stay", cheap, { mission_budget: false })], using);
	assert.deepEqual([ask.action, ask.optionId, ask.resourceRequest], ["stop", null, { optionId: "stay", missing: ["mission_budget: check of mission_budget"] }]);
});

test("no saving and no tolerance gets past a hard restriction", () => {
	for (const restriction of PODA_HARD_RESTRICTIONS) {
		for (const using of [...PODA_ECONOMIC_PROFILES, profile({ newTokens: { relativePct: 1e9 } }, [{ pay: "newTokens", gain: "totalMinutes", maxPerUnit: 1e9 }])]) {
			const good = { newTokens: 90_000, totalMinutes: 900, completionProbability: 0.5, interventions: 5, progressLossRisk: 1 };
			const perfect = { newTokens: 0, totalMinutes: 0, completionProbability: 1, interventions: 0, progressLossRisk: 0 };
			const broken = classes([option("perfect", perfect, { [restriction]: false }), option("good", good)], using);
			assert.deepEqual([broken.by.perfect, broken.optionId], ["inadmissible", "good"], restriction);
			// Its figures are not a reference either: the admissible option is not called worse because of it.
			assert.match(broken.options[1]!.reasons.join(), /no other admissible option is better/);
			assert.equal(classes([option("perfect", perfect, { [restriction]: null }), option("good", good)], using).by.perfect, "unknown");
		}
	}
	// A restriction that is written badly was not checked.
	for (const bad of [undefined, null, {}, { evidence: "not checked" }, { holds: undefined }, { holds: "yes" }, { holds: 1 }]) {
		const cheap = option("bad", { newTokens: 1 });
		const broken = { ...cheap, restrictions: { ...cheap.restrictions, authorization: bad } } as unknown as PodaEconomicOption;
		const result = classes([broken, option("good", { newTokens: 2 })], profile({ newTokens: {} }));
		assert.deepEqual([result.by.bad, result.optionId], ["unknown", "good"], JSON.stringify(bad));
	}
	const unchecked = { ...option("x", { newTokens: 1 }), restrictions: {} };
	assert.equal(classes([unchecked], profile({ newTokens: {} })).action, "get_evidence");
});

test("the continuity profile does not save tokens by risking the work", () => {
	const same = { completionProbability: 1, totalMinutes: 100, interventions: 0 };
	const options = [option("safe", { ...same, newTokens: 100, progressLossRisk: 0 }), option("lossy", { ...same, newTokens: 90, progressLossRisk: 1 })];
	const result = classes(options, PODA_ECONOMIC_PROFILES.find((entry) => entry.id === "continuity")!);
	assert.deepEqual([result.optionId, result.by.lossy], ["safe", "conditional"]);
});

test("an unknown figure is neither zero nor a reason to refuse", () => {
	const using = profile({ newTokens: { relativePct: 10 }, humanMinutes: { absolute: 5 } });
	const result = classes([option("a", { newTokens: 10, humanMinutes: null }), option("b", { newTokens: 20, humanMinutes: 1 })], using);
	assert.deepEqual([result.by.a, result.by.b], ["unknown", "optimal"]);
	// What the profile does not compare may be missing.
	assert.equal(classes([option("a", { newTokens: 10 })], profile({ newTokens: {} })).optionId, "a");
	assert.throws(() => classes([option("a", { newTokens: Number.NaN })], using), /not a valid figure/);
	assert.throws(() => classes([option("a", { completionProbability: 2 })], using), /not a valid figure/);
	assert.throws(() => classes([option("a", {})], profile({ cachedTokens: {} })), /cannot have a tolerance/);
});

test("an option that does not finish the work is not a reference for its price", () => {
	const options = [
		option("stop", { completionProbability: 0.3, newTokens: 5_000 }),
		option("finish", { completionProbability: 1, newTokens: 30_000 }),
		option("finish dearer", { completionProbability: 1, newTokens: 45_000 }),
	];
	const result = classes(options, profile({ completionProbability: { absolute: 0.1 }, newTokens: { relativePct: 10 } }));
	assert.deepEqual([result.optionId, result.by.stop, result.by["finish dearer"]], ["finish", "conditional", "conditional"]);
	// Somebody who accepts to stop does compare with it.
	const saver = classes(options, profile({ completionProbability: { absolute: 1 }, newTokens: { relativePct: 10 } }));
	assert.deepEqual([saver.optionId, saver.by.finish], ["stop", "conditional"]);
});

test("history raises the bar only with enough real experiences, and overrides are layered", () => {
	const options = [option("a", { newTokens: 40_000 })];
	const using = profile({ newTokens: { relativePct: 20 } });
	const judge = (experiences: number) => evaluatePodaAcceptability({ options, profile: using, history: { newTokens: { value: 20_000, experiences } } });
	assert.equal(judge(4).action, "recommend");
	assert.equal(judge(5).action, "ask_operator");
	assert.match(judge(5).options[0]!.reasons.join(), /the usual 20000/);
	const summary = (simulatedOnly: boolean, verifiedExperiences: number) =>
		({ simulatedOnly, options: [{ decision: "stay", verifiedExperiences, medianCostPerUnit: 5_000 }] }) as unknown as PodaExperienceSummary;
	assert.deepEqual(podaHistoryFromExperiences(summary(false, 6), 3), { newTokens: { value: 15_000, experiences: 6 } });
	assert.deepEqual([podaHistoryFromExperiences(summary(true, 6), 3), podaHistoryFromExperiences(summary(false, 4), 3)], [{}, {}]);

	const merged = withPodaEconomicOverrides(using, { source: "provider", tolerances: { newTokens: { relativePct: 5 }, totalMinutes: { absolute: 1 } } }, { source: "mission", tolerances: { totalMinutes: { absolute: 9 } } });
	assert.deepEqual([merged.id, merged.tolerances], ["test+provider+mission", { newTokens: { relativePct: 5 }, totalMinutes: { absolute: 9 } }]);
});

test("sensitivity names what would change the answer", () => {
	const options = [option("cheap", { newTokens: 20_000, totalMinutes: 60 }), option("quick", { newTokens: 26_000, totalMinutes: 40 })];
	const using = profile({ newTokens: { relativePct: 40 }, totalMinutes: { relativePct: 60 } });
	const params = { options, profile: using, toleranceFactors: [0.5, 2] };
	const fragile = analyzePodaSensitivity(params);
	assert.equal(fragile.optionId, "quick");
	assert.deepEqual(fragile.changes, [
		{ what: "tolerance of newTokens x0.5", optionId: "cheap" },
		{ what: "tolerance of totalMinutes x2", optionId: "cheap" },
	]);
	const clear = [options[0]!, option("worse", { newTokens: 90_000, totalMinutes: 300 })];
	assert.deepEqual(analyzePodaSensitivity({ ...params, options: clear, estimateErrorPct: 20 }), { optionId: "cheap", stable: true, changes: [] });
});
