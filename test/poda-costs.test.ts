import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { costBreakdown, costParts, modelName, priceBook, pricedLedger, recordsOfTask, workCost, type PriceBook } from "../src/poda/terminal/costs.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { resultsSummary } from "../src/poda/terminal/results.js";
import { tasksSummary } from "../src/poda/terminal/task-view.js";
import { tokenAccount, type TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { readTurnUsage, turnTotals, type TurnUsage } from "../src/poda/terminal/turn-usage.js";

const T0 = Date.parse("2026-12-23T12:00:00Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

/** The rates that the real lists had on 2026-12-23. */
const MODELS_DEV = {
	openai: { models: { "gpt-6.3-astra": { cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10, tiers: [{ input: 16, output: 60, tier: { type: "context", size: 272000 } }] } } } },
	vercel: { models: { "deepseek/deepseek-v4.1-flash-1214": { cost: { input: 0.3, output: 1.2, cache_read: 0.007 } } } },
	plan: { models: { "deepseek-v4.1-flash-1214": { cost: { input: 0, output: 0 } } } },
};

function book(t: { after(fn: () => void): void }): PriceBook {
	const homeDir = mkdtempSync(join(tmpdir(), "poda-costs-"));
	t.after(() => rmSync(homeDir, { recursive: true, force: true }));
	const dir = join(homeDir, ".commandcode", "cache", "model-catalog", "v1");
	mkdirSync(dir, { recursive: true });
	const data = [
		{ id: "claude-opus-5-6", pricing: { inputCost: 4, outputCost: 20, cacheReadCost: 0.2, cacheWriteCost: 5, cacheWrite1hCost: 8 } },
		{ id: "google/gemini-helium", pricing: { inputCost: 1.5, outputCost: 7.5, cacheReadCost: 0.075 } },
		{ id: "deepseek/deepseek-v4.1-flash", pricing: { inputCost: 0.15, outputCost: 0.6, cacheReadCost: 0.003 } },
	];
	writeFileSync(join(dir, "catalog.json"), JSON.stringify({ body: { data } }));
	return priceBook({ homeDir, iduHome: join(homeDir, ".idu"), modelsDevJson: MODELS_DEV });
}

const account = (harness: string, tokens: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }, cost: number | null = null): TokenAccount =>
	tokenAccount(harness, {
		harness, captured: true, incomplete: false, reportedCostUsd: cost,
		tokens: { inputTokens: tokens.input ?? null, outputTokens: tokens.output ?? null, reasoningTokens: null, cacheReadTokens: tokens.cacheRead ?? null, cacheWriteTokens: tokens.cacheWrite ?? null, totalTokens: null },
	})!;

const OPEN_DESIGN = "open-design-4be6/deepseek-v4.1-flash-1214";
const VERCEL = "vercel/deepseek/deepseek-v4.1-flash-1214";
const P = "poda-terminal:a:1";

function run(id: string, slot: string, harness: string, model: string, accounting: TokenAccount | null, extra: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return {
		v: 1, at: iso(60), kind: "run", parent: P, asked: slot, slot, ranSlot: slot, words: [], needHash: id, files: 0, labels: [],
		runId: id, ok: true, outcome: "finished", harness, model, startedAt: iso(0), durationMs: 60_000,
		...(accounting ? { accounting } : {}),
		...extra,
	};
}

function turn(parent: string, cli: string, model: string, usage: TurnUsage | null, extra: Partial<PodaDelegationRecord> = {}, resumed = false, ok = true): PodaDelegationRecord {
	return {
		v: 1, at: iso(100), kind: "turn", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [],
		turn: { cli, model, effort: "auto", ok, cancelled: false, violation: false, resumed, wallMs: 100_000, usage, quota: null },
		...extra,
	};
}

const usageOf = (value: TokenAccount | null, extra: Partial<TurnUsage> = {}): TurnUsage => ({ ...readTurnUsage("codex", []), account: value, partial: false, ...extra });

test("cost: what the CLI reports is kept, and a zero for tokens spent is no cost but a price it does not know", (t) => {
	const prices = book(t);
	const tokens = { input: 100_000, output: 10_000, cacheRead: 1_000_000 };
	assert.deepEqual(workCost(account("opencode", tokens, 0.04), { provider: "vercel", model: VERCEL }, prices), { usd: 0.04, kind: "reported" });
	assert.deepEqual(
		workCost(account("opencode", tokens, 0), { provider: "opendesign", model: OPEN_DESIGN }, prices),
		{ usd: 0.049, kind: "estimated", list: "vercel", reference: true },
		"OpenDesign publishes no price: that of another seller, and it says so",
	);
	assert.deepEqual(workCost(account("opencode", tokens, 0), { provider: "opencode", model: "opencode/x-free", free: true }, prices), { usd: 0, kind: "reported" }, "a free model does cost zero");
	assert.deepEqual(workCost(account("opencode", { input: 0, output: 0 }, 0), { provider: "vercel", model: VERCEL }, prices), { usd: 0, kind: "reported" });
	assert.deepEqual(workCost(account("opencode", tokens), { provider: "acme", model: "acme/unheard-of" }, prices), { usd: null, kind: "unknown", why: "no_price" });
	assert.deepEqual(workCost(null, { provider: "vercel", model: VERCEL }, prices), { usd: null, kind: "unknown", why: "no_tokens" });
	assert.equal(workCost(account("commandcode", { input: 100_000, output: 10 }), { provider: "commandcode", model: "deepseek/deepseek-v4.1-flash" }, prices).why, "no_tokens", "how much was cache is not known");
});

test("cost: cache is charged at its own rates, once, and a missing piece makes it a lower bound", (t) => {
	const prices = book(t);
	const opus = { provider: "anthropic", model: "claude-opus-5-6" };
	const written = account("claude", { input: 1_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 100_000 });
	// 0.004 + 0.2 + 0.2 and the written cache: 0.5 for five minutes, 0.8 for one hour.
	assert.deepEqual(workCost({ ...written, cacheWrite1h: 100_000 }, opus, prices), { usd: 1.204, kind: "estimated", list: "commandcode", reference: true });
	assert.equal(workCost({ ...written, cacheWrite1h: 0 }, opus, prices).usd, 0.904);
	assert.deepEqual([workCost(written, opus, prices).usd, workCost(written, opus, prices).atLeast], [0.904, true], "for how long is not known");
	// Codex counts the cache inside the input: 60k new and 40k read, not 100k and 40k. It does not say what it wrote.
	const codex = workCost(account("codex", { input: 100_000, output: 1_000, cacheRead: 40_000 }), { provider: "openai", model: "gpt-6.3-astra" }, prices);
	assert.deepEqual([codex.usd, codex.kind, codex.atLeast, codex.reference], [0.536, "estimated", true, undefined]);
	const said = workCost(account("codex", { input: 100_000, output: 1_000, cacheRead: 40_000, cacheWrite: 60_000 }), { provider: "openai", model: "gpt-6.3-astra" }, prices);
	assert.deepEqual([said.usd, said.atLeast], [0.656, undefined], "already in the input: only the difference is added");
	const long = workCost(account("codex", { input: 900_000, output: 1_000, cacheRead: 800_000, cacheWrite: 0 }), { provider: "openai", model: "gpt-6.3-astra" }, prices);
	assert.equal(long.atLeast, true, "some request may have passed the size where it costs more");
	const short = workCost(account("codex", { input: 900_000, output: 1_000, cacheRead: 800_000, cacheWrite: 0 }), { provider: "openai", model: "gpt-6.3-astra", peakContext: 90_000 }, prices);
	assert.equal(short.atLeast, undefined);
});

test("price book: the seller first, then the maker and other sellers; a plan listed at zero is no price", (t) => {
	const prices = book(t);
	const of = (provider: string | null, model: string) => {
		const found = prices.find(provider, model);
		return found ? [found.list, found.own, found.price.inputPer1M] : null;
	};
	assert.deepEqual(of("vercel", VERCEL), ["vercel", true, 0.3]);
	assert.deepEqual(of("commandcode", "commandcode/deepseek/deepseek-v4.1-flash"), ["commandcode", true, 0.15]);
	assert.deepEqual(of("commandcode", "deepseek/deepseek-v4.1-flash"), ["commandcode", true, 0.15]);
	assert.deepEqual(of("openai", "gpt-6.3-astra"), ["openai", true, 8]);
	assert.deepEqual(of("antigravity", "gemini-helium-high"), ["commandcode", false, 1.5], "the effort is not part of the model");
	assert.deepEqual(of("plan", "plan/deepseek-v4.1-flash-1214"), ["vercel", false, 0.3]);
	assert.deepEqual([of(null, "auto"), of(null, ""), of(null, "opus")], [null, null, null]);
	assert.deepEqual([OPEN_DESIGN, VERCEL, "deepseek-v4.1-flash-1214"].map(modelName), Array(3).fill("deepseek-v4.1-flash-1214"));
});

test("cost: a resumed Claude session gives its whole cost at every turn, and that is not the cost of the turn", (t) => {
	const prices = book(t);
	const line = JSON.stringify({
		type: "result", subtype: "success", total_cost_usd: 40,
		usage: { input_tokens: 1_000, output_tokens: 10_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 100_000, cache_creation: { ephemeral_1h_input_tokens: 100_000, ephemeral_5m_input_tokens: 0 } },
		modelUsage: { "claude-opus-5-6": { inputTokens: 90_000, outputTokens: 900_000, cacheReadInputTokens: 66_000_000, cacheCreationInputTokens: 2_500_000, costUSD: 40 } },
	});
	const usage = readTurnUsage("claude", [line], { resumed: true });
	assert.equal(usage.account?.cacheWrite1h, 100_000);
	const [part] = costParts([turn(P, "claude", "opus", usage, {}, true)], [], prices);
	assert.deepEqual([part!.cost.usd, part!.cost.kind, part!.model, part!.cacheRead], [1.204, "estimated", "claude-opus-5-6", 1_000_000]);
	// A record from before PODA told them apart: it kept the total of the session as if it were of the turn.
	const old: TurnUsage = { ...readTurnUsage("claude", [line], { resumed: false }), resumed: true };
	assert.equal(old.account?.costUsd, 40);
	assert.equal(costParts([turn(P, "claude", "opus", old, {}, true)], [], prices)[0]!.cost.usd, 1.204);
	assert.equal(turnTotals([turn(P, "claude", "opus", old, {}, true)], P).costUsd, null, "nor in the totals of the turn: 40 is what the session spent");
	// The first turn of a session is its whole cost.
	// A helper model whose price Claude Code does not know says zero: it is unknown, and the total, a lower bound.
	const model = (costUsd: number) => ({ newInput: 1_000, cacheRead: 0, cacheWrite: 0, output: 100, costUsd });
	const mixed = turn(P, "claude", "opus", { ...readTurnUsage("claude", [line], { resumed: false }), models: { "claude-opus-5-6": model(0.25), "unheard-of": model(0) } });
	assert.deepEqual(costParts([mixed], [], prices).map((one) => one.cost), [{ usd: 0.25, kind: "reported" }, { usd: null, kind: "unknown", why: "no_price" }]);
	assert.equal(costBreakdown([mixed], [], prices).total.unpriced, 1);
	assert.deepEqual(costParts([turn(P, "claude", "opus", readTurnUsage("claude", [line], { resumed: false }))], [], prices)[0]!.cost, { usd: 40, kind: "reported" });
});

test("results: the average of the orchestrator and its row are the same money: no total of a session, no turn twice, and it says how many turns it knows", (t) => {
	const prices = book(t);
	const at = (minutes: number) => ({ at: iso(minutes * 60) });
	const waits = (waitingMs: number | null) => ({ times: { toolsMs: null, waitingMs, modelMs: null, subagentsMs: null, subagentsUnionMs: null } });
	const tokens = { ...account("claude", { input: 1_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 100_000 }), cacheWrite1h: 100_000 };
	const claude = (costUsd: number | null, extra: Partial<TurnUsage>) => usageOf({ ...tokens, costUsd }, { model: "claude-opus-5-6", requests: 1, ...extra });
	// From before PODA knew it: the 40 of its session, as if they were of the turn. At the prices of the list it cost 1.204.
	const old = turn("p:1", "claude", "opus", claude(40, waits(null)), at(1), true);
	const resumed = turn("p:2", "claude", "opus", claude(null, { accumulated: true, ...waits(20_000) }), at(2), true);
	const own = turn("p:3", "claude", "opus", claude(0.5, { accumulated: false, ...waits(30_000) }), at(3), true);
	const first = turn("p:4", "claude", "opus", claude(0.7, waits(10_000)), at(4), false);
	const noCost = turn("p:5", "codex", "unheard-of", usageOf(account("codex", { input: 1_000, output: 10 }), { requests: 1, ...waits(0) }), at(5));
	const history = [old, resumed, own, own, first, noCost];
	const now = T0 + 3_600_000;
	const flat = (text: string) => text.replace(/\s+/g, " ");

	const head = flat(resultsSummary(history, [], now, prices));
	const row = costBreakdown(history, history, prices).byFunction.find((one) => one.key === "orchestrator")!;
	assert.deepEqual([row.usd, row.jobs, row.unpriced], [3.608, 5, 1]);
	assert.match(head, /Orquestador 5 turnos ·/);
	assert.match(head, /· ~\$0,90 API por turno en 4 de 5 \(pocos datos\)/, "3.608 of the row between the 4 turns that have a cost");
	assert.match(head, /esperó 15 s por turno en 4 de 5/);

	// The row has the time of every turn, and the wait only that of those that measured it: it says so.
	const cost = flat(tasksSummary(history, now, prices));
	assert.match(cost, /esperando agentes 1 min de 7 min \(15 %\), en 4 de 5 turnos: el otro, de 2 min, no midió la espera/);
	// With all measured there is nothing to say.
	assert.doesNotMatch(flat(tasksSummary([resumed, own], now, prices)), /midió|midieron/);

	// Sessions alone without anything that can be priced: unknown, never the total of the session.
	const unpriced = [1, 2, 3].map((n) => turn(`q:${n}`, "claude", "unheard-of", { ...claude(40, {}), model: "unheard-of" }, at(n), true));
	assert.match(flat(resultsSummary(unpriced, [], now, prices)), /costo API: pocos datos/);
});

test("breakdown: every record is in one function, the parts add up to the total and nothing is counted twice", (t) => {
	const prices = book(t);
	const usage = usageOf(account("codex", { input: 100_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }), { model: "gpt-6.3-astra" });
	const explore = run("IDU-1", "explore-1", "opencode", VERCEL, account("opencode", { input: 50_000, output: 5_000, cacheRead: 0, cacheWrite: 0 }, 0.1));
	const records = [
		turn(P, "codex", "gpt-6.3-astra", usage),
		explore,
		explore,
		run("IDU-2", "work-1", "opencode", OPEN_DESIGN, account("opencode", { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, 0)),
		run("IDU-3", "audit-1", "codex", "gpt-6.3-astra", account("codex", { input: 25_000, output: 0, cacheRead: 0, cacheWrite: 0 })),
		run("IDU-4", "design-1", "acme", "unheard-of", account("acme", { input: 10, output: 10 })),
		run("", "work-2", "codex", "gpt-6.3-astra", null, { runId: null, ok: false, outcome: "not_started" }),
		{ ...run("", "", "claude", "haiku", account("claude", { input: 1_000, output: 100 }, 0.002)), kind: "aux" as const, aux: "suggestion" as const, runId: undefined, slot: null, ranSlot: undefined },
		{ ...run("", "", "", "", null), kind: "held" as const },
	];
	const cost = costBreakdown(records, records, prices);
	const byKey = (rows: typeof cost.byFunction) => Object.fromEntries(rows.map((row) => [row.key, row.usd]));
	assert.deepEqual(byKey(cost.byFunction), { orchestrator: 1, work: 0.3, audit: 0.2, explore: 0.1, aux: 0.002, design: null });
	assert.equal(cost.total.usd, 1.602);
	assert.equal(cost.total.jobs, 6, "the one written twice counts once, and what did not start is no work");
	assert.equal(cost.total.unpriced, 1, "it is said, not taken for zero");
	assert.equal(cost.total.estimatedUsd, 1.5);
	for (const rows of [cost.byFunction, cost.byModel, cost.byProvider]) assert.equal(Math.round(rows.reduce((total, row) => total + (row.usd ?? 0), 0) * 1e6) / 1e6, 1.602);
	assert.deepEqual(byKey(cost.byModel)["deepseek-v4.1-flash-1214"], 0.4, "one model through two providers");
	assert.deepEqual([byKey(cost.byProvider).vercel, byKey(cost.byProvider).opendesign], [0.1, 0.3]);
	// The main model orchestrated and also audited: both are its use.
	assert.deepEqual([cost.main?.key, cost.main?.usd, cost.main?.share], ["gpt-6.3-astra", 1.2, 74.9]);
	assert.equal(cost.main?.workShare, 11, "of the new tokens it did little");
	assert.deepEqual([cost.recovery.jobs, cost.recovery.usd], [0, null]);
	assert.equal(cost.total.ms, 100_000 + 5 * 60_000);
});

test("cost: a new record keeps the price that applied to it, and a later one does not change it", (t) => {
	const prices = book(t);
	const written: PodaDelegationRecord[] = [];
	const ledger = pricedLedger({ record: (entry) => void written.push(entry), history: () => written }, prices);
	const tokens = { input: 100_000, output: 10_000, cacheRead: 1_000_000, cacheWrite: 0 };
	const estimated = run("IDU-1", "work-1", "opencode", OPEN_DESIGN, account("opencode", tokens, 0));
	const audited = turn(P, "codex", "gpt-6.3-astra", usageOf(account("codex", { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 }), { model: "gpt-6.3-astra" }));
	const untouched = [
		run("IDU-2", "work-1", "opencode", VERCEL, account("opencode", tokens, 0.04)),
		run("IDU-3", "work-1", "acme", "unheard-of", account("acme", tokens)),
		run("IDU-4", "work-1", "opencode", VERCEL, null),
	];
	for (const entry of [estimated, audited, ...untouched]) ledger.record(entry);
	const { at, ...rate } = written[0]!.rate!;
	assert.ok(Number.isFinite(Date.parse(at)));
	assert.deepEqual(rate, { source: "models.dev", list: "vercel", own: false, model: OPEN_DESIGN, in: 0.3, out: 1.2, read: 0.007 });
	assert.deepEqual([written[1]!.rate?.list, written[1]!.rate?.write, written[1]!.rate?.over], ["openai", 10, 272_000]);
	assert.deepEqual(written.slice(2), untouched, "what its CLI reported, what has no price and what has no tokens go as they were");

	// The lists go up ten times: only what kept no price moves, and it says so.
	const dearer: PriceBook = { find: (provider, model) => { const found = prices.find(provider, model); return found && { ...found, price: { ...found.price, inputPer1M: found.price.inputPer1M * 10 } }; } };
	assert.deepEqual(costParts([written[0]!], [], dearer)[0]!.cost, { usd: 0.049, kind: "estimated", list: "vercel", reference: true });
	assert.deepEqual(costParts([estimated], [], dearer)[0]!.cost, { usd: 0.319, kind: "estimated", list: "vercel", reference: true, today: true });
	const total = costBreakdown([written[0]!, { ...estimated, runId: "IDU-9" }], [], prices).total;
	assert.deepEqual([total.estimatedUsd, total.todayUsd], [0.098, 0.049]);

	const broken = { ...written[0]!, rate: { ...written[0]!.rate!, in: "x" as unknown as number } };
	assert.equal(costParts([broken], [], prices)[0]!.cost.today, true, "a price that cannot be read is no price");
	const failing = pricedLedger({ record: (entry) => void written.push(entry) }, { find: () => { throw new Error("no lists"); } });
	failing.record(estimated);
	assert.equal(written.at(-1), estimated, "the record is not lost");
});

test("breakdown: recovery is part of the total, with one reason for each piece", (t) => {
	const prices = book(t);
	const second = "poda-terminal:a:2";
	const cheap = (cost: number) => account("opencode", { input: 1_000, output: 100, cacheRead: 0, cacheWrite: 0 }, cost);
	const history = [
		turn(P, "opencode", VERCEL, usageOf(cheap(1)), { task: P }),
		run("IDU-1", "work-1", "opencode", VERCEL, cheap(0.5), { ok: false, outcome: "failed" }),
		run("IDU-2", "work-1", "opencode", VERCEL, cheap(0.25), { retry: { of: "IDU-1", after: "failed" } }),
		turn(second, "opencode", VERCEL, usageOf(cheap(2)), { task: P, link: { kind: "correction", turn: P } }),
		run("IDU-3", "work-1", "opencode", VERCEL, cheap(0.125), { parent: second }),
		run("IDU-4", "work-1", "opencode", VERCEL, cheap(0.0625), { parent: second, ok: false, outcome: "stopped", stoppedBy: "budget" }),
		turn("poda-terminal:a:3", "opencode", VERCEL, usageOf(cheap(9)), { task: "poda-terminal:a:3" }),
	];
	const task = recordsOfTask(history, P);
	assert.equal(task.length, 6, "two turns and their runs; the third is another task");
	const cost = costBreakdown(task, history, prices);
	assert.equal(cost.total.usd, 3.9375);
	assert.equal(cost.recovery.usd, 2.9375);
	assert.deepEqual(Object.fromEntries(cost.recoveryByReason.map((row) => [row.key, row.usd])), { correction: 2.125, failed: 0.5625, retry: 0.25 });
});

test("breakdown: money and subscription are what the accounts say, apart from the equivalent cost", (t) => {
	const prices = book(t);
	const source = (group: string, billing: "api" | "plan") => ({ provider: group, account: `acc-${group}`, group, billing });
	const records = [
		run("IDU-1", "explore-1", "opencode", VERCEL, account("opencode", { input: 10, output: 10 }, 0.1), {
			source: source("vercel", "api"),
			quota: { before: { at: iso(-1), windows: { "5h": 99.8 }, balance: { unit: "usd", remaining: 4.7, used: 0.3 } }, after: { at: iso(61), windows: { "5h": 99.7 }, balance: { unit: "usd", remaining: 4.66, used: 0.34 } } },
		}),
		run("IDU-2", "audit-1", "codex", "gpt-6.3-astra", account("codex", { input: 10, output: 10, cacheRead: 0 }), {
			source: source("codex", "plan"),
			quota: { before: { at: iso(-1), windows: { week: 44 } }, after: { at: iso(61), windows: { week: 42 } } },
		}),
	];
	const cost = costBreakdown(records, records, prices);
	assert.deepEqual([...cost.cash].map(([group, use]) => [group, use.amount, use.kind]), [["vercel", 0.04, "observed"]]);
	assert.deepEqual([cost.quota.get("codex")?.week?.amount, cost.quota.get("codex")?.week?.unit], [2, "percent"]);
	assert.equal(cost.quota.get("vercel")?.balance, undefined, "the money is not said twice");
	assert.equal(cost.byProvider.find((row) => row.key === "vercel")?.usd, 0.1, "neither replaces the other");
	assert.deepEqual([costBreakdown([], [], prices).total.usd, costBreakdown([], [], prices).main], [null, null]);
});
