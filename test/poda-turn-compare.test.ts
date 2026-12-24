import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { podaCodeHash, type PodaTurnBuild } from "../src/poda/terminal/build-info.js";
import type { PodaDelegationRecord, PodaTurnRecord } from "../src/poda/terminal/delegations.js";
import { turnComparison, turnGroups } from "../src/poda/terminal/turn-compare.js";

const BUILD: PodaTurnBuild = { version: "1.0.0", screen: "aaa", tool: "aaa", live: "result", manos: false, clean: true, cli: "2.1.356" };
let at = Date.parse("2026-12-24T10:00:00Z");
const base = () => ({ v: 1 as const, at: new Date((at += 60_000)).toISOString(), asked: "", slot: null, words: [], needHash: "", files: 0, labels: [] });

function turn(parent: string, build: PodaTurnBuild | null, wallMs: number, over: Partial<PodaTurnRecord> = {}, costUsd: number | null = 1): PodaDelegationRecord {
	const usage = { requests: 10, costUsd, everyone: null, account: { version: 1, costUsd }, waiting: { requests: 2 }, times: { waitingMs: wallMs / 4 }, calls: {} } as unknown as PodaTurnRecord["usage"];
	return { ...base(), kind: "turn", parent, turn: { cli: "claude", model: "opus", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs, usage, quota: null, ...(build ? { build } : {}), ...over } };
}
const run = (parent: string, over: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord => ({ ...base(), kind: "run", parent, asked: "work-1", slot: "work-1", ranSlot: "work-1", runId: `IDU-${at}`, ok: true, outcome: "finished", durationMs: 1000, waited: { ms: 60_000, aloneMs: 30_000 }, accounting: { version: 1, costUsd: 0.5 } as never, ...over });

test("turns of another code, model or channel are never added up together, and those from before are only counted", () => {
	const native = { ...BUILD, live: "native" as const };
	const history = [turn("a", null, 1), turn("b", BUILD, 60_000), turn("c", BUILD, 120_000), turn("d", native, 60_000), turn("e", { ...BUILD, tool: "bbb" }, 60_000), turn("f", BUILD, 60_000, { model: "sonnet" }), turn("g", BUILD, 9, { cancelled: true })];
	const { groups, unknown } = turnGroups(history);
	assert.equal(unknown, 1);
	assert.deepEqual(groups.map((group) => group.turns), [1, 1, 1, 2], "the most recent first; the cancelled one is out");
	assert.equal(groups[3]!.wallMs.median, 90_000);
});

test("what a turn did not say is not zero, and the price with agents is only given when all of them gave theirs", () => {
	const history = [run("a"), turn("a", BUILD, 60_000), run("b", { asked: "work", accounting: undefined }), run("b", { asked: "audit", slot: "audit-1", ranSlot: "audit-1", outcome: "not_started", ok: false, notes: ["The process was closed after it had finished."] }), turn("b", BUILD, 60_000, {}, null)];
	const [group] = turnGroups(history).groups;
	assert.deepEqual(group!.ownUsd, { median: 1, known: 1 });
	assert.deepEqual(group!.allUsd, { median: 1.5, known: 1 });
	assert.deepEqual([group!.runs, group!.byRole, group!.notStarted, group!.closed], [3, 2, 1, 1]);
	assert.deepEqual(group!.blockedBy[0], { slot: "work-1", ms: 60_000 });
	assert.match(turnComparison(history), /orquestador ~\$1,00 \(en 1 de 2\)/);
});

test("two versions are only compared with enough turns in each, and it says what changed", () => {
	const after = { ...BUILD, screen: "ccc", tool: "ccc", live: "native" as const };
	const few = [turn("a", BUILD, 100_000), turn("b", after, 50_000)];
	assert.match(turnComparison(few), /hacen falta 5 turnos en cada grupo \(hay 1 y 1\)/);
	assert.doesNotMatch(turnComparison(few), /−/);
	const enough = [...Array.from({ length: 5 }, (_, n) => turn(`x${n}`, BUILD, 100_000)), ...Array.from({ length: 5 }, (_, n) => turn(`y${n}`, after, 50_000, { messages: { delivered: 1, unconfirmed: 0, returned: 0 } }))];
	const text = turnComparison(enough);
	assert.match(text, /cambió el código, el canal de mensajes\): duración −50 %/);
	assert.match(text, /5 entregados, 0 sin confirmar/);
	assert.match(text, /es un indicio, no una prueba/);
	assert.match(turnComparison([]), /todavía no hay ninguno/);
});

test("the code hash changes with the content and not with a build that writes the same", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-build-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "a.js"), "1");
	const first = podaCodeHash([dir]);
	assert.match(first ?? "", /^[0-9a-f]{10}$/);
	writeFileSync(join(dir, "a.js"), "1");
	assert.equal(podaCodeHash([dir]), first);
	writeFileSync(join(dir, "a.js"), "22");
	assert.notEqual(podaCodeHash([dir]), first);
	assert.equal(podaCodeHash([join(dir, "no")]), null);
});
