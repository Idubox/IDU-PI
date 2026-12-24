import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { adviceSummary, auditAdvice, auditAdviceTally, auditorTallies, timeForecast } from "../src/poda/terminal/advice.js";
import { callDelegateTool } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, defectsSeen, shadowChoice } from "../src/poda/terminal/learning.js";

const NOW = Date.now();
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
let count = 0;

function run(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	count += 1;
	return { v: 1, at: at(60), kind: "run", parent: "poda-terminal:t:1", asked: slot, slot, ranSlot: slot, words: [], needHash: "h", files: 0, labels: [], runId: `IDU-${count}`, harness: "opencode", model: "m1", ok: true, outcome: "finished", ...fields };
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return (state + 0.5) / 4294967296;
	};
}

test("advice: an audit is worth it for delicate files, many files of code or work left halfway, and not for the rest", () => {
	const work = (changed: string[], fields: Partial<PodaDelegationRecord> = {}) => auditAdvice(run("work-1", { wrote: true, changed, ...fields }));
	assert.equal(work(["src/ui/button.ts"]), null);
	assert.equal(work(["docs/a.md", "docs/auth.md"]), null, "no code");
	assert.equal(work(["src/auth/login.ts"]), "delicate");
	assert.equal(work(["src\\process-kill.ts"]), "delicate", "with the separators of Windows");
	assert.equal(work(["src/author.ts"]), null, "a word inside another is not it");
	assert.equal(work(["test/auth.test.ts"]), null, "a test is not the thing it tests");
	assert.equal(work([1, 2, 3, 4, 5].map((n) => `src/m${n}.ts`)), "many_files");
	assert.equal(work([1, 2, 3, 4, 5].map((n) => `src/m${n}.ts`), { exclusive: false }), null, "some may be of the one that wrote beside it");
	assert.equal(work(["src/a.ts"], { outcome: "incomplete" }), "halfway");
	assert.equal(auditAdvice(run("work-1", { wrote: true })), null, "nobody knows what it changed");
});

test("advice: it is held only against the work that was audited", () => {
	const delicate = run("work-1", { wrote: true, changed: ["src/auth.ts"] });
	const simple = run("work-1", { wrote: true, changed: ["src/a.ts"] });
	const nobody = run("work-1", { wrote: true, changed: ["src/security.ts"] });
	const nothing = run("work-1", { wrote: true, changed: [] });
	const records = [delicate, simple, nobody, nothing, run("audit-1", { attributed: { [delicate.runId!]: 2 }, defects: 2 }), run("audit-1", { audited: simple.runId!, defects: 0, clean: true })];
	assert.deepEqual(auditAdviceTally(records), { works: 3, advised: { delicate: 2, many_files: 0, halfway: 0 }, yes: { audited: 1, found: 1 }, no: { audited: 1, found: 0 } });
	assert.match(adviceSummary(records, NOW), /De 3 trabajos con cambios, PODA habría pedido auditar 2: 2 por archivos delicados/);
	assert.match(adviceSummary(records, NOW), /Con menos de 20 no se puede juzgar/);
	assert.match(adviceSummary([nobody], NOW), /Ninguno de ellos tiene una auditoría atribuida/);
	assert.equal(adviceSummary([], NOW), "");
});

test("advice: an auditor that did not start is not one that reviews badly, and the files it pointed at are followed", () => {
	const seen = defectsSeen("- **High — `src/a.ts:3`**: race\n- Medium: `src/b.ts` leaks\n- Crítico: se borra `src/c.ts`");
	assert.deepEqual(seen, { severity: { critical: 1, high: 1, medium: 1 }, cited: ["src/a.ts", "src/b.ts", "src/c.ts"] });
	const records = [
		run("audit-1", { at: at(50), unattributed: 3, durationMs: 120_000, ...seen }),
		run("work-1", { at: at(40), wrote: true, changed: ["src/a.ts"] }),
		run("audit-1", { at: at(30), verdict: "blocked", outcome: "incomplete" }),
		run("audit-1", { at: at(20), clean: true, durationMs: 240_000 }),
		run("audit-1", { at: at(19) }),
		run("audit-2", { outcome: "not_started", ok: false }),
		run("audit-2", { outcome: "failed", ok: false }),
		{ ...run("x"), at: at(10), kind: "direct", direct: "edit", slot: null, ranSlot: undefined, runId: null, changed: ["src/c.ts"] } as PodaDelegationRecord,
		run("work-1", { at: at(5), parent: "poda-terminal:other:1", wrote: true, changed: ["src/b.ts"] }),
	];
	const [first, second] = auditorTallies(records);
	assert.deepEqual(first, { slot: "audit-1", useful: 1, clean: 1, open: 1, other: 1, broken: 0, problems: { critical: 1, high: 1, medium: 1 }, cited: 3, attended: 2, usualMs: 180_000 }, "another screen's change is not an answer to it");
	assert.deepEqual([second!.slot, second!.broken, second!.useful + second!.clean + second!.open + second!.other, second!.usualMs], ["audit-2", 2, 0, null]);
	assert.match(adviceSummary(records, NOW), /audit-2 .*2 sin arrancar o cortadas/);
});

test("advice: the times to expect are held against the ones that came, by agent, CLI and model", () => {
	const times = [100, 110, 120, 130, 140].map((ms) => run("work-1", { durationMs: ms }));
	assert.deepEqual(timeForecast(times), { runs: 0, inside: 0 }, "five are needed first");
	assert.deepEqual(timeForecast([...times, run("work-1", { durationMs: 121 }), run("work-1", { durationMs: 900 })]), { runs: 2, inside: 1 });
	assert.deepEqual(timeForecast([...times, run("work-1", { durationMs: 121, model: "m2" })]), { runs: 0, inside: 0 }, "another model is another agent");
});

test("shadow: among agents as good as each other the faster one is preferred, and a slower one that fails less can still win", () => {
	const agents = ["explore-1", "explore-2"].map((slot) => ({ slot, canWrite: false }));
	const many = (slot: string, good: number, bad: number, ms: number): PodaDelegationRecord[] => [...Array.from({ length: good }, () => run(slot, { durationMs: ms })), ...Array.from({ length: bad }, () => run(slot, { ok: false, outcome: "failed" }))];
	const pick = (records: PodaDelegationRecord[], seed = 5) => shadowChoice({ chosen: agents[0]!, agents, standings: agentStandings(records, NOW), byRole: true, random: seeded(seed) })!;
	const faster = pick([...many("explore-1", 8, 0, 600_000), ...many("explore-2", 8, 0, 120_000)]);
	assert.deepEqual([faster.pick, faster.policy, faster.usualMs], ["explore-2", 2, { asked: 600_000, pick: 120_000 }]);
	assert.ok(faster.wins! > 0.95, `sure of it: ${faster.wins}`);
	const better = Array.from({ length: 200 }, (_, seed) => pick([...many("explore-1", 20, 0, 105_000), ...many("explore-2", 20, 3, 100_000)], seed + 1)).filter((one) => one.pick === "explore-1").length;
	assert.ok(better > 100, `the slower one that fails less: ${better} of 200`);
	const untimed = pick([...many("explore-1", 8, 0, 0), ...many("explore-2", 8, 0, 120_000)]);
	assert.deepEqual([untimed.policy, untimed.usualMs], [undefined, undefined], "without the times of both, only quality");
});

test("shadow: what a slot did with another model weighs less, and is not forgotten", () => {
	const before = Array.from({ length: 8 }, () => run("work-1", { model: "old", ok: false, outcome: "failed", at: at(1) }));
	const after = Array.from({ length: 4 }, () => run("work-1", { model: "new", at: at(0) }));
	const standing = agentStandings([...before, ...after], NOW).get("work-1")!;
	assert.ok(Math.abs(standing.chance - 5 / 14) < 0.01, "what the orchestrator sees is as before");
	assert.ok(Math.abs(standing.alpha - 5) < 0.01 && Math.abs(standing.beta - 3) < 0.01, `${standing.alpha}, ${standing.beta}`);
});

test("look: a search for one|other finds either, unless the file has it written like that", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-look-either-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const gap = Array.from({ length: 12 }, () => "-");
	writeFileSync(join(dir, "a.ts"), ["const alpha = 1;", ...gap, "const beta = 2;", ...gap, "type Both = X|Y;", ...gap, "let X;"].join("\n"));
	const look = async (query: string): Promise<string> => (await callDelegateTool({ look: `a.ts?${query}` }, { port: { list: () => [], send: () => assert.fail("no agent") }, workingDir: dir, clean: true })).content[0]!.text;
	const both = await look("alpha|beta");
	assert.match(both, /2 matches/);
	assert.match(both, /1: const alpha/);
	assert.match(both, /14: const beta/);
	assert.match(await look("X|Y"), /1 match /);
	assert.match(await look("gamma|delta"), /no line contains/);
});
