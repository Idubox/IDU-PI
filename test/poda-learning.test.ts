import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentPort, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, bestByRole, countDefects, learningSummary, overconsumption, readPodaDelegations, usualSpend } from "../src/poda/terminal/learning.js";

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
		allowWrite: false,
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
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			sent += 1;
			const answer: PodaAgentReply = { ok: true, text: "answer", slot, harness: AGENTS.find((agent) => agent.slot === slot)!.harness, model: "m", sessionId: null, durationMs: 2000, tokens: { input: 38_000, output: 2_000 }, notes: [], runId: `IDU-now-${sent}`, ...reply(slot) };
			return { cancel: () => {}, done: new Promise<PodaAgentReply>((finish) => void waiting.push(() => finish(answer))) };
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/proyecto",
		clean: false,
		allowWrite: true,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		busy: new Map(),
		answered: new Map(),
		hinted: { changes: false },
		ledger: { record: (entry) => void records.push(entry), history: () => [...past, ...records] },
	};
	/** Lets the agent sent first that is still working answer. */
	const finish = async (): Promise<void> => {
		for (let n = 0; n < 50 && waiting.length === 0; n++) await new Promise((resume) => setImmediate(resume));
		waiting.shift()?.();
	};
	return { options, records, finish };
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
	assert.match(answer, /\nPODA: this run spent 5\.0× what explore runs on opencode usually spend \(40k tokens\)\. It counts against explore-1/);
	assert.deepEqual(records.at(-1)!.labels, ["overconsumed"]);
});

test("learning: an audit after work in the same screen counts its problems against that work", async () => {
	const { options, records, finish } = setup([], (slot) => (slot === "audit-1" ? { text: "- **High — `a.ts:1`**: race\n- **Medium — `b.ts:2`**: leak" } : {}));
	const work = callDelegateTool({ need: "implementa el botón", agent: "work-1" }, options);
	await finish();
	await work;
	await new Promise((resume) => setTimeout(resume, 5));
	const audit = callDelegateTool({ need: "audita el cambio del botón", agent: "audit-1" }, options);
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
	assert.match(listed, /explore-1 .* · lately 1 of 5 went well\n/, "one run that went well does not say what is usual");
	assert.match(listed, /explore-2 .* · lately 5 of 5 went well, usually 40k tokens/);
	assert.match(listed, /Learned from earlier delegations \(yours to weigh, nothing is changed by it\):\nexplore: explore-2 has gone best lately \(5 of 5 went well\)\./);
	assert.match(listed, /A role alone .* picks its first slot that is available\./, "a role still goes to its first slot: what was learned is only said");
});

test("learning: work an auditor found problems in, and a pinched run, did not go well", () => {
	const work = run("work-1", { wrote: true });
	const standings = agentStandings([work, run("work-1"), run("work-1", { labels: ["overconsumed"] }), run("audit-1", { audited: work.runId!, defects: 3 })], NOW);
	const standing = standings.get("work-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.defects, standing.overconsumed], [3, 1, 3, 1]);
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
		writeFileSync(path, line.repeat(5000));
		assert.equal(readPodaDelegations(path).length, (2 * 1024 * 1024) / 512);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
