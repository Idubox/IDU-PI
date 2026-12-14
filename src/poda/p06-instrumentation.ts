import { parseCodexRolloutJsonl } from "./codex-rollout.js";

/**
 * P06-A.1 instrumentation helpers.
 *
 * Keeps four native accounting concepts strictly separate:
 * - CLI stream events (JSON lines written by the harness CLI)
 * - harness turn-completion events (`turn.completed` for Codex, `turn_end` for Pi)
 * - observed model calls backed by native evidence (Codex rollout token_usage_record frames)
 * - observed tool calls
 *
 * The budgeted `nativeActivityEvents` unit is the harness-native turn-completion event,
 * never a sum of CLI lines, model calls or tool calls.
 */

export type P06Verdict = "PASS" | "FAIL" | "NOT_RUN" | "UNKNOWN";

export interface P06CliStreamSummary {
	cliEvents: number;
	threadStartedEvents: number;
	turnStartedEvents: number;
	itemStartedEvents: number;
	itemCompletedEvents: number;
	turnCompletedEvents: number;
	turnEndEvents: number;
	threadId: string | null;
	lastTurnCompletedUsage: {
		inputTokens: number;
		cachedInputTokens: number;
		outputTokens: number;
		reasoningTokens: number;
	} | null;
}

export function parseP06CliStream(stdout: string): P06CliStreamSummary {
	let cliEvents = 0;
	let threadStartedEvents = 0;
	let turnStartedEvents = 0;
	let itemStartedEvents = 0;
	let itemCompletedEvents = 0;
	let turnCompletedEvents = 0;
	let turnEndEvents = 0;
	let threadId: string | null = null;
	let lastTurnCompletedUsage: P06CliStreamSummary["lastTurnCompletedUsage"] = null;
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(line) as Record<string, any>;
		} catch {
			continue;
		}
		cliEvents += 1;
		const type = typeof ev?.type === "string" ? ev.type : "";
		if (type === "thread.started") {
			threadStartedEvents += 1;
			if (typeof ev.thread_id === "string") threadId = ev.thread_id;
		} else if (type === "turn.started") {
			turnStartedEvents += 1;
		} else if (type === "item.started") {
			itemStartedEvents += 1;
		} else if (type === "item.completed") {
			itemCompletedEvents += 1;
		} else if (type === "turn.completed") {
			turnCompletedEvents += 1;
			if (ev.usage && typeof ev.usage === "object") {
				const details = ev.usage.output_tokens_details;
				lastTurnCompletedUsage = {
					inputTokens: Number(ev.usage.input_tokens ?? 0),
					cachedInputTokens: Number(ev.usage.cached_input_tokens ?? 0),
					outputTokens: Number(ev.usage.output_tokens ?? 0),
					reasoningTokens: Number(details?.reasoning_tokens ?? 0),
				};
			}
		} else if (type === "turn_end") {
			turnEndEvents += 1;
		}
	}
	return {
		cliEvents,
		threadStartedEvents,
		turnStartedEvents,
		itemStartedEvents,
		itemCompletedEvents,
		turnCompletedEvents,
		turnEndEvents,
		threadId,
		lastTurnCompletedUsage,
	};
}

export type P06ModelCallsEvidence =
	| "codex_rollout_token_usage_records"
	| "stream_turn_completed_not_proven_1to1"
	| "pi_turn_end_not_proven_1to1"
	| "claude_assistant_message_ids"
	| "unavailable";

export type P06ToolCallsEvidence = "codex_rollout_tool_call_items" | "executor_stream_tool_events" | "unavailable";

export interface P06ActivityAccounting {
	cliEvents: number | null;
	threadStartedEvents: number | null;
	turnStartedEvents: number | null;
	itemStartedEvents: number | null;
	itemCompletedEvents: number | null;
	turnCompletedEvents: number | null;
	turnEndEvents: number | null;
	nativeTurnEvents: number;
	modelCallsObserved: number | null;
	modelCallsEvidence: P06ModelCallsEvidence;
	toolCallsObserved: number | null;
	toolCallsEvidence: P06ToolCallsEvidence;
	notes: string[];
}

export type P06TokenSemantics = "codex_inclusive" | "pi_additive" | "claude_additive";
export type P06ReasoningMode = "inclusive_in_output" | "additive_disjoint" | "unknown";
export type P06CallPhase = "initialization" | "execution" | "continuity";

export interface P06CallTokenSample {
	callIndex: number;
	phase: P06CallPhase;
	inputTokens: number;
	cachedInputTokens: number;
	uncachedInputTokens: number;
	cacheWriteInputTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	cacheReuseRatio: number | null;
}

export interface P06TokenTotals {
	calls: number;
	inputTokens: number;
	cachedInputTokens: number;
	uncachedInputTokens: number;
	cacheWriteInputTokens: number;
	outputTokens: number;
	reasoningTokens: number;
	grossTokens: number;
	newTokens: number;
	cacheReuseRatio: number | null;
}

export interface P06CacheSummary {
	semantics: P06TokenSemantics;
	perCallCertainty: "native_per_call" | "aggregate_only" | "unavailable";
	totals: P06TokenTotals;
	firstCall: P06TokenTotals | null;
	subsequentCalls: P06TokenTotals;
	phases: {
		initialization: P06TokenTotals;
		execution: P06TokenTotals;
		continuity: P06TokenTotals;
	};
	firstStepCacheReuseRatio: number | null;
	cacheEvolution: Array<{
		callIndex: number;
		phase: P06CallPhase;
		inputTokens: number;
		cachedInputTokens: number;
		uncachedInputTokens: number;
		cacheReuseRatio: number | null;
		outputTokens: number;
		reasoningTokens: number;
	}>;
	notes: string[];
}

export interface P06InstrumentationSummary {
	activity: P06ActivityAccounting;
	cache: P06CacheSummary;
}

function round4(v: number): number {
	return Math.round(v * 10000) / 10000;
}

function phaseForCall(callIndex: number, resumedSession: boolean): P06CallPhase {
	if (resumedSession) return "continuity";
	return callIndex === 1 ? "initialization" : "execution";
}

function emptyTotals(): P06TokenTotals {
	return {
		calls: 0,
		inputTokens: 0,
		cachedInputTokens: 0,
		uncachedInputTokens: 0,
		cacheWriteInputTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		grossTokens: 0,
		newTokens: 0,
		cacheReuseRatio: null,
	};
}

function tokenTotalsForCalls(
	calls: readonly P06CallTokenSample[],
	semantics: P06TokenSemantics,
	reasoningMode: P06ReasoningMode = "unknown",
): P06TokenTotals {
	const t = emptyTotals();
	if (calls.length === 0) return t;
	for (const c of calls) {
		t.calls += 1;
		t.inputTokens += c.inputTokens;
		t.cachedInputTokens += c.cachedInputTokens;
		t.uncachedInputTokens += c.uncachedInputTokens;
		t.cacheWriteInputTokens += c.cacheWriteInputTokens;
		t.outputTokens += c.outputTokens;
		t.reasoningTokens += c.reasoningTokens;
	}
	const extraReasoning =
		semantics === "codex_inclusive"
			? 0
			: reasoningMode === "additive_disjoint"
				? t.reasoningTokens
				: 0;
	if (semantics === "codex_inclusive") {
		t.grossTokens = t.inputTokens + t.cacheWriteInputTokens + t.outputTokens;
		t.newTokens = t.uncachedInputTokens + t.cacheWriteInputTokens + t.outputTokens;
	} else {
		t.grossTokens =
			t.inputTokens + t.cachedInputTokens + t.cacheWriteInputTokens + t.outputTokens + extraReasoning;
		t.newTokens = t.inputTokens + t.cacheWriteInputTokens + t.outputTokens + extraReasoning;
	}
	const cacheDenominator =
		semantics === "codex_inclusive"
			? t.inputTokens
			: t.inputTokens + t.cachedInputTokens + (semantics === "claude_additive" ? t.cacheWriteInputTokens : 0);
	if (cacheDenominator > 0) t.cacheReuseRatio = round4(t.cachedInputTokens / cacheDenominator);
	return t;
}

export function summarizeP06CacheAccounting(
	calls: readonly P06CallTokenSample[],
	semantics: P06TokenSemantics,
	options: {
		reasoningMode?: P06ReasoningMode;
		perCallCertainty?: P06CacheSummary["perCallCertainty"];
		notes?: string[];
	} = {},
): P06CacheSummary {
	const reasoningMode = options.reasoningMode ?? (semantics === "codex_inclusive" ? "inclusive_in_output" : "unknown");
	const firstCalls = calls.filter((c) => c.callIndex === 1);
	const subsequentCalls = calls.filter((c) => c.callIndex > 1);
	const byPhase = (phase: P06CallPhase) => calls.filter((c) => c.phase === phase);
	const totals = tokenTotalsForCalls(calls, semantics, reasoningMode);
	return {
		semantics,
		perCallCertainty: options.perCallCertainty ?? (calls.length > 0 ? "native_per_call" : "unavailable"),
		totals,
		firstCall: firstCalls.length > 0 ? tokenTotalsForCalls(firstCalls, semantics, reasoningMode) : null,
		subsequentCalls: tokenTotalsForCalls(subsequentCalls, semantics, reasoningMode),
		phases: {
			initialization: tokenTotalsForCalls(byPhase("initialization"), semantics, reasoningMode),
			execution: tokenTotalsForCalls(byPhase("execution"), semantics, reasoningMode),
			continuity: tokenTotalsForCalls(byPhase("continuity"), semantics, reasoningMode),
		},
		firstStepCacheReuseRatio: calls.length > 0 ? calls[0].cacheReuseRatio : null,
		cacheEvolution: calls.map((c) => ({
			callIndex: c.callIndex,
			phase: c.phase,
			inputTokens: c.inputTokens,
			cachedInputTokens: c.cachedInputTokens,
			uncachedInputTokens: c.uncachedInputTokens,
			cacheReuseRatio: c.cacheReuseRatio,
			outputTokens: c.outputTokens,
			reasoningTokens: c.reasoningTokens,
		})),
		notes: [...(options.notes ?? [])],
	};
}

function countCodexRolloutToolCalls(jsonlText: string): number {
	let count = 0;
	for (const rawLine of jsonlText.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const ev = JSON.parse(trimmed) as { type?: string; payload?: { type?: string } };
			if (ev.type !== "response_item") continue;
			const itemType = ev.payload?.type;
			if (
				itemType === "custom_tool_call" ||
				itemType === "function_call" ||
				itemType === "local_shell_call" ||
				itemType === "web_search_call"
			) {
				count += 1;
			}
		} catch {
			// ignore malformed lines
		}
	}
	return count;
}

export function buildP06CodexInstrumentationFromRollout(
	jsonlText: string,
	options: {
		cli?: P06CliStreamSummary | null;
		resumedSession?: boolean;
		toolCallsObservedOverride?: number | null;
	} = {},
): P06InstrumentationSummary {
	const rollout = parseCodexRolloutJsonl(jsonlText);
	const resumed = options.resumedSession === true;
	const calls: P06CallTokenSample[] = rollout.perCallTokens.map((call) => ({
		callIndex: call.callIndex,
		phase: phaseForCall(call.callIndex, resumed),
		inputTokens: call.inputTokens,
		cachedInputTokens: call.cachedInputTokens,
		uncachedInputTokens: call.uncachedInputTokens,
		cacheWriteInputTokens: call.cacheWriteInputTokens ?? 0,
		outputTokens: call.outputTokens,
		reasoningTokens: call.reasoningOutputTokens ?? 0,
		cacheReuseRatio: call.cacheReuseRatio,
	}));
	const cli = options.cli ?? null;
	const toolCallsObserved =
		options.toolCallsObservedOverride !== undefined && options.toolCallsObservedOverride !== null
			? options.toolCallsObservedOverride
			: countCodexRolloutToolCalls(jsonlText);
	const modelCallsObserved = rollout.internalModelCallsObserved;
	const notes = [...rollout.notes];
	if (modelCallsObserved === null) notes.push("No deduplicated native token_usage_record/token_count frames observed in Codex rollout.");
	return {
		activity: {
			cliEvents: cli ? cli.cliEvents : null,
			threadStartedEvents: cli ? cli.threadStartedEvents : null,
			turnStartedEvents: cli ? cli.turnStartedEvents : null,
			itemStartedEvents: cli ? cli.itemStartedEvents : null,
			itemCompletedEvents: cli ? cli.itemCompletedEvents : null,
			turnCompletedEvents: cli ? cli.turnCompletedEvents : null,
			turnEndEvents: cli ? cli.turnEndEvents : null,
			nativeTurnEvents: cli ? cli.turnCompletedEvents : 0,
			modelCallsObserved,
			modelCallsEvidence: modelCallsObserved === null ? "unavailable" : "codex_rollout_token_usage_records",
			toolCallsObserved,
			toolCallsEvidence: "codex_rollout_tool_call_items",
			notes,
		},
		cache: summarizeP06CacheAccounting(calls, "codex_inclusive", {
			reasoningMode: "inclusive_in_output",
			perCallCertainty: calls.length > 0 ? "native_per_call" : "unavailable",
			notes: resumed ? ["All observed calls classified as continuity (resumed session)."] : [],
		}),
	};
}

export function buildP06CodexInstrumentationFromStreamAggregate(options: {
	cli: P06CliStreamSummary;
	toolCallsObserved?: number | null;
	resumedSession?: boolean;
}): P06InstrumentationSummary {
	const usage = options.cli.lastTurnCompletedUsage;
	const resumed = options.resumedSession === true;
	const calls: P06CallTokenSample[] = usage
		? [
				{
					callIndex: 1,
					phase: phaseForCall(1, resumed),
					inputTokens: usage.inputTokens,
					cachedInputTokens: usage.cachedInputTokens,
					uncachedInputTokens: Math.max(0, usage.inputTokens - usage.cachedInputTokens),
					cacheWriteInputTokens: 0,
					outputTokens: usage.outputTokens,
					reasoningTokens: usage.reasoningTokens,
					cacheReuseRatio: usage.inputTokens > 0 ? round4(usage.cachedInputTokens / usage.inputTokens) : null,
				},
			]
		: [];
	return {
		activity: {
			cliEvents: options.cli.cliEvents,
			threadStartedEvents: options.cli.threadStartedEvents,
			turnStartedEvents: options.cli.turnStartedEvents,
			itemStartedEvents: options.cli.itemStartedEvents,
			itemCompletedEvents: options.cli.itemCompletedEvents,
			turnCompletedEvents: options.cli.turnCompletedEvents,
			turnEndEvents: options.cli.turnEndEvents,
			nativeTurnEvents: options.cli.turnCompletedEvents,
			modelCallsObserved: null,
			modelCallsEvidence: "stream_turn_completed_not_proven_1to1",
			toolCallsObserved: options.toolCallsObserved ?? null,
			toolCallsEvidence: options.toolCallsObserved === undefined || options.toolCallsObserved === null ? "unavailable" : "executor_stream_tool_events",
			notes: ["Native Codex rollout unavailable; token/cache accounting uses aggregated turn.completed usage as a single aggregate sample."],
		},
		cache: summarizeP06CacheAccounting(calls, "codex_inclusive", {
			reasoningMode: "inclusive_in_output",
			perCallCertainty: "aggregate_only",
			notes: ["Per-call cache evolution unavailable; aggregated stream usage recorded as a single sample."],
		}),
	};
}

export function buildP06PiInstrumentationFromAggregate(options: {
	tokens: {
		inputTokens: number | null;
		cacheReadTokens: number | null;
		cacheWriteTokens: number | null;
		outputTokens: number | null;
		reasoningTokens: number | null;
		reasoningAccountingMode?: P06ReasoningMode | null;
	};
	streamTurnEvents: number;
	toolCallsObserved?: number | null;
	resumedSession?: boolean;
	notes?: string[];
}): P06InstrumentationSummary {
	const input = options.tokens.inputTokens ?? 0;
	const cached = options.tokens.cacheReadTokens ?? 0;
	const cacheWrite = options.tokens.cacheWriteTokens ?? 0;
	const output = options.tokens.outputTokens ?? 0;
	const reasoning = options.tokens.reasoningTokens ?? 0;
	const mode: P06ReasoningMode =
		options.tokens.reasoningAccountingMode === "additive_disjoint" ||
		options.tokens.reasoningAccountingMode === "inclusive_in_output"
			? options.tokens.reasoningAccountingMode
			: "unknown";
	const calls: P06CallTokenSample[] =
		options.tokens.inputTokens === null && options.tokens.outputTokens === null
			? []
			: [
					{
						callIndex: 1,
						phase: phaseForCall(1, options.resumedSession === true),
						inputTokens: input,
						cachedInputTokens: cached,
						uncachedInputTokens: input,
						cacheWriteInputTokens: cacheWrite,
						outputTokens: output,
						reasoningTokens: reasoning,
						cacheReuseRatio: input + cached > 0 ? round4(cached / (input + cached)) : null,
					},
				];
	return {
		activity: {
			cliEvents: null,
			threadStartedEvents: null,
			turnStartedEvents: null,
			itemStartedEvents: null,
			itemCompletedEvents: null,
			turnCompletedEvents: null,
			turnEndEvents: options.streamTurnEvents,
			nativeTurnEvents: options.streamTurnEvents,
			modelCallsObserved: null,
			modelCallsEvidence: "pi_turn_end_not_proven_1to1",
			toolCallsObserved: options.toolCallsObserved ?? null,
			toolCallsEvidence:
				options.toolCallsObserved === undefined || options.toolCallsObserved === null
					? "unavailable"
					: "executor_stream_tool_events",
			notes: [
				"Pi/CommandCode adapter exposes turn_end stream events and aggregate usage; per-call native model-call and per-call cache evidence unavailable.",
				...(options.notes ?? []),
			],
		},
		cache: summarizeP06CacheAccounting(calls, "pi_additive", {
			reasoningMode: mode,
			perCallCertainty: "aggregate_only",
			notes: [
				"Pi/CommandCode uses additive cache semantics (input excludes cache reads); not interchangeable with Codex inclusive cache semantics.",
				...(options.notes ?? []),
			],
		}),
	};
}

export interface P06ClaudeAssistantMessageSample {
	messageId: string | null;
	model: string | null;
	inputTokens: number;
	cacheReadInputTokens: number;
	cacheWriteInputTokens: number;
	outputTokens: number;
	toolUses: number;
}

export interface P06ClaudeModelUsageEntry {
	modelKey: string;
	canonicalModel: string | null;
	provider: string | null;
	inputTokens: number;
	outputTokens: number;
	thinkingTokens: number | null;
	cacheReadInputTokens: number;
	cacheCreationInputTokens: number;
	costUSD: number | null;
	costBasis: string | null;
}

export interface P06ClaudeCliStreamSummary {
	cliEvents: number;
	systemInitEvents: number;
	assistantEvents: number;
	resultEvents: number;
	sessionId: string | null;
	assistantMessages: P06ClaudeAssistantMessageSample[];
	duplicateAssistantMessageEvents: number;
	toolUseBlocks: number;
	resultUsage: {
		inputTokens: number;
		cacheReadInputTokens: number;
		cacheWriteInputTokens: number;
		outputTokens: number;
	} | null;
	resultSubtype: string | null;
	resultIsError: boolean | null;
	resultStopReason: string | null;
	resultModelUsage: P06ClaudeModelUsageEntry[];
	servedModelIds: string[];
	servedProviders: string[];
}

/**
 * Parses Claude Code `--output-format stream-json` lines. Assistant message usage is
 * Anthropic additive semantics: input_tokens excludes cache_creation_input_tokens and
 * cache_read_input_tokens. Reasoning is not separately reported in this stream, so no
 * reasoning token claim is derived from output_tokens.
 */
export function parseP06ClaudeCliStream(stdout: string): P06ClaudeCliStreamSummary {
	let cliEvents = 0;
	let systemInitEvents = 0;
	let assistantEvents = 0;
	let resultEvents = 0;
	let duplicateAssistantMessageEvents = 0;
	let sessionId: string | null = null;
	let toolUseBlocks = 0;
	let resultUsage: P06ClaudeCliStreamSummary["resultUsage"] = null;
	let resultSubtype: string | null = null;
	let resultIsError: boolean | null = null;
	let resultStopReason: string | null = null;
	const resultModelUsage: P06ClaudeModelUsageEntry[] = [];
	const servedModelIds = new Set<string>();
	const servedProviders = new Set<string>();
	const byId = new Map<string, { order: number; sample: P06ClaudeAssistantMessageSample }>();
	const anon: P06ClaudeAssistantMessageSample[] = [];
	let order = 0;
	let anonSeq = 0;

	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let ev: Record<string, any>;
		try {
			ev = JSON.parse(trimmed) as Record<string, any>;
		} catch {
			continue;
		}
		cliEvents += 1;
		const type = typeof ev?.type === "string" ? ev.type : "";
		if (type === "system") {
			systemInitEvents += 1;
			if (typeof ev.session_id === "string" && ev.session_id.trim()) sessionId = ev.session_id.trim();
			continue;
		}
		if (type === "assistant") {
			assistantEvents += 1;
			const msg = ev.message && typeof ev.message === "object" ? (ev.message as Record<string, any>) : null;
			const usage = msg?.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, any>) : null;
			let toolUses = 0;
			if (Array.isArray(msg?.content)) {
				for (const block of msg.content as Array<Record<string, any>>) {
					if (block && block.type === "tool_use") toolUses += 1;
				}
			}
			toolUseBlocks += toolUses;
			if (!usage) continue;
			const sample: P06ClaudeAssistantMessageSample = {
				messageId: typeof msg?.id === "string" && msg.id.trim() ? msg.id.trim() : null,
				model: typeof msg?.model === "string" ? msg.model : null,
				inputTokens: Number(usage.input_tokens ?? 0),
				cacheReadInputTokens: Number(usage.cache_read_input_tokens ?? 0),
				cacheWriteInputTokens: Number(usage.cache_creation_input_tokens ?? 0),
				outputTokens: Number(usage.output_tokens ?? 0),
				toolUses,
			};
			order += 1;
			if (sample.messageId) {
				if (byId.has(sample.messageId)) duplicateAssistantMessageEvents += 1;
				byId.set(sample.messageId, { order, sample });
			} else {
				anonSeq += 1;
				anon.push(sample);
			}
			continue;
		}
		if (type === "result") {
			resultEvents += 1;
			if (typeof ev.session_id === "string" && ev.session_id.trim() && !sessionId) sessionId = ev.session_id.trim();
			resultSubtype = typeof ev.subtype === "string" ? ev.subtype : resultSubtype;
			resultIsError = typeof ev.is_error === "boolean" ? ev.is_error : resultIsError;
			resultStopReason = typeof ev.stop_reason === "string" ? ev.stop_reason : resultStopReason;
			const usage = ev.usage && typeof ev.usage === "object" ? (ev.usage as Record<string, any>) : null;
			if (usage) {
				resultUsage = {
					inputTokens: Number(usage.input_tokens ?? 0),
					cacheReadInputTokens: Number(usage.cache_read_input_tokens ?? 0),
					cacheWriteInputTokens: Number(usage.cache_creation_input_tokens ?? 0),
					outputTokens: Number(usage.output_tokens ?? 0),
				};
			}
			const modelUsage = ev.modelUsage && typeof ev.modelUsage === "object" ? (ev.modelUsage as Record<string, any>) : null;
			if (modelUsage) {
				for (const [modelKey, rawEntry] of Object.entries(modelUsage)) {
					const entry = rawEntry && typeof rawEntry === "object" ? (rawEntry as Record<string, any>) : null;
					if (!entry) continue;
					const canonicalModel =
						typeof entry.canonicalModel === "string" && entry.canonicalModel.trim() ? entry.canonicalModel.trim() : null;
					const provider = typeof entry.provider === "string" && entry.provider.trim() ? entry.provider.trim() : null;
					const thinkingRaw = entry.thinkingTokens;
					const costRaw = entry.costUSD;
					const costBasisRaw = entry.costBasis;
					resultModelUsage.push({
						modelKey,
						canonicalModel,
						provider,
						inputTokens: Number(entry.inputTokens ?? 0),
						outputTokens: Number(entry.outputTokens ?? 0),
						thinkingTokens:
							typeof thinkingRaw === "number" && Number.isFinite(thinkingRaw) ? thinkingRaw : null,
						cacheReadInputTokens: Number(entry.cacheReadInputTokens ?? 0),
						cacheCreationInputTokens: Number(entry.cacheCreationInputTokens ?? 0),
						costUSD: typeof costRaw === "number" && Number.isFinite(costRaw) ? costRaw : null,
						costBasis: typeof costBasisRaw === "string" ? costBasisRaw : null,
					});
					if (modelKey.trim()) servedModelIds.add(modelKey.trim());
					if (canonicalModel) servedModelIds.add(canonicalModel);
					if (provider) servedProviders.add(provider);
				}
			}
		}
	}
	const orderedById = [...byId.values()].sort((a, b) => a.order - b.order).map((x) => x.sample);
	return {
		cliEvents,
		systemInitEvents,
		assistantEvents,
		resultEvents,
		sessionId,
		assistantMessages: [...orderedById, ...anon],
		duplicateAssistantMessageEvents,
		toolUseBlocks,
		resultUsage,
		resultSubtype,
		resultIsError,
		resultStopReason,
		resultModelUsage,
		servedModelIds: [...servedModelIds],
		servedProviders: [...servedProviders],
	};
}

export function buildP06ClaudeInstrumentationFromTurns(
	turns: ReadonlyArray<{ stdout: string; resumedSession: boolean }>,
	options: { notes?: string[] } = {},
): P06InstrumentationSummary {
	const calls: P06CallTokenSample[] = [];
	let cliEvents = 0;
	let resultEvents = 0;
	let modelCallsObserved: number | null = null;
	let toolCallsObserved: number | null = null;
	let fallbackAggregateTurns = 0;
	let callIndex = 0;
	for (const turn of turns) {
		const parsed = parseP06ClaudeCliStream(turn.stdout);
		cliEvents += parsed.cliEvents;
		resultEvents += parsed.resultEvents;
		if (parsed.toolUseBlocks > 0) toolCallsObserved = (toolCallsObserved ?? 0) + parsed.toolUseBlocks;
		let samples = parsed.assistantMessages;
		if (samples.length === 0 && parsed.resultUsage) {
			fallbackAggregateTurns += 1;
			samples = [
				{
					messageId: null,
					model: null,
					inputTokens: parsed.resultUsage.inputTokens,
					cacheReadInputTokens: parsed.resultUsage.cacheReadInputTokens,
					cacheWriteInputTokens: parsed.resultUsage.cacheWriteInputTokens,
					outputTokens: parsed.resultUsage.outputTokens,
					toolUses: 0,
				},
			];
		} else if (samples.length > 0) {
			modelCallsObserved = (modelCallsObserved ?? 0) + samples.length;
		}
		samples.forEach((sample, localIdx) => {
			callIndex += 1;
			const phase: P06CallPhase = turn.resumedSession
				? "continuity"
				: localIdx === 0
					? "initialization"
					: "execution";
			const denom = sample.inputTokens + sample.cacheReadInputTokens + sample.cacheWriteInputTokens;
			calls.push({
				callIndex,
				phase,
				inputTokens: sample.inputTokens,
				cachedInputTokens: sample.cacheReadInputTokens,
				uncachedInputTokens: sample.inputTokens,
				cacheWriteInputTokens: sample.cacheWriteInputTokens,
				outputTokens: sample.outputTokens,
				reasoningTokens: 0,
				cacheReuseRatio: denom > 0 ? round4(sample.cacheReadInputTokens / denom) : null,
			});
		});
	}
	const notes = [
		"Claude Code stream-json assistant messages use additive cache semantics: input_tokens excludes cache_read_input_tokens and cache_creation_input_tokens.",
		"Reasoning tokens are not separately reported by assistant stream-json usage; when result.modelUsage.thinkingTokens is present Claude docs state it is already counted in outputTokens, so it is never added again.",
		...(fallbackAggregateTurns > 0
			? [`${fallbackAggregateTurns} turn(s) had no per-assistant usage events; used result event usage as aggregate_only sample(s).`]
			: []),
		...(options.notes ?? []),
	];
	return {
		activity: {
			cliEvents,
			threadStartedEvents: null,
			turnStartedEvents: null,
			itemStartedEvents: null,
			itemCompletedEvents: null,
			turnCompletedEvents: null,
			turnEndEvents: null,
			nativeTurnEvents: resultEvents,
			modelCallsObserved,
			modelCallsEvidence: modelCallsObserved === null ? "unavailable" : "claude_assistant_message_ids",
			toolCallsObserved,
			toolCallsEvidence: toolCallsObserved === null ? "unavailable" : "executor_stream_tool_events",
			notes,
		},
		cache: summarizeP06CacheAccounting(calls, "claude_additive", {
			reasoningMode: "unknown",
			perCallCertainty: fallbackAggregateTurns > 0 || modelCallsObserved === null ? "aggregate_only" : "native_per_call",
			notes,
		}),
	};
}

export function buildP06ClaudeInstrumentationFromStream(options: {
	stdout: string;
	resumedSession?: boolean;
	notes?: string[];
}): P06InstrumentationSummary {
	return buildP06ClaudeInstrumentationFromTurns(
		[{ stdout: options.stdout, resumedSession: options.resumedSession === true }],
		{ notes: options.notes },
	);
}

export interface P06VerificationExecution {
	source: string;
	verifierId: string;
	executed: boolean;
	verdict: P06Verdict;
	passed: boolean | null;
	defectsCount: number | null;
	usesModelInference: boolean | null;
	evidenceRefs: string[];
	notes: string[];
}

export interface P06VerificationSummary {
	executed: boolean;
	verdict: P06Verdict;
	passed: boolean | null;
	defectsCount: number | null;
	verifierId: string;
	verifierIds: string[];
	usesModelInference: boolean | null;
	executionsCount: number;
	executions: P06VerificationExecution[];
	evidenceRefs: string[];
	notes: string[];
}

export function normalizeP06Verification(
	raw: {
		passed?: boolean | null;
		verifiedPass?: boolean | null;
		executed?: boolean;
		verifierId?: string | null;
		defectsCount?: number | null;
		usesModelInference?: boolean;
		evidenceRefs?: readonly string[];
		notes?: readonly string[];
	},
	meta: {
		source: string;
		verifierId?: string;
		executed?: boolean;
		usesModelInference?: boolean | null;
	},
): P06VerificationExecution {
	const executed = raw.executed ?? meta.executed ?? true;
	const passed =
		typeof raw.passed === "boolean"
			? raw.passed
			: typeof raw.verifiedPass === "boolean"
				? raw.verifiedPass
				: null;
	const verdict: P06Verdict = !executed ? "NOT_RUN" : passed === true ? "PASS" : passed === false ? "FAIL" : "UNKNOWN";
	return {
		source: meta.source,
		verifierId: raw.verifierId ?? meta.verifierId ?? "unknown-verifier",
		// verifierId can be null on VerificationStageResult when not executed.
		executed,
		verdict,
		passed,
		defectsCount: raw.defectsCount ?? null,
		usesModelInference: raw.usesModelInference ?? meta.usesModelInference ?? null,
		evidenceRefs: [...(raw.evidenceRefs ?? [])],
		notes: [...(raw.notes ?? [])],
	};
}

export function buildP06VerificationSummary(
	executions: readonly P06VerificationExecution[],
	fallback?: { verifierId?: string; evidenceRefs?: readonly string[]; notes?: readonly string[] },
): P06VerificationSummary {
	const executed = executions.filter((e) => e.executed);
	const verdicts = executed.map((e) => e.verdict);
	const executedFlag = executed.length > 0;
	const verdict: P06Verdict = !executedFlag
		? "NOT_RUN"
		: verdicts.some((v) => v === "FAIL")
			? "FAIL"
			: verdicts.every((v) => v === "PASS")
				? "PASS"
				: "UNKNOWN";
	const passed = verdict === "PASS" ? true : verdict === "FAIL" ? false : null;
	const defects = executed.length > 0 ? executed.reduce((max, e) => Math.max(max, e.defectsCount ?? 0), 0) : null;
	const verifierIds = [...new Set(executions.map((e) => e.verifierId))];
	return {
		executed: executedFlag,
		verdict,
		passed,
		defectsCount: defects,
		verifierId: verifierIds[0] ?? fallback?.verifierId ?? "unknown-verifier",
		verifierIds,
		usesModelInference:
			executed.length === 0 ? null : executed.some((e) => e.usesModelInference === true) ? true : executed.every((e) => e.usesModelInference === false) ? false : null,
		executionsCount: executions.length,
		executions: [...executions],
		evidenceRefs: [...new Set([...(fallback?.evidenceRefs ?? []), ...executions.flatMap((e) => e.evidenceRefs)])],
		notes: [...new Set([...(fallback?.notes ?? []), ...executions.flatMap((e) => e.notes)])],
	};
}
