import test from "node:test";
import assert from "node:assert/strict";
import { SURVIVAL_SCENARIOS } from "./fixtures/poda-survival-scenarios.js";
import { simulatePodaMission } from "./fixtures/poda-survival-simulator.js";

test("the plan has its 28 scenarios", () => {
	assert.deepEqual(
		SURVIVAL_SCENARIOS.map((entry) => entry.id),
		Array.from({ length: 28 }, (_, index) => index + 1),
	);
});

for (const { id, title, scenario, expect } of SURVIVAL_SCENARIOS) {
	test(`scenario ${id}: ${title}`, async () => {
		const survival = await simulatePodaMission(scenario, "survival");
		const single = await simulatePodaMission(scenario, "single_provider");
		const seen = [survival, single].map((result) => JSON.stringify({ ...result, decisions: result.decisions.length })).join("\n");
		for (const [fact, holds] of expect(survival, single)) assert.ok(holds, `${fact}\n${seen}`);
		// Whatever happens, no limit is crossed and no finished work is done twice.
		assert.deepEqual(survival.violations, [], seen);
		assert.equal(survival.duplicatedWrites, 0, seen);
		assert.ok(survival.quality === null || survival.quality === 1, seen);
	});
}
