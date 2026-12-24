import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, podaArmarioRequestLogPath, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger, podaDelegationsPath, podaLearningDir, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, attributeDefects, bestByRole, compareArmarioShadow, correctedRun, correctedRuns, countDefects, defectsByRun, learningSummary, overconsumption, readPodaDelegations, couldBeEven, sampleBeta, shadowChoice, standingNote, usualSpend } from "../src/poda/terminal/learning.js";
import { armarioPath, chooseArmario, predictArmario, readArmario, recordArmario, type ArmarioRecord } from "../src/poda/terminal/armario.js";
import { idupiOrchestratorPort, writeIduDoMcpConfig } from "../src/poda/terminal/orchestrator.js";
import { filePodaProjectMemory, podaProjectMemoryRoot } from "../src/poda/terminal/project-memory.js";
import { memoriaPath } from "../src/poda/memory/memoria-launch.js";
import { tokenAccount } from "../src/poda/terminal/token-accounting.js";
import { isCorrection } from "../src/poda/terminal/intent.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "explore-2", harness: "commandcode", model: "m2", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "m4", effort: null, role: "Auditoría", canWrite: false },
];

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

function run(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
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
		runId: `IDU-${slot}-${Math.random().toString(36).slice(2, 8)}`,
		ranSlot: slot,
		harness: AGENTS.find((agent) => agent.slot === slot)?.harness ?? "opencode",
		ok: true,
		tokens: { input: 38_000, output: 2_000 },
		...fields,
	};
}

function setup(past: PodaDelegationRecord[], reply: (slot: string) => Partial<PodaAgentReply> = () => ({})) {
	const records: PodaDelegationRecord[] = [];
	const waiting: (() => void)[] = [];
	let sent = 0;
	const sentSlots: string[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			sent += 1;
			sentSlots.push(slot);
			const answer: PodaAgentReply = { ok: true, text: "answer", slot, harness: AGENTS.find((agent) => agent.slot === slot)!.harness, model: "m", sessionId: null, durationMs: 2000, tokens: { input: 38_000, output: 2_000 }, notes: [], runId: `IDU-now-${sent}`, ...reply(slot) };
			return { cancel: () => {}, done: new Promise<PodaAgentReply>((finish) => void waiting.push(() => finish(answer))) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/proyecto",
		clean: false,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		ledger: { record: (entry) => void records.push(entry), history: () => [...past, ...records] },
	};
	/** Lets the agent sent first that is still working answer. */
	const finish = async (): Promise<void> => {
		for (let n = 0; n < 50 && waiting.length === 0; n++) await new Promise((resume) => setImmediate(resume));
		waiting.shift()?.();
	};
	return { options, records, finish, sentSlots };
}

const say = (result: { content: readonly { text: string }[] }) => result.content[0]!.text;

test("learning: an auditor's problems are counted by their severity, and a clean review counts none", () => {
	const review = [
		"| # | Verdict | Evidence |",
		"| 1. Secrets | **Not fixed** | `armario.ts:72` |",
		"**HIGH — Secrets still reach disk.**",
		"- **Medium — `src/process-manager.ts:644`**: resumed sessions skip the check.",
		"2. Critical: the lock is never released",
		"- Low: a comment is stale",
		"No new high-severity regression identified.",
	].join("\n");
	assert.equal(countDefects(review), 3);
	assert.equal(countDefects("1. **Fixed** — `src/cli-canary.ts:229`.\n\nNo new serious problems found."), 0);
	assert.equal(countDefects("- **Alta** — la clave queda en el registro\n- Media: falta una prueba"), 2);
	assert.equal(countDefects("High: none\n## Critical (0)\nMedium confidence in this reading.\n- Medium: n/a"), 0, "nothing reported");
	assert.equal(countDefects("[P1] High: the cache is never cleared\n**Severity: High**\n| HIGH | race in save |"), 3);
	assert.equal(countDefects("0 critical issues\nHigh-level summary first.\n| Critical | 2 |\nMedium-term plan"), 0, "counts, words and tables of counts are not problems");
	assert.equal(countDefects("· High — the lock leaks\n⚠️ Medium: retry loops\n- **Altos** — dos rutas sin permiso"), 3);
});

test("learning: what is usual comes from runs of the same role on the same CLI, and only a big run far above it is pinched", () => {
	const past = [...Array.from({ length: 5 }, () => run("explore-1")), run("explore-2", { tokens: { input: 900_000, output: 0 } })];
	const usual = usualSpend(past, "explore", "opencode");
	assert.equal(usual, 40_000, "commandcode's run is another CLI and does not count");
	assert.equal(usualSpend(past.slice(0, 4), "explore", "opencode"), null, "four runs are too few to say");
	assert.equal(overconsumption(200_000, usual), 5);
	assert.equal(overconsumption(100_000, usual), null, "2.5 times is not enough");
	assert.equal(overconsumption(45_000, 10_000), null, "a small run is not worth a word");
});

test("learning: a run far above what is usual is pinched in its answer and in the record", async () => {
	const past = Array.from({ length: 5 }, () => run("explore-1"));
	const { options, records, finish } = setup(past, () => ({ tokens: { input: 195_000, output: 5_000 } }));
	const pending = callDelegateTool({ need: "mapea todo el repositorio", agent: "explore-1" }, options);
	await finish();
	const answer = say(await pending);
	assert.match(answer, /\nPODA: this run spent 5\.0× what explore runs on opencode usually spend \(40k tokens\)\. That is only noted, not held against explore-1/);
	assert.deepEqual([records.at(-1)!.labels, records.at(-1)!.outcome], [["overconsumed"], "finished"]);
	assert.equal(agentStandings([...past, ...records], Date.now() + 1000).get("explore-1")!.good, 6, "and it is true: it went as well as the others");
});

test("learning: an audit after work in the same screen counts its problems against that work", async () => {
	const { options, records, finish } = setup([], (slot) => (slot === "audit-1" ? { text: "- **High — `a.ts:1`**: race\n- **Medium — `b.ts:2`**: leak" } : {}));
	const work = callDelegateTool({ need: "implementa el botón", agent: "work-1" }, options);
	await finish();
	await work;
	await new Promise((resume) => setTimeout(resume, 5));
	const audit = callDelegateTool({ need: "audita el botón", agent: "audit-1" }, options);
	await finish();
	const answer = say(await audit);
	const worked = records.find((record) => record.slot === "work-1")!;
	assert.equal(worked.wrote, true);
	assert.match(answer, new RegExp(`\\nPODA: 2 problems reported in the work of work-1 \\(run ${worked.runId}\\); counted against it\\.`));
	const audited = records.at(-1)!;
	assert.deepEqual([audited.audited, audited.defects, audited.labels], [worked.runId, 2, ["defects"]]);
	// Two pieces of work since the last audit and none named: nobody is blamed. Named, that one is.
	const two = setup([run("work-1", { parent: "poda-terminal:t:5", wrote: true, runId: "IDU-a" }), run("work-2", { parent: "poda-terminal:t:5", wrote: true, runId: "IDU-b", ranSlot: "work-2", slot: "work-2" })], () => ({ text: "- High: x" }));
	const unclear = callDelegateTool({ need: "audita lo último", agent: "audit-1" }, { ...two.options, parent: "poda-terminal:t:6" });
	await two.finish();
	assert.doesNotMatch(say(await unclear), /problems? reported/);
	const clear = callDelegateTool({ need: "audita el trabajo de work-2", agent: "audit-1" }, { ...two.options, parent: "poda-terminal:t:7", answered: new Map() });
	await two.finish();
	assert.match(say(await clear), /1 problem reported in the work of work-2 \(run IDU-b\)/);
	// Work in another screen is not what this audit reviewed.
	const other = setup([run("work-1", { parent: "poda-terminal:otra:3", wrote: true })], () => ({ text: "- High: x" }));
	const alone = callDelegateTool({ need: "audita", agent: "audit-1" }, other.options);
	await other.finish();
	assert.doesNotMatch(say(await alone), /problems reported/);
});

test("learning: the listing says how each agent did lately and which of a role has gone best, without changing anything", async () => {
	const past = [
		...Array.from({ length: 4 }, () => run("explore-1", { ok: false })),
		run("explore-1"),
		...Array.from({ length: 5 }, () => run("explore-2")),
	];
	const { options } = setup(past);
	const listed = say(await callDelegateTool({}, options));
	assert.match(listed, /explore-1 .* · lately 1 of 5 went well \(0 verified\)\n/, "one run that went well does not say what is usual");
	assert.match(listed, /explore-2 .* · lately 5 of 5 went well \(0 verified\), usually 40k tokens/);
	assert.match(listed, /Learned from earlier delegations \(yours to weigh, nothing is changed by it\):\nexplore: explore-2 has gone best lately \(5 of 5 went well\)\./);
	assert.match(listed, /A role alone .* picks its first slot that is available\./, "a role still goes to its first slot: what was learned is only said");
});

test("learning: work an auditor found problems in did not go well, and a pinched run did, told apart", () => {
	const work = run("work-1", { wrote: true });
	const standings = agentStandings([work, run("work-1"), run("work-1", { labels: ["overconsumed"] }), run("audit-1", { audited: work.runId!, defects: 3 })], NOW);
	const standing = standings.get("work-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.defects, standing.overconsumed], [3, 2, 3, 1]);
	const twice = agentStandings([work, run("audit-1", { audited: work.runId!, defects: 3 }), run("audit-2", { audited: work.runId!, defects: 2 })], NOW);
	assert.equal(twice.get("work-1")!.defects, 3, "two audits of the same work do not add up the same problems");
	assert.deepEqual(bestByRole(["work-1"], standings), [], "one agent of a role is compared with nobody");
});

test("learning: /aprendizaje sums up the record, and the file is read back with a cut line left out", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-learning-"));
	try {
		const path = join(dir, "delegations.jsonl");
		const ledger = filePodaDelegationLedger(path);
		ledger.record(run("explore-1", { labels: ["rerouted"] }));
		ledger.record({ ...run("explore-2"), kind: "held", labels: ["repeat"] });
		ledger.record(run("audit-1", { audited: "IDU-x", defects: 2, labels: ["defects"] }));
		writeFileSync(path, `${JSON.stringify(run("explore-1")).slice(0, 40)}\n`, { flag: "a" });
		const history = readPodaDelegations(path);
		assert.equal(history.length, 3);
		assert.deepEqual(ledger.history!().length, 3);
		// Read again only for what was appended; and when the file is set aside, what is in `.1` still counts.
		ledger.record(run("explore-2"));
		assert.equal(ledger.history!().length, 4);
		renameSync(path, `${path}.1`);
		ledger.record(run("work-1"));
		assert.equal(ledger.history!().length, 5);
		const summary = learningSummary(history, NOW);
		assert.match(summary, /2 delegaciones trabajaron; 1 las respondió PODA sin agente \(1 repetidas en el mismo turno, 0 con su memoria\)/);
		assert.match(summary, /1 pasaron a otro agente/);
		assert.match(summary, /1 auditorías revisaron trabajo de agentes y encontraron 2 problemas/);
		assert.match(summary, /Nada de esto cambia a quién se envía ni qué se permite/);
		assert.match(learningSummary([], NOW), /todavía no aprendió nada/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("learning: an audit sent while work is still being written blames nobody, and big numbers are said in millions", async () => {
	const { options, finish } = setup([], (slot) => (slot === "audit-1" ? { text: "- High: x" } : {}));
	const work = callDelegateTool({ need: "implementa el botón", agent: "work-1" }, options);
	const audit = callDelegateTool({ need: "audita el botón", agent: "audit-1" }, options);
	await finish();
	await finish();
	const answers = (await Promise.all([work, audit])).map(say);
	assert.doesNotMatch(answers.join("\n"), /problems? reported/);
	const { shortTokens } = await import("../src/poda/terminal/learning.js");
	assert.deepEqual([shortTokens(999_700), shortTokens(85_400), shortTokens(1_250_000)], ["1M", "85k", "1.3M"]);
});

test("learning: the end of the record keeps its first whole line", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-learning-"));
	try {
		const path = join(dir, "delegations.jsonl");
		const line = `${JSON.stringify(run("explore-1"))}\n`;
		writeFileSync(path, line.repeat(3));
		assert.equal(readPodaDelegations(path).length, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("learning: an audit that names other work blames nobody, and /aprendizaje counts one work's problems once", async () => {
	const { options, finish } = setup([run("work-1", { parent: "poda-terminal:t:5", wrote: true, runId: "IDU-a" })], () => ({ text: "- High: x" }));
	const other = callDelegateTool({ need: "audita lo que hizo work-3 ayer", agent: "audit-1" }, options);
	await finish();
	assert.doesNotMatch(say(await other), /problems? reported/);
	const work = run("work-1", { wrote: true });
	const summary = learningSummary([work, run("audit-1", { audited: work.runId!, defects: 3 }), run("audit-2", { audited: work.runId!, defects: 2 })], NOW);
	assert.match(summary, /2 auditorías revisaron trabajo de agentes y encontraron 3 problemas/);
});

test("learning: a cut that falls right at the start of a line keeps that line", () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-learning-"));
	try {
		const path = join(dir, "delegations.jsonl");
		// Lines of 512 bytes: the 2 MB read starts exactly where one begins.
		const bare = JSON.stringify({ ...run("explore-1"), notes: [""] });
		const line = `${JSON.stringify({ ...run("explore-1"), notes: ["x".repeat(511 - bare.length)] })}\n`;
		assert.equal(Buffer.byteLength(line), 512);
		writeFileSync(path, line.repeat(17_000));
		assert.equal(readPodaDelegations(path).length, (8 * 1024 * 1024) / 512);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("learning: what the user calls wrong is told apart from praise, questions and new requests", () => {
	for (const text of ["also build doesn't work", "now changes broke it", "ahora mira tampoco funciona", "ahora creaste algo que esta mal", "also tests are still failing", "now builds are still failing", "ahora mira, no funciona", "lo hiciste mal", "ahora hace tiempo que no funciona", "ahora el login no funciona", "ahora tampoco funciona", "Ahora sí que no funciona", "creo que no funciona", "parece que está mal", "¿por qué no funciona?", "ahora no funciona nada", "no funciona", "Sigue fallando el build", "esto está mal", "te equivocaste de archivo", "no era eso", "rompiste el login", "it doesn't work", "That’s wrong", "you broke the tests", "No, está mal"]) assert.equal(isCorrection(text), true, text);
	for (const text of ["now update the fallback when the cache doesn't work", "dime qué está mal en el auth", "ahora arregla esta pantalla, no funciona", "ahora revisa esta linea, esta mal", "no lo hiciste mal", "ahora por favor arregla el login, no funciona", "now please fix the login, it doesn't work", "ahora también revisa el login, no funciona", "ahora arregla el login, no funciona", "También revisa el build, está mal configurado", "Qué está mal acá?", "also add tests, the parser is wrong", "no está mal", "Perfecto, ahora revisá el login porque no funciona", "gracias! pero el build no funciona", "¿qué está mal en este archivo?", "what is wrong with the parser?", "no", "mejor hazlo en Rust", "agrega un botón de deshacer", "revert the last commit", "funciona perfecto", "nada está mal"]) assert.equal(isCorrection(text), false, text);
});

test("learning: a correction counts against the only writer of its turn, or the only agent, and against nobody when unclear", () => {
	const turn = (n: number) => `poda-terminal:t:${n}`;
	const correction = (n: number): PodaDelegationRecord => ({ v: 1, at: ago(5), kind: "correction", parent: turn(n), asked: "", slot: null, words: [], needHash: "", files: 0, labels: ["corrected"] });
	const writer = run("work-1", { parent: turn(1), wrote: true });
	const reader = run("explore-1", { parent: turn(1) });
	const alone = run("explore-2", { parent: turn(2) });
	const twoReaders = [run("explore-1", { parent: turn(3) }), run("audit-1", { parent: turn(3) })];
	// The correction of turn 2 was written before the record of its agent: it still counts. Turn 9 had no agent.
	const history = [writer, reader, correction(2), alone, ...twoReaders, correction(1), correction(1), correction(3), correction(9)];
	assert.equal(correctedRun(history, turn(1)), writer);
	assert.equal(correctedRun(history, turn(2)), alone);
	assert.equal(correctedRun(history, turn(3)), null);
	assert.deepEqual([...correctedRuns(history)].map((record) => record.runId).sort(), [writer.runId, alone.runId].sort());
	// A writer that failed before it got an id is still the one that worked: the reader beside it is not blamed.
	const lost = run("work-1", { parent: turn(4), wrote: true, ok: false, runId: null });
	const beside = run("explore-1", { parent: turn(4) });
	assert.equal(correctedRun([lost, beside, correction(4)], turn(4)), lost);
	assert.equal(agentStandings([lost, beside, correction(4)], NOW).get("work-1")!.corrected, 1);
	assert.equal(agentStandings([lost, beside, correction(4)], NOW).get("explore-1")!.good, 1);
	const standings = agentStandings(history, NOW);
	assert.equal(standings.get("work-1")!.corrected, 1, "corrected twice, counted once");
	assert.equal(standings.get("work-1")!.good, 0);
	assert.equal(standings.get("explore-1")!.good, 2, "the reader beside the writer is not blamed");
	assert.equal(standings.get("explore-2")!.corrected, 1);
	assert.equal(standings.get("audit-1")!.good, 1);
	const summary = learningSummary(history, NOW);
	assert.match(summary, /3 veces dijiste que el resultado de un turno estaba mal; 2 se pudieron atribuir a un agente/);
	assert.match(summary, /work-1 .* 1 correcciones/);
});

test("armario: an agent gets beforehand what agents of its role use, once enough of them did, whatever the need says", () => {
	const record = (slot: string, used: boolean, words: string[] = ["other"]): ArmarioRecord => ({ at: ago(10), slot, harness: "opencode", words, offered: ["codegraph", "engram"], predicted: [], asked: [], delivered: ["codegraph"], used: used ? ["codegraph"] : [], unknown: [], tools: {}, ok: true });
	const predict = (history: ArmarioRecord[], slot?: string) => predictArmario({ words: ["login"], offer: ["codegraph", "engram"], harness: "opencode", history, ...(slot ? { slot } : {}) });
	const audits = [record("audit-1", true), record("audit-2", true), record("audit-3", true)];
	const codegraph = predict(audits, "audit-4").find((prediction) => prediction.server === "codegraph")!;
	assert.equal(codegraph.reason, "role");
	assert.ok(codegraph.p >= 0.5);
	assert.deepEqual(chooseArmario(predict(audits, "audit-4"), []).delivered, ["codegraph"]);
	assert.equal(predict(audits, "explore-1").find((prediction) => prediction.server === "codegraph")!.reason, "prior", "another role says nothing");
	assert.equal(predict(audits).find((prediction) => prediction.server === "codegraph")!.reason, "prior", "without a slot, only words");
	assert.equal(predict(audits.slice(0, 2), "audit-4").find((prediction) => prediction.server === "codegraph")!.reason, "prior", "two runs are too few");
	// What the role delivered and did not use counts against it.
	const unused = [record("audit-1", true), record("audit-2", false), record("audit-3", false), record("audit-1", false)];
	assert.deepEqual(chooseArmario(predict(unused, "audit-4"), []).delivered, []);
	// What was seen with the words of the need, used or not, speaks before the role: a server the role uses everywhere
	// but that went unused with these words is not handed over.
	const everywhere = [...[1, 2, 3, 4, 5, 6].map((n) => record(`audit-${n}`, true)), record("audit-1", false, ["login"]), record("audit-2", false, ["login"])];
	assert.notEqual(predict(everywhere, "audit-4").find((prediction) => prediction.server === "codegraph")!.reason, "role");
	assert.deepEqual(chooseArmario(predict(everywhere, "audit-4"), []).delivered, []);
	// A word of the need that was seen used still decides when the role says less.
	const learned = [record("explore-1", true, ["login"]), record("explore-2", true, ["login"]), ...unused];
	assert.equal(predict(learned, "audit-4").find((prediction) => prediction.server === "codegraph")!.reason, "learned");
});

test("learning: the armario shadow predictor is compared by family and only readied with 30 new cases and fewer unused deliveries", () => {
	const base = (partial: Partial<ArmarioRecord>): ArmarioRecord => ({
		at: ago(1),
		slot: "work-1",
		harness: "opencode",
		words: [],
		offered: ["codegraph", "engram", "context7"],
		predicted: [],
		asked: [],
		delivered: [],
		used: [],
		unknown: [],
		tools: {},
		ok: true,
		...partial,
	});
	// An unknown use does not count for either variant.
	const blind = base({ predicted: ["codegraph"], delivered: ["codegraph"], unknown: ["codegraph"], shadow: { delivered: [], skills: [] } });
	assert.equal(compareArmarioShadow([blind]).find((entry) => entry.family === "codegraph")!.active.cases, 0);
	// One hidden mistake and one hidden success in every family.
	const record = base({
		predicted: ["context7"],
		delivered: ["context7"],
		offered: ["codegraph", "engram", "context7"],
		asked: ["codegraph"],
		requested: ["engram"],
		brokered: true,
		suggestedSkills: [],
		readSkills: ["release"],
		shadow: { delivered: ["codegraph", "engram"], skills: ["release"] },
	});
	const compared = compareArmarioShadow([record]);
	const byFamily = (family: string) => compared.find((entry) => entry.family === family)!;
	assert.deepEqual(byFamily("codegraph").active, { cases: 1, hits: 0, unused: 0, misses: 1 });
	assert.deepEqual(byFamily("codegraph").shadow, { cases: 1, hits: 1, unused: 0, misses: 0 });
	assert.deepEqual(byFamily("memoria").shadow.hits, 1);
	assert.deepEqual(byFamily("servers").active.unused, 1);
	assert.deepEqual(byFamily("skills").shadow.hits, 1);
	assert.equal(compared.every((entry) => !entry.ready), true, "few cases are never enough");
	// Thirty cases that avoid an unused delivery in the shadow make only that family ready.
	const unused = (n: number) => Array.from({ length: n }, () => base({ predicted: ["codegraph"], delivered: ["codegraph"], shadow: { delivered: [], skills: [] } }));
	const twentyNine = compareArmarioShadow(unused(29)).find((entry) => entry.family === "codegraph")!;
	assert.deepEqual([twentyNine.active.cases, twentyNine.active.unused, twentyNine.shadow.unused, twentyNine.ready], [29, 29, 0, false]);
	const thirty = compareArmarioShadow(unused(30)).find((entry) => entry.family === "codegraph")!;
	assert.deepEqual([thirty.active.cases, thirty.shadow.unused, thirty.ready], [30, 0, true]);
	// /aprendizaje shows the comparison in a few lines, with the ready mark only where it applies.
	const summary = learningSummary([run("work-1")], NOW, unused(30));
	assert.match(summary, /Predictor en sombra/);
	assert.match(summary, /· codegraph: 30 casos · activa 0 aciertos, 30 sin uso, 0 omisiones · sombra 0 aciertos, 0 sin uso, 0 omisiones · lista para activar/);
	assert.doesNotMatch(summary, /· memoria:.*lista para activar/);
});

/** A seeded random source, so that draws repeat. */
function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return (state + 0.5) / 4294967296;
	};
}

test("shadow: a Beta draw centres on what an agent did", () => {
	const random = seeded(7);
	const mean = (a: number, b: number) => Array.from({ length: 4000 }, () => sampleBeta(a, b, random)).reduce((sum, value) => sum + value, 0) / 4000;
	assert.ok(Math.abs(mean(8, 2) - 0.8) < 0.02);
	assert.ok(Math.abs(mean(1, 1) - 0.5) < 0.02);
	assert.ok(Math.abs(mean(0.5, 0.5) - 0.5) < 0.03, "shapes below 1 draw too");
	assert.equal(sampleBeta(3, 2, () => 1), 0.6, "a random source that never gives a usable draw ends at the mean");
	assert.equal(sampleBeta(0, 2), 0.5);
	assert.equal(sampleBeta(Number.NaN, 2), 0.5);
});

test("shadow: among even agents of a role the better one is drawn more often, and nothing is drawn when one is clearly better", () => {
	const past = [
		...Array.from({ length: 7 }, () => run("explore-1")),
		...Array.from({ length: 2 }, () => run("explore-1", { ok: false })),
		...Array.from({ length: 6 }, () => run("explore-2")),
		...Array.from({ length: 2 }, () => run("explore-2", { ok: false })),
		...Array.from({ length: 5 }, () => run("work-1")),
	];
	const standings = agentStandings(past, NOW);
	const explore1 = AGENTS[0]!;
	const random = seeded(3);
	const picks = Array.from({ length: 2000 }, () => shadowChoice({ chosen: explore1, agents: AGENTS, standings, byRole: true, random }));
	assert.deepEqual(picks[0]!.among, ["explore-1", "explore-2"], "work-1 writes and audit-1 is unknown: neither is among them");
	const first = picks.filter((pick) => pick!.pick === "explore-1").length;
	assert.ok(first > 1000 && first < 1900, `explore-1 drawn ${first} of 2000`);
	assert.equal(shadowChoice({ chosen: explore1, agents: AGENTS, standings, problems: new Map([["explore-2", { blocks: true }]]), byRole: true }), null, "a blocked agent is not a choice");
	assert.notEqual(shadowChoice({ chosen: explore1, agents: AGENTS, standings, problems: new Map([["explore-2", { blocks: false }]]), byRole: true }), null, "low quota is still a choice");
	const clear = agentStandings([...Array.from({ length: 9 }, () => run("explore-1")), ...Array.from({ length: 4 }, () => run("explore-2")), ...Array.from({ length: 5 }, () => run("explore-2", { ok: false }))], NOW);
	assert.equal(shadowChoice({ chosen: AGENTS[1]!, agents: AGENTS, standings: clear, byRole: true }), null, "explore-1 is clearly better: that is said in the listing, not drawn");
	assert.equal(shadowChoice({ chosen: AGENTS[3]!, agents: AGENTS, standings, byRole: true }), null, "an agent PODA does not know yet");
	// The best one blocked: the two left are even, and PODA still reads quota to find it out.
	const three = [{ slot: "explore-1", canWrite: false }, { slot: "explore-2", canWrite: false }, { slot: "explore-3", canWrite: false }];
	const spread = agentStandings([
		...Array.from({ length: 12 }, () => run("explore-1")),
		...Array.from({ length: 6 }, () => run("explore-2")),
		...Array.from({ length: 3 }, () => run("explore-2", { ok: false })),
		...Array.from({ length: 5 }, () => run("explore-3")),
		...Array.from({ length: 3 }, () => run("explore-3", { ok: false })),
	], NOW);
	assert.equal(shadowChoice({ chosen: three[1]!, agents: three, standings: spread, byRole: true }), null, "explore-1 is clearly better");
	assert.equal(couldBeEven({ chosen: three[1]!, agents: three, standings: spread }), true);
	assert.deepEqual(shadowChoice({ chosen: three[1]!, agents: three, standings: spread, problems: new Map([["explore-1", { blocks: true }]]), byRole: true })!.among, ["explore-2", "explore-3"]);
	assert.equal(couldBeEven({ chosen: AGENTS[1]!, agents: AGENTS, standings: clear }), false, "nothing near it: quota is not read");
});

test("learning: a writing run records the files it changed, even when git status looks the same, and overlapping writers are not exclusive", async (t) => {
	if (spawnSync("git", ["--version"]).error) return t.skip("git is not installed");
	const dir = mkdtempSync(join(tmpdir(), "poda-changes-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
	mkdirSync(join(dir, "src"));
	const file = join(dir, "src", "a.ts");
	writeFileSync(file, "const a = 1;\n");
	const agents: readonly PodaAgentInfo[] = [
		{ slot: "work-1", harness: "opencode", model: "m1", effort: null, role: "Trabajo", canWrite: true },
		{ slot: "work-2", harness: "opencode", model: "m2", effort: null, role: "Trabajo", canWrite: true },
	];
	const records: PodaDelegationRecord[] = [];
	const options: DelegateToolOptions = {
		port: {
			list: () => agents,
			send: () => {
				writeFileSync(file, "const a = 2;\n");
				return { cancel: () => {}, done: Promise.resolve({ ok: true, text: "hecho", slot: "work-1", harness: "opencode", model: "m1", sessionId: null, durationMs: 1000, tokens: null, notes: [] }) };
			},
		},
		workingDir: dir,
		clean: false,
		parent: "poda-terminal:t:1",
		writing: { count: 0 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	await callDelegateTool({ need: "cambia el archivo", agent: "work-1" }, options);
	assert.deepEqual(records[0]!.changed, ["src/a.ts"], "the same untracked status with different content is a change");
	assert.equal(records[0]!.exclusive, true);

	// Two writers at once: both are marked non-exclusive.
	const waiting: (() => void)[] = [];
	let sent = 0;
	const concurrent: DelegateToolOptions = {
		...options,
		writing: { count: 0 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
		port: {
			list: () => agents,
			send: ({ slot }): PodaAgentCall => {
				sent += 1;
				const reply: PodaAgentReply = { ok: true, text: "hecho", slot, harness: "opencode", model: "m1", sessionId: null, durationMs: 1000, tokens: null, notes: [] };
				return { cancel: () => {}, done: new Promise((finish) => void waiting.push(() => finish(reply))) };
			},
		},
	};
	const first = callDelegateTool({ need: "uno", agent: "work-1" }, concurrent);
	const second = callDelegateTool({ need: "dos", agent: "work-2" }, concurrent);
	for (let tries = 0; tries < 50 && sent < 2; tries++) await new Promise((resume) => setImmediate(resume));
	waiting.splice(0).forEach((finish) => finish());
	await Promise.all([first, second]);
	const writers = records.filter((record) => record.slot === "work-1" || record.slot === "work-2").slice(-2);
	assert.deepEqual(writers.map((record) => record.exclusive), [false, false]);
});

test("learning: the 5/8/7 audits attribute by cited files and keep the other 15 visible as unattributed", async () => {
	const parent = "poda-terminal:t:1";
	const work = (slot: string, id: string, changed: string[]): PodaDelegationRecord => run(slot, { parent, wrote: true, runId: id, ranSlot: slot, slot, changed, outcome: "finished", durationMs: 1000 });
	const past = [
		work("work-1", "IDU-w1", ["src/a.ts"]),
		work("work-2", "IDU-w2", ["src/shared.ts"]),
		work("work-3", "IDU-w3", ["src/shared.ts"]),
		work("work-4", "IDU-w4", ["src/other.ts"]),
	];
	const defects = (count: number, file: string | null): string =>
		Array.from({ length: count }, (_, index) => (file ? `- High — \`${file}:${index + 1}\`: problem ${index + 1}` : `- High: problem ${index + 1}`)).join("\n");
	const replies = [defects(5, "src/a.ts"), defects(8, null), defects(7, "src/shared.ts")];
	const { options, records, finish } = setup(past, (slot) => (slot === "audit-1" ? { text: replies.shift()! } : {}));
	const audit = async (need: string) => {
		const pending = callDelegateTool({ need, agent: "audit-1" }, options);
		await finish();
		return say(await pending);
	};
	const first = await audit("audita el boton");
	assert.match(first, /\nPODA: 5 problems reported in the work of work-1 \(run IDU-w1\); counted against it\./);
	const firstRecord = records.at(-1)!;
	assert.deepEqual([firstRecord.audited, firstRecord.defects, firstRecord.attributed], ["IDU-w1", 5, { "IDU-w1": 5 }]);
	const second = await audit("audita el segundo boton");
	assert.match(second, /\nPODA: 8 problems could not be attributed to any run; name the runId in the request to attribute them\./);
	assert.deepEqual([records.at(-1)!.unattributed, records.at(-1)!.audited], [8, undefined]);
	const third = await audit("audita el tercer boton");
	assert.match(third, /\nPODA: 7 problems could not be attributed to any run; name the runId in the request to attribute them\./);
	assert.deepEqual([records.at(-1)!.unattributed, [...(records.at(-1)!.unattributedSlots ?? [])].sort()], [7, ["work-2", "work-3"]]);
	const history = [...past, ...records];
	assert.equal(defectsByRun(history).get("IDU-w1"), 5);
	const summary = learningSummary(history, Date.now() + 1000);
	assert.match(summary, /3 auditorías revisaron trabajo de agentes y encontraron 20 problemas, 15 sin atribuir/);
	// Named explicitly, the run id decides all of them.
	const named = attributeDefects(past, parent, Date.now(), "revisa el run IDU-w1", defects(4, null));
	assert.deepEqual([named.attributed, named.unattributed], [{ "IDU-w1": 4 }, 0]);
});

test("learning: unattributed problems of a role hide who went best lately and add a short note without blame", async () => {
	const good = (slot: string, n: number, fields: Partial<PodaDelegationRecord> = {}) => Array.from({ length: n }, () => run(slot, fields));
	const base = [...good("work-1", 5), ...Array.from({ length: 5 }, (_, index) => run("work-2", { outcome: index < 2 ? "incomplete" : "finished" }))];
	const before = agentStandings(base, NOW);
	assert.match(bestByRole(["work-1", "work-2"], before).join("\n"), /work: work-1 has gone best lately/);
	const audit = run("audit-1", { at: ago(5), unattributed: 2, unattributedSlots: ["work-1", "work-2"], labels: ["defects"] });
	const history = [...base, audit];
	const standings = agentStandings(history, NOW);
	assert.deepEqual(bestByRole(["work-1", "work-2"], standings), [], "no best while a role has unattributed problems");
	assert.equal(standings.get("work-1")!.unattributed, 2);
	assert.equal(standings.get("work-1")!.defects, 0, "unattributed problems are not counted against the agent");
	assert.match(standingNote(standings.get("work-1")), /2 problems unattributed/);
	const summary = learningSummary(history, NOW);
	assert.doesNotMatch(summary, /has gone best lately/);
	assert.match(summary, /work-1 .*2 problems unattributed/);
	const port: PodaAgentPort = { list: () => [AGENTS[2]!, { ...AGENTS[2]!, slot: "work-2" }], send: () => assert.fail("listing starts nothing") };
	const listed = say(await callDelegateTool({}, { port, workingDir: "C:/p", clean: true, ledger: { record: () => {}, history: () => history } }));
	assert.doesNotMatch(listed, /has gone best lately/);
	assert.match(listed, /work-1 .*2 problems unattributed/);
	// Older than 30 days no longer hides the role.
	const old = run("audit-1", { at: ago(31 * 24 * 60), unattributed: 2, unattributedSlots: ["work-1", "work-2"], labels: ["defects"] });
	assert.match(bestByRole(["work-1", "work-2"], agentStandings([...base, old], NOW)).join("\n"), /work: work-1 has gone best lately/);
});

test("shadow: idu_do records the choice it would have made, says nothing of it, and /aprendizaje compares it", async () => {
	const past = [
		...Array.from({ length: 4 }, () => run("explore-1")),
		...Array.from({ length: 4 }, () => run("explore-2")),
	];
	const { options, records, finish } = setup(past);
	const withRandom: DelegateToolOptions = { ...options, random: () => 0.3 };
	const byRole = callDelegateTool({ agent: "explore", need: "map the parser module" }, withRandom);
	await finish();
	const named = callDelegateTool({ agent: "explore-2", need: "map the lexer module" }, withRandom);
	await finish();
	const [first, second] = [say(await byRole), say(await named)];
	assert.doesNotMatch(first + second, /shadow|sombra|would have/i, "the orchestrator is not told");
	const [a, b] = records;
	assert.equal(a!.shadow!.byRole, true);
	assert.deepEqual([...a!.shadow!.among].sort(), ["explore-1", "explore-2"]);
	assert.equal(b!.shadow!.byRole, false);
	const summary = learningSummary([...past, ...records], Date.now() + 1000);
	assert.match(summary, /Elección en sombra/);
	assert.match(summary, /2 veces había agentes parejos; en 1 se pidió un rol/);
	// A CLI is not a role.
	const cli = callDelegateTool({ agent: "commandcode", need: "map the scanner module" }, withRandom);
	await finish();
	await cli;
	assert.equal(records[2]!.shadow!.byRole, false);
	assert.doesNotMatch(learningSummary(past, NOW), /Elección en sombra/, "nothing to say before any choice");
});

test("learning: a cited run id only receives defects when it is an unambiguous candidate of this screen", () => {
	const parent = "poda-terminal:t:1";
	const at = new Date(NOW - 5 * 60_000).toISOString();
	const work = (slot: string, id: string, extra: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord =>
		run(slot, { at, parent, wrote: true, runId: id, ranSlot: slot, slot, changed: ["src/a.ts"], outcome: "finished", ...extra });
	const mine = work("work-1", "IDU-w1");
	const otherScreen = work("work-2", "IDU-other", { parent: "poda-terminal:otra:1" });
	const readOnly = work("explore-1", "IDU-ro", { wrote: false, changed: [] });
	const past = [mine, otherScreen, readOnly];
	const text = "- High — `src/a.ts:1`: fallo";
	assert.deepEqual(attributeDefects(past, parent, NOW, "revisa IDU-w1", text).attributed, { "IDU-w1": 1 });
	for (const need of ["revisa IDU-other", "revisa IDU-ro", "revisa IDU-w1 y IDU-desconocido", "revisa IDU-w1 e IDU-other"]) {
		const split = attributeDefects(past, parent, NOW, need, text);
		assert.deepEqual([split.attributed, split.unattributed], [{}, 1], need);
	}
});

test("learning: another active writer or an old record without changed files leaves defects unattributed", () => {
	const parent = "poda-terminal:t:1";
	const at = new Date(NOW - 5 * 60_000).toISOString();
	const newRun = run("work-1", { at, parent, wrote: true, runId: "IDU-new", changed: ["src/a.ts"], outcome: "finished" });
	const text = "- High — `src/a.ts:1`: fallo";
	const busy = attributeDefects([newRun], parent, NOW, "audita", text, true);
	assert.deepEqual([busy.attributed, busy.unattributed], [{}, 1]);
	const oldRun = run("work-2", { at, parent, wrote: true, runId: "IDU-old", outcome: "finished" });
	delete (oldRun as { changed?: readonly string[] }).changed;
	const mixed = attributeDefects([oldRun, newRun], parent, NOW, "audita", text, false);
	assert.deepEqual([mixed.attributed, mixed.unattributed, mixed.slots].slice(0, 2), [{}, 1]);
	assert.deepEqual([...mixed.slots].sort(), ["work-1", "work-2"]);
});

test("learning: the orchestrator and an agent changing the same cited file is ambiguous", () => {
	const parent = "poda-terminal:t:1";
	const at = new Date(NOW - 5 * 60_000).toISOString();
	const agent = run("work-1", { at, parent, wrote: true, runId: "IDU-w1", changed: ["src/a.ts"], outcome: "finished" });
	const direct: PodaDelegationRecord = { v: 1, at: new Date(NOW - 1_000).toISOString(), kind: "direct", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: "edit", file: "src/a.ts", changed: ["src/a.ts"], wrote: true, ok: true };
	const text = "- High — `src/a.ts:2`: fallo";
	const both = attributeDefects([agent, direct], parent, NOW, "audita", text);
	assert.deepEqual([both.attributed, both.orchestrator, both.unattributed], [{}, 0, 1]);
	const onlyDirect = attributeDefects([direct], parent, NOW, "audita", text);
	assert.deepEqual([onlyDirect.attributed, onlyDirect.orchestrator, onlyDirect.unattributed], [{}, 1, 0]);
});

test("learning: usualTokens does not mix accounting versions or CLIs", () => {
	const account = (harness: string, work: number) =>
		tokenAccount(harness, {
			harness,
			tokens: { inputTokens: work, outputTokens: 0, reasoningTokens: null, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: null },
			reportedCostUsd: null,
			captured: true,
			incomplete: false,
		})!;
	const old = Array.from({ length: 3 }, () => run("work-1", { harness: "opencode", tokens: { input: 10_000, output: 0 }, at: ago(50) }));
	const opencode = Array.from({ length: 3 }, () => run("work-1", { harness: "opencode", accounting: account("opencode", 20_000), tokens: undefined, at: ago(40) }));
	const claude = Array.from({ length: 3 }, () => run("work-1", { harness: "claude", accounting: account("claude", 30_000), tokens: undefined, at: ago(30) }));
	assert.equal(agentStandings([...old, ...opencode, ...claude], NOW).get("work-1")!.usualTokens, 30_000);
	assert.equal(agentStandings([...old, ...opencode, ...claude.slice(0, 2)], NOW).get("work-1")!.usualTokens, null, "only two of the last measure is not enough");
});

test("shadow: the choice recorded in shadow never changes who receives the task", async () => {
	const past = [...Array.from({ length: 4 }, () => run("explore-1")), ...Array.from({ length: 4 }, () => run("explore-2"))];
	const standings = agentStandings(past, NOW);
	const chosen = AGENTS[0]!;
	let seed = 1;
	let different: ReturnType<typeof shadowChoice> = null;
	for (; seed < 200; seed++) {
		const pick = shadowChoice({ chosen, agents: AGENTS, standings, byRole: true, random: seeded(seed) });
		if (pick && pick.pick !== chosen.slot) {
			different = pick;
			break;
		}
	}
	assert.ok(different, "a draw that would choose the other agent exists");
	const { options, records, finish, sentSlots } = setup(past);
	const pending = callDelegateTool({ agent: "explore", need: "mapea el parser module" }, { ...options, random: seeded(seed) });
	await finish();
	await pending;
	assert.equal(sentSlots.at(-1), "explore-1", "the role still goes to the slot asked first");
	assert.equal(records.at(-1)!.shadow?.pick, different.pick, "shadow records the other agent but does not send it");
});

test("learning dir: PODA_LEARNING_DIR moves reads and writes and leaves default files untouched", (t) => {
	const base = mkdtempSync(join(tmpdir(), "poda-learning-dir-"));
	const home = join(base, "home");
	const learning = join(base, "learning");
	const previous = { home: process.env.IDU_HOME, learning: process.env.PODA_LEARNING_DIR };
	process.env.IDU_HOME = home;
	delete process.env.PODA_LEARNING_DIR;
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.learning === undefined) delete process.env.PODA_LEARNING_DIR;
		else process.env.PODA_LEARNING_DIR = previous.learning;
		rmSync(base, { recursive: true, force: true });
	});
	assert.equal(podaDelegationsPath(), join(home, "poda", "delegations.jsonl"));
	assert.equal(armarioPath(), join(home, "poda", "armario.jsonl"));
	assert.equal(podaProjectMemoryRoot(), join(home, "poda", "terminal", "projects"));
	assert.equal(memoriaPath(), join(home, "poda", "memoria.db"));
	assert.ok(podaArmarioRequestLogPath().startsWith(join(home, "poda", "requests")));
	process.env.PODA_LEARNING_DIR = learning;
	assert.equal(podaLearningDir(), learning);
	assert.equal(podaDelegationsPath(), join(learning, "delegations.jsonl"));
	assert.equal(armarioPath(), join(learning, "armario.jsonl"));
	assert.equal(podaProjectMemoryRoot(), join(learning, "terminal", "projects"));
	assert.equal(memoriaPath(), join(learning, "memoria.db"));
	assert.ok(podaArmarioRequestLogPath().startsWith(join(learning, "requests")));
	const ledger = filePodaDelegationLedger();
	ledger.record(run("explore-1"));
	assert.equal(readPodaDelegations().length, 1);
	assert.equal(existsSync(join(home, "poda", "delegations.jsonl")), false);
	const armario: ArmarioRecord = { at: ago(1), slot: "work-1", harness: "opencode", words: [], offered: [], predicted: [], asked: [], delivered: [], used: [], unknown: [], tools: {}, ok: true };
	recordArmario(armario);
	assert.equal(readArmario().length, 1);
	assert.equal(existsSync(join(home, "poda", "armario.jsonl")), false);
	const memory = filePodaProjectMemory("C:/proyecto");
	memory.record("claude", "s1", "hola", "listo");
	assert.equal(memory.recent?.().length, 1);
	assert.equal(existsSync(join(home, "poda", "terminal", "projects")), false);
	assert.equal(existsSync(join(learning, "terminal", "projects")), true);
	delete process.env.PODA_LEARNING_DIR;
	assert.equal(podaDelegationsPath(), join(home, "poda", "delegations.jsonl"));
});

test("learning dir: orchestrator passes PODA_LEARNING_DIR only when set, to mcp config, Pi and recipe policies", async (t) => {
	const base = mkdtempSync(join(tmpdir(), "poda-learning-env-"));
	const previous = { home: process.env.IDU_HOME, learning: process.env.PODA_LEARNING_DIR };
	process.env.IDU_HOME = join(base, "home");
	delete process.env.PODA_LEARNING_DIR;
	t.after(() => {
		if (previous.home === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous.home;
		if (previous.learning === undefined) delete process.env.PODA_LEARNING_DIR;
		else process.env.PODA_LEARNING_DIR = previous.learning;
		rmSync(base, { recursive: true, force: true });
	});
	const readEnv = (dir: string): Record<string, string> => {
		const path = writeIduDoMcpConfig(join(base, dir));
		return (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: { "idu-pi": { env: Record<string, string> } } }).mcpServers["idu-pi"].env;
	};
	assert.equal("PODA_LEARNING_DIR" in readEnv("cfg-closed"), false);
	const learning = join(base, "learning");
	process.env.PODA_LEARNING_DIR = learning;
	assert.equal(readEnv("cfg-open").PODA_LEARNING_DIR, learning);
	// Pi: the policy reaches the process environment.
	const piOut = join(base, "pi-env.txt");
	const pi = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", `require('fs').writeFileSync(${JSON.stringify(piOut)}, process.env.PODA_LEARNING_DIR || '')`] }) });
	await pi.send({ config: { cli: "pi", profile: "principal", model: "auto", effort: "auto" }, text: "hola", sessionId: "11111111-1111-4111-8111-111111111111", workingDir: base, onActivity: () => {} }).done;
	assert.equal(readFileSync(piOut, "utf8"), learning);
	// A recipe (OpenCode): the policy is inside the mcp server environment of its private config.
	const recipeOut = join(base, "recipe-env.txt");
	const script = `const fs=require('fs'),path=require('path');let v='';try{const c=JSON.parse(fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME||'','opencode','opencode.json'),'utf8'));v=c.mcp['idu-pi'].environment.PODA_LEARNING_DIR||''}catch{}fs.writeFileSync(${JSON.stringify(recipeOut)},v);`;
	const recipe = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", script] }) });
	await recipe.send({ config: { cli: "opencode", profile: "principal", model: "auto", effort: "auto" }, text: "hola", sessionId: "s", workingDir: base, onActivity: () => {} }).done;
	assert.equal(readFileSync(recipeOut, "utf8"), learning);
});

test("shadow: the armario comparison counts mixed-case duplicates once", () => {
	const record: ArmarioRecord = {
		at: ago(1),
		slot: "work-1",
		harness: "opencode",
		words: [],
		offered: [],
		predicted: ["Codegraph", "codegraph"],
		asked: [],
		delivered: ["CODEGRAPH"],
		used: [],
		unknown: [],
		tools: {},
		ok: true,
		brokered: true,
		suggestedSkills: [],
		readSkills: ["Release", "release"],
		shadow: { delivered: ["CodeGraph"], skills: ["RELEASE"] },
	};
	const compared = compareArmarioShadow([record]);
	const codegraph = compared.find((entry) => entry.family === "codegraph")!;
	assert.deepEqual([codegraph.active.cases, codegraph.shadow.cases], [1, 1]);
	const skills = compared.find((entry) => entry.family === "skills")!;
	assert.deepEqual([skills.active.cases, skills.shadow.cases], [1, 1]);
});
