import assert from "node:assert/strict";
import test from "node:test";
import { buildP053CrossExecutorPrepSpec } from "../src/poda/p05-2-continuity-prep.js";
import { p053Fixture, verifyP053Stage } from "../src/poda/p05-3-pilot.js";

test("P05.3: D0 dispatch checks reject unchanged, incomplete and regressed outputs", () => {
	const plan = buildP053CrossExecutorPrepSpec();
	assert.equal(plan.liveExecutionAuthorized, false);
	assert.equal(plan.handoffFlow.turn2.effort, "medium");
	assert.equal(plan.handoffFlow.turn2.serviceTier, "fast");
	const { input } = p053Fixture();
	const stage1 = { ...input, bins: ["C", "A", "D"] };
	const stage2 = { ...stage1, manifest: "C:2|A:5|D:3" };
	assert.equal(verifyP053Stage(1, input), false);
	assert.equal(verifyP053Stage(1, stage1), true);
	assert.equal(verifyP053Stage(2, stage1), false);
	assert.equal(verifyP053Stage(2, stage2), true);
	assert.equal(verifyP053Stage(2, { ...stage2, bins: ["A", "C", "D"] }), false);
	assert.equal(verifyP053Stage(2, { ...stage2, manifest: "C:2|D:3|A:5" }), false);
	assert.equal(verifyP053Stage(2, { ...stage2, items: [] }), false);
});
