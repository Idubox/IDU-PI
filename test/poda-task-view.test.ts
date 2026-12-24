import assert from "node:assert/strict";
import test from "node:test";
import type { PriceBook } from "../src/poda/terminal/costs.js";
import type { PodaDelegationRecord, PodaTurnQuota } from "../src/poda/terminal/delegations.js";
import { recentTasks, taskDetail, tasksSummary } from "../src/poda/terminal/task-view.js";
import { tokenAccount, type TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { readTurnUsage, type TurnUsage } from "../src/poda/terminal/turn-usage.js";

const NOW = Date.now();
const at = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const flat = (text: string): string => text.replace(/\s+/g, " ");
/** One price for GPT; nothing else has one. */
const book: PriceBook = { find: (_provider, model) => (model.startsWith("gpt") ? { price: { inputPer1M: 10, outputPer1M: 10, cacheReadPer1M: 1, source: "models.dev" }, list: "openai", own: true } : null) };
const account = (harness: string, input: number, output: number, cacheRead: number, cost: number | null): TokenAccount =>
	tokenAccount(harness, { harness, captured: true, incomplete: false, reportedCostUsd: cost, tokens: { inputTokens: input, outputTokens: output, reasoningTokens: null, cacheReadTokens: cacheRead, cacheWriteTokens: 0, totalTokens: null } })!;
const parent = (turn: number): string => `poda-terminal:a:${turn}`;
const DEEPSEEK = "vercel/deepseek/deepseek-v4.1-flash-1214";
const base = { v: 1 as const, words: [], needHash: "h", files: 0, labels: [] };

function turn(number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}, ok = true, cancelled = false): PodaDelegationRecord {
	const usage: TurnUsage = { ...readTurnUsage("codex", []), model: "gpt-6.3-astra", account: account("codex", 100_000, 0, 0, null), partial: false };
	return { ...base, at: at(minutes), kind: "turn", parent: parent(number), task: parent(number), asked: "", slot: null, turn: { cli: "codex", model: "gpt-6.3-astra", effort: "auto", ok, cancelled, violation: false, resumed: false, wallMs: 120_000, usage, quota: null }, ...fields };
}

function run(id: string, slot: string, number: number, minutes: number, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return { ...base, at: at(minutes), kind: "run", parent: parent(number), asked: slot, slot, ranSlot: slot, runId: id, ok: true, outcome: "finished", harness: "opencode", model: DEEPSEEK, durationMs: 60_000, accounting: account("opencode", 300_000, 0, 1_000_000, 0.5), ...fields };
}
const direct = (action: "edit" | "test", number: number, minutes: number, ok = true): PodaDelegationRecord => ({ ...base, at: at(minutes), kind: "direct", direct: action, parent: parent(number), asked: "", slot: null, ok, ...(action === "edit" ? { file: "src/a.ts", changed: ["src/a.ts"], wrote: true } : { testName: "test" }) });
const wrote = { wrote: true, changed: ["src/a.ts"] } as const;

test("task view: finished is not verified, and what backs a result is said", () => {
	const evidence = (records: PodaDelegationRecord[]) => {
		const [task] = recentTasks(records);
		return [task!.state, task!.evidence];
	};
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4)]), ["finished", "unverified"], "the word of an agent proves nothing");
	assert.deepEqual(evidence([run("1", "explore-1", 1, 5), turn(1, 4)]), ["finished", "nothing_changed"]);
	const audit = (fields: Partial<PodaDelegationRecord>) => [run("1", "work-1", 1, 9, wrote), run("2", "audit-1", 1, 6, { audited: "1", ...fields }), turn(1, 4)];
	assert.deepEqual(evidence(audit({ clean: true, defects: 0 })), ["finished", "audited"]);
	assert.deepEqual(evidence(audit({ defects: 2 })), ["finished", "problems"]);
	assert.deepEqual(evidence([...audit({ defects: 2 }).slice(0, 2), direct("edit", 1, 5), direct("test", 1, 4.5), turn(1, 4)]), ["finished", "tested"], "fixed and tested after the audit");
	assert.deepEqual(evidence([...audit({ defects: 2 }).slice(0, 2), direct("edit", 1, 5), turn(1, 4)]), ["finished", "problems"], "an edit after the audit does not prove that it was right, nor that it was fixed");
	assert.deepEqual(evidence([direct("test", 1, 8), direct("edit", 1, 6), turn(1, 4)]), ["finished", "unverified"], "the tests are of before the change");
	assert.deepEqual(evidence([direct("edit", 1, 8), direct("test", 1, 6, false), turn(1, 4)]), ["finished", "tests_failed"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4, {}, false, true)]), ["cancelled", "unverified"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote)]), ["open", "unverified"], "without the record of its turn nobody knows how it ended");
	const correction: PodaDelegationRecord = { ...base, at: at(3), kind: "correction", parent: parent(1), asked: "", slot: null };
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4), correction]), ["finished", "problems"]);
	assert.deepEqual(evidence([run("1", "work-1", 1, 5, wrote), turn(1, 4), correction, direct("edit", 2, 2), direct("test", 2, 1.5), turn(2, 1, { task: parent(1), link: { kind: "correction", turn: parent(1) } })]), ["finished", "tested"], "a later turn dealt with it");
});

test("task view: the list groups the turns of a task, newest first, and every line fits", () => {
	const history = [
		turn(1, 60), run("1", "work-1", 1, 61, { ...wrote, waited: { ms: 40_000, aloneMs: 30_000 } }),
		turn(2, 40, { task: parent(1), link: { kind: "continuation", turn: parent(1) } }),
		run("2", "arch-1", 3, 21, { harness: "antigravity", model: "gemini-helium-high", accounting: undefined, waited: { ms: 0, aloneMs: 0 } }), turn(3, 20),
	];
	assert.deepEqual(recentTasks(history).map((task) => [task.id, task.turns, task.runs, task.wallMs]), [[parent(3), 1, 1, 120_000], [parent(1), 2, 1, 240_000]]);
	const out = tasksSummary(history, NOW, book);
	for (const line of out.split("\n")) assert.ok(line.length <= 100, `${line.length}: ${line}`);
	const text = flat(out);
	assert.match(text, /no es lo que cobró tu plan/);
	assert.match(text, /Total ≥\$3,50 · informado \$0,500 · estimado \$3,00 con tarifa de hoy · faltan 1 de 5 trabajos/);
	assert.match(text, /Reparto ≥\$3,50 = orquestador ~\$3,00 \+ agentes ≥\$0,500 /);
	assert.doesNotMatch(text, /Espera /, "no turn says how long it waited");
	assert.match(text, /Orquestador ~\$3,00 85,7 % 300k 50 % 0 0 3 6 min —/, "its share of the cost and of the tokens are two figures");
	assert.match(text, /Implementación \$0,500 14,3 % 300k 50 % 1M 0 1 1 min 30 s/);
	assert.match(text, /Arquitectura — — — 0 % — — 1 1 min 0 s/, "it worked while the orchestrator did something else");
	assert.match(text, /Recuperación nada registrado/);
	assert.match(text, /1 .{8,14} ≥\$1,00 2 min · 1 agente · terminada, sin cambios que verificar/);
	assert.match(text, /2 .{8,14} ~\$2,50 4 min · 2 turnos · 1 agente · terminada, sin verificar/);
	assert.equal(tasksSummary([], NOW, book), "COSTO Y TAREAS · todavía no hay tareas registradas");
});

test("task view: the breakdown keeps API cost, money and subscription apart, and says what is missing", () => {
	const quota = (before: number, after: number, used: [number, number] | null): PodaTurnQuota => ({
		before: { at: at(9), windows: used ? {} : { week: before }, ...(used ? { balance: { unit: "usd" as const, remaining: 5 - used[0], used: used[0] } } : {}) },
		after: { at: at(7), windows: used ? {} : { week: after }, ...(used ? { balance: { unit: "usd" as const, remaining: 5 - used[1], used: used[1] } } : {}) },
	});
	const source = (group: string, billing: "api" | "plan") => ({ provider: group, account: "acc-1", group, billing });
	const history = [
		run("IDU-1", "work-1", 1, 8, { ...wrote, ok: false, outcome: "failed", source: source("vercel", "api"), quota: quota(0, 0, [0.3, 0.31]) }),
		run("IDU-2", "work-2", 1, 7, { ...wrote, retry: { of: "IDU-1", after: "failed" }, source: source("opendesign", "api") }),
		run("IDU-3", "audit-2", 1, 7, { harness: "codex", model: "gpt-6.3-astra", accounting: account("codex", 10_000, 0, 0, null), audited: "IDU-2", clean: true, defects: 0, verdict: "clean", source: source("codex", "plan"), quota: quota(44, 42, null) }),
		turn(1, 4, { source: source("claude", "plan") }),
	];
	const out = taskDetail(history, 1, book)!;
	for (const line of out.split("\n")) assert.ok(line.length <= 100, `${line.length}: ${line}`);
	const text = flat(out);
	assert.match(text, /^TAREA 1 · .+ · terminada, sin verificar/, "the failed run also wrote and nobody reviewed it");
	assert.match(text, /Costo API ~\$2,10 · informado \$1,00 · estimado \$1,10 con tarifa de hoy · todos los trabajos con costo/);
	assert.match(text, /Recuperación \$1,00 en 2 trabajos \((fallidos|reintentos) \$0,500, (fallidos|reintentos) \$0,500\) · ya está dentro del total/);
	assert.match(text, /Dinero real vercel \$0,010 observado/);
	assert.match(text, /Suscripción codex semana 2 % observado/);
	assert.match(text, /Sin lectura opendesign, claude/);
	assert.match(text, /work-1 deepseek-v4\.1-flash-1214 · 1 min · \$0,500 · falló/);
	assert.match(text, /work-2 .+ · terminó, reintento, auditado sin problemas/);
	assert.match(text, /audit-2 gpt-6\.3-astra · 1 min · ~\$0,100 · terminó, no encontró problemas/);
	assert.match(text, /Principal gpt-6\.3-astra, en todas sus funciones: 52,4 % del costo conocido/);
	assert.equal(taskDetail(history, 2, book), null);
	assert.equal(taskDetail(history, 0, book), null);
});
