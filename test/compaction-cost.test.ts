import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

const SCRIPT = join(process.cwd(), "scripts", "poda-bench", "compaction-cost.mjs");
const ANATOMY = join(process.cwd(), "scripts", "poda-bench", "turn-anatomy.mjs");
const BASE = Date.parse("2026-01-01T10:00:00.000Z");
const at = (seconds: number): string => new Date(BASE + seconds * 1000).toISOString();
const json = (value: unknown): string => JSON.stringify(value);

const prompt = (seconds: number, text: string): Record<string, unknown> => ({
	type: "user",
	timestamp: at(seconds),
	message: { role: "user", content: text },
});

const usage = (input: number, cacheWrite: number, cacheRead: number, output = 10): Record<string, number> => ({
	input_tokens: input,
	cache_creation_input_tokens: cacheWrite,
	cache_read_input_tokens: cacheRead,
	output_tokens: output,
});

const assistant = (id: string, seconds: number, used: Record<string, number> | null, content: unknown[]): Record<string, unknown> => ({
	type: "assistant",
	timestamp: at(seconds),
	message: { id, model: "claude-invented", ...(used ? { usage: used } : {}), content },
});

const toolUse = (id: string, name: string, input: Record<string, unknown>): Record<string, unknown> => ({ type: "tool_use", id, name, input });

const toolResults = (seconds: number, pairs: Array<[string, string]>): Record<string, unknown> => ({
	type: "user",
	timestamp: at(seconds),
	message: { role: "user", content: pairs.map(([tool_use_id, content]) => ({ type: "tool_result", tool_use_id, content })) },
});

const compaction = (seconds: number, preTokens: number): Record<string, unknown> => ({
	type: "system",
	subtype: "compact_boundary",
	timestamp: at(seconds),
	compactMetadata: { preTokens },
});

const summary = (seconds: number, content: string): Record<string, unknown> => ({
	type: "user",
	timestamp: at(seconds),
	isCompactSummary: true,
	message: { role: "user", content },
});

const resultLine = (contextWindow: number): Record<string, unknown> => ({
	type: "result",
	modelUsage: { "claude-invented": { contextWindow } },
});

function writeTranscript(t: TestContext, lines: unknown[]): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-compaction-cost-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "invented.jsonl");
	writeFileSync(file, `${lines.map(json).join("\n")}\n`, "utf8");
	return file;
}

function runCost(t: TestContext, file: string, extraArgs: string[] = []): { output: any; stdout: string; stderr: string; status: number | null } {
	const out = `${file}.cost.json`;
	const run = spawnSync(process.execPath, [SCRIPT, file, "all", out, ...extraArgs], { cwd: process.cwd(), encoding: "utf8" });
	const output = run.status === 0 ? JSON.parse(readFileSync(out, "utf8")) : null;
	return { output, stdout: run.stdout, stderr: run.stderr, status: run.status };
}

function mainLines(): unknown[] {
	return [
		prompt(0, "SECRET_USER_PROMPT_ALPHA"),
		assistant("m1", 1, usage(100, 400, 500), [toolUse("r1", "Read", { file_path: "C:/invented/alpha.ts" })]),
		toolResults(2, [["r1", "ALPHA_CONTENT_OLD"]]),
		assistant("m2", 3, usage(0, 0, 2000), [toolUse("r2", "Read", { file_path: "C:/invented/beta.ts" })]),
		toolResults(4, [["r2", "BETA_CONTENT_OLD"]]),
		compaction(10, 2000),
		summary(10.5, `SUMMARY_${"x".repeat(32)}`),
		assistant("m3", 12, usage(50, 100, 350), [
			toolUse("r3", "mcp__idu-pi__idu_do", { look: "C:/invented/alpha.ts?line" }),
			toolUse("r4", "Read", { file_path: "C:/invented/beta.ts" }),
			toolUse("r5", "Grep", { path: "C:/invented/gamma-folder", pattern: "SECRET_PATTERN" }),
		]),
		toolResults(13, [["r3", "ALPHA_CONTENT_OLD"]]),
		toolResults(14, [["r4", "BETA_CONTENT_NEW"]]),
		toolResults(15, [["r5", "GAMMA_CONTENT"]]),
		assistant("m4", 16, usage(0, 0, 900), [toolUse("e1", "Edit", { file_path: "C:/invented/alpha.ts", old_string: "SECRET_OLD", new_string: "SECRET_NEW" })]),
		toolResults(17, [["e1", "ok"]]),
		assistant("m5", 18, usage(0, 0, 1000), [{ type: "text", text: "SECRET_ANSWER_TEXT" }]),
		resultLine(2000),
	];
}

test("compaction cost: one compaction with identical, changed and new reads; no text or paths leak", (t) => {
	const file = writeTranscript(t, mainLines());
	const { output, stdout, stderr, status } = runCost(t, file);
	assert.equal(status, 0, stderr);
	assert.equal(output.rates, null);
	assert.deepEqual(output.turns, [1]);
	assert.deepEqual(output.caveats, [
		"upper bound: without the compaction the context could have hit its limit",
		"avoided reads assume the cache would have stayed alive",
		"rereads count at most: some of them would have been made without the compaction",
	]);
	assert.equal(output.compactions.length, 1);
	const one = output.compactions[0];
	assert.equal(one.turn, 1);
	assert.equal(one.contextBefore, 2000);
	assert.equal(one.contextAfter, 500);
	assert.deepEqual(one.summary, { tokens: null, chars: 40 });
	assert.equal(one.pauseSeconds, 8);
	assert.equal(one.cacheWrittenAfter, 100);
	assert.deepEqual(one.rebuild.identical, { calls: 1, chars: 17, tokens: 9, tokensKind: "estimated", seconds: 1, byTool: { "mcp__idu-pi__idu_do": 1 } });
	// It answered a second after the one before it, not two after both were asked.
	assert.deepEqual(one.rebuild.changed, { calls: 1, chars: 16, tokens: 8, tokensKind: "estimated", seconds: 1, byTool: { Read: 1 } });
	assert.equal(one.rebuild.otherPart.calls, 0);
	assert.deepEqual(one.rebuild.unknown, { calls: 0, chars: 0, tokens: 0, tokensKind: "estimated", seconds: 0, byTool: {} });
	assert.equal(one.rebuild.total.calls, 2);
	assert.equal(one.rebuild.total.chars, 33);
	assert.equal(one.rebuild.total.tokens, 17);
	assert.equal(one.rebuild.total.seconds, 2);
	assert.equal(one.rebuild.total.byTool.Read, 1);
	assert.equal(one.rebuild.total.byTool["mcp__idu-pi__idu_do"], 1);
	assert.deepEqual(one.timeToAction, { requests: 2, seconds: 6 });
	assert.equal(one.netSaving.requestsAfter, 3);
	assert.deepEqual(one.netSaving.tokensByClass, { cacheReadAvoided: 4500, summaryOutput: 20, cacheWrite: 100, rereadsInput: 17 });
	assert.equal(one.netSaving.tokensNet, 4363);
	assert.equal(one.netSaving.usd, null);
	assert.equal(one.lostRequirements, null);
	assert.equal(one.lostRequirementsReason, "the transcript does not show it");
	assert.deepEqual(output.simulated.hideOldToolResults, {
		kind: "simulated",
		keepLast: 20,
		replacementChars: 60,
		results: 6,
		hiddenResults: 0,
		tokensNotCarried: 0,
		tokensKind: "estimated",
		laterRereadsHittingHidden: 0,
		cacheWrittenAgain: null,
	});
	assert.equal(output.simulated.progressiveSummary.kind, "simulated");
	assert.equal(output.simulated.progressiveSummary.thresholdTokens, 1000);
	// 1000, 2000, 500, 900 and 1000 tokens, falling to 500 each time they reach 1000.
	assert.equal(output.simulated.progressiveSummary.tokensNotCarried, 2500);
	assert.equal(output.simulated.progressiveSummary.summaries, 3);
	assert.equal(output.simulated.progressiveSummary.quality, null);

	const raw = JSON.stringify(output);
	const secrets = [
		"SECRET_USER_PROMPT_ALPHA",
		"SECRET_PATTERN",
		"SECRET_OLD",
		"SECRET_NEW",
		"SECRET_ANSWER_TEXT",
		"SUMMARY_",
		"C:/invented",
		"alpha.ts",
		"beta.ts",
		"gamma-folder",
		"ALPHA_CONTENT",
		"BETA_CONTENT",
		"GAMMA_CONTENT",
	];
	for (const secret of secrets) {
		assert.equal(raw.includes(secret), false, `output leaked ${secret}`);
		assert.equal(stdout.includes(secret), false, `stdout leaked ${secret}`);
	}
	assert.match(stdout, /simulated hide-old-results/);
	assert.match(stdout, /simulated progressive-summary/);
});

test("compaction cost: other lines of a file already seen are not called a change of it", (t) => {
	const look = (id: string, path: string): Record<string, unknown> => toolUse(id, "mcp__idu-pi__idu_do", { look: path });
	const file = writeTranscript(t, [
		prompt(0, "PROMPT_PARTS"),
		assistant("p1", 1, usage(0, 0, 1000), [look("l1", "src/a.ts:1-10"), look("l2", "src/b.ts:1-10")]),
		toolResults(2, [["l1", "A_TOP"], ["l2", "B_TOP"]]),
		compaction(5, 1000),
		assistant("p2", 7, usage(0, 0, 300), [look("l3", "src/a.ts:50-60"), look("l4", "src/a.ts:1-10"), look("l5", "src/b.ts:1-10")]),
		toolResults(8, [["l3", "A_BOTTOM"], ["l4", "A_TOP"], ["l5", "B_TOP_EDITED"]]),
	]);
	const { rebuild } = runCost(t, file).output.compactions[0];
	assert.deepEqual([rebuild.identical.calls, rebuild.changed.calls, rebuild.otherPart.calls, rebuild.unknown.calls], [1, 1, 1, 0]);
});

test("compaction cost: --rates adds USD and money is null without it", (t) => {
	const file = writeTranscript(t, mainLines());
	const without = runCost(t, file);
	assert.equal(without.status, 0, without.stderr);
	assert.equal(without.output.rates, null);
	assert.equal(without.output.compactions[0].netSaving.usd, null);
	const withRates = runCost(t, file, ["--rates", "1,2,0.5,4"]);
	assert.equal(withRates.status, 0, withRates.stderr);
	assert.deepEqual(withRates.output.rates, { inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0.5, cacheWritePer1M: 4 });
	assert.equal(withRates.output.compactions[0].netSaving.usd, 0.001742);
});

test("compaction cost: two compactions in a turn split requests, pauses and rebuilding", (t) => {
	const lines = [
		prompt(0, "PROMPT_TWO_COMPACTIONS"),
		assistant("a1", 1, usage(100, 400, 500), [toolUse("t1", "Read", { file_path: "C:/invented/one.ts" })]),
		toolResults(2, [["t1", "ONE"]]),
		compaction(5, 1000),
		summary(5.5, "S".repeat(20)),
		assistant("a2", 7, usage(0, 100, 300), [toolUse("t2", "Read", { file_path: "C:/invented/one.ts" })]),
		toolResults(8, [["t2", "ONE"]]),
		compaction(10, 400),
		summary(10.5, "S".repeat(20)),
		assistant("a3", 12, usage(0, 50, 250), [toolUse("t3", "Read", { file_path: "C:/invented/one.ts" })]),
		toolResults(13, [["t3", "ONE"]]),
		resultLine(200000),
	];
	const file = writeTranscript(t, lines);
	const { output, status, stderr } = runCost(t, file);
	assert.equal(status, 0, stderr);
	assert.equal(output.compactions.length, 2);
	const [first, second] = output.compactions;
	assert.equal(first.contextBefore, 1000);
	assert.equal(first.contextAfter, 400);
	assert.equal(first.pauseSeconds, 5);
	assert.equal(first.netSaving.requestsAfter, 1);
	assert.equal(first.netSaving.tokensByClass.cacheReadAvoided, 600);
	assert.equal(first.netSaving.tokensNet, 488);
	assert.equal(first.rebuild.identical.calls, 1);
	assert.deepEqual(first.timeToAction, { requests: null, seconds: null });
	assert.equal(second.contextBefore, 400);
	assert.equal(second.contextAfter, 300);
	assert.equal(second.pauseSeconds, 4);
	assert.equal(second.netSaving.requestsAfter, 1);
	assert.equal(second.netSaving.tokensByClass.cacheReadAvoided, 100);
	assert.equal(second.netSaving.tokensNet, 38);
	assert.equal(second.rebuild.identical.calls, 1);
});

test("compaction cost: no compaction gives an empty list and still prints the table", (t) => {
	const lines = [
		prompt(0, "PROMPT_NO_COMPACTION"),
		assistant("m1", 1, usage(100, 400, 500), [toolUse("r1", "Read", { file_path: "C:/invented/none.ts" })]),
		toolResults(2, [["r1", "NONE_CONTENT"]]),
		assistant("m2", 3, usage(0, 0, 1000), [{ type: "text", text: "NO_COMPACTION_ANSWER" }]),
		resultLine(200000),
	];
	const file = writeTranscript(t, lines);
	const { output, stdout, status, stderr } = runCost(t, file);
	assert.equal(status, 0, stderr);
	assert.deepEqual(output.compactions, []);
	assert.match(stdout, /turn\s+comp\s+before/);
	assert.match(stdout, /simulated hide-old-results: results=1 hidden=0/);
	assert.equal(stdout.includes("PROMPT_NO_COMPACTION"), false);
});

test("compaction cost: missing timestamps give null pause, null times and null at, never zero", (t) => {
	const lines = [
		prompt(0, "PROMPT_MISSING_TIMESTAMPS"),
		{
			type: "assistant",
			message: {
				id: "m1",
				model: "claude-invented",
				usage: usage(100, 400, 500),
				content: [toolUse("r1", "Read", { file_path: "C:/invented/miss.ts" })],
			},
		},
		{ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "r1", content: "MISSING_CONTENT" }] } },
		{ type: "system", subtype: "compact_boundary", compactMetadata: { preTokens: 1000 } },
		{ type: "user", isCompactSummary: true, message: { role: "user", content: "M".repeat(20) } },
		{
			type: "assistant",
			message: {
				id: "m2",
				model: "claude-invented",
				usage: usage(0, 100, 300),
				content: [
					toolUse("r2", "Read", { file_path: "C:/invented/miss.ts" }),
					toolUse("e1", "Edit", { file_path: "C:/invented/miss.ts" }),
				],
			},
		},
		{
			type: "user",
			message: {
				role: "user",
				content: [
					{ type: "tool_result", tool_use_id: "r2", content: "MISSING_CONTENT" },
					{ type: "tool_result", tool_use_id: "e1", content: "ok" },
				],
			},
		},
	];
	const file = writeTranscript(t, lines);
	const { output, status, stderr } = runCost(t, file);
	assert.equal(status, 0, stderr);
	const one = output.compactions[0];
	assert.equal(one.at, null);
	assert.equal(one.contextBefore, 1000);
	assert.equal(one.contextAfter, 400);
	assert.deepEqual(one.summary, { tokens: null, chars: 20 });
	assert.equal(one.pauseSeconds, null);
	assert.equal(one.rebuild.identical.calls, 1);
	assert.equal(one.rebuild.identical.chars, 15);
	assert.equal(one.rebuild.identical.seconds, null);
	assert.equal(one.timeToAction.requests, 1);
	assert.equal(one.timeToAction.seconds, null);
	assert.equal(one.netSaving.requestsAfter, 1);
	assert.equal(one.netSaving.tokensByClass.cacheReadAvoided, 600);
	assert.equal(one.netSaving.tokensNet, 482);
});

test("compaction cost: repeated lines of the same request id count once", (t) => {
	const lines = [
		prompt(0, "PROMPT_REPEATED_LINES"),
		assistant("dup", 1, usage(100, 400, 500), [{ type: "thinking", thinking: "SECRET_THINKING" }]),
		assistant("dup", 1.2, usage(100, 400, 500), [toolUse("r1", "Read", { file_path: "C:/invented/dup.ts" })]),
		toolResults(2, [["r1", "DUP_CONTENT"]]),
		compaction(5, 1000),
		summary(5.5, "D".repeat(20)),
		assistant("after", 7, usage(0, 100, 300), [toolUse("e1", "Edit", { file_path: "C:/invented/dup.ts" })]),
		toolResults(8, [["e1", "ok"]]),
		resultLine(200000),
	];
	const file = writeTranscript(t, lines);
	const { output, status, stderr } = runCost(t, file);
	assert.equal(status, 0, stderr);
	assert.equal(output.compactions[0].contextBefore, 1000);
	assert.equal(output.compactions[0].contextAfter, 400);
	assert.equal(output.compactions[0].netSaving.requestsAfter, 1);
	assert.equal(output.compactions[0].pauseSeconds, 5);
});

test("compaction cost: simulated hiding old tool results counts hidden tokens and later rereads", (t) => {
	const calls = Array.from({ length: 22 }, (_, index) => {
		const number = index + 1;
		const filePath = number === 22 ? "C:/invented/file-1.ts" : `C:/invented/file-${number}.ts`;
		return toolUse(`c${number}`, "Read", { file_path: filePath });
	});
	const results = Array.from({ length: 22 }, (_, index) => {
		const number = index + 1;
		const content = number === 1 || number === 22 ? "A".repeat(100) : "B".repeat(100);
		return [`c${number}`, content] as [string, string];
	});
	const lines = [
		prompt(0, "PROMPT_HIDE_OLD_RESULTS"),
		assistant("big", 1, usage(0, 0, 100000), calls),
		toolResults(2, results),
		assistant("answer", 3, usage(0, 0, 50000), [{ type: "text", text: "DONE" }]),
		resultLine(200000),
	];
	const file = writeTranscript(t, lines);
	const { output, status, stderr } = runCost(t, file);
	assert.equal(status, 0, stderr);
	assert.deepEqual(output.simulated.hideOldToolResults, {
		kind: "simulated",
		keepLast: 20,
		replacementChars: 60,
		results: 22,
		hiddenResults: 2,
		// One request came after them: it would have carried 80 characters less.
		tokensNotCarried: 40,
		tokensKind: "estimated",
		laterRereadsHittingHidden: 1,
		cacheWrittenAgain: null,
	});
	assert.equal(output.simulated.progressiveSummary.quality, null);
});

test("turn-anatomy still parses the same invented transcript and exports its parser without running the CLI", async (t) => {
	const file = writeTranscript(t, mainLines());
	const out = `${file}.anatomy.json`;
	const run = spawnSync(process.execPath, [ANATOMY, file, "all", out], { cwd: process.cwd(), encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	const described = JSON.parse(readFileSync(out, "utf8"));
	assert.equal(described.length, 1);
	const turn = described[0];
	assert.equal(turn.turn, 1);
	assert.equal(turn.spent.requests, 5);
	assert.equal(turn.context.length, 2);
	assert.equal(turn.context[1].why, "compaction");
	assert.equal(turn.context[1].tokensBefore, 2000);
	assert.equal(turn.callsByKind.Read.calls, 3);
	assert.equal(turn.callsByKind.look.calls, 1);
	assert.equal(turn.callsByKind.Grep.calls, 1);
	assert.equal(turn.callsByKind.Edit.calls, 1);
	assert.match(run.stdout, /compactions 1/);

	const anatomy = await import(new URL("../../scripts/poda-bench/turn-anatomy.mjs", import.meta.url).href);
	assert.equal(typeof anatomy.parseTranscript, "function");
	assert.equal(typeof anatomy.readTranscript, "function");
	assert.equal(typeof anatomy.inputOf, "function");
	const parsed = anatomy.parseTranscript(mainLines());
	assert.equal(parsed.turns.length, 1);
	assert.equal(parsed.turns[0].requests.length, 5);
	assert.equal(parsed.turns[0].events.filter((event: any) => event.kind === "compaction").length, 1);
	assert.equal(parsed.contextWindow, 2000);
});
