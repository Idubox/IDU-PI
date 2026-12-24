// Where the time and the context of an orchestrator turn went, read from the transcript that Claude Code already keeps.
// Usage (after building the repository): node scripts/poda-bench/turn-anatomy.mjs <transcript.jsonl> [turn number | all] [out.json]
//
// No model is called and no text of the conversation is printed: only names of actions, sizes, times and token counts.
// Measured: times, tokens of each request, sizes in characters. Estimated: tokens by category (its characters at the
// ratio that the measured growth gives). Unknown: hidden reasoning, which the transcript does not keep.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const mainPath = process.argv[1] ? resolve(process.argv[1]) : "";
const thisPath = fileURLToPath(import.meta.url);
const isMain = mainPath !== "" && (mainPath === thisPath || (process.platform === "win32" && mainPath.toLowerCase() === thisPath.toLowerCase()));
const [file, which = "all", out] = isMain ? process.argv.slice(2) : [];
if (isMain && !file) {
	console.error("Usage: node scripts/poda-bench/turn-anatomy.mjs <transcript.jsonl> [turn number | all] [out.json]");
	process.exit(2);
}
const book = isMain ? (await import(pathToFileURL(join(process.cwd(), "dist", "src", "poda", "terminal", "costs.js")).href)).priceBook() : null;
const IDLE_GAP_MS = 5 * 60_000;

export const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((part) => (typeof part === "string" ? part : (part?.text ?? ""))).join("\n") : "");
const sum = (list) => list.reduce((total, value) => total + value, 0);
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;
const quantile = (list, q) => (list.length ? [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))] : null);

export function keyOf(block) {
	if (!/idu[-_]do$/i.test(block.name)) return block.name;
	const input = block.input ?? {};
	if (input.action) return input.action === "start" ? "start" : String(input.action);
	if (input.look) return "look";
	if (input.armario) return "armario";
	if (input.need) return input.agent ? "need+agent" : "need";
	return "list";
}

/** What a wait gave: the answer, a message of the user, nothing new, or an answer that was already given. */
// Shapes from answerOf/controlRuns in src/poda/terminal/delegate-server.ts; USER_MARK is its constant in withUserMessages.
const USER_MARK = "[PODA: the user wrote this to you]";
function waitGave(text) {
	if (text.startsWith(USER_MARK)) return "user message";
	if (text.startsWith("The wait ended early because the user wrote to you:")) return "user message";
	if (/^Still working\. `wait` again, or `stop` it\./.test(text)) return "still working";
	if (/^\S.* finished; its answer was already given above\./.test(text)) return "already given";
	if (/^Cancelled\./.test(text)) return "cancelled";
	if (/^(?:There is no run|`wait` needs|`wait` takes|`action` must be|`run` goes with|Unknown)/.test(text)) return "error";
	return "answer";
}

function targetOf(block) {
	const input = block.input ?? {};
	let raw = null;
	if (/idu[-_]do$/i.test(block.name)) raw = input.look ?? null;
	else if (block.name === "Read") raw = input.file_path ?? input.path ?? input.file ?? null;
	else if (block.name === "Grep" || block.name === "Glob") raw = input.path ?? input.glob ?? ".";
	if (raw === null || raw === undefined || raw === "") return null;
	return String(raw).replace(/[?].*$/, "").replace(/:\d+(?:-\d+)?$/, "");
}

export function parseTranscript(lines) {
	const costStates = [];
	const turns = [];
	let turn = null;
	const calls = new Map();
	let contextWindow = null;
	for (const line of lines) {
		if (line.isSidechain) continue;
		if (line.type === "cost-state") {
			if (line.modelUsage && typeof line.modelUsage === "object") costStates.push(line.modelUsage);
			continue;
		}
		const at = Date.parse(line.timestamp ?? "");
		if (line.type === "result") {
			const byModel = line.modelUsage ?? line.model_usage;
			if (byModel && typeof byModel === "object") {
				for (const one of Object.values(byModel)) {
					const window = Number(one?.contextWindow ?? one?.context_window);
					if (Number.isFinite(window) && window > 0) contextWindow = contextWindow === null ? window : Math.max(contextWindow, window);
				}
			}
			continue;
		}
		if (line.type === "system" && line.subtype === "compact_boundary") {
			const meta = line.compactMetadata ?? line.compact_metadata;
			turn?.events.push({ kind: "compaction", at, before: line.compactMetadata?.preTokens ?? null, postTokens: meta?.postTokens ?? meta?.post_tokens ?? null, summaryTokens: meta?.summaryTokens ?? meta?.summary_tokens ?? null });
			continue;
		}
		if (line.type === "user") {
			const content = line.message?.content;
			const results = Array.isArray(content) ? content.filter((part) => part?.type === "tool_result") : [];
			if (results.length > 0) {
				for (const result of results) {
					const call = calls.get(result.tool_use_id);
					if (!call) continue;
					const text = textOf(result.content);
					Object.assign(call, { endedAt: at, resultChars: text.length, hash: createHash("sha256").update(text).digest("hex"), gave: call.key === "wait" ? waitGave(text) : null, started: /^Started (\S+) \(/m.exec(text)?.[1] ?? null });
					turn?.events.push({ kind: "result", at, call });
				}
				continue;
			}
			const text = textOf(content);
			if (line.isCompactSummary) {
				turn?.events.push({ kind: "summary", at, chars: text.length, tokens: line.tokens ?? line.token_count ?? null });
				continue;
			}
			if (line.isMeta) {
				turn?.events.push({ kind: "meta", at, chars: text.length });
				continue;
			}
			if (!text.trim()) continue;
			turn = { at, promptChars: text.length, events: [], requests: [], byId: new Map() };
			turns.push(turn);
			continue;
		}
		if (line.type !== "assistant" || !turn || !line.message) continue;
		const { message } = line;
		if (message.model === "<synthetic>") continue;
		let request = turn.byId.get(message.id);
		if (!request) {
			request = { id: message.id, model: message.model, firstAt: at, lastAt: at, usageAt: at, calls: [], textChars: 0, thinkingChars: 0, hiddenThinking: 0, usage: null, from: turn.events.length };
			turn.byId.set(message.id, request);
			turn.requests.push(request);
			turn.events.push({ kind: "request", at, request });
		}
		request.firstAt = Math.min(request.firstAt, at);
		request.lastAt = Math.max(request.lastAt, at);
		if (request.usage === null || at >= request.usageAt) {
			request.usage = message.usage ?? request.usage;
			request.usageAt = at;
		}
		if (!request.model && message.model) request.model = message.model;
		for (const block of Array.isArray(message.content) ? message.content : []) {
			if (block.type === "text") request.textChars += block.text?.length ?? 0;
			else if (block.type === "thinking") {
				request.thinkingChars += block.thinking?.length ?? 0;
				if (!block.thinking) request.hiddenThinking += 1;
			} else if (block.type === "tool_use") {
				const call = { id: block.id, name: block.name, key: keyOf(block), run: block.input?.run ?? null, look: block.input?.look ?? null, target: targetOf(block), inputChars: JSON.stringify(block.input ?? {}).length, inputHash: createHash("sha256").update(JSON.stringify(block.input ?? {})).digest("hex"), askedAt: at, endedAt: null, resultChars: 0 };
				calls.set(block.id, call);
				request.calls.push(call);
			}
		}
	}
	return { turns, costStates, contextWindow };
}

export function readTranscript(file) {
	const lines = readFileSync(file, "utf8").split("\n").flatMap((line) => {
		try {
			return [JSON.parse(line)];
		} catch {
			return [];
		}
	});
	return parseTranscript(lines);
}

const parsed = isMain ? readTranscript(file) : { turns: [], costStates: [], contextWindow: null };
const { turns, costStates } = parsed;

/** Prices per million tokens, read from the rising cost-state lines when the price list does not know the model. */
function ratesFromCostStates(states) {
	const byModel = new Map();
	for (const usage of states) {
		for (const [model, one] of Object.entries(usage)) {
			const row = { in: Number(one?.inputTokens ?? 0), out: Number(one?.outputTokens ?? 0), read: Number(one?.cacheReadInputTokens ?? 0), write: Number(one?.cacheCreationInputTokens ?? 0), cost: Number(one?.costUSD ?? 0) };
			if (![row.in, row.out, row.read, row.write, row.cost].every(Number.isFinite)) continue;
			const list = byModel.get(model) ?? [];
			list.push(row);
			byModel.set(model, list);
		}
	}
	const rates = {};
	for (const [model, list] of byModel) {
		const rows = [];
		for (let i = 1; i < list.length; i++) {
			const a = list[i - 1];
			const b = list[i];
			const d = { in: b.in - a.in, out: b.out - a.out, read: b.read - a.read, write: b.write - a.write, cost: (b.cost - a.cost) * 1e6 };
			if ([d.in, d.out, d.read, d.write, d.cost].every(Number.isFinite) && (d.in || d.out || d.read || d.write || d.cost)) rows.push(d);
		}
		if (rows.length < 4) continue;
		const n = 4;
		const M = Array.from({ length: n }, () => Array(n + 1).fill(0));
		for (const row of rows) {
			const vector = [row.in, row.out, row.read, row.write];
			for (let i = 0; i < n; i++) {
				for (let j = 0; j < n; j++) M[i][j] += vector[i] * vector[j];
				M[i][n] += vector[i] * row.cost;
			}
		}
		let ok = true;
		for (let i = 0; i < n && ok; i++) {
			let pivot = i;
			for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[pivot][i])) pivot = k;
			if (Math.abs(M[pivot][i]) < 1e-12) {
				ok = false;
				break;
			}
			[M[i], M[pivot]] = [M[pivot], M[i]];
			for (let k = i + 1; k < n; k++) {
				const f = M[k][i] / M[i][i];
				for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j];
			}
		}
		if (!ok) continue;
		const x = Array(n).fill(0);
		for (let i = n - 1; i >= 0 && ok; i--) {
			let total = M[i][n];
			for (let j = i + 1; j < n; j++) total -= M[i][j] * x[j];
			if (Math.abs(M[i][i]) < 1e-12) ok = false;
			else x[i] = total / M[i][i];
		}
		if (ok && x.every((value) => Number.isFinite(value) && value >= 0)) rates[model] = { inputPer1M: x[0], outputPer1M: x[1], cacheReadPer1M: x[2], cacheWritePer1M: x[3], cacheWrite1hPer1M: x[3] };
	}
	return rates;
}
const inferredRates = ratesFromCostStates(costStates);
const priceOf = (model) => {
	const listed = book.find("anthropic", model)?.price;
	if (listed) return listed;
	return inferredRates[model] ?? inferredRates[String(model).replace(/^.*\//, "")] ?? null;
};

export const inputOf = (usage) => (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) + (usage?.cache_read_input_tokens ?? 0);
function usd(requests) {
	let total = 0;
	for (const { model, usage } of requests) {
		const price = priceOf(model);
		if (!price || !usage) return null;
		const long = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
		const write = (usage.cache_creation_input_tokens ?? 0) - long;
		total += (usage.input_tokens ?? 0) * price.inputPer1M + (usage.cache_read_input_tokens ?? 0) * (price.cacheReadPer1M ?? 0) + write * (price.cacheWritePer1M ?? price.inputPer1M) + long * (price.cacheWrite1hPer1M ?? price.cacheWritePer1M ?? price.inputPer1M) + (usage.output_tokens ?? 0) * price.outputPer1M;
	}
	return round(total / 1e6, 2);
}
const spent = (requests) => ({
	requests: requests.length,
	newInput: sum(requests.map(({ usage }) => usage?.input_tokens ?? 0)),
	cacheWrite: sum(requests.map(({ usage }) => usage?.cache_creation_input_tokens ?? 0)),
	cacheRead: sum(requests.map(({ usage }) => usage?.cache_read_input_tokens ?? 0)),
	output: sum(requests.map(({ usage }) => usage?.output_tokens ?? 0)),
	equivalentUsd: usd(requests),
	modelSeconds: round(sum(requests.map((one) => one.modelMs ?? 0)) / 1000),
});

function describe(turn, number) {
	const { requests } = turn;
	let last = turn.at;
	const segments = [];
	let segment = null;
	const newSegment = (why, before = null) => segments.push((segment = { why, before, first: null, last: null, grew: 0, chars: {} }));
	newSegment("start of the turn");
	const add = (what, chars) => (segment.chars[what] = (segment.chars[what] ?? 0) + chars);
	let previous = null;
	let pending = [];
	const openCalls = new Set();
	let idleMs = 0;
	const idleGaps = [];
	for (const event of turn.events) {
		if (event.kind === "compaction") {
			newSegment("compaction", event.before);
			previous = null;
			last = event.at;
		} else if (event.kind === "summary") add("summary of the compaction", event.chars);
		else if (event.kind === "meta") add("notes of the CLI", event.chars);
		else if (event.kind === "result") {
			// Calls of one step go one after another.
			const { call } = event;
			call.ms = Math.max(0, event.at - Math.max(last, call.askedAt));
			last = Math.max(last, event.at);
			openCalls.delete(call);
			add(`result of ${call.key}`, call.resultChars);
			pending.push(call);
		} else if (event.kind === "request") {
			const one = event.request;
			const gap = Math.max(0, one.firstAt - last);
			if (openCalls.size === 0 && gap > IDLE_GAP_MS) {
				// A long silence with nothing running (the machine or the user away) is told apart, not taken for model time.
				idleMs += gap;
				idleGaps.push({ from: new Date(last).toISOString(), to: new Date(one.firstAt).toISOString(), seconds: round(gap / 1000) });
				one.modelMs = Math.max(0, one.lastAt - one.firstAt);
			} else one.modelMs = Math.max(0, one.lastAt - last);
			for (const call of one.calls) openCalls.add(call);
			one.after = pending;
			pending = [];
			last = Math.max(last, one.lastAt);
			const context = inputOf(one.usage);
			segment.first ??= context;
			if (previous !== null && context > previous) segment.grew += context - previous;
			segment.last = previous = context;
			add("written: text", one.textChars);
			add("written: visible reasoning", one.thinkingChars);
			for (const call of one.calls) add(`written: call ${call.key}`, call.inputChars);
		}
	}
	const all = requests.flatMap((one) => one.calls);
	const byKey = {};
	for (const call of all) {
		const row = (byKey[call.key] ??= { calls: 0, seconds: 0, inputChars: 0, resultChars: 0 });
		row.calls += 1;
		row.seconds += (call.ms ?? 0) / 1000;
		row.inputChars += call.inputChars;
		row.resultChars += call.resultChars;
	}
	for (const row of Object.values(byKey)) row.seconds = round(row.seconds);

	// Requests whose only new content was the result of waits: what the waits made the model do.
	const isWait = (call) => call.key === "wait" || call.key === "check" || call.key === "list";
	const woken = requests.filter((one) => one.after?.length > 0 && one.after.every(isWait));
	const idle = woken.filter((one) => one.after.every((call) => call.gave === "still working" || call.gave === "already given"));
	const waits = all.filter((call) => call.key === "wait");
	const runs = {};
	for (const call of waits) {
		const row = (runs[call.run ?? "?"] ??= { waits: 0, seconds: 0 });
		row.waits += 1;
		row.seconds += (call.ms ?? 0) / 1000;
		row[call.gave ?? "no result"] = (row[call.gave ?? "no result"] ?? 0) + 1;
	}
	for (const call of all) {
		if (!call.started) continue;
		const row = (runs[call.started] ??= { waits: 0, seconds: 0 });
		const answered = waits.filter((wait) => wait.run === call.started && wait.gave === "answer").map((wait) => wait.endedAt);
		row.startedAt = new Date(call.endedAt).toISOString();
		// From its start to the first wait that gave its answer: more than it worked, when the orchestrator was busy.
		if (answered.length) row.secondsUntilTaken = round((Math.min(...answered) - call.endedAt) / 1000);
	}
	for (const row of Object.values(runs)) row.seconds = round(row.seconds);

	// Reads: the same answer twice, and the same file again.
	const looks = all.filter((call) => call.key === "look");
	const seen = new Set();
	let repeatedChars = 0;
	let repeated = 0;
	const files = new Map();
	for (const call of looks) {
		if (seen.has(call.hash)) {
			repeated += 1;
			repeatedChars += call.resultChars;
		}
		seen.add(call.hash);
		const path = String(call.look).replace(/[?].*$/, "").replace(/:\d+(?:-\d+)?$/, "");
		const row = files.get(path) ?? { reads: 0, chars: 0 };
		files.set(path, { reads: row.reads + 1, chars: row.chars + call.resultChars });
	}

	// What the model was doing in each request, by the calls it wrote.
	const modelBy = {};
	for (const one of requests) {
		const keys = [...new Set(one.calls.map((call) => call.key))];
		const name = keys.length === 0 ? "answer" : keys.includes("edit") ? "writes edits" : keys.some((key) => key === "start" || key === "need+agent") ? "writes a request to an agent" : keys.every((key) => isWait({ key })) ? "asks to wait" : keys.includes("look") ? "asks to read" : keys.join("+");
		const row = (modelBy[name] ??= { requests: 0, seconds: 0, writtenChars: 0 });
		row.requests += 1;
		row.seconds += (one.modelMs ?? 0) / 1000;
		row.writtenChars += one.textChars + sum(one.calls.map((call) => call.inputChars));
	}
	for (const row of Object.values(modelBy)) row.seconds = round(row.seconds);

	const end = Math.max(turn.at, ...turn.events.map((event) => (event.kind === "request" ? event.request.lastAt : event.at)).filter(Number.isFinite));
	const wall = (end - turn.at) / 1000;
	const model = sum(requests.map((one) => one.modelMs ?? 0)) / 1000;
	const tools = sum(all.map((call) => call.ms ?? 0)) / 1000;
	const outputTokens = sum(requests.map(({ usage }) => usage?.output_tokens ?? 0));
	const speeds = requests.filter((one) => (one.usage?.output_tokens ?? 0) > 500 && (one.modelMs ?? 0) > 0).map((one) => one.usage.output_tokens / (one.modelMs / 1000));
	const waitOnly = requests.filter((one) => one.calls.length > 0 && one.calls.every((call) => call.key === "wait"));
	const testCalls = all.filter((call) => call.key === "test");
	const parts = segments.map((part) => {
		const chars = sum(Object.values(part.chars));
		const charsPerToken = part.grew > 0 ? round(chars / part.grew, 2) : null;
		return { why: part.why, tokensBefore: part.before, firstRequestTokens: part.first, lastRequestTokens: part.last, measuredGrowth: part.grew, chars, charsPerToken, byCategory: Object.fromEntries(Object.entries(part.chars).sort((a, b) => b[1] - a[1]).map(([what, value]) => [what, { chars: value, share: round((value / Math.max(1, chars)) * 100), estimatedTokens: charsPerToken ? Math.round(value / charsPerToken) : null }])) };
	});
	return {
		turn: number,
		at: new Date(turn.at).toISOString(),
		model: [...new Set(requests.map((one) => one.model))],
		wallSeconds: round(wall),
		modelSeconds: round(model),
		toolSeconds: round(tools),
		idleSeconds: round(idleMs / 1000),
		otherSeconds: round(wall - model - tools - idleMs / 1000),
		idle: idleGaps,
		spent: spent(requests),
		outputSpeed: { outputTokens, modelSeconds: round(model, 2), tokensPerSecond: model > 0 ? round(outputTokens / model, 2) : null, medianPerRequestOver500: round(quantile(speeds, 0.5) ?? 0, 2), requestsOver500: speeds.length },
		waitOnly: { requests: waitOnly.length, medianSeconds: round(quantile(waitOnly.map((one) => (one.modelMs ?? 0) / 1000), 0.5) ?? 0, 2) },
		tests: { calls: testCalls.length, seconds: round(sum(testCalls.map((call) => call.ms ?? 0)) / 1000, 2), each: testCalls.map((call) => ({ at: new Date(call.askedAt).toISOString(), seconds: round((call.ms ?? 0) / 1000, 2), run: call.run ?? null })) },
		callsByKind: byKey,
		modelTimeBy: modelBy,
		waits: { calls: waits.length, seconds: round(sum(waits.map((call) => call.ms ?? 0)) / 1000), gave: Object.fromEntries(["answer", "user message", "still working", "already given", "cancelled", "error"].map((what) => [what, waits.filter((call) => call.gave === what).length])), stepsThatOnlyWait: requests.filter((one) => one.calls.length > 0 && one.calls.every(isWait)).length, requestsWokenByWaits: spent(woken), requestsWokenWithNothingNew: spent(idle), perCallSeconds: { median: round((quantile(waits.map((call) => call.ms ?? 0), 0.5) ?? 0) / 1000), p95: round((quantile(waits.map((call) => call.ms ?? 0), 0.95) ?? 0) / 1000) } },
		runs,
		reads: { calls: looks.length, chars: sum(looks.map((call) => call.resultChars)), identicalAgain: repeated, identicalAgainChars: repeatedChars, mostRead: [...files].sort((a, b) => b[1].chars - a[1].chars).slice(0, 12).map(([path, row]) => ({ path, ...row })) },
		context: parts,
	};
}

if (isMain) {
	const described = turns.map((one, index) => [one, index + 1]).filter(([, number]) => which === "all" || Number(which) === number).map(([one, number]) => describe(one, number));
	if (out) writeFileSync(out, `${JSON.stringify(described, null, "\t")}\n`);
	if (which === "all") {
		for (const one of described) {
			const noNews = (one.waits.gave["still working"] ?? 0) + (one.waits.gave["already given"] ?? 0);
			const away = one.idleSeconds > 0 ? ` · idle ${Math.round(one.idleSeconds)} s` : "";
			console.log(`${String(one.turn).padStart(3)} ${one.at} · ${String(Math.round(one.wallSeconds)).padStart(5)} s · model ${Math.round(one.modelSeconds)} s · tools ${Math.round(one.toolSeconds)} s (waits ${Math.round(one.waits.seconds)}) · ${one.spent.requests} requests · ${one.waits.calls} waits (${noNews} without news, ${one.waits.requestsWokenWithNothingNew.requests} requests for nothing) · compactions ${one.context.length - 1}${away} · $${one.spent.equivalentUsd}`);
		}
	} else console.log(JSON.stringify(described[0], null, 1));
}
