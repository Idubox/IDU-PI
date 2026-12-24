// What it costs an orchestrator to rebuild its context after a compaction, read from the transcript Claude Code keeps.
// Usage: node scripts/poda-bench/compaction-cost.mjs <transcript.jsonl> [turn|all] [out.json] [--rates in,out,cacheRead,cacheWrite]
// Read-only: no model, no network, no processes started. The output holds only numbers, tool names and counts.
import { writeFileSync } from "node:fs";
import { inputOf, readTranscript } from "./turn-anatomy.mjs";

const args = process.argv.slice(2);
const positional = [];
let ratesArg = null;
for (let i = 0; i < args.length; i++) {
	const arg = args[i];
	if (arg === "--rates") ratesArg = args[++i] ?? "";
	else if (arg.startsWith("--rates=")) ratesArg = arg.slice("--rates=".length);
	else positional.push(arg);
}
const [file, which = "all", out] = positional;
if (!file) {
	console.error("Usage: node scripts/poda-bench/compaction-cost.mjs <transcript.jsonl> [turn|all] [out.json] [--rates in,out,cacheRead,cacheWrite]");
	process.exit(2);
}

function parseRates(text) {
	if (text === null) return null;
	const values = String(text).split(",").map((value) => Number(value.trim()));
	if (values.length !== 4 || values.some((value) => !Number.isFinite(value) || value < 0)) {
		console.error("--rates needs four non-negative numbers: in,out,cacheRead,cacheWrite");
		process.exit(2);
	}
	return { inputPer1M: values[0], outputPer1M: values[1], cacheReadPer1M: values[2], cacheWritePer1M: values[3] };
}

const rates = parseRates(ratesArg);
const round = (value, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits;
const sumNullable = (list) => (list.length === 0 ? 0 : list.some((value) => value === null || value === undefined) ? null : list.reduce((total, value) => total + value, 0));
const finiteOrNull = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

function contextOf(usage) {
	if (!usage || typeof usage !== "object") return null;
	const fields = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens];
	if (!fields.some((value) => typeof value === "number" && Number.isFinite(value))) return null;
	return inputOf(usage);
}

const isRead = (call) => (/idu[-_]do$/i.test(call.name ?? "") ? call.look !== null && call.look !== undefined && call.look !== "" : call.name === "Read" || call.name === "Grep" || call.name === "Glob");
const isAllRead = (request) => request.calls.length > 0 && request.calls.every(isRead);

/** Characters per token, for what the transcript does not count: turn-anatomy measures 1.9 to 2.2 in code and Spanish. */
const CHARS_PER_TOKEN = 2;
const tokensOf = (chars) => Math.round(chars / CHARS_PER_TOKEN);

/** Seconds of each call of a request. Calls asked together answer one after another: each counts from the answer before it. */
function secondsOfCalls(request) {
	const seconds = new Map();
	let previous = null;
	for (const call of [...request.calls].sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))) {
		if (!Number.isFinite(call.askedAt) || !Number.isFinite(call.endedAt)) {
			seconds.set(call, null);
			continue;
		}
		seconds.set(call, Math.max(0, call.endedAt - Math.max(call.askedAt, previous ?? call.askedAt)) / 1000);
		previous = call.endedAt;
	}
	return seconds;
}

function newBucket() {
	return { calls: 0, chars: [], seconds: [], byTool: {} };
}

function addToBucket(bucket, call, chars, seconds) {
	bucket.calls += 1;
	bucket.chars.push(chars);
	bucket.seconds.push(seconds);
	const tool = call.name ?? call.key ?? "unknown";
	bucket.byTool[tool] = (bucket.byTool[tool] ?? 0) + 1;
}

function finishBucket(bucket) {
	const chars = sumNullable(bucket.chars);
	const seconds = sumNullable(bucket.seconds);
	return {
		calls: bucket.calls,
		chars,
		tokens: chars === null ? null : tokensOf(chars),
		tokensKind: "estimated",
		seconds: seconds === null ? null : round(seconds),
		byTool: bucket.byTool,
	};
}

function lastRequestBefore(events, index) {
	for (let i = index - 1; i >= 0; i--) if (events[i].kind === "request") return events[i].request;
	return null;
}

function firstRequestAfter(events, index) {
	for (let i = index + 1; i < events.length; i++) if (events[i].kind === "request") return events[i].request;
	return null;
}

function nextCompactionIndex(events, index) {
	for (let i = index + 1; i < events.length; i++) if (events[i].kind === "compaction") return i;
	return events.length;
}

function requestsIn(events, from, to) {
	return events.slice(from, to).filter((event) => event.kind === "request").map((event) => event.request);
}

function lastActivityBefore(turn, events, index) {
	let last = Number.isFinite(turn.at) ? turn.at : null;
	for (let i = 0; i < index; i++) {
		const event = events[i];
		const at = event.kind === "request" ? finiteOrNull(event.request.lastAt) : finiteOrNull(event.at);
		if (at !== null && (last === null || at > last)) last = at;
	}
	return last;
}

/**
 * identical: the same content came back, which only the compaction made necessary. changed: the same question, another answer.
 * otherPart: a file already seen, asked for in another way (other lines, another search): it may be new to the orchestrator.
 */
function classifyRereads(requests, snapshot) {
	const buckets = { identical: newBucket(), changed: newBucket(), otherPart: newBucket(), unknown: newBucket(), total: newBucket() };
	for (const request of requests) {
		const secondsOf = secondsOfCalls(request);
		for (const call of request.calls) {
			if (!isRead(call)) continue;
			if (call.target === null || call.target === undefined) continue;
			if (!snapshot.has(call.target)) continue;
			const prior = snapshot.get(call.target);
			const currentHash = typeof call.hash === "string" ? call.hash : null;
			const kind = currentHash === null || prior.answers.size === 0 ? "unknown" : prior.answers.has(currentHash) ? "identical" : prior.asked.has(call.inputHash) ? "changed" : "otherPart";
			const chars = currentHash === null ? null : call.resultChars;
			const seconds = secondsOf.get(call);
			addToBucket(buckets[kind], call, chars, seconds);
			addToBucket(buckets.total, call, chars, seconds);
		}
	}
	return {
		identical: finishBucket(buckets.identical),
		changed: finishBucket(buckets.changed),
		otherPart: finishBucket(buckets.otherPart),
		unknown: finishBucket(buckets.unknown),
		total: finishBucket(buckets.total),
	};
}

function timeToAction(requests, compactionAt) {
	if (requests.length === 0) return { requests: null, seconds: null };
	for (let i = 0; i < requests.length; i++) {
		const request = requests[i];
		if (isAllRead(request)) continue;
		const at = finiteOrNull(request.firstAt);
		return {
			requests: i + 1,
			seconds: at !== null && Number.isFinite(compactionAt) ? round(Math.max(0, (at - compactionAt) / 1000)) : null,
		};
	}
	return { requests: null, seconds: null };
}

function summaryOf(events, from, to, compactionEvent) {
	const summaryEvent = events.slice(from, to).find((event) => event.kind === "summary");
	const tokens = finiteOrNull(summaryEvent?.tokens) ?? finiteOrNull(compactionEvent.summaryTokens);
	const chars = finiteOrNull(summaryEvent?.chars);
	return { tokens, chars };
}

function cacheWrittenAfter(requests) {
	const usage = requests[0]?.usage;
	if (!usage || typeof usage !== "object") return null;
	return finiteOrNull(usage.cache_creation_input_tokens);
}

function netSavingOf({ before, after, requestsAfter, summary, summaryChars, cacheWrite, rereadsTokens }) {
	const delta = before !== null && after !== null ? before - after : null;
	const avoided = delta !== null ? delta * requestsAfter : null;
	const summaryOutput = summary.tokens !== null ? summary.tokens : summaryChars !== null ? tokensOf(summaryChars) : null;
	const summaryOutputEstimated = summary.tokens === null && summaryChars !== null;
	const values = [avoided, summaryOutput, cacheWrite, rereadsTokens];
	const tokensNet = values.every((value) => value !== null) ? avoided - summaryOutput - cacheWrite - rereadsTokens : null;
	const usd =
		rates && values.every((value) => value !== null)
			? round((avoided * rates.cacheReadPer1M - summaryOutput * rates.outputPer1M - (cacheWrite + rereadsTokens) * rates.cacheWritePer1M) / 1e6, 6)
			: null;
	return {
		requestsAfter,
		tokensByClass: {
			cacheReadAvoided: avoided,
			summaryOutput,
			cacheWrite,
			rereadsInput: rereadsTokens,
		},
		summaryOutputEstimated,
		tokensNet,
		usd,
	};
}

/** What each request would not have carried with only the last results whole. A real compaction empties the list. */
function simulateHideOldResults(events) {
	const keepLast = 20;
	const replacementChars = 60;
	let live = [];
	let results = 0;
	let hiddenResults = 0;
	let charsHidden = 0;
	let charsNotCarried = 0;
	let laterRereadsHittingHidden = 0;
	for (const event of events) {
		if (event.kind === "compaction") {
			live = [];
			charsHidden = 0;
		} else if (event.kind === "request") {
			charsNotCarried += charsHidden;
		} else if (event.kind === "result") {
			const { call } = event;
			results += 1;
			if (isRead(call) && call.target !== null && call.target !== undefined) {
				const before = live.findLastIndex((other) => other.target === call.target && isRead(other));
				if (before !== -1 && before < live.length - keepLast) laterRereadsHittingHidden += 1;
			}
			live.push(call);
			if (live.length > keepLast) {
				hiddenResults += 1;
				charsHidden += Math.max(0, (finiteOrNull(live[live.length - 1 - keepLast].resultChars) ?? 0) - replacementChars);
			}
		}
	}
	return {
		kind: "simulated",
		keepLast,
		replacementChars,
		results,
		hiddenResults,
		tokensNotCarried: tokensOf(charsNotCarried),
		tokensKind: "estimated",
		laterRereadsHittingHidden,
		// Hiding changes the start of the conversation: its cache is written again, how often depends on the provider.
		cacheWrittenAgain: null,
	};
}

function median(values) {
	const sorted = values.filter((value) => value !== null).sort((a, b) => a - b);
	return sorted.length === 0 ? null : sorted[Math.floor((sorted.length - 1) / 2)];
}

/** The same growth, summarised at half of the context, falling each time to what the real compactions left (`after`). */
function simulateProgressiveSummary(requests, contextWindow, after) {
	const contexts = requests.map((request) => contextOf(request.usage));
	const known = contexts.filter((value) => value !== null);
	if (known.length === 0) {
		return { kind: "simulated", thresholdTokens: null, limitTokens: null, limitSource: null, tokensNotCarried: null, summaries: null, quality: null };
	}
	const observedMax = Math.max(...known);
	const limit = contextWindow !== null ? contextWindow : observedMax;
	const threshold = limit / 2;
	let tokensNotCarried = after === null || contexts.some((value) => value === null) ? null : 0;
	let summaries = after === null ? null : 0;
	let simulatedContext = 0;
	let previous = 0;
	for (const value of after === null ? [] : known) {
		simulatedContext += Math.max(0, value - previous);
		previous = value;
		if (simulatedContext >= threshold && after < threshold) {
			summaries += 1;
			simulatedContext = after;
		}
		if (tokensNotCarried !== null) tokensNotCarried += value - simulatedContext;
	}
	return {
		kind: "simulated",
		thresholdTokens: threshold,
		limitTokens: limit,
		limitSource: contextWindow !== null ? "transcript" : "max-observed",
		tokensNotCarried,
		summaries,
		quality: null,
	};
}

const parsed = readTranscript(file);
const turns = parsed.turns;
const selected = turns.map((turn, index) => [turn, index + 1]).filter(([, number]) => which === "all" || Number(which) === number);
const selectedNumbers = new Set(selected.map(([, number]) => number));
const readHistory = new Map();
const compactions = [];

for (let turnIndex = 0; turnIndex < turns.length; turnIndex++) {
	const turn = turns[turnIndex];
	const turnNumber = turnIndex + 1;
	const events = turn.events;
	const snapshots = new Map();
	for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
		const event = events[eventIndex];
		if (event.kind === "compaction") {
			snapshots.set(eventIndex, new Map(readHistory));
			continue;
		}
		if (event.kind === "request") {
			for (const call of event.request.calls) {
				if (!isRead(call) || call.target === null || call.target === undefined) continue;
				if (!readHistory.has(call.target)) readHistory.set(call.target, { answers: new Set(), asked: new Set() });
			}
			continue;
		}
		if (event.kind === "result" && isRead(event.call) && event.call.target !== null && event.call.target !== undefined) {
			const seen = readHistory.get(event.call.target);
			if (seen && typeof event.call.hash === "string") readHistory.set(event.call.target, { answers: new Set([...seen.answers, event.call.hash]), asked: new Set([...seen.asked, event.call.inputHash]) });
		}
	}
	if (!selectedNumbers.has(turnNumber)) continue;
	for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
		const event = events[eventIndex];
		if (event.kind !== "compaction") continue;
		const next = nextCompactionIndex(events, eventIndex);
		const after = requestsIn(events, eventIndex + 1, next);
		const beforeRequest = lastRequestBefore(events, eventIndex);
		const afterRequest = firstRequestAfter(events, eventIndex);
		const contextBefore = contextOf(beforeRequest?.usage);
		const contextAfter = contextOf(afterRequest?.usage);
		const summary = summaryOf(events, eventIndex + 1, next, event);
		const summaryChars = summary.chars;
		const firstAfterAt = finiteOrNull(afterRequest?.firstAt);
		const lastBeforeAt = lastActivityBefore(turn, events, eventIndex);
		const pauseSeconds = lastBeforeAt !== null && firstAfterAt !== null ? round(Math.max(0, (firstAfterAt - lastBeforeAt) / 1000)) : null;
		const cacheWrite = cacheWrittenAfter(after);
		const rebuild = classifyRereads(after, snapshots.get(eventIndex));
		const rereadsTokens = rebuild.total.tokens;
		compactions.push({
			turn: turnNumber,
			compaction: compactions.length + 1,
			at: Number.isFinite(event.at) ? new Date(event.at).toISOString() : null,
			contextBefore,
			contextAfter,
			summary,
			pauseSeconds,
			cacheWrittenAfter: cacheWrite,
			rebuild,
			timeToAction: timeToAction(after, event.at),
			netSaving: netSavingOf({ before: contextBefore, after: contextAfter, requestsAfter: after.length, summary, summaryChars, cacheWrite, rereadsTokens }),
			lostRequirements: null,
			lostRequirementsReason: "the transcript does not show it",
		});
	}
}

const selectedTurns = selected.map(([turn]) => turn);
const allRequests = selectedTurns.flatMap((turn) => turn.requests);
const simulated = {
	hideOldToolResults: simulateHideOldResults(selectedTurns.flatMap((turn) => turn.events)),
	progressiveSummary: simulateProgressiveSummary(allRequests, parsed.contextWindow, median(compactions.map((one) => one.contextAfter))),
};
const caveats = [
	"upper bound: without the compaction the context could have hit its limit",
	"avoided reads assume the cache would have stayed alive",
	"rereads count at most: some of them would have been made without the compaction",
];
const result = {
	turns: selected.map(([, number]) => number),
	rates,
	caveats,
	simulated,
	compactions,
};

if (out) writeFileSync(out, `${JSON.stringify(result, null, "\t")}\n`);

function text(value) {
	return value === null || value === undefined ? "null" : String(value);
}

const header = ["turn", "comp", "before", "after", "summary", "pause s", "cacheW", "rereads same/changed/other/unknown", "reread tok", "reread s", "action req/s", "net tok", "usd"];
const rows = compactions.map((one) => {
	const summaryLabel = one.summary.tokens !== null ? `${one.summary.tokens} tok` : one.summary.chars !== null ? `${one.summary.chars} ch` : "null";
	return [
		one.turn,
		one.compaction,
		text(one.contextBefore),
		text(one.contextAfter),
		summaryLabel,
		text(one.pauseSeconds),
		text(one.cacheWrittenAfter),
		`${one.rebuild.identical.calls}/${one.rebuild.changed.calls}/${one.rebuild.otherPart.calls}/${one.rebuild.unknown.calls}`,
		text(one.rebuild.total.tokens),
		text(one.rebuild.total.seconds),
		`${text(one.timeToAction.requests)}/${text(one.timeToAction.seconds)}`,
		text(one.netSaving.tokensNet),
		text(one.netSaving.usd),
	].map(String);
});
const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => row[index].length)));
const line = (cells) => cells.map((cell, index) => String(cell).padEnd(widths[index])).join("  ").trimEnd();
console.log(line(header));
for (const row of rows) console.log(line(row));
const hide = simulated.hideOldToolResults;
console.log(`simulated hide-old-results: results=${hide.results} hidden=${hide.hiddenResults} tokensNotCarried=${text(hide.tokensNotCarried)} (estimated) laterRereadsHittingHidden=${hide.laterRereadsHittingHidden}`);
const progressive = simulated.progressiveSummary;
console.log(`simulated progressive-summary: threshold=${text(progressive.thresholdTokens)} tokensNotCarried=${text(progressive.tokensNotCarried)} summaries=${text(progressive.summaries)} quality=null`);
