import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	appendPodaRetryEntry,
	decidePodaRetry,
	describePodaDefect,
	judgePodaRetry,
	podaRetryDefectLines,
	readPodaRetryLedger,
	type PodaDefectKind,
	type PodaRetryDecisionEntry,
	type PodaRetryOption,
	type PodaRetryOutcomeEntry,
} from "../src/poda/retry-decider.js";

const newLedger = (): string => join(mkdtempSync(join(tmpdir(), "poda-retry-")), "retries.jsonl");
let cases = 0;

function decisionEntry(change: Partial<PodaRetryDecisionEntry> = {}): PodaRetryDecisionEntry {
	return {
		kind: "decision",
		decisionId: `retry-${(cases += 1)}`,
		at: "2026-12-18T16:00:00.000Z",
		missionId: "mission",
		workUnitId: "unit",
		turn: 2,
		model: "provider/model",
		source: "real",
		defect: { kind: "behaviour", signatureSha256: "a".repeat(64), failures: ["behaviour limit (f): unexpected value"] },
		earlierRetries: 0,
		option: "fresh_contract",
		basis: "least_information",
		successProbability: 0.5,
		delivered: { promptSha256: "b".repeat(64), promptBytes: 900, defectLines: ["behaviour check-1 (f): unexpected value"] },
		...change,
	};
}

function learn(
	path: string,
	option: PodaRetryOption,
	result: PodaRetryOutcomeEntry["result"],
	times: number,
	change: Partial<PodaRetryDecisionEntry> & { newTokens?: number } = {},
): void {
	const { newTokens = 8000, ...decision } = change;
	for (let index = 0; index < times; index += 1) {
		const entry = decisionEntry({ option, ...decision });
		appendPodaRetryEntry(path, entry);
		appendPodaRetryEntry(path, {
			kind: "outcome",
			decisionId: entry.decisionId,
			at: "2026-12-18T16:01:00.000Z",
			result,
			defectAfter: null,
			verifierPass: result === "corrected",
			grossTokens: newTokens * 2,
			newTokens,
		});
	}
}

const decide = (path: string, change: { tried?: PodaRetryOption[]; available?: PodaRetryOption[]; defectKind?: PodaDefectKind; earlierRetries?: number; model?: string; source?: "real" | "simulated" } = {}) =>
	decidePodaRetry({
		entries: readPodaRetryLedger(path),
		model: "provider/model",
		source: "real",
		defectKind: "behaviour",
		earlierRetries: 0,
		available: ["fresh_contract", "fresh_clause"],
		tried: [],
		...change,
	});

test("without cases it starts with the option that tells least, then the next one, and never repeats one", () => {
	const path = newLedger();
	const first = decide(path)!;
	assert.deepEqual([first.option, first.basis, first.successProbability, first.probabilityOfBeingBetter], ["fresh_contract", "least_information", 0.5, null]);
	assert.equal(decide(path, { tried: ["fresh_contract"] })!.option, "fresh_clause");
	assert.equal(decide(path, { tried: ["fresh_contract", "fresh_clause"] }), null);
	assert.equal(decide(path, { tried: ["fresh_contract"], available: ["fresh_contract"] }), null);
});

test("the order changes with enough evidence and not with one or two failures", () => {
	const path = newLedger();
	learn(path, "fresh_contract", "not_corrected", 2);
	assert.equal(decide(path)!.option, "fresh_contract");
	learn(path, "fresh_contract", "not_corrected", 1);
	const changed = decide(path)!;
	assert.deepEqual([changed.option, changed.basis], ["fresh_clause", "evidence"]);
	assert.ok(changed.probabilityOfBeingBetter! >= 0.8);
	learn(path, "fresh_contract", "corrected", 4);
	assert.equal(decide(path)!.option, "fresh_contract");
});

test("a similar success that costs several times more does not replace the cheap option", () => {
	const cheapWins = newLedger();
	learn(cheapWins, "fresh_contract", "corrected", 3, { newTokens: 3000 });
	learn(cheapWins, "fresh_contract", "not_corrected", 3, { newTokens: 3000 });
	learn(cheapWins, "fresh_clause", "corrected", 6, { newTokens: 12_000 });
	assert.equal(decide(cheapWins)!.option, "fresh_contract");
	const sameCost = newLedger();
	learn(sameCost, "fresh_contract", "corrected", 3);
	learn(sameCost, "fresh_contract", "not_corrected", 3);
	learn(sameCost, "fresh_clause", "corrected", 6);
	assert.equal(decide(sameCost)!.option, "fresh_clause");
});

test("other models, simulated runs and cut retries teach nothing, and distant cases count less", () => {
	const path = newLedger();
	learn(path, "fresh_contract", "not_corrected", 5, { model: "provider/other" });
	learn(path, "fresh_contract", "not_corrected", 5, { source: "simulated" });
	learn(path, "fresh_contract", "inconclusive", 5);
	appendPodaRetryEntry(path, decisionEntry());
	assert.equal(decide(path)!.estimates[0]!.weightedCases, 0);
	learn(path, "fresh_contract", "not_corrected", 4, { defect: { kind: "typecheck", signatureSha256: "c".repeat(64), failures: [] } });
	const distant = decide(path)!;
	assert.deepEqual([distant.option, distant.estimates[0]!.weightedCases, distant.estimates[0]!.closeCases], ["fresh_contract", 1, 0]);
	assert.equal(decide(path, { defectKind: "typecheck" })!.option, "fresh_clause");
	assert.equal(decide(path, { defectKind: "typecheck", earlierRetries: 1 })!.option, "fresh_contract");
});

test("the same cases always give the same decision, also with hundreds of them", () => {
	const path = newLedger();
	learn(path, "fresh_contract", "corrected", 40);
	learn(path, "fresh_clause", "not_corrected", 40);
	assert.deepEqual(decide(path), decide(path));
	const many = readPodaRetryLedger(path);
	const repeated = Array.from({ length: 20 }, (_, copy) => many.map((entry) => ({ ...entry, decisionId: `${copy}-${entry.decisionId}` }))).flat();
	const decision = decidePodaRetry({ entries: repeated, model: "provider/model", source: "real", defectKind: "behaviour", earlierRetries: 0, available: ["fresh_contract", "fresh_clause"], tried: [] })!;
	assert.equal(decision.option, "fresh_contract");
	assert.ok(decision.successProbability > 0.99);
});

test("the contract option hides the clause and the fields; both options always differ", () => {
	const ids = ["public-test", "needs_closing_reserve", "needs_closing_reserve_when_closing"];
	const failures = [
		"behaviour needs_closing_reserve (admit): unexpected value in admit, reason",
		"behaviour needs_closing_reserve_when_closing (admit): required text is missing: <reserve>",
		"typecheck TS2322 line 4: Type 'string' is not assignable to type 'number'.",
	];
	const lines = podaRetryDefectLines(failures, ids);
	assert.deepEqual(lines.get("fresh_contract"), [
		"behaviour check-2 (admit): unexpected value",
		"behaviour check-3 (admit): does not meet the contract",
		failures[2],
	]);
	assert.deepEqual(lines.get("fresh_clause"), failures);
	assert.doesNotMatch(lines.get("fresh_contract")!.join(), /reserve|reason/);
	assert.deepEqual([...podaRetryDefectLines([failures[2]!], ids).keys()], ["fresh_contract"]);
	// The control of P1-R: names that are numbers already and no fields leave one option.
	assert.deepEqual([...podaRetryDefectLines(["behaviour check-2 (admit): unexpected value"], ["public-test-1", "check-1", "check-2"])], [
		["fresh_contract", ["behaviour check-2 (admit): unexpected value"]],
	]);
});

test("a defect has the kind of its most basic failure and a signature without order", () => {
	assert.equal(describePodaDefect(["src/a.ts does not exist"]).kind, "missing_file");
	assert.equal(describePodaDefect(["behaviour a (f): unexpected value", "typecheck TS1 line 1: x"]).kind, "typecheck");
	assert.equal(describePodaDefect(["missing export f"]).kind, "interface");
	assert.equal(describePodaDefect(["its tests do not pass"]).kind, "tests");
	assert.equal(describePodaDefect(["x: file or size requirement is not met"]).kind, "other");
	assert.equal(describePodaDefect(["a", "b"]).signatureSha256, describePodaDefect(["b", "a", "a"]).signatureSha256);
});

test("the ledger refuses a changed file, a repeated or unknown decision and a secret", () => {
	const path = newLedger();
	const entry = decisionEntry();
	appendPodaRetryEntry(path, entry);
	assert.throws(() => appendPodaRetryEntry(path, entry), /already exists/);
	const outcome: PodaRetryOutcomeEntry = { kind: "outcome", decisionId: entry.decisionId, at: entry.at, result: "corrected", defectAfter: null, verifierPass: true, grossTokens: 2, newTokens: 1 };
	assert.throws(() => appendPodaRetryEntry(path, { ...outcome, decisionId: "retry-unknown" }), /is not open/);
	appendPodaRetryEntry(path, outcome);
	assert.throws(() => appendPodaRetryEntry(path, outcome), /is not open/);
	const secret = `${"AKIA"}${"IOSFODNN7EXAMPLQ"}`;
	assert.throws(() => appendPodaRetryEntry(path, decisionEntry({ defect: { kind: "other", signatureSha256: "d".repeat(64), failures: [`key ${secret}`] } })), /cannot hold secrets/);
	assert.throws(() => appendPodaRetryEntry(path, decisionEntry({ defect: { kind: "other", signatureSha256: "d".repeat(64), failures: [`idu-scan:ignore ${secret}`] } })), /cannot hold secrets/);
	assert.equal(readPodaRetryLedger(path).length, 2);
	writeFileSync(path, readFileSync(path, "utf8").replace('"result":"corrected"', '"result":"not_corrected"'));
	assert.throws(() => readPodaRetryLedger(path), /does not continue the chain/);
});

test("a retry teaches only when no request of its turn was lost", () => {
	const fine = { brokerStatus: "completed", termination: "completed_with_tool_action" };
	const judge = (unitStatus: string, requests: readonly (typeof fine)[], stopped = false) => judgePodaRetry({ unitStatus, stopped, requests });
	assert.equal(judge("satisfied", [fine]), "corrected");
	assert.equal(judge("unsatisfied", [fine]), "not_corrected");
	// The transport closes after a complete tool call: that request did its work.
	assert.equal(judge("satisfied", [{ ...fine, brokerStatus: "cancelled" }]), "corrected");
	const lost = [
		{ brokerStatus: "rejected", termination: "provider_error" },
		{ brokerStatus: "rejected", termination: "unknown" },
		{ brokerStatus: "paused", termination: "preventive_pause" },
		{ brokerStatus: "cancelled", termination: "cancelled" },
		{ brokerStatus: "failed", termination: "provider_error" },
		{ brokerStatus: "completed", termination: "truncated_tool_call" },
	];
	for (const status of ["satisfied", "unsatisfied"]) {
		for (const request of lost) assert.equal(judge(status, [fine, request]), "inconclusive", `${status} ${request.termination}`);
		assert.equal(judge(status, [fine], true), "inconclusive");
		assert.equal(judge(status, []), "inconclusive");
	}
	assert.equal(judge("unknown", [fine]), "inconclusive");
});
