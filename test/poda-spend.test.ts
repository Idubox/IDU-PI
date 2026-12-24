import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ProviderQuotaReading } from "../src/provider-quota.js";
import { hasUsageReader, readProviderQuotaReadings } from "../src/provider-quota.js";
import type { QuotaSnapshot } from "../src/types.js";
import type { PodaAgentCall, PodaAgentInfo, PodaAgentReply } from "../src/poda/terminal/agents.js";
import { PodaConversation, type PodaConversationDeps, type PodaConversationHost } from "../src/poda/terminal/conversation.js";
import { callDelegateTool, type DelegateToolOptions } from "../src/poda/terminal/delegate-server.js";
import { needHash, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { insightAccount, type PodaInsight } from "../src/poda/terminal/insight.js";
import { turnLink } from "../src/poda/terminal/intent.js";
import { learningSummary } from "../src/poda/terminal/learning.js";
import { quotaReadingOf, type PodaQuotaReading, type QuotaReaderDeps } from "../src/poda/terminal/limits.js";
import type { PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { readTurnUsage } from "../src/poda/terminal/turn-usage.js";
import { accountUse, freeToRead, providerReadingOf, quotaUseOf, readSpendQuota, spendSource, tasksOf } from "../src/poda/terminal/spend.js";

const T0 = Date.parse("2026-12-23T12:00:00Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const HOUR = 3600;

const read = (seconds: number, windows: Record<string, number>, resets: Record<string, string> = { "5h": iso(4 * HOUR), week: iso(96 * HOUR) }): PodaQuotaReading => ({ at: iso(seconds), windows, resets });

function run(id: string, start: number, end: number, group: string, quota?: PodaDelegationRecord["quota"], extra: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return {
		v: 1, at: iso(end), kind: "run", parent: "poda-terminal:a:1", asked: "work-1", slot: "work-1", words: [], needHash: id, files: 0, labels: [],
		runId: id, ok: true, outcome: "finished", harness: "codex", model: "m", startedAt: iso(start), durationMs: (end - start) * 1000,
		source: { provider: group, account: "acc-1", group, billing: "plan" },
		...(quota ? { quota } : {}),
		...extra,
	};
}

test("spend: who is paid comes from the profile, the account is opaque and one quota has one group whatever the CLI", () => {
	const codex = spendSource({ harness: "codex", provider: "openai", model: "gpt-6.3-astra" })!;
	assert.deepEqual([codex.provider, codex.group, codex.billing], ["openai", "codex", null], "how it charges is only said by a reading");
	const gemini = spendSource({ harness: "antigravity", model: "gemini-helium-high" })!;
	const claudeInAgy = spendSource({ harness: "antigravity", model: "claude-opus-5-5-high" })!;
	assert.deepEqual([gemini.group, claudeInAgy.group], ["antigravity:gemini-models", "antigravity:claude-and-gpt-models"]);
	assert.equal(gemini.account, claudeInAgy.account, "two meters of one account");
	assert.notEqual(gemini.account, codex.account);
	assert.match(codex.account, /^acc-[0-9a-f]{10}$/);
	// The same DeepSeek, by its four ways: each provider apart, and Command Code once for its three CLIs.
	const deepseek = [
		{ harness: "opencode", model: "open-design-4be6/deepseek-v4.1-flash-1214" },
		{ harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214" },
		{ harness: "opencode", model: "opencode-go/deepseek-v4.1-flash" },
		{ harness: "commandcode", model: "deepseek/deepseek-v4.1-flash" },
		{ harness: "pi", provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" },
		{ harness: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash" },
		{ harness: "opencode", model: "commandcode/deepseek/deepseek-v4.1-flash" },
	].map((profile) => spendSource(profile)!);
	assert.deepEqual(deepseek.map((source) => source.group), ["opendesign", "vercel", "opencode-go", "commandcode", "commandcode", "commandcode", "commandcode"]);
	assert.equal(new Set(deepseek.slice(3).map((source) => source.account)).size, 1);
	assert.deepEqual(deepseek.slice(0, 4).map((source) => source.billing), [null, "api", "subscription", "plan"]);
	assert.equal(spendSource({ harness: "opencode", model: "opencode/deepseek-v4.1-flash-free" })!.free, true, "a free model is told apart");
	assert.equal("free" in codex, false);
	assert.deepEqual([spendSource({ harness: "kimi", model: "k3" })!.provider, spendSource({ harness: "" })], [null, null], "a provider nobody names is unknown");
});

test("spend: Antigravity is never asked, OpenDesign has nothing to say, and a unit test reads no key of the user", async () => {
	assert.deepEqual(["claude", "codex", "commandcode", "vercel", "opencode-go"].map(freeToRead), [true, true, true, true, true]);
	assert.deepEqual(["antigravity:gemini-models", "opendesign", "nvidia"].map(freeToRead), [false, false, false]);
	assert.equal(hasUsageReader("opendesign"), false);
	assert.equal(await readSpendQuota("vercel"), null);
});

test("spend: a provider's reading keeps percentages, renewals and balance, and nothing else", () => {
	const raw: ProviderQuotaReading = {
		provider: "vercel", label: "Vercel AI", source: "opencode-db", billingModel: "api", capturedAt: iso(0), stale: false, unknownReason: null,
		windows: [{ id: "5h", label: "5h", remainingPercent: 99.5, usedPercent: 0.5, resetsAt: iso(HOUR) }, { id: "week", label: "semana", remainingPercent: null, usedPercent: null, resetsAt: null }],
		balance: { unit: "usd", remaining: 4.2, used: 0.8, limit: 5, detail: "plan 5" }, spend: null,
	};
	assert.deepEqual(providerReadingOf(raw), { at: iso(0), windows: { "5h": 99.5 }, resets: { "5h": iso(HOUR) }, balance: { unit: "usd", remaining: 4.2, used: 0.8 } });
	assert.equal(providerReadingOf({ ...raw, unknownReason: "clave rechazada" }), null);
	assert.equal(providerReadingOf({ ...raw, windows: [], balance: null }), null, "an answer without figures is no reading");
});

test("spend: one provider is asked alone, live, and the shared cache is not touched", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-spend-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const asked: string[] = [];
	const cachePath = join(dir, "cache.json");
	const readings = await readProviderQuotaReadings({
		only: "vercel", homeDir: dir, xdgDataHome: dir, xdgConfigHome: dir, cachePath,
		readPodaKey: () => "fake-key-123456", podaKeyProviders: ["vercel", "openrouter"],
		fetchImpl: (async (url: string) => {
			asked.push(String(url));
			return new Response(JSON.stringify({ balance: "4.2", total_used: "0.8" }), { status: 200 });
		}) as typeof fetch,
	});
	assert.deepEqual([asked.length, readings.length, readings[0]!.provider], [1, 1, "vercel"]);
	assert.equal(JSON.stringify(readings).includes("fake-key"), false);
	const { existsSync } = await import("node:fs");
	assert.equal(existsSync(cachePath), false);
});

test("quota use: what the account lost is observed only when nothing else of PODA was on it", () => {
	const mine = run("A", 0, 60, "codex", { before: read(-10, { "5h": 90, week: 45 }), after: read(61, { "5h": 87, week: 45 }) });
	const uses = quotaUseOf(mine, [mine])!;
	assert.deepEqual([uses["5h"]!.kind, uses["5h"]!.amount, uses["5h"]!.step], ["observed", 3, 1]);
	assert.deepEqual([uses.week!.kind, uses.week!.amount, uses.week!.step], ["below", null, 1], "it did not move: less than a point, never zero");
	// Another screen, another agent, on the same quota at the same time.
	const other = run("B", 30, 90, "codex", undefined, { parent: "poda-terminal:b:4" });
	assert.deepEqual([quotaUseOf(mine, [mine, other])!["5h"]!.kind, quotaUseOf(mine, [mine, other])!["5h"]!.amount], ["shared", 3]);
	assert.equal(quotaUseOf(mine, [mine, other])!.week!.kind, "below", "that it did not move holds for all of them");
	assert.equal(quotaUseOf(mine, [mine, run("C", 30, 90, "vercel")])!["5h"]!.kind, "observed", "another account does not count");
	assert.equal(quotaUseOf(mine, [mine, run("D", 100, 160, "codex")])!["5h"]!.kind, "observed", "nor what came later");
	assert.equal(quotaUseOf(mine, [mine, run("E", 30, 31, "codex", undefined, { outcome: "not_started", ok: false })])!["5h"]!.kind, "observed", "nor what never worked");
	const unknown = run("F", 30, 90, "codex", undefined, { harness: "opencode", model: "deepseek" });
	delete (unknown as { source?: unknown }).source;
	assert.equal(quotaUseOf(mine, [mine, unknown])!["5h"]!.kind, "shared", "work whose account nobody knows may have been on it");
	const turn: PodaDelegationRecord = { ...run("", 0, 120, "codex"), kind: "turn", runId: undefined, durationMs: undefined, startedAt: undefined, turn: { cli: "codex", model: "m", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 120_000, usage: null, quota: null } };
	assert.equal(quotaUseOf(mine, [mine, turn])!["5h"]!.kind, "shared", "an orchestrator on the same account");
	assert.equal(quotaUseOf({ ...mine, quota: { ...mine.quota!, concurrent: true } }, [mine])!["5h"]!.kind, "shared", "known when it was written");
});

test("quota use: an old first reading is an estimate, a missing one is unknown, and a renewal is never a difference", () => {
	const of = (before: PodaQuotaReading | null, after: PodaQuotaReading | null) => {
		const record = run("A", 0, 60, "codex", { before, after });
		return quotaUseOf(record, [record]);
	};
	assert.deepEqual([of(read(-600, { "5h": 90 }), read(61, { "5h": 80 }))!["5h"]!.kind, of(read(-600, { "5h": 90 }), read(61, { "5h": 80 }))!["5h"]!.amount], ["estimated", 10]);
	assert.deepEqual([of(read(-5, { "5h": 90 }), null)!["5h"]!.kind, of(read(-5, { "5h": 90 }), null)!["5h"]!.why], ["unknown", "no_reading"]);
	assert.equal(of(null, null), null);
	assert.equal(quotaUseOf(run("old", 0, 60, "codex"), []), null, "a record from before kept no reading");
	// It renewed while it worked: 40 % before, 97 % after, and also 40 % before and 30 % after, which looks like use.
	const renewed = { "5h": iso(5 * HOUR + 30) };
	assert.equal(of(read(-5, { "5h": 40 }, { "5h": iso(30) }), read(61, { "5h": 97 }, renewed))!["5h"]!.why, "renewed");
	assert.equal(of(read(-5, { "5h": 40 }, { "5h": iso(30) }), read(61, { "5h": 30 }, renewed))!["5h"]!.why, "renewed");
	assert.equal(of(read(-5, { "5h": 40 }, { "5h": iso(2 * HOUR) }), read(61, { "5h": 30 }, renewed))!["5h"]!.why, "renewed", "renewed early by the provider");
	assert.equal(of(read(-5, { "5h": 40 }, {}), read(61, { "5h": 60 }, {}))!["5h"]!.why, "went_up", "without dates, it can only not go up");
	// A window that nobody had used renews five hours from now, whenever now is.
	const sliding = of(read(-5, { "5h": 100 }, { "5h": iso(5 * HOUR - 5) }), read(61, { "5h": 97 }, { "5h": iso(5 * HOUR + 20) }))!["5h"]!;
	assert.deepEqual([sliding.kind, sliding.amount], ["observed", 3]);
	// Figures with decimals prove finer differences.
	assert.deepEqual([of(read(-5, { "5h": 90.55 }), read(61, { "5h": 90.31 }))!["5h"]!.amount, of(read(-5, { "5h": 90.55 }), read(61, { "5h": 90.31 }))!["5h"]!.step], [0.24, 0.01]);
});

test("quota use: money is what the account says it used, and a top-up is not negative spend", () => {
	const money = (at: number, remaining: number | null, used: number | null): PodaQuotaReading => ({ at: iso(at), windows: {}, balance: { unit: "usd", remaining, used } });
	const of = (before: PodaQuotaReading, after: PodaQuotaReading) => {
		const record = run("A", 0, 60, "vercel", { before, after });
		return quotaUseOf(record, [record])!.balance!;
	};
	assert.deepEqual([of(money(-5, 5, 1), money(61, 14.98, 1.02)).amount, of(money(-5, 5, 1), money(61, 14.98, 1.02)).unit], [0.02, "usd"], "the user added ten dollars meanwhile");
	assert.equal(of(money(-5, 5, null), money(61, 15, null)).why, "went_up");
	assert.equal(of(money(-5, 5, 1), money(61, 5, 1)).kind, "below");
});

test("account use: work that overlapped on one account is counted once", () => {
	const a = run("A", 0, 60, "codex", { before: read(-5, { week: 50 }), after: read(61, { week: 47 }), concurrent: true });
	const b = run("B", 10, 100, "codex", { before: read(9, { week: 49 }), after: read(101, { week: 45 }), concurrent: true });
	const later = run("C", 400, 500, "codex", { before: read(399, { week: 40 }), after: read(501, { week: 39 }) });
	const vercel = run("D", 0, 60, "vercel", { before: read(-5, { "5h": 99.5 }), after: read(61, { "5h": 99.25 }) });
	const history = [a, b, later, vercel];
	const uses = accountUse(history, history);
	assert.deepEqual([uses.get("codex")!.week!.amount, uses.get("codex")!.week!.kind], [6, "observed"], "5 while both worked and 1 later; the 5 lost in between are of nobody here");
	assert.deepEqual([uses.get("vercel")!["5h"]!.amount], [0.25]);
	assert.equal(accountUse([a], history).get("codex")!.week!.kind, "shared", "B is not part of what is asked about");
	assert.equal(uses.get("codex")!.week!.incomplete, false);
	const unread = run("F", 600, 660, "codex");
	assert.deepEqual([accountUse([...history, unread], history).get("codex")!.week!.amount, accountUse([...history, unread], history).get("codex")!.week!.incomplete], [6, true], "work without readings is missing from the figure, and it says so");
	const broken = run("E", 0, 60, "codex", { before: read(-5, { "5h": 10 }, { "5h": iso(30) }), after: read(61, { "5h": 99 }, { "5h": iso(5 * HOUR) }) });
	assert.deepEqual([accountUse([broken], [broken]).get("codex")!["5h"]!.kind, accountUse([broken], [broken]).get("codex")!["5h"]!.incomplete], ["unknown", true]);
});

test("reading: one meter of a CLI with several, with its renewals", () => {
	const window = (remainingPercent: number, resetsAt: string | null) => ({ remainingPercent, resetsAt, resetsInSeconds: null, windowSeconds: null });
	const snapshot: QuotaSnapshot = {
		source: "agy", harness: "antigravity", billingModel: "plan", plan: null, capturedAt: iso(0), stale: false, unknownReason: null,
		meters: {
			"gemini-models": { id: "gemini-models", label: "Gemini Models", windows: { "5h": window(80.125, iso(HOUR)), week: window(70, null) } },
			"claude-and-gpt-models": { id: "claude-and-gpt-models", label: "Claude and GPT models", windows: { week: window(20, null) } },
		},
	};
	assert.deepEqual(quotaReadingOf(snapshot, "gemini-models"), { at: iso(0), windows: { "5h": 80.13, week: 70 }, resets: { "5h": iso(HOUR) } });
	assert.equal(quotaReadingOf(snapshot, "otro"), null);
});

test("task: a message goes on with the last one only when the whole of it says so", () => {
	for (const text of ["continúa", "Sigue desde donde quedaste", "ok, continúa por favor", "sí", "Dale", "sí, hazlo", "continue", "perfecto, sigamos", "continúa con lo pendiente"]) assert.equal(turnLink(text), "continuation", text);
	for (const text of ["reintenta", "inténtalo de nuevo", "vuelve a intentarlo, por favor", "try again"]) assert.equal(turnLink(text), "retry", text);
	for (const text of ["no funciona", "sigue fallando", "eso está mal"]) assert.equal(turnLink(text), "correction", text);
	for (const text of ["continúa con el login", "sigue con la otra tarea", "sí, pero antes arregla el menú", "perfecto", "gracias", "no", "ahora revisa el instalador", ""]) assert.equal(turnLink(text), null, text);
	assert.equal(turnLink("revisa el instalador", true), "retry", "the same message again");
});

test("suggestion: what Claude Code reports of the small call is kept, and nothing is made up without it", () => {
	const account = insightAccount({ type: "result", subtype: "success", is_error: false, result: "{}", total_cost_usd: 0.001, usage: { input_tokens: 900, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 40 } })!;
	assert.deepEqual([account.newInput, account.cacheWrite, account.cacheRead, account.costUsd], [900, 10, 20, 0.001]);
	assert.equal(insightAccount({}), null);
});

// ------------------------------------------------------------ the tool

const AGENTS: readonly PodaAgentInfo[] = [
	{ slot: "work-1", harness: "codex", model: "openai/gpt-6.3-astra", effort: null, role: "Trabajo", canWrite: false, account: "codex" },
	{ slot: "work-2", harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214", effort: null, role: "Trabajo", canWrite: false, account: null },
	{ slot: "arch-1", harness: "antigravity", model: "gemini-helium-high", effort: null, role: "Arquitectura", canWrite: false, account: "antigravity" },
];

function toolSetup(t: TestContext, limits: Omit<QuotaReaderDeps, "home">, replies: Partial<PodaAgentReply>[] = [], extra: Partial<DelegateToolOptions> = {}) {
	const root = mkdtempSync(join(tmpdir(), "poda-spend-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const records: PodaDelegationRecord[] = [];
	let sent = 0;
	const options: DelegateToolOptions = {
		port: {
			list: () => AGENTS,
			send: ({ slot }): PodaAgentCall => {
				const agent = AGENTS.find((candidate) => candidate.slot === slot)!;
				const reply: PodaAgentReply = { ok: true, text: `hecho por ${slot}`, slot, harness: agent.harness, model: agent.model.split("/").at(-1)!, sessionId: null, durationMs: 20, tokens: null, notes: [], runId: `IDU-${++sent}`, ...replies[sent - 1] };
				return { cancel: () => {}, done: new Promise((done) => setTimeout(() => done(reply), 20)) };
			},
		},
		workingDir: root,
		clean: false,
		parent: "poda-terminal:x:1",
		orchestratorAccount: "claude",
		ledger: { record: (entry) => void records.push(entry), history: () => records },
		limits: { home: root, ...limits },
		...extra,
	};
	return { options, records, sent: () => sent };
}

const snapshotOf = (harness: string, fiveHour: number, week: number, capturedAt = new Date().toISOString()): QuotaSnapshot => ({
	source: harness, harness, billingModel: "plan", plan: null, capturedAt, stale: false, unknownReason: null,
	meters: { plan: { id: "plan", label: "plan", windows: { "5h": { remainingPercent: fiveHour, resetsAt: new Date(Date.now() + HOUR * 1000).toISOString(), resetsInSeconds: null, windowSeconds: null }, week: { remainingPercent: week, resetsAt: new Date(Date.now() + 90 * HOUR * 1000).toISOString(), resetsInSeconds: null, windowSeconds: null } } } },
});

test("delegation: a run keeps its provider, its account and every window before and after, asking each account once", async (t) => {
	let reads = 0;
	const { options, records } = toolSetup(t, {
		readQuota: async (account) => {
			if (account !== "codex") return null;
			reads += 1;
			return reads === 1 ? snapshotOf("codex", 90, 45) : snapshotOf("codex", 87, 44);
		},
	});
	await callDelegateTool({ need: "haz algo", agent: "work-1" }, options);
	const record = records.find((entry) => entry.kind === "run")!;
	assert.deepEqual([record.source!.provider, record.source!.group, record.source!.billing], ["openai", "codex", "plan"]);
	assert.deepEqual([record.quota!.before!.windows, record.quota!.after!.windows], [{ "5h": 90, week: 45 }, { "5h": 87, week: 44 }]);
	assert.ok(record.quota!.before!.resets!.week);
	assert.equal("concurrent" in record.quota!, false);
	assert.equal(reads, 2, "the reading of /limite serves for the record too");
	const uses = quotaUseOf(record, records)!;
	assert.deepEqual([uses["5h"]!.kind, uses["5h"]!.amount, uses.week!.kind, uses.week!.amount], ["observed", 3, "observed", 1]);
});

test("delegation: a recent reading is needed, so an old one is asked again while the agent already works", async (t) => {
	const old = new Date(Date.now() - 5 * 60_000).toISOString();
	let reads = 0;
	const { options, records } = toolSetup(t, {
		readQuota: async (account) => {
			if (account !== "codex") return null;
			reads += 1;
			return reads === 1 ? snapshotOf("codex", 95, 46, old) : snapshotOf("codex", reads === 2 ? 90 : 88, 45);
		},
	});
	await callDelegateTool({ need: "haz algo", agent: "work-1" }, options);
	assert.deepEqual([reads, records[0]!.quota!.before!.windows["5h"], records[0]!.quota!.after!.windows["5h"]], [3, 90, 88]);
});

test("delegation: a provider with its own key is read too, and the reading after a run serves the next one", async (t) => {
	const asked: string[] = [];
	const { options, records } = toolSetup(t, {
		readProvider: async (provider) => {
			asked.push(provider);
			const used = 1 + asked.length / 100;
			return { provider, label: provider, source: "opencode-db", billingModel: "api", windows: [], balance: { unit: "usd", remaining: 5 - used, used, limit: null }, spend: null, capturedAt: new Date().toISOString(), stale: false, unknownReason: null };
		},
	});
	await callDelegateTool({ need: "uno", agent: "work-2" }, options);
	await callDelegateTool({ need: "dos", agent: "work-2" }, options);
	assert.deepEqual(asked, ["vercel", "vercel", "vercel"], "before, after, and only after");
	assert.deepEqual(records.map((record) => [record.source!.provider, record.source!.billing, quotaUseOf(record, records)!.balance!.amount]), [["vercel", "api", 0.01], ["vercel", "api", 0.01]]);
});

test("delegation: Antigravity keeps only its last known reading and is never asked for another", async (t) => {
	const fresh: boolean[] = [];
	const old = new Date(Date.now() - 3 * HOUR * 1000).toISOString();
	const agy: QuotaSnapshot = { ...snapshotOf("antigravity", 100, 68, old), meters: { "gemini-models": { id: "gemini-models", label: "Gemini Models", windows: { week: { remainingPercent: 68, resetsAt: null, resetsInSeconds: null, windowSeconds: null } } } } };
	const { options, records } = toolSetup(t, { readQuota: async (_account, live) => (fresh.push(live), agy) });
	await callDelegateTool({ need: "piensa", agent: "arch-1" }, options);
	const [record] = records;
	assert.deepEqual([record!.source!.group, record!.quota!.before!.at, record!.quota!.after], ["antigravity:gemini-models", old, null]);
	assert.equal(quotaUseOf(record!, records)!.week!.kind, "unknown");
});

test("delegation: the profile that idu-pi ran decides who was paid, and the orchestrator's own account is shared", async (t) => {
	const moved = toolSetup(t, { readQuota: async () => null, readProvider: async () => null }, [{ harness: "opencode", ranSlot: "work-2", profile: { harness: "opencode", model: "opencode-go/deepseek-v4.1-flash" } }]);
	await callDelegateTool({ need: "haz algo", agent: "work-1" }, moved.options);
	assert.deepEqual([moved.records[0]!.source!.group, moved.records[0]!.source!.billing, "quota" in moved.records[0]!], ["opencode-go", "subscription", false], "without a reading nothing is written");
	let reads = 0;
	const same = toolSetup(t, { readQuota: async (account) => (account === "codex" ? snapshotOf("codex", 90 - reads++, 45) : null) }, [], { orchestratorAccount: "codex" });
	await callDelegateTool({ need: "haz algo", agent: "work-1" }, same.options);
	assert.equal(same.records[0]!.quota!.concurrent, true);
	assert.equal(quotaUseOf(same.records[0]!, same.records)!["5h"]!.kind, "shared");
});

test("delegation: the same request after one that did not end well is a retry, and a new round of it is not", async (t) => {
	const { options, records } = toolSetup(t, {}, [{ ok: false, outcome: "failed" }]);
	await callDelegateTool({ need: "Arregla el menú", agent: "work-1" }, options);
	const next = { ...options, parent: "poda-terminal:x:2" };
	await callDelegateTool({ need: "arregla el menu", agent: "work-2" }, next);
	await callDelegateTool({ need: "arregla el menú", agent: "work-2" }, { ...options, parent: "poda-terminal:x:3" });
	await callDelegateTool({ need: "arregla el menú", agent: "work-2" }, { ...options, parent: "poda-terminal:otra:1" });
	assert.deepEqual(records.map((record) => record.retry), [undefined, { of: "IDU-1", after: "failed" }, undefined, undefined]);
});

// ------------------------------------------------------------ the conversation

function conversation(limits?: QuotaReaderDeps, cli: "claude" | "codex" = "claude", records: PodaDelegationRecord[] = []) {
	let chat: PodaChatState;
	let answer: ((reply: PodaOrchestratorReply) => void) | null = null;
	let suggest: ((value: PodaInsight | null) => void) | null = null;
	const host: PodaConversationHost = { chat: () => chat, setChat: (change) => void (chat = { ...chat, ...change }), notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {} };
	const deps: PodaConversationDeps = {
		agents: {
			list: () => AGENTS,
			send: ({ slot }) => ({ cancel: () => {}, done: Promise.resolve({ ok: true, text: "hola", slot, harness: "opencode", model: "deepseek-v4.1-flash-1214", sessionId: null, durationMs: 5, tokens: null, notes: [], runId: "IDU-9", outcome: "finished", profile: { harness: "opencode", model: "vercel/deepseek/deepseek-v4.1-flash-1214" } } satisfies PodaAgentReply) }),
		},
		orchestrator: { clis: () => [{ name: cli, available: true, clean: true }], send: () => ({ cancel: () => {}, done: new Promise<PodaOrchestratorReply>((done) => void (answer = done)) }) },
		info: { status: async () => [], sessions: () => [], quota: async () => [], runs: () => [], runOutput: () => ({ status: "completed", text: "" }), stopRuns: async () => [], changes: async () => [], diff: async () => "", list: async () => "", copy: async () => true, cliSessions: () => [], sessionTail: () => [] },
		insight: { ask: () => ({ cancel: () => {}, done: new Promise<PodaInsight | null>((done) => void (suggest = done)) }) },
		workingDir: "C:/proyecto", branch: null, isSecret: () => false, guardOk: () => true,
		learning: () => records,
		delegations: { record: (entry) => void records.push(entry), history: () => records },
		...(limits ? { limits } : {}),
	};
	const port = new PodaConversation(host, deps);
	chat = port.initialChat();
	if (cli !== chat.orchestrator.cli) chat = { ...chat, orchestrator: { ...chat.orchestrator, cli } };
	const settle = async (): Promise<void> => {
		for (let tries = 0; tries < 4; tries++) await new Promise((done) => setImmediate(done));
	};
	const say = async (text: string): Promise<void> => {
		port.paste(text);
		port.press("\r", { name: "return" });
		await settle();
	};
	const reply = async (fields: Partial<PodaOrchestratorReply> = {}): Promise<void> => {
		answer!({ ok: true, text: "listo", slot: "claude", harness: "claude", model: "sonnet", sessionId: "s", durationMs: 10, tokens: null, notes: [], contextTokens: null, ...fields });
		await settle();
	};
	return { port, records, say, reply, settle, cost: () => chat.cost, suggest: async (value: PodaInsight | null) => (suggest!(value), settle()), turns: () => records.filter((record) => record.kind === "turn") };
}

test("conversation: each message is a turn, and only words that tie it to the last one keep the task", async () => {
	const c = conversation();
	for (const text of ["arregla el menú", "continúa", "no funciona", "ahora revisa el instalador", "reintenta"]) {
		await c.say(text);
		await c.reply();
	}
	const [first, second, third, fourth, fifth] = c.turns();
	assert.equal(new Set(c.turns().map((turn) => turn.parent)).size, 5);
	assert.deepEqual([first!.task, first!.link], [first!.parent, undefined]);
	assert.deepEqual([second!.task, second!.link], [first!.parent, { kind: "continuation", turn: first!.parent }]);
	assert.deepEqual([third!.task, third!.link], [first!.parent, { kind: "correction", turn: second!.parent }]);
	assert.deepEqual([fourth!.task, fourth!.link], [fourth!.parent, undefined]);
	assert.deepEqual([fifth!.task, fifth!.link!.kind], [fourth!.parent, "retry"]);
	assert.equal(tasksOf(c.records).get(third!.parent!), first!.parent);
	const old = { ...first!, parent: "poda-terminal:viejo:1" };
	delete (old as { task?: string }).task;
	assert.equal(tasksOf([old]).get("poda-terminal:viejo:1"), "poda-terminal:viejo:1", "an old turn is a task of its own");
	await c.say("/nueva");
	await c.say("continúa");
	await c.reply();
	assert.equal(c.turns().at(-1)!.link, undefined, "another conversation has nothing to go on with");
	assert.equal(JSON.stringify(c.records).includes("menú"), false, "what the user wrote is not kept");
});

test("conversation: the suggestion and an agent of the user are kept apart, and an unread one is unknown", async () => {
	const c = conversation();
	await c.say("hola");
	await c.reply();
	await c.suggest({ recap: "r", suggestion: "s", costUsd: 0.001, account: insightAccount({ type: "result", result: "{}", total_cost_usd: 0.001, usage: { input_tokens: 900, output_tokens: 40 } }) });
	await c.say("otra");
	await c.reply();
	await c.suggest(null);
	await c.say("@work-2 mira esto");
	const aux = c.records.filter((record) => record.kind === "aux");
	assert.deepEqual(aux.map((record) => [record.aux, record.parent === null, record.source!.group, record.accounting?.newInput, record.ok]), [["suggestion", false, "claude", 900, true], ["suggestion", false, "claude", undefined, false], ["specialist", false, "vercel", undefined, true]]);
	assert.deepEqual([aux[0]!.parent, aux[1]!.parent], c.turns().map((turn) => turn.parent), "each one with the turn it followed");
	assert.equal(learningSummary(c.records, Date.now()), learningSummary([], Date.now()), "nothing is learned from them");
});

test("conversation: the cost at the top does not add the whole session again at every turn", async () => {
	const c = conversation();
	const turnUsage = (total: number, resumed: boolean) => readTurnUsage("claude", [JSON.stringify({ type: "result", total_cost_usd: total, usage: { input_tokens: 10, output_tokens: 5 }, modelUsage: { "claude-unlisted": { inputTokens: resumed ? 20 : 10, outputTokens: resumed ? 10 : 5, costUSD: total } } })], { resumed });
	await c.say("uno");
	await c.reply({ costUsd: 1, turnUsage: turnUsage(1, false) });
	assert.equal(c.cost(), 1);
	await c.say("dos");
	await c.reply({ costUsd: 1.5, turnUsage: turnUsage(1.5, true) });
	assert.equal(c.cost(), 1.5, "1.5 is of both turns: this one is the difference");
	assert.deepEqual([c.turns()[1]!.turn!.usage!.costUsd, c.turns()[1]!.turn!.usage!.costOrigin], [0.5, "claude"]);
});

/** What a session of Claude says when a turn ends: its own tokens, and the total of the session by model. */
const claudeTurn = (own: number, models: Record<string, [output: number, cost: number]>, resumed: boolean) =>
	readTurnUsage(
		"claude",
		[
			JSON.stringify({
				type: "result",
				total_cost_usd: Object.values(models).reduce((sum, [, cost]) => sum + cost, 0),
				usage: { input_tokens: 1, output_tokens: own, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
				modelUsage: Object.fromEntries(Object.entries(models).map(([model, [output, cost]]) => [model, { inputTokens: 1, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: cost }])),
			}),
		],
		{ resumed },
	);
const costs = (c: ReturnType<typeof conversation>) => c.turns().map((record) => record.turn!.usage!.costUsd);

test("conversation: each turn of a resumed Claude session costs the difference, also after a restart of PODA", async () => {
	const c = conversation();
	await c.say("uno");
	await c.reply({ turnUsage: claudeTurn(100, { opus: [100, 1] }, false) });
	await c.say("dos");
	// Another model worked too: a helper, a native subagent or a change of model. What it spent is of this turn.
	await c.reply({ turnUsage: claudeTurn(50, { opus: [150, 1.25], haiku: [900, 0.1] }, true) });
	await c.say("tres");
	await c.reply({ turnUsage: claudeTurn(10, { opus: [160, 1.3], haiku: [900, 0.1] }, true) });
	assert.deepEqual(costs(c), [1, 0.35, 0.05]);
	const [, second, third] = c.turns();
	assert.deepEqual(Object.entries(second!.turn!.usage!.models!).map(([model, usage]) => [model, usage.output, usage.costUsd]), [["opus", 50, 0.25], ["haiku", 900, 0.1]]);
	assert.deepEqual(Object.keys(third!.turn!.usage!.models!), ["opus"], "one that did not work in this turn has no part in it");
	assert.equal(c.cost().toFixed(6), "1.400000");
	assert.equal(JSON.stringify(c.records).includes('"session":{"costUsd"'), false, "the total of the session is not among the figures of the turn");
	assert.equal(c.turns()[2]!.turn!.session!.spent!.costUsd.toFixed(6), "1.400000");

	// PODA opened again on the same session: only the record knows what it had spent.
	const again = conversation(undefined, "claude", [...c.records]);
	(again.port as unknown as { orchestratorSession: string }).orchestratorSession = "s";
	await again.say("cuatro");
	await again.reply({ turnUsage: claudeTurn(20, { opus: [180, 1.5], haiku: [900, 0.1] }, true) });
	assert.equal(costs(again).at(-1), 0.2);
});

test("conversation: without a total to compare with, a resumed Claude turn has no cost of its own and none is made up", async () => {
	const first = async () => {
		const c = conversation();
		await c.say("uno");
		await c.reply({ turnUsage: claudeTurn(100, { opus: [100, 1] }, false) });
		await c.say("dos");
		return c;
	};
	// Cut before Claude gave its figures: what it had counted is in the record, so the next one cannot take the difference.
	const cut = await first();
	await cut.reply({ ok: false, sessionId: "s", turnUsage: readTurnUsage("claude", [JSON.stringify({ type: "assistant", message: { id: "m", model: "opus", usage: { input_tokens: 40, output_tokens: 1 } } })], { resumed: true }) });
	await cut.say("tres");
	await cut.reply({ turnUsage: claudeTurn(10, { opus: [500, 3] }, true) });
	await cut.say("cuatro");
	await cut.reply({ turnUsage: claudeTurn(10, { opus: [510, 3.5] }, true) });
	assert.deepEqual(costs(cut), [1, null, null, 0.5], "and the one after goes on from there");
	// Cut before it did anything: nothing was counted, so the next one has it all.
	const nothing = await first();
	await nothing.reply({ ok: false, sessionId: "s" });
	await nothing.say("tres");
	await nothing.reply({ turnUsage: claudeTurn(10, { opus: [120, 1.2] }, true) });
	assert.equal(nothing.turns().at(-1)!.turn!.usage!.costUsd, 0.2);
	// The counter started again: lower than before, without a model it had, or with less than what the turn itself did.
	for (const models of [{ opus: [40, 0.4] }, { haiku: [900, 5] }, { opus: [120, 1.1] }] as Record<string, [number, number]>[]) {
		const c = await first();
		await c.reply({ turnUsage: claudeTurn(40, models, true) });
		assert.deepEqual(costs(c), [1, null], JSON.stringify(models));
	}
	// Another session: what the last one spent says nothing of it.
	const other = await first();
	other.records[0] = { ...other.records[0]!, turn: { ...other.records[0]!.turn!, session: { ...other.records[0]!.turn!.session!, id: "otra" } } };
	await other.reply({ turnUsage: claudeTurn(10, { opus: [110, 1.1] }, true) });
	assert.deepEqual(costs(other), [1, 0.1], "this screen saw the turn before");
	// Claude went on in another session: its counter may be another one, however much it says.
	const moved = await first();
	await moved.reply({ sessionId: "t", turnUsage: claudeTurn(10, { opus: [500, 3] }, true) });
	await moved.say("tres");
	await moved.reply({ sessionId: "t", turnUsage: claudeTurn(10, { opus: [510, 3.5] }, true) });
	assert.deepEqual(costs(moved), [1, null, 0.5]);
	// The record of the turn before could not be written: the total that this screen saw is newer than the one there.
	const lost = await first();
	await lost.reply({ turnUsage: claudeTurn(20, { opus: [120, 1.5] }, true) });
	lost.records.pop();
	lost.records[0] = { ...lost.records[0]!, at: new Date(Date.now() - 60_000).toISOString() };
	await lost.say("tres");
	await lost.reply({ turnUsage: claudeTurn(10, { opus: [130, 1.75] }, true) });
	assert.equal(costs(lost).at(-1), 0.25);
});

test("conversation: a resumed Codex turn counts its own tokens, not those of the whole conversation", async () => {
	const c = conversation(undefined, "codex");
	const turnUsage = (input: number, output: number, resumed: boolean) => readTurnUsage("codex", [JSON.stringify({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } })], { resumed });
	await c.say("uno");
	await c.reply({ slot: "codex", harness: "codex", turnUsage: turnUsage(1000, 50, false) });
	await c.say("dos");
	await c.reply({ slot: "codex", harness: "codex", turnUsage: turnUsage(2200, 90, true) });
	assert.deepEqual(c.turns().map((record) => record.turn?.usage?.account?.newInput), [1000, 1200]);
});

test("conversation: a turn waits for its last reading without holding the answer, and closing PODA does not lose it", async () => {
	let reads = 0;
	const c = conversation({ readQuota: async (account) => (account === "claude" ? snapshotOf("claude", 80 - 2 * reads++, 81) : null) });
	await c.say("hola");
	await c.reply();
	const [turn] = c.turns();
	assert.deepEqual([reads, turn!.turn!.quota!.before!.windows["5h"], turn!.turn!.quota!.after!.windows["5h"], turn!.source!.billing], [2, 80, 78, "plan"]);
	assert.equal(quotaUseOf(turn!, c.records)!["5h"]!.kind, "observed");

	let asked = 0;
	const slow = conversation({ readQuota: () => (asked++, new Promise(() => {})) });
	await slow.say("hola");
	await slow.reply();
	assert.deepEqual([asked, slow.turns().length], [2, 0], "it is still being asked");
	await slow.port.cancelAndWait();
	assert.deepEqual([slow.turns().length, slow.turns()[0]!.turn!.quota], [1, null]);
	assert.equal(slow.turns()[0]!.needHash, "");
	assert.notEqual(needHash("hola"), "");
});
