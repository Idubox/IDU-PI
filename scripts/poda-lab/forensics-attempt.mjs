// One attempt, measured: requests (real), sizes (real) and the split of the growth of the context (estimated, and said so).
import { CATEGORIES, describeCall, linesOf } from "./forensics-read.mjs";
import { resultText } from "./replay.mjs";

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
const timeOf = (event) => (Number.isFinite(Date.parse(event?.timestamp)) ? Date.parse(event.timestamp) : null);
const sum = (values) => values.reduce((total, value) => total + value, 0);

// Equivalent API prices per token, derived from the six costs of the pilot. Only used in lines marked as estimated.
export const USD = { cacheWrite: 8e-6, cacheRead: 0.2e-6, newInput: 4e-6, output: 20e-6 };

/** The requests of the main assistant, in order, with the calls each one made. */
function requestsOf(events, workspace) {
	const requests = [];
	const byId = new Map();
	const calls = new Map();
	let otherText = 0;
	let subagentEvents = 0;
	let streamId = null;
	let result = null;
	for (const event of events) {
		if (event.type === "result") result = event;
		if (event.parent_tool_use_id) {
			subagentEvents += 1;
			continue;
		}
		if (event.type === "stream_event") {
			if (event.event?.type === "message_start") streamId = event.event.message?.id ?? null;
			const output = num(event.event?.usage?.output_tokens);
			if (event.event?.type === "message_delta" && output !== null && byId.has(streamId)) byId.get(streamId).output = output;
			continue;
		}
		const message = event.message;
		if (event.type === "assistant" && message?.id) {
			let request = byId.get(message.id);
			if (!request) {
				request = { newInput: null, cacheWrite: null, cacheRead: null, context: null, output: null, textChars: 0, calls: [], startMs: timeOf(event), endMs: null };
				byId.set(message.id, request);
				requests.push(request);
			}
			if (message.usage) {
				request.newInput = num(message.usage.input_tokens);
				request.cacheWrite = num(message.usage.cache_creation_input_tokens);
				request.cacheRead = num(message.usage.cache_read_input_tokens);
				const parts = [request.newInput, request.cacheWrite, request.cacheRead];
				request.context = parts.every((part) => part === null) ? null : sum(parts.map((part) => part ?? 0));
			}
			request.endMs = timeOf(event) ?? request.endMs;
			for (const block of Array.isArray(message.content) ? message.content : []) {
				if (block?.type === "text") request.textChars += String(block.text ?? "").length;
				if (block?.type !== "tool_use" || calls.has(block.id)) continue;
				const call = { ...describeCall(block.name, block.input, workspace), input: block.input, inputChars: JSON.stringify(block.input ?? {}).length, resultChars: 0, text: "", failed: false, answered: false, askedMs: timeOf(event), doneMs: null };
				calls.set(block.id, call);
				request.calls.push(call);
			}
		} else if (event.type === "user" && Array.isArray(message?.content)) {
			for (const block of message.content) {
				const call = block?.type === "tool_result" ? calls.get(block.tool_use_id) : null;
				if (call) {
					call.text = resultText(block.content);
					call.resultChars = call.text.length;
					call.failed = block.is_error === true;
					call.answered = true;
					call.doneMs = timeOf(event);
				} else if (block?.type === "text") otherText += String(block.text ?? "").length;
			}
		}
	}
	return { requests, result, otherText, subagentEvents };
}

function writtenLines(call) {
	const input = call.input ?? {};
	const texts = [input.edit?.new, input.content, input.new_string, ...(Array.isArray(input.edits) ? input.edits.map((edit) => edit?.new_string) : [])];
	return texts.filter((text) => typeof text === "string").flatMap((text) => text.split(/\r?\n/));
}

/** Marks in every call what the conversation already had. `memory` goes on from one attempt of a run to the next. */
function markRepeats(requests, memory) {
	for (const request of requests) {
		for (const call of request.calls) {
			call.sameCall = !call.failed && (call.category === "lectura" || call.category === "búsqueda") && memory.sameCall(call);
			call.unchangedChars = 0;
			call.afterChangeChars = 0;
			call.extraChars = 0;
			call.repeatedContentChars = ["lectura", "búsqueda", "consola"].includes(call.category) && !call.failed ? memory.content(call.text) : 0;
			if (call.reads && call.file && !call.failed) {
				const { lines, extraChars } = linesOf(call.tool, call.text);
				const repeated = memory.read(call.file, lines);
				call.unchangedChars = repeated.unchanged;
				call.afterChangeChars = repeated.afterChange;
				call.extraChars = extraChars;
			}
			if (call.category === "edición" && call.file && call.answered && !call.failed) memory.edited(call.file, writtenLines(call));
		}
	}
}

/**
 * The context grows with what the model writes (O) and with what it receives (R). The CLI gives the growth G of the whole
 * attempt and the total output O, so R is between G − O and G − O + o, where o is the last answer, that never came back as
 * input. The split of R by call uses its characters: that part is an estimate.
 */
function estimate(requests, output) {
	const first = requests[0];
	const last = requests[requests.length - 1];
	if (!first || first.context === null || last.context === null || output === null) return null;
	const growth = last.context - first.context;
	const lastOutput = Math.min(output, Math.round((last.textChars + sum(last.calls.map((call) => call.inputChars))) / 3.5));
	const received = growth - output + lastOutput;
	const receivedChars = sum(requests.slice(0, -1).flatMap((request) => request.calls.map((call) => call.resultChars)));
	if (received <= 0 || receivedChars === 0) return { growth, minReceived: growth - output, lastOutput, received, receivedChars, perChar: null };
	const perChar = received / receivedChars;
	requests.forEach((request, at) => {
		const next = requests[at + 1];
		if (!next) return;
		for (const call of request.calls) {
			call.tokens = call.resultChars * perChar;
			call.rereads = requests.length - at - 2;
		}
		if (request.output === null && next.context !== null && request.context !== null) request.outputEstimate = Math.max(0, Math.round(next.context - request.context - sum(request.calls.map((call) => call.tokens))));
	});
	return { growth, minReceived: growth - output, lastOutput, received, receivedChars, perChar };
}

/** What some characters of a result cost: written once to the cache and read again by every later request. */
export function carried(requests, pick, perChar) {
	let tokens = 0;
	let reread = 0;
	if (perChar === null || perChar === undefined) return null;
	for (const request of requests) for (const call of request.calls) {
		if (call.rereads === undefined) continue;
		const part = pick(call) * perChar;
		tokens += part;
		reread += part * call.rereads;
	}
	return { tokens, reread, usd: tokens * USD.cacheWrite + reread * USD.cacheRead };
}

export function measureAttempt({ name, n, events, metrics, workspace, memory }) {
	const { requests, result, otherText, subagentEvents } = requestsOf(events, workspace);
	markRepeats(requests, memory);
	const account = metrics.usage?.account ?? {};
	const output = num(result?.usage?.output_tokens);
	const split = estimate(requests, output);
	const all = requests.flatMap((request) => request.calls);
	const total = (pick) => sum(all.map(pick));
	const categories = Object.fromEntries(CATEGORIES.map((category) => {
		const own = all.filter((call) => call.category === category);
		return [category, { calls: own.length, failed: own.filter((call) => call.failed).length, inputChars: sum(own.map((call) => call.inputChars)), resultChars: sum(own.map((call) => call.resultChars)), tokens: split?.perChar ? sum(own.map((call) => call.tokens ?? 0)) : null }];
	}));
	const editedFiles = new Set(all.filter((call) => call.category === "edición" && call.file && call.answered && !call.failed).map((call) => call.file));
	const readFiles = new Map();
	for (const call of all) if (call.reads && call.file) readFiles.set(call.file, (readFiles.get(call.file) ?? 0) + call.resultChars);
	const field = (key) => (requests.every((request) => request[key] !== null) ? sum(requests.map((request) => request[key])) : null);
	const sums = { newInput: field("newInput"), cacheWrite: field("cacheWrite"), cacheRead: field("cacheRead") };
	const real = { newInput: num(result?.usage?.input_tokens), cacheWrite: num(result?.usage?.cache_creation_input_tokens), cacheRead: num(result?.usage?.cache_read_input_tokens) };
	return {
		name, n, arm: metrics.arm, task: metrics.task?.id ?? null, rep: metrics.rep, requests, output, split, categories,
		start: requests[0]?.context ?? null, end: requests[requests.length - 1]?.context ?? null,
		sums, balanced: Object.keys(real).every((key) => real[key] !== null && real[key] === sums[key]),
		costUsd: num(metrics.usage?.costUsd) ?? num(account.costUsd), wallMs: num(metrics.wallMs), times: metrics.usage?.times ?? null,
		editedFiles: [...editedFiles], readFiles: [...readFiles].sort((a, b) => b[1] - a[1]),
		unchangedChars: total((call) => call.unchangedChars), afterChangeChars: total((call) => call.afterChangeChars),
		extraChars: total((call) => call.extraChars), repeatedContentChars: total((call) => call.repeatedContentChars),
		sameCalls: all.filter((call) => call.sameCall).length, otherText, subagentEvents,
		agents: (Array.isArray(metrics.agentRuns) ? metrics.agentRuns : []).map((run) => ({ slot: run.slot ?? null, harness: run.harness ?? null, model: run.model ?? null, durationMs: num(run.durationMs), accounting: run.accounting ?? null })),
	};
}
