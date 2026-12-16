import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendPodaExperience,
	readPodaExperiences,
	summarizePodaExperiences,
	type PodaExperienceClose,
	type PodaExperienceOpen,
} from "../src/poda/survival/cerebelo-experience.js";
import { P07_SERVICE_WINDOW_PROVENANCE, type P07ExperienceProvenance } from "../src/poda/p07-policy.js";
import { buildPodaCockpitExtension, PODA_COCKPIT_EXTENSION_VERSION } from "../src/poda/survival/cockpit-extension.js";
import { createPodaProviderHealth, PODA_DEFAULT_HEALTH_PROFILE, viewPodaProviderHealth } from "../src/poda/survival/provider-health.js";

const open = (id: string, decision: string, extra: Partial<PodaExperienceOpen> = {}): PodaExperienceOpen => ({
	kind: "decision",
	experienceId: id,
	at: "2026-12-16T10:00:00.000Z",
	topic: "wait_or_migrate",
	conditions: { taskClass: "code", hour: "10" },
	decision,
	alternatives: ["the other one"],
	predictedCost: 100,
	uncertainty: "few samples",
	provenance: P07_SERVICE_WINDOW_PROVENANCE,
	assignment: "observed",
	source: "real",
	shadowOnly: true,
	...extra,
});
const close = (id: string, cost: number, extra: Partial<PodaExperienceClose> = {}): PodaExperienceClose => ({
	kind: "outcome",
	experienceId: id,
	at: "2026-12-16T11:00:00.000Z",
	cost,
	verifiedUnits: 1,
	corrections: 0,
	independentVerdict: "passed",
	evidenceRef: "probe.json",
	...extra,
});

function ledger(t: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "poda-experience-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const path = join(root, "experience.jsonl");
	const add = (decision: string, count: number, cost: number, extra: Partial<PodaExperienceOpen> = {}, end: Partial<PodaExperienceClose> = {}) => {
		for (let index = 0; index < count; index += 1) {
			const id = `${decision}-${index}`;
			appendPodaExperience(path, open(id, decision, extra));
			appendPodaExperience(path, close(id, cost, end));
		}
	};
	return { path, add, summary: () => summarizePodaExperiences(readPodaExperiences(path)) };
}

test("one experience never becomes a rule", (t) => {
	const { add, summary } = ledger(t);
	add("migrate", 1, 50);
	const [only] = summary();
	assert.equal(only!.evidence, "insufficient");
	assert.equal(only!.proposal, null);
	assert.throws(() => summarizePodaExperiences([], 1), /never enough/);
});

test("an unpinned service window gives a correlation, never a cause", (t) => {
	const { add, summary } = ledger(t);
	add("migrate", 5, 50, { assignment: "randomized_pair" });
	add("wait", 5, 100, { assignment: "randomized_pair" });
	const [result] = summary();
	assert.equal(result!.evidence, "correlational");
	assert.equal(result!.eligibleForReview, false);
	assert.equal(result!.operationalAuthority, false);
	assert.match(result!.limits.join(), /not pinned to a revision/);
	assert.match(result!.proposal!, /review migrate before wait/);
});

test("a cause needs a pinned revision and a draw, and simulated data is never eligible", (t) => {
	const pinned = { provenance: "revision_pinned" as P07ExperienceProvenance, assignment: "randomized_pair" as const };
	const real = ledger(t);
	real.add("migrate", 5, 50, pinned);
	real.add("wait", 5, 100, pinned);
	assert.deepEqual([real.summary()[0]!.evidence, real.summary()[0]!.eligibleForReview], ["causal", true]);
	const simulated = ledger(t);
	simulated.add("migrate", 5, 50, { ...pinned, source: "simulated" });
	simulated.add("wait", 5, 100, { ...pinned, source: "simulated" });
	assert.equal(simulated.summary()[0]!.eligibleForReview, false);
});

test("a cheap model that fails does not win by its price", (t) => {
	const { add, summary } = ledger(t);
	add("cheap", 5, 10, {}, { independentVerdict: "failed", verifiedUnits: 0 });
	add("costly", 5, 100);
	const [result] = summary();
	assert.equal(result!.proposal, null);
	assert.equal(result!.options.find((option) => option.decision === "cheap")!.medianCostPerUnit, null);
});

test("the ledger is append-only, closes once and refuses secrets", (t) => {
	const { path, add } = ledger(t);
	add("migrate", 2, 50);
	assert.throws(() => appendPodaExperience(path, close("migrate-0", 1)), /is not open/);
	appendPodaExperience(path, open("odd", "wait"));
	for (const extra of [{ at: "not a date" }, { cost: -1 }, { cost: NaN }, { verifiedUnits: -1 }, { independentVerdict: "great" as never }]) {
		assert.throws(() => appendPodaExperience(path, close("odd", 1, extra)), /valid/);
	}
	assert.throws(() => appendPodaExperience(path, open("migrate-0", "x")), /already exists/);
	assert.throws(() => appendPodaExperience(path, open("x", "y", { uncertainty: "" })), /uncertainty/);
	assert.throws(() => appendPodaExperience(path, open("x", ["sk", "ant", "api03", "A".repeat(95)].join("-"))), /secrets/);
	appendPodaExperience(path, open("z", "migrate"));
	assert.throws(() => appendPodaExperience(path, close("z", 1, { evidenceRef: null })), /needs its evidence/);
	writeFileSync(path, readFileSync(path, "utf8").replace('"cost":50', '"cost":5'));
	assert.throws(() => readPodaExperiences(path), /does not continue the chain/);
});

test("the cockpit extension keeps unknown apart from zero and reports a shared provider", () => {
	const target = { provider: "a", account: "a:1", endpoint: "https://a.invalid", model: "m1", effort: "off", harness: "pi" };
	const agent = (agentId: string) => ({
		agentId,
		target,
		requestedIdentity: { provider: "a", model: "m1", revision: null },
		observedIdentity: null,
		observedEffort: null,
		health: viewPodaProviderHealth(createPodaProviderHealth(target), "2026-12-16T10:00:00.000Z", PODA_DEFAULT_HEALTH_PROFILE),
		quota: null,
		context: null,
	});
	const view = buildPodaCockpitExtension({ missionId: "m1", agents: [agent("one"), agent("two")], decision: null });
	assert.deepEqual(view.agents[0]!.health.tokensPerSecond, { known: false, value: null });
	assert.deepEqual(view.agents[0]!.observedModel, { known: false, value: null });
	assert.equal(view.agents[0]!.headline, "a m1 | unknown | speed unknown | next: unknown");
	assert.match(view.alerts.join(), /every agent depends on the same provider/);
	assert.equal(view.inferenceConsumedByObserver, false);
	assert.equal(PODA_COCKPIT_EXTENSION_VERSION, 1);
});
