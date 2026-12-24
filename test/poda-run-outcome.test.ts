import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply, type PodaPortDeps } from "../src/poda/terminal/agents.js";
import { callDelegateTool, runDelegateServer, stopAllRuns, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger, outcomeOf, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { agentStandings, auditedRun, correctedRun, learningSummary, saysClean, shadowChoice, standingNote, usualSpend, verifiedRuns } from "../src/poda/terminal/learning.js";
import podaIduDoExtension from "../src/poda/terminal/pi-idu-do.js";
import { processStartTime } from "../src/poda/terminal/process-kill.js";
import { startText } from "../src/process-start.js";
import { markUserStop, settleUserStop, stoppedByUser } from "../src/poda/terminal/user-stops.js";
import type { DelegateResult, RunRecord } from "../src/types.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "explore-2", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m2", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "opencode", model: "m2", effort: null, role: "Trabajo", canWrite: true },
	{ slot: "audit-1", harness: "codex", model: "m3", effort: null, role: "Auditoría", canWrite: false },
];

const settle = (ms = 15) => new Promise((done) => setTimeout(done, ms));
const say = (result: DelegateToolResult): string => result.content[0]!.text;
const BY_USER: Partial<PodaAgentReply> = { ok: false, text: "Lo detuviste tú.", stop: "stopped", stoppedBy: "user", outcome: "stopped", partial: "llevo la mitad" };

/** Agents that end when the test says so. Cancelled, they are stopped. */
function fleet() {
	const ends: ((reply?: Partial<PodaAgentReply>) => void)[] = [];
	const records: PodaDelegationRecord[] = [];
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot }): PodaAgentCall => {
			const runId = `IDU-20261221000000-${slot}-${ends.length}`;
			let end: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((finish) => (end = finish));
			const finish = (reply: Partial<PodaAgentReply> = {}): void => end({ ok: true, text: "respuesta", slot, harness: "opencode", model: "m", sessionId: null, durationMs: 5000, tokens: { input: 900, output: 30 }, notes: [], runId, ...reply });
			ends.push(finish);
			return { cancel: () => finish({ ok: false, text: "Cancelado.", stop: "stopped", outcome: "stopped", partial: "a medias" }), done };
		},
	};
	const options: DelegateToolOptions = {
		port, workingDir: "C:/proyecto", clean: false, parent: "poda-terminal:t:1", started: { count: 0 }, active: new Set(), runs: new Map(), busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry), history: () => records },
	};
	const call = (args: object) => callDelegateTool(args, options);
	const start = async (need: string, agent: string, more: object = {}): Promise<string> => /^Started (\S+) /.exec(say(await call({ action: "start", need, agent, ...more })))![1]!;
	return { ends, records, options, call, start };
}

const TOLD = /The user stopped this agent in PODA: it did not fail\. Do not send its task again, to this or another agent, unless the user asks for it\./;

test("user stop: a call that waits, `wait`, `check` and `list` say that the user stopped it, what it left and not to repeat it", async () => {
	const f = fleet();
	const pending = f.call({ need: "arregla el botón", agent: "work-1" });
	await settle();
	f.ends[0]!(BY_USER);
	const plain = await pending;
	assert.equal(plain.isError, undefined, "it is not told as a failure");
	assert.match(say(plain), TOLD);
	assert.match(say(plain), /could write: what it changed may still be on disk, and nothing was reverted\.\n\nWhat it had written:\nllevo la mitad$/);

	const [writer, reader] = [await f.start("otra cosa", "work-1"), await f.start("mira esto", "explore-1")];
	f.ends[1]!(BY_USER);
	f.ends[2]!({ ...BY_USER, partial: "" });
	await settle();
	const listed = say(await f.call({ action: "list" })).split("\n");
	const of = (id: string): string => listed.find((line) => line.startsWith(id))!;
	assert.match(of(writer), /· stopped by the user · .* · do not send its task again unless the user asks · it may have left changes on disk · `wait` gives what it had written$/);
	assert.doesNotMatch(of(reader), /on disk/, "an agent that only reads changed nothing");
	for (const action of ["check", "wait", "wait"]) {
		const said = await f.call({ action, run: writer });
		assert.equal(said.isError, undefined);
		assert.match(say(said), TOLD);
		assert.match(say(said), /llevo la mitad$/);
	}
	assert.match(say(await f.call({ action: "wait", run: reader })), /It left no answer\.$/);
	assert.match(say(await f.call({ action: "list" })), new RegExp(`^${writer} .*stopped by the user`, "m"), "still said once its answer was taken");
	assert.match(say(await f.call({ action: "stop", run: writer })), /was already stopped by the user\./);
	assert.deepEqual(f.records.map((record) => [record.ok, record.outcome, record.stoppedBy]), Array.from({ length: 3 }, () => [false, "stopped", "user"]));
	assert.ok(say(plain).length < 600, "brief");
});

test("user stop: the same request again is not answered as if it had been done", async () => {
	const f = fleet();
	const first = f.call({ need: "mira esto", agent: "explore-1" });
	await settle();
	f.ends[0]!(BY_USER);
	await first;
	const copy = say(await f.call({ need: "mira esto", agent: "explore-1" }));
	assert.equal(f.ends.length, 1);
	assert.match(copy, /^Already asked in this turn, and no agent was started for this copy\. Only if the user asks for it/);
	assert.match(copy, TOLD);
});

test("user stop: it is told apart from a stop of the orchestrator, of maxSeconds, of the end of the turn and from a failure", async (t) => {
	const f = fleet();
	const stopped = await f.start("uno", "work-1");
	assert.doesNotMatch(say(await f.call({ action: "stop", run: stopped })), /user/i);
	const failed = f.call({ need: "dos", agent: "work-1" });
	await settle();
	f.ends[1]!({ ok: false, text: "se rompió" });
	assert.deepEqual([(await failed).isError, /se rompió$/.test(say(await failed)), /stopped/.test(say(await failed))], [true, true, false]);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const slow = f.call({ need: "tres", agent: "work-1", maxSeconds: 5 });
	t.mock.timers.tick(5_000);
	const budget = await slow;
	assert.deepEqual([budget.isError, /Budget limit reached \(5s\): delegation cancelled/.test(say(budget)), TOLD.test(say(budget))], [true, true, false]);
	t.mock.timers.reset();
	await f.start("cuatro", "explore-1");
	await stopAllRuns(f.options);
	assert.deepEqual(f.records.map((record) => [record.outcome, record.stoppedBy]), [["stopped", "orchestrator"], ["failed", undefined], ["stopped", "budget"], ["stopped", "turn_end"]]);
});

test("user stop: MCP and Pi give the orchestrator the same words, and Pi does not make an error of it", async (t) => {
	const f = fleet();
	const [input, output] = [new PassThrough(), new PassThrough()];
	const lines: { id?: number; result?: DelegateToolResult }[] = [];
	output.on("data", (chunk: Buffer) => void lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id?: number })));
	const finished = runDelegateServer({ input, output, options: f.options });
	input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "idu_do", arguments: { need: "arregla", agent: "work-1" } } })}\n`);
	await settle();
	f.ends[0]!(BY_USER);
	await settle();
	const mcp = lines.find((line) => line.id === 1)!.result!;
	assert.equal(mcp.isError, undefined);
	assert.match(say(mcp), TOLD);
	input.end();
	await finished;

	isolated(t);
	const p = fleet();
	let tool: { execute(id: string, params: unknown): Promise<{ content: { text: string }[] }> } | null = null;
	podaIduDoExtension({ registerTool: (definition) => void (tool = definition as unknown as typeof tool), on: () => {}, appendEntry: () => {} }, undefined, p.options.port);
	const run = async (params: object): Promise<string> => (await tool!.execute("c", params)).content[0]!.text;
	const direct = run({ need: "arregla", agent: "work-1" });
	for (let n = 0; n < 100 && p.ends.length < 1; n++) await settle();
	p.ends[0]!(BY_USER);
	assert.equal(await direct, say(mcp));
	const id = /^Started (\S+) /.exec(await run({ action: "start", need: "otra", agent: "work-1" }))![1]!;
	p.ends[1]!(BY_USER);
	await settle();
	assert.match(await run({ action: "list" }), /stopped by the user/);
	for (const action of ["check", "wait"]) assert.match(await run({ action, run: id }), TOLD);
});

/** A home of idu-pi for this test alone. */
function isolated(t: TestContext): string {
	const home = mkdtempSync(join(tmpdir(), "poda-outcome-"));
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
		rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});
	return home;
}

test("user stop: the mark of the screen is waited for while it is not known, and taken back when the run had ended by itself", async (t) => {
	const home = isolated(t);
	assert.equal(await stoppedByUser("IDU-1"), false);
	markUserStop("IDU-1");
	let known: boolean | null = null;
	const asked = stoppedByUser("IDU-1").then((value) => (known = value));
	await settle(150);
	assert.equal(known, null, "the screen is still finding out");
	settleUserStop("IDU-1", "finished");
	assert.equal(await asked, false, "it had failed by itself");
	for (const outcome of ["stopped", "unconfirmed"] as const) {
		markUserStop("IDU-2");
		settleUserStop("IDU-2", outcome);
		assert.equal(await stoppedByUser("IDU-2"), true, outcome);
	}
	markUserStop("IDU-3");
	assert.equal(await stoppedByUser("IDU-3", 20), true, "a screen that never says: the user did ask for it");
	markUserStop("../fuera");
	assert.deepEqual(readdirSync(join(home, "poda")), ["stops"], "an id is not a path");
});

/** idu-pi's port over a manager whose run ends as the test says. */
async function ended(result: Partial<DelegateResult>, record: Partial<RunRecord> = {}): Promise<PodaAgentReply> {
	const full = { runId: "IDU-9", status: "failed", summary: "lo último", harness: "opencode", sessionId: "s", exitCode: 1, durationMs: 60_000, ...result } as DelegateResult;
	const manager: NonNullable<PodaPortDeps["manager"]> = {
		delegate: async () => ({ runId: "IDU-9" }) as DelegateResult,
		getStatus: () => ({ runId: "IDU-9", status: full.status, logPath: "", profile: { harness: "opencode" }, ...record }) as unknown as RunRecord,
		getResult: () => full,
		waitForCompletion: async () => full,
	};
	return idupiAgentPort({ manager }).send({ slot: "work-1", text: "t", sessionId: null, clean: false, workingDir: tmpdir(), onProgress: () => {} }).done;
}

const usage = (input: number): Partial<DelegateResult> => ({ usage: { captured: true, harness: "opencode", tokens: { inputTokens: input, outputTokens: 5, reasoningTokens: null } } as unknown as NonNullable<DelegateResult["usage"]> });

test("outcome: idu-pi's result says whether the run finished, was left half done, failed or never started", async (t) => {
	isolated(t);
	const outcome = async (...args: Parameters<typeof ended>): Promise<unknown> => (await ended(...args)).outcome;
	assert.equal(await outcome({ status: "completed", partial: false }), "finished");
	assert.equal(await outcome({ status: "completed", partial: true }), "incomplete");
	assert.equal(await outcome({ status: "timeout", partial: true }), "incomplete");
	assert.equal(await outcome({ status: "timeout" }), "failed");
	assert.equal(await outcome({ partial: true, ...usage(900) }), "failed");
	assert.equal(await outcome({}), "failed", "a minute without a word is not a failed start");
	assert.equal(await outcome({ durationMs: 470 }), "not_started");
	assert.equal(await outcome({ durationMs: 470, ...usage(900) }), "failed", "it used tokens: it worked");
	assert.equal(await outcome({}, { failureOrigin: "provider_or_account" }), "not_started", "its account had no quota, however long it took to say it");
	assert.equal(await outcome(usage(900), { failureOrigin: "provider_or_account" }), "failed");
	const refused = idupiAgentPort({ manager: { delegate: async () => Promise.reject(new Error("sin cuota")), getStatus: () => null, getResult: () => null, waitForCompletion: async () => null } });
	const reply = await refused.send({ slot: "work-1", text: "t", sessionId: null, clean: false, workingDir: tmpdir(), onProgress: () => {} }).done;
	assert.deepEqual([reply.ok, reply.outcome, reply.runId], [false, "not_started", null]);
});

test("outcome: a run that failed is the user's stop only with the user's mark, and one that finished never is", async (t) => {
	isolated(t);
	assert.equal((await ended({})).stoppedBy, undefined);
	markUserStop("IDU-9");
	settleUserStop("IDU-9", "stopped");
	const stopped = await ended(usage(900));
	assert.deepEqual([stopped.ok, stopped.stop, stopped.stoppedBy, stopped.outcome, stopped.tokens?.input], [false, "stopped", "user", "stopped", 900]);
	assert.deepEqual([(await ended({ status: "completed" })).ok, (await ended({ status: "completed" })).stoppedBy], [true, undefined]);
});

test("user stop: the screen's own stop ends a real process and leaves the mark; a stop of the turn leaves none", { timeout: 60_000 }, async (t) => {
	const home = isolated(t);
	mkdirSync(join(home, "sessions"), { recursive: true });
	const stop = async (runId: string, options: string): Promise<void> => {
		const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
		const closed = new Promise((done) => child.once("close", done));
		t.after(async () => (child.kill(), await closed));
		const now = new Date().toISOString();
		writeFileSync(join(home, "sessions", `${runId}.json`), JSON.stringify({ runId, sessionId: "s", status: "running", exitCode: null, startedAt: now, pid: child.pid, pidStartedAt: startText((await processStartTime(child.pid!))!), logPath: "", args: [], request: { task: "t", profile: "work-1" }, profile: { harness: "opencode" } }));
		const code = `import { idupiInfoPort } from ${JSON.stringify(pathToFileURL(resolve("dist", "src", "poda", "terminal", "info.js")).href)};
console.log("@@" + JSON.stringify(await idupiInfoPort().stopRuns([${JSON.stringify(runId)}]${options})));`;
		const screen = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, IDU_HOME: home }, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
		let out = "";
		screen.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString()));
		await new Promise((done) => screen.once("close", done));
		assert.equal(out.split("@@").at(-1)!.trim(), "[]", "confirmed");
		await closed;
	};
	await Promise.all([stop("IDU-1", ", { byUser: true }"), stop("IDU-2", "")]);
	assert.deepEqual(readdirSync(join(home, "poda", "stops")), ["IDU-1.done"]);
});

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
let serial = 0;
function run(slot: string, fields: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return { v: 1, at: ago(60), kind: "run", parent: "poda-terminal:t:1", asked: slot, slot, words: [], needHash: "h", files: 0, labels: [], runId: `IDU-20261221000000-${slot}-n${++serial}`, ranSlot: slot, harness: "opencode", ok: true, outcome: "finished", durationMs: 9000, tokens: { input: 40_000, output: 0 }, wrote: slot.startsWith("work"), ...fields };
}
const NOT_STARTED = { ok: false, outcome: "not_started", runId: null, tokens: null, durationMs: 50 } as const;

test("learning: a run that never started or was stopped says nothing of its agent, and starts that fail again and again are said apart", () => {
	const base = [run("work-1"), run("work-1"), run("work-1")];
	const before = agentStandings(base, NOW).get("work-1")!;
	const stops = (["user", "orchestrator", "budget", "turn_end"] as const).map((stoppedBy) => run("work-1", { ok: false, outcome: "stopped", stoppedBy }));
	const after = agentStandings([...base, ...stops, run("work-1", NOT_STARTED), run("work-1", NOT_STARTED)], NOW).get("work-1")!;
	assert.deepEqual([after.runs, after.good, after.chance, after.alpha, after.beta], [3, 3, before.chance, before.alpha, before.beta]);
	assert.deepEqual([after.stopped, after.notStarted, after.notStartedInRow], [4, 2, 2]);
	assert.match(standingNote(after), /^ · lately 3 of 3 went well \(0 verified\), usually 40k tokens, under 1 min · did not start the last 2 times$/);
	assert.equal(standingNote(agentStandings([run("work-1", NOT_STARTED)], NOW).get("work-1")), "", "once may be anything");
	assert.equal(standingNote(agentStandings([run("work-1", NOT_STARTED), run("work-1", NOT_STARTED)], NOW).get("work-1")), " · did not start the last 2 times", "also of one that never worked");
	const back = agentStandings([run("work-1", NOT_STARTED), run("work-1", NOT_STARTED), run("work-1")], NOW).get("work-1")!;
	assert.deepEqual([back.notStarted, back.notStartedInRow, standingNote(back)], [2, 0, ""], "it starts again");
	const summary = learningSummary([...base, run("work-1", NOT_STARTED), run("work-1", NOT_STARTED)], NOW);
	assert.match(summary, /3 delegaciones trabajaron/);
	assert.match(summary, /2 no arrancaron, 0 se detuvieron/);
	assert.match(summary, /Disponibilidad \(no es calidad\):\n· work-1 no arrancó las últimas 2 veces\./);
	assert.equal(shadowChoice({ chosen: AGENTS[2]!, agents: AGENTS, standings: agentStandings([...base, run("work-2", NOT_STARTED), run("work-2", NOT_STARTED), run("work-2", NOT_STARTED)], NOW), byRole: true }), null, "one that never worked is not known");
});

test("learning: a task left half done never counts as done well, nor says what is usual", () => {
	const half = Array.from({ length: 5 }, () => run("explore-1", { outcome: "incomplete" }));
	const standing = agentStandings([...half, run("explore-1")], NOW).get("explore-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.incomplete], [6, 1, 5]);
	assert.equal(usualSpend(half, "explore", "opencode"), null);
	assert.equal(verifiedRuns([half[0]!, run("audit-1", { audited: half[0]!.runId!, defects: 0, clean: true, outcome: "incomplete" })]).size, 0, "half an audit verifies nothing");
});

test("learning: idu_do records how each run ended", async () => {
	const f = fleet();
	const replies: Partial<PodaAgentReply>[] = [{}, { outcome: "incomplete" }, { ok: false }, { ok: false, runId: null }, { ok: false, outcome: "not_started" }, { ok: false, stop: "unconfirmed" }];
	for (const [n, reply] of replies.entries()) {
		const pending = f.call({ need: `tarea ${n}`, agent: "work-1" });
		await settle(5);
		f.ends[n]!(reply);
		await pending;
	}
	f.options.port.send = () => { throw new Error("no arrancó"); };
	await f.call({ need: "otra", agent: "work-1" });
	assert.deepEqual(f.records.map((record) => record.outcome), ["finished", "incomplete", "failed", "not_started", "not_started", "unknown", "not_started"]);
	assert.equal(f.records.some((record) => "clean" in record || "stoppedBy" in record), false);
});

test("learning: spending far more than usual is told and does not make a good result bad", () => {
	const big = run("explore-1", { labels: ["overconsumed"], tokens: { input: 900_000, output: 0 } });
	const standing = agentStandings([run("explore-1"), big], NOW).get("explore-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.overconsumed], [2, 2, 1]);
	assert.match(learningSummary([run("explore-1"), big], NOW), /1 gastaron 3 veces o más .*se anota, no cuenta contra el agente/);
});

test("learning: problems found by an audit and corrections of the user still count, also against a run that was stopped", () => {
	const [work, stopped] = [run("work-1"), run("work-2", { ok: false, outcome: "stopped", stoppedBy: "user", parent: "poda-terminal:t:2" })];
	const correction: PodaDelegationRecord = { v: 1, at: ago(5), kind: "correction", parent: "poda-terminal:t:2", asked: "", slot: null, words: [], needHash: "", files: 0, labels: ["corrected"] };
	const history = [work, run("audit-1", { audited: work.runId!, defects: 2 }), run("work-1", { ...NOT_STARTED, parent: "poda-terminal:t:2" }), stopped, correction];
	assert.equal(correctedRun(history, "poda-terminal:t:2"), stopped, "the one that never started did nothing wrong");
	const standings = agentStandings(history, NOW);
	assert.deepEqual([standings.get("work-1")!.runs, standings.get("work-1")!.good, standings.get("work-1")!.defects], [1, 0, 2]);
	assert.deepEqual([standings.get("work-2")!.runs, standings.get("work-2")!.good, standings.get("work-2")!.corrected], [1, 0, 1]);
});

test("learning: an audit is about the right run when another agent works at the same time, or about none", () => {
	const at = (minutes: number, slot: string, fields: Partial<PodaDelegationRecord> = {}) => run(slot, { at: ago(minutes), ...fields });
	const parent = "poda-terminal:t:1";
	const start = (minutes: number) => NOW - minutes * 60_000;
	const [one, two] = [at(50, "work-1"), at(30, "work-2")];
	assert.equal(auditedRun([one, two], parent, start(40), "audita lo último"), one, "what ended after the audit began is not what it reviewed");
	assert.equal(auditedRun([one, two], parent, start(20), "audita lo último"), null, "two, and none named");
	assert.equal(auditedRun([one, two], parent, start(20), "audita a work-2"), two);
	// Somebody writes now: only the id of the run says which one it is.
	assert.equal(auditedRun([one], parent, start(20), "audita lo último", true), null);
	assert.equal(auditedRun([one], parent, start(20), "audita a work-1", true), null);
	assert.equal(auditedRun([one, two], parent, start(20), `audita ${one.runId}`, true), one);
	// The second work ended while the first was being audited: the next audit is about it, not about nobody.
	const audit = at(25, "audit-1", { audited: one.runId!, defects: 1 });
	assert.equal(auditedRun([one, two, audit], parent, start(20), "audita lo último"), two);
	assert.equal(auditedRun([one, two, audit], parent, start(20), `vuelve a auditar ${one.runId}`), one, "asked for by its id, again");
	assert.equal(auditedRun([one, at(45, "audit-1", { audited: one.runId!, defects: 0 })], parent, start(20), "audita lo último"), null, "already judged");
	// One that was stopped or failed may have left its changes there: they are not blamed on the one that finished.
	for (const outcome of ["stopped", "failed", "unknown"] as const) assert.equal(auditedRun([one, at(30, "work-2", { ok: false, outcome })], parent, start(20), "audita lo último"), null, outcome);
	assert.equal(auditedRun([one, at(30, "work-2", NOT_STARTED)], parent, start(20), "audita lo último"), one);
	assert.equal(auditedRun([one], "poda-terminal:otra:1", start(20), `audita ${one.runId}`), null, "another screen");
});

test("learning: idu_do blames the run that the audit names while another agent writes", async () => {
	const f = fleet();
	const first = f.call({ need: "haz el botón", agent: "work-1" });
	await settle();
	f.ends[0]!();
	await first;
	await f.start("haz el menú", "work-2");
	const [vague, named] = [f.call({ need: "audita lo último", agent: "audit-1" }), f.call({ need: `audita ${f.records[0]!.runId}`, agent: "audit-1" })];
	await settle();
	for (const n of [2, 3]) f.ends[n]!({ text: "- **High — `a.ts:1`**: carrera" });
	assert.doesNotMatch(say(await vague), /reported in the work/);
	assert.match(say(await named), /1 problem reported in the work of work-1 /);
	assert.deepEqual(f.records.slice(1).map((record) => record.audited), [undefined, f.records[0]!.runId]);
	f.ends[1]!();
	await settle();
});

test("learning: only an audit that finished, found nothing and says so verifies a run; what the agent says of itself does not", async () => {
	for (const text of ["No new serious problems found.", "**Verdict: no issues found.**", "Revisado.\n\nNo encontré problemas.", "- Sin hallazgos.", "0 defects"]) assert.equal(saysClean(text), true, text);
	for (const text of ["", "Todo listo, los tests pasan", "No problems running the tests, see below", "No issues found, but I could not open b.ts", "Sin errores de compilación", "- High: x\nNo other issues found.", "No encontré problemas en a.ts; no pude leer b.ts"]) assert.equal(saysClean(text), false, text);
	const f = fleet();
	const ask = async (need: string, agent: string, reply: Partial<PodaAgentReply>): Promise<void> => {
		const pending = f.call({ need, agent });
		await settle(5);
		f.ends.at(-1)!(reply);
		await pending;
		await settle(5);
	};
	await ask("haz el botón", "work-1", { text: "Hecho. Tests: 10 pasan. No problems found." });
	assert.equal(verifiedRuns(f.records).size, 0, "it said so itself");
	await ask("audita lo último", "audit-1", { text: "Lo he mirado por encima." });
	assert.deepEqual([f.records[1]!.audited, f.records[1]!.defects, f.records[1]!.clean], [f.records[0]!.runId, 0, undefined], "no problem counted is not evidence");
	assert.equal(verifiedRuns(f.records).size, 0);
	await ask(`audita ${f.records[0]!.runId}`, "audit-1", { text: "No serious problems found." });
	assert.deepEqual([...verifiedRuns(f.records)], [f.records[0]!.runId]);
	assert.equal(agentStandings(f.records, Date.now() + 1000).get("work-1")!.verified, 1);
	await ask(`audita otra vez ${f.records[0]!.runId}`, "audit-1", { text: "- High: fuga" });
	assert.equal(verifiedRuns(f.records).size, 0, "another audit found something");
});

test("learning: records from before are read as they are, and what they do not say is unknown", (t) => {
	const old = (fields: Partial<PodaDelegationRecord>): PodaDelegationRecord => {
		const { outcome: _outcome, ...rest } = run("work-1", fields);
		return rest;
	};
	const quick = { ok: false, tokens: null, durationMs: 51 } as const;
	assert.equal(outcomeOf(old({})), "finished");
	assert.equal(outcomeOf(old({ ...quick, runId: null })), "not_started");
	assert.equal(outcomeOf(old({ ...quick, runId: null, tokens: { input: 10, output: 0 } })), "failed", "it used tokens");
	assert.equal(outcomeOf(old(quick)), "unknown", "it had a run: whether it wrote anything was not kept");
	assert.equal(outcomeOf(old({ ...quick, runId: null, durationMs: 6982 })), "unknown");
	assert.equal(outcomeOf(old({ ...quick, durationMs: undefined as never })), "unknown");
	assert.equal(outcomeOf({ ...run("work-1"), outcome: "otra cosa" as never }), "unknown", "written by a later version");
	const home = isolated(t);
	const path = join(home, "delegations.jsonl");
	const written = [old({}), old({ ...quick, runId: null }), old(quick)].map((record) => `${JSON.stringify(record)}\n`).join("");
	writeFileSync(path, written);
	const ledger = filePodaDelegationLedger(path);
	const standing = agentStandings(ledger.history!(), NOW).get("work-1")!;
	assert.deepEqual([standing.runs, standing.good, standing.notStarted, standing.unknown], [1, 1, 1, 1]);
	learningSummary(ledger.history!(), NOW);
	assert.equal(readFileSync(path, "utf8"), written, "not a byte of them changed");
	ledger.record(run("work-1", { ok: false, outcome: "stopped", stoppedBy: "user" }));
	assert.equal(readFileSync(path, "utf8").startsWith(written), true);
	assert.deepEqual([ledger.history!().at(-1)!.outcome, ledger.history!().at(-1)!.stoppedBy, existsSync(`${path}.1`)], ["stopped", "user", false]);
});

test("outcome: audit and explore without tool calls are incomplete when the CLI log reports its stream, and never clean", async (t) => {
	const home = isolated(t);
	const noTools = join(home, "no-tools.log");
	writeFileSync(noTools, '{"type":"assistant","message":{"content":[{"type":"text","text":"No serious problems found."}]}}\n');
	const withTools = join(home, "with-tools.log");
	writeFileSync(withTools, '{"type":"tool_execution_start","toolName":"read","args":{"path":"a.ts"}}\n');
	const unreadable = join(home, "plain.log");
	writeFileSync(unreadable, "not a json stream\n");
	const audit = await ended({ status: "completed", profile: "audit-1", logPath: noTools, summary: "No serious problems found." });
	assert.equal(audit.outcome, "incomplete");
	const explore = await ended({ status: "completed", profile: "explore-1", logPath: noTools });
	assert.equal(explore.outcome, "incomplete");
	assert.equal((await ended({ status: "completed", profile: "audit-1", logPath: withTools })).outcome, "finished");
	assert.equal((await ended({ status: "completed", profile: "explore-1", logPath: withTools })).outcome, "finished");
	assert.equal((await ended({ status: "completed", profile: "work-1", logPath: noTools })).outcome, "finished");
	assert.equal((await ended({ status: "completed", profile: "audit-1", logPath: unreadable })).outcome, "finished");
	const f = fleet();
	const pending = f.call({ need: "audita lo último", agent: "audit-1" });
	await settle();
	f.ends[0]!({ text: "No serious problems found.", logPath: noTools });
	await pending;
	assert.deepEqual([f.records[0]!.outcome, f.records[0]!.clean], ["incomplete", undefined]);
});

test("outcome: an inactivity cut that produced nothing is availability, not bad quality", async (t) => {
	isolated(t);
	const timeout = await ended({ status: "timeout", profile: "audit-2", errorClass: "IDLE_TIMEOUT", error: "Execution timed out: inactivity for 300000ms without output (idle limit 300000ms)" });
	assert.equal(timeout.outcome, "not_started");
	const legacy = await ended({ status: "timeout", profile: "audit-2", error: "Execution timed out: inactivity for 300000ms without output (idle limit 300000ms)" });
	assert.equal(legacy.outcome, "not_started");
	const record = (id: string) => ({ ...run("audit-2", { ok: false, outcome: legacy.outcome, runId: id, tokens: null }), labels: [] });
	const history = [record("IDU-20261222033439-audit-2-x1zf"), record("IDU-20261222033440-audit-2-x1zg")];
	const standing = agentStandings(history, NOW).get("audit-2")!;
	assert.deepEqual([standing.runs, standing.good, standing.notStarted, standing.stopped, standing.unknown], [0, 0, 2, 0, 0]);
	assert.match(learningSummary(history, NOW), /Disponibilidad \(no es calidad\):[\s\S]*audit-2/);
});
