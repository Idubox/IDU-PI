import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { IDU_LOGS_DIR, IDU_SESSIONS_DIR } from "../src/config-defaults.js";
import { PodaTerminalApp, type PodaTerminalDeps } from "../src/poda/terminal/app.js";
import { PodaConversation, type PodaConversationDeps, type PodaConversationHost } from "../src/poda/terminal/conversation.js";
import { idupiInfoPort, type PodaInfoPort } from "../src/poda/terminal/info.js";
import { newPodaLayout, renderPodaTerminal, type PodaChatEntry, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";

const NOW = Date.parse("2026-12-23T10:00:00Z");
const AT = "2026-12-23T09:59:00Z";
const SIZE = { width: 120, height: 90 };

const stateWith = (entries: readonly PodaChatEntry[], chat: Partial<PodaChatState> = {}): PodaTerminalState => ({
	chat: {
		entries,
		selection: null,
		recap: null,
		suggestion: null,
		insights: false,
		fresh: false,
		splashAt: 0,
		inspector: { visible: true, fleetOpen: false, changesOpen: false, scroll: 0 },
		runs: [],
		changes: [],
		changesStale: false,
		cost: 0,
		viewer: null,
		editor: { text: "hola mundo", cursor: 10 },
		agent: null,
		agents: [],
		clean: true,
		orchestrator: { cli: "claude", model: "claude-sonnet-4", effort: "high", profile: "principal" },
		secretInput: false,
		clis: [{ name: "claude", available: true, clean: true }],
		picker: null,
		menu: null,
		context: 1200,
		contextLimit: null,
		contextModel: null,
		cacheTokens: null,
		workspace: { dir: "C:/work/project", branch: "main" },
		pending: null,
		progress: null,
		scroll: 0,
		scrollBase: null,
		openCalls: [],
		...chat,
	},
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
	nowMs: NOW,
});

const allKinds = (): PodaChatEntry[] => [
	{ kind: "user", who: "Tú", at: AT, text: "Revisa src/a.ts y dime qué falla en la función principal." },
	{ kind: "user", who: "Tú", at: AT, text: "Mensaje apartado para el próximo paso.", held: { id: "h1", state: "pending" } },
	{ kind: "agent", who: "Claude", at: AT, text: "## Plan\n\nUso **negrita** y `inline`.\n\n```ts\nconst total = 2;\nconsole.log(total);\n```\n\n- uno\n- dos" },
	{ kind: "system", who: "", at: AT, text: "Metadatos: 3 archivos, 120 tokens" },
	{ kind: "user", who: "Tú", at: AT, text: "Otro mensaje, ya entregado.", held: { id: "h2", state: "sent" } },
	{ kind: "tool", who: "PODA", at: AT, text: "· piensa: voy a leer el módulo", turnId: "t1" },
	{ kind: "tool", who: "PODA", at: AT, text: "→ idu_do: edit src/a.ts", turnId: "t1" },
	{ kind: "tool", who: "PODA", at: AT, text: "→ idu_do: test", turnId: "t1" },
	{ kind: "error", who: "PODA", at: AT, text: "Error: no se pudo leer el registro temporal." },
	{ kind: "system", who: "PODA", at: AT, text: "Aviso del sistema: el agente terminó su paso y sigue el siguiente." },
	{ kind: "tool", who: "PODA", at: AT, text: "· piensa: segundo grupo", turnId: "t2" },
	{ kind: "tool", who: "PODA", at: AT, text: "→ idu_do: look", turnId: "t2" },
];

function drawBoth(state: PodaTerminalState, layout: ReturnType<typeof newPodaLayout>, size = SIZE, label = ""): void {
	const frame = renderPodaTerminal(state, size, layout);
	const fresh = structuredClone(state);
	const freshLayout = newPodaLayout();
	const freshFrame = renderPodaTerminal(fresh, size, freshLayout);
	assert.deepEqual(frame, freshFrame, `${label}: frame`);
	assert.deepEqual(layout.panes, freshLayout.panes, `${label}: panes`);
	assert.deepEqual(layout.hits, freshLayout.hits, `${label}: hits`);
}

test("PODA terminal speed: the rows kept for each entry match drawing new copies, after scroll, width and changes", () => {
	let state = stateWith(allKinds(), { openCalls: ["t2#0"] });
	const layout = newPodaLayout();
	drawBoth(state, layout, SIZE, "first");
	drawBoth(state, layout, SIZE, "second");

	state = { ...state, chat: { ...state.chat, scroll: 12 } };
	drawBoth(state, layout, SIZE, "scroll");
	state = { ...state, chat: { ...state.chat, scroll: 0 } };

	drawBoth(state, layout, { width: 90, height: 70 }, "narrow");
	drawBoth(state, layout, SIZE, "wide again");

	// A group that grows: another call of the same turn, right after the group it belongs to.
	const grown = [...state.chat.entries];
	const groupEnd = grown.findIndex((entry) => entry.kind === "tool" && entry.turnId === "t1" && entry.text.includes("test")) + 1;
	grown.splice(groupEnd, 0, { kind: "tool", who: "PODA", at: AT, text: "→ idu_do: read src/a.ts", turnId: "t1" });
	state = { ...state, chat: { ...state.chat, entries: grown } };
	drawBoth(state, layout, SIZE, "group grows");

	// Adding an entry.
	state = { ...state, chat: { ...state.chat, entries: [...state.chat.entries, { kind: "agent", who: "Claude", at: AT, text: "Listo: **corregido** y probado." }] } };
	drawBoth(state, layout, SIZE, "added");

	// Replacing one entry of every visible kind, including the note a closed group shows last while its last entry stays the same.
	const replaced = state.chat.entries.map((entry) => {
		if (entry.kind === "user" && !entry.held) return { ...entry, text: "Texto reemplazado del usuario." };
		if (entry.kind === "agent" && entry.who === "Claude" && entry.text.startsWith("##")) return { ...entry, text: "## Otro plan\n\n```ts\nconst otro = 3;\n```" };
		if (entry.kind === "error") return { ...entry, text: "Otro error distinto." };
		if (entry.kind === "system" && entry.who === "PODA") return { ...entry, text: "Otro aviso del sistema." };
		if (entry.kind === "tool" && entry.text === "· piensa: voy a leer el módulo") return { ...entry, text: "· piensa: otra nota del mismo grupo" };
		return entry;
	});
	state = { ...state, chat: { ...state.chat, entries: replaced } };
	drawBoth(state, layout, SIZE, "replaced");

	// Replacing a call in the middle of an open group whose last call did not change.
	state = { ...state, chat: { ...state.chat, openCalls: ["t1#0"] } };
	drawBoth(state, layout, SIZE, "open before replacing");
	const replacedOpen = state.chat.entries.map((entry) =>
		entry.kind === "tool" && entry.text === "→ idu_do: edit src/a.ts" ? { ...entry, text: "→ idu_do: edit src/b.ts" } : entry,
	);
	state = { ...state, chat: { ...state.chat, entries: replacedOpen } };
	drawBoth(state, layout, SIZE, "open replaced");

	// Opening and closing a group changes what is drawn at the same width.
	state = { ...state, chat: { ...state.chat, openCalls: [] } };
	drawBoth(state, layout, SIZE, "closed");
	state = { ...state, chat: { ...state.chat, openCalls: ["t1#0"] } };
	drawBoth(state, layout, SIZE, "other open");
});

test("PODA terminal speed: a long turn does not keep in memory every size its group of calls had", () => {
	setFlagsFromString("--expose-gc");
	const gc = runInNewContext("gc") as () => void;
	const heap = (): number => {
		gc();
		return process.memoryUsage().heapUsed / 1024 / 1024;
	};
	const layout = newPodaLayout();
	let entries: PodaChatEntry[] = [];
	const grow = (until: number): number => {
		while (entries.length < until) {
			entries = [...entries, { kind: "tool", who: "PODA", at: AT, text: `→ idu_do: look src/file-${entries.length}.ts`, turnId: "t1" }];
			renderPodaTerminal(stateWith(entries, { openCalls: ["t1#0"] }), SIZE, layout);
		}
		return heap();
	};
	// The first calls also pay for what is loaded once.
	const start = grow(100);
	const end = grow(700);
	assert.ok(end - start < 25, `600 more calls kept ${(end - start).toFixed(1)} MB`);
	assert.equal(entries.length, 700);
});

test("PODA terminal speed: the mouse reads the layout of the state it has now, not the last one drawn", () => {
	let draws = 0;
	const info: PodaInfoPort = {
		status: async () => [],
		sessions: () => [],
		quota: async () => [],
		runs: () => [],
		runOutput: () => ({ status: "completed", text: "" }),
		stopRuns: async () => [],
		changes: async () => [],
		diff: async () => "",
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
	};
	const app = new PodaTerminalApp({
		keys: { list: () => [], register: () => {}, remove: () => false, reveal: () => null },
		load: () => ({ recorded: [], prepared: [] }),
		prepareRehearsal: (() => {
			throw new Error("no");
		}) as never,
		authorize: (async () => {
			throw new Error("no");
		}) as never,
		follow: (() => {
			throw new Error("no");
		}) as never,
		agents: { list: () => [] } as never,
		orchestrator: { clis: () => [{ name: "claude", available: true, clean: true }] } as never,
		info,
		branch: null,
		workingDir: "C:/work/project",
		draw: () => {
			draws += 1;
		},
		quit: () => {},
		deferStartup: true,
	} satisfies PodaTerminalDeps);

	app.frame({ width: 120, height: 40 });
	assert.equal(app.layout.hits.some((hit) => hit.action.kind === "calls"), false, "nothing to unfold in the first state");

	const entries: PodaChatEntry[] = [
		{ kind: "tool", who: "PODA", at: AT, text: "→ idu_do: edit src/a.ts", turnId: "t1" },
		{ kind: "tool", who: "PODA", at: AT, text: "→ idu_do: test", turnId: "t1" },
	];
	const next = { ...app.state, chat: { ...app.state.chat, entries, fresh: false, splashAt: 0 } };
	const probe = newPodaLayout();
	renderPodaTerminal(next, { width: 120, height: 40 }, probe);
	const header = probe.hits.find((hit) => hit.action.kind === "calls");
	assert.ok(header, "the new state has a call group header");
	// The state changes after the last frame; no new frame is drawn before the click.
	app.state = next;
	app.mouse({ kind: "press", row: header.row, col: header.col + 1, button: 0, shift: false });
	assert.deepEqual(app.state.chat.openCalls, ["t1#0"], "the click used the rows of the present state");
	assert.ok(draws > 0);
});

function sessionName(at: Date, slot = "work-1"): string {
	const two = (value: number): string => String(value).padStart(2, "0");
	return `IDU-${at.getUTCFullYear()}${two(at.getUTCMonth() + 1)}${two(at.getUTCDate())}${two(at.getUTCHours())}${two(at.getUTCMinutes())}${two(at.getUTCSeconds())}-${slot}-${randomBytes(3).toString("hex")}`;
}

function record(name: string, parentOrchestrator: string, status: string, bytes: number) {
	return {
		runId: name,
		sessionId: `sess-${name}`,
		request: { task: "prueba", profile: "work-1", parentOrchestrator },
		profile: { harness: "opencode", model: "modelo-x" },
		command: "fake",
		args: [],
		status,
		exitCode: status === "running" ? null : 0,
		startedAt: new Date().toISOString(),
		completedAt: status === "running" ? undefined : new Date().toISOString(),
		logPath: join(IDU_LOGS_DIR, `${name}.log`),
		bytesEmitted: bytes,
	};
}

test("PODA terminal speed: runs of this screen are cached, changed ended ones are read again, other screens do not appear, and a run shows its end", (t: TestContext) => {
	const created: string[] = [];
	const cleanup = (path: string): void => {
		if (created.includes(path)) return;
		created.push(path);
		t.after(() => {
			for (const file of created) rmSync(file, { force: true });
		});
	};
	mkdirSync(IDU_SESSIONS_DIR, { recursive: true });
	mkdirSync(IDU_LOGS_DIR, { recursive: true });
	const terminalId = `speed${randomBytes(3).toString("hex")}`;
	const owner = (turn: string): string => `poda-terminal:${terminalId}:${turn}`;
	const base = new Date();
	const succinct = (offset: number): Date => new Date(Math.floor(base.getTime() / 1000) * 1000 - offset * 1000);
	const nameEnded = sessionName(succinct(30));
	const nameOther = sessionName(succinct(20), "work-2");
	const nameRunning = sessionName(succinct(10));
	const pathOf = (name: string): string => join(IDU_SESSIONS_DIR, `${name}.json`);
	for (const name of [nameEnded, nameOther, nameRunning]) cleanup(pathOf(name));
	for (const [name, parent, status, bytes] of [
		[nameEnded, owner("1"), "completed", 100],
		[nameOther, "poda-terminal:otraPantalla:1", "completed", 50],
		[nameRunning, owner("2"), "running", 10],
	] as const) {
		writeFileSync(pathOf(name), JSON.stringify(record(name, parent, status, bytes)), "utf8");
		writeFileSync(join(IDU_LOGS_DIR, `${name}.log`), "x", "utf8");
		cleanup(join(IDU_LOGS_DIR, `${name}.log`));
	}
	const port = idupiInfoPort();
	const list = (): readonly { runId: string; status: string; bytes: number }[] => port.runs(terminalId);
	let runs = list();
	assert.deepEqual(runs.map((run) => run.runId).sort(), [nameEnded, nameRunning].sort(), "the record of another screen is not shown");
	assert.equal(runs.find((run) => run.runId === nameEnded)!.status, "completed");
	assert.equal(runs.find((run) => run.runId === nameRunning)!.status, "running");

	// An ended run whose record changed is read again.
	writeFileSync(pathOf(nameEnded), JSON.stringify({ ...record(nameEnded, owner("1"), "failed", 250), error: "falló" }), "utf8");
	runs = list();
	assert.equal(runs.find((run) => run.runId === nameEnded)!.status, "failed");
	assert.equal(runs.find((run) => run.runId === nameEnded)!.bytes, 250);

	// A run that ends shows its end.
	writeFileSync(pathOf(nameRunning), JSON.stringify(record(nameRunning, owner("2"), "completed", 300)), "utf8");
	runs = list();
	assert.equal(runs.find((run) => run.runId === nameRunning)!.status, "completed");
	assert.equal(runs.find((run) => run.runId === nameRunning)!.bytes, 300);

	// What the other screen wrote still does not appear.
	writeFileSync(pathOf(nameOther), JSON.stringify({ ...record(nameOther, "poda-terminal:otraPantalla:1", "running", 999), request: { task: "x", profile: "work-2", parentOrchestrator: "poda-terminal:otraPantalla:1" } }), "utf8");
	runs = list();
	assert.equal(runs.some((run) => run.runId === nameOther), false);
});

test("PODA terminal speed: git is read every 6 s at work, every 30 s idle, and at once when the work ends", async () => {
	let changes = 0;
	const runs: PodaInfoPort["runs"] = () => [];
	const info: PodaInfoPort = {
		status: async () => [],
		sessions: () => [],
		quota: async () => [],
		runs,
		runOutput: () => ({ status: "completed", text: "" }),
		stopRuns: async () => [],
		changes: async () => {
			changes += 1;
			return [];
		},
		diff: async () => "",
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
	};
	let chat = {} as PodaChatState;
	const host: PodaConversationHost = {
		chat: () => chat,
		setChat: (change) => void (chat = { ...chat, ...change }),
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
	const deps: PodaConversationDeps = {
		agents: { list: () => [] } as never,
		orchestrator: { clis: () => [{ name: "claude", available: true, clean: true }] } as never,
		info,
		workingDir: "C:/work/project",
		branch: null,
		isSecret: () => false,
		guardOk: () => true,
	};
	const conversation = new PodaConversation(host, deps);
	chat = conversation.initialChat();
	const settle = async (): Promise<void> => {
		await new Promise((done) => setImmediate(done));
		await new Promise((done) => setImmediate(done));
	};
	const poll = async (at: number): Promise<void> => {
		conversation.poll(at);
		await settle();
	};
	const base = 1_000_000_000;
	await poll(base);
	assert.equal(changes, 1, "first read");
	await poll(base + 29_999);
	assert.equal(changes, 1, "idle: not yet 30 s");
	await poll(base + 30_000);
	assert.equal(changes, 2, "idle: 30 s");

	chat = { ...chat, pending: { slot: "work-1", startedAt: base + 30_000, bytes: 0 } };
	await poll(base + 30_001);
	assert.equal(changes, 2, "work begins: not another read right away");
	await poll(base + 35_999);
	assert.equal(changes, 2, "at work: not yet 6 s");
	await poll(base + 36_000);
	assert.equal(changes, 3, "at work: 6 s");
	await poll(base + 41_999);
	assert.equal(changes, 3);
	await poll(base + 42_000);
	assert.equal(changes, 4, "at work: another 6 s");

	chat = { ...chat, pending: null };
	await poll(base + 42_001);
	assert.equal(changes, 5, "work ends: read at once");
	await poll(base + 42_002);
	assert.equal(changes, 5, "after the end, it is idle again");
	await poll(base + 72_001);
	assert.equal(changes, 6, "idle: 30 s again");
});
