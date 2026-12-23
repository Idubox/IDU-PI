import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { IDU_LOGS_DIR } from "../src/config-defaults.js";
import { summarizeDelegationTokens } from "../src/provider-quota.js";
import type { DelegateResult, RunRecord, UsageReport } from "../src/types.js";
import { idupiAgentPort, type PodaAgentInfo, type PodaAgentReply, type PodaPortDeps } from "../src/poda/terminal/agents.js";
import { callDelegateTool } from "../src/poda/terminal/delegate-server.js";
import { filePodaDelegationLedger, readPodaDelegations, type PodaDelegationLedger, type PodaDelegationRecord } from "../src/poda/terminal/delegations.js";
import { idupiOrchestratorPort, type PodaOrchestratorPort, type PodaOrchestratorReply } from "../src/poda/terminal/orchestrator.js";
import { PodaConversation, type PodaConversationDeps, type PodaConversationHost } from "../src/poda/terminal/conversation.js";
import type { PodaInfoPort } from "../src/poda/terminal/info.js";
import { cachedQuotaReading, freshQuotaReading, quotaReadingOf, type PodaQuotaReading } from "../src/poda/terminal/limits.js";
import { agentStandings, correctedRun, correctedRuns, learningSummary, usualSpend, verifiedRuns } from "../src/poda/terminal/learning.js";
import { resultsSummary, turnTotals } from "../src/poda/terminal/results.js";
import type { PodaChatState } from "../src/poda/terminal/render.js";
import { tokenAccount, TOKEN_ACCOUNTING_VERSION, TOKEN_ACCOUNTING_WITH_SUBAGENTS, type TokenAccount } from "../src/poda/terminal/token-accounting.js";
import { agentRows, readTurnUsage, TurnUsageReader, workSplit, type TurnUsage } from "../src/poda/terminal/turn-usage.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const claude = (value: Record<string, unknown>): string => JSON.stringify(value);
const flat = (text: string): string => text.replace(/\s+/g, " ");

const report = (harness: string, tokens: Partial<UsageReport["tokens"]>, cost: number | null = null): UsageReport => ({
	harness,
	tokens: { inputTokens: null, outputTokens: null, reasoningTokens: null, cacheReadTokens: null, cacheWriteTokens: null, totalTokens: null, ...tokens },
	reportedCostUsd: cost,
	captured: true,
	incomplete: false,
});

function claudeTurn(usage: Partial<Record<string, unknown>>, extra: Record<string, unknown> = {}): string {
	return claude({
		type: "assistant",
		message: { id: "m1", model: "claude-test", usage: { input_tokens: 4, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 20, ...usage }, content: [] },
		...extra,
	});
}

function assistant(id: string, usage: Record<string, unknown> | null, content: unknown[] = [], extra: Record<string, unknown> = {}): string {
	return claude({ type: "assistant", message: { id, model: "claude-test", ...(usage ? { usage } : {}), content }, ...extra });
}

function result(usage: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
	return claude({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "listo", usage, total_cost_usd: 0.25, num_turns: 4, duration_api_ms: 1234, modelUsage: { "claude-sonnet-5-5": { contextWindow: 200000 } }, ...extra });
}

function toolResult(...ids: string[]): string {
	return claude({ type: "user", message: { role: "user", content: ids.map((tool_use_id) => ({ type: "tool_result", tool_use_id, content: "ok" })) } });
}

const baseUsage = (newInput: number, cacheWrite: number, cacheRead: number, output: number, cost: number | null = null): TokenAccount =>
	tokenAccount("claude", report("claude", { inputTokens: newInput, cacheWriteTokens: cacheWrite, cacheReadTokens: cacheRead, outputTokens: output }, cost))!;

function turnRecord(parent: string, usage: TurnUsage | null, at = ago(30), extra: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return {
		v: 1,
		at,
		kind: "turn",
		parent,
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		turn: { cli: "claude", model: "sonnet", effort: "auto", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 1000, usage, quota: null },
		...extra,
	};
}

function runRecord(parent: string, slot: string, extra: Partial<PodaDelegationRecord> = {}): PodaDelegationRecord {
	return { v: 1, at: ago(60), kind: "run", parent, asked: slot, slot, ranSlot: slot, words: [], needHash: "h", files: 0, labels: [], harness: "opencode", ok: true, outcome: "finished", durationMs: 400, runId: `IDU-${slot}`, ...extra };
}

test("turn usage: Claude repeated message ids, two calls in one message, waiting mixed with other calls, and result totals", () => {
	const shared = { input_tokens: 2, cache_creation_input_tokens: 50, cache_read_input_tokens: 0, output_tokens: 1 };
	const wait = (run: string) => ({ type: "tool_use", id: `tool-${run}`, name: "mcp__idu-pi__idu_do", input: { action: "wait", run } });
	const lines = [
		// Same message id printed again for another block: one request, usage counted once.
		claude({ type: "assistant", message: { id: "m1", model: "claude-test", usage: shared, content: [{ type: "thinking", thinking: "x" }] } }),
		claude({ type: "assistant", message: { id: "m1", model: "claude-test", usage: shared, content: [wait("r1")] } }),
		assistant("m2", { input_tokens: 3, cache_creation_input_tokens: 10, cache_read_input_tokens: 50, output_tokens: 2 }, [
			{ type: "tool_use", id: "tool-w2", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r2", need: "SECRET_ARGUMENT" } },
		]),
		// Two waiting calls in one message still count as one waiting request.
		assistant("m3", { input_tokens: 4, cache_creation_input_tokens: 5, cache_read_input_tokens: 60, output_tokens: 3 }, [
			{ type: "tool_use", id: "tool-w3", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r3" } },
			{ type: "tool_use", id: "tool-c3", name: "mcp__idu-pi__idu_do", input: { action: "check", run: "r3" } },
		]),
		// A waiting call mixed with another tool is not a waiting request.
		assistant("m4", { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 110, output_tokens: 4 }, [
			{ type: "tool_use", id: "tool-l4", name: "mcp__idu-pi__idu_do", input: { action: "look", look: "SECRET_FILE" } },
			{ type: "tool_use", id: "tool-r4", name: "Read", input: { file_path: "SECRET_FILE" } },
		]),
		result({
			input_tokens: 10,
			cache_creation_input_tokens: 65,
			cache_read_input_tokens: 220,
			output_tokens: 200,
			output_tokens_details: { thinking_tokens: 50 },
		}),
		claude({ type: "system", subtype: "compact_boundary", uuid: "c1" }),
		claude({ type: "system", subtype: "compact_boundary", uuid: "c1" }),
	];
	const usage = readTurnUsage("claude", lines, { wallMs: 999, resumed: false });
	assert.equal(usage.requests, 4);
	assert.equal(usage.subagentRequests, 0);
	assert.equal(usage.start?.total, 52);
	assert.deepEqual(usage.start, { newInput: 2, cacheWrite: 50, cacheRead: 0, total: 52 });
	assert.equal(usage.peakContext, 111);
	assert.equal(usage.lastContext, 111);
	assert.equal(usage.compactions, 1);
	assert.equal(usage.model, "claude-test");
	assert.equal(usage.contextWindow, 200000);
	assert.equal(usage.wallMs, 999);
	assert.equal(usage.resumed, false);
	assert.equal(usage.partial, false);
	assert.equal(usage.numTurns, 4);
	assert.equal(usage.apiDurationMs, 1234);
	// Result event wins over the partial output_tokens of assistant events.
	assert.deepEqual([usage.account?.newInput, usage.account?.cacheWrite, usage.account?.cacheRead, usage.account?.outputVisible, usage.account?.reasoning], [10, 65, 220, 150, 50]);
	assert.equal(usage.costUsd, 0.25);
	assert.equal(usage.costOrigin, "claude");
	assert.deepEqual(usage.calls, { "idu_do:check": 1, "idu_do:look": 1, "idu_do:wait": 3, read: 1 });
	assert.deepEqual(usage.waiting, { requests: 3, newInput: 9, cacheRead: 110, cacheWrite: 65, output: null });
	assert.equal(usage.everyone, null);
	assert.doesNotMatch(JSON.stringify(usage), /SECRET_ARGUMENT|SECRET_FILE/);
});

test("turn usage: native subagents stay apart and result.usage does not include them", () => {
	const lines = [
		assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 }, [{ type: "tool_use", id: "t1", name: "idu_do", input: { action: "wait", run: "r" } }]),
		assistant("m2", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 5 }),
		assistant("s1", { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 0, output_tokens: 3 }, [{ type: "tool_use", id: "s-t1", name: "Read", input: {} }], { parent_tool_use_id: "toolu_1" }),
		// Same subagent message repeated: counted once.
		assistant("s1", { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 0, output_tokens: 3 }, [], { parent_tool_use_id: "toolu_1" }),
		assistant("s2", { input_tokens: 1, cache_creation_input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 2 }, [], { parent_tool_use_id: "toolu_1" }),
		result(
			{ input_tokens: 15, cache_creation_input_tokens: 100, cache_read_input_tokens: 100, output_tokens: 20 },
			{
				modelUsage: {
					"claude-opus-5-5": { contextWindow: 1000000, inputTokens: 15, cacheCreationInputTokens: 100, cacheReadInputTokens: 100, outputTokens: 20, costUSD: 0.2 },
					"claude-haiku-5-5": { contextWindow: 200000, inputTokens: 2, cacheCreationInputTokens: 30, cacheReadInputTokens: 20, outputTokens: 40, costUSD: 0.05 },
				},
			},
		),
	];
	const usage = readTurnUsage("claude", lines);
	assert.equal(usage.requests, 2);
	assert.equal(usage.subagentRequests, 2);
	assert.equal(usage.subagentTokens?.newInput, 2);
	assert.equal(usage.subagentTokens?.cacheWrite, 30);
	assert.equal(usage.subagentTokens?.cacheRead, 20);
	assert.equal(usage.subagentsInResult, false);
	assert.equal(usage.account?.newInput, 15);
	assert.deepEqual(usage.calls, { "idu_do:wait": 1, read: 1 });
	assert.deepEqual(usage.waiting, { requests: 1, newInput: 10, cacheRead: 0, cacheWrite: 100, output: null });
	// What the subagents spent is only in the breakdown by model.
	assert.deepEqual([usage.everyone?.newInput, usage.everyone?.cacheWrite, usage.everyone?.cacheRead, usage.everyone?.outputVisible, usage.everyone?.costUsd], [17, 130, 120, 60, 0.25]);
	assert.equal(usage.models?.["claude-haiku-5-5"]?.costUsd, 0.05);
	const totals = turnTotals([turnRecord("p", usage)], "p");
	assert.equal(totals.newInput, 17);
	assert.equal(totals.costUsd, 0.25, "the orchestrator cost is counted once, not account plus everyone");
});

test("turn usage: a cut turn uses requests seen, marks partial and leaves what the CLI did not say null", () => {
	const lines = [
		assistant("m1", { input_tokens: 2, cache_creation_input_tokens: 10, cache_read_input_tokens: 0, output_tokens: 20 }, [{ type: "tool_use", id: "t1", name: "idu_do", input: { action: "wait", run: "r" } }]),
		assistant("m2", { input_tokens: 3, cache_creation_input_tokens: 5, cache_read_input_tokens: 10, output_tokens: 30 }, [{ type: "tool_use", id: "t2", name: "Read", input: {} }]),
	];
	const usage = readTurnUsage("claude", lines, { wallMs: 500 });
	assert.equal(usage.partial, true);
	assert.equal(usage.requests, 2);
	assert.equal(usage.numTurns, null);
	assert.equal(usage.apiDurationMs, null);
	assert.equal(usage.costUsd, null);
	assert.equal(usage.costOrigin, null);
	assert.equal(usage.contextWindow, null);
	assert.equal(usage.model, "claude-test");
	assert.deepEqual([usage.account?.newInput, usage.account?.cacheWrite, usage.account?.cacheRead, usage.account?.outputVisible], [5, 15, 10, null]);
	assert.equal(usage.start?.total, 12);
	assert.equal(usage.peakContext, 18);
	assert.equal(usage.lastContext, 18);
	assert.equal(usage.wallMs, 500);
	assert.equal(usage.compactions, 0);
	assert.deepEqual(usage.waiting, { requests: 1, newInput: 2, cacheRead: 0, cacheWrite: 10, output: null });
	assert.equal(usage.calls["idu_do:wait"], 1);
});

test("turn usage: resumed sessions are marked, and missing usage never becomes zero", () => {
	const lines = [
		assistant("m1", null, [{ type: "tool_use", id: "t1", name: "idu_do", input: { action: "wait", run: "r" } }]),
		assistant("m2", { input_tokens: 7, cache_creation_input_tokens: 0, cache_read_input_tokens: 3, output_tokens: 1 }),
	];
	const usage = readTurnUsage("claude", lines, { resumed: true, wallMs: 10 });
	assert.equal(usage.resumed, true);
	assert.equal(usage.requests, 2);
	assert.equal(usage.start, null, "the first request did not report usage");
	assert.equal(usage.peakContext, 10);
	assert.equal(usage.lastContext, 10);
	assert.equal(usage.partial, true);
	assert.deepEqual(usage.waiting, { requests: 1, newInput: null, cacheRead: null, cacheWrite: null, output: null });
	assert.equal(usage.account?.newInput, 7);
	assert.equal(usage.account?.cacheRead, 3);
});

test("turn usage: Pi stream fills requests, tools, waiting, cost and completion", () => {
	const lines = [
		claude({ type: "session", id: "pi-s" }),
		claude({
			type: "message_end",
			message: {
				role: "assistant",
				model: "deepseek-v4-flash",
				usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 10, reasoning: 0, totalTokens: 180, cost: { total: 0.01, totalFromProvider: true } },
				content: [
					{ type: "text", text: "hola" },
					{ type: "toolCall", id: "call1", name: "idu_do", arguments: { action: "wait", run: "r1" } },
					{ type: "toolCall", id: "call2", name: "read", arguments: { path: "x" } },
				],
			},
		}),
		// The same Pi tool calls announced again as execution starts: counted once.
		claude({ type: "tool_execution_start", toolCallId: "call1", toolName: "idu_do", args: { action: "wait", run: "r1" } }),
		claude({ type: "tool_execution_start", toolCallId: "call2", toolName: "read", args: { path: "x" } }),
		claude({
			type: "message_end",
			message: {
				role: "assistant",
				model: "deepseek-v4-flash",
				usage: { input: 200, output: 10, cacheRead: 150, cacheWrite: 0, reasoning: 5, cost: { total: 0, totalFromProvider: false } },
				content: [{ type: "toolCall", id: "call3", name: "idu_do", arguments: { action: "check", run: "r1" } }],
			},
		}),
		claude({ type: "agent_settled" }),
	];
	const usage = readTurnUsage("pi", lines, { wallMs: 700 });
	assert.equal(usage.requests, 2);
	assert.equal(usage.start?.total, 160);
	assert.deepEqual(usage.start, { newInput: 100, cacheWrite: 10, cacheRead: 50, total: 160 });
	assert.equal(usage.peakContext, 350);
	assert.equal(usage.lastContext, 350);
	assert.equal(usage.model, "deepseek-v4-flash");
	assert.equal(usage.compactions, null);
	assert.equal(usage.partial, false);
	assert.deepEqual([usage.account?.newInput, usage.account?.cacheWrite, usage.account?.cacheRead, usage.account?.outputVisible, usage.account?.reasoning], [300, 10, 200, 25, 5]);
	assert.equal(usage.costUsd, 0.01);
	assert.equal(usage.costOrigin, "pi");
	assert.deepEqual(usage.calls, { "idu_do:check": 1, "idu_do:wait": 1, read: 1 });
	assert.deepEqual(usage.waiting, { requests: 1, newInput: 200, cacheRead: 150, cacheWrite: 0, output: 10 });
	assert.equal(usage.subagentRequests, null);
	assert.equal(usage.subagentTokens, null);
});

test("turn usage: Codex stream fills inclusive categories, calls and terminal completion", () => {
	const lines = [
		claude({ type: "thread.started", thread_id: "t" }),
		claude({ type: "item.started", item: { id: "item1", type: "mcp_tool_call", server: "idu_pi", tool: "idu_do", arguments: { action: "wait", run: "r1" } } }),
		claude({ type: "item.completed", item: { id: "item1", type: "mcp_tool_call", server: "idu_pi", tool: "idu_do", arguments: { action: "wait", run: "r1" } } }),
		claude({ type: "item.started", item: { id: "item2", type: "command_execution", command: "git status" } }),
		claude({ type: "item.completed", item: { id: "item2", type: "command_execution", command: "git status" } }),
		claude({ type: "turn.completed", usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50 } }),
	];
	const usage = readTurnUsage("codex", lines, { wallMs: 800 });
	assert.equal(usage.partial, false);
	assert.equal(usage.requests, null);
	assert.equal(usage.start, null);
	assert.equal(usage.waiting, null);
	assert.equal(usage.subagentRequests, null);
	assert.deepEqual([usage.account?.newInput, usage.account?.inputTotal, usage.account?.cacheRead, usage.account?.outputVisible, usage.account?.reasoning], [400, 1000, 600, 150, 50]);
	assert.equal(usage.costUsd, null);
	assert.equal(usage.costOrigin, null);
	assert.deepEqual(usage.calls, { "idu_do:wait": 1, shell: 1 });
	assert.equal(usage.wallMs, 800);
});

test("turn usage: OpenCode and Command Code streams fill their own per-request usage", () => {
	const opencode = [
		claude({ type: "step_start", part: { type: "step-start" } }),
		claude({ type: "tool_use", part: { id: "c1", tool: "read", state: { input: { file: "x" } } } }),
		claude({ type: "tool_use", part: { id: "c2", tool: "idu-pi_idu_do", state: { input: { action: "wait", run: "r" } } } }),
		claude({ type: "step_finish", part: { reason: "tool-calls", cost: 0, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 200, write: 10 } } } }),
		claude({ type: "step_start", part: { type: "step-start" } }),
		claude({ type: "tool_use", part: { id: "c3", tool: "idu-pi_idu_do", state: { input: { action: "check", run: "r" } } } }),
		claude({ type: "step_finish", part: { reason: "stop", cost: 0, tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 300, write: 0 } } } }),
	];
	const oc = readTurnUsage("opencode", opencode);
	assert.equal(oc.partial, false);
	assert.equal(oc.requests, 2);
	assert.deepEqual(oc.start, { newInput: 100, cacheWrite: 10, cacheRead: 200, total: 310 });
	assert.equal(oc.peakContext, 350);
	assert.equal(oc.lastContext, 350);
	assert.deepEqual([oc.account?.newInput, oc.account?.cacheRead, oc.account?.cacheWrite, oc.account?.reasoning], [150, 500, 10, 5]);
	assert.equal(oc.costUsd, 0);
	assert.equal(oc.costOrigin, "opencode");
	assert.deepEqual(oc.calls, { "idu_do:check": 1, "idu_do:wait": 1, read: 1 });
	assert.deepEqual(oc.waiting, { requests: 1, newInput: 50, cacheRead: 300, cacheWrite: 0, output: 10 });

	const cmdc = [
		claude({ type: "event", event: { type: "model_request_end", model: "xiaomi/mimo-v2.6-pro", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 } } }),
		claude({ type: "event", event: { type: "message_end", content: [{ type: "tool_use", id: "b2", name: "idu_do", input: { action: "list" } }] } }),
		claude({ type: "result", subtype: "success", usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40, cacheWriteTokens: 0 }, is_error: false }),
	];
	const cc = readTurnUsage("commandcode", cmdc);
	assert.equal(cc.partial, false);
	assert.equal(cc.requests, 1);
	assert.deepEqual(cc.start, { newInput: 60, cacheWrite: 0, cacheRead: 40, total: 100 });
	assert.deepEqual([cc.account?.newInput, cc.account?.cacheRead, cc.account?.outputVisible], [60, 40, 20]);
	assert.deepEqual(cc.calls, { "idu_do:list": 1 });
	assert.deepEqual(cc.waiting, { requests: 1, newInput: 60, cacheRead: 40, cacheWrite: 0, output: 20 });
});

test("turn usage: the ledger stores a turn record and parseLines keeps it", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-turn-ledger-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "delegations.jsonl");
	const ledger = filePodaDelegationLedger(path);
	const usage = readTurnUsage("claude", [assistant("m1", { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 }), result({ input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 })]);
	const entry: PodaDelegationRecord = {
		v: 1,
		at: new Date().toISOString(),
		kind: "turn",
		parent: "poda-terminal:t:1",
		asked: "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		turn: {
			cli: "claude",
			model: "sonnet",
			effort: "auto",
			ok: true,
			cancelled: false,
			violation: false,
			resumed: false,
			wallMs: 1234,
			usage,
			quota: { before: { at: "2026-12-22T10:00:00.000Z", windows: { "5h": 80 } }, after: { at: "2026-12-22T10:01:00.000Z", windows: { "5h": 79.5 } } },
		},
	};
	ledger.record(entry);
	const read = readPodaDelegations(path);
	assert.equal(read.length, 1);
	assert.equal(read[0]!.kind, "turn");
	assert.equal(read[0]!.parent, "poda-terminal:t:1");
	assert.equal(read[0]!.turn?.usage?.requests, 1);
	assert.deepEqual(read[0]!.turn?.quota?.before?.windows, { "5h": 80 });
});

test("ledger quota readings: compact, timed, fresh-only and read from the existing cache without the network", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "poda-turn-quota-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const snapshot = {
		source: "codex",
		harness: "codex",
		billingModel: "plan",
		plan: "plus",
		meters: {
			plan: {
				id: "plan",
				label: "ChatGPT plan",
				windows: {
					"5h": { remainingPercent: 80.04, resetsAt: null, resetsInSeconds: null },
					week: { remainingPercent: 50, resetsAt: null, resetsInSeconds: null },
				},
			},
		},
		capturedAt: "2026-12-22T10:00:00.000Z",
		stale: false,
		unknownReason: null,
	};
	assert.deepEqual(quotaReadingOf(snapshot as never), { at: "2026-12-22T10:00:00.000Z", windows: { "5h": 80.04, week: 50 } }, "hundredths are kept: a small run moves no more than that");
	assert.equal(quotaReadingOf({ ...snapshot, unknownReason: "no respondio" } as never), null);
	const cachePath = join(dir, "quota-cache.json");
	writeFileSync(cachePath, JSON.stringify({ version: 1, cachedAt: snapshot.capturedAt, snapshots: [snapshot] }));
	const reading = cachedQuotaReading("codex", { cachePath });
	assert.deepEqual(reading, { at: "2026-12-22T10:00:00.000Z", windows: { "5h": 80.04, week: 50 } });
	assert.equal(freshQuotaReading(reading, Date.parse("2026-12-22T10:00:30.000Z")), true);
	assert.equal(freshQuotaReading(reading, Date.parse("2026-12-22T10:02:00.000Z")), false);
	assert.equal(freshQuotaReading(reading, Date.parse("2026-12-22T09:59:59.000Z")), false, "a reading from the future is not fresh");
});

function conversationHarness(options: { readonly ledger?: PodaDelegationLedger; readonly infoQuota?: () => PodaQuotaReading | null } = {}) {
	let chat: PodaChatState;
	const sent: Parameters<PodaOrchestratorPort["send"]>[0][] = [];
	const quotaCalls: string[] = [];
	let pendingResolve: ((reply: PodaOrchestratorReply) => void) | null = null;
	const host: PodaConversationHost = {
		chat: () => chat,
		setChat: (change) => void (chat = { ...chat, ...change }),
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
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
		...(options.infoQuota
			? {
					quotaReading: (account: string) => {
						quotaCalls.push(account);
						return options.infoQuota!();
					},
				}
			: {}),
	};
	const deps: PodaConversationDeps = {
		agents: { list: () => [], send: () => assert.fail("no specialist expected") },
		orchestrator: {
			clis: () => [{ name: "claude", available: true, clean: true }],
			send: (params) => {
				sent.push(params);
				const done = new Promise<PodaOrchestratorReply>((resolve) => void (pendingResolve = resolve));
				return { cancel: () => {}, done };
			},
		},
		info,
		workingDir: "C:/proyecto",
		branch: null,
		isSecret: () => false,
		guardOk: () => true,
		...(options.ledger ? { delegations: options.ledger } : {}),
	};
	const conversation = new PodaConversation(host, deps);
	chat = conversation.initialChat();
	const start = (text: string): void => {
		conversation.paste(text);
		conversation.press("\r", { name: "return" });
	};
	const finish = async (reply: PodaOrchestratorReply): Promise<void> => {
		pendingResolve!(reply);
		await new Promise((done) => setImmediate(done));
	};
	const reply = (fields: Partial<PodaOrchestratorReply> = {}): PodaOrchestratorReply => ({
		ok: true,
		text: "listo",
		slot: "claude",
		harness: "claude",
		model: "sonnet",
		sessionId: "sess-1",
		durationMs: 1000,
		tokens: null,
		notes: [],
		contextTokens: null,
		...fields,
	});
	return { conversation, chat: () => chat, sent, quotaCalls, start, finish, reply };
}

test("ledger: a conversation writes one turn record per end, with quota only when fresh, and a failed write never breaks the turn", async () => {
	const records: PodaDelegationRecord[] = [];
	let quotaCall = 0;
	const harness = conversationHarness({
		ledger: { record: (entry) => void records.push(entry), history: () => records },
		infoQuota: () => {
			quotaCall += 1;
			return quotaCall % 2 === 1
				? { at: new Date(Date.now() - 400).toISOString(), windows: { "5h": 80 } }
				: { at: new Date().toISOString(), windows: { "5h": 72.5 } };
		},
	});
	const usage = readTurnUsage("claude", [assistant("m1", { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 }), result({ input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 })]);
	harness.start("hola");
	await harness.finish(harness.reply({ turnUsage: usage }));
	assert.equal(records.length, 1);
	const first = records[0]!;
	assert.equal(first.kind, "turn");
	assert.equal(first.parent, `poda-terminal:${harness.sent[0]!.terminalId}:${harness.sent[0]!.turnId}`);
	assert.equal(first.turn?.cli, "claude");
	assert.equal(first.turn?.model, "sonnet");
	assert.equal(first.turn?.effort, "auto");
	assert.equal(first.turn?.ok, true);
	assert.equal(first.turn?.cancelled, false);
	assert.equal(first.turn?.violation, false);
	assert.equal(first.turn?.resumed, false);
	assert.equal(first.turn?.wallMs, 1000);
	assert.equal(first.turn?.usage?.requests, 1);
	assert.deepEqual(first.turn?.quota?.before?.windows, { "5h": 80 });
	assert.deepEqual(first.turn?.quota?.after?.windows, { "5h": 72.5 });
	assert.equal(Date.parse(first.turn!.quota!.before!.at) < Date.parse(first.turn!.quota!.after!.at), true);
	// Second turn resumes the session and records resumed: true.
	harness.start("sigue");
	await harness.finish(harness.reply({ turnUsage: usage }));
	assert.equal(records.length, 2);
	assert.equal(records[1]!.turn?.resumed, true);

	// Error, cancel and violation each write once, with their flags.
	const ends = conversationHarness({ ledger: { record: (entry) => void records.push(entry), history: () => records } });
	ends.start("error");
	await ends.finish(ends.reply({ ok: false, text: "fallo", sessionId: null, turnUsage: usage }));
	ends.start("cancela");
	ends.conversation.cancel();
	await ends.finish(ends.reply({ ok: false, text: "Cancelado.", sessionId: null, turnUsage: usage }));
	ends.start("viola");
	await ends.finish(ends.reply({ ok: false, violation: true, text: "violación", sessionId: null, turnUsage: usage }));
	assert.equal(records.length, 5);
	assert.deepEqual(
		records.slice(2).map((entry) => [entry.kind, entry.turn?.ok, entry.turn?.cancelled, entry.turn?.violation]),
		[
			["turn", false, false, false],
			["turn", false, true, false],
			["turn", false, false, true],
		],
	);

	// Stale quota readings are null, never a measurement.
	const stale: PodaDelegationRecord[] = [];
	const staleHarness = conversationHarness({
		ledger: { record: (entry) => void stale.push(entry), history: () => stale },
		infoQuota: () => ({ at: new Date(Date.now() - 120_000).toISOString(), windows: { "5h": 80 } }),
	});
	staleHarness.start("hola");
	await staleHarness.finish(staleHarness.reply({ turnUsage: usage }));
	assert.equal(stale.length, 1);
	assert.equal(stale[0]!.turn?.quota, null);

	// A failed write does not break the turn.
	let attempts = 0;
	const broken = conversationHarness({ ledger: { record: () => { attempts += 1; throw new Error("disco lleno"); } } });
	broken.start("hola");
	await broken.finish(broken.reply({ turnUsage: usage }));
	assert.equal(attempts, 1);
	assert.equal(broken.chat().pending, null);
	assert.ok(broken.chat().entries.some((entry) => entry.kind === "agent" && entry.text === "listo"));
});

test("consumers: a turn record in the middle never counts as a run, correction, start failure or edit", () => {
	const parent = "poda-terminal:t:7";
	const runs = [
		runRecord(parent, "work-1", { wrote: true, durationMs: 2000, accounting: baseUsage(100, 0, 1000, 20) }),
		runRecord("poda-terminal:t:8", "work-2", { accounting: baseUsage(200, 10, 2000, 30) }),
		runRecord("poda-terminal:t:9", "work-3", { accounting: baseUsage(300, 20, 3000, 40) }),
	];
	const turnUsage = readTurnUsage("claude", [assistant("m1", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 }), result({ input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 })]);
	const turn = turnRecord(parent, turnUsage, ago(30));
	const withTurn = [runs[0]!, turn, runs[1]!, runs[2]!];
	const without = [...runs];
	assert.equal(learningSummary(withTurn, NOW), learningSummary(without, NOW));
	assert.equal(learningSummary([turn], NOW), learningSummary([], NOW));
	assert.deepEqual([...agentStandings(withTurn, NOW).entries()], [...agentStandings(without, NOW).entries()]);
	assert.equal(usualSpend(withTurn, "work", "opencode"), usualSpend(without, "work", "opencode"));
	assert.deepEqual(summarizeDelegationTokens(withTurn, NOW), summarizeDelegationTokens(without, NOW));
	assert.equal(correctedRun(withTurn, parent)?.runId, correctedRun(without, parent)?.runId);
	assert.deepEqual([...correctedRuns(withTurn)], [...correctedRuns(without)]);
	assert.deepEqual([...verifiedRuns(withTurn)], [...verifiedRuns(without)]);
	const strip = (text: string): string => {
		const lines = text.split("\n");
		const start = lines.findIndex((line) => line.startsWith("Orquestador "));
		if (start < 0) return text;
		let end = start + 1;
		while (end < lines.length && !lines[end]!.startsWith("Reparto") && !lines[end]!.startsWith("Eficacia")) end += 1;
		return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
	};
	assert.equal(strip(resultsSummary(withTurn, [], NOW)), resultsSummary(without, [], NOW));
	// A turn record that carries a start failure's old shape still does not count as a not-started run.
	const tricky = turnRecord("poda-terminal:t:10", null, ago(20), { ok: false, durationMs: 1, tokens: null } as Partial<PodaDelegationRecord>);
	assert.equal(learningSummary([...without, tricky], NOW), learningSummary(without, NOW));
});

test("consumers: delegate-server listing is unchanged by a turn record in the middle", async () => {
	const parent = "poda-terminal:t:1";
	const run = runRecord(parent, "work-1", { accounting: baseUsage(100, 0, 1000, 20) });
	const turn = turnRecord(parent, null, ago(30));
	const options = (history: readonly PodaDelegationRecord[]) => ({
		port: { list: () => [], send: () => assert.fail("no agent expected") },
		workingDir: "C:/proyecto",
		clean: true,
		ledger: { record: () => {}, history: () => history },
	});
	const without = await callDelegateTool({}, options([run]));
	const withTurn = await callDelegateTool({}, options([run, turn]));
	assert.equal(withTurn.content[0]!.text, without.content[0]!.text);
});

test("turnTotals: orchestrator plus its agents, unknown stays apart and cost counts missing runs", () => {
	const parent = "poda-terminal:t:1";
	const usage = readTurnUsage("claude", [
		assistant("m1", { input_tokens: 2, cache_creation_input_tokens: 5, cache_read_input_tokens: 50, output_tokens: 20 }, [{ type: "tool_use", id: "t1", name: "idu_do", input: { action: "wait", run: "r" } }]),
		result({ input_tokens: 10, cache_creation_input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 20 }),
	], { wallMs: 1000 });
	const turn = turnRecord(parent, usage);
	const known = runRecord(parent, "work-1", { accounting: baseUsage(100, 0, 200, 10, 0.2), durationMs: 400 });
	const unknown = runRecord(parent, "work-2", { accounting: undefined, tokens: { input: 50, output: 5 }, durationMs: 600 });
	const elsewhere = runRecord("poda-terminal:t:2", "work-3", { accounting: baseUsage(999, 0, 0, 0), durationMs: 50 });
	const totals = turnTotals([turn, known, unknown, elsewhere], parent);
	assert.equal(totals.found, true);
	assert.equal(totals.turns, 1);
	assert.equal(totals.runs, 2);
	assert.equal(totals.newInput, 110);
	assert.equal(totals.cacheRead, 300);
	assert.equal(totals.cacheWrite, 5);
	assert.equal(totals.outputVisible, 30);
	assert.equal(totals.reasoning, null);
	assert.equal(totals.costUsd, 0.45);
	assert.equal(totals.runsWithoutCost, 1);
	assert.equal(totals.runsWithoutAccounting, 1);
	assert.equal(totals.wallMs, 1000);
	assert.equal(totals.agentsMs, 1000);
	assert.deepEqual(totals.waiting, usage.waiting);
	assert.equal(totals.partial, false);
	assert.deepEqual(totals.calls, { "idu_do:wait": 1 });
	const sparse = turnTotals([turnRecord(parent, readTurnUsage("claude", [assistant("m1", { input_tokens: 10 })]))], parent);
	assert.equal(sparse.newInput, 10);
	assert.equal(sparse.cacheRead, null);
	assert.equal(sparse.cacheWrite, null);
	assert.equal(sparse.outputVisible, null);
	assert.equal(sparse.costUsd, null);
});

function resultadosTurn(over: { work: number; cache: number; start: number; waitShare: number; cost: number; waitMs?: number }, at: string, parent: string): PodaDelegationRecord {
	const account = baseUsage(1000, over.work - 1000 - 27_000, over.cache, 27_000, over.cost);
	const input = accountInputFor(account);
	const waited = Math.round(input * over.waitShare);
	const waiting = { requests: 1, newInput: waited, cacheRead: 0, cacheWrite: 0, output: 100 };
	const start = { newInput: 1000, cacheWrite: 10_000, cacheRead: over.start - 11_000, total: over.start };
	const usage: TurnUsage = {
		requests: 1,
		start,
		peakContext: over.start,
		lastContext: over.start,
		compactions: 0,
		model: "claude-test",
		contextWindow: 200000,
		account,
		models: null,
		everyone: null,
		costUsd: account.costUsd,
		costOrigin: account.costOrigin,
		numTurns: 1,
		apiDurationMs: 100,
		wallMs: 1000,
		calls: {},
		waiting,
		subagentRequests: 0,
		subagentTokens: null,
		subagentsInResult: null,
		partial: false,
		resumed: false,
		times: { toolsMs: null, waitingMs: over.waitMs ?? null, modelMs: null, subagentsMs: null, subagentsUnionMs: null },
	};
	return turnRecord(parent, usage, at);
}

function accountInputFor(account: TokenAccount): number {
	return (account.newInput ?? 0) + (account.cacheRead ?? 0) + (account.cacheWrite ?? 0);
}

test("/resultados: adds the Orquestador line only with data, in Spanish grammar and with the previous week in brackets", () => {
	const current = Array.from({ length: 12 }, (_, index) => resultadosTurn({ work: 38_000, cache: 2_100_000, start: 14_000, waitShare: 0.31, cost: 0.42, waitMs: 60_000 }, ago(60 + index), `poda-terminal:t:${index}`));
	const previous = Array.from({ length: 3 }, (_, index) => resultadosTurn({ work: 30_000, cache: 1_800_000, start: 12_000, waitShare: 0.25, cost: 0.38, waitMs: 30_000 }, ago(8 * 24 * 60 + index), `poda-terminal:p:${index}`));
	const out = resultsSummary([...current, ...previous], [], NOW);
	const text = flat(out);
	assert.match(text, /Eficiencia pocos datos/);
	assert.match(
		text,
		/Orquestador 12 turnos · 38k tokens de trabajo y 2,1M de caché por turno \(30k tokens y 1,8M de caché\) · arranca con 14k \(12k\) · esperar costó 31 % de su entrada \(25 %\) · esperó 1 min por turno \(30 s\) · ~\$0,42 API por turno \(~\$0,38\)/,
	);
	assert.match(text, /Reparto pocos datos/);
	for (const line of out.split("\n")) assert.ok(line.length <= 100, `line is ${line.length}: ${line}`);
	assert.doesNotMatch(resultsSummary([], [], NOW), /Orquestador/);
	// Under three cases it says pocos datos and never a percentage.
	const few = resultsSummary(current.slice(0, 2), [], NOW);
	const fewText = flat(few);
	assert.match(fewText, /Orquestador 2 turnos · pocos datos · arranca con pocos datos · esperar: pocos datos · costo API: pocos datos/);
	assert.doesNotMatch(fewText, /%/);
	assert.doesNotMatch(fewText, /esperó/);
	assert.match(flat(resultsSummary(current.slice(0, 1), [], NOW)), /Orquestador 1 turno ·/);
	// No previous week in brackets becomes pocos datos where it fits.
	const onlyCurrent = flat(resultsSummary(current.slice(0, 3), [], NOW));
	assert.match(onlyCurrent, /38k tokens de trabajo y 2,1M de caché por turno \(pocos datos\)/);
	assert.match(onlyCurrent, /esperó 1 min por turno \(pocos datos\)/);
});

test("times: tool, waiting and subagent intervals are unions measured from line arrival", () => {
	const lines = [
		assistant("m1", { input_tokens: 1 }, [
			{ type: "tool_use", id: "t1", name: "Read", input: {} },
			{ type: "tool_use", id: "t2", name: "Read", input: {} },
		]),
		assistant("m2", { input_tokens: 1 }, [
			{ type: "tool_use", id: "w1", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r1" } },
			{ type: "tool_use", id: "w2", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r2" } },
		]),
		assistant("m3", { input_tokens: 1 }, [
			{ type: "tool_use", id: "n1", name: "mcp__idu-pi__idu_do", input: { need: "haz algo" } },
			{ type: "tool_use", id: "s1", name: "mcp__idu-pi__idu_do", input: { action: "start", need: "otra cosa" } },
		]),
		assistant("m4", { input_tokens: 1 }, [
			{ type: "tool_use", id: "a1", name: "Agent", input: {} },
			{ type: "tool_use", id: "a2", name: "Task", input: {} },
		]),
		toolResult("t1"),
		toolResult("w1"),
		toolResult("t2"),
		toolResult("w2"),
		toolResult("n1"),
		toolResult("s1"),
		toolResult("a1"),
		toolResult("a2"),
		result({ input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 }),
	];
	const at = [0, 100, 200, 300, 1000, 2000, 3000, 4000, 4500, 4600, 5000, 6000, 8000];
	const reader = new TurnUsageReader("claude");
	lines.forEach((line, index) => reader.read(line, at[index]!));
	const usage = reader.finish({ wallMs: 10_000 });
	// Parallel calls overlap: t1/t2 and w1/w2 are each counted once.
	assert.equal(usage.times.toolsMs, 6000);
	assert.equal(usage.times.waitingMs, 4400, "two waits overlap and `action: start` does not block");
	assert.equal(usage.times.modelMs, 4000);
	assert.equal(usage.times.subagentsMs, 10_400, "4700 + 5700");
	assert.equal(usage.times.subagentsUnionMs, 5700);
	// A call without result closes at the end of the turn.
	const openReader = new TurnUsageReader("claude");
	openReader.read(assistant("m1", { input_tokens: 1 }, [{ type: "tool_use", id: "open", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r" } }]), 1000);
	openReader.read(result({ input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 }), 5000);
	const open = openReader.finish({ wallMs: 6000 });
	assert.equal(open.times.toolsMs, 4000);
	assert.equal(open.times.waitingMs, 4000);
	assert.equal(open.times.modelMs, 2000);
	// Without arrival times every field is null.
	const untimed = readTurnUsage("claude", lines, { wallMs: 10_000 });
	assert.deepEqual(untimed.times, { toolsMs: null, waitingMs: null, modelMs: null, subagentsMs: null, subagentsUnionMs: null });
});

test("times: Pi and Command Code tool intervals come from their separate start/end events", () => {
	const piLines = [
		claude({ type: "message_end", message: { role: "assistant", model: "m", usage: { input: 1, output: 1 }, content: [{ type: "toolCall", id: "call1", name: "idu_do", arguments: { action: "wait", run: "r" } }] } }),
		claude({ type: "tool_execution_start", toolCallId: "call1", toolName: "idu_do", args: { action: "wait", run: "r" } }),
		claude({ type: "tool_execution_end", toolCallId: "call1", toolName: "idu_do", result: {} }),
		claude({ type: "agent_settled" }),
	];
	const piReader = new TurnUsageReader("pi");
	[0, 100, 500, 1200].forEach((at, index) => piReader.read(piLines[index]!, at));
	const pi = piReader.finish({ wallMs: 2000 });
	assert.deepEqual(pi.times, { toolsMs: 500, waitingMs: 500, modelMs: 1500, subagentsMs: null, subagentsUnionMs: null });

	const cmdcLines = [
		claude({ type: "event", event: { type: "message_end", content: [{ type: "tool_use", id: "a1", name: "agent", input: {} }] } }),
		claude({ type: "event", event: { type: "tool_queued", toolCallId: "a1", toolName: "agent", input: {} } }),
		claude({ type: "event", event: { type: "tool_completed", toolCallId: "a1", toolName: "agent", result: {} } }),
		claude({ type: "result", subtype: "success", is_error: false, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }),
	];
	const cmdcReader = new TurnUsageReader("commandcode");
	[0, 100, 500, 1000].forEach((at, index) => cmdcReader.read(cmdcLines[index]!, at));
	const cmdc = cmdcReader.finish({ wallMs: 1000 });
	assert.deepEqual(cmdc.times, { toolsMs: 500, waitingMs: 0, modelMs: 500, subagentsMs: null, subagentsUnionMs: null });
});

test("turnTotals: repeated runId counts once (last), parallel agents sum 20 min and union 12 min", () => {
	const parent = "poda-terminal:t:parallel";
	const startA = new Date(NOW - 12 * 60_000).toISOString();
	const startB = new Date(NOW - 10 * 60_000).toISOString();
	const duplicate = runRecord(parent, "work-1", { runId: "IDU-a", startedAt: startA, durationMs: 1000, accounting: baseUsage(999, 0, 0, 0), at: ago(5) });
	const a = runRecord(parent, "work-1", { runId: "IDU-a", startedAt: startA, durationMs: 10 * 60_000, accounting: baseUsage(100, 0, 0, 0), at: ago(5) });
	const b = runRecord(parent, "work-2", { runId: "IDU-b", startedAt: startB, durationMs: 10 * 60_000, accounting: baseUsage(200, 0, 0, 0), at: ago(5) });
	const held = { ...runRecord(parent, "work-9", { runId: "IDU-held", accounting: baseUsage(500, 0, 0, 0) }), kind: "held" as const, labels: ["recall" as const] };
	const totals = turnTotals([duplicate, a, b, held], parent);
	assert.equal(totals.runs, 2);
	assert.equal(totals.newInput, 300, "the duplicate's 999 and the held record are not counted");
	assert.equal(totals.agentsMs, 20 * 60_000);
	assert.equal(totals.agentsUnionMs, 12 * 60_000);
	assert.equal(totals.parallelSavedMs, 8 * 60_000);
	// Old records without startedAt use `at - durationMs`.
	const oldParent = "poda-terminal:t:old";
	const oldA = runRecord(oldParent, "work-1", { runId: "IDU-old-a", durationMs: 4 * 60_000, at: new Date(NOW - 2 * 60_000).toISOString() });
	const oldB = runRecord(oldParent, "work-2", { runId: "IDU-old-b", durationMs: 4 * 60_000, at: new Date(NOW - 4 * 60_000).toISOString() });
	const old = turnTotals([oldA, oldB], oldParent);
	assert.equal(old.agentsMs, 8 * 60_000);
	assert.equal(old.agentsUnionMs, 6 * 60_000);
	assert.equal(old.parallelSavedMs, 2 * 60_000);
});

test("agentRows: one row per run with unknown values null", () => {
	const parent = "poda-terminal:t:rows";
	const history = [
		runRecord(parent, "work-1", { runId: "IDU-1", startedAt: new Date(NOW - 9000).toISOString(), durationMs: 4000, accounting: baseUsage(1, 0, 0, 0, 0.01), stoppedBy: "user", outcome: "stopped", unreported: 9, model: "m1-old", harness: "claude" }),
		runRecord(parent, "work-2", { runId: "IDU-2", durationMs: 1000, accounting: undefined, tokens: { input: 50, output: 5 }, harness: "opencode", model: "m2", outcome: "finished", stoppedBy: undefined }),
		runRecord(parent, "work-3", { runId: null, outcome: "not_started", accounting: undefined, tokens: null, durationMs: undefined, startedAt: undefined }),
		runRecord("poda-terminal:t:other", "work-4", { runId: "IDU-other" }),
		runRecord(parent, "work-1", { runId: "IDU-1", startedAt: new Date(NOW - 5000).toISOString(), durationMs: 4000, accounting: baseUsage(100, 10, 200, 20, 0.5), stoppedBy: "user", outcome: "stopped", unreported: 2, model: "m1-last", harness: "claude" }),
	];
	const rows = agentRows(history, parent);
	assert.equal(rows.length, 3);
	const first = rows.find((row) => row.runId === "IDU-1")!;
	assert.equal(first.model, "m1-last", "the last record with the same runId wins");
	assert.equal(first.startedAt, new Date(NOW - 5000).toISOString());
	assert.deepEqual([first.newInput, first.cacheRead, first.cacheWrite, first.output, first.costUsd, first.costKnown], [100, 200, 10, 20, 0.5, true]);
	assert.equal(first.unreported, 2);
	const old = rows.find((row) => row.runId === "IDU-2")!;
	assert.deepEqual([old.newInput, old.cacheRead, old.cacheWrite, old.output, old.costUsd, old.costKnown], [null, null, null, 5, null, false]);
	const notStarted = rows.find((row) => row.runId === null)!;
	assert.deepEqual([notStarted.startedAt, notStarted.durationMs, notStarted.outcome, notStarted.stoppedBy, notStarted.unreported], [null, null, "not_started", null, null]);
});

test("workSplit: direct work, looks, avoided recalls/repeats, recallNotEnough and delegated/notStarted", () => {
	const parent = "poda-terminal:t:split";
	const direct = (action: string): PodaDelegationRecord => ({ v: 1, at: ago(10), kind: "direct", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: action as PodaDelegationRecord["direct"] });
	const held = (labels: PodaDelegationRecord["labels"], needHash: string): PodaDelegationRecord => ({ v: 1, at: ago(9), kind: "held", parent, asked: "explore-1", slot: "explore-1", words: [], needHash, files: 0, labels });
	const history: PodaDelegationRecord[] = [
		direct("edit"),
		direct("undo"),
		direct("test"),
		direct("armario"),
		direct("add"),
		direct("remove"),
		direct("predict"),
		direct("hit"),
		held(["recall"], "same"),
		held(["recall"], "memory"),
		held(["repeat"], "repeat"),
		runRecord(parent, "explore-1", { runId: "IDU-same", needHash: "same", outcome: "finished" }),
		runRecord(parent, "explore-2", { runId: "IDU-no", needHash: "no", outcome: "not_started" }),
		{ ...direct("edit"), parent: "poda-terminal:t:other" },
	];
	assert.deepEqual(workSplit(history, parent, { "idu_do:look": 2 }), {
		direct: 8,
		looks: 2,
		avoidedByMemory: 1,
		avoidedByRepeat: 1,
		recallNotEnough: 1,
		delegated: 1,
		notStarted: 1,
	});
});

test("resumed Claude: result.usage is this turn while modelUsage/total_cost_usd are accumulated and marked", () => {
	const lines = [
		assistant("m1", { input_tokens: 5, cache_creation_input_tokens: 10, cache_read_input_tokens: 100, output_tokens: 2 }),
		assistant("s1", { input_tokens: 1, cache_creation_input_tokens: 5, cache_read_input_tokens: 0, output_tokens: 3 }, [], { parent_tool_use_id: "toolu_1" }),
		result(
			{ input_tokens: 12, cache_creation_input_tokens: 37053, cache_read_input_tokens: 1550284, output_tokens: 4767 },
			{
				total_cost_usd: 4.2560958,
				modelUsage: { "claude-opus-5-5": { inputTokens: 70, cacheCreationInputTokens: 260446, cacheReadInputTokens: 6052639, outputTokens: 48086, costUSD: 4.2560958 } },
			},
		),
	];
	const resumed = readTurnUsage("claude", lines, { resumed: true, wallMs: 1000 });
	assert.equal(resumed.resumed, true);
	assert.equal(resumed.accumulated, true);
	assert.deepEqual([resumed.account?.newInput, resumed.account?.cacheWrite, resumed.account?.cacheRead, resumed.account?.outputVisible], [12, 37053, 1550284, 4767]);
	assert.equal(resumed.account?.version, TOKEN_ACCOUNTING_VERSION, "accumulated runs stay version 1");
	assert.deepEqual([resumed.account?.costUsd, resumed.costUsd, resumed.costOrigin], [null, null, null]);
	assert.deepEqual([resumed.models, resumed.everyone], [null, null]);
	const totals = turnTotals([turnRecord("p", resumed), runRecord("p", "work-1", { runId: "IDU-r", accounting: baseUsage(10, 0, 0, 0, 0.2) })], "p");
	assert.equal(totals.newInput, 22);
	assert.equal(totals.costUsd, 0.2, "the accumulated session cost is not added");
	// A non-resumed run of the same shape uses the model breakdown normally.
	const fresh = readTurnUsage("claude", lines, { resumed: false });
	assert.equal(fresh.accumulated, undefined);
	assert.equal(fresh.everyone?.newInput, 70);
	assert.equal(fresh.costUsd, 4.2560958);
});

async function replyWithLog(params: { readonly harness: string; readonly lines: readonly string[]; readonly usage?: UsageReport; readonly isResumed?: boolean; readonly t: TestContext }): Promise<PodaAgentReply> {
	mkdirSync(IDU_LOGS_DIR, { recursive: true });
	const logPath = join(IDU_LOGS_DIR, `poda-turn-subagent-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
	writeFileSync(logPath, `${params.lines.join("\n")}\n`, "utf8");
	params.t.after(() => rmSync(logPath, { force: true }));
	const full = {
		runId: "IDU-9",
		status: "completed",
		summary: "ok",
		harness: params.harness,
		model: "m",
		sessionId: "s",
		exitCode: 0,
		durationMs: 1000,
		logPath,
		...(params.usage ? { usage: params.usage } : {}),
		...(params.isResumed !== undefined ? { isResumed: params.isResumed } : {}),
	} as DelegateResult;
	const record = { runId: "IDU-9", status: "completed", logPath, profile: { harness: params.harness }, ...(params.isResumed !== undefined ? { isResumed: params.isResumed } : {}) } as unknown as RunRecord;
	const manager: NonNullable<PodaPortDeps["manager"]> = {
		delegate: async () => ({ runId: "IDU-9" }) as DelegateResult,
		getStatus: () => record,
		getResult: () => full,
		waitForCompletion: async () => full,
	};
	return idupiAgentPort({ manager }).send({ slot: "work-1", text: "t", sessionId: null, clean: false, workingDir: tmpdir(), onProgress: () => {} }).done;
}

test("subagent accounting: Claude whole log uses everyone (subagents included) and tokens agree; OpenCode/Command Code mark unreported calls", async (t) => {
	const claudeLines = [
		assistant("m1", { input_tokens: 15, cache_creation_input_tokens: 100, cache_read_input_tokens: 100, output_tokens: 20 }),
		assistant("s1", { input_tokens: 1, cache_creation_input_tokens: 20, cache_read_input_tokens: 0, output_tokens: 3 }, [], { parent_tool_use_id: "toolu_1" }),
		result(
			{ input_tokens: 15, cache_creation_input_tokens: 100, cache_read_input_tokens: 100, output_tokens: 20 },
			{
				modelUsage: {
					"claude-opus-5-5": { contextWindow: 1000000, inputTokens: 15, cacheCreationInputTokens: 100, cacheReadInputTokens: 100, outputTokens: 20, costUSD: 0.2 },
					"claude-haiku-5-5": { contextWindow: 200000, inputTokens: 2, cacheCreationInputTokens: 30, cacheReadInputTokens: 20, outputTokens: 40, costUSD: 0.05 },
				},
			},
		),
	];
	const claudeReply = await replyWithLog({ harness: "claude", lines: claudeLines, t });
	assert.deepEqual(
		[claudeReply.account?.newInput, claudeReply.account?.cacheWrite, claudeReply.account?.cacheRead, claudeReply.account?.outputVisible, claudeReply.account?.costUsd],
		[17, 130, 120, 60, 0.25],
	);
	assert.deepEqual(claudeReply.tokens, { input: 267, output: 60 });
	assert.equal(claudeReply.unreported, undefined, "Claude reports subagent spend in modelUsage");
	assert.equal(claudeReply.account?.version, TOKEN_ACCOUNTING_WITH_SUBAGENTS, "a Claude run read from its whole log is version 2");

	const opencodeReply = await replyWithLog({
		harness: "opencode",
		lines: [claude({ type: "tool_use", part: { id: "c1", tool: "subagent", state: { status: "completed", input: {} } } })],
		usage: report("opencode", { inputTokens: 10, cacheReadTokens: 3, outputTokens: 2 }),
		t,
	});
	assert.equal(opencodeReply.unreported, 1);
	assert.equal(opencodeReply.account?.version, TOKEN_ACCOUNTING_VERSION, "OpenCode records stay version 1");
	assert.deepEqual(opencodeReply.tokens, { input: 13, output: 2 });

	const cmdcReply = await replyWithLog({
		harness: "commandcode",
		lines: [claude({ type: "event", event: { type: "message_end", content: [{ type: "tool_use", id: "a1", name: "agent", input: {} }] } })],
		usage: report("commandcode", { inputTokens: 10, cacheReadTokens: 2, outputTokens: 3 }),
		t,
	});
	assert.equal(cmdcReply.unreported, 1);
	assert.deepEqual(cmdcReply.tokens, { input: 10, output: 3 });
});

test("delegate-server: run records carry startedAt and unreported", async () => {
	const agents: PodaAgentInfo[] = [{ slot: "work-1", harness: "opencode", model: "m", effort: null, role: "Trabajo", canWrite: true }];
	const records: PodaDelegationRecord[] = [];
	const before = Date.now();
	const result = await callDelegateTool(
		{ need: "haz algo", agent: "work-1" },
		{
			port: {
				list: () => agents,
				send: () => ({ cancel: () => {}, done: Promise.resolve({ ok: true, text: "hecho", slot: "work-1", harness: "opencode", model: "m", sessionId: null, durationMs: 1000, tokens: null, notes: [], runId: "IDU-x", unreported: 2 }) }),
			},
			workingDir: tmpdir(),
			clean: false,
			parent: "poda-terminal:t:record",
			ledger: { record: (entry) => void records.push(entry), history: () => records },
		},
	);
	assert.equal(result.isError, undefined);
	const run = records.find((entry) => entry.kind === "run")!;
	assert.ok(run.startedAt && Date.parse(run.startedAt) >= before - 5 && Date.parse(run.startedAt) <= Date.now() + 5);
	assert.equal(run.unreported, 2);
});

test("orchestrator: the reply carries the turn usage, also when the CLI ends with an error", async () => {
	const session = "11111111-1111-4111-8111-111111111111";
	const lines = [
		JSON.stringify({ type: "system", subtype: "init", session_id: session, tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi" }], slash_commands: [], skills: [], plugins: [] }),
		JSON.stringify({
			type: "assistant",
			message: {
				id: "m1",
				model: "claude-test",
				usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 },
				content: [{ type: "tool_use", id: "t1", name: "mcp__idu-pi__idu_do", input: { action: "wait", run: "r1" } }],
			},
		}),
		JSON.stringify({
			type: "result",
			subtype: "success",
			result: "listo",
			session_id: session,
			is_error: false,
			usage: { input_tokens: 20, cache_creation_input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 30 },
			total_cost_usd: 0.1,
			num_turns: 2,
			duration_api_ms: 500,
			modelUsage: { "claude-test": { contextWindow: 200000 } },
		}),
	];
	const port = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", `for (const l of ${JSON.stringify(lines)}) console.log(l)`] }) });
	const call = port.send({ config: { cli: "claude", profile: "principal", model: "sonnet", effort: "auto" }, text: "hola", sessionId: session, workingDir: process.cwd(), onActivity: () => {} });
	const reply = await call.done;
	assert.equal(reply.ok, true, reply.text);
	assert.equal(reply.text, "listo");
	assert.equal(reply.turnUsage?.partial, false);
	assert.equal(reply.turnUsage?.resumed, true);
	assert.equal(reply.turnUsage?.requests, 1);
	assert.equal(reply.turnUsage?.calls["idu_do:wait"], 1);
	assert.equal(reply.turnUsage?.waiting?.requests, 1);
	assert.deepEqual([reply.turnUsage?.account?.newInput, reply.turnUsage?.account?.cacheWrite, reply.turnUsage?.account?.cacheRead], [20, 100, 50]);
	// A resumed Claude session's total_cost_usd/modelUsage are accumulated: marked and not counted as this turn.
	assert.equal(reply.turnUsage?.accumulated, true);
	assert.equal(reply.turnUsage?.costUsd, null);
	assert.equal(reply.turnUsage?.everyone, null);
	assert.equal(typeof reply.turnUsage?.times.toolsMs, "number", "the orchestrator passes Date.now() for line arrival");
	assert.equal(typeof reply.turnUsage?.times.waitingMs, "number");
	assert.equal(typeof reply.turnUsage?.times.modelMs, "number");

	// An error after a line keeps what was seen, with partial true.
	const failing = lines.slice(0, 2);
	const errorPort = idupiOrchestratorPort({ launcher: () => ({ command: process.execPath, args: ["-e", `for (const l of ${JSON.stringify(failing)}) console.log(l); process.exitCode = 1`] }) });
	const failed = await errorPort.send({ config: { cli: "claude", profile: "principal", model: "sonnet", effort: "auto" }, text: "hola", sessionId: session, workingDir: process.cwd(), onActivity: () => {} }).done;
	assert.equal(failed.ok, false);
	assert.equal(failed.turnUsage?.requests, 1);
	assert.equal(failed.turnUsage?.partial, true);
	assert.equal(failed.turnUsage?.start?.total, 110);
});
