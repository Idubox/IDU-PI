import assert from "node:assert/strict";
import test from "node:test";
import { usageOfRun } from "../src/usage.js";
import { accountInput, accountOutput, accountSince, accountWork, formatTokenAccount, tokenAccount, TOKEN_ACCOUNTING_VERSION, TOKEN_ACCOUNTING_WITH_SUBAGENTS } from "../src/poda/terminal/token-accounting.js";
import { agentStandings, usualSpend } from "../src/poda/terminal/learning.js";
import type { PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import type { ReasoningAccountingMode, UsageReport } from "../src/types.js";

const usage = (harness: string, tokens: Partial<UsageReport["tokens"]>, extra: { mode?: ReasoningAccountingMode; cost?: number | null } = {}): UsageReport => ({
	harness,
	tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, ...tokens },
	...(extra.mode ? { reasoningAccountingMode: extra.mode } : {}),
	reportedCostUsd: extra.cost ?? null,
	captured: true,
	incomplete: false,
});

test("token accounting: cache apart for Claude/OpenCode/Pi/gentle-shell and inside for Codex/Command Code", () => {
	const claude = tokenAccount("claude", usage("claude", { inputTokens: 48, outputTokens: 70, cacheReadTokens: 4_000_532, cacheWriteTokens: 231_785, reasoningTokens: 10 }, { cost: 4.06 }))!;
	assert.deepEqual([claude.newInput, claude.cacheRead, claude.cacheWrite, claude.outputVisible, claude.reasoning, claude.costUsd, claude.costOrigin], [48, 4_000_532, 231_785, 60, 10, 4.06, "claude"]);
	assert.equal(claude.cacheAccounting, "separate");

	const opencode = tokenAccount("opencode", usage("opencode", { inputTokens: 100, outputTokens: 287, reasoningTokens: 1077, cacheReadTokens: 50 }))!;
	assert.deepEqual([opencode.newInput, opencode.cacheRead, opencode.outputVisible, opencode.reasoning], [100, 50, 287, 1077]);
	assert.equal(opencode.reasoningAccounting, "separate");
	assert.equal(accountOutput(opencode), 1364);

	const codex = tokenAccount("codex", usage("codex", { inputTokens: 368_290, outputTokens: 1000, cacheReadTokens: 341_732, reasoningTokens: 200 }))!;
	assert.deepEqual([codex.newInput, codex.cacheRead, codex.outputVisible, codex.reasoning], [26_558, 341_732, 800, 200]);
	assert.equal(codex.cacheAccounting, "inclusive");
	assert.equal(codex.reasoningAccounting, "inclusive");
	assert.equal(accountWork(codex), 26_558 + 1000);

	const cmdc = tokenAccount("commandcode", usage("commandcode", { inputTokens: 126_421, outputTokens: 3271, cacheReadTokens: 106_496 }))!;
	assert.deepEqual([cmdc.newInput, cmdc.cacheRead, cmdc.outputVisible], [19_925, 106_496, 3271]);
	assert.equal(accountInput(cmdc), 126_421);
});

test("a run of a CLI that counts the whole conversation is what it added, or unknown when an earlier run is", () => {
	const first = usage("codex", { inputTokens: 3600, cacheReadTokens: 3000, outputTokens: 120, totalTokens: 3720 });
	const total = usage("codex", { inputTokens: 4800, cacheReadTokens: 4000, outputTokens: 160, totalTokens: 4960 });
	const own = usageOfRun(total, [first]);
	assert.deepEqual([own.tokens.inputTokens, own.tokens.cacheReadTokens, own.tokens.outputTokens, own.tokens.reasoningTokens, own.captured], [1200, 1000, 40, null, true]);
	assert.equal(usageOfRun(total, []), total);
	assert.equal(usageOfRun(total, [undefined]).captured, false);
	assert.equal(usageOfRun(first, [total]).captured, false, "more before than in total: the figures are not of the same conversation");

	const since = accountSince(tokenAccount("codex", total)!, tokenAccount("codex", first)!)!;
	assert.deepEqual([since.newInput, since.cacheRead, accountInput(since), accountOutput(since)], [200, 1000, 1200, 40]);
	assert.equal(accountSince(tokenAccount("codex", first)!, tokenAccount("codex", total)!), null);
});

test("token accounting: null stays null, unknown semantics do not subtract, and a cache larger than input is apart", () => {
	const unknown = tokenAccount("antigravity", usage("antigravity", { inputTokens: 100, outputTokens: 1, cacheReadTokens: 50 }))!;
	assert.equal(unknown.cacheAccounting, "unknown");
	assert.deepEqual([unknown.newInput, unknown.cacheRead], [100, 50], "unknown semantics are not subtracted");
	assert.equal(unknown.reasoningAccounting, "unknown");
	for (const harness of ["kimi", "qwen", "mcode"]) {
		const account = tokenAccount(harness, usage(harness, { inputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: null }))!;
		assert.equal(account.cacheAccounting, "unknown", harness);
		assert.equal(account.newInput, 1000, `${harness} does not subtract`);
		assert.equal(account.cacheWrite, null);
	}
	// Even a harness that usually includes the cache must treat a bigger cache as apart.
	const fold = tokenAccount("codex", usage("codex", { inputTokens: 100, cacheReadTokens: 5000 }))!;
	assert.deepEqual([fold.cacheAccounting, fold.newInput, fold.cacheRead], ["separate", 100, 5000]);

	const bare = tokenAccount("claude", usage("claude", {}))!;
	assert.equal(bare, null, "a report with no numbers is nothing");
	const partial = tokenAccount("claude", usage("claude", { inputTokens: 10 }))!;
	assert.deepEqual([partial.newInput, partial.cacheRead, partial.cacheWrite, partial.outputVisible, partial.reasoning, partial.costUsd, partial.costOrigin], [10, null, null, null, null, null, null]);
	assert.equal(tokenAccount("claude", undefined), null);
	assert.equal(tokenAccount("claude", { ...usage("claude", { inputTokens: 10 }), captured: false }), null);
});

test("token accounting: reasoningAccountingMode wins over the harness default", () => {
	const piApart = tokenAccount("pi", usage("pi", { inputTokens: 1000, outputTokens: 880, reasoningTokens: 174, cacheReadTokens: 500, cacheWriteTokens: 100 }, { mode: "additive_disjoint" }))!;
	assert.deepEqual([piApart.newInput, piApart.cacheRead, piApart.cacheWrite, piApart.outputVisible, piApart.reasoning], [1000, 500, 100, 880, 174]);
	assert.equal(piApart.reasoningAccounting, "separate");
	const piInside = tokenAccount("pi", usage("pi", { inputTokens: 1000, outputTokens: 706, reasoningTokens: 174 }))!;
	assert.deepEqual([piInside.outputVisible, piInside.reasoning], [532, 174]);
	assert.equal(piInside.reasoningAccounting, "inclusive");
	const opencodeInside = tokenAccount("opencode", usage("opencode", { inputTokens: 100, outputTokens: 300, reasoningTokens: 200 }, { mode: "inclusive_in_output" }))!;
	assert.deepEqual([opencodeInside.outputVisible, opencodeInside.reasoning], [100, 200]);
	assert.equal(opencodeInside.reasoningAccounting, "inclusive");
});

test("token accounting: the real 11-run fixture reproduces processed and cache-read totals", () => {
	const claude = [
		[48, 4_000_532, 231_785],
		[48, 3_615_150, 248_009],
		[36, 3_632_853, 287_828],
		[34, 3_071_917, 259_817],
		[50, 4_803_887, 257_591],
	] as const;
	const codex = [
		[368_290, 341_732],
		[551_023, 497_434],
		[472_861, 429_144],
	] as const;
	const opencode = [
		[202_914, 11_531_648, 22_182, 89_970],
		[85_278, 2_226_304, 8_080, 20_651],
		[39_196, 735_232, 9_081, 12_893],
	] as const;
	const accounts = [
		...claude.map(([input, read, write]) => tokenAccount("claude", usage("claude", { inputTokens: input, cacheReadTokens: read, cacheWriteTokens: write }))!),
		...codex.map(([input, read]) => tokenAccount("codex", usage("codex", { inputTokens: input, cacheReadTokens: read }))!),
		...opencode.map(([input, read, output, reasoning]) => tokenAccount("opencode", usage("opencode", { inputTokens: input, cacheReadTokens: read, outputTokens: output, reasoningTokens: reasoning }))!),
	];
	const processed = accounts.reduce((sum, account) => sum + accountInput(account)!, 0);
	const read = accounts.reduce((sum, account) => sum + (account.cacheRead ?? 0), 0);
	assert.equal(accounts.length, 11);
	assert.equal(processed, 36_622_331);
	assert.equal(read, 34_885_833);
});

test("token accounting: the orchestrator line is short and says API cost without claiming a charge", () => {
	const account = tokenAccount("claude", usage("claude", { inputTokens: 48, outputTokens: 70_000, cacheReadTokens: 4_000_532, cacheWriteTokens: 231_785 }, { cost: 4.06 }))!;
	assert.equal(formatTokenAccount(account), "48 new, 4.0M cache read, 232k cache write, 70k out, ~$4.06 API");
	const noCost = tokenAccount("opencode", usage("opencode", { inputTokens: 39_196, cacheReadTokens: 735_232, outputTokens: 9_081, reasoningTokens: 12_893 }))!;
	assert.equal(formatTokenAccount(noCost), "39k new, 735k cache read, 22k out");
});

test("usual spend does not mix old and new measurement versions", () => {
	const base = (at: number, accounting?: PodaDelegationRecord["accounting"]): PodaDelegationRecord => ({
		v: 1,
		at: new Date(2026, 0, 1, 0, at).toISOString(),
		kind: "run",
		parent: "t",
		asked: "explore-1",
		slot: "explore-1",
		ranSlot: "explore-1",
		words: [],
		needHash: "h",
		files: 0,
		labels: [],
		harness: "claude",
		ok: true,
		outcome: "finished",
		...(accounting ? { accounting } : { tokens: { input: 40_000, output: 0 } }),
	});
	const old = Array.from({ length: 5 }, (_, index) => base(index));
	const account = tokenAccount("claude", usage("claude", { inputTokens: 1000, cacheReadTokens: 500_000, outputTokens: 200 }))!;
	const fresh = Array.from({ length: 5 }, (_, index) => base(10 + index, account));
	assert.equal(usualSpend(old, "explore", "claude"), 40_000);
	assert.equal(usualSpend([...old, ...fresh.slice(0, 4)], "explore", "claude", TOKEN_ACCOUNTING_VERSION), null, "four new runs are not five, old ones do not fill in");
	assert.equal(usualSpend([...old, ...fresh], "explore", "claude", TOKEN_ACCOUNTING_VERSION), 1200, "work excludes cache read");
	assert.equal(usualSpend([...old, ...fresh], "explore", "claude", 0), 40_000, "old version stays with old records");
});

test("token accounting: version 2 Claude records are not averaged with version 1 ones, and OpenCode stays version 1", () => {
	const now = Date.now();
	const base = (at: number, harness: string, accounting?: PodaDelegationRecord["accounting"]): PodaDelegationRecord => ({
		v: 1,
		at: new Date(now - (20 - at) * 60_000).toISOString(),
		kind: "run",
		parent: "t",
		asked: "explore-1",
		slot: "explore-1",
		ranSlot: "explore-1",
		words: [],
		needHash: "h",
		files: 0,
		labels: [],
		harness,
		ok: true,
		outcome: "finished",
		...(accounting ? { accounting } : {}),
	});
	const v1Claude = tokenAccount("claude", usage("claude", { inputTokens: 40_000, outputTokens: 0 }))!;
	const v2Claude = { ...tokenAccount("claude", usage("claude", { inputTokens: 20_000, outputTokens: 0 }))!, version: TOKEN_ACCOUNTING_WITH_SUBAGENTS };
	const opencode = tokenAccount("opencode", usage("opencode", { inputTokens: 30_000, outputTokens: 0 }))!;
	assert.equal(v1Claude.version, TOKEN_ACCOUNTING_VERSION);
	assert.equal(v2Claude.version, TOKEN_ACCOUNTING_WITH_SUBAGENTS);
	assert.equal(opencode.version, TOKEN_ACCOUNTING_VERSION, "OpenCode records stay version 1");
	const old = Array.from({ length: 3 }, (_, index) => base(index, "claude", v1Claude));
	const fresh = Array.from({ length: 2 }, (_, index) => base(10 + index, "claude", v2Claude));
	const mixed = [...old, ...fresh];
	assert.equal(usualSpend(mixed, "explore", "claude"), null, "only two version 2 runs: no usual value");
	assert.equal(usualSpend(mixed, "explore", "claude", 2), null);
	assert.equal(usualSpend(mixed, "explore", "claude", 1), null, "three old runs are not enough and never mix with the new ones");
	assert.equal(agentStandings(mixed, now).get("explore-1")!.usualTokens, null, "never a mixed median of 5");
	// The old version still yields its own usual value when it is the latest measure.
	assert.equal(agentStandings(old, now).get("explore-1")!.usualTokens, 40_000);
	assert.equal(agentStandings([...mixed, ...Array.from({ length: 3 }, (_, index) => base(14 + index, "claude", v2Claude))], now).get("explore-1")!.usualTokens, 20_000);
	const opencodeRuns = Array.from({ length: 3 }, (_, index) => base(index, "opencode", opencode));
	assert.equal(agentStandings(opencodeRuns, now).get("explore-1")!.usualTokens, 30_000);
	assert.equal(agentStandings([...opencodeRuns, ...fresh], now).get("explore-1")!.usualTokens, null, "different CLIs do not mix");
});

test("token accounting: unknown cache in an inclusive harness leaves new input null and keeps the reported total", () => {
	for (const harness of ["codex", "commandcode"]) {
		const account = tokenAccount(harness, usage(harness, { inputTokens: 368_290, outputTokens: 1000 }))!;
		assert.equal(account.cacheAccounting, "inclusive", harness);
		assert.equal(account.newInput, null, harness);
		assert.equal(account.inputTotal, 368_290, harness);
		assert.equal(accountInput(account), 368_290, harness);
	}
});
