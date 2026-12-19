import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPodaContinuityCheckpoint } from "../src/poda/p07-5-context-administration.js";
import { P07_SERVICE_WINDOW_PROVENANCE } from "../src/poda/p07-policy.js";
import {
	hashPodaWorkspaceFile,
	isPodaBudgetNearlySpent,
	planPodaContinuation,
	readPodaContinuityCapsule,
	reconcilePodaOperation,
	savePodaContinuityCapsule,
	validatePodaContinuityCapsule,
	type PodaContinuityCapsuleBody,
	type PodaOperationRecord,
} from "../src/poda/survival/continuity-capsule.js";
import { PODA_MIGRATION_STEPS, runPodaMigration, type PodaMigrationActions, type PodaSessionHandoff } from "../src/poda/survival/continuity-manager.js";
import { podaMultiProviderContractSha256, type PodaMultiProviderContract, type PodaRouterDecision } from "../src/poda/survival/provider-router.js";
import { createPodaSurvivalLedger, isPodaTime, readPodaSurvivalLedger, recordPodaProviderAttempt, savePodaSurvivalLedger, summarizePodaSurvivalLedger } from "../src/poda/survival/survival-ledger.js";

const NOW = "2026-12-16T10:00:00.000Z";
const MANDATORY = ["Never write outside /workspace.", "Do not change the public API."];
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const target = (provider: string) => ({ provider, account: `${provider}:1`, endpoint: `https://${provider}.invalid`, model: "m1", effort: "off", harness: "pi" });

function setup(t: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "poda-capsule-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const workspace = join(root, "workspace");
	mkdirSync(join(workspace, "src"), { recursive: true });
	writeFileSync(join(workspace, "src/a.ts"), "export const a = 1;\n");
	return { workspace, path: join(root, "capsule.json") };
}

const bodyOf = (extra: Partial<PodaContinuityCapsuleBody> = {}): PodaContinuityCapsuleBody => ({
	schemaVersion: 2,
	capsuleId: "capsule-1",
	createdAt: NOW,
	writtenBy: "controller",
	trigger: "provider_change",
	checkpoint: buildPodaContinuityCheckpoint({
		missionId: "m1",
		workUnitId: "u2",
		objective: "Build the observer view.",
		completedWork: ["u1: types"],
		pendingWork: ["u2: view"],
		fileStates: [{ path: "src/a.ts", status: "modified", sha256: sha("export const a = 1;\n"), sizeBytes: 20 }],
		mandatoryInstructions: MANDATORY,
		createdAt: NOW,
		checkpointId: "cp-1",
	}),
	decisions: [{ decision: "Keep one ledger.", rationale: "Two totals could both look valid.", evidenceRef: "test:ledger" }],
	verifiedUnits: [{ id: "u1", evidenceRef: "probe-u1.json" }],
	pendingUnits: [{ id: "u2", description: "view" }],
	requiredTools: ["read", "write"],
	requiredCapabilities: ["streaming"],
	budget: { maxGrossTokens: 200_000, maxNewTokens: 60_000, usedGrossTokens: 30_000, usedNewTokens: 9000 },
	executor: {
		target: target("a"),
		requestedIdentity: { provider: "a", model: "m1", revision: null },
		observedIdentity: { provider: "a", model: "m1", revision: null },
		provenance: P07_SERVICE_WINDOW_PROVENANCE,
	},
	operations: [],
	knowledge: [
		{ class: "verified_conclusion", summary: "The parser accepts empty input.", evidenceRef: "test:parser", expiresAt: null },
		{ class: "temporary_memory", summary: "The build is slow today.", evidenceRef: null, expiresAt: "2026-12-16T09:00:00.000Z" },
		{ class: "worker_proposal", summary: "Maybe split the file.", evidenceRef: null, expiresAt: null },
	],
	...extra,
});

test("a new session continues from the file alone, without Engram, and does not repeat finished work", (t) => {
	const { workspace, path } = setup(t);
	const saved = savePodaContinuityCapsule({ path, body: bodyOf(), mandatoryInstructions: MANDATORY });
	const capsule = readPodaContinuityCapsule({ path, expectedSha256: saved.sha256, mandatoryInstructions: MANDATORY });
	const plan = planPodaContinuation({ capsule, workspacePath: workspace, now: NOW, engramNotes: null });
	assert.equal(plan.canContinue, true, plan.reasons.join());
	assert.deepEqual(plan.nextUnits.map((unit) => unit.id), ["u2"]);
	assert.deepEqual(plan.doNotRepeat, ["u1"]);
	for (const instruction of MANDATORY) assert.ok(plan.context.includes(instruction));
	assert.match(plan.context, /Two totals could both look valid/);
	assert.equal(plan.memorySource, "local_checkpoint");
	assert.match(plan.limitations.join(), /Engram is not available/);
	// Expired notes are left out, and a proposal never looks like a conclusion.
	assert.equal(plan.context.includes("slow today"), false);
	assert.match(plan.context, /UNVERIFIED_NOTES\n- \[worker_proposal\] Maybe split/);
	const withEngram = planPodaContinuation({ capsule, workspacePath: workspace, now: NOW, engramNotes: ["old note"] });
	assert.match(withEngram.context, /UNVERIFIED_NOTES[\s\S]*\[engram\] old note/);
});

test("a changed, truncated or replaced capsule is refused", (t) => {
	const { path } = setup(t);
	const saved = savePodaContinuityCapsule({ path, body: bodyOf(), mandatoryInstructions: MANDATORY });
	const read = (expectedSha256 = saved.sha256) => readPodaContinuityCapsule({ path, expectedSha256, mandatoryInstructions: MANDATORY });
	assert.throws(() => savePodaContinuityCapsule({ path, body: bodyOf(), mandatoryInstructions: MANDATORY }), /already exists/);
	const text = readFileSync(path, "utf8");
	writeFileSync(path, text.replace('"usedNewTokens": 9000', '"usedNewTokens": 10'));
	assert.throws(() => read(), /hash does not match/);
	writeFileSync(path, text.slice(0, 200));
	assert.throws(() => read(), /cannot be read/);
	writeFileSync(path, "null");
	assert.throws(() => read(), /hash does not match/);
	// Valid by itself, but not the one that the controller recorded.
	writeFileSync(path, text);
	assert.throws(() => read("0".repeat(64)), /hash does not match/);
	assert.throws(() => readPodaContinuityCapsule({ path, expectedSha256: saved.sha256, mandatoryInstructions: [...MANDATORY, "New rule."] }), /mandatory instruction is missing/);
});

test("a capsule refuses secrets, conversations, loose decisions and contradictions", (t) => {
	const { path } = setup(t);
	const refuse = (extra: Partial<PodaContinuityCapsuleBody>, reason: RegExp) =>
		assert.match(validatePodaContinuityCapsule(bodyOf(extra), MANDATORY).join("; "), reason);
	const secret = ["sk", "ant", "api03", "A".repeat(95)].join("-");
	refuse({ decisions: [{ decision: secret, rationale: "x", evidenceRef: null }] }, /possible secrets/);
	assert.throws(() => savePodaContinuityCapsule({ path, body: bodyOf({ pendingUnits: [{ id: "u2", description: secret }] }), mandatoryInstructions: MANDATORY }), /possible secrets/);
	assert.equal(existsSync(path), false);
	refuse({ decisions: [{ decision: "x".repeat(2001), rationale: "y", evidenceRef: null }] }, /not conversations/);
	refuse({ decisions: [{ decision: "x", rationale: " ", evidenceRef: null }] }, /no reason/);
	refuse({ pendingUnits: [{ id: "u1", description: "again" }] }, /verified and pending/);
	refuse({ verifiedUnits: [{ id: "u1", evidenceRef: "" }] }, /no evidence/);
	refuse({ knowledge: [{ class: "verified_conclusion", summary: "x", evidenceRef: null, expiresAt: null }] }, /conclusion has no evidence/);
	refuse({ knowledge: [{ class: "temporary_memory", summary: "x", evidenceRef: null, expiresAt: null }] }, /needs an expiry/);
	const { executor } = bodyOf();
	refuse({ executor: { ...executor, observedIdentity: { provider: "a", model: "m1", revision: "1214" } } }, /unpinned service window/);
	refuse({ checkpoint: { ...bodyOf().checkpoint, objective: "Another one." } }, /changed after it was made/);
});

test("an operation is repeated only when the files prove that it did not happen", (t) => {
	const { workspace } = setup(t);
	const write = (sha256Before: string | null, sha256After: string | null, path = "src/a.ts"): PodaOperationRecord => ({
		id: "op",
		tool: "write",
		effect: "workspace_write",
		status: "unknown",
		path,
		sha256Before,
		sha256After,
	});
	const now = hashPodaWorkspaceFile(workspace, "src/a.ts");
	assert.equal(reconcilePodaOperation(write("x", now), now), "done");
	assert.equal(reconcilePodaOperation(write(now, "y"), now), "not_done");
	assert.equal(reconcilePodaOperation(write("x", "y"), now), "unresolved");
	assert.equal(reconcilePodaOperation(write("x", null), now), "unresolved");
	assert.equal(reconcilePodaOperation(write(null, "y", "src/new.ts"), null), "not_done");
	assert.equal(reconcilePodaOperation({ ...write(null, null), effect: "external", path: null }, null), "unresolved");
	assert.equal(reconcilePodaOperation({ ...write(null, null), effect: "none", path: null }, null), "not_done");
	assert.throws(() => hashPodaWorkspaceFile(workspace, "../outside"), /plain relative path/);
	assert.throws(() => hashPodaWorkspaceFile(workspace, "src"), /regular file/);
	mkdirSync(join(workspace, "..", "outside"));
	writeFileSync(join(workspace, "..", "outside", "b.ts"), "secret");
	symlinkSync(join(workspace, "..", "outside"), join(workspace, "linked"), "junction");
	assert.throws(() => hashPodaWorkspaceFile(workspace, "linked/b.ts"), /regular file/);
});

test("files changed by nobody known, and operations without a known result, stop the continuation", (t) => {
	const { workspace, path } = setup(t);
	const before = sha("export const a = 1;\n");
	const after = "export const a = 2;\n";
	const plan = (operations: PodaOperationRecord[], file: string) => {
		rmSync(path, { force: true });
		const capsule = savePodaContinuityCapsule({ path, body: bodyOf({ operations }), mandatoryInstructions: MANDATORY });
		return planPodaContinuation({ capsule, workspacePath: workspace, now: NOW, engramNotes: null });
	};
	writeFileSync(join(workspace, "src/a.ts"), after);
	assert.deepEqual(plan([], path).changedFiles, ["src/a.ts"]);
	const write: PodaOperationRecord = { id: "op1", tool: "write", effect: "workspace_write", status: "unknown", path: "src/a.ts", sha256Before: before, sha256After: sha(after) };
	assert.equal(plan([write], path).canContinue, true, "the cut write explains the new content");
	const sent = plan([write, { id: "mail", tool: "http", effect: "external", status: "unknown", path: null, sha256Before: null, sha256After: null }], path);
	assert.equal(sent.canContinue, false);
	assert.deepEqual(sent.unresolvedOperations, ["mail"]);
});

test("the budget is nearly spent while two more units still fit, not after", () => {
	const nearly = (remainingNewTokens: number) => isPodaBudgetNearlySpent({ remainingNewTokens, remainingGrossTokens: 1e6, nextUnitNewTokens: 5000, nextUnitGrossTokens: 20_000 });
	assert.equal(nearly(10_000), false);
	assert.equal(nearly(9999), true);
});

test("one ledger keeps failed attempts and migrations, and records even above the cap", () => {
	const attempt = (kind: "work" | "failed_attempt" | "migration_rebuild", destinationId: string, tokens: number) => ({
		at: NOW, destinationId, kind, unitId: null, grossTokens: tokens, newTokens: tokens, source: "observed" as const, additionalUsd: 0,
	});
	let ledger = createPodaSurvivalLedger({ missionId: "m1", maxGrossTokens: 1000, maxNewTokens: 1000 });
	for (const entry of [attempt("work", "a", 300), attempt("failed_attempt", "a", 200), attempt("migration_rebuild", "b", 600)]) ledger = recordPodaProviderAttempt(ledger, entry);
	const summary = summarizePodaSurvivalLedger(ledger);
	assert.equal(summary.total.grossTokens, 1100);
	assert.equal(summary.byDestination.a!.grossTokens, 500);
	assert.equal(summary.byKind.failed_attempt!.newTokens, 200);
	assert.equal(summary.remainingNewTokens, 0);
	assert.equal(summary.overBudget, true);
	assert.throws(() => recordPodaProviderAttempt(ledger, attempt("work", "a", -1)));
});

function migration(t: { after(fn: () => void): void }, overrides: Partial<PodaMigrationActions> = {}, change: Partial<PodaRouterDecision> = {}) {
	const { workspace, path } = setup(t);
	const account = `${path}.account`;
	const contract: PodaMultiProviderContract = {
		schemaVersion: 1, mode: "multi_provider", contractId: "c1", missionId: "m1", authorizationReference: "auth-1",
		destinations: ["a", "b"].map((id) => ({ id, target: target(id), maxGrossTokens: 100_000, maxNewTokens: 50_000, maxAdditionalUsd: 0, maxDataClass: "D1" as const })),
		maxGrossTokens: 200_000, maxNewTokens: 60_000, maxAdditionalUsd: 0, maxMigrations: 1, minSecondsBetweenMigrations: 0,
		relationOrder: ["same_model_unverified_revision"], effortMustMatch: false,
	};
	const calls: string[] = [];
	const handoffs: PodaSessionHandoff[] = [];
	let spent = recordPodaProviderAttempt(createPodaSurvivalLedger({ missionId: "m1", maxGrossTokens: 200_000, maxNewTokens: 60_000 }), {
		at: NOW, destinationId: "a", kind: "work", unitId: "u1", grossTokens: 30_000, newTokens: 9000, source: "observed", additionalUsd: 0,
	});
	const base: PodaMigrationActions = {
		recoverControl: async () => true,
		reconcileLastRequest: async () => spent,
		saveCheckpoint: async () => savePodaContinuityCapsule({ path, body: bodyOf(), mandatoryInstructions: MANDATORY }),
		planContinuation: async (capsule) => planPodaContinuation({ capsule, workspacePath: workspace, now: NOW, engramNotes: null }),
		recheckDestination: async () => [],
		saveLedger: async (next) => savePodaSurvivalLedger(account, next),
		createSession: async (handoff) => (handoffs.push(handoff), { sessionId: "new-1" }),
		readBack: async () => ({ capsuleSha256: handoffs[0]!.capsuleSha256, nextUnitIds: handoffs[0]!.nextUnitIds }),
		closeSession: async () => undefined,
	};
	const merged = { ...base, ...overrides };
	const actions = Object.fromEntries(
		Object.entries(merged).map(([name, action]) => [name, (...args: unknown[]) => (calls.push(name), (action as (...a: unknown[]) => unknown)(...args))]),
	) as unknown as PodaMigrationActions;
	const decision = { action: "migrate", destinationId: "b", target: target("b"), ...change } as PodaRouterDecision;
	const run = (extra: Partial<Parameters<typeof runPodaMigration>[0]> = {}) =>
		runPodaMigration({
			decision, contract, authorizedContractSha256: podaMultiProviderContractSha256(contract), missionId: "m1",
			now: NOW, rebuildNewTokens: 5000, nextUnitGrossTokens: 20_000, nextUnitNewTokens: 8000, actions, ...extra,
		});
	return { run, calls, handoffs, path, account, spend: (next: typeof spent) => (spent = next) };
}

test("a migration follows its order and hands over only the checkpoint", async (t) => {
	const { run, calls, handoffs } = migration(t);
	const result = await run();
	assert.equal(result.status, "migrated", result.reasons.join());
	assert.deepEqual(result.completedSteps, PODA_MIGRATION_STEPS);
	assert.deepEqual(calls, ["recoverControl", "reconcileLastRequest", "saveCheckpoint", "planContinuation", "recheckDestination", "saveLedger", "createSession", "readBack"]);
	assert.deepEqual(Object.keys(handoffs[0]!).sort(), ["capsuleSha256", "context", "destinationId", "maxGrossTokens", "maxNewTokens", "missionId", "nextUnitIds", "requiredTools"]);
	// The new session gets what is left of the same ledger, not a new budget.
	assert.equal(handoffs[0]!.maxNewTokens, 50_000);
	assert.equal(handoffs[0]!.maxGrossTokens, 100_000);
});

test("every failed step stops there, and the work is saved before any check of the destination", async (t) => {
	const cases: [Partial<PodaMigrationActions>, (typeof PODA_MIGRATION_STEPS)[number], boolean][] = [
		[{ recoverControl: async () => false }, "recover_control", false],
		[{ reconcileLastRequest: async () => null }, "reconcile_last_request", false],
		[{ saveCheckpoint: async () => { throw new Error("disk full"); } }, "save_checkpoint", false],
		[{ recheckDestination: async () => ["it is cooling_down"] }, "validate_destination", true],
		[{ saveLedger: async () => { throw new Error("disk full"); } }, "create_session", true],
		[{ createSession: async () => { throw new Error("refused"); } }, "create_session", true],
	];
	for (const [overrides, step, saved] of cases) {
		const { run, calls, path } = migration(t, overrides);
		const result = await run();
		assert.deepEqual([result.status, result.stoppedAt, result.sessionId], ["stopped", step, null]);
		assert.equal(existsSync(path), saved, step);
		assert.equal(calls.includes("readBack"), false);
	}
});

test("a new session that did not understand the work is closed", async (t) => {
	for (const readBack of [async () => ({ capsuleSha256: "x", nextUnitIds: ["u2"] }), async () => { throw new Error("no answer"); }]) {
		const { run, calls } = migration(t, { readBack });
		const result = await run();
		assert.equal(result.stoppedAt, "verify_continuity");
		assert.equal(calls.at(-1), "closeSession");
	}
});

test("no migration without the authorized contract, target and remaining budget", async (t) => {
	const first = migration(t);
	assert.match((await first.run({ authorizedContractSha256: "0".repeat(64) })).reasons.join(), /not the authorized one/);
	assert.match((await first.run({ missionId: "m2" })).reasons.join(), /another mission/);
	assert.deepEqual(first.calls, []);
	const moved = migration(t, {}, { target: { ...target("b"), endpoint: "https://elsewhere.invalid" } });
	assert.match((await moved.run()).reasons.join(), /target is not the authorized one/);
	const stay = migration(t, {}, { action: "stay" });
	assert.equal((await stay.run()).status, "stopped");
	const poor = migration(t);
	assert.match((await poor.run({ nextUnitNewTokens: 46_000 })).reasons.join(), /remaining budget/);
	assert.equal(poor.calls.includes("createSession"), false);
	const undated = migration(t);
	assert.match((await undated.run({ now: "0" })).reasons.join(), /time is not valid/);
	assert.deepEqual(undated.calls, []);
	// The ledger that a migration returns carries it, so the next one meets the limit.
	for (const broken of [{}, { readBack: async () => ({ capsuleSha256: "x", nextUnitIds: [] }) }]) {
		const { ledger } = await migration(t, broken).run();
		assert.deepEqual(ledger!.migrations, [{ at: NOW, destinationId: "b" }]);
		const used = migration(t, { reconcileLastRequest: async () => ledger });
		assert.match((await used.run()).reasons.join(), /1 authorized migrations were used/);
		assert.equal(used.calls.includes("createSession"), false);
	}
	const account = { missionId: "m1", maxGrossTokens: 200_000, maxNewTokens: 60_000 };
	const paid = recordPodaProviderAttempt(createPodaSurvivalLedger(account), {
		at: NOW, destinationId: "a", kind: "work", unitId: null, grossTokens: 1, newTokens: 1, source: "observed", additionalUsd: 0.01,
	});
	for (const [ledger, reason] of [
		[paid, /additional money/],
		[createPodaSurvivalLedger({ ...account, missionId: "m2" }), /ledger belongs to another mission/],
	] as const) {
		const refused = migration(t, { reconcileLastRequest: async () => ledger });
		assert.match((await refused.run()).reasons.join(), reason);
		assert.equal(existsSync(refused.path), true);
		assert.equal(refused.calls.includes("createSession"), false);
	}
});

test("a restart reads the migrations back, and the account on disk never loses anything", async (t) => {
	// The process dies while the session opens: the migration is already on disk.
	const first = migration(t, { createSession: async () => { throw new Error("power cut"); } });
	assert.equal((await first.run()).stoppedAt, "create_session");
	const restarted = migration(t, { reconcileLastRequest: async () => readPodaSurvivalLedger(first.account, "m1") });
	assert.match((await restarted.run()).reasons.join(), /1 authorized migrations were used/);
	assert.equal(restarted.calls.includes("createSession"), false);

	const empty = createPodaSurvivalLedger({ missionId: "m1", maxGrossTokens: 200_000, maxNewTokens: 60_000 });
	assert.throws(() => savePodaSurvivalLedger(first.account, empty), /attempts that this one lost/);
	const saved = readPodaSurvivalLedger(first.account, "m1");
	assert.throws(() => savePodaSurvivalLedger(first.account, { ...saved, migrations: [] }), /migrations that this one lost/);
	assert.throws(() => readPodaSurvivalLedger(first.account, "m2"), /another mission/);
	assert.throws(() => readPodaSurvivalLedger(`${first.account}.none`, "m1"), /ENOENT/);
	writeFileSync(first.account, readFileSync(first.account, "utf8").replace(/"migrations":\[.*?\]/, '"migrations":[]'));
	assert.throws(() => readPodaSurvivalLedger(first.account, "m1"), /damaged/);
});

test("a date needs its zone and a day that exists", () => {
	for (const time of ["2026-12-16T10:00:00Z", "2028-02-29T00:00:00.000Z", "2026-12-31T23:30:00-03:00"]) assert.equal(isPodaTime(time), true, time);
	for (const time of ["2026-02-29T00:00:00Z", "2026-02-30T00:00:00Z", "2026-04-31T00:00:00+02:00", "2026-12-16T10:00:00", "2026-12-16", "0", 5, null]) {
		assert.equal(isPodaTime(time), false, String(time));
	}
});

test("a capsule refuses long texts in any field and a rendered text that its fields do not explain", () => {
	const long = "x".repeat(2001);
	const checkpoint = (extra: object) =>
		buildPodaContinuityCheckpoint({ missionId: "m1", workUnitId: "u2", objective: "o", mandatoryInstructions: MANDATORY, createdAt: NOW, checkpointId: "cp", ...extra });
	for (const extra of [{ mandatoryInstructions: [...MANDATORY, long] }, { evidenceRefs: [long] }]) {
		assert.match(validatePodaContinuityCapsule(bodyOf({ checkpoint: checkpoint(extra) }), MANDATORY).join(), /longer than/);
	}
	const { artifactSha256: _hash, ...payload } = checkpoint({});
	const changed = { ...payload, renderedContext: `${payload.renderedContext}\nprivate conversation` };
	const forged = { ...changed, artifactSha256: sha(JSON.stringify(changed)) };
	assert.match(validatePodaContinuityCapsule(bodyOf({ checkpoint: forged }), MANDATORY).join(), /does not come from its fields/);
});
