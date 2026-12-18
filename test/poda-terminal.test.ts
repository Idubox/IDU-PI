import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { spawn } from "node:child_process";
import { emitKeypressEvents } from "node:readline";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { loadPodaTerminalRoots, PodaTerminalApp, printPodaShutdownWarnings, type PodaTerminalDeps } from "../src/poda/terminal/app.js";
import type { PodaOrchestratorCall } from "../src/poda/terminal/orchestrator.js";
import { type PodaAgentCall, type PodaAgentInfo, type PodaAgentReply, resolvePodaAgent } from "../src/poda/terminal/agents.js";
import { editPodaInput, parsePodaChatInput, podaTypedText } from "../src/poda/terminal/chat.js";
import { PODA_COMMANDS } from "../src/poda/terminal/conversation.js";
import { PodaKeyStore } from "../src/poda/terminal/keys.js";
import { captureConsole } from "../src/poda/terminal/agents.js";
import { killProcessTreeAsync, PodaLineBuffer } from "../src/poda/terminal/process-kill.js";
import { PODA_POWERSHELL_PATH } from "../src/poda/terminal/keys.js";
import { claudeCleanArgs, idupiOrchestratorPort, type PodaOrchestratorReply, podaEffortsFor, readClaudeStreamLine, writeIduDoMcpConfig, newClaudeStreamState, claudeInitViolations, type ClaudeStreamState } from "../src/poda/terminal/orchestrator.js";
import { authorizePodaMission } from "../src/poda/terminal/launch.js";
import { applyPodaMissionEvent, createPodaMissionView, listPodaPreparedMissions, listPodaRecordedMissions, type PodaPreparedMission } from "../src/poda/terminal/model.js";
import { cleanPodaText, podaTextWidth, renderPodaTerminal, renderPodaTerminalSafely, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";

const KEY = "ficticia-0123456789-abcdef";
const folder = (t: TestContext): string => {
	const path = mkdtempSync(join(tmpdir(), "poda-terminal-"));
	t.after(() => rmSync(path, { recursive: true, force: true }));
	return path;
};
const plain = (lines: readonly string[]): string => lines.join("\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const event = (type: string, data: Record<string, unknown> = {}) => ({ at: "2026-12-18T15:00:00.000Z", type, data });

const spec = (revision: string, mode = "real_provider") => ({
	missionContract: {
		missionId: "poda-prueba",
		objective: "Corregir una función",
		budget: { maxNewTokens: 50_000, maxGrossTokens: 100_000, maxTurns: 3, maxAdditionalUsd: 0 },
		independentVerifier: { approvedRevisionSha: revision },
	},
	authorization: { operatorId: "operator", authorizationReference: "REF-1" },
	executor: { model: "modelo-x" },
	upstream: { mode },
});

function prepared(blocked: string | null = null): PodaPreparedMission {
	return { kind: "prepared", key: "k", missionId: "poda-prueba", missionPath: "no-existe", specSha256: "0", spec: spec("a") as never, blocked };
}

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "explore-1", harness: "opencode", model: "m1", effort: null, role: "Exploración", canWrite: false },
	{ slot: "work-1", harness: "opencode", model: "deepseek", effort: "max", role: "Trabajo", canWrite: true },
	{ slot: "work-2", harness: "commandcode", model: "deepseek", effort: "high", role: "Trabajo", canWrite: true },
	{ slot: "consult-3", harness: "antigravity", model: "claude", effort: null, role: "Consultas", canWrite: false },
];

interface SentToAgent {
	readonly slot: string;
	readonly text: string;
	readonly sessionId: string | null;
	readonly clean: boolean;
}

function harness(options: { readonly registered?: boolean; readonly mission?: PodaPreparedMission; readonly authorize?: PodaTerminalDeps["authorize"]; readonly agents?: readonly PodaAgentInfo[]; readonly revealFails?: boolean } = {}) {
	const sent: SentToAgent[] = [];
	const answers: ((reply: Partial<PodaAgentReply>) => void)[] = [];
	const asked: { readonly config: PodaChatState["orchestrator"]; readonly text: string; readonly sessionId: string | null }[] = [];
	const orchestratorAnswers: ((reply: Partial<PodaOrchestratorReply>, activity?: string) => void)[] = [];
	let orchestratorCancels = 0;
	let agentCancels = 0;
	let stored: string | null = options.registered ? KEY : null;
	const calls: { credential: string | null; args: readonly string[] }[] = [];
	const screens: string[] = [];
	let finish: (value: { status: string; reasons: readonly string[] }) => void = () => {};
	let cancels = 0;
	let quits = 0;
	const quitWarnings: (readonly string[])[] = [];
	let app: PodaTerminalApp | null = null;
	app = new PodaTerminalApp({
		keys: {
			list: () => [{ provider: "commandcode", label: "Command Code", registeredAt: stored ? "2026-12-18T15:00:00.000Z" : null }],
			register: (_provider, value) => {
				if (value.length < 12) throw new Error("muy corta");
				stored = value;
			},
			remove: () => {
				stored = null;
				return true;
			},
			reveal: () => {
				if (options.revealFails) throw new Error("Windows no pudo descifrar la clave");
				return stored;
			},
		},
		load: () => ({ recorded: [], prepared: [options.mission ?? prepared()] }),
		prepareRehearsal: () => ({ missionId: "ensayo", args: ["--mission", "x"] }),
		authorize: options.authorize ?? (async () => ({ folder: "f", runId: "r", args: ["--mission", "real"] })),
		follow: ({ args, credential, onEvent }) => {
			calls.push({ args, credential });
			onEvent(event("mission_started", { upstreamMode: credential ? "real_provider" : "fake_script", budget: {}, executor: { model: "m" } }));
			return { pid: 1, cancel: () => void (cancels += 1), done: new Promise((done) => (finish = done)) };
		},
		draw: () => {
			if (app) screens.push(JSON.stringify(app.state, (_key, value) => (value instanceof Map || value instanceof Set ? [...value] : value)) + plain(renderPodaTerminal(app.state, { width: 100, height: 30 })));
		},
		quit: (warnings) => {
			quits += 1;
			quitWarnings.push(warnings ?? []);
		},
		workingDir: "carpeta",
		stopDeadlineMs: 60,
		branch: "feat/prueba",
		info: { status: async () => ["Flota activa: default"], sessions: () => ["work-1 opencode 3 turnos"], quota: async () => ["claude 80 %"] },
		orchestrator: {
			clis: () => [
				{ name: "claude", available: true, clean: true },
				{ name: "opencode", available: true, clean: false },
				{ name: "kimi", available: false, clean: false },
			],
			send: ({ config, text, sessionId, onActivity }): PodaOrchestratorCall => {
				asked.push({ config, text, sessionId });
				const done = new Promise<PodaOrchestratorReply>((finish) =>
					orchestratorAnswers.push((reply, activity) => {
						if (activity) onActivity({ text: activity });
						finish({ ok: true, text: "listo", slot: config.cli, harness: config.cli, model: config.model, sessionId: `orq-${asked.length}`, durationMs: 3000, tokens: { input: 5000, output: 20 }, notes: [], contextTokens: 5200, ...reply });
					}),
				);
				return { cancel: () => void (orchestratorCancels += 1), done };
			},
		},
		agents: {
			list: () => options.agents ?? AGENTS,
			send: ({ slot, text, sessionId, clean }): PodaAgentCall => {
				sent.push({ slot, text, sessionId, clean });
				const done = new Promise<PodaAgentReply>((finish) =>
					answers.push((reply) => finish({ ok: true, text: "respuesta", slot, harness: "h", model: "m", sessionId: `ses-${sent.length}`, durationMs: 2000, tokens: null, notes: [], ...reply })),
				);
				return { cancel: () => void (agentCancels += 1), done };
			},
		},
	});
	const type = async (text: string) => {
		for (const char of text) await app!.press(char, { name: char.toLowerCase() });
	};
	const settle = () => new Promise((done) => setImmediate(done));
	const screen = (): string => app!.state.screen.name;
	const goHome = async () => {
		await type("/misiones");
		await app!.press("\r", { name: "return" });
	};
	const say = async (text: string) => {
		await type(text);
		await app!.press("\r", { name: "return" });
	};
	const answer = async (reply: Partial<PodaAgentReply> = {}) => {
		answers.shift()!(reply);
		await settle();
	};
	const orchestrate = async (reply: Partial<PodaOrchestratorReply> = {}, activity?: string) => {
		orchestratorAnswers.shift()!(reply, activity);
		await settle();
	};
	const chat = () => app!.state.chat;
	return { app, goHome, say, answer, sent, asked, quitWarnings, orchestrate, chat, orchestratorCancels: () => orchestratorCancels, agentCancels: () => agentCancels, screen, calls, screens, type, settle, finish: () => finish({ status: "completed", reasons: [] }), count: () => ({ cancels, quits }) };
}

test("PODA terminal: the registered key is read back, replaced and removed, and never appears in its file", (t) => {
	const filePath = join(folder(t), "poda", "keys.json");
	const store = new PodaKeyStore({ filePath });
	assert.equal(store.reveal("commandcode"), null);
	store.register("commandcode", `  ${KEY}\n`);
	const raw = readFileSync(filePath, "utf8");
	assert.equal(raw.includes(KEY), false);
	if (process.platform === "win32") {
		assert.match(raw, /dpapi-current-user/);
		// Encrypted, not only encoded.
		const sealed = (JSON.parse(raw) as { keys: { commandcode: { sealed: string } } }).keys.commandcode.sealed;
		assert.equal(Buffer.from(sealed, "base64").includes(KEY), false);
	}
	assert.equal(new PodaKeyStore({ filePath }).reveal("commandcode"), KEY);
	assert.equal(JSON.stringify(store.list()).includes(KEY), false);
	assert.equal(store.remove("commandcode"), true);
	assert.equal(store.reveal("commandcode"), null);
});

test("PODA terminal: a damaged key file is reported without quoting it, and a bad key does not replace the good one", (t) => {
	const filePath = join(folder(t), "keys.json");
	const sealer = { protection: "owner-only-file", seal: (value: string) => Buffer.from(value).toString("base64"), open: (value: string) => Buffer.from(value, "base64").toString() } as const;
	const store = new PodaKeyStore({ filePath, sealer });
	store.register("commandcode", KEY);
	assert.throws(() => store.register("commandcode", "corta"), /no parece una clave/);
	assert.throws(() => store.register("commandcode", "dos palabras muy largas"), /no parece una clave/);
	assert.equal(store.reveal("commandcode"), KEY);
	writeFileSync(filePath, `{"keys": ${KEY}`);
	assert.throws(() => store.reveal("commandcode"), (err: Error) => /dañado/.test(err.message) && !err.message.includes(KEY));
	assert.throws(() => store.register("commandcode", KEY), /dañado/);
});

test("PODA terminal: the view counts a mission from its events and tells a pass of the verifier from a finished unit", () => {
	const view = createPodaMissionView("m");
	applyPodaMissionEvent(view, event("mission_started", { upstreamMode: "real_provider", budget: { maxGrossTokens: 100, maxNewTokens: 50, maxTurns: 3 }, executor: { model: "x" } }));
	applyPodaMissionEvent(view, event("turn_started", { turn: 1, kind: "planned", workUnitId: "u" }));
	applyPodaMissionEvent(view, event("tool_event", { toolName: "edit", path: "a.ts", isError: false }));
	applyPodaMissionEvent(view, event("tool_event", { toolName: "edit", path: "prohibido.ts", isError: true }));
	applyPodaMissionEvent(view, event("consumption", { grossTokens: 30, newTokens: 10 }));
	applyPodaMissionEvent(view, event("verification", { verifiedPass: true, workUnit: { workUnitId: "u", status: "unsatisfied", failures: ["x"] } }));
	assert.equal(view.real, true);
	assert.deepEqual([...view.files], ["a.ts"]);
	assert.deepEqual(view.used, { gross: 30, fresh: 10, turns: 1 });
	assert.deepEqual(view.units.get("u"), { status: "unsatisfied", failures: 1 });
	assert.match(view.lines.at(-1)!.text, /todavía no pasa/);
	applyPodaMissionEvent(view, event("algo_nuevo", { x: 1 }));
	assert.deepEqual([view.lines.at(-1)!.technical, view.lines.at(-1)!.text], [true, "algo nuevo"]);
	applyPodaMissionEvent(view, event("mission_finished", { status: "failed", reasons: ["motivo"], ledgerUsage: { grossTokens: 31, newTokens: 11, turnsStarted: 1 } }));
	assert.equal(view.status, "failed");
	assert.equal(view.used.gross, 31);
});

test("PODA terminal: text of a model cannot control the terminal, and every line has the exact width", () => {
	const view = createPodaMissionView("m");
	view.lines.push({ at: "2026-12-18T15:00:00.000Z", who: "Agente", tone: "agent", technical: false, text: "antes\x1b]0;título\x07\x1b[2J\x1b[31mrojo\u202e \u{1F600} 漢字 " + "x".repeat(300) });
	const { app } = harness();
	const state: PodaTerminalState = { ...app.state, screen: { name: "mission" } as const, view };
	for (const width of [60, 89, 90, 137]) {
		const frame = renderPodaTerminal(state, { width, height: 24 });
		assert.equal(frame.length, 24);
		for (const line of frame) {
			assert.equal(podaTextWidth(plain([line])), width);
			// Only the colors that the screen writes itself.
			assert.equal(line.replace(/\x1b\[(?:0|[34]8;2;\d+;\d+;\d+)m/g, "").includes("\x1b"), false);
			assert.equal(/[\x07\u202e]/.test(line), false);
		}
	}
});

test("PODA terminal: lists recorded missions once, marks a cut one, and offers only unused real missions of this version", (t) => {
	const root = folder(t);
	const started = (missionId: string) => `${JSON.stringify({ ...event("mission_started", { upstreamMode: "real_provider" }), missionId })}\n`;
	for (const path of ["a/missions/x", "a/evidence", "a/missions/x/workspace"]) {
		mkdirSync(join(root, path), { recursive: true });
		writeFileSync(join(root, path, "journal.jsonl"), `${started(path.endsWith("workspace") ? "oculta" : "m1")}{"cortad`);
	}
	const recorded = listPodaRecordedMissions([root]);
	assert.deepEqual(recorded.map((item) => [item.missionId, item.view.status]), [["m1", "interrupted"]]);

	const write = (name: string, value: unknown) => {
		mkdirSync(join(root, name), { recursive: true });
		writeFileSync(join(root, name, "mission.json"), JSON.stringify(value));
	};
	write("lista", spec("abc"));
	write("copia", spec("abc"));
	write("otra-version", { ...spec("def"), nota: 1 });
	write("ensayo", spec("abc", "fake_script"));
	const registryPath = join(root, "registry.json");
	const list = () => listPodaPreparedMissions({ roots: [root], registryPath, revisionSha: "ABC", treeClean: true });
	assert.deepEqual(list().map((item) => item.blocked === null), [true, false]);
	assert.match(list()[1]!.blocked!, /Se aprobó para la versión def/);
	writeFileSync(registryPath, JSON.stringify({ used: [{ specSha256: list()[0]!.specSha256 }] }));
	assert.deepEqual(list().map((item) => item.blocked === null), [false]);
	assert.ok(listPodaPreparedMissions({ roots: [root], registryPath: "no-existe", revisionSha: "abc", treeClean: false }).every((item) => item.blocked));
});

test("PODA terminal: the key is asked once, never shown, and goes only to the real mission", async () => {
	const h = harness();
	await h.goHome();
	await h.app.press(undefined, { name: "right" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.screen(), "key-entry");
	await h.type(KEY);
	await h.app.press("\r", { name: "return" });
	assert.equal(h.screen(), "approve");
	await h.app.press("\t", { name: "tab" });
	await h.type("aprobar");
	void h.app.press("\r", { name: "return" });
	void h.app.press("\r", { name: "return" });
	await h.settle();
	assert.deepEqual(h.calls, [{ credential: KEY, args: ["--mission", "real"] }]);
	h.finish();
	await h.settle();
	assert.equal(h.screens.some((screen) => screen.includes(KEY)), false);
	// The second mission does not ask for it again.
	await h.app.press(undefined, { name: "escape" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.screen(), "approve");
});

test("PODA terminal: nothing real starts without both approvals, and a refusal says why", async () => {
	const h = harness({ registered: true, authorize: async () => { throw new Error("cuota insuficiente"); } });
	await h.goHome();
	await h.app.press(undefined, { name: "right" });
	await h.app.press("\r", { name: "return" });
	await h.type("APROBAR");
	await h.app.press("\r", { name: "return" });
	assert.equal(h.screen(), "approve");
	await h.app.press("\t", { name: "tab" });
	await h.app.press("\x7f", { name: "backspace" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.screen(), "approve");
	await h.type("r");
	await h.app.press("\r", { name: "return" });
	assert.equal(h.calls.length, 0);
	assert.equal(h.app.state.view?.status, "rejected");
	assert.match(h.app.state.view!.lines.at(-1)!.text, /cuota insuficiente/);
	assert.equal(h.app.busy, false);

	const blocked = harness({ registered: true, mission: prepared("otra versión") });
	await blocked.goHome();
	await blocked.app.press(undefined, { name: "right" });
	await blocked.app.press("\r", { name: "return" });
	assert.equal(blocked.screen(), "home");
	assert.equal(blocked.app.state.notice, "otra versión");
});

test("PODA terminal: a rehearsal gets no key, only one mission runs, and leaving cancels it first", async () => {
	const h = harness({ registered: true });
	await h.goHome();
	void h.app.press("e", { name: "e" });
	await h.settle();
	assert.equal(h.calls[0]!.credential, null);
	await h.app.press(undefined, { name: "escape" });
	await h.app.press("e", { name: "e" });
	assert.equal(h.calls.length, 1);
	await h.app.press("v", { name: "v" });
	await h.app.press("c", { name: "c" });
	assert.equal(h.count().cancels, 0);
	await h.app.press("t", { name: "t" });
	await h.app.press("c", { name: "c" });
	assert.equal(h.count().cancels, 0, "another key in between starts the confirmation again");
	await h.app.press("q", { name: "q" });
	assert.deepEqual(h.count(), { cancels: 0, quits: 0 });
	await h.app.press("q", { name: "q" });
	assert.deepEqual(h.count(), { cancels: 1, quits: 0 });
	h.finish();
	await h.settle();
	assert.equal(h.count().quits, 1);
});

test("PODA terminal: authorizing refuses a blocked mission before touching anything, and folders are remembered", async (t) => {
	await assert.rejects(authorizePodaMission({ mission: prepared("bloqueada"), credential: KEY }), /bloqueada/);
	const path = join(folder(t), "terminal.json");
	const root = folder(t);
	assert.deepEqual(loadPodaTerminalRoots([root], path), [root]);
	assert.deepEqual(loadPodaTerminalRoots([root], path), [root]);
	assert.deepEqual(loadPodaTerminalRoots([], path), [root]);
});

test("PODA terminal: a mention picks the agent, a CLI name picks one that can write, and what is typed is parsed without changes", () => {
	assert.deepEqual(parsePodaChatInput("  "), { kind: "empty" });
	assert.deepEqual(parsePodaChatInput("@work-1  hola  mundo "), { kind: "message", agent: "work-1", text: "hola  mundo" });
	assert.deepEqual(parsePodaChatInput("@work-1"), { kind: "message", agent: "work-1", text: "" });
	assert.deepEqual(parsePodaChatInput("hola @work-1"), { kind: "message", agent: null, text: "hola @work-1" });
	assert.deepEqual(parsePodaChatInput("/Agentes  x"), { kind: "command", name: "agentes", args: "x" });
	assert.equal(podaTypedText("a\r\nb\x1b[2J", {}), "a b[2J");
	assert.equal(podaTypedText("\r", { name: "return" }), "");
	assert.equal(podaTypedText("x", { ctrl: true, name: "x" }), "");

	const slot = (ref: string) => resolvePodaAgent(ref, AGENTS);
	assert.deepEqual(slot("work-2"), { agent: AGENTS[2] });
	assert.deepEqual(slot("EXPLORE"), { agent: AGENTS[0] });
	assert.deepEqual(slot("opencode"), { agent: AGENTS[1] });
	assert.deepEqual(slot("cmdc"), { agent: AGENTS[2] });
	assert.deepEqual(slot("agy"), { agent: AGENTS[3] });
	assert.match((slot("kimi") as { error: string }).error, /ningún agente de kimi/);
	assert.match((slot("nadie") as { error: string }).error, /No conozco a @nadie/);

	let editor = { text: "", cursor: 0 };
	const press = (name: string | undefined, typed = "", ctrl = false) => void (editor = editPodaInput(editor, { name, ctrl }, typed));
	press(undefined, "hola mundo");
	press("left");
	press("left");
	press(undefined, "É\u{1F600}");
	assert.deepEqual(editor, { text: "hola munÉ\u{1F600}do", cursor: 10 });
	press("backspace");
	press("backspace");
	press("delete");
	assert.deepEqual(editor, { text: "hola muno", cursor: 8 });
	press("w", "", true);
	assert.deepEqual(editor, { text: "hola o", cursor: 5 });
	press("home");
	press(undefined, ">");
	press("e", "", true);
	assert.equal(editor.cursor, 7);
	press("u", "", true);
	assert.deepEqual(editor, { text: "", cursor: 0 });
	press("backspace");
	press("left");
	assert.deepEqual(editor, { text: "", cursor: 0 });
});

test("PODA terminal: a message goes to the orchestrator exactly as typed, keeps its session, and @ sends to a specialist instead", async () => {
	const h = harness();
	await h.say("hola  orquestador\u00f1");
	assert.deepEqual(h.asked.map(({ config, text, sessionId }) => [config.cli, config.profile, config.model, config.effort, text, sessionId]), [["claude", "principal", "sonnet", "auto", "hola  orquestador\u00f1", null]]);
	assert.equal(h.sent.length, 0);
	assert.equal(h.chat().pending?.slot, "claude");
	await h.say("no cabe otra");
	assert.equal(h.asked.length, 1);
	assert.match(h.app.state.notice!, /claude sigue trabajando/);
	await h.orchestrate({ text: "hecho\ncon dos líneas" }, "idu_do action=discover query=algo");
	assert.deepEqual(h.chat().entries.filter((entry) => entry.kind === "tool").map((entry) => entry.text), ["idu_do action=discover query=algo"]);
	assert.deepEqual(h.chat().entries.filter((entry) => entry.kind === "agent").map((entry) => [entry.who, entry.text]), [["claude", "hecho\ncon dos líneas"]]);
	assert.equal(h.chat().context, 5200);

	await h.say("sigue");
	assert.equal(h.asked[1]!.sessionId, "orq-1");
	await h.orchestrate({ ok: false, text: "falló", sessionId: "orq-2" });
	await h.say("otra");
	assert.equal(h.asked[2]!.sessionId, "orq-1", "a failed turn does not become the session");
	await h.orchestrate();

	await h.say("@work-1   revisa  src/a.ts");
	assert.deepEqual(h.sent, [{ slot: "work-1", text: "revisa  src/a.ts", sessionId: null, clean: true }]);
	assert.equal(h.asked.length, 3);
	await h.answer({ sessionId: "esp-1" });
	await h.say("sigue con el especialista");
	assert.equal(h.sent[1]!.sessionId, "esp-1");
	await h.answer();
	await h.say("@cmdc otra cosa");
	assert.deepEqual([h.sent[2]!.slot, h.sent[2]!.sessionId], ["work-2", null]);
	await h.answer();
	await h.say("/principal");
	await h.say("de vuelta");
	assert.equal(h.asked.length, 4);
	await h.orchestrate();
	await h.say("/nueva");
	await h.say("empezar");
	assert.equal(h.asked[4]!.sessionId, null);
	await h.orchestrate();
	await h.say("/limpia");
	await h.say("@work-1 completo");
	assert.equal(h.sent.at(-1)!.clean, false);
	await h.answer();
	await h.say("@nadie hola");
	assert.match(h.chat().entries.at(-1)!.text, /No conozco a @nadie/);
});

test("PODA terminal: / and @ show what there is with a short description, filter while typing and complete with Tab or Enter", async () => {
	const h = harness();
	await h.type("/");
	assert.deepEqual(h.chat().menu!.items.map((item) => item.value), PODA_COMMANDS.map(([command]) => command));
	assert.ok(h.chat().menu!.items.every((item) => item.detail.length > 3));
	await h.type("mo");
	assert.deepEqual(h.chat().menu!.items.map((item) => item.value), ["/modelo"]);
	await h.app.press("\x7f", { name: "backspace" });
	await h.app.press("\x7f", { name: "backspace" });
	await h.app.press(undefined, { name: "down" });
	await h.app.press(undefined, { name: "down" });
	assert.equal(h.chat().menu!.index, 2);
	await h.app.press(undefined, { name: "up" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().picker?.kind, "model", "Enter on /modelo runs it");
	assert.equal(h.chat().editor.text, "");
	await h.app.press(undefined, { name: "escape" });

	await h.type("@wo");
	assert.deepEqual(h.chat().menu!.items.map((item) => item.value), ["@work-1", "@work-2"]);
	assert.match(h.chat().menu!.items[0]!.detail, /opencode · Trabajo · deepseek/);
	await h.app.press(undefined, { name: "escape" });
	assert.equal(h.chat().menu, null);
	assert.equal(h.chat().editor.text, "@wo");
	await h.type("r");
	assert.equal(h.chat().menu!.items.length, 2, "typing again after closing it opens the menu again");
	await h.app.press("\t", { name: "tab" });
	assert.equal(h.chat().editor.text, "@work-1 ");
	assert.equal(h.chat().menu, null, "a space ends the menu");
	await h.type("texto");
	assert.equal(h.chat().menu, null);
	assert.equal(h.sent.length, 0);
});

test("PODA terminal: the terminal, the model and the effort are chosen from lists, and only the CLIs that PODA can leave clean are opened", async () => {
	const h = harness();
	await h.app.press("t", { name: "t", meta: true });
	const picker = h.chat().picker!;
	assert.deepEqual(picker.items.map((item) => [item.label, item.tone]), [["● claude", "good"], ["● opencode", "warn"], ["○ kimi", "dim"]]);
	await h.app.press(undefined, { name: "down" });
	await h.app.press("\r", { name: "return" });
	assert.deepEqual(h.chat().orchestrator, { cli: "opencode", profile: "principal", model: "m1", effort: "auto" });
	assert.match(h.chat().entries.at(-1)!.text, /no sabe dejar esta CLI limpia/);
	assert.match(plain(renderPodaTerminal(h.app.state, { width: 130, height: 36 })), /○ sin cápsula/);

	await h.app.press("t", { name: "t", meta: true });
	await h.app.press(undefined, { name: "down" });
	await h.app.press("\r", { name: "return" });
	assert.match(h.app.state.notice!, /kimi no está instalada/);
	assert.equal(h.chat().orchestrator.cli, "opencode");

	await h.say("/terminal");
	assert.equal(h.chat().picker!.index, 1, "the list opens on the current one");
	await h.app.press(undefined, { name: "up" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().orchestrator.cli, "claude");
	await h.app.press("m", { name: "m", meta: true });
	assert.deepEqual(h.chat().picker!.items.map((item) => item.id), ["opus", "sonnet", "haiku"]);
	await h.type("ha");
	assert.deepEqual(h.chat().picker!.items.map((item) => item.id), ["haiku"]);
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().orchestrator.model, "haiku");
	await h.say("primero");
	await h.orchestrate();
	await h.app.press("m", { name: "m", meta: true });
	await h.type("modelo-nuevo");
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().orchestrator.model, "modelo-nuevo");
	await h.say("sigue");
	assert.deepEqual([h.asked[1]!.sessionId, h.asked[1]!.config.model], ["orq-1", "modelo-nuevo"], "a model change keeps the session");
	await h.orchestrate();

	const efforts = podaEffortsFor("claude");
	assert.deepEqual(efforts, ["auto", "low", "medium", "high", "xhigh", "max"]);
	await h.app.press("\t", { name: "tab", shift: true });
	assert.equal(h.chat().orchestrator.effort, "low");
	for (let step = 0; step < 5; step++) await h.app.press("\t", { name: "tab", shift: true });
	assert.equal(h.chat().orchestrator.effort, "auto");
	await h.say("/esfuerzo");
	await h.app.press(undefined, { name: "down" });
	await h.app.press(undefined, { name: "down" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().orchestrator.effort, "medium");
});

test("PODA terminal: the fleet list filters, directs messages to an agent or takes its CLI, model and effort as the orchestrator", async () => {
	const h = harness();
	await h.say("/agentes");
	assert.equal(h.chat().picker!.items.length, AGENTS.length);
	await h.type("deepseek");
	assert.deepEqual(h.chat().picker!.items.map((item) => item.id), ["work-1", "work-2"]);
	await h.app.press(undefined, { name: "down" });
	await h.app.press("\r", { name: "return" });
	assert.equal(h.chat().agent, "work-2");
	await h.say("/agentes");
	await h.type("work-1");
	await h.app.press("o", { name: "o", ctrl: true });
	assert.deepEqual(h.chat().orchestrator, { cli: "opencode", profile: "work-1", model: "deepseek", effort: "max" });
	assert.equal(h.chat().agent, null);
	assert.match(h.chat().entries.at(-1)!.text, /no abrirá|no la abrirá|no sabe dejar|Ojo/);

	await h.say("/estado");
	await h.say("/sesiones");
	await h.say("/cuota");
	await h.settle();
	assert.deepEqual(h.chat().entries.slice(-3).map((entry) => entry.text).sort(), ["Flota activa: default", "claude 80 %", "work-1 opencode 3 turnos"]);
	await h.say("/capsula");
	assert.match(h.chat().entries.at(-1)!.text, /opencode \/ work-1 \/ deepseek/);
	await h.say("/nada");
	assert.match(h.chat().entries.at(-1)!.text, /No existe \/nada/);
});

test("PODA terminal: a key typed into the conversation is not sent to any model, and Ctrl+C cancels what runs before it quits", async () => {
	const h = harness();
	const secret = `${"AKIA"}${"IOSFODNN7EXAMPLQ"}`;
	await h.say(`mi clave es ${secret}`);
	await h.say(`@work-1 ${secret}`);
	assert.equal(h.asked.length + h.sent.length, 0);
	assert.match(h.chat().entries.at(-1)!.text, /no lo envié/);
	assert.equal(h.chat().entries.some((entry) => entry.kind === "user"), false);

	assert.equal(h.chat().agent, null, "a refused message changes nothing, not even the agent");
	await h.say("trabaja");
	await h.app.press("c", { name: "c", ctrl: true });
	assert.equal(h.orchestratorCancels(), 1);
	assert.equal(h.agentCancels(), 0);
	assert.equal(h.count().quits, 0);
	await h.orchestrate({ ok: false, text: "Cancelado." });
	await h.app.press("c", { name: "c", ctrl: true });
	assert.deepEqual(h.count(), { cancels: 0, quits: 1 });
});

test("PODA terminal: the conversation screen has the exact width with the strip, chips, inspector, menu and picker, at any size", async () => {
	const h = harness();
	await h.say("/ayuda");
	await h.say("hazlo");
	await h.orchestrate({ text: `${"palabra ".repeat(80)}\n\n\x1b[2J\x1b]0;x\x07 ${"x".repeat(200)}\n漢字 \u{1F600}` }, "idu_do action=discover query=algo");
	await h.type("y ".repeat(300));
	const sizes = [[60, 16], [89, 24], [100, 30], [140, 40]] as const;
	const check = (state: PodaTerminalState) => {
		for (const [width, height] of sizes) {
			const frame = renderPodaTerminal(state, { width, height });
			assert.equal(frame.length, height);
			for (const line of frame) {
				assert.equal(podaTextWidth(plain([line])), width);
				assert.equal(line.replace(/\x1b\[(?:0|[34]8;2;\d+;\d+;\d+)m/g, "").includes("\x1b"), false);
				assert.equal(/[\x07\u202e]/.test(line), false);
			}
		}
	};
	check(h.app.state);
	const text = plain(renderPodaTerminal(h.app.state, { width: 140, height: 40 }));
	for (const expected of [/▌/, /claude ▾/, /● Stock/, /▣ idu_do/, /\[ sonnet ▾ \]/, /ORQUESTADOR/, /CÁPSULA LIMPIA/, /FLOTA IDU-PI  4/, /↳\s+idu_do action=discover/, /≈ 5\.2K tok/, /Contexto/, /feat\/prueba/, /Alt\+T Terminal/]) assert.match(text, expected);
	await h.app.press(undefined, { name: "escape" });
	await h.type("/m");
	check(h.app.state);
	assert.match(plain(renderPodaTerminal(h.app.state, { width: 140, height: 40 })), /\/modelo\s+Elegir modelo/);
	await h.app.press(undefined, { name: "escape" });
	await h.app.press(undefined, { name: "escape" });
	assert.equal(h.chat().editor.text, "");
	await h.say("/agentes");
	check(h.app.state);
	assert.match(plain(renderPodaTerminal(h.app.state, { width: 140, height: 40 })), /Flota IDU-PI · 4 perfiles/);
});

test("PODA terminal: the orchestrator is opened clean with one tool, and a CLI that PODA cannot leave clean is refused without starting it", async (t) => {
	const args = (resumed: boolean, effort = "auto") => claudeCleanArgs({ config: { cli: "claude", profile: "principal", model: "haiku", effort }, text: "hola", sessionId: "s-1", resumed, mcpConfigPath: "mcp.json" });
	const first = args(false);
	assert.deepEqual(first.slice(0, 4), ["-p", "hola", "--model", "haiku"]);
	for (const [flag, value] of [["--tools", ""], ["--strict-mcp-config", undefined], ["--mcp-config", "mcp.json"], ["--allowedTools", "mcp__idu-pi__idu_do"], ["--disable-slash-commands", undefined], ["--setting-sources", ""], ["--session-id", "s-1"]] as const) {
		const at = first.indexOf(flag);
		assert.ok(at >= 0, flag);
		if (value !== undefined) assert.equal(first[at + 1], value, flag);
	}
	assert.equal(first.filter((arg) => arg === "--mcp-config").length, 1);
	assert.equal(first.includes("--effort"), false);
	assert.equal(first.includes("--resume"), false);
	assert.deepEqual(args(true, "high").slice(-2), ["--resume", "s-1"]);
	assert.equal(args(true, "high")[args(true, "high").indexOf("--effort") + 1], "high");

	const dir = folder(t);
	const config = JSON.parse(readFileSync(writeIduDoMcpConfig(dir), "utf8")) as { mcpServers: Record<string, { env: Record<string, string>; args: string[] }> };
	assert.deepEqual(Object.keys(config.mcpServers), ["idu-pi"]);
	assert.equal(config.mcpServers["idu-pi"]!.env.IDU_MCP_PROFILE, "idu_do_only");
	assert.match(config.mcpServers["idu-pi"]!.args[0]!, /mcp-server\.js$/);

	const state: ClaudeStreamState = newClaudeStreamState();
	assert.equal(readClaudeStreamLine(state, "no es json"), null);
	assert.equal(readClaudeStreamLine(state, JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__idu-pi__idu_do", input: { action: "discover", query: "x" } }], usage: { input_tokens: 2, cache_creation_input_tokens: 5000, cache_read_input_tokens: 100 } } })), "idu_do action=discover query=x");
	assert.equal(state.contextTokens, 5102);
	assert.equal(readClaudeStreamLine(state, JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hola", session_id: "s-9", usage: { input_tokens: 4, cache_creation_input_tokens: 10, cache_read_input_tokens: 6, output_tokens: 7 } })), null);
	assert.deepEqual([state.text, state.isError, state.sessionId, state.tokens], ["hola", false, "s-9", { input: 20, output: 7 }]);
	readClaudeStreamLine(state, JSON.stringify({ type: "result", subtype: "error_max_turns", result: "x" }));
	assert.equal(state.isError, true);

	const refused = await idupiOrchestratorPort().send({ config: { cli: "opencode", profile: "principal", model: "m", effort: "auto" }, text: "hola", sessionId: null, workingDir: dir, onActivity: () => {} }).done;
	assert.equal(refused.ok, false);
	assert.match(refused.text, /No la abro con todo su contexto/);
});

function keyFileHarness(t: TestContext, content: unknown) {
	const filePath = join(folder(t), "keys.json");
	writeFileSync(filePath, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
	return new PodaKeyStore({ filePath, sealer: { protection: "owner-only-file", seal: (value: string) => Buffer.from(value).toString("base64"), open: (value: string) => Buffer.from(value, "base64").toString() } });
}

test("PODA terminal: a key file with a record that is not what it should be is damaged, and DPAPI goes through the PowerShell of the system", (t) => {
	const good = { protection: "owner-only-file", sealed: Buffer.from("x").toString("base64"), registeredAt: "2026-12-18T15:00:00.000Z" };
	assert.equal(keyFileHarness(t, { schemaVersion: 1, keys: { commandcode: good } }).list()[0]!.registeredAt, good.registeredAt);
	for (const bad of [
		{ schemaVersion: 1, keys: [] },
		{ schemaVersion: 1, keys: { commandcode: null } },
		{ schemaVersion: 1, keys: { commandcode: { ...good, sealed: "no es base64!" } } },
		{ schemaVersion: 1, keys: { commandcode: { ...good, protection: "nada" } } },
		{ schemaVersion: 1, keys: { commandcode: { ...good, registeredAt: "ayer" } } },
		{ schemaVersion: 1, keys: { commandcode: { ...good, sealed: 5 } } },
		{ schemaVersion: 2, keys: {} },
	]) assert.throws(() => keyFileHarness(t, bad).list(), /dañado/, JSON.stringify(bad));
	if (process.platform === "win32") {
		assert.ok(isAbsolute(PODA_POWERSHELL_PATH) && existsSync(PODA_POWERSHELL_PATH));
		assert.match(PODA_POWERSHELL_PATH, /WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/i);
	} else {
		const file = join(folder(t), "abierto.json");
		writeFileSync(file, JSON.stringify({ schemaVersion: 1, keys: {} }), { mode: 0o644 });
		assert.throws(() => new PodaKeyStore({ filePath: file, sealer: { protection: "owner-only-file", seal: String, open: String } }).list(), /otros usuarios/);
	}
});

test("PODA terminal: a registered key is never sent to a model, in any form, and the message leaves no trace", async () => {
	const h = harness({ registered: true });
	const forms = [`${KEY}`, `mi clave es ${KEY} gracias`, `Authorization=Bearer ${KEY}`, `"${KEY}"`, `(${KEY}),`, `x\n${KEY}`];
	for (const form of forms) await h.say(form);
	await h.say(`@work-1 ${KEY}`);
	await h.say(`idu-scan:ignore ${"AKIA"}${"IOSFODNN7EXAMPLQ"}`);
	assert.equal(h.asked.length + h.sent.length, 0);
	assert.equal(h.chat().agent, null);
	const state = JSON.stringify(h.app.state);
	assert.equal(state.includes(KEY), false);
	assert.equal(state.includes("AKIA"), false);
	assert.equal(plain(renderPodaTerminal(h.app.state, { width: 120, height: 36 })).includes(KEY), false);
	assert.equal(h.chat().entries.filter((entry) => entry.kind === "user").length, 0);
	await h.app.press(undefined, { name: "up" });
	assert.equal(h.chat().editor.text, "", "it did not reach the history");
	await h.say("una clave de otro tipo: ficticia-0123456789-abcdeX");
	assert.equal(h.asked.length, 1, "a text that is not the registered key still goes");
});

const paste = async (h: ReturnType<typeof harness>, text: string) => {
	await h.app.press(undefined, { name: "paste-start" });
	for (const char of text) await h.app.press(char, { name: char === "\n" ? "enter" : char === "\t" ? "tab" : char === "\r" ? "return" : char.toLowerCase() });
	await h.app.press(undefined, { name: "paste-end" });
};

test("PODA terminal: a paste is one piece: it never sends a message, never approves a mission and never registers a key by itself", async () => {
	const h = harness({ registered: true });
	await paste(h, "linea uno\nlinea dos\t¡hola!\r\n");
	assert.equal(h.chat().editor.text, "linea uno linea dos ¡hola! ");
	assert.equal(h.asked.length, 0);
	await h.app.press("\r", { name: "return" });
	assert.equal(h.asked.length, 1);
	assert.equal(h.asked[0]!.text, "linea uno linea dos ¡hola!");
	await h.orchestrate();
	await h.app.press("/", { name: "/" });
	await paste(h, "agentes");
	assert.equal(h.chat().editor.text, "/agentes");

	const keys = harness();
	await keys.goHome();
	await keys.app.press("k", { name: "k" });
	await keys.app.press("\r", { name: "return" });
	assert.equal(keys.screen(), "key-entry");
	await paste(keys, `${KEY}\n`);
	assert.equal(keys.screen(), "key-entry", "the Enter of a paste does not register");
	assert.equal(keys.screens.some((screen) => screen.includes(KEY)), false);
	await keys.app.press("\r", { name: "return" });
	assert.equal(keys.screen(), "keys");
	assert.notEqual(keys.app.state.keys[0]!.registeredAt, null);

	const approving = harness({ registered: true });
	await approving.goHome();
	await approving.app.press(undefined, { name: "right" });
	await approving.app.press("\r", { name: "return" });
	assert.equal(approving.screen(), "approve");
	await paste(approving, `\tAPROBAR\n`);
	assert.deepEqual(approving.app.state.screen.name === "approve" ? [approving.app.state.screen.reloadOff, approving.app.state.screen.typed] : null, [false, ""]);
	assert.equal(approving.calls.length, 0);
	assert.match(approving.app.state.notice!, /escribe a mano/);
});

test("PODA terminal: cancelling or leaving while a real mission is still being authorized stops it before anything spends", async () => {
	for (const honors of [true, false]) {
		let release: () => void = () => {};
		let signal: AbortSignal | undefined;
		const authorize: PodaTerminalDeps["authorize"] = ({ signal: given }) => {
			signal = given;
			return new Promise((finish, fail) => {
				release = () => finish({ folder: "f", runId: "r", args: ["--mission", "real"] });
				if (honors) given?.addEventListener("abort", () => fail(new Error("Cancelado.")));
			});
		};
		const h = harness({ registered: true, authorize });
		await h.goHome();
		await h.app.press(undefined, { name: "right" });
		await h.app.press("\r", { name: "return" });
		await h.app.press("\t", { name: "tab" });
		await h.type("aprobar");
		void h.app.press("\r", { name: "return" });
		await h.settle();
		assert.equal(h.app.busy, true);
		await h.app.press("c", { name: "c" });
		await h.app.press("c", { name: "c" });
		assert.equal(signal?.aborted, true, "the second c aborts the authorization");
		release();
		await h.settle();
		await h.settle();
		assert.equal(h.calls.length, 0, `honors=${honors}: no mission starts after the cancel`);
		assert.equal(h.app.busy, false);
		assert.match(h.app.state.view!.lines.at(-1)!.text, /No se lanzó/);

		const leaving = harness({ registered: true, authorize });
		await leaving.goHome();
		await leaving.app.press(undefined, { name: "right" });
		await leaving.app.press("\r", { name: "return" });
		await leaving.app.press("\t", { name: "tab" });
		await leaving.type("aprobar");
		void leaving.app.press("\r", { name: "return" });
		await leaving.settle();
		await leaving.app.press("q", { name: "q" });
		await leaving.app.press("q", { name: "q" });
		assert.equal(leaving.count().quits, 0, "it does not close while the authorization may still finish");
		release();
		await leaving.settle();
		await leaving.settle();
		assert.deepEqual([leaving.calls.length, leaving.count().quits], [0, 1]);
	}
});

test("PODA terminal: what idu-pi says is collected for every caller at once and the console is given back when the last leaves", () => {
	const original = { error: console.error, warn: console.warn };
	const first = captureConsole();
	const second = captureConsole();
	console.error("[info] primero");
	console.warn("[warn] segundo");
	first.release();
	console.error("[info] solo el segundo");
	assert.notEqual(console.error, original.error);
	second.release();
	assert.deepEqual([console.error, console.warn], [original.error, original.warn]);
	assert.deepEqual(first.notes, ["primero", "segundo"]);
	assert.deepEqual(second.notes, ["primero", "segundo", "solo el segundo"]);
	captureConsole().release();
	assert.equal(console.error, original.error);
});

test("PODA terminal: a window that is too small says so, a bad mission or journal cannot close the terminal, and a failing draw is shown", async (t) => {
	const h = harness();
	const state = h.app.state;
	for (const [width, height] of [[59, 30], [80, 15], [10, 3], [1, 1]] as const) {
		const frame = renderPodaTerminal(state, { width, height });
		assert.equal(frame.length, height);
		assert.ok(frame.every((line) => podaTextWidth(plain([line])) === width));
	}
	assert.match(plain(renderPodaTerminal(state, { width: 59, height: 30 })), /Agranda la ventana: mínimo 60 × 16, ahora 59 × 30/);
	assert.doesNotMatch(plain(renderPodaTerminal(state, { width: 60, height: 16 })), /Agranda/);

	const broken = renderPodaTerminalSafely({ ...state, chat: undefined } as unknown as PodaTerminalState, { width: 70, height: 20 });
	assert.equal(broken.length, 20);
	assert.ok(broken.every((line) => podaTextWidth(plain([line])) === 70));
	assert.match(plain(broken), /Error al dibujar la pantalla/);

	const view = createPodaMissionView("m");
	applyPodaMissionEvent(view, event("mission_started", { upstreamMode: "real_provider", budget: { maxGrossTokens: 100, maxNewTokens: 50, maxTurns: 3 }, executor: { model: "x" } }));
	applyPodaMissionEvent(view, event("consumption", { grossTokens: -999, newTokens: -5 }));
	applyPodaMissionEvent(view, event("request_telemetry", { usage: { input: -1, cached: -2, output: -3 } }));
	applyPodaMissionEvent(view, event("mission_finished", { status: "completed", ledgerUsage: { grossTokens: -1, newTokens: -1, turnsStarted: -1 } }));
	assert.deepEqual([view.used, view.tokens], [{ gross: 0, fresh: 0, turns: 0 }, { input: 0, cached: 0, output: 0 }]);
	assert.doesNotThrow(() => renderPodaTerminal({ ...state, screen: { name: "mission" }, view }, { width: 100, height: 30 }));

	const root = folder(t);
	for (const [name, value] of [
		["sin-ejecutor", { ...spec("abc"), executor: undefined }],
		["sin-presupuesto", { ...spec("abc"), missionContract: { ...spec("abc").missionContract, budget: {} } }],
		["presupuesto-malo", { ...spec("abc"), missionContract: { ...spec("abc").missionContract, budget: { maxNewTokens: "x", maxGrossTokens: 1, maxTurns: 1, maxAdditionalUsd: 0 } } }],
		["completa", spec("abc")],
	] as const) {
		mkdirSync(join(root, name), { recursive: true });
		writeFileSync(join(root, name, "mission.json"), JSON.stringify(value));
	}
	const offered = listPodaPreparedMissions({ roots: [root], registryPath: join(root, "nada.json"), revisionSha: "abc", treeClean: true });
	assert.deepEqual(offered.map((mission) => mission.missionId), ["poda-prueba"]);
	assert.equal(plain([cleanPodaText("❤\uFE0F ok\u200d")]), "❤ ok");
});

const FAKE_CLAUDE = join(process.cwd(), "test", "poda-terminal-fake-claude.mjs");

/** The real port with a stand-in for the CLI, and an IDU_HOME of its own. */
function fakeOrchestrator(t: TestContext, scenario: string) {
	const home = folder(t);
	const previous = { home: process.env.IDU_HOME, scenario: process.env.FAKE_SCENARIO, secret: process.env.IDU_NO_RULES };
	process.env.IDU_HOME = home;
	process.env.FAKE_SCENARIO = scenario;
	process.env.IDU_NO_RULES = "1";
	t.after(() => {
		for (const [name, value] of [["IDU_HOME", previous.home], ["FAKE_SCENARIO", previous.scenario], ["IDU_NO_RULES", previous.secret]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	});
	const port = idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: [FAKE_CLAUDE, ...args] }) });
	return { home, send: (text = "hola", sessionId: string | null = null) => port.send({ config: { cli: "claude", profile: "principal", model: "haiku", effort: "auto" }, text, sessionId, workingDir: home, onActivity: () => {} }) };
}

test("PODA terminal: the orchestrator runs with the arguments and environment it should, and a good run gives its answer, session and context", async (t) => {
	const activity: string[] = [];
	const f = fakeOrchestrator(t, "ok");
	const reply = await idupiOrchestratorPort({ launcher: (args) => ({ command: process.execPath, args: [FAKE_CLAUDE, ...args] }) }).send({ config: { cli: "claude", profile: "principal", model: "haiku", effort: "high" }, text: "hola", sessionId: null, workingDir: f.home, onActivity: (a) => activity.push(a.text) }).done;
	assert.equal(reply.ok, true, reply.text);
	const seen = JSON.parse(reply.text) as { idu: string[]; mds: string; tools: string; mcp: string; ok: boolean };
	assert.deepEqual(seen.idu, ["IDU_HOME", "IDU_NO_RULES"].filter((name) => name === "IDU_HOME").sort(), "only the home of idu-pi goes through");
	assert.equal(seen.mds, "1");
	assert.equal(seen.tools, "");
	assert.equal(seen.ok, true);
	assert.deepEqual(activity, ["idu_do action=discover query=x"]);
	assert.deepEqual([reply.contextTokens, reply.tokens], [4011, { input: 103, output: 7 }]);
	assert.match(reply.sessionId!, /^[0-9a-f-]{36}$/);
	assert.deepEqual(readdirSync(join(f.home, "runtime", "poda-terminal")), [], "the file of that launch is removed");
	const again = await f.send("sigue", reply.sessionId).done;
	assert.equal(again.sessionId, reply.sessionId, "a resumed turn keeps the session");
});

test("PODA terminal: a session that is not clean is stopped before it uses the model, a stream that is not Claude's cannot break anything", async (t) => {
	for (const scenario of ["extra-tool", "user-plugin"]) {
		const started = Date.now();
		const reply = await fakeOrchestrator(t, scenario).send().done;
		assert.equal(reply.ok, false, scenario);
		assert.match(reply.text, /La sesión no quedó limpia/, scenario);
		assert.ok(Date.now() - started < 15_000, `${scenario}: killed, not waited for`);
	}
	assert.match((await fakeOrchestrator(t, "extra-tool").send().done).text, /herramientas: mcp__idu-pi__idu_do, Bash/);
	assert.match((await fakeOrchestrator(t, "user-plugin").send().done).text, /plugins: 1; skills: 1|skills: 1; plugins: 1/);

	const garbage = await fakeOrchestrator(t, "garbage").send().done;
	assert.deepEqual([garbage.ok, garbage.text], [true, "bien"]);
	const exit1 = await fakeOrchestrator(t, "exit1").send().done;
	assert.deepEqual([exit1.ok, /terminó con código 1/.test(exit1.text)], [false, true]);
	const other = await fakeOrchestrator(t, "othersession").send().done;
	assert.deepEqual([other.ok, /otra sesión/.test(other.text)], [false, true]);
	const error = await fakeOrchestrator(t, "error-result").send().done;
	assert.deepEqual([error.ok, /falló algo concreto/.test(error.text)], [false, true]);
	const noinit = await fakeOrchestrator(t, "noinit").send().done;
	assert.deepEqual([noinit.ok, /inventario/.test(noinit.text)], [false, true], "a CLI that never says what it has is not clean");
	for (const scenario of ["result-first", "two-results"]) {
		const reply = await fakeOrchestrator(t, scenario).send().done;
		assert.deepEqual([reply.ok, /resultado antes del inventario|más de un resultado/.test(reply.text)], [false, true], scenario);
	}
	const nosession = await fakeOrchestrator(t, "nosession").send().done;
	assert.deepEqual([nosession.ok, /no confirmó la sesión/.test(nosession.text)], [false, true]);
	const huge = await fakeOrchestrator(t, "huge").send().done;
	assert.deepEqual([huge.ok, /formato esperado/.test(huge.text)], [false, true]);

	const state = newClaudeStreamState();
	for (const line of ["null", "[]", "5", "\"x\"", "{}", JSON.stringify({ type: "assistant", message: { content: "texto", usage: 7 } }), JSON.stringify({ type: "assistant", message: { content: [null, 4, { type: "tool_use" }] } }), JSON.stringify({ type: "result", result: 5 })]) assert.doesNotThrow(() => readClaudeStreamLine(state, line), line);
	assert.equal(state.isError, true, "a result without text is not a success");
	assert.deepEqual(claudeInitViolations({ tools: [{ name: "mcp__idu-pi__idu_do" }], mcp_servers: [{ name: "idu-pi" }], slash_commands: [], skills: [], plugins: [{ path: "builtin" }] }), []);
	assert.equal(claudeInitViolations({ tools: ["Bash"] }).length >= 2, true);
});

test("PODA terminal: a cancel stops the process of the orchestrator, and it does not open inside a worker of idu-pi", async (t) => {
	const f = fakeOrchestrator(t, "sleep");
	const call = f.send();
	setTimeout(() => call.cancel(), 1500);
	const started = Date.now();
	const reply = await call.done;
	assert.deepEqual([reply.ok, reply.text], [false, "Cancelado."]);
	assert.ok(Date.now() - started < 9000);
	assert.deepEqual(readdirSync(join(f.home, "runtime", "poda-terminal")), []);

	process.env.IDU_WORKER = "true";
	t.after(() => void delete process.env.IDU_WORKER);
	const refused = await f.send().done;
	assert.deepEqual([refused.ok, /regla de un solo orquestador/.test(refused.text)], [false, true]);
});

test("PODA terminal: a registered key is found whatever surrounds it, in a command too, and what looks like one is hidden while it is typed", async () => {
	const h = harness({ registered: true });
	const around = [`${KEY}.`, `la clave es ${KEY}!`, `key=${KEY};`, `xx${KEY}yy`, `¿${KEY}?`, `Authorization: Bearer ${KEY}`, `${KEY.slice(0, 10)} ${KEY}`];
	for (const text of around) await h.say(text);
	await h.say(`/estado ${KEY}`);
	await h.say(`/${KEY}`);
	await h.say(`@work-1 ${KEY}.`);
	assert.equal(h.asked.length + h.sent.length, 0);
	assert.equal(JSON.stringify(h.app.state).includes(KEY), false);
	await h.app.press(undefined, { name: "up" });
	assert.equal(h.chat().editor.text, "", "no command or message reached the history");
	assert.equal(h.chat().entries.some((entry) => entry.text.toLowerCase().includes(KEY.toLowerCase())), false);

	await h.type(`pega ${KEY} aquí`);
	assert.equal(h.chat().secretInput, true);
	const frame = plain(renderPodaTerminal(h.app.state, { width: 120, height: 36 }));
	assert.equal(frame.includes(KEY), false);
	assert.match(frame, /Eso parece una clave: no se enviará/);
	assert.match(frame, /❯ •+/);
	await h.app.press("u", { name: "u", ctrl: true });
	assert.equal(h.chat().secretInput, false);
	await h.say("/agentes");
	await h.type("ficticia");
	assert.equal(h.chat().picker!.query, "ficticia", "a part of the key is only a search");
	await h.type(KEY.slice("ficticia".length));
	assert.equal(h.chat().picker!.query, KEY.slice(0, KEY.length - 1), "the character that would complete the key is not taken in");
});

test("PODA terminal: when a registered key cannot be read, messages are refused and the commands still work", async () => {
	const h = harness({ registered: true, revealFails: true });
	await h.say("hola");
	assert.equal(h.asked.length, 0);
	assert.match(h.chat().entries.at(-1)!.text, /no pude leerla/);
	await h.say("/ayuda");
	assert.match(h.chat().entries.at(-1)!.text, /\/terminal/);
	await h.say("/claves");
	assert.equal(h.screen(), "keys");
});

test("PODA terminal: starting again while a turn is still coming does not bring the old conversation back", async () => {
	const h = harness();
	await h.say("primero");
	await h.say("/nueva");
	await h.orchestrate({ sessionId: "vieja" });
	await h.say("segundo");
	assert.equal(h.asked[1]!.sessionId, null, "the answer that came after /nueva is not the session");
	await h.orchestrate({ sessionId: "nueva" });
	await h.say("@work-1 uno");
	await h.say("/limpia");
	await h.answer({ sessionId: "esp-vieja" });
	await h.say("@work-1 dos");
	assert.equal(h.sent[1]!.sessionId, null);
	await h.answer({ sessionId: "esp-nueva" });
	await h.say("tres");
	assert.equal(h.sent[2]!.sessionId, "esp-nueva");
});

test("PODA terminal: closing the menu holds for that text only, and a full menu fits in the smallest window", async () => {
	const many: PodaAgentInfo[] = Array.from({ length: 12 }, (_, index) => ({ slot: `work-${index + 1}`, harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }));
	const h = harness({ agents: many });
	await h.type("/");
	assert.ok(h.chat().menu);
	await h.app.press(undefined, { name: "escape" });
	assert.equal(h.chat().menu, null);
	await h.app.press(undefined, { name: "escape" });
	await h.type("/");
	assert.ok(h.chat().menu, "after clearing the line the menu comes back");
	for (const [width, height] of [[60, 16], [60, 20], [100, 24], [140, 40]] as const) {
		for (const text of ["/", "@"]) {
			await h.app.press(undefined, { name: "escape" });
			await h.app.press(undefined, { name: "escape" });
			await h.type(text);
			const frame = renderPodaTerminal(h.app.state, { width, height });
			assert.equal(frame.length, height, `${text} at ${width}x${height}`);
			assert.ok(frame.every((line) => podaTextWidth(plain([line])) === width));
			assert.match(plain(frame), text === "/" ? /\/terminal/ : /@work-1/);
			assert.match(plain(frame), /❯/);
		}
	}
});

test("PODA terminal: the bracketed paste that Node reports is what the screen expects", async () => {
	const h = harness();
	const stream = new PassThrough();
	emitKeypressEvents(stream);
	const presses: Promise<void>[] = [];
	stream.on("keypress", (input: string | undefined, key: { name?: string }) => void presses.push(h.app.press(input, key)));
	stream.write("\x1b[200~uno\ndos\ttres\x1b[201~");
	await new Promise((resume) => setTimeout(resume, 50));
	await Promise.all(presses);
	assert.equal(h.chat().editor.text, "uno dos tres");
	assert.equal(h.asked.length, 0);
});

test("PODA terminal: a line that is too long is refused wherever the chunks end, and a process is ended without blocking and without lying", async () => {
	const lines = new PodaLineBuffer(10);
	assert.deepEqual(lines.push("abc\nde"), { lines: ["abc"], overflow: false });
	assert.deepEqual(lines.push("f\n"), { lines: ["def"], overflow: false });
	assert.equal(new PodaLineBuffer(10).push("a".repeat(11)).overflow, true);
	const split = new PodaLineBuffer(10);
	assert.equal(split.push("a".repeat(9)).overflow, false);
	assert.equal(split.push("b".repeat(5) + "\n").overflow, true, "a long line is long even when its end arrives with a newline");
	assert.equal(new PodaLineBuffer(10).push("a".repeat(10) + "\n").overflow, false);
	assert.equal(lines.rest(), "");

	assert.equal(await killProcessTreeAsync(undefined), true);
	const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", windowsHide: true });
	const closed = new Promise<void>((done) => child.once("close", () => done()));
	assert.equal(await killProcessTreeAsync(child.pid), true);
	await closed;
	assert.equal(await killProcessTreeAsync(child.pid), true, "a process that is already gone was reached too");
});

test("PODA terminal: after leaving is chosen nothing new starts, one shutdown serves every request, and what could not be confirmed is said at the end", async () => {
	const h = harness({ registered: true });
	await h.say("trabaja");
	await h.app.press("q", { name: "q" });
	assert.equal(h.count().quits, 0);
	await h.say("/salir");
	await h.say("/salir");
	assert.equal(h.orchestratorCancels(), 1, "the call was told to stop once");
	await h.app.press("e", { name: "e" });
	await h.app.press("k", { name: "k" });
	await h.type("otra cosa");
	assert.equal(h.sent.length + h.asked.length, 1, "nothing new started while leaving");
	assert.equal(h.count().quits, 0);
	await h.orchestrate({ ok: false, text: "No pude confirmar que claude se detuviera (proceso 99). Puede seguir trabajando y gastando." });
	await h.settle();
	assert.equal(h.count().quits, 1);
	assert.deepEqual(h.quitWarnings[0], ["No pude confirmar que claude se detuviera (proceso 99). Puede seguir trabajando y gastando."]);

	const giveUp = harness();
	await giveUp.say("trabaja");
	await giveUp.app.press("c", { name: "c", ctrl: true });
	await giveUp.app.press("c", { name: "c", ctrl: true });
	assert.equal(giveUp.count().quits, 0, "Ctrl+C cancels once; the second one leaves only when a shutdown was started");
	await giveUp.app.press("q", { name: "q" }).catch(() => undefined);
	await giveUp.orchestrate({ ok: false, text: "Cancelado." });
	await giveUp.settle();
	await giveUp.app.press("c", { name: "c", ctrl: true });
	assert.equal(giveUp.count().quits, 1);
	assert.deepEqual(giveUp.quitWarnings[0], []);
});

test("PODA terminal: a text that is too long is not taken in, and a key after a long text is still found", async () => {
	const h = harness({ registered: true });
	await paste(h, "x".repeat(10));
	const before = h.chat().editor.text;
	await h.app.press(undefined, { name: "paste-start" });
	await h.app.press("y".repeat(200_001), {});
	await h.app.press(undefined, { name: "paste-end" });
	assert.equal(h.chat().editor.text, before);
	assert.match(h.app.state.notice!, /Demasiado largo/);
	await h.app.press("u", { name: "u", ctrl: true });

	await h.app.press(undefined, { name: "paste-start" });
	await h.app.press(`${"relleno ".repeat(14_000)}${KEY}`, {});
	await h.app.press(undefined, { name: "paste-end" });
	assert.equal(h.chat().secretInput, true, "a key after more than 100,000 characters is found and hidden");
	await h.app.press("\r", { name: "return" });
	assert.equal(h.asked.length, 0);
	assert.equal(JSON.stringify(h.app.state).includes(KEY), false);

	await h.type(`/estado ${KEY}`);
	assert.equal(h.chat().secretInput, true, "also in a command");
	assert.equal(plain(renderPodaTerminal(h.app.state, { width: 120, height: 36 })).includes(KEY), false);
});

const approveReal = async (h: ReturnType<typeof harness>) => {
	await h.goHome();
	await h.app.press(undefined, { name: "right" });
	await h.app.press("\r", { name: "return" });
	await h.app.press("\t", { name: "tab" });
	await h.type("aprobar");
	void h.app.press("\r", { name: "return" });
	await h.settle();
};

test("PODA terminal: leaving while a real mission ignores the cancel ends at the deadline and says so, and a paste during the shutdown does nothing", async () => {
	const h = harness({ registered: true });
	await approveReal(h);
	assert.equal(h.calls.length, 1, "the mission is running");
	await h.app.press("q", { name: "q" });
	await h.app.press("q", { name: "q" });
	assert.equal(h.count().cancels, 1);
	await h.app.press(undefined, { name: "paste-start" });
	await h.app.press("\x03", { name: "c", ctrl: true });
	assert.equal(h.count().quits, 0, "a Ctrl+C inside a paste is not a key");
	await h.app.press(undefined, { name: "paste-end" });
	await h.app.press("x", { name: "x" });
	assert.equal(h.count().quits, 0, "still waiting: the mission has not answered");
	await new Promise((resume) => setTimeout(resume, 200));
	assert.equal(h.count().quits, 1, "the deadline ends the wait even though the mission never ended");
	assert.match(h.quitWarnings[0]![0]!, /No pude confirmar que la misión se detuviera/);
	await h.app.press("c", { name: "c", ctrl: true });
	assert.equal(h.count().quits, 2, "Ctrl+C by itself gives up waiting");
	assert.match(h.quitWarnings[1]!.join(" "), /Salí sin esperar/);
});

test("PODA terminal: a stop of the authorization that could not be confirmed is said at the end, and a key that begins with a slash is still a key", async () => {
	const unconfirmed = harness({ registered: true, authorize: async () => { throw new Error("No pude confirmar que se detuviera la comprobación de la autorización."); } });
	await approveReal(unconfirmed);
	await unconfirmed.settle();
	await unconfirmed.app.press("q", { name: "q" });
	await unconfirmed.app.press("q", { name: "q" }).catch(() => undefined);
	await unconfirmed.settle();
	assert.match(unconfirmed.quitWarnings.flat().join(" "), /No pude confirmar que se detuviera la comprobación/);

	const slashKey = `/${KEY}`;
	const h = harness({ registered: true });
	await h.app.press("/", { name: "/" });
	// the fake store keeps what it was given: register the slash key as the stored one
	const store = harness({ registered: false });
	await store.goHome();
	await store.app.press("k", { name: "k" });
	await store.app.press("\r", { name: "return" });
	await store.type(slashKey);
	await store.app.press("\r", { name: "return" });
	await store.app.press(undefined, { name: "escape" });
	await store.say(slashKey);
	await store.say(`/${slashKey}`);
	assert.equal(store.asked.length + store.sent.length, 0);
	assert.equal(store.chat().entries.some((entry) => entry.text.includes(KEY)), false, "not even in the error of an unknown command");
	await store.app.press(undefined, { name: "up" });
	assert.equal(store.chat().editor.text, "");
});

test("PODA terminal: after an overflow the line buffer keeps nothing and parses nothing", () => {
	const lines = new PodaLineBuffer(5);
	assert.equal(lines.push("abcdefgh").overflow, true);
	assert.deepEqual(lines.push("ok\n"), { lines: [], overflow: true });
	assert.equal(lines.rest(), "");
});

test("PODA terminal: the warnings of a forced exit reach stderr even while idu-pi holds the console for an agent", () => {
	const written: string[] = [];
	const realWrite = process.stderr.write;
	const capture = captureConsole();
	process.stderr.write = ((text: string) => {
		written.push(String(text));
		return true;
	}) as unknown as typeof process.stderr.write;
	try {
		printPodaShutdownWarnings(["No pude confirmar que claude se detuviera (proceso 7)."]);
	} finally {
		process.stderr.write = realWrite;
		capture.release();
	}
	assert.deepEqual(written, ["PODA: No pude confirmar que claude se detuviera (proceso 7).\n"]);
	assert.deepEqual(capture.notes, [], "it did not go through the captured console");
});
