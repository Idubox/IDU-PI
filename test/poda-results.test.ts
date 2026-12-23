import assert from "node:assert/strict";
import test from "node:test";
import type { ArmarioRecord } from "../src/poda/terminal/armario.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { tokenAccount } from "../src/poda/terminal/token-accounting.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");

let counter = 0;
function run(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	counter += 1;
	return {
		v: 1,
		at: ago(60),
		kind: "run",
		parent: "poda-terminal:t:0",
		asked: slot,
		slot,
		words: [],
		needHash: "h",
		files: 0,
		labels: [],
		runId: `IDU-${slot}-${counter}`,
		ranSlot: slot,
		harness: "opencode",
		ok: true,
		outcome: "finished",
		durationMs: 4 * 60_000,
		tokens: { input: 100_000, output: 0 },
		...fields,
	};
}

function direct(action: string, fields: Record<string, unknown> = {}): PodaDelegationRecord {
	return { v: 1, at: ago(10), kind: "direct", parent: "poda-terminal:t:1", asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: action, ...fields } as unknown as PodaDelegationRecord;
}

function armario(fields: Partial<ArmarioRecord> = {}): ArmarioRecord {
	return { at: ago(10), slot: "work-1", harness: "opencode", words: [], offered: [], predicted: [], asked: [], delivered: [], used: [], unknown: [], tools: {}, ok: true, ...fields };
}

function assertWidth(text: string): void {
	for (const line of text.split("\n")) {
		assert.ok(line.length <= 100, `line is ${line.length} columns: ${line}`);
		assert.equal(line.length > 0, true, "no empty line in the view");
	}
}

test("results: empty history is still a readable view with no invented facts", () => {
	const out = resultsSummary([], [], NOW);
	assert.match(out, /^RESULTADOS · últimos 7 días \(entre paréntesis, los 7 anteriores\)/);
	assert.match(flat(out), /Eficiencia pocos datos · mediana pocos datos/);
	assert.match(flat(out), /Reparto pocos datos/);
	assert.match(flat(out), /Eficacia pocos datos/);
	assert.match(flat(out), /Calidad pocos datos: 0 de 0 trabajos revisados sin problemas · 0 problemas encontrados · 0 correcciones tuyas/);
	assert.match(flat(out), /Mochila no se entregaron herramientas · 0 se pidieron aparte/);
	assert.doesNotMatch(out, /Atención/);
	assertWidth(out);
});

test("results: fewer than three cases say pocos datos and never a percentage", () => {
	const history = [
		run("work-1", { tokens: { input: 90_000, output: 10_000 }, durationMs: 4 * 60_000 }),
		run("explore-1", { at: ago(30), tokens: null, durationMs: 5 * 60_000, outcome: "finished" }),
	];
	const bag = [armario({ delivered: ["codegraph", "engram"], used: ["engram"] })];
	const out = resultsSummary(history, bag, NOW);
	const text = flat(out);
	assert.doesNotMatch(out, /%/);
	assert.match(text, /Eficiencia pocos datos · 1 terminado sin gasto conocido · mediana pocos datos/);
	assert.match(text, /Eficacia pocos datos/);
	assert.match(text, /Calidad pocos datos: 0 de 0 trabajos revisados sin problemas/);
	assert.match(text, /Mochila de 2 herramientas entregadas se usó 1 \(pocos datos\)/);
	assert.doesNotMatch(out, /Atención/);
	assert.ok((text.match(/pocos datos/g) ?? []).length >= 4);
	assertWidth(out);
});

test("results: the last week is compared with the week before it", () => {
	const current = [
		run("work-1", { at: ago(60), tokens: { input: 100_000, output: 0 }, durationMs: 4 * 60_000 }),
		run("work-1", { at: ago(90), tokens: { input: 100_000, output: 0 }, durationMs: 4 * 60_000 }),
		run("work-1", { at: ago(120), tokens: { input: 100_000, output: 0 }, durationMs: 4 * 60_000 }),
	];
	const old = (minutes: number, fields: Partial<PodaDelegationRecord>): PodaDelegationRecord => run("work-1", { at: ago(minutes), ...fields });
	const previous = [
		old(8 * 24 * 60, { tokens: { input: 150_000, output: 0 }, durationMs: 6 * 60_000 }),
		old(8 * 24 * 60 + 10, { tokens: { input: 150_000, output: 0 }, durationMs: 6 * 60_000 }),
		old(8 * 24 * 60 + 20, { tokens: { input: 150_000, output: 0 }, durationMs: 6 * 60_000 }),
		old(8 * 24 * 60 + 30, { tokens: null, durationMs: 0, outcome: "failed" }),
	];
	const text = flat(resultsSummary([...current, ...previous], [], NOW));
	assert.match(text, /Eficiencia 100k tokens por trabajo terminado \(150k\) · mediana 4 min \(6 min\)/);
	assert.match(text, /Eficacia 100 % terminó: 3 de 3 \(75 %\)/);
});

test("results: unknown accounting is left out and said, never counted as zero", () => {
	const history = [
		run("work-1", { at: ago(60), tokens: { input: 100_000, output: 0 } }),
		run("work-1", { at: ago(70), tokens: { input: 100_000, output: 0 } }),
		run("work-1", { at: ago(80), tokens: { input: 100_000, output: 0 } }),
		run("work-1", { at: ago(90), tokens: null }),
		run("work-1", { at: ago(100), tokens: { input: null, output: null } }),
	];
	const text = flat(resultsSummary(history, [], NOW));
	assert.match(text, /Eficiencia 100k tokens por trabajo terminado \(pocos datos\) · 2 terminados sin gasto conocido/);
	assert.doesNotMatch(text, /60k/);
	assertWidth(resultsSummary(history, [], NOW));
});

test("results: stopped and not started are said apart and never counted as failures", () => {
	const history = [
		run("work-1", { at: ago(60), outcome: "finished" }),
		run("work-1", { at: ago(70), outcome: "finished" }),
		run("work-2", { at: ago(80), outcome: "failed" }),
		run("work-2", { at: ago(90), outcome: "stopped", stoppedBy: "user" }),
		run("work-2", { at: ago(100), outcome: "stopped", stoppedBy: "user" }),
		run("explore-1", { at: ago(110), outcome: "not_started", ok: false, tokens: null, runId: null }),
		run("explore-1", { at: ago(120), outcome: "not_started", ok: false, tokens: null, runId: null }),
		run("explore-1", { at: ago(130), outcome: "not_started", ok: false, tokens: null, runId: null }),
	];
	const text = flat(resultsSummary(history, [], NOW));
	assert.match(text, /67 % terminó: 2 de 3 \(pocos datos\)/);
	assert.match(text, /1 falló · 2 se detuvieron · 3 no arrancaron/);
	assert.doesNotMatch(text, /fallaron/);
	assert.doesNotMatch(text, /2 de 8|2 de 5/);
});

test("results: only direct edit counts, undo takes one back without going below zero, and unknown actions are ignored", () => {
	const history = [
		direct("edit", { at: ago(50) }),
		direct("edit", { at: ago(40) }),
		direct("undo", { at: ago(30) }),
		direct("undo", { at: ago(20) }),
		direct("undo", { at: ago(15), file: "src/a.ts" }),
		direct("predict", { at: ago(14), predicted: ["src/a.ts", "src/b.ts", "src/c.ts"] }),
		direct("hit", { at: ago(13), file: "src\\a.ts" }),
		direct("armario", { at: ago(12) }),
		direct("test", { at: ago(11), testName: "test" }),
		direct("edit", { at: ago(5) }),
	];
	const out = resultsSummary(history, [], NOW);
	const text = flat(out);
	assert.doesNotMatch(text, /cambios? hechos? por el orquestador sin agente/);
	// 3 edits + 3 undos + armario + test; predict and hit are not work.
	assert.match(text, /Reparto 8 directos · 0 evitados por memoria · 0 evitados por repetición · 0 delegados · 0 no arrancaron/);
	assert.match(text, /de 3 archivos que PODA sugirió se usó 1/);
	assertWidth(out);
});

test("results: duplicated audits of the same work count once, and quality comes only from audits and corrections", () => {
	const parent = "poda-terminal:t:7";
	const history = [
		run("work-1", { at: ago(40), parent, runId: "IDU-w1", wrote: true }),
		run("work-2", { at: ago(41), parent: "poda-terminal:t:8", runId: "IDU-w2", wrote: true }),
		run("work-3", { at: ago(42), parent: "poda-terminal:t:9", runId: "IDU-w3", wrote: true }),
		run("audit-1", { at: ago(30), audited: "IDU-w1", defects: 3, runId: "IDU-a1" }),
		run("audit-1", { at: ago(29), audited: "IDU-w1", defects: 2, runId: "IDU-a2" }),
		run("audit-1", { at: ago(28), audited: "IDU-w2", clean: true, runId: "IDU-a3" }),
		run("audit-1", { at: ago(27), audited: "IDU-w2", clean: true, runId: "IDU-a4" }),
		run("audit-1", { at: ago(26), audited: "IDU-w3", defects: 1, runId: "IDU-a5" }),
		{ v: 1 as const, at: ago(25), kind: "correction" as const, parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: ["corrected"] as const },
	];
	const text = flat(resultsSummary(history, [], NOW));
	assert.match(text, /3 trabajos revisados, 1 sin problemas · 4 problemas encontrados · 1 corrección tuya/);
	assert.doesNotMatch(text, /4 trabajos revisados|5 problemas|2 correcciones/);
});

test("results: quality counts reviewed work only when named, and says sin veredicto instead of hiding a job without verdict", () => {
	const history = [
		run("work-1", { at: ago(40), runId: "IDU-w1", wrote: true }),
		run("work-2", { at: ago(41), runId: "IDU-w2", wrote: true }),
		run("work-3", { at: ago(42), runId: "IDU-w3", wrote: true }),
		run("audit-1", { at: ago(30), audited: "IDU-w1", runId: "IDU-a1" }),
		run("audit-1", { at: ago(29), audited: "IDU-w2", clean: true, runId: "IDU-a2" }),
		run("audit-1", { at: ago(28), audited: "IDU-w3", defects: 2, runId: "IDU-a3" }),
		run("audit-1", { at: ago(27), unattributed: 1, orchestrator: 2, runId: "IDU-a4" }),
	];
	const text = flat(resultsSummary(history, [], NOW));
	assert.match(text, /Calidad 3 trabajos revisados, 1 sin problemas · 1 sin veredicto · 5 problemas encontrados/);
	assert.doesNotMatch(text, /4 trabajos revisados|3 trabajos revisados, 2 sin problemas/);

	const onlyProblems = [
		run("audit-1", { at: ago(30), unattributed: 2, orchestrator: 1, runId: "IDU-anon" }),
	];
	const anonymous = flat(resultsSummary(onlyProblems, [], NOW));
	assert.match(anonymous, /Calidad pocos datos: 0 de 0 trabajos revisados sin problemas · 3 problemas encontrados/);
	assert.doesNotMatch(anonymous, /1 trabajo revisado|sin veredicto/);

	const withoutVerdict = [
		run("work-1", { at: ago(40), runId: "IDU-w1", wrote: true }),
		run("audit-1", { at: ago(30), audited: "IDU-w1", runId: "IDU-a1" }),
	];
	const noProblems = flat(resultsSummary(withoutVerdict, [], NOW));
	assert.match(noProblems, /Calidad pocos datos: 0 de 1 trabajo revisado sin problemas · 1 sin veredicto · 0 problemas encontrados/);
});

test("results: mixed accounting versions and CLIs are not averaged together", () => {
	const account = (harness: string, work: number) =>
		tokenAccount(harness, {
			harness,
			tokens: { inputTokens: work, outputTokens: 0, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: null },
			reportedCostUsd: null,
			captured: true,
			incomplete: false,
		})!;
	const old = Array.from({ length: 3 }, (_, index) => run("work-1", { at: ago(100 + index), harness: "opencode", tokens: { input: 50_000, output: 0 }, accounting: undefined, durationMs: 4 * 60_000 }));
	const opencode = Array.from({ length: 3 }, (_, index) => run("work-1", { at: ago(80 + index), harness: "opencode", accounting: account("opencode", 100_000), tokens: undefined, durationMs: 4 * 60_000 }));
	const claude = Array.from({ length: 3 }, (_, index) => run("work-1", { at: ago(60 + index), harness: "claude", accounting: account("claude", 300_000), tokens: undefined, durationMs: 4 * 60_000 }));
	const out = resultsSummary([...old, ...opencode, ...claude], [], NOW);
	const text = flat(out);
	assert.match(text, /Eficiencia 300k tokens por trabajo terminado \(pocos datos\) · 6 con otra contabilidad, fuera del promedio/);
	assert.doesNotMatch(text, /150k|125k/);
	assertWidth(out);
});

test("results: Reparto says who did the work, including direct actions, looks, held and delegated", () => {
	const parent = "poda-terminal:t:split";
	const direct = (action: string): PodaDelegationRecord => ({ v: 1, at: ago(20), kind: "direct", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: action as PodaDelegationRecord["direct"] });
	const held = (labels: PodaDelegationRecord["labels"], needHash: string): PodaDelegationRecord => ({ v: 1, at: ago(18), kind: "held", parent, asked: "explore-1", slot: "explore-1", words: [], needHash, files: 0, labels });
	const history: PodaDelegationRecord[] = [
		direct("edit"),
		direct("test"),
		held(["recall"], "same"),
		held(["recall"], "memory"),
		held(["repeat"], "repeat"),
		run("explore-1", { at: ago(15), parent, needHash: "same", outcome: "finished" }),
		run("explore-2", { at: ago(14), parent, needHash: "no", outcome: "not_started", ok: false, tokens: null, runId: null }),
	];
	const out = resultsSummary(history, [], NOW);
	assert.match(flat(out), /Reparto 2 directos · 1 evitado por memoria · 1 evitado por repetición · 1 recuerdo no bastó · 1 delegado · 1 no arrancó/);
	assertWidth(out);
});

test("results: mochila counts deliveries and the two clearest attention facts, never more", () => {
	const history = [
		run("work-1", { at: ago(30), outcome: "not_started", ok: false, tokens: null, runId: null }),
		run("work-1", { at: ago(20), outcome: "not_started", ok: false, tokens: null, runId: null }),
	];
	const bag = [
		armario({ at: ago(50), delivered: ["codegraph", "engram"], used: ["engram"], requested: ["context7"] }),
		armario({ at: ago(40), delivered: ["codegraph"], used: [] }),
		armario({ at: ago(30), delivered: ["codegraph"], used: [] }),
		armario({ at: ago(20), delivered: ["codegraph"], used: [] }),
	];
	const out = resultsSummary(history, bag, NOW);
	const text = flat(out);
	assert.match(text, /Mochila de 5 herramientas entregadas se usó 1 \(20 %\) · 1 se pidió aparte/);
	const attention = out.split("\n").filter((line) => line.startsWith("Atención:"));
	assert.equal(attention.length, 2);
	assert.equal(attention[0], "Atención: work-1 no arrancó las últimas 2 veces.");
	assert.equal(attention[1], "Atención: codegraph se entregó 4 veces y nunca se usó.");
	assertWidth(out);
});

test("results: every line fits 100 columns and the whole view stays around ten lines", () => {
	const parent = "poda-terminal:t:20";
	const history: PodaDelegationRecord[] = [
		run("work-1", { at: ago(60), tokens: { input: 90_000, output: 46_000 }, durationMs: 4 * 60_000 }),
		run("work-2", { at: ago(61), tokens: { input: 120_000, output: 10_000 }, durationMs: 7 * 60_000 }),
		run("explore-1", { at: ago(62), tokens: { input: 80_000, output: 5_000 }, durationMs: 3 * 60_000 }),
		run("work-1", { at: ago(63), outcome: "incomplete" }),
		run("work-2", { at: ago(64), outcome: "failed" }),
		run("explore-1", { at: ago(65), outcome: "not_started", ok: false, tokens: null, runId: null }),
		run("explore-1", { at: ago(66), outcome: "not_started", ok: false, tokens: null, runId: null }),
		run("work-3", { at: ago(67), outcome: "unknown", tokens: null, durationMs: 1000 }),
		run("work-1", { at: ago(40), parent, runId: "IDU-long-w1", wrote: true }),
		run("work-2", { at: ago(41), runId: "IDU-long-w2", wrote: true }),
		run("work-3", { at: ago(42), runId: "IDU-long-w3", wrote: true }),
		run("audit-1", { at: ago(30), audited: "IDU-long-w1", defects: 4, unattributed: 2, orchestrator: 1 }),
		run("audit-1", { at: ago(29), audited: "IDU-long-w2", clean: true }),
		run("audit-1", { at: ago(28), audited: "IDU-long-w3", defects: 2 }),
		direct("edit", { at: ago(20) }),
		direct("edit", { at: ago(19) }),
		direct("edit", { at: ago(18) }),
		direct("predict", { at: ago(17), predicted: ["src/a.ts", "src/b.ts", "src/c.ts"] }),
		direct("hit", { at: ago(16), file: "src/a.ts" }),
	];
	const bag = [
		armario({ at: ago(50), delivered: ["codegraph", "engram", "context7"], used: ["engram"], requested: ["memory"] }),
		armario({ at: ago(40), delivered: ["codegraph"], used: [] }),
		armario({ at: ago(30), delivered: ["codegraph"], used: [] }),
	];
	const out = resultsSummary(history, bag, NOW);
	assertWidth(out);
	assert.ok(out.split("\n").length <= 11, `view has ${out.split("\n").length} lines`);
	assert.match(flat(out), /Eficiencia 106k tokens por trabajo terminado \(pocos datos\) · mediana 4 min \(pocos datos\)/);
	assert.doesNotMatch(flat(out), /cambios? hechos? por el orquestador sin agente/);
	assert.match(flat(out), /Reparto 3 directos · 0 evitados por memoria · 0 evitados por repetición · 12 delegados · 2 no arrancaron/);
	assert.match(flat(out), /Eficacia 82 % terminó: 9 de 11 \(pocos datos\) · 1 a medias · 1 falló · 2 no arrancaron · 1 sin saberse/);
	assert.match(flat(out), /Calidad 3 trabajos revisados, 1 sin problemas · 9 problemas encontrados · 0 correcciones tuyas/);
	assert.match(flat(out), /Mochila de 5 herramientas entregadas se usó 1 \(20 %\) · 1 se pidió aparte · de 3 archivos que PODA sugirió se usó 1/);
});
