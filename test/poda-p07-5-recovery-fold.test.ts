/**
 * The mission's side of R-1: after the broker stopped, the reservations it left open are settled and the mission
 * ledger is raised to the settled totals. Never lowered; repeated calls change nothing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPodaBudgetLedger, loadPodaBudgetLedgerOrThrow, savePodaBudgetLedger } from "../src/poda/poda-budget-ledger.js";
import { foldRecoveredPodaBrokerSpend } from "../src/poda/p07-5-mission-runtime.js";

const jsonl = (rows: unknown[]) => rows.map((row) => JSON.stringify(row) + "\n").join("");

function setup(ledgerGross: number, ledgerNew: number) {
	const dir = mkdtempSync(join(tmpdir(), "poda-fold-"));
	const state = join(dir, "broker-state");
	mkdirSync(state);
	const ledgerPath = join(dir, "ledger.json");
	const ledger = createPodaBudgetLedger({ ledgerId: "m", label: "m", establishedAt: "2026-12-18T00:00:00.000Z", quotaBaseline: null });
	ledger.usage.grossTokens = ledgerGross;
	ledger.usage.newTokens = ledgerNew;
	savePodaBudgetLedger(ledgerPath, ledger);
	writeFileSync(join(state, "reservations.jsonl"), jsonl([
		{ type: "reserved", id: "a", gross: 7000, newTokens: 6500 },
		{ type: "send_started", id: "a" },
		{ type: "reserved", id: "b", gross: 8000, newTokens: 7900 },
		{ type: "send_started", id: "b" },
		{ type: "reserved", id: "c", gross: 9000, newTokens: 9000 },
	]) + '{"type":"reserved","id":"d","gross":5');
	// a was confirmed live; b was in flight when the broker died; c never left; d is a torn line.
	writeFileSync(join(state, "accounting.jsonl"), jsonl([{ requestId: "a", settlement: "observed_provider_usage", usage: { gross: 1540, newTokens: 1500 } }]));
	return { dir, state, ledgerPath };
}

test("the mission ledger takes the reservation a dead broker left in flight, once (gross and new tokens)", () => {
	const { dir, state, ledgerPath } = setup(1540, 1500);
	try {
		assert.equal(foldRecoveredPodaBrokerSpend(ledgerPath, state, "2026-12-18T01:00:00.000Z", "m", true), true);
		const usage = loadPodaBudgetLedgerOrThrow(ledgerPath)!.usage;
		assert.deepEqual({ gross: usage.grossTokens, newTokens: usage.newTokens }, { gross: 1540 + 8000, newTokens: 1500 + 7900 });
		for (let i = 0; i < 3; i += 1) assert.equal(foldRecoveredPodaBrokerSpend(ledgerPath, state, "2026-12-18T02:00:00.000Z", "m", true), false);
		const again = loadPodaBudgetLedgerOrThrow(ledgerPath)!.usage;
		assert.deepEqual({ gross: again.grossTokens, newTokens: again.newTokens }, { gross: 9540, newTokens: 9400 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a ledger already above the settled totals is not lowered", () => {
	const { dir, state, ledgerPath } = setup(20_000, 20_000);
	try {
		assert.equal(foldRecoveredPodaBrokerSpend(ledgerPath, state, "2026-12-18T01:00:00.000Z", "m", true), false);
		const usage = loadPodaBudgetLedgerOrThrow(ledgerPath)!.usage;
		assert.deepEqual({ gross: usage.grossTokens, newTokens: usage.newTokens }, { gross: 20_000, newTokens: 20_000 });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("while the broker may still be running, the controller writes no settlement and still raises the ledger", () => {
	const { dir, state, ledgerPath } = setup(1540, 1500);
	// The fifth argument says whether the broker was confirmed stopped.
	const fold = foldRecoveredPodaBrokerSpend as unknown as (...args: unknown[]) => boolean;
	try {
		const accounting = join(state, "accounting.jsonl");
		const before = readFileSync(accounting, "utf8");
		assert.equal(fold(ledgerPath, state, "2026-12-18T01:00:00.000Z", "m", false), true);
		assert.equal(readFileSync(accounting, "utf8"), before, "no settlement written next to a broker that may be alive");
		const usage = loadPodaBudgetLedgerOrThrow(ledgerPath)!.usage;
		assert.deepEqual({ gross: usage.grossTokens, newTokens: usage.newTokens }, { gross: 9540, newTokens: 9400 }, "the open reservation is in the ledger anyway");
		// The live broker then settles b itself; a later recovery after a confirmed stop adds nothing for b.
		appendFileSync(accounting, JSON.stringify({ requestId: "b", settlement: "observed_provider_usage", usage: { gross: 2000, newTokens: 1900 } }) + "\n");
		fold(ledgerPath, state, "2026-12-18T02:00:00.000Z", "m", true);
		const rows = readFileSync(accounting, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { requestId: string; settlement: string });
		assert.equal(rows.filter((row) => row.requestId === "b").length, 1, "b is settled once");
		assert.deepEqual(rows.map((row) => `${row.requestId}:${row.settlement}`), ["a:observed_provider_usage", "b:observed_provider_usage", "c:recovered_released"]);
		const after = loadPodaBudgetLedgerOrThrow(ledgerPath)!.usage;
		assert.deepEqual({ gross: after.grossTokens, newTokens: after.newTokens }, { gross: 9540, newTokens: 9400 }, "never lowered");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
