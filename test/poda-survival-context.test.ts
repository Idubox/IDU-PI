import test from "node:test";
import assert from "node:assert/strict";
import { assessPodaContext, type PodaContextAssessmentInput } from "../src/poda/survival/context-assessment.js";
import { findPodaContextProfile, PODA_CONTEXT_PROFILES, type PodaContextProfile } from "../src/poda/survival/context-profiles.js";

const pi = PODA_CONTEXT_PROFILES[0]!;
const large: PodaContextProfile = {
	...pi,
	id: "lab/large",
	advertisedContextTokens: 1_000_000,
	configuredContextTokens: 517_000,
	compaction: { control: "on_request", reserveTokens: 16_384, keepRecentTokens: 20_000, summaryOutputTokens: 2000, evidence: "simulated" },
};
const base = (extra: Partial<PodaContextAssessmentInput> = {}): PodaContextAssessmentInput => ({
	profile: pi,
	activeContextTokens: 10_000,
	parts: [
		{ id: "instructions", tokens: 2000, use: "mandatory" },
		{ id: "files", tokens: 5000, use: "needed" },
	],
	cacheReuseRatio: 0.9,
	nextUnit: { id: "u2", requests: 4, growthPerRequest: 500, outputPerRequest: 500, reasoningPerRequest: 0, minimumOutputPerRequest: 200, divisible: true },
	budget: { maxGrossTokens: 400_000, maxNewTokens: 150_000, spentGrossTokens: 20_000, spentNewTokens: 5000, reservedGrossTokens: 0, reservedNewTokens: 0, remainingRequests: 20 },
	freshSession: { contextTokens: 9000, wouldLose: [] },
	missingKnowledge: [],
	engramAvailable: false,
	effortOrOutputAdjustable: false,
	...extra,
});
const budget = (extra: Partial<PodaContextAssessmentInput["budget"]>) => ({ ...base().budget, ...extra });

test("each context figure keeps its own name and an unobserved one is null", () => {
	const { figures } = assessPodaContext(base());
	assert.equal(figures.configuredContextTokens, pi.configuredContextTokens);
	assert.equal(figures.accumulatedGrossTokens, 20_000);
	assert.equal(figures.activeContextTokens, 10_000);
	assert.equal(figures.reusedCacheTokens, 9000);
	assert.equal(figures.unexplainedTokens, 3000);
	assert.equal(figures.neededForNextUnitTokens, 7000 + 4 * 1000);
	const blind = assessPodaContext(base({ activeContextTokens: null, cacheReuseRatio: null }));
	assert.equal(blind.figures.activeContextTokens, null);
	assert.equal(blind.figures.reusedCacheTokens, null);
	assert.notEqual(blind.recommendation, "continue_session");
});

test("a cheap cached session continues, however much the mission accumulated", () => {
	assert.equal(assessPodaContext(base()).recommendation, "continue_session");
	const long = base({ budget: budget({ maxGrossTokens: 5_000_000, spentGrossTokens: 4_000_000 }) });
	assert.equal(assessPodaContext(long).recommendation, "continue_session");
});

test("a 517k window needs a change at 35% of its use, and the same share of a small one does not", () => {
	const early = assessPodaContext(
		base({
			profile: large,
			activeContextTokens: 180_000,
			parts: [{ id: "old logs", tokens: 150_000, use: "redundant" }],
			cacheReuseRatio: 0.5,
			nextUnit: { ...base().nextUnit, requests: 10 },
			freshSession: { contextTokens: null, wouldLose: [] },
			budget: budget({ maxGrossTokens: 5_000_000, maxNewTokens: 3_000_000 }),
		}),
	);
	assert.equal(early.recommendation, "compact");
	const small = assessPodaContext(base({ profile: { ...large, configuredContextTokens: 32_000 }, activeContextTokens: 11_200 }));
	assert.equal(small.recommendation, "continue_session");
});

test("context that fits the window can still be too expensive to admit", () => {
	const result = assessPodaContext(
		base({ activeContextTokens: 28_000, freshSession: { contextTokens: 4000, wouldLose: [] }, budget: budget({ maxNewTokens: 60_000, spentNewTokens: 0 }) }),
	);
	const stay = result.options.find((option) => option.option === "continue_session")!;
	assert.ok(stay.peakContextTokens < result.figures.configuredContextTokens);
	assert.match(stay.reasons.join(), /one token per byte/);
	assert.ok(result.figures.economicallyAdmissibleContextTokens < 28_000);
	assert.equal(result.recommendation, "checkpoint_and_resume");
});

test("a checkpoint or a compaction that loses instructions is not an option", () => {
	const result = assessPodaContext(
		base({ activeContextTokens: 60_000, freshSession: { contextTokens: 3000, wouldLose: ["the public API must not change"] } }),
	);
	const fresh = result.options.find((option) => option.option === "checkpoint_and_resume")!;
	assert.equal(fresh.feasible, false);
	assert.match(fresh.reasons.join(), /it would lose/);
	assert.notEqual(result.recommendation, "checkpoint_and_resume");
});

test("removing the redundant part wins when the checkpoint is larger than what stays", () => {
	const result = assessPodaContext(
		base({
			activeContextTokens: 26_000,
			parts: [{ id: "old outputs", tokens: 20_000, use: "redundant" }],
			cacheReuseRatio: 0.2,
			nextUnit: { ...base().nextUnit, requests: 6 },
		}),
	);
	assert.equal(result.recommendation, "reduce_context");
});

test("Pi in print mode cannot be asked to compact", () => {
	const profile = { ...pi, configuredContextTokens: 517_000, compaction: { ...pi.compaction, summaryOutputTokens: 1000 } };
	const result = assessPodaContext(base({ profile, activeContextTokens: 60_000 }));
	assert.match(result.options.find((option) => option.option === "compact")!.reasons.join(), /only by itself/);
});

test("missing knowledge is recovered from Engram, or stops when there is none", () => {
	const missing = { missingKnowledge: ["the format of the index"] };
	assert.equal(assessPodaContext(base({ ...missing, engramAvailable: true })).recommendation, "recover_from_engram");
	assert.equal(assessPodaContext(base(missing)).recommendation, "stop");
});

test("less output, then fewer requests, then a request for more that only a human can grant", () => {
	const tight = { activeContextTokens: 3000, freshSession: { contextTokens: 3000, wouldLose: [] }, cacheReuseRatio: 0.9 };
	const nextUnit = { ...base().nextUnit, requests: 4, outputPerRequest: 4000, reasoningPerRequest: 3500 };
	const limited = budget({ maxGrossTokens: 100_000, maxNewTokens: 30_000, spentGrossTokens: 0, spentNewTokens: 0 });
	assert.equal(assessPodaContext(base({ ...tight, nextUnit, budget: limited, effortOrOutputAdjustable: true })).recommendation, "adjust_effort_or_output");
	const split = assessPodaContext(base({ ...tight, nextUnit, budget: limited }));
	assert.equal(split.recommendation, "split_task");
	assert.equal(split.resourceRequest, null);
	const stuck = assessPodaContext(base({ ...tight, nextUnit: { ...nextUnit, divisible: false }, budget: limited }));
	assert.equal(stuck.recommendation, "stop");
	assert.equal(stuck.resourceRequest?.requiresHumanAuthorization, true);
	assert.ok(stuck.resourceRequest!.maxNewTokens! > 30_000);
	assert.equal(stuck.authority, "recommendation_only");
	// With what it asked for, the same unit fits: the request is neither short nor invented.
	const { maxGrossTokens, maxNewTokens } = stuck.resourceRequest!;
	const granted = assessPodaContext(
		base({ ...tight, nextUnit: { ...nextUnit, divisible: false }, budget: { ...limited, maxNewTokens: maxNewTokens!, maxGrossTokens: maxGrossTokens ?? limited.maxGrossTokens } }),
	);
	assert.notEqual(granted.recommendation, "stop");
});

test("profiles are found by harness, provider and model together", () => {
	assert.equal(findPodaContextProfile({ harness: "pi", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" })?.id, pi.id);
	assert.equal(findPodaContextProfile({ harness: "opencode", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" }), null);
});

test("figures that are not valid are refused, and what is needed is never removed", () => {
	assert.throws(() => assessPodaContext(base({ nextUnit: { ...base().nextUnit, growthPerRequest: NaN } })), /growthPerRequest/);
	assert.throws(() => assessPodaContext(base({ budget: budget({ spentNewTokens: Infinity }) })), /spentNewTokens/);
	assert.throws(() => assessPodaContext(base({ activeContextTokens: -1 })), /activeContextTokens/);
	const result = assessPodaContext(
		base({ activeContextTokens: 1000, parts: [{ id: "old", tokens: 5000, use: "redundant" }, { id: "needed", tokens: 800, use: "needed" }] }),
	);
	const reduced = result.options.find((option) => option.option === "reduce_context")!;
	assert.ok(reduced.grossTokens >= 4 * 800);
});
