import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validatePodaPreventivePauseSpec } from "../src/poda/p07-5-preventive-pause.js";
import { PODA_OBSERVER_PREVENTIVE_PAUSE } from "../src/poda/p07-5-first-mission.js";
import {
	PODA_READ_CALL_BYTES,
	PODA_REQUEST_BASE_BYTES,
	createPodaReadTracker,
	derivePodaUnitWatermark,
	estimatePodaContextBodyBytes,
	evaluatePodaPauseStrategy,
	fitPodaRecoveredContext,
	podaAuthorizedMaxBodyBytes,
	podaJsonBytes,
	readPodaWorkingContext,
	podaExcerptKey,
	renderPodaRecoveredContext,
	validatePodaWorkingContext,
	type PodaPauseStrategyInput,
} from "../src/poda/p07-5-working-context.js";
import { podaDispatchedUnitState, podaFunctionalPass, podaMissionCompletedPass } from "../src/poda/p07-5-verification-scopes.js";
import type { VerificationStageResult } from "../src/poda/types.js";
import { PAUSE_BUDGET, PAUSE_POLICIES, runPauseScenario, STEP_01, STEP_01_OBSERVED_BODIES, STEP_01_OBSERVED_NEW_TOKENS, type PauseScenario } from "./fixtures/poda-pause-strategies.js";

const workspace = (): string => {
	const root = mkdtempSync(join(tmpdir(), "poda-context-"));
	mkdirSync(join(root, "src"));
	writeFileSync(join(root, "src", "a.ts"), Array.from({ length: 20 }, (_value, index) => `line ${index + 1}`).join("\n"));
	return root;
};

test("the controller reads a declared range with its provenance and refuses anything outside the workspace", () => {
	const root = workspace();
	const context = readPodaWorkingContext(root, [
		{ path: "src/a.ts", offset: 3, limit: 2 },
		{ path: "src/later.ts" },
		{ path: "../outside.ts" },
	]);
	const [excerpt] = context.excerpts;
	assert.deepEqual([excerpt!.text, excerpt!.firstLine, excerpt!.lastLine, excerpt!.totalLines], ["line 3\nline 4", 3, 4, 20]);
	assert.match(excerpt!.fileSha256, /^[0-9a-f]{64}$/);
	assert.notEqual(excerpt!.fileSha256, excerpt!.excerptSha256);
	assert.deepEqual(context.unavailable.map((entry) => entry.path), ["src/later.ts", "../outside.ts"]);
	assert.match(renderPodaRecoveredContext(context), /src\/a\.ts lines 3-4 of 20, file sha256 [0-9a-f]{16} ---\nline 3\nline 4\n/);
	assert.equal(renderPodaRecoveredContext({ excerpts: [], unavailable: [] }), "");
	for (const path of ["/etc/passwd", "C:/x", "a\\b", "a/../../b", ""]) {
		assert.equal(validatePodaWorkingContext([{ path }]).length, 1, path);
	}
	assert.equal(validatePodaWorkingContext([{ path: "a", offset: 0 }]).length, 1);
	assert.equal(readPodaWorkingContext(join(root, "missing"), [{ path: "src/a.ts" }]).unavailable.length, 1);
});

test("a link is never followed, not even through a folder", (t) => {
	const root = workspace();
	const outside = workspace();
	try {
		symlinkSync(join(outside, "src"), join(root, "linked"), "junction");
	} catch {
		return t.skip("links are not available");
	}
	assert.deepEqual(readPodaWorkingContext(root, [{ path: "linked/a.ts" }]).excerpts, []);
});

test("the watermark of a unit follows its context and stays between the baseline and the authorized maximum", () => {
	const derive = (bytes: number) =>
		derivePodaUnitWatermark({
			workUnitId: "u",
			promptBytes: 1_500,
			context: { excerpts: [{ path: "a", firstLine: 1, lastLine: 1, totalLines: 1, bytes, fileSha256: "", excerptSha256: "", text: "x".repeat(bytes) }], unavailable: [] },
			minimumUsefulOutputTokens: 4096,
			baselineBytes: 32_768,
			authorizedMaxBodyBytes: podaAuthorizedMaxBodyBytes(60_000, 4096),
		}).bodyWatermarkBytes;
	assert.equal(derive(1_000), 32_768);
	assert.equal(derive(15_000), 4_632 + 1_500 + 15_000 + 230 + 16_384);
	assert.equal(derive(60_000), 41_784);
	assert.equal(podaAuthorizedMaxBodyBytes(4_000, 4096), 0);
	// Anything over the maximum is refused before Docker or a provider are used.
	const spec = { ...PODA_OBSERVER_PREVENTIVE_PAUSE, authorizedMaxBodyBytes: 32_768 };
	assert.deepEqual(validatePodaPreventivePauseSpec(spec), []);
	const unit = (bodyWatermarkBytes: number | null) => ({ ...spec, byWorkUnit: { u: { bodyWatermarkBytes, provenance: "p", justification: "j" } } });
	assert.equal(validatePodaPreventivePauseSpec(unit(32_769)).length, 1);
	assert.equal(validatePodaPreventivePauseSpec(unit(null)).length, 1);
});

test("reading the same lines again is not progress, and a changed file is new information", () => {
	const tracker = createPodaReadTracker();
	let sha256 = "one";
	const file = () => ({ sha256, lines: 100 });
	const record = (offset: number | null, limit: number | null, path = "a") => tracker.record([{ toolName: "read", path, offset, limit, isError: false }], file);
	assert.deepEqual(record(1, 40), { reads: 1, newLines: 40, redundantLines: 0 });
	assert.deepEqual(record(21, 40), { reads: 1, newLines: 20, redundantLines: 20 });
	assert.deepEqual(record(null, null), { reads: 1, newLines: 40, redundantLines: 60 });
	assert.equal(tracker.covers({ path: "a", fileSha256: "one", firstLine: 1, lastLine: 100 }), true);
	sha256 = "two";
	assert.equal(tracker.covers({ path: "a", fileSha256: "two", firstLine: 1, lastLine: 1 }), false);
	assert.deepEqual(record(1, 10), { reads: 1, newLines: 10, redundantLines: 0 });
	assert.deepEqual(tracker.record([{ toolName: "read", path: "a", isError: true }, { toolName: "read", path: null, isError: false }], file), { reads: 0, newLines: 0, redundantLines: 0 });
});

test("a read before an edit of the same session counts for the version it saw", () => {
	const tracker = createPodaReadTracker();
	let sha256 = "one";
	const file = () => ({ sha256, lines: 10 });
	const read = { toolName: "read", path: "a", isError: false };
	const change = { toolName: "edit", path: "a", isError: false };
	tracker.record([read], file);
	sha256 = "two";
	// The first read repeats version one; the second one checks the edit and is new.
	assert.deepEqual(tracker.record([read, change, read], file), { reads: 2, newLines: 10, redundantLines: 10 });
	sha256 = "three";
	// Nobody read version three: the session read the file and then changed it.
	assert.deepEqual(tracker.record([read, change], file), { reads: 1, newLines: 0, redundantLines: 10 });
	assert.equal(tracker.covers({ path: "a", fileSha256: "three", firstLine: 1, lastLine: 1 }), false);
	// A failed edit changes nothing, and a version that nobody described has no length to count.
	assert.deepEqual(tracker.record([read, { ...change, isError: true }, read], file), { reads: 2, newLines: 10, redundantLines: 10 });
	assert.deepEqual(tracker.record([{ ...read, path: "b" }, { ...change, path: "b" }], file), { reads: 1, newLines: 0, redundantLines: 0 });
	assert.equal(tracker.covers({ path: "b", fileSha256: "three", firstLine: 1, lastLine: 1 }), false);
});

test("a read before an edit that changes the length counts the lines that the file had", () => {
	const tracker = createPodaReadTracker();
	let state = { sha256: "one", lines: 10 };
	const read = { toolName: "read", path: "a", isError: false };
	const change = { toolName: "edit", path: "a", isError: false };
	tracker.record([read], () => state);
	state = { sha256: "two", lines: 100 };
	assert.deepEqual(tracker.record([read, change], () => state), { reads: 1, newLines: 0, redundantLines: 10 });
	assert.equal(tracker.covers({ path: "a", fileSha256: "one", firstLine: 1, lastLine: 100 }), false);
	assert.deepEqual(tracker.record([read], () => state), { reads: 1, newLines: 100, redundantLines: 0 });
	state = { sha256: "three", lines: 5 };
	// The file is shorter now, but the session read the hundred lines of version two.
	assert.deepEqual(tracker.record([read, change], () => state), { reads: 1, newLines: 0, redundantLines: 100 });
	// A version nobody described: only a bounded read says how many lines it returned.
	assert.deepEqual(tracker.record([{ ...read, path: "b" }, { ...read, path: "b", limit: 7 }, { ...change, path: "b" }], () => state), { reads: 2, newLines: 7, redundantLines: 0 });
});

test("a range that starts after the end of the file is unavailable, never its last line", () => {
	const context = readPodaWorkingContext(workspace(), [{ path: "src/a.ts", offset: 99, limit: 2 }, { path: "src/a.ts", offset: 20, limit: 5 }]);
	assert.deepEqual(context.excerpts.map((excerpt) => [excerpt.text, excerpt.lastLine]), [["line 20", 20]]);
	assert.match(context.unavailable[0]!.reason, /only 20 lines/);
});

test("sizes are the ones of the JSON body, where quotes and new lines take more", () => {
	const text = 'a "quoted" line\n\tand a tab\n';
	assert.equal(podaJsonBytes(text), Buffer.byteLength(text) + 5);
	const excerpt = { path: "a", firstLine: 1, lastLine: 2, totalLines: 2, bytes: Buffer.byteLength(text), fileSha256: "", excerptSha256: "", text };
	const size = podaJsonBytes(text) + PODA_READ_CALL_BYTES;
	assert.equal(estimatePodaContextBodyBytes(10, { excerpts: [excerpt], unavailable: [] }), PODA_REQUEST_BASE_BYTES + 10 + size);
	assert.equal(fitPodaRecoveredContext({ excerpts: [excerpt], unavailable: [] }, size - 1).omitted.length, 1);
});

test("a unit without a behaviour check never hides the units that are not done", () => {
	const unit = (workUnitId: string, status: string) => ({ workUnitId, status, failures: status === "unsatisfied" ? ["missing"] : [] });
	const verdict = (units: ReturnType<typeof unit>[], current: number | null) => {
		const verification = { executed: true, verifiedPass: true, verifierId: "v", defectsCount: 0, notes: [], workUnit: podaDispatchedUnitState(units, current) } as unknown as VerificationStageResult;
		return [verification.workUnit?.status, verification.workUnit?.pendingWorkUnits, podaFunctionalPass(verification), podaMissionCompletedPass(verification)];
	};
	const unchecked = unit("a", "no_behaviour_criteria");
	assert.deepEqual(verdict([unchecked, unit("b", "unsatisfied")], 0), ["not_checked", 1, true, false]);
	assert.deepEqual(verdict([unchecked, unit("b", "satisfied")], 0), ["not_checked", 0, true, true]);
	assert.deepEqual(verdict([unchecked, unit("b", "unsatisfied")], 1), ["unsatisfied", 0, false, false]);
	assert.deepEqual(verdict([unit("a", "satisfied"), unit("b", "not_checked")], 0), ["satisfied", 1, true, false]);
	assert.deepEqual(verdict([unit("a", "check_unavailable"), unit("b", "satisfied")], 0), ["unknown", 0, null, null]);
	assert.deepEqual(verdict([unchecked, unit("b", "unsatisfied")], null), ["unsatisfied", 0, false, false]);
	// No unit has a check: the verifier is the only judge, as before.
	assert.deepEqual(verdict([unchecked, unit("b", "no_behaviour_criteria")], 0), [undefined, undefined, true, true]);
});

test("excerpts that do not fit are named instead of silently dropped", () => {
	const excerpt = (path: string, bytes: number) => ({ path, firstLine: 1, lastLine: 1, totalLines: 1, bytes, fileSha256: "", excerptSha256: path, text: "x".repeat(bytes) });
	const fit = fitPodaRecoveredContext({ excerpts: [excerpt("a", 1000), excerpt("b", 9000), excerpt("c", 500)], unavailable: [] }, 2_000);
	assert.deepEqual([fit.included.excerpts.map((entry) => entry.path), fit.omitted.map((entry) => entry.path)], [["a", "c"], ["b"]]);
	assert.match(renderPodaRecoveredContext(fit.included, fit.omitted), /Left out because they did not fit; read them only if you need them: b lines 1-1\.$/);
	assert.doesNotMatch(renderPodaRecoveredContext(fit.included), /Left out/);
	const none = fitPodaRecoveredContext({ excerpts: [excerpt("b", 9000)], unavailable: [] }, 2_000);
	assert.match(renderPodaRecoveredContext(none.included, none.omitted), /^\n\nContext of this unit\. Left out because .*: b lines 1-1\.$/);
	// The same text in another file, or in other lines, is another excerpt.
	const key = (path: string, firstLine: number) => podaExcerptKey({ path, firstLine, lastLine: firstLine, excerptSha256: "x" });
	assert.equal(new Set([key("a", 1), key("b", 1), key("a", 3)]).size, 3);
});

test("a new session starts only when something that caused the pause has changed", () => {
	const base: PodaPauseStrategyInput = {
		pausedBodyBytes: 33_453,
		watermarkBytes: 37_543,
		minimumUsefulOutputTokens: 4096,
		remainingNewTokens: 53_783,
		remainingGrossTokens: 190_000,
		firstRequestBytes: 26_000,
		pendingContextBytes: 0,
		recoveredBytes: 14_000,
		pendingUnitBodyBytes: [21_213],
	};
	const good = evaluatePodaPauseStrategy(base);
	assert.deepEqual([good.proceed, good.usefulAction, good.changes.length, good.coversPendingUnits], [true, "reachable", 3, true]);
	const cases: [string, Partial<PodaPauseStrategyInput>, RegExp][] = [
		["the same strategy", { recoveredBytes: 0, firstRequestBytes: 33_500 }, /nothing that caused the pause has changed|over the watermark/],
		["a context over the watermark", { recoveredBytes: 0, firstRequestBytes: 12_000, pendingContextBytes: 27_000 }, /over the watermark of 37543/],
		["no budget for a useful output", { remainingNewTokens: 28_000 }, /would admit 1808 output tokens/],
		["no gross budget", { remainingGrossTokens: 27_000 }, /would admit 808 output tokens/],
	];
	for (const [name, change, reason] of cases) {
		const result = evaluatePodaPauseStrategy({ ...base, ...change });
		assert.deepEqual([result.proceed, result.usefulAction], [false, "unreachable"], name);
		assert.match(result.reasons.join(), reason, name);
	}
	const unknown = evaluatePodaPauseStrategy({ ...base, pendingContextBytes: null });
	assert.deepEqual([unknown.proceed, unknown.usefulAction, unknown.actionBodyBytes], [true, "unknown", null]);
	assert.equal(evaluatePodaPauseStrategy({ ...base, pendingUnitBodyBytes: [21_213, 22_818, 22_527, 19_116] }).coversPendingUnits, false);
});

test("the simulation repeats the real sizes and the real stop of observer step 01", () => {
	const replay = runPauseScenario(STEP_01, PAUSE_POLICIES.A_current);
	assert.equal(replay.stopReason, "preventive_pause_no_progress");
	assert.deepEqual([replay.written, replay.sessions, replay.pauses], [false, 2, 2]);
	for (const [session, bodies] of STEP_01_OBSERVED_BODIES.entries()) {
		for (const [request, observed] of bodies.entries()) {
			const simulated = replay.bodies[session]![request]!;
			assert.ok(Math.abs(simulated - observed) / observed < 0.03, `session ${session + 1} request ${request + 1}: ${simulated} B, observed ${observed} B`);
		}
	}
	// The provider gave some cache in the real run; the simulation never does.
	assert.ok(replay.newTokens >= STEP_01_OBSERVED_NEW_TOKENS && replay.newTokens < STEP_01_OBSERVED_NEW_TOKENS * 1.3);
});

const SCENARIOS: Readonly<Record<string, { scenario: PauseScenario; expected: Readonly<Record<keyof typeof PAUSE_POLICIES, string>> }>> = {
	"observer step 01": {
		scenario: STEP_01,
		expected: { A_current: "preventive_pause_no_progress", B_adaptive_watermark: "unit_done", C_selective_recovery: "unit_done", D_combined: "unit_done" },
	},
	"step 01 with the reads that the unit declares now": {
		scenario: { ...STEP_01, readBatches: [STEP_01.needed] },
		expected: { A_current: "unit_done", B_adaptive_watermark: "unit_done", C_selective_recovery: "unit_done", D_combined: "unit_done" },
	},
	"a small unit needs none of this": {
		scenario: { promptBytes: 1_500, handoffBytes: 3_000, readBatches: [[{ id: "a", bytes: 1_500 }]], needed: [{ id: "a", bytes: 1_500 }], writeBytes: 2_000 },
		expected: { A_current: "unit_done", B_adaptive_watermark: "unit_done", C_selective_recovery: "unit_done", D_combined: "unit_done" },
	},
	"wasteful reads over any watermark": {
		scenario: { ...STEP_01, readBatches: [...STEP_01.readBatches, [{ id: "other", bytes: 12_000 }]] },
		expected: { A_current: "preventive_pause_no_progress", B_adaptive_watermark: "preventive_pause_no_progress", C_selective_recovery: "unit_done", D_combined: "unit_done" },
	},
	"a context that no authorized request can hold": {
		scenario: { ...STEP_01, readBatches: [[{ id: "a", bytes: 24_000 }], [{ id: "b", bytes: 24_000 }]], needed: [{ id: "a", bytes: 24_000 }, { id: "b", bytes: 24_000 }] },
		expected: { A_current: "preventive_pause_no_progress", B_adaptive_watermark: "preventive_pause_no_progress", C_selective_recovery: "preventive_pause_same_strategy", D_combined: "preventive_pause_same_strategy" },
	},
	"an agent that reads again what it was given": {
		scenario: { ...STEP_01, ignoresRecoveredContext: true, readBatches: [...STEP_01.readBatches, [{ id: "other", bytes: 12_000 }]] },
		expected: { A_current: "preventive_pause_no_progress", B_adaptive_watermark: "preventive_pause_no_progress", C_selective_recovery: "preventive_pause_no_progress", D_combined: "preventive_pause_no_progress" },
	},
	"an agent that never writes": {
		scenario: { ...STEP_01, neverWrites: true, readBatches: [[{ id: "a", bytes: 3_000 }]], needed: [{ id: "a", bytes: 3_000 }] },
		expected: { A_current: "no_verifiable_progress", B_adaptive_watermark: "no_verifiable_progress", C_selective_recovery: "no_verifiable_progress", D_combined: "no_verifiable_progress" },
	},
	"edits that never apply": {
		scenario: { ...STEP_01, editsFail: true, writeBytes: 1_000, readBatches: [[{ id: "a", bytes: 3_000 }]], needed: [{ id: "a", bytes: 3_000 }] },
		expected: { A_current: "no_verifiable_progress", B_adaptive_watermark: "no_verifiable_progress", C_selective_recovery: "no_verifiable_progress", D_combined: "no_verifiable_progress" },
	},
	"a budget that is almost spent": {
		scenario: { ...STEP_01, newTokensAlreadySpent: 30_000 },
		expected: { A_current: "preventive_pause_no_progress", B_adaptive_watermark: "preventive_pause_no_progress", C_selective_recovery: "preventive_pause_same_strategy", D_combined: "preventive_pause_same_strategy" },
	},
};

test("four policies against the real trajectory and eight other ones", (t) => {
	for (const [name, { scenario, expected }] of Object.entries(SCENARIOS)) {
		const results = Object.fromEntries(
			Object.entries(PAUSE_POLICIES).map(([policy, settings]) => [policy, runPauseScenario(scenario, settings)]),
		) as Record<keyof typeof PAUSE_POLICIES, ReturnType<typeof runPauseScenario>>;
		for (const [policy, result] of Object.entries(results)) {
			t.diagnostic(`${name} | ${policy} | ${result.stopReason} | written=${result.written} | sessions=${result.sessions} | new=${result.newTokens} | repeated=${result.repeatedReadBytes} B | watermark=${result.watermark}`);
			// Hard limits hold under every policy.
			assert.ok(result.newTokens <= PAUSE_BUDGET.maxNewTokens, name);
			assert.ok(result.largestAdmittedBody <= result.watermark && result.watermark <= result.maximum, name);
			assert.ok(result.smallestAdmittedOutput >= PAUSE_BUDGET.minimumUsefulOutputTokens, name);
			assert.ok(result.sessions <= PAUSE_BUDGET.maxTurns, name);
			assert.equal(result.stopReason === "unit_done", result.written, name);
		}
		assert.deepEqual(Object.fromEntries(Object.entries(results).map(([policy, result]) => [policy, result.stopReason])), expected, name);
	}
	// A fresh session with the context costs less than one that reads it again.
	const step = (policy: keyof typeof PAUSE_POLICIES) => runPauseScenario(STEP_01, PAUSE_POLICIES[policy]);
	assert.equal(step("C_selective_recovery").repeatedReadBytes, 0);
	assert.ok(step("A_current").repeatedReadBytes > 25_000);
	// A context that cannot fit is stopped before paying for a second session.
	const impossible = SCENARIOS["a context that no authorized request can hold"]!.scenario;
	assert.ok(runPauseScenario(impossible, PAUSE_POLICIES.D_combined).newTokens < runPauseScenario(impossible, PAUSE_POLICIES.A_current).newTokens);
});
