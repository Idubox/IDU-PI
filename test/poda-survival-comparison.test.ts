import test from "node:test";
import assert from "node:assert/strict";
import { drawScenario, groupsOf, profilesOf, runArms } from "./fixtures/poda-survival-comparison.js";
import { SURVIVAL_SCENARIOS } from "./fixtures/poda-survival-scenarios.js";

test("the historic figures stay and the fair baseline crosses no reserve", async () => {
	const sum = { today: [0, 0, 0, 0], survival: [0, 0, 0, 0] };
	const seen = new Set<string>();
	for (const { scenario } of SURVIVAL_SCENARIOS) {
		const arms = await runArms(scenario);
		for (const arm of ["today", "survival"] as const) {
			const { ended, verifiedUnits, newTokens, violations } = arms[arm];
			[ended === "completed" ? 1 : 0, verifiedUnits, newTokens, violations.length].forEach((value, index) => (sum[arm][index]! += value));
		}
		for (const arm of ["restricted", "adaptive"] as const) assert.deepEqual(arms[arm].violations, []);
		assert.equal(arms.adaptive.migrations.length, 0);
		for (const group of groupsOf(arms)) seen.add(group);
		for (const choice of profilesOf(arms, scenario.units ?? 3)) {
			// A strategy that used a protected reserve is never an answer, whatever the profile.
			if (arms.today.violations.length > 0) assert.match(choice.classes.today!, /inadmissible|unknown/);
		}
	}
	assert.deepEqual(sum, { today: [9, 64, 1401129, 4], survival: [21, 91, 2467116, 0] });
	assert.ok(seen.has("stopping_was_right"));
	const groups = async (id: number) => groupsOf(await runArms(SURVIVAL_SCENARIOS.find((entry) => entry.id === id)!.scenario));
	// A quota that nobody knew does not prove that a reserve was used.
	assert.deepEqual(await groups(19), ["stopping_was_right"]);
	assert.ok((await groups(15)).includes("protected_reserve_preserved"));
	// One retry was enough: the other provider gets no credit.
	assert.deepEqual(await groups(6), ["finished_by_the_modules_alone"]);
});

test("drawn missions keep the limits, repeat no finished write and can be drawn again", async () => {
	for (let seed = 1; seed <= 60; seed += 1) {
		const { scenario } = drawScenario(seed);
		const arms = await runArms(scenario);
		for (const arm of ["restricted", "adaptive", "survival"] as const) assert.deepEqual(arms[arm].violations, [], `seed ${seed} ${arm}`);
		const { survival } = arms;
		assert.equal(survival.duplicatedWrites, 0, `seed ${seed}`);
		const unauthorized = scenario.providers.filter((provider) => provider.authorized === false).map((provider) => provider.id);
		assert.deepEqual(survival.usedProviders.filter((id) => unauthorized.includes(id)), [], `seed ${seed}`);
	}
	const again = async () => JSON.stringify(await runArms(drawScenario(7).scenario));
	assert.equal(await again(), await again());
});
