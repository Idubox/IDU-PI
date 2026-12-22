import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeToolInput, runProgress } from "../src/poda/terminal/activity.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { idupiInfoPort, podaRunTokens, type PodaInfoPort, type PodaRunInfo } from "../src/poda/terminal/info.js";
import { podaTextWidth, renderPodaTerminal, newPodaLayout, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";
import { newClaudeStreamState, readClaudeStreamLine } from "../src/poda/terminal/orchestrator.js";
import { discoverRegisteredProviders, readProviderQuotaReadings, type ProviderQuotaReading } from "../src/provider-quota.js";
import { extractUsage } from "../src/usage.js";

const NOW_ISO = "2026-12-22T12:00:00.000Z";
const plain = (lines: readonly string[]): string => lines.join("\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz123456";

const RUN = (change: Partial<PodaRunInfo> = {}): PodaRunInfo => ({
	runId: "IDU-20261222120000-work-1-abcd",
	slot: "work-1",
	harness: "opencode",
	model: "open-design-4be6/deepseek-v4.1-flash",
	status: "running",
	startedAt: new Date(Date.now() - 60_000).toISOString(),
	turnId: null,
	bytes: 1200,
	costUsd: null,
	tokens: { input: 100, output: 20, cached: 0 },
	pids: [],
	lastActivityAt: Date.now() - 2_000,
	...change,
});

const AGENTS = [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }];

function conversationHarness() {
	const calls = { agentSend: 0, orchestratorSend: 0, insightAsk: 0, runOutput: new Map<string, number>() };
	let runs: PodaRunInfo[] = [];
	let output: (runId: string) => { status: string; text: string; activity?: readonly string[]; progress?: string | null } = () => ({ status: "running", text: "", activity: [], progress: null });
	const notices: string[] = [];
	const info: PodaInfoPort = {
		status: async () => [],
		sessions: () => [],
		quota: async () => [],
		runs: () => runs,
		runOutput: (runId) => {
			calls.runOutput.set(runId, (calls.runOutput.get(runId) ?? 0) + 1);
			return output(runId);
		},
		stopRuns: async () => [],
		changes: async () => [],
		diff: async () => "",
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
	};
	let chat!: PodaChatState;
	const conversation = new PodaConversation(
		{
			chat: () => chat,
			setChat: (change) => void (chat = { ...chat, ...change }),
			notify: (text) => void notices.push(text),
			openMissions: () => {},
			openKeys: () => {},
			quit: () => {},
		},
		{
			info,
			workingDir: "C:/proyecto",
			branch: null,
			isSecret: () => false,
			guardOk: () => true,
			agents: {
				list: () => AGENTS,
				send: () => {
					calls.agentSend += 1;
					return { cancel: () => {}, done: new Promise(() => {}) };
				},
			} as never,
			orchestrator: {
				clis: () => [{ name: "claude", available: true, clean: true }],
				send: () => {
					calls.orchestratorSend += 1;
					return { cancel: () => {}, done: new Promise(() => {}) };
				},
			} as never,
			insight: {
				ask: () => {
					calls.insightAsk += 1;
					return { cancel: () => {}, done: new Promise(() => {}) };
				},
			},
		},
	);
	chat = conversation.initialChat();
	return {
		conversation,
		calls,
		notices,
		chat: () => chat,
		setChat: (change: Partial<PodaChatState>) => void (chat = { ...chat, ...change }),
		setRuns: (next: PodaRunInfo[]) => void (runs = next),
		setOutput: (next: typeof output) => void (output = next),
		poll: (now: number, force = true) => conversation.poll(now, force),
	};
}

const terminalState = (chat: PodaChatState, nowMs: number): PodaTerminalState => ({
	chat,
	screen: { name: "chat" },
	tab: "real",
	selected: 0,
	recorded: [],
	prepared: [],
	keys: [],
	view: null,
	live: null,
	technical: false,
	scroll: 0,
	notice: null,
	nowMs,
});

test("progress: each CLI format gives its public visible progress, never thoughts, signatures, secrets or JSON", () => {
	const cases: readonly [string, string, string][] = [
		["claude", JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "pensamiento privado", signature: "firma-secreta" }, { type: "text", text: "Reviso pruebas" }] } }), "Reviso pruebas"],
		["commandcode", JSON.stringify({ type: "event", event: { type: "message_end", content: [{ type: "thinking", thinking: "pensamiento privado" }, { type: "text", text: "Reviso pruebas" }] } }), "Reviso pruebas"],
		["pi", JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "pensamiento privado" }, { type: "text", text: "Reviso pruebas" }] } }), "Reviso pruebas"],
		["kimi", JSON.stringify({ role: "assistant", content: [{ type: "thinking", thinking: "pensamiento privado" }, { type: "text", text: "Reviso pruebas" }] }), "Reviso pruebas"],
		["opencode", JSON.stringify({ type: "text", part: { type: "text", text: "Reviso pruebas" } }), "Reviso pruebas"],
		["codex", JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Reviso pruebas" } }), "Reviso pruebas"],
	];
	for (const [name, log, expected] of cases) assert.equal(runProgress(log), expected, name);
	for (const log of [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "thinking", thinking: "pensamiento privado", signature: "firma-secreta" }] } }),
		JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "resultado de herramienta" }] } }),
		JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: JSON.stringify({ raw: "json" }) }] } }),
		JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "```ts\nconst x = 1;\n```" }] } }),
		JSON.stringify({ type: "assistant", message: { role: "user", content: [{ type: "text", text: "oculto" }] } }),
		JSON.stringify({ type: "event", event: { type: "message_end", role: "user", content: [{ type: "text", text: "oculto" }] } }),
	]) {
		assert.equal(runProgress(log), null, `not progress: ${log}`);
	}
	assert.equal(runProgress(JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Reviso pruebas" }] } })), "Reviso pruebas");
	assert.equal(runProgress(JSON.stringify({ type: "event", event: { type: "message_end", role: "assistant", content: [{ type: "text", text: "Reviso pruebas" }] } })), "Reviso pruebas");
	const withSecret = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `usa ${SECRET}` }] } });
	const hidden = runProgress(withSecret);
	assert.ok(hidden);
	assert.doesNotMatch(hidden, /abcdefghijklmnopqrstuvwxyz123456/);
	assert.doesNotMatch(hidden, /firma-secreta|pensamiento privado/);
	const last = [cases[0]![1], JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Último avance" }] } })].join("\n");
	assert.equal(runProgress(last), "Último avance");
});

test("progress: to-do lists give the real count and current item without inventing percentages", () => {
	const todos = [
		{ content: "leer", status: "completed" },
		{ content: "revisar", status: "completed" },
		{ content: "escribir pruebas", status: "in_progress" },
		{ content: "correr", status: "pending" },
		{ content: "cerrar", status: "pending" },
	];
	const claude = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos } }] } });
	assert.equal(runProgress(claude), "plan 2/5: escribir pruebas");
	const opencode = JSON.stringify({ type: "tool_use", part: { tool: "todowrite", state: { input: { todos } } } });
	assert.equal(runProgress(opencode), "plan 2/5: escribir pruebas");
	const codex = JSON.stringify({
		type: "item.completed",
		item: {
			type: "todo_list",
			items: [
				{ text: "leer", completed: true },
				{ text: "revisar", completed: true },
				{ text: "escribir pruebas", completed: false },
				{ text: "correr", completed: false },
				{ text: "cerrar", completed: false },
			],
		},
	});
	assert.equal(runProgress(codex), "plan 2/5: escribir pruebas");
	assert.doesNotMatch(runProgress(codex) ?? "", /%/);
	assert.equal(runProgress(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Voy a revisar el archivo" }] } })), "Voy a revisar el archivo");
});

test("orchestrator tool lines: readable descriptions and arrays of objects never print as JSON", () => {
	assert.equal(describeToolInput({ agent: "work-1", need: "revisa el archivo" }), "work-1: revisa el archivo");
	assert.equal(describeToolInput({ look: "src/x.ts" }), "look src/x.ts");
	assert.equal(describeToolInput({ action: "wait", run: "work-1-ab12" }), "wait work-1-ab12");
	assert.equal(describeToolInput({ files: [{ path: "src/a.ts" }, { path: "src/b.ts" }] }), "src/a.ts src/b.ts");
	assert.doesNotMatch(describeToolInput({ files: [{ path: "src/a.ts" }] }), /[{}]/);
	const state = newClaudeStreamState();
	const line = (input: unknown) =>
		readClaudeStreamLine(state, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__idu-pi__idu_do", input }] } }));
	assert.equal(line({ agent: "work-1", need: "revisa el archivo" }), "idu_do work-1: revisa el archivo");
	assert.equal(line({ look: "src/x.ts" }), "idu_do look src/x.ts");
	assert.equal(line({ action: "wait", run: "work-1-ab12" }), "idu_do wait work-1-ab12");
});

test("progress: showing progress starts nothing with counting fake ports, even after many polls", () => {
	const h = conversationHarness();
	const t0 = Date.parse(NOW_ISO);
	h.setChat({ pending: { slot: "claude", startedAt: t0 - 10_000, bytes: 0 } });
	h.setRuns([RUN({ startedAt: new Date(t0 - 60_000).toISOString(), lastActivityAt: t0 - 2_000 })]);
	h.setOutput(() => ({ status: "running", text: "", activity: ["→ read: src/a.ts"], progress: "escribiendo pruebas" }));
	for (let index = 0; index < 20; index += 1) h.poll(t0 + index * 2_000);
	assert.equal(h.calls.agentSend, 0, "no agent was asked to start");
	assert.equal(h.calls.orchestratorSend, 0, "no orchestrator was asked to start");
	assert.equal(h.calls.insightAsk, 0, "no insight call was made");
	assert.equal(h.chat().progress?.advance, "escribiendo pruebas");
	assert.equal(h.chat().entries.length, 1, "only the welcome entry");
});

test("progress: token figures and cost of runs stay identical after polling, and usage readers are untouched", () => {
	const h = conversationHarness();
	const t0 = Date.parse(NOW_ISO);
	const finished = RUN({ runId: "finished-1", status: "completed", tokens: { input: 1000, output: 200, cached: 50 }, costUsd: 0.25, lastActivityAt: null });
	const running = RUN({ runId: "running-1", tokens: { input: 10, output: 5, cached: 0 }, costUsd: null });
	h.setRuns([finished, running]);
	h.setOutput(() => ({ status: "running", text: "listo", activity: ["→ read: src/a.ts"], progress: "revisando" }));
	for (let index = 0; index < 10; index += 1) h.poll(t0 + index * 2_000);
	assert.deepEqual(h.chat().runs.map((run) => ({ id: run.runId, tokens: run.tokens, costUsd: run.costUsd })), [
		{ id: "finished-1", tokens: finished.tokens, costUsd: 0.25 },
		{ id: "running-1", tokens: running.tokens, costUsd: null },
	]);
	assert.equal(h.chat().cost, 0.25, "the cost is added once, not at every poll");
	const log = [
		JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos: [{ content: "a", status: "in_progress" }] } }, { type: "text", text: "reviso" }], usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 7 } } }),
		JSON.stringify({ type: "result", subtype: "success", result: "hecho", session_id: "s", usage: { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 4, output_tokens: 7 }, total_cost_usd: 0.125 }),
	].join("\n");
	const usageBefore = extractUsage(log, "claude");
	const tokensBefore = podaRunTokens("claude", usageBefore);
	runProgress(log);
	const usageAfter = extractUsage(log, "claude");
	assert.deepEqual(usageAfter, usageBefore);
	assert.deepEqual(podaRunTokens("claude", usageAfter), tokensBefore);
	assert.ok(tokensBefore);
	assert.equal(usageBefore?.reportedCostUsd, 0.125);
});

test("progress: the same log keeps one advance with a fixed time; a new advance moves it and nothing is added to the conversation", () => {
	const h = conversationHarness();
	const t0 = Date.parse(NOW_ISO);
	h.setChat({ pending: { slot: "claude", startedAt: t0 - 10_000, bytes: 0 } });
	h.setRuns([RUN({ startedAt: new Date(t0 - 60_000).toISOString(), lastActivityAt: t0 - 1_000 })]);
	let progressText = "primer avance";
	h.setOutput(() => ({ status: "running", text: "", activity: [], progress: progressText }));
	const entriesBefore = h.chat().entries.length;
	h.poll(t0);
	assert.equal(h.chat().progress?.advance, "primer avance");
	assert.equal(h.chat().progress?.advanceAt, t0);
	for (const offset of [2_000, 4_000, 6_000, 8_000]) {
		h.poll(t0 + offset);
		assert.equal(h.chat().progress?.advance, "primer avance");
		assert.equal(h.chat().progress?.advanceAt, t0, "same text does not move its time");
	}
	assert.equal(h.chat().entries.length, entriesBefore, "no conversation entry was added");
	progressText = "segundo avance";
	h.poll(t0 + 10_000);
	assert.equal(h.chat().progress?.advance, "segundo avance");
	assert.equal(h.chat().progress?.advanceAt, t0 + 10_000, "a new advance moves its time");
	assert.equal(h.chat().entries.length, entriesBefore, "still no conversation entry was added");
});

test("progress: without progress events the row only shows the observable activity", () => {
	const h = conversationHarness();
	const now = Date.parse(NOW_ISO);
	const base = h.chat();
	const withoutAdvance = terminalState(
		{
			...base,
			fresh: false,
			progress: { kind: "agent", slot: "work-1", startedAt: now - 120_000, action: "read: src/a.ts", lastActivityAt: now - 3_000, more: 1 },
		},
		now,
	);
	const frame = plain(renderPodaTerminal(withoutAdvance, { width: 120, height: 30 }));
	assert.match(frame, /● work-1 \+1\s+2 min 0 s · read: src\/a\.ts · hace 3 s/);
	assert.doesNotMatch(frame, /avance:/);
	const withAdvance = terminalState(
		{
			...base,
			fresh: false,
			progress: { kind: "agent", slot: "work-1", startedAt: now - 250_000, action: "read: src/a.ts", lastActivityAt: now - 3_000, advance: "escribiendo pruebas", advanceAt: now - 40_000, more: 1 },
		},
		now,
	);
	const advanced = plain(renderPodaTerminal(withAdvance, { width: 120, height: 30 }));
	assert.match(advanced, /● work-1 \+1\s+4 min 10 s · avance: escribiendo pruebas \(hace 40 s\) · actividad hace 3 s/);
});

test("progress: narrow widths name what the advance age belongs to and never exceed the row width", () => {
	const h = conversationHarness();
	const now = Date.parse(NOW_ISO);
	const base = h.chat();
	const state = terminalState(
		{
			...base,
			fresh: false,
			progress: { kind: "agent", slot: "work-1", startedAt: now - 250_000, action: "read: src/a.ts", lastActivityAt: now - 3_000, advance: "escribiendo pruebas", advanceAt: now - 40_000, more: 1 },
		},
		now,
	);
	for (const width of [60, 61, 64, 65, 66, 68, 80, 120]) {
		const lines = renderPodaTerminal(state, { width, height: 30 });
		for (const line of lines) {
			assert.ok(podaTextWidth(plain([line])) <= width, `row wider than ${width}: ${JSON.stringify(plain([line]))}`);
		}
		const frame = plain(lines);
		if (width === 66) assert.match(frame, /● work-1 \+1\s+4 min 10 s · avance hace 40 s · actividad hace 3 s/);
		if (width === 60) assert.match(frame, /● work-1 \+1\s+4 min 10 s · actividad hace 3 s/);
	}
});

test("progress: a finished run keeps a bounded summary and its log is read only once", () => {
	const h = conversationHarness();
	const t0 = Date.parse(NOW_ISO);
	const finished = RUN({ runId: "finished-summary", status: "completed", lastActivityAt: null });
	h.setRuns([finished]);
	h.setOutput(() => ({ status: "completed", text: `\n  \nPrimera línea útil con ${SECRET}\nsegunda línea`, activity: [], progress: null }));
	for (let index = 0; index < 6; index += 1) h.poll(t0 + index * 2_000);
	assert.equal(h.calls.runOutput.get("finished-summary"), 1, "the finished run's log was read once");
	h.conversation.press("a", { name: "a", meta: true });
	const picker = h.chat().picker;
	assert.equal(picker?.kind, "runs");
	const detail = picker?.items.find((item) => item.id === "finished-summary")?.detail ?? "";
	assert.match(detail, /opencode · .* · completed · Primera línea útil/);
	assert.doesNotMatch(detail, /abcdefghijklmnopqrstuvwxyz123456/);
	assert.ok(detail.length < 260, "the summary is bounded");
});

test("progress: a working run's advance appears in the runs picker and in its viewer", () => {
	const h = conversationHarness();
	const t0 = Date.parse(NOW_ISO);
	const working = RUN({ runId: "working-view", status: "running", startedAt: new Date(t0 - 250_000).toISOString(), lastActivityAt: t0 - 3_000 });
	h.setRuns([working]);
	h.setOutput(() => ({ status: "running", text: "respuesta en curso", activity: ["→ read: src/a.ts"], progress: "escribiendo pruebas" }));
	h.poll(t0);
	h.conversation.press("a", { name: "a", meta: true });
	const detail = h.chat().picker?.items.find((item) => item.id === "working-view")?.detail ?? "";
	assert.match(detail, /running · escribiendo pruebas$/);
	h.conversation.press("\r", { name: "return" });
	h.poll(t0 + 1_000);
	const viewer = h.chat().viewer;
	assert.equal(viewer?.runId, "working-view");
	const lines = viewer?.lines.join("\n") ?? "";
	assert.match(lines, /Estado: running/);
	assert.match(lines, /Último avance: escribiendo pruebas \(hace \d+ s\)/);
	assert.match(lines, /Última actividad: hace \d+ s/);
	assert.match(lines, /Tiempo total: 4 min \d+ s/);
	assert.match(lines, /Lo que hizo \(lo último\):[\s\S]*→ read: src\/a\.ts/);
	assert.match(lines, /respuesta en curso/);
});

test("quotas: 12 changed files, 3 CLI accounts and 4 providers keep the provider rows visible at 150x40", () => {
	const h = conversationHarness();
	const now = Date.parse(NOW_ISO);
	const base = h.chat();
	const changes = Array.from({ length: 12 }, (_, index) => ({ status: "M", path: `src/archivo-${index}.ts`, added: index, removed: 0 }));
	const providerQuotas = [
		{ label: "OpenAI (codex)", detail: "5h 80% · sem 50%", tone: "good" as const },
		{ label: "Claude", detail: "5h 70%", tone: "good" as const },
		{ label: "Antigravity", detail: "sem 60%", tone: "good" as const },
		{ label: "Command Code", detail: "5h 100% · sem 98%", tone: "good" as const },
		{ label: "OpenRouter", detail: "gratis 100% · $0.00/m", tone: "good" as const },
		{ label: "OpenCode Go", detail: "5h 90% · sem 80%", tone: "good" as const },
		{ label: "Vercel AI", detail: "$12.50", tone: "good" as const },
	];
	const state = terminalState({ ...base, fresh: false, inspector: { ...base.inspector, visible: true, changesOpen: true }, changes, providerQuotas }, now);
	const rendered = plain(renderPodaTerminal(state, { width: 150, height: 40 }));
	for (const label of ["Command Code", "OpenRouter", "OpenCode Go", "Vercel AI"]) assert.match(rendered, new RegExp(`● ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), label);
	assert.match(rendered, /… \+\d+ más \(\/cambios\)/);
});

test("quotas: at a low height the overflow line appears instead of cutting silently, and hits stay aligned", () => {
	const h = conversationHarness();
	const now = Date.parse(NOW_ISO);
	const base = h.chat();
	const changes = Array.from({ length: 12 }, (_, index) => ({ status: "M", path: `src/archivo-${index}.ts`, added: index, removed: 0 }));
	const providerQuotas = [
		{ label: "OpenAI (codex)", detail: "5h 80%", tone: "good" as const },
		{ label: "Claude", detail: "5h 70%", tone: "good" as const },
		{ label: "Antigravity", detail: "sem 60%", tone: "good" as const },
		{ label: "Command Code", detail: "5h 100%", tone: "good" as const },
		{ label: "OpenRouter", detail: "gratis 100%", tone: "good" as const },
		{ label: "OpenCode Go", detail: "5h 90%", tone: "good" as const },
		{ label: "Vercel AI", detail: "$12.50", tone: "good" as const },
	];
	const state = terminalState({ ...base, fresh: false, inspector: { ...base.inspector, visible: true, changesOpen: true }, changes, providerQuotas }, now);
	const layout = newPodaLayout();
	const frame = renderPodaTerminal(state, { width: 150, height: 26 }, layout);
	const rendered = plain(frame);
	assert.match(rendered, /… \+\d+ \(\/cuota\)/);
	for (const hit of layout.hits) {
		if (hit.action.kind === "fold") assert.match(plain([frame[hit.row]!]), /CAMBIOS/);
		if (hit.action.kind === "change") assert.ok(plain([frame[hit.row]!]).includes(hit.action.path), "the change hit points at its row");
	}
	// Working rows shrink to keep the quota overflow line and their own overflow notice at a low height.
	const fiveWorking = Array.from({ length: 5 }, (_, index) => RUN({ runId: `IDU-2026122212000${index}-work-${index + 1}-abcd`, slot: `work-${index + 1}`, status: "running" }));
	const busyState = terminalState({ ...base, fresh: false, inspector: { ...base.inspector, visible: true, changesOpen: true }, changes, providerQuotas, runs: fiveWorking }, now);
	const busyLayout = newPodaLayout();
	const busyFrame = renderPodaTerminal(busyState, { width: 150, height: 26 }, busyLayout);
	const busyRendered = plain(busyFrame);
	assert.match(busyRendered, /TRABAJANDO  5/);
	assert.match(busyRendered, /… \+3 \(Alt\+A\)/);
	assert.match(busyRendered, /… \+7 \(\/cuota\)/);
	const runHits = busyLayout.hits.filter((hit) => hit.action.kind === "run");
	assert.equal(runHits.length, 2);
	for (const hit of runHits) {
		const action = hit.action;
		if (action.kind === "run") {
			const slot = fiveWorking.find((run) => run.runId === action.runId)!.slot;
			assert.ok(plain([busyFrame[hit.row]!]).includes(slot), "the run hit points at its row");
		}
	}
	// A height that leaves room for some changes shows the changes overflow and still keeps every hit aligned.
	const tallerLayout = newPodaLayout();
	const tallerFrame = renderPodaTerminal(state, { width: 150, height: 34 }, tallerLayout);
	const taller = plain(tallerFrame);
	assert.match(taller, /… \+\d+ más \(\/cambios\)/);
	assert.match(taller, /Vercel AI/);
	const changeHits = tallerLayout.hits.filter((hit) => hit.action.kind === "change");
	assert.ok(changeHits.length > 0);
	for (const hit of changeHits) {
		if (hit.action.kind === "change") assert.ok(plain([tallerFrame[hit.row]!]).includes(hit.action.path));
	}
});

test("quotas: a network failure still shows the provider with a short reason and warn tone", async () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-quota-net-"));
	try {
		const reading: ProviderQuotaReading = {
			provider: "openrouter",
			label: "OpenRouter",
			source: "opencode-auth",
			billingModel: null,
			windows: [],
			balance: null,
			spend: null,
			capturedAt: NOW_ISO,
			stale: false,
			unknownReason: "falló la consulta de red",
		};
		const port = idupiInfoPort({ home: dir, readProviderQuotas: async () => [reading] });
		const rows = await port.providerQuotas!();
		const row = rows.find((candidate) => candidate.label === "OpenRouter");
		assert.ok(row, "the provider with a live reader is not dropped in silence");
		assert.equal(row.tone, "warn");
		assert.match(row.detail, /sin lectura ahora/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quotas: open-design-<hash> becomes OpenDesign, keeps the candidate with a base URL, and says when none has one", async () => {
	const dir = mkdtempSync(join(tmpdir(), "poda-quota-od-"));
	try {
		const opencodeDir = join(dir, ".local", "share", "opencode");
		mkdirSync(opencodeDir, { recursive: true });
		writeFileSync(join(opencodeDir, "auth.json"), JSON.stringify({ "open-design-4be6": { type: "api", key: "auth-open-design-key-12345" } }));
		const discovered = discoverRegisteredProviders({ homeDir: dir, xdgDataHome: join(dir, ".local", "share"), xdgConfigHome: join(dir, ".config") });
		const od = discovered.find((candidate) => candidate.provider === "opendesign");
		assert.ok(od);
		assert.equal(od.label, "OpenDesign");
		assert.equal(od.hasLiveReader, true);
		const readings = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath: join(dir, "cache.json"),
			fresh: true,
			now: Date.parse(NOW_ISO),
			fetchImpl: async () => {
				throw new Error("there is no base URL to call");
			},
		});
		const withoutBase = readings.find((candidate) => candidate.provider === "opendesign");
		assert.ok(withoutBase, "the row does not vanish");
		assert.equal(withoutBase.label, "OpenDesign");
		assert.match(withoutBase.unknownReason ?? "", /URL base/i);
		const port = idupiInfoPort({ home: dir, readProviderQuotas: async () => readings });
		const rows = await port.providerQuotas!();
		const row = rows.find((candidate) => candidate.label === "OpenDesign");
		assert.ok(row, "the sidebar shows the OpenDesign row");
		assert.equal(row.tone, "warn");
		assert.match(row.detail, /URL base/i);

		// A configured base URL wins over an auth entry that has none.
		const configDir = join(dir, ".config", "opencode");
		mkdirSync(configDir, { recursive: true });
		writeFileSync(
			join(configDir, "opencode.json"),
			JSON.stringify({ provider: { "open-design-4be6": { options: { baseURL: "https://open-design.example/v1", apiKey: "config-open-design-key-12345" } } } }),
		);
		const calls: string[] = [];
		const withBase = await readProviderQuotaReadings({
			homeDir: dir,
			xdgDataHome: join(dir, ".local", "share"),
			xdgConfigHome: join(dir, ".config"),
			cachePath: join(dir, "cache2.json"),
			fresh: true,
			now: Date.parse(NOW_ISO),
			fetchImpl: async (url, init) => {
				const headers = (init?.headers as Record<string, string>) ?? {};
				calls.push(`${String(url)}|${headers.Authorization ?? ""}`);
				return new Response(JSON.stringify({ data: [] }), { status: 200 });
			},
		});
		const live = withBase.find((candidate) => candidate.provider === "opendesign");
		assert.ok(live);
		assert.equal(live.label, "OpenDesign");
		assert.equal(live.unknownReason, null);
		assert.equal(calls.length, 1);
		assert.match(calls[0]!, /^https:\/\/open-design\.example\/v1\/models\|Bearer config-open-design-key-12345$/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
