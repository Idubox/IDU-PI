import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveContextWindow } from "../src/poda/terminal/model-catalog.js";
import { PodaConversation } from "../src/poda/terminal/conversation.js";
import { idupiInfoPort, type PodaInfoPort } from "../src/poda/terminal/info.js";
import { filePodaProjectMemory, type PodaProjectMemory } from "../src/poda/terminal/project-memory.js";
import { renderPodaTerminal, type PodaChatState, type PodaTerminalState } from "../src/poda/terminal/render.js";
import { newClaudeStreamState, readClaudeStreamLine } from "../src/poda/terminal/orchestrator.js";
import type { ProviderQuotaReading } from "../src/provider-quota.js";
import type { QuotaSnapshot } from "../src/types.js";

const plain = (lines: readonly string[]): string => lines.join("\n").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
const BASE = Date.parse("2026-12-22T12:00:00.000Z");
const MIN = 60_000;

function conversationHarness(options: { readonly memory?: PodaProjectMemory; readonly info?: Partial<PodaInfoPort> } = {}) {
	let chat!: PodaChatState;
	const info: PodaInfoPort = {
		status: async () => [],
		sessions: () => [],
		quota: async () => [],
		runs: () => [],
		runOutput: () => ({ status: "running", text: "" }),
		stopRuns: async () => [],
		changes: async () => [],
		diff: async () => "",
		list: async () => "",
		copy: async () => true,
		cliSessions: () => [],
		sessionTail: () => [],
		...options.info,
	};
	const conversation = new PodaConversation(
		{
			chat: () => chat,
			setChat: (change) => void (chat = { ...chat, ...change }),
			notify: () => {},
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
			agents: { list: () => [], send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) } as never,
			orchestrator: { clis: () => [{ name: "claude", available: true, clean: true }], send: () => ({ cancel: () => {}, done: new Promise(() => {}) }) } as never,
			...(options.memory ? { memory: options.memory } : {}),
		},
	);
	chat = conversation.initialChat();
	const type = (text: string): void => {
		for (const char of text) conversation.press(char, { name: char === "/" ? "/" : char.toLowerCase() });
	};
	return { conversation, chat: () => chat, type };
}

const terminalState = (chat: PodaChatState): PodaTerminalState => ({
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
	nowMs: BASE,
});

test("context: reported 1M window for alias opus gives 27 % with Math.ceil, and never over 100 %", () => {
	const state = newClaudeStreamState();
	readClaudeStreamLine(state, JSON.stringify({ type: "assistant", message: { model: "claude-opus-5-5", content: [], usage: { input_tokens: 4, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 163_996 } } }));
	readClaudeStreamLine(
		state,
		JSON.stringify({
			type: "result",
			subtype: "success",
			result: "ok",
			session_id: "s",
			modelUsage: {
				"claude-opus-5-5": { contextWindow: 1_000_000 },
				"claude-haiku-5-5": { contextWindow: 200_000 },
			},
		}),
	);
	assert.equal(state.contextTokens, 264_000);
	assert.equal(state.model, "claude-opus-5-5");
	assert.equal(state.contextLimit, 1_000_000);

	const h = conversationHarness();
	const chat = {
		...h.chat(),
		fresh: false,
		orchestrator: { cli: "claude", profile: "principal", model: "opus", effort: "auto" },
		context: state.contextTokens,
		contextLimit: state.contextLimit,
		contextModel: state.model,
	};
	const rendered = plain(renderPodaTerminal(terminalState(chat), { width: 140, height: 30 }));
	assert.match(rendered, /≈ 264\.0K \/ 1M tok · 27 %/);
	assert.match(rendered, /Contexto ▮▮▯▯▯▯▯▯/);
	assert.doesNotMatch(rendered, /132 %/);

	const capped = resolveContextWindow({ context: 1_500_000, reportedLimit: 1_000_000, configuredModel: "opus" });
	assert.deepEqual(capped, { limit: 1_000_000, percent: 100 });
});

test("context: unknown limit shows tokens without percentage or filled bar", () => {
	const h = conversationHarness();
	const chat = {
		...h.chat(),
		fresh: false,
		orchestrator: { cli: "claude", profile: "principal", model: "opus", effort: "auto" },
		context: 264_000,
		contextLimit: null,
		contextModel: null,
	};
	const rendered = plain(renderPodaTerminal(terminalState(chat), { width: 140, height: 30 }));
	assert.match(rendered, /≈ 264\.0K tok · límite sin confirmar/);
	assert.doesNotMatch(rendered, /264\.0K tok[^\n]*%/);
	assert.match(rendered, /Contexto ▯▯▯▯▯▯▯▯/);
	assert.doesNotMatch(rendered, /Contexto [^\n]*▮/);
});

test("context: catalog by real model id, catalog by configured name, and catalog smaller than measured context", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-catalog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const catalogPath = join(dir, "models.json");
	writeFileSync(
		catalogPath,
		JSON.stringify({
			anthropic: { models: { "claude-opus-5-5": { id: "claude-opus-5-5", limit: { context: 1_000_000 } } } },
			local: { models: { opus: { limit: { context: 1_000_000 } }, small: { limit: { context: 200_000 } } } },
		}),
	);
	assert.deepEqual(resolveContextWindow({ context: 264_000, modelId: "claude-opus-5-5", configuredModel: "opus", catalogPath }), { limit: 1_000_000, percent: 27 });
	assert.deepEqual(resolveContextWindow({ context: 264_000, modelId: null, configuredModel: "opus", catalogPath }), { limit: 1_000_000, percent: 27 });
	assert.deepEqual(resolveContextWindow({ context: 264_000, configuredModel: "small", catalogPath }), { limit: null, percent: null });
});

test("context: compact_boundary shows one short line per event", () => {
	const state = newClaudeStreamState();
	const event = JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "c1", compactMetadata: { trigger: "auto", preTokens: 366_957, postTokens: 38_877 } });
	assert.equal(readClaudeStreamLine(state, event), "Contexto compactado por Claude Code (antes ≈ 367k tok)");
	assert.equal(readClaudeStreamLine(state, event), null);
	const second = JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "c2", compactMetadata: { trigger: "auto", preTokens: 150_000 } });
	assert.equal(readClaudeStreamLine(state, second), "Contexto compactado por Claude Code (antes ≈ 150k tok)");
});

test("context: session resume keeps the reported limit, and old records without it stay compatible", async (t) => {
	const root = join(mkdtempSync(join(tmpdir(), "poda-resume-limit-")), "projects");
	const dir = mkdtempSync(join(tmpdir(), "poda-resume-home-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	t.after(() => rmSync(join(root, ".."), { recursive: true, force: true }));
	const memory = filePodaProjectMemory("C:/proyecto", root);
	const id = "11111111-2222-3333-4444-555555555555";
	memory.record("claude", id, "pregunta", "respuesta", 264_000, { contextLimit: 1_000_000, modelId: "claude-opus-5-5" });
	assert.deepEqual(
		{ limit: memory.stats!("claude", id).contextLimit, model: memory.stats!("claude", id).modelId },
		{ limit: 1_000_000, model: "claude-opus-5-5" },
	);
	memory.record("claude", "old-session", "pregunta", "respuesta", 1_000);
	assert.equal(memory.stats!("claude", "old-session").contextLimit ?? null, null);
	const h = conversationHarness({
		memory,
		info: {
			cliSessions: () => [{ id, modifiedAt: "2026-12-22T11:00:00.000Z", title: "Larga", bytes: 10, origin: "sdk" }],
			sessionTail: () => [{ role: "user", text: "pregunta" }, { role: "assistant", text: "respuesta" }],
		},
	});
	h.type("/resumen");
	h.conversation.press("\r", { name: "return" });
	h.conversation.press("\r", { name: "return" });
	assert.equal(h.chat().contextLimit, 1_000_000);
	assert.equal(h.chat().contextModel, "claude-opus-5-5");
});

const claudeSnapshot = (at: number, five = 80, week = 93): QuotaSnapshot => ({
	source: "claude",
	harness: "claude",
	billingModel: "subscription",
	plan: null,
	meters: {
		plan: {
			id: "plan",
			label: "Claude Code subscription",
			windows: {
				"5h": { remainingPercent: five, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
				week: { remainingPercent: week, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
			},
		},
	},
	capturedAt: new Date(at).toISOString(),
	stale: false,
	unknownReason: null,
});

const codexSnapshot = (at: number): QuotaSnapshot => ({
	source: "codex",
	harness: "codex",
	billingModel: "plan",
	plan: "plus",
	meters: { plan: { id: "plan", label: "ChatGPT plan", windows: { "5h": { remainingPercent: 90, resetsAt: null, resetsInSeconds: null, windowSeconds: null } } } },
	capturedAt: new Date(at).toISOString(),
	stale: false,
	unknownReason: null,
});

const antigravitySnapshot = (at: number): QuotaSnapshot => ({
	source: "agy",
	harness: "antigravity",
	billingModel: "plan",
	plan: null,
	meters: {
		gemini: {
			id: "gemini",
			label: "Gemini",
			windows: {
				"5h": { remainingPercent: 70, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
				week: { remainingPercent: 60, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
			},
		},
	},
	capturedAt: new Date(at).toISOString(),
	stale: true,
	unknownReason: null,
});

const providerReading = (at: number, unknownReason: string | null = null): ProviderQuotaReading => ({
	provider: "openrouter",
	label: "OpenRouter",
	source: "opencode-auth",
	billingModel: "api",
	windows: [{ id: "5h", label: "5h", remainingPercent: 80, usedPercent: 20, resetsAt: null }],
	balance: null,
	spend: null,
	capturedAt: new Date(at).toISOString(),
	stale: false,
	unknownReason,
});

test("quotas: Claude stays visible in the same position through good-fail-good, keeps its age, and asks OAuth at most once per 5 min", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-claude-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
	mkdirSync(join(home, ".codex"), { recursive: true });
	writeFileSync(join(home, ".codex", "auth.json"), "{}");
	let now = BASE;
	let oauthOk = true;
	let oauthCalls = 0;
	const port = idupiInfoPort({
		home,
		now: () => now,
		readHarnessQuota: (async (harness: string) => (harness === "codex" ? codexSnapshot(BASE) : null)) as never,
		readClaudeOAuthQuota: (async () => {
			oauthCalls += 1;
			return oauthOk ? claudeSnapshot(now) : null;
		}) as never,
		readProviderQuotas: async () => [],
	});
	const claudeRow = async () => {
		const rows = await port.providerQuotas!();
		const index = rows.findIndex((row) => row.label === "Claude");
		assert.ok(index >= 0, "Claude row is always visible");
		return { rows, index, row: rows[index]! };
	};
	let current = await claudeRow();
	assert.deepEqual([current.index, current.row.detail, current.row.tone], [1, "5h 80% · sem 93%", "good"]);
	assert.equal(oauthCalls, 1);

	now = BASE + 1 * MIN;
	oauthOk = false;
	current = await claudeRow();
	assert.deepEqual([current.index, current.row.detail], [1, "5h 80% · sem 93%"]);
	assert.equal(oauthCalls, 1, "no hammering inside 5 minutes");

	now = BASE + 6 * MIN;
	current = await claudeRow();
	assert.deepEqual([current.index, current.row.detail], [1, "5h 80% · sem 93% · hace 6 min"]);
	assert.equal(oauthCalls, 2, "one try after 5 minutes");

	now = BASE + 7 * MIN;
	current = await claudeRow();
	assert.deepEqual([current.index, current.row.detail], [1, "5h 80% · sem 93% · hace 7 min"]);
	assert.equal(oauthCalls, 2);

	now = BASE + 11 * MIN;
	oauthOk = true;
	current = await claudeRow();
	assert.deepEqual([current.index, current.row.detail], [1, "5h 80% · sem 93%"]);
	assert.equal(oauthCalls, 3);
});

test("quotas: a good Claude reading keeps the exact row for 1..4 minutes; age only appears after a failed attempt", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-claude-stable-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
	let now = BASE;
	let oauthOk = true;
	let oauthCalls = 0;
	const port = idupiInfoPort({
		home,
		now: () => now,
		readHarnessQuota: (async () => null) as never,
		readClaudeOAuthQuota: (async () => {
			oauthCalls += 1;
			return oauthOk ? claudeSnapshot(now) : null;
		}) as never,
		readProviderQuotas: async () => [],
	});
	const claude = async () => (await port.providerQuotas!()).find((row) => row.label === "Claude");
	const good = await claude();
	assert.deepEqual(good, { label: "Claude", detail: "5h 80% · sem 93%", tone: "good" });
	assert.equal(oauthCalls, 1);
	for (let minute = 1; minute <= 4; minute++) {
		now = BASE + minute * MIN;
		assert.deepEqual(await claude(), good, `refresh at ${minute} min keeps the exact good row`);
	}
	assert.equal(oauthCalls, 1, "no OAuth attempt before 5 minutes");
	now = BASE + 5 * MIN;
	oauthOk = false;
	assert.deepEqual(await claude(), { label: "Claude", detail: "5h 80% · sem 93% · hace 5 min", tone: "good" });
	assert.equal(oauthCalls, 2, "one failed attempt after 5 minutes");
	now = BASE + 6 * MIN;
	assert.deepEqual(await claude(), { label: "Claude", detail: "5h 80% · sem 93% · hace 6 min", tone: "good" });
	assert.equal(oauthCalls, 2, "no new attempt inside the next 5 minutes");
	now = BASE + 10 * MIN;
	oauthOk = true;
	const recovered = await claude();
	assert.deepEqual(recovered, good);
	assert.equal(oauthCalls, 3, "one good attempt after the next 5 minutes");
});

test("quotas: cached codex, antigravity and provider-key readings keep the same row across refreshes", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-cache-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".codex"), { recursive: true });
	writeFileSync(join(home, ".codex", "auth.json"), "{}");
	mkdirSync(join(home, ".gemini"), { recursive: true });
	let now = BASE;
	const port = idupiInfoPort({
		home,
		now: () => now,
		readHarnessQuota: (async (harness: string) => (harness === "codex" ? codexSnapshot(BASE) : harness === "antigravity" ? antigravitySnapshot(BASE) : null)) as never,
		readClaudeOAuthQuota: (async () => null) as never,
		readProviderQuotas: async () => [providerReading(BASE)],
	});
	const rows = await port.providerQuotas!();
	assert.deepEqual(rows, [
		{ label: "OpenAI (codex)", detail: "5h 90%", tone: "good" },
		{ label: "Antigravity", detail: "5h 70% · sem 60%", tone: "good" },
		{ label: "OpenRouter", detail: "5h 80%", tone: "good" },
	]);
	for (let minute = 1; minute <= 4; minute++) {
		now = BASE + minute * MIN;
		assert.deepEqual(await port.providerQuotas!(), rows, `cached rows stay identical at ${minute} min`);
	}
});

test("quotas: a failure under a minute says hace <1 min, never hace 0 min", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-subminute-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = BASE;
	let providers: ProviderQuotaReading[] = [providerReading(BASE)];
	const port = idupiInfoPort({
		home,
		now: () => now,
		readHarnessQuota: (async () => null) as never,
		readClaudeOAuthQuota: (async () => null) as never,
		readProviderQuotas: async () => providers,
	});
	assert.equal((await port.providerQuotas!()).find((row) => row.label === "OpenRouter")?.detail, "5h 80%");
	now = BASE + 15_000;
	providers = [providerReading(now, "falló la consulta de red")];
	const stale = (await port.providerQuotas!()).find((row) => row.label === "OpenRouter");
	assert.deepEqual(stale ? [stale.detail, stale.tone] : null, ["5h 80% · hace <1 min", "good"]);
});

test("quotas: over 60 minutes says sin lectura ahora, and 401 keeps its present text", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-old-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	mkdirSync(join(home, ".claude"), { recursive: true });
	writeFileSync(join(home, ".claude", ".credentials.json"), "{}");
	let now = BASE;
	let oauthOk = true;
	let providers: ProviderQuotaReading[] = [providerReading(BASE)];
	const port = idupiInfoPort({
		home,
		now: () => now,
		readHarnessQuota: (async () => null) as never,
		readClaudeOAuthQuota: (async () => (oauthOk ? claudeSnapshot(now) : null)) as never,
		readProviderQuotas: async () => providers,
	});
	assert.equal((await port.providerQuotas!()).find((row) => row.label === "Claude")?.detail, "5h 80% · sem 93%");
	assert.equal((await port.providerQuotas!()).find((row) => row.label === "OpenRouter")?.detail, "5h 80%");
	now = BASE + 61 * MIN;
	oauthOk = false;
	providers = [providerReading(now, "clave rechazada o sin permisos (HTTP 401)")];
	const rows = await port.providerQuotas!();
	const claude = rows.find((row) => row.label === "Claude");
	const openrouter = rows.find((row) => row.label === "OpenRouter");
	assert.deepEqual(claude ? [claude.detail, claude.tone] : null, ["sin lectura ahora", "warn"]);
	assert.deepEqual(openrouter ? [openrouter.detail, openrouter.tone] : null, ["401 (renovar clave)", "bad"]);
});

test("quotas: a provider key failure keeps the last good row with its age", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "poda-quota-provider-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	let now = BASE;
	let providers: ProviderQuotaReading[] = [providerReading(BASE)];
	const port = idupiInfoPort({ home, now: () => now, readHarnessQuota: (async () => null) as never, readClaudeOAuthQuota: (async () => null) as never, readProviderQuotas: async () => providers });
	assert.equal((await port.providerQuotas!()).find((row) => row.label === "OpenRouter")?.detail, "5h 80%");
	now = BASE + 7 * MIN;
	providers = [providerReading(now, "falló la consulta de red")];
	const stale = (await port.providerQuotas!()).find((row) => row.label === "OpenRouter");
	assert.deepEqual(stale ? [stale.detail, stale.tone] : null, ["5h 80% · hace 7 min", "good"]);
	now = BASE + 61 * MIN;
	const missing = (await port.providerQuotas!()).find((row) => row.label === "OpenRouter");
	assert.deepEqual(missing ? [missing.detail, missing.tone] : null, ["sin lectura ahora", "warn"]);
});

test("quotas: an empty or rejected refresh does not wipe the rows already shown", async () => {
	let mode: "rows" | "empty" | "reject" = "rows";
	const rows = [{ label: "Claude", detail: "5h 80% · sem 93%", tone: "good" as const }];
	const h = conversationHarness({
		info: {
			providerQuotas: async () => {
				if (mode === "reject") throw new Error("network");
				return mode === "empty" ? [] : rows;
			},
		},
	});
	const settle = () => new Promise((done) => setImmediate(done));
	h.conversation.poll(BASE, true);
	await settle();
	assert.deepEqual(h.chat().providerQuotas, rows);
	mode = "empty";
	h.conversation.poll(BASE + 61_000, true);
	await settle();
	assert.deepEqual(h.chat().providerQuotas, rows, "empty refresh keeps previous rows");
	mode = "reject";
	h.conversation.poll(BASE + 122_000, true);
	await settle();
	assert.deepEqual(h.chat().providerQuotas, rows, "rejected refresh keeps previous rows");
});
