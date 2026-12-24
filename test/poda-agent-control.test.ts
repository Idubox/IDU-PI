import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { agentRun, describeRun, IDLE_WARNING_MS, REPEATED_ACTION_WARNING, runWarnings, WaitClock } from "../src/poda/terminal/agent-runs.js";
import { endRun, idupiAgentPort, type PodaPortDeps, type PodaStopRetry, type PodaAgentCall, type PodaAgentGlance, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply, type PodaStopOutcome } from "../src/poda/terminal/agents.js";
import { callDelegateTool, PODA_DO_TOOL, podaDoTool, runDelegateServer, stopAllRuns, waitMsOf, whenOwnerEnds, type DelegateCallControl, type DelegateToolOptions, type DelegateToolResult } from "../src/poda/terminal/delegate-server.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { createStdioMcpClient } from "../src/poda/terminal/mcp-client.js";
import podaIduDoExtension from "../src/poda/terminal/pi-idu-do.js";
import { killChildTreeAsync, killRecordedProcess, mayExist, probeProcess, processStartTime, recordedProcessEnded, type PodaProcessState } from "../src/poda/terminal/process-kill.js";
import { stopMemory, type StoppableRecord } from "../src/poda/terminal/run-stop.js";
import { RunStartCancelledError } from "../src/process-manager.js";
import { linuxProcessStart, parseStart, sameStart, startText, type ProcessStart } from "../src/process-start.js";
import type { DelegateResult, RunRecord } from "../src/types.js";

const AGENTS: PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "explore-2", harness: "commandcode", model: "m2", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "m3", effort: null, role: "Trabajo", canWrite: true },
];

interface FakeAgent {
	readonly slot: string;
	readonly text: string;
	cancels: number;
	retries: number;
	glance: PodaAgentGlance;
	finish(reply?: Partial<PodaAgentReply>): void;
	progress(bytes: number): void;
}

/** A fleet of agents that end only when the test says so, or when they are cancelled, as `onCancel` says. */
function fleet(params: { readonly onCancel?: (agent: FakeAgent) => void; readonly retry?: PodaStopOutcome | PodaStopRetry } = {}) {
	const agents: FakeAgent[] = [];
	const records: PodaDelegationRecord[] = [];
	const onCancel = params.onCancel ?? ((agent) => agent.finish({ ok: false, text: "Cancelado.", stop: "stopped", partial: `a medias: ${agent.text}` }));
	const port: PodaAgentPort = {
		list: () => AGENTS,
		send: ({ slot, text, onProgress }): PodaAgentCall => {
			let end: (reply: PodaAgentReply) => void = () => {};
			const done = new Promise<PodaAgentReply>((finish) => (end = finish));
			const number = agents.length + 1;
			const agent: FakeAgent = {
				slot,
				text,
				cancels: 0,
				retries: 0,
				glance: { lastActivityAt: Date.now(), activity: ["→ read: a.ts", "· piensa: algo", "→ shell: npm test"], tokens: { input: 1200, output: 34 } },
				finish: (reply = {}) => end({ ok: true, text: `respuesta ${number}`, slot, harness: "opencode", model: "m", sessionId: null, durationMs: 2000, tokens: { input: 900, output: 30 }, notes: [], runId: `IDU-${number}`, ...reply }),
				progress: (bytes) => onProgress({ elapsedMs: 0, bytes }),
			};
			agents.push(agent);
			return {
				cancel: () => {
					agent.cancels += 1;
					onCancel(agent);
				},
				done,
				glance: () => agent.glance,
				retryStop: async () => {
					agent.retries += 1;
					const retry = params.retry ?? "unconfirmed";
					return typeof retry === "string" ? { outcome: retry } : retry;
				},
			};
		},
	};
	const options: DelegateToolOptions = {
		port,
		workingDir: "C:/proyecto",
		clean: false,
		parent: "poda-terminal:t:1",
		started: { count: 0 },
		active: new Set(),
		runs: new Map(),
		busy: new Map(),
		answered: new Map(),
		closed: { value: false },
		writing: { count: 0 },
		waits: { waitMs: 20, stopMs: 200 },
		ledger: { record: (entry) => void records.push(entry) },
	};
	const call = (args: object, control?: DelegateCallControl) => callDelegateTool(args, options, control);
	const start = async (need: string, agent: string, more: object = {}): Promise<string> => {
		const said = say(await call({ action: "start", need, agent, ...more }));
		const id = /^Started (\S+) /.exec(said)?.[1];
		assert.ok(id, said);
		return id;
	};
	return { agents, records, options, call, start };
}

const say = (result: DelegateToolResult): string => result.content[0]!.text;
const settle = (ms = 20) => new Promise((resume) => setTimeout(resume, ms));

test("agent control: a call with need and agent still waits and gives back the answer, and the tool stays small", async () => {
	const f = fleet();
	let answered = false;
	const pending = f.call({ need: "mira esto", agent: "explore-1" }).then((result) => ((answered = true), result));
	await settle();
	assert.equal(answered, false);
	f.agents[0]!.finish();
	const result = await pending;
	assert.equal(result.isError, undefined);
	assert.equal(say(result), "explore-1 (opencode · m) · 2 s · 900 tokens in, 30 out · run IDU-1\n\nrespuesta 1");
	assert.deepEqual(PODA_DO_TOOL.inputSchema.properties.action.enum, ["start", "list", "check", "wait", "stop", "edit", "undo", "test", "add", "remove"]);
	assert.ok(PODA_DO_TOOL.description.length < 650);
	assert.ok(JSON.stringify(podaDoTool({ workingDir: "C:/p" })).length < 2_800, "the orchestrator pays for it in every turn");
});

test("agent control: the time that each agent stops the orchestrator is counted once, and none while it does something else", async () => {
	let now = 0;
	const clock = new WaitClock(() => now);
	const [a, b] = [{}, {}];
	const pass = (ms: number) => void (now += ms);
	pass(500);
	assert.deepEqual(clock.of(a), { ms: 0, aloneMs: 0 }, "nobody waits for it");
	clock.start(a);
	pass(100);
	clock.start(b);
	pass(1_000);
	// The same agent waited for by two calls of one step is still one wait.
	clock.start(a);
	clock.end(a);
	pass(10);
	assert.deepEqual(clock.of(a), { ms: 1_110, aloneMs: 100 }, "asked while it is waited for");
	clock.end(a);
	pass(5);
	clock.end(b);
	pass(9_000);
	assert.deepEqual([clock.of(a), clock.of(b)], [{ ms: 1_110, aloneMs: 100 }, { ms: 1_015, aloneMs: 5 }]);

	const f = fleet();
	const id = await f.start("mira esto", "explore-1");
	await f.start("y esto", "explore-2");
	await f.call({ action: "wait", run: id });
	f.agents.forEach((agent) => agent.finish());
	await settle();
	const waited = f.records.map((record) => record.waited!);
	assert.ok(waited[0]!.ms >= 10 && waited[0]!.aloneMs === waited[0]!.ms, JSON.stringify(waited));
	assert.deepEqual(waited[1], { ms: 0, aloneMs: 0 }, "it worked on its own time");
});

test("agent control: an agent started without waiting is listed, looked at, waited for in short slices and collected later; it is recorded once", async () => {
	const f = fleet();
	const id = await f.start("mira esto", "explore-1");
	assert.match(id, /^explore-1-[0-9a-f]{6}$/);
	assert.match(say(await f.call({ action: "list" })), new RegExp(`^${id} · opencode · m1 · working · 0 s · last activity 0 s ago · 1200 tokens in, 34 out so far$`));
	const seen = say(await f.call({ action: "check", run: id }));
	assert.match(seen, /last actions: read: a\.ts · shell: npm test$/);
	assert.doesNotMatch(seen, /piensa/);
	const slice = await f.call({ action: "wait", run: id });
	assert.equal(slice.isError, undefined);
	assert.match(say(slice), /^Still working/);
	assert.equal(f.agents[0]!.cancels, 0, "a wait that ends leaves the agent at work");
	f.agents[0]!.finish();
	await settle();
	assert.equal(f.records.length, 1, "recorded when it ends, collected or not");
	assert.match(say(await f.call({ action: "list" })), /finished: `wait` gives its answer/);
	assert.match(say(await f.call({ action: "wait", run: id })), /respuesta 1$/);
	const again = say(await f.call({ action: "wait", run: id }));
	assert.match(again, /explore-1.*finished; its answer was already given above\. `check` gives it whole\./);
	assert.doesNotMatch(again, /respuesta 1/);
	assert.match(say(await f.call({ action: "check", run: id })), /respuesta 1$/);
	assert.match(say(await f.call({ action: "list" })), /^No agent of this turn is working/);
	assert.deepEqual(f.records.map((record) => [record.kind, record.ok]), [["run", true]]);
	assert.equal(f.options.active!.size, 0);
});

test("agent control: a wait lasts until there is news, and what one wait of a step brought is not held back by the others", async () => {
	assert.deepEqual([waitMsOf("claude"), waitMsOf("codex"), waitMsOf(undefined)], [300_000, 30_000, 30_000]);
	const f = fleet();
	const options = { ...f.options, waits: { waitMs: 60_000 } };
	const call = (args: object) => callDelegateTool(args, options);
	const [slow, quick, third] = [await f.start("larga", "explore-1"), await f.start("corta", "explore-2"), await f.start("otra", "work-1")];
	let ended = false;
	const waiting = call({ action: "wait", run: slow }).then((result) => ((ended = true), result));
	await settle(60);
	assert.equal(ended, false, "nothing to tell yet");
	f.agents[1]!.finish();
	assert.match(say(await waiting), new RegExp(`^Still working\\. .*${quick} ended meanwhile: \`wait\` gives its answer\\.\\n${slow} `));
	// The rest of the same step: the answer that is ready is given, and nobody waits for the others.
	assert.match(say(await call({ action: "wait", run: quick })), /respuesta 2$/);
	assert.match(say(await call({ action: "wait", run: third })), /^Still working[^\n]*this step already brought news/);
	assert.deepEqual(f.agents.map((agent) => agent.cancels), [0, 0, 0]);
	// The next step waits again.
	await settle(600);
	const next = call({ action: "wait", run: third });
	await settle(60);
	f.agents[2]!.finish();
	assert.match(say(await next), /respuesta 3$/);
	f.agents[0]!.finish();
	await settle();
});

test("agent control: activity counts from what the agent wrote last, and what looks wrong is said without stopping anyone", async () => {
	const f = fleet();
	const id = await f.start("mira esto", "explore-1");
	const run = f.options.runs!.get(id)!;
	run.lastActivityAt = Date.now() - IDLE_WARNING_MS - 60_000;
	f.agents[0]!.glance = { lastActivityAt: null, activity: [], tokens: null };
	for (const action of [{ action: "list" }, { action: "check", run: id }]) assert.match(say(await f.call(action)), /⚠ no activity for 6 min 0 s/);
	f.agents[0]!.progress(10);
	assert.doesNotMatch(say(await f.call({ action: "check", run: id })), /⚠/, "it wrote again");
	f.agents[0]!.glance = { lastActivityAt: null, activity: Array.from({ length: REPEATED_ACTION_WARNING }, () => ["· piensa: otra vez", "→ shell: npm test"]).flat(), tokens: null };
	for (const action of [{ action: "list" }, { action: "check", run: id }]) assert.match(say(await f.call(action)), new RegExp(`⚠ the same action ${REPEATED_ACTION_WARNING} times in a row: shell: npm test`));
	assert.equal(f.agents[0]!.cancels, 0);
	const almost = Array.from({ length: REPEATED_ACTION_WARNING - 1 }, () => "→ shell: npm test");
	assert.deepEqual(runWarnings({ idleMs: IDLE_WARNING_MS - 1, activity: almost }), []);
	assert.deepEqual(runWarnings({ idleMs: 0, activity: [...almost, "→ read: b", "→ shell: npm test"] }), [], "only in a row");
	const broken = agentRun({ id: "x-1", slot: "x", who: "cli · m", writes: false, result: Promise.resolve(null) });
	broken.call = { cancel: () => {}, done: new Promise(() => {}), glance: () => { throw new Error("no se puede leer"); } };
	assert.match(describeRun(broken, Date.now(), true), /^x-1 · cli · m · working .*\nlast actions: none seen yet$/);
});

test("agent control: stop ends one agent and no other, gives what it had written and warns of what may be on disk", async () => {
	const f = fleet();
	const writer = await f.start("arregla esto", "work-1");
	const reader = await f.start("mira esto", "explore-1");
	const stopped = await f.call({ action: "stop", run: writer });
	assert.equal(stopped.isError, undefined);
	assert.match(say(stopped), new RegExp(`^${writer} stopped\\.`));
	assert.match(say(stopped), /could write: what it changed may still be on disk, and nothing was reverted\.\n\nWhat it had written:\na medias: arregla esto$/);
	assert.deepEqual(f.agents.map((agent) => agent.cancels), [1, 0]);
	assert.match(say(await f.call({ action: "stop", run: writer })), /was already stopped/);
	const other = say(await f.call({ action: "stop", run: reader }));
	assert.doesNotMatch(other, /on disk/, "an agent that only reads changed nothing");
	assert.deepEqual(f.records.map((record) => [record.slot, record.ok]), [["work-1", false], ["explore-1", false]]);
	assert.equal(f.options.active!.size + f.options.busy!.size + f.options.writing!.count, 0);
});

test("agent control: stopping one that had finished says so and gives its answer, also when it ended while it was being stopped", async () => {
	const f = fleet({ onCancel: (agent) => agent.finish({ stop: "finished" }) });
	const before = await f.start("uno", "explore-1");
	f.agents[0]!.finish();
	await settle();
	const late = await f.call({ action: "stop", run: before });
	assert.match(say(late), /had already finished: nothing was stopped\.[\s\S]*respuesta 1$/);
	assert.equal(f.agents[0]!.cancels, 0);
	const during = await f.start("dos", "explore-1");
	const result = await f.call({ action: "stop", run: during });
	assert.equal(result.isError, undefined);
	assert.match(say(result), /had already finished: nothing was stopped\.[\s\S]*respuesta 2$/);
	assert.equal(f.records[1]!.ok, true);
});

test("agent control: a stop that nobody confirmed is never told as one, keeps its place, and can be tried again", async () => {
	const unsure = { retry: "unconfirmed" as PodaStopOutcome, onCancel: (agent: FakeAgent) => agent.finish({ ok: false, text: "?", stop: "unconfirmed", partial: "algo" }) };
	const f = fleet(unsure);
	const id = await f.start("arregla", "work-1");
	const first = await f.call({ action: "stop", run: id });
	assert.equal(first.isError, true);
	assert.match(say(first), /stop NOT confirmed[\s\S]*may still be working and spending[\s\S]*may still be on disk/);
	assert.equal(f.options.active!.size, 1, "it may still spend: it still counts among those at work");
	assert.equal(f.options.writing!.count, 1);
	assert.match(say(await f.call({ action: "list" })), /stop not confirmed: it may still be working/);
	assert.equal((await f.call({ action: "stop", run: id })).isError, true);
	assert.equal(f.agents[0]!.retries, 1);
	unsure.retry = "stopped";
	const again = await f.call({ action: "stop", run: id });
	assert.equal(again.isError, undefined);
	assert.match(say(again), /stopped\.[\s\S]*It was stopped before it finished[\s\S]*algo$/);
	assert.deepEqual([f.options.active!.size, f.options.writing!.count, f.records.length], [0, 0, 1]);

	// A port that does not say how the stop went has confirmed nothing; one that never answers, neither.
	const silent = fleet({ onCancel: (agent) => agent.finish({ ok: false, text: "?" }) });
	assert.match(say(await silent.call({ action: "stop", run: await silent.start("x", "explore-1") })), /NOT confirmed/);
	const hung = fleet({ onCancel: () => {} });
	const waiting = await hung.call({ action: "stop", run: await hung.start("x", "explore-1") });
	assert.deepEqual([waiting.isError, /is not confirmed yet/.test(say(waiting))], [true, true]);
});

test("agent control: past its budget an agent is told as cancelled only when that was confirmed", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const [stop, expected] of [["stopped", /Budget limit reached \(5s\): delegation cancelled\.[\s\S]*What it had written:\na medias$/], ["unconfirmed", /Budget limit reached \(5s\): its stop could not be confirmed\. It may still be working/]] as const) {
		const f = fleet({ onCancel: (agent) => agent.finish({ ok: false, text: "?", stop, partial: "a medias" }) });
		const pending = f.call({ need: "mira", agent: "explore-1", maxSeconds: 5 });
		t.mock.timers.tick(5_000);
		const result = await pending;
		assert.equal(result.isError, true);
		assert.match(say(result), expected);
		if (stop === "unconfirmed") assert.doesNotMatch(say(result), /delegation cancelled/);
		assert.equal(f.records[0]!.ok, false);
	}
});

test("agent control: the limits count those started without waiting, and a bad request starts nothing", async () => {
	const f = fleet();
	for (let n = 0; n < 4; n++) await f.start(`tarea ${n}`, "explore-1");
	assert.match(say(await f.call({ action: "start", need: "otra", agent: "explore-1" })), /Too many delegations at once \(4\)/);
	for (const agent of f.agents) agent.finish();
	await settle();
	for (let n = 4; n < 12; n++) {
		await f.start(`tarea ${n}`, "explore-1");
		f.agents[n]!.finish();
		await settle(1);
	}
	assert.match(say(await f.call({ action: "start", need: "otra", agent: "explore-1" })), /already started 12 delegations/);
	assert.equal(f.agents.length, 12);

	const bad = fleet();
	const id = await bad.start("uno", "explore-1");
	for (const args of [{ action: "start", need: "x" }, { action: "start", agent: "explore-1" }, { action: "pause", run: id }, { action: "stop" }, { action: "stop", run: "nadie-1" }, { action: "check", run: id, need: "x" }, { action: "list", run: id }, { run: id, need: "x", agent: "explore-1" }]) {
		assert.equal((await bad.call(args)).isError, true, JSON.stringify(args));
	}
	assert.match(say(await bad.call({ action: "stop", run: "nadie-1" })), new RegExp(`There is no run nadie-1 in this turn[\\s\\S]*${id}`));
	assert.equal(say(await bad.call({ action: "check", run: id, need: "", files: [] })).startsWith(id), true, "what a CLI fills in as empty is not an argument");
	assert.deepEqual([bad.agents.length, bad.agents[0]!.cancels], [1, 0]);
	bad.options.port.send = () => {
		throw new Error("no arrancó");
	};
	const failed = await bad.call({ action: "start", need: "dos", agent: "explore-2" });
	assert.deepEqual([failed.isError, say(failed), bad.options.started!.count], [true, "no arrancó", 1]);
});

test("agent control: a request is a repeat only when it would give the same answer", async () => {
	const f = fleet();
	const same = { need: "mira esto", agent: "explore-1", context: "rama main", files: ["a.ts"], maxSeconds: 60 };
	const first = f.call(same);
	const variants = [{ ...same, agent: "explore-2" }, { ...same, context: "rama dev" }, { ...same, files: ["b.ts"] }];
	const others = variants.map((args) => f.call(args));
	const copy = f.call({ ...same, agent: "explore" });
	await settle();
	assert.equal(f.agents.length, 4, "another agent, context or file is another request; a role that means the same agent is not");
	const held = say(await f.call({ ...same, action: "start" }));
	assert.match(held, /Already asked in this turn, and no other agent was started: explore-1-[0-9a-f]{6} is at it/);
	for (const agent of f.agents) agent.finish();
	assert.match(say(await copy), /^Already asked in this turn: explore-1 answered it[\s\S]*respuesta 1$/);
	assert.match(say(await first), /respuesta 1$/);
	assert.deepEqual((await Promise.all(others)).map((result) => say(result).split("\n").at(-1)), ["respuesta 2", "respuesta 3", "respuesta 4"]);
	const longer = f.call({ ...same, maxSeconds: 90 });
	await settle();
	assert.equal(f.agents.length, 5, "another budget is another request");
	f.agents[4]!.finish();
	await longer;
});

test("agent control: a call that is cancelled stops its agent only when nobody else wants it", async () => {
	const f = fleet();
	const [one, two] = [new AbortController(), new AbortController()];
	const calls = [f.call({ need: "mira", agent: "explore-1" }, { signal: one.signal }), f.call({ need: "mira", agent: "explore-1" }, { signal: two.signal })];
	one.abort();
	assert.equal((await calls[0]!).isError, true);
	assert.equal(f.agents[0]!.cancels, 0, "the copy still waits for it");
	two.abort();
	await calls[1];
	assert.equal(f.agents[0]!.cancels, 1);
	const id = await f.start("otra", "explore-1");
	const slice = new AbortController();
	const waiting = f.call({ action: "wait", run: id }, { signal: slice.signal });
	slice.abort();
	await waiting;
	assert.equal(f.agents[1]!.cancels, 0, "it was started to go on alone");
	assert.equal((await f.call({ need: "nueva", agent: "explore-1" }, { signal: AbortSignal.abort() })).isError, true);
	assert.equal(f.agents.length, 2, "cancelled before it began, nothing starts");
});

function server(options: DelegateToolOptions) {
	const input = new PassThrough();
	const output = new PassThrough();
	const lines: { id?: number | string; result?: DelegateToolResult }[] = [];
	output.on("data", (chunk: Buffer) => void lines.push(...chunk.toString().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id?: number })));
	const finished = runDelegateServer({ input, output, options });
	const send = (message: object) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const tool = (id: number | string, args: object) => send({ id, method: "tools/call", params: { name: "idu_do", arguments: args } });
	return { input, send, tool, finished, answer: (id: number | string) => lines.find((line) => line.id === id)?.result };
}

test("agent control: notifications/cancelled ends the call of that request and no other, and it gets no answer", async () => {
	const f = fleet();
	const s = server(f.options);
	s.tool(1, { need: "uno", agent: "explore-1" });
	s.tool("1", { need: "dos", agent: "explore-2" });
	s.tool(2, { action: "start", need: "tres", agent: "work-1" });
	await settle();
	for (const requestId of [99, undefined, 2, "1"]) s.send({ method: "notifications/cancelled", params: { requestId } });
	s.send({ method: "notifications/cancelled" });
	await settle();
	assert.deepEqual(f.agents.map((agent) => [agent.text, agent.cancels]), [["uno", 0], ["dos", 1], ["tres", 0]]);
	f.agents[0]!.finish();
	await settle();
	assert.match(say(s.answer(1)!), /respuesta 1$/);
	assert.equal(s.answer("1"), undefined);
	assert.match(say(s.answer(2)!), /^Started work-1-/);
	s.input.end();
	await s.finished;
});

test("agent control: a call stays registered while its response is written, so a cancellation before the write callback is not marked as given", async () => {
	const f = fleet();
	const input = new PassThrough();
	const lines: string[] = [];
	let holdNextWrite = true;
	let releaseWrite: ((err?: Error | null) => void) | null = null;
	const output = new Writable({
		write(chunk, _encoding, callback) {
			lines.push(chunk.toString());
			if (holdNextWrite) {
				holdNextWrite = false;
				releaseWrite = callback;
			} else callback();
		},
	});
	const finished = runDelegateServer({ input, output, options: f.options });
	const send = (message: object) => void input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	send({ id: 1, method: "tools/call", params: { name: "idu_do", arguments: { need: "uno", agent: "explore-1" } } });
	for (let n = 0; n < 100 && f.agents.length < 1; n++) await settle();
	assert.equal(f.agents.length, 1);
	f.agents[0]!.finish();
	for (let n = 0; n < 100 && releaseWrite === null; n++) await settle();
	assert.ok(releaseWrite, "the response write is waiting for its callback");
	// Cancellation arrives after the response was handed to the pipe but before its write callback ran.
	send({ method: "notifications/cancelled", params: { requestId: 1 } });
	await settle();
	const write = releaseWrite!;
	releaseWrite = null;
	write(null);
	await settle();
	// The run still has its answer waiting: a cancelled request was not marked as given.
	send({ id: 2, method: "tools/call", params: { name: "idu_do", arguments: { action: "list" } } });
	for (let n = 0; n < 100 && lines.length < 2; n++) await settle();
	assert.equal(lines.length, 2);
	const first = JSON.parse(lines[0]!) as { id?: number };
	const second = JSON.parse(lines[1]!) as { id?: number; result?: { content?: { text?: string }[] } };
	assert.equal(first.id, 1);
	assert.equal(second.id, 2);
	assert.match(second.result?.content?.[0]?.text ?? "", /explore-1-[0-9a-f]{6} · .* · finished: `wait` gives its answer/);
	input.end();
	await finished;
});

test("agent control: when the input ends every agent is stopped, waited for or not, and the server leaves after they ended", async () => {
	let ended = 0;
	const f = fleet({ onCancel: (agent) => void setTimeout(() => (ended++, agent.finish({ ok: false, text: "x", stop: "stopped" })), 40) });
	const s = server(f.options);
	s.tool(1, { action: "start", need: "uno", agent: "explore-1" });
	s.tool(2, { action: "start", need: "dos", agent: "work-1" });
	s.tool(3, { need: "tres", agent: "explore-2" });
	await settle();
	s.input.end();
	await s.finished;
	assert.deepEqual([f.agents.map((agent) => agent.cancels), ended, f.records.length], [[1, 1, 1], 3, 3]);
});

test("agent control: Pi's idu_do does the same: one call aborted stops its agent, and the end of the session stops the rest and waits", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-pi-control-"));
	const previous = process.env.IDU_HOME;
	process.env.IDU_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.IDU_HOME;
		else process.env.IDU_HOME = previous;
		rmSync(home, { recursive: true, force: true });
	});
	const f = fleet();
	let tool: { parameters: unknown; execute(id: string, params: unknown, signal?: AbortSignal): Promise<{ content: { text: string }[] }> } | null = null;
	const handlers = new Map<string, (event: Record<string, unknown>, ctx: object) => unknown>();
	podaIduDoExtension({ registerTool: (definition) => void (tool = definition as unknown as typeof tool), on: (event, handler) => void handlers.set(event, handler), appendEntry: () => {} }, undefined, f.options.port);
	const run = async (params: object, signal?: AbortSignal) => (await tool!.execute("c", params, signal)).content[0]!.text;
	assert.deepEqual(tool!.parameters, PODA_DO_TOOL.inputSchema);
	const id = /^Started (\S+) /.exec(await run({ action: "start", need: "uno", agent: "explore-1" }))![1]!;
	const abort = new AbortController();
	const aborted = assert.rejects(run({ need: "dos", agent: "explore-2" }, abort.signal), /Cancelled/);
	// A clean Pi delegation predicts files first, so its agent arrives within the bound, not at once: one at a time, to know which is which.
	for (let n = 0; n < 500 && f.agents.length < 2; n++) await settle();
	const kept = run({ need: "tres", agent: "work-1" });
	for (let n = 0; n < 500 && f.agents.length < 3; n++) await settle();
	abort.abort();
	await aborted;
	assert.deepEqual(f.agents.map((agent) => agent.cancels), [0, 1, 0]);
	f.agents[2]!.finish();
	assert.match(await kept, /respuesta 3$/);
	assert.match(await run({ action: "list" }), new RegExp(`${id} · .* · working`));
	assert.match(await run({ action: "stop", run: id }), /stopped\./);
	await run({ action: "start", need: "cuatro", agent: "explore-1" });
	await handlers.get("session_shutdown")!({}, {});
	assert.equal(f.agents[3]!.cancels, 1);
	await assert.rejects(run({ need: "cinco", agent: "explore-1" }), /orchestrator is gone/);
});

const sleeper = (t: TestContext) => {
	const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
	const closed = new Promise<void>((done) => child.once("close", () => done()));
	t.after(async () => {
		child.kill();
		await closed;
	});
	return { child, pid: child.pid!, alive: () => child.exitCode === null && child.signalCode === null, closed };
};

/** The start of another process, a moment before this one. */
const before = (start: ProcessStart): ProcessStart => (typeof start === "number" ? start - 5_000 : start.replace(/\d+$/, (ticks) => String(Number(ticks) - 1)));

test("agent control: a process that is not there is not the same as one that could not be asked about, which is never told as ended", async (t) => {
	const mine = sleeper(t);
	const since = (await processStartTime(mine.pid))!;
	const ask = { mute: async () => null, broken: async () => Promise.reject(new Error("venció")) };
	assert.deepEqual(await probeProcess(mine.pid, ask.mute), { state: "unknown" });
	assert.deepEqual(await probeProcess(mine.pid, ask.broken), { state: "unknown" });
	const is = (state: PodaProcessState) => async () => state;
	const unknown = is({ state: "unknown" });
	assert.equal(await recordedProcessEnded(mine.pid, since, unknown), false);
	assert.equal(await recordedProcessEnded(mine.pid, since, is({ state: "running", startedAt: since })), false);
	// The number was handed out again at once: the process that has it now began five seconds after the one that was recorded.
	assert.equal(await killRecordedProcess(mine.pid, before(since)), false, "a number used again belongs to someone else");
	assert.equal(await recordedProcessEnded(mine.pid, before(since)), true, "and the recorded one is gone");
	for (const nobodyKnows of [null, Number.NaN]) {
		assert.equal(await killRecordedProcess(mine.pid, nobodyKnows), false, "without the moment it began, it is not ended");
		assert.equal(await recordedProcessEnded(mine.pid, nobodyKnows), false, "nor told as ended");
	}
	assert.equal(mine.alive(), true, "none of this ended it");
	const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore", windowsHide: true });
	await new Promise((done) => gone.once("close", done));
	assert.deepEqual(await probeProcess(gone.pid!, ask.mute), { state: "gone" });
});

test("agent control: on Linux a process is known by its boot and its tick, and a start that cannot be compared proves nothing", async () => {
	const BOOT = "0b1c2d3e-0000-4000-8000-00000000000a";
	/** /proc as the kernel writes it. The name of a program may hold spaces and parentheses. */
	const proc = (ticks: number, boot = BOOT) => (path: string): string => {
		if (path === "/proc/sys/kernel/random/boot_id") return `${boot}\n`;
		if (path === "/proc/77/stat") return `77 (a) b (c) S 1 77 77 0 -1 4194304 100 0 0 0 5 3 0 0 20 0 11 0 ${ticks} 1000000 500 18446744073709551615 1 1 0\n`;
		throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
	};
	const mine = linuxProcessStart(77, proc(500_000))!;
	assert.equal(mine, `linux:${BOOT}:500000`);
	assert.equal(linuxProcessStart(78, proc(500_000)), null);
	assert.equal(parseStart(startText(mine)), mine, "the record keeps it as it is");
	const next = linuxProcessStart(77, proc(500_001))!;
	const reboot = linuxProcessStart(77, proc(500_000, BOOT.replace("a", "b")))!;
	const seen = (startedAt: ProcessStart) => async (): Promise<PodaProcessState> => ({ state: "running", startedAt });
	assert.equal(await recordedProcessEnded(77, mine, seen(mine)), false);
	for (const stranger of [next, reboot]) assert.equal(await recordedProcessEnded(77, mine, seen(stranger)), true, "the number is another process's now");
	const date = Date.parse("2026-12-21T10:00:00Z");
	assert.deepEqual([sameStart(mine, mine), sameStart(mine, next), sameStart(mine, date), sameStart(date, Number.NaN), sameStart(date, date)], [true, false, null, null, true]);
	assert.equal(await recordedProcessEnded(77, date, seen(mine)), false, "a date and a tick cannot be compared: not told as ended");
	assert.equal(sameStart(date, date + 1_000), false, "nor is one that began a second later the same");
});

test("agent control: a child that ended gets no signal, nor does a stranger that has its number", async (t) => {
	const stranger = sleeper(t);
	const since = (await processStartTime(stranger.pid))!;
	assert.equal(await killChildTreeAsync({ pid: stranger.pid, exitCode: 0, signalCode: null }), true);
	assert.equal(await killChildTreeAsync({ pid: stranger.pid, exitCode: null, signalCode: "SIGTERM" }, since), true);
	assert.equal(await killChildTreeAsync({ pid: stranger.pid, exitCode: null, signalCode: null }, before(since)), false, "what was kept of it says that it is another");
	if (process.platform === "win32") {
		// The child ended and its number was given to another while the command that ends it was starting.
		const clock = Date.now;
		Date.now = () => Number(since) - 10_000;
		let late: Promise<boolean>;
		try {
			late = killChildTreeAsync({ pid: stranger.pid, exitCode: null, signalCode: null });
		} finally {
			Date.now = clock;
		}
		assert.equal(await late, false, "what began after it was asked is another");
	}
	await settle(200);
	assert.equal(stranger.alive(), true);
	const stop = killChildTreeAsync(stranger.child, since);
	await stranger.closed;
	assert.equal(await stop, true);

	// The child ends before what it started: asked again meanwhile, the answer is the one of the stop at work, not that the child is gone.
	const child = { pid: 2 ** 30, exitCode: null as number | null, signalCode: null };
	const first = killChildTreeAsync(child);
	child.exitCode = 1;
	assert.equal(killChildTreeAsync(child), first);
	await first;
	assert.equal(await killChildTreeAsync(child), true);
});

test("agent control: a run counts as stopped only when its record and all its processes say so", async () => {
	const quick = { confirmMs: 30, pauseMs: 5 };
	const record = (status: "running" | "failed" | "completed") => ({ status, pid: 11, runnerPid: 12 });
	let kills: number[] = [];
	const world = (after: "running" | "failed" | "completed") => ({ read: () => record(kills.length ? after : "running"), kill: async (pid: number) => (kills.push(pid), true) });
	const yes = async () => true;
	assert.equal(await endRun({ ...world("failed"), ended: yes, ...quick }), "stopped");
	assert.deepEqual(kills, [11, 12]);
	kills = [];
	assert.equal(await endRun({ ...world("failed"), ended: async (pid) => pid === 11, ...quick }), "unconfirmed", "one of its processes may still be there");
	kills = [];
	assert.equal(await endRun({ ...world("running"), ended: yes, ...quick }), "unconfirmed", "the record still says it works");
	kills = [];
	assert.equal(await endRun({ ...world("completed"), ended: yes, ...quick }), "finished");
	kills = [];
	assert.equal(await endRun({ read: () => record("failed"), kill: async () => assert.fail("it had ended"), ended: yes, ...quick }), "finished");
	assert.equal(await endRun({ read: () => record("failed"), ended: async () => false, memory: { pids: new Map(), working: true, reached: true }, ...quick }), "unconfirmed", "a second try does not take the record at its word");
	assert.equal(await endRun({ read: () => null, ...quick }), "unconfirmed", "a record that cannot be read says nothing");
});

test("agent control: with real processes, the stop of one run ends its process and leaves another run's alone", async (t) => {
	const [mine, other] = [sleeper(t), sleeper(t)];
	const pidStartedAt = startText((await processStartTime(mine.pid))!);
	assert.equal(await endRun({ read: () => ({ status: mine.alive() ? "running" : "failed", pidStartedAt, pid: mine.pid }) }), "stopped");
	// A run recorded before those moments were kept: it is read as always, and its process is left alone.
	assert.equal(await endRun({ read: () => ({ status: "running", pid: other.pid }), confirmMs: 50, pauseMs: 5 }), "unconfirmed");
	await mine.closed;
	// Its end, had there been one, takes a moment to be known here.
	await settle(200);
	assert.equal(other.alive(), true);
});

test("agent control: a bridge that closes lets PODA's server stop its agents instead of killing it at once", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-mcp-close-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const [script, mark] = [join(dir, "server.mjs"), join(dir, "stopped")];
	writeFileSync(script, `import { writeFileSync } from "node:fs";
process.stdin.on("data", (chunk) => { for (const line of chunk.toString().split("\\n").filter(Boolean)) { const { id } = JSON.parse(line); if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }) + "\\n"); } });
process.stdin.on("end", () => setTimeout(() => writeFileSync(${JSON.stringify(mark)}, ""), 100));`);
	const client = createStdioMcpClient({ serverPath: script });
	await client.listTools();
	client.close();
	for (let n = 0; n < 100 && !existsSync(mark); n++) await settle(50);
	assert.equal(existsSync(mark), true);
});

/** An MCP server that answers as `body` says; `reply` answers the request at hand. */
function mcpServer(t: TestContext, body: string): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-mcp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
	const script = join(dir, "server.mjs");
	writeFileSync(script, `import { existsSync, writeFileSync, writeSync } from "node:fs";
import { spawn } from "node:child_process";
const mark = ${JSON.stringify(join(dir, "mark"))};
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => { for (const line of chunk.toString().split("\\n").filter(Boolean)) { const { id, method } = JSON.parse(line); if (id === undefined) continue;
const reply = (result = { tools: [{ name: "x" }], content: [{ type: "text", text: "hecho" }] }) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
${body} } });`);
	return script;
}

test("agent control: a server that writes a lot in its error output is not blocked by it", { timeout: 20_000 }, async (t) => {
	const client = createStdioMcpClient({ serverPath: mcpServer(t, `for (let n = 0; n < 64; n++) writeSync(2, "x".repeat(16_384)); reply();`), answerMs: 10_000 });
	t.after(() => client.close());
	assert.equal((await client.listTools()).length, 1);
});

test("agent control: a server that does not start or does not list its tools is given up in time, and the next request starts another", { timeout: 30_000 }, async (t) => {
	const mute = createStdioMcpClient({ serverPath: mcpServer(t, `if (existsSync(mark)) reply(); else writeFileSync(mark, "");`), answerMs: 3_000 });
	t.after(() => mute.close());
	await assert.rejects(mute.listTools(), /did not answer initialize/);
	assert.equal((await mute.listTools()).length, 1);
	const deaf = createStdioMcpClient({ serverPath: mcpServer(t, `if (method !== "tools/list") reply();`), answerMs: 3_000 });
	t.after(() => deaf.close());
	await assert.rejects(deaf.listTools(), /did not answer tools\/list/);
	assert.equal((await deaf.callTool("x", {})).text, "hecho", "the server goes on");
});

test("agent control: a long call is not cut by the clock, and fails when its server ends or the client is closed", { timeout: 50_000 }, async (t) => {
	const slow = createStdioMcpClient({ serverPath: mcpServer(t, `if (method === "tools/call") setTimeout(reply, 4_000); else reply();`), answerMs: 3_000 });
	assert.equal((await slow.callTool("x", {})).text, "hecho");
	const cancelled = assert.rejects(slow.callTool("x", {}), /closed/);
	await settle(50);
	slow.close();
	await cancelled;
	// What the server started keeps its output open: its end is known all the same.
	const dies = createStdioMcpClient({ serverPath: mcpServer(t, `if (method !== "tools/call") reply(); else { spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"], { stdio: "inherit", detached: true, windowsHide: true }).unref(); writeSync(2, "sin memoria"); setTimeout(() => process.exit(3), 200); }`) });
	const started = Date.now();
	await assert.rejects(dies.callTool("x", {}), /exited \(3\): sin memoria/);
	assert.ok(Date.now() - started < 8_000);
	dies.close();
});

test("agent control: the processes of a stop are all those it was seen with, and none known proves nothing", async () => {
	const quick = { confirmMs: 30, pauseMs: 5 };
	/** Each reading of the record, the last one again and again. */
	const reads = (...records: StoppableRecord[]) => () => (records.length > 1 ? records.shift()! : records[0]!);
	const kill = async () => true;
	const lost = () => reads({ status: "running", runnerPid: 12 }, { status: "running", pid: 11 }, { status: "failed" });
	assert.equal(await endRun({ read: lost(), kill, ended: async (pid) => pid !== 12, ...quick }), "unconfirmed", "the record forgot it, the stop did not");
	const asked = new Set<number>();
	assert.equal(await endRun({ read: lost(), kill, ended: async (pid) => (asked.add(pid), true), ...quick }), "stopped");
	assert.deepEqual([...asked].sort(), [11, 12]);
	assert.equal(await endRun({ read: reads({ status: "running" }, { status: "failed" }), kill, ended: async () => true, ...quick }), "unconfirmed", "no process was ever known");
	// A stop that reached nothing did not stop the run that failed later, also when that is seen by the next try.
	const memory = stopMemory();
	assert.equal(await endRun({ read: reads({ status: "running", pid: 11 }), kill: async () => false, ended: async () => true, memory, ...quick }), "unconfirmed");
	assert.equal(await endRun({ read: reads({ status: "failed" }), ended: async () => true, memory, ...quick }), "finished");
});

test("agent control: one that finished by itself after a stop that was not confirmed is told so, with its answer", async () => {
	const world: { retry: PodaStopOutcome | PodaStopRetry; onCancel: (agent: FakeAgent) => void } = { retry: "unconfirmed", onCancel: (agent) => agent.finish({ ok: false, text: "?", stop: "unconfirmed", partial: "algo" }) };
	const f = fleet(world);
	const reply: PodaAgentReply = { ok: true, text: "la respuesta de verdad", slot: "work-1", harness: "opencode", model: "m", sessionId: null, durationMs: 9000, tokens: { input: 5000, output: 70 }, notes: [], runId: "IDU-1" };
	const id = await f.start("arregla", "work-1");
	assert.match(say(await f.call({ action: "stop", run: id })), /NOT confirmed/);
	world.retry = { outcome: "finished", reply };
	const again = await f.call({ action: "stop", run: id });
	assert.equal(again.isError, undefined);
	assert.match(say(again), /had already finished: nothing was stopped\.[\s\S]*5000 tokens in, 70 out · run IDU-1\n\nla respuesta de verdad$/);
	assert.doesNotMatch(say(again), /was stopped before/);
	// The stop gave the whole answer: the next wait is the short line and check gives it whole.
	assert.match(say(await f.call({ action: "wait", run: id })), /finished; its answer was already given above\. `check` gives it whole\.$/);
	assert.match(say(await f.call({ action: "check", run: id })), /la respuesta de verdad$/);
	assert.equal(f.options.runs!.get(id)!.outcome, "finished");
	assert.deepEqual([f.options.active!.size, f.options.writing!.count], [0, 0]);
	const mute = fleet({ ...world, retry: "finished" });
	const other = await mute.start("arregla", "work-1");
	await mute.call({ action: "stop", run: other });
	assert.match(say(await mute.call({ action: "stop", run: other })), /already finished[\s\S]*its answer could not be read[\s\S]*algo$/);
});

type Manager = NonNullable<PodaPortDeps["manager"]>;

/** idu-pi's manager with the start that the test gives. A run that did start answers `terminó solo`. */
function starting(delegate: Manager["delegate"], end: PodaPortDeps["end"] = async () => "stopped") {
	const done = { runId: "IDU-9", status: "completed", summary: "terminó solo", harness: "pi", sessionId: "s", exitCode: 0 } as unknown as DelegateResult;
	const manager: Manager = { delegate, getStatus: () => ({ runId: "IDU-9", status: "running", logPath: "", profile: { harness: "pi" } }) as unknown as RunRecord, getResult: () => done, waitForCompletion: async () => (await settle(5), { ...done, stillRunning: true }) };
	return idupiAgentPort({ manager, end, startMs: 40 }).send({ slot: "work-1", text: "t", sessionId: null, clean: false, workingDir: tmpdir(), onProgress: () => {} });
}

test("agent control: one cancelled while it starts is not waited for without limit, nor told as stopped before that is known", { timeout: 20_000 }, async () => {
	let begin: (result: DelegateResult) => void = () => {};
	const stuck = starting(() => new Promise((done) => (begin = done)));
	stuck.cancel();
	const reply = await stuck.done;
	assert.deepEqual([reply.ok, reply.stop, /aún estaba arrancando/.test(reply.text)], [false, "unconfirmed", true]);
	assert.deepEqual(await stuck.retryStop!(), { outcome: "unconfirmed" }, "it still starts");
	begin({ runId: "IDU-9" } as DelegateResult);
	await settle();
	assert.deepEqual(await stuck.retryStop!(), { outcome: "stopped" }, "it had started after all, and is ended then");

	const heeds = starting((_request, _async, control) => new Promise((_, fail) => control!.signal!.addEventListener("abort", () => fail(new RunStartCancelledError()))));
	heeds.cancel();
	assert.equal((await heeds.done).stop, "stopped", "idu-pi says that it started nothing");

	const broken = starting(async () => (await settle(5), Promise.reject(new Error("sin cuota"))));
	broken.cancel();
	const own = await broken.done;
	assert.deepEqual([own.stop, own.text], ["finished", "sin cuota"], "it failed by itself: nothing was stopped");

	// It has a process, but idu-pi failed before it said so.
	let ends = 0;
	const half = starting(async (_request, _async, control) => (control!.onSpawn!("IDU-9"), Promise.reject(new Error("disco lleno"))), async () => (ends++, "unconfirmed"));
	const left = await half.done;
	assert.deepEqual([left.ok, left.runId, left.stop, ends], [false, "IDU-9", "unconfirmed", 1]);

	const late = starting(async () => ({ runId: "IDU-9" }) as DelegateResult, async () => "finished");
	await settle();
	late.cancel();
	const finished = await late.done;
	assert.deepEqual([finished.ok, finished.stop, finished.text], [true, "finished", "terminó solo"]);
});

/** A home of idu-pi for the test alone, without any CLI: no real agent can start. */
function lonelyHome(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "poda-start-"));
	t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
	const home = join(root, "home");
	for (const dir of ["sessions", "locks", "logs", "runtime"]) mkdirSync(join(home, dir), { recursive: true });
	writeFileSync(join(home, "profiles.json"), JSON.stringify({ replaceDefaults: true, profiles: { "audit-1": { harness: "pi", provider: "x", model: "y", permissions: "read-only" } } }));
	const env: NodeJS.ProcessEnv = { ...process.env, IDU_HOME: home, HOME: root, USERPROFILE: root, IDU_SKIP_VERSION_CANARY: "1" };
	for (const key of Object.keys(env)) if (/^(idu_worker|idu_fleet|idupi_.*)$/i.test(key)) delete env[key];
	return { root, home, env };
}

test("agent control: idu-pi starts no process for a run whose start was cancelled", async (t) => {
	const { root, home, env } = lonelyHome(t);
	const code = `import { CrossCliProcessManager as M } from ${JSON.stringify(pathToFileURL(resolve("dist", "src", "process-manager.js")).href)};
const spawned = [];
const said = await M.getInstance().delegate({ task: "t", profile: "audit-1", profileExplicit: true, workingDir: ${JSON.stringify(root)} }, true, { signal: AbortSignal.abort(), onSpawn: (id) => spawned.push(id) }).then((r) => r.status, (e) => e.constructor.name + ": " + e.message);
console.log("@@" + JSON.stringify([said, spawned]));`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...env, PATH: "", Path: "" }, cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
	let out = "";
	child.stdout.on("data", (chunk: Buffer) => void (out += chunk.toString()));
	await new Promise((done) => child.once("close", done));
	assert.deepEqual(JSON.parse(out.split("@@").at(-1)!), ["RunStartCancelledError: Cancelled before it started.", []]);
	const records = readdirSync(join(home, "sessions")).filter((name) => name.startsWith("IDU-")).map((name) => JSON.parse(readFileSync(join(home, "sessions", name), "utf8")) as RunRecord);
	assert.deepEqual(records.map((record) => [record.status, record.runnerPid]), [["failed", undefined]]);
	assert.deepEqual(readdirSync(join(home, "locks")).filter((name) => name.endsWith(".lock")), []);
});

test("agent control: the runner records when its processes began, and with that a stop ends exactly those", { timeout: 60_000 }, async (t) => {
	const { root, home, env } = lonelyHome(t);
	const sessionPath = join(home, "sessions", "IDU-1.json");
	const specPath = join(home, "runtime", "IDU-1.spec.json");
	writeFileSync(specPath, JSON.stringify({ runId: "IDU-1", sessionId: "s", harness: "pi", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], workingDir: root, env: {}, logPath: join(home, "logs", "IDU-1.log"), sessionPath, pidPath: join(home, "runtime", "IDU-1.pid"), specPath }));
	const runner = spawn(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", specPath], { env, cwd: root, stdio: "ignore", windowsHide: true });
	const closed = new Promise((done) => runner.once("close", done));
	t.after(async () => (runner.kill(), await closed));
	const read = (): RunRecord | null => {
		try {
			return JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
		} catch {
			return null;
		}
	};
	for (let n = 0; n < 300 && !(read()?.pidStartedAt && read()?.runnerPidStartedAt); n++) await settle(50);
	const record = read()!;
	assert.ok(record.pid && record.runnerPid === runner.pid);
	assert.equal(parseStart(record.pidStartedAt), await processStartTime(record.pid));
	assert.equal(parseStart(record.runnerPidStartedAt), await processStartTime(record.runnerPid!));
	// As idu-pi reads it: a run whose processes are gone has failed.
	let over = false;
	void closed.then(() => (over = true));
	assert.equal(await endRun({ read: () => ({ ...record, status: over ? "failed" : "running" }) }), "stopped");
	for (const pid of [record.pid, record.runnerPid!]) assert.deepEqual(await probeProcess(pid), { state: "gone" });
});

test("agent control: a stop also ends what the tree starts while it is being stopped, and nothing else", { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-births-"));
	const bystander = sleeper(t);
	const sleep = "setTimeout(()=>{},60000)";
	// Each one starts others on its own for as long as it lives, as npm and the CLIs do when they begin; `detached` so that they outlive it.
	const born = join(dir, "born");
	mkdirSync(born);
	writeFileSync(join(dir, "tree.cjs"), `const { spawn } = require("node:child_process"); const { writeFileSync } = require("node:fs");
const left = Number(process.argv[2]);
const start = (args) => { const c = spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true }); writeFileSync(${JSON.stringify(born)} + "/" + c.pid, ""); };
if (left > 0) start([__filename, String(left - 1)]);
let n = 0; const timer = setInterval(() => { start(["-e", ${JSON.stringify(sleep)}]); if (++n === 12) clearInterval(timer); }, 60);
${sleep};`);
	const pids = (): number[] => readdirSync(born).map(Number);
	const root = spawn(process.execPath, [join(dir, "tree.cjs"), "2"], { stdio: "ignore", windowsHide: true });
	const closed = new Promise((done) => root.once("close", done));
	// The processes first: one that is left keeps the folder, and the output of the tests, open.
	t.after(async () => {
		root.kill();
		for (const pid of pids()) try { process.kill(pid); } catch { /* gone */ }
		await closed;
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	await settle(300);
	assert.equal(await killChildTreeAsync(root), true);
	await closed;
	await settle(300);
	assert.ok(pids().length > 0);
	assert.deepEqual(pids().filter((pid) => mayExist(pid)), [], `of ${pids().length} started`);
	assert.equal(bystander.alive(), true);
});

test("agent control: a run whose owner is gone without stopping it ends by itself, and one without an owner goes on", { timeout: 60_000 }, async (t) => {
	const { root, home, env } = lonelyHome(t);
	const owner = sleeper(t);
	const start = (runId: string, more: object) => {
		const [sessionPath, specPath] = [join(home, "sessions", `${runId}.json`), join(home, "runtime", `${runId}.spec.json`)];
		writeFileSync(specPath, JSON.stringify({ runId, sessionId: runId, harness: "pi", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], workingDir: root, env: {}, logPath: join(home, "logs", `${runId}.log`), sessionPath, pidPath: join(home, "runtime", `${runId}.pid`), specPath, ...more }));
		const runner = spawn(process.execPath, [resolve("dist", "src", "runner.js"), "--spec", specPath], { env, cwd: root, stdio: "ignore", windowsHide: true });
		const closed = new Promise<void>((done) => runner.once("close", () => done()));
		const read = (): RunRecord | null => {
			try {
				return JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
			} catch {
				return null;
			}
		};
		return { closed, read, end: async () => (await killChildTreeAsync(runner), await closed) };
	};
	const [owned, alone] = [start("IDU-1", { ownerPid: owner.pid }), start("IDU-2", {})];
	// Ended here and not in `t.after`: those go in order, and the first one removes the home where these work.
	try {
		for (let n = 0; n < 300 && !(owned.read()?.pid && alone.read()?.pid); n++) await settle(50);
		const [mine, other] = [owned.read()!.pid!, alone.read()!.pid!];
		assert.equal(mayExist(mine), true);
		owner.child.kill();
		await owned.closed;
		assert.equal(mayExist(mine), false, "its CLI does not go on spending");
		assert.deepEqual([owned.read()!.status, owned.read()!.error], ["failed", "The program that started this run is gone, so the run was ended."]);
		assert.equal(mayExist(other), true, "a run started from outside PODA outlives who started it");
		assert.equal(alone.read()!.status, "running");
	} finally {
		await Promise.all([owned.end(), alone.end()]);
	}
});

test("agent control: PODA's server leaves when PODA is gone, although its CLI keeps it open", { timeout: 60_000 }, async (t) => {
	let told = 0;
	const [poda, crashed] = [sleeper(t), sleeper(t)];
	const mark: NodeJS.ProcessEnv = { PODA_DO_OWNER: String(crashed.pid) };
	whenOwnerEnds(mark, () => void (told += 1), 20);
	whenOwnerEnds({}, () => assert.fail("it has no owner"), 20);
	assert.deepEqual(mark, {}, "the agents do not inherit it");
	await settle(100);
	assert.equal(told, 0);
	crashed.child.kill();
	await crashed.closed;
	await settle(200);
	assert.equal(told, 1);

	const { root, env } = lonelyHome(t);
	const own = spawn(process.execPath, [resolve("dist", "src", "poda", "terminal", "delegate-server.js")], { env: { ...env, PODA_DO_CWD: root, PODA_DO_OWNER: String(poda.pid) }, cwd: root, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const left = new Promise((done) => own.once("close", done));
	try {
		own.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
		await new Promise((done) => own.stdout.once("data", done));
		poda.child.kill();
		assert.equal(await Promise.race([left, settle(30_000)]), 0);
	} finally {
		own.kill();
		await left;
	}
});

test("agent control: a record that cannot be written costs no answer, is tried once and leaves no call waiting", async (t) => {
	const lost: unknown[] = [];
	const heard = (reason: unknown): void => void lost.push(reason);
	process.on("unhandledRejection", heard);
	t.after(() => void process.off("unhandledRejection", heard));
	const f = fleet();
	let tries = 0;
	const s = server({ ...f.options, ledger: { record: () => { tries += 1; throw new Error("disco lleno"); } } });
	s.tool(1, { need: "uno", agent: "explore-1" });
	await settle();
	f.agents[0]!.finish();
	await settle();
	assert.ok(s.answer(1), "it was answered");
	assert.deepEqual([s.answer(1)!.isError, /respuesta 1$/.test(say(s.answer(1)!)), tries], [undefined, true, 1]);
	s.tool(2, { need: "uno", agent: "explore-1" });
	await settle();
	assert.match(say(s.answer(2)!), /Already asked in this turn[\s\S]*respuesta 1$/);
	assert.equal(tries, 2, "the copy is recorded too, also once");
	f.options.port.send = () => { throw new Error("no arrancó"); };
	s.tool(3, { need: "dos", agent: "explore-2" });
	// Anything else that breaks is answered as well.
	f.options.port.resolveProfile = ({ slot }) => { if (slot === "work-1") throw new Error("flota rota"); return { canWrite: false, fleet: "x" }; };
	s.tool(4, { need: "tres", agent: "work-1" });
	await settle();
	assert.deepEqual([3, 4].map((id) => say(s.answer(id)!)), ["no arrancó", "flota rota"]);
	s.input.end();
	await s.finished;
	assert.deepEqual(lost, []);
});

test("agent control: the server leaves once, also when its input breaks without ending, tries a stop again and never waits past its limit", { timeout: 30_000 }, async () => {
	const world: { retry: PodaStopOutcome; onCancel: (agent: FakeAgent) => void } = { retry: "stopped", onCancel: (agent) => agent.finish({ ok: false, text: "?", stop: "unconfirmed" }) };
	const cut = fleet(world);
	const s = server(cut.options);
	s.tool(1, { action: "start", need: "uno", agent: "explore-1" });
	await settle();
	s.input.destroy();
	await s.finished;
	assert.deepEqual([cut.agents[0]!.cancels, cut.agents[0]!.retries], [1, 1], "closed without `end`, and the stop not confirmed was tried again");

	const both = fleet();
	const twice = server(both.options);
	twice.tool(1, { action: "start", need: "uno", agent: "explore-1" });
	await settle();
	twice.input.end();
	twice.input.destroy();
	await twice.finished;
	assert.equal(both.agents[0]!.cancels, 1);

	const hung = fleet({ onCancel: () => {} });
	const never = server({ ...hung.options, waits: { closeMs: 100 } });
	never.tool(1, { need: "uno", agent: "explore-1" });
	await settle();
	const before = Date.now();
	never.input.end();
	await never.finished;
	assert.ok(Date.now() - before < 10_000);

	// Pi's extension asks for the same end, whoever asks twice gets the one there is.
	const pi = fleet({ onCancel: () => {} });
	await pi.start("uno", "explore-1");
	const options = { ...pi.options, waits: { closeMs: 50 } };
	const first = stopAllRuns(options);
	assert.equal(stopAllRuns(options), first);
	await first;
});

test("agent control: the process of a client leaves at once, whatever its server does, and does not end one that is stopping its agents", { timeout: 60_000 }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-mcp-leave-"));
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
	const [script, mark, pidFile] = [join(dir, "server.mjs"), join(dir, "stopped"), join(dir, "pid")];
	// It ignores the end of its input until it has stopped its agents, three seconds later.
	writeFileSync(script, `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setTimeout(() => process.exit(), 30_000);
process.stdout.on("error", () => {});
process.stdin.on("data", (chunk) => { for (const line of chunk.toString().split("\\n").filter(Boolean)) { const { id } = JSON.parse(line); if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } }) + "\\n"); } });
process.stdin.on("end", () => setTimeout(() => { process.stdout.write("x\\n"); writeFileSync(${JSON.stringify(mark)}, ""); }, 8_000));`);
	const client = spawn(process.execPath, ["--input-type=module", "-e", `import { createStdioMcpClient } from ${JSON.stringify(new URL("../src/poda/terminal/mcp-client.js", import.meta.url).href)};
const client = createStdioMcpClient({ serverPath: ${JSON.stringify(script)} });
await client.listTools();
client.close();
process.stdout.write("closed");`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
	const left = new Promise<number>((done) => client.once("exit", () => done(Date.now())));
	const closedAt = await new Promise<number>((done) => client.stdout.once("data", () => done(Date.now())));
	t.after(() => {
		client.kill();
		// The server of this test, by the number that it wrote itself. It is still there: it leaves alone only after 30 seconds.
		if (existsSync(pidFile)) try { process.kill(Number(readFileSync(pidFile, "utf8"))); } catch { /* gone */ }
	});
	const took = (await Promise.race([left, settle(10_000).then(() => Number.POSITIVE_INFINITY)])) - closedAt;
	assert.ok(took < 4_000, `it left ${took} ms after it closed its client`);
	assert.equal(existsSync(mark), false, "the server was still stopping its agents");
	for (let n = 0; n < 300 && !existsSync(mark); n++) await settle(50);
	assert.equal(existsSync(mark), true, "and it was let finish");
});
