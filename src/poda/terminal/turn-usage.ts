/**
 * What one turn of the orchestrator spent, read from the raw lines of its CLI stream.
 *
 * Pure: no screen, no files, no network. It serves both the PODA orchestrator and a plain Claude Code run
 * measured outside PODA, so it never assumes `idu_do` is the only tool. What the stream does not say is null,
 * never zero; token categories are normalized by `token-accounting.ts`.
 */
import type { UsageReport } from "../../types.js";
import { extractUsage } from "../../usage.js";
import { outcomeOf, type PodaDelegationRecord, type PodaRunOutcome, type PodaStoppedBy } from "./delegations.js";
import { accountInput, accountOutput, tokenAccount, type TokenAccount } from "./token-accounting.js";

export interface TurnUsageStart {
	/** Non-cache input of the first request. */
	readonly newInput: number | null;
	readonly cacheWrite: number | null;
	readonly cacheRead: number | null;
	/** Context injected at the start: new input plus cache write and cache read. */
	readonly total: number | null;
}

export interface TurnUsageWaiting {
	/** Requests whose tool calls were only `idu_do` wait, check or list. */
	readonly requests: number;
	readonly newInput: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly output: number | null;
}

/** What one model of the turn spent, as the CLI breaks it down. */
export interface TurnModelUsage {
	readonly newInput: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	/** Reasoning included. */
	readonly output: number | null;
	readonly costUsd: number | null;
}

/** What the CLI says that its whole session spent so far, this turn included. */
export interface TurnSessionTotal {
	readonly costUsd: number;
	readonly models: Readonly<Record<string, TurnModelUsage>>;
}

/** Wall-clock intervals measured from the arrival of the stream lines. All null when no timestamps were given. */
export interface TurnUsageTimes {
	/** Union of [tool call, tool result] intervals; parallel calls overlap and count once. */
	readonly toolsMs: number | null;
	/** Union of intervals of `idu_do` calls that block on agents: `wait`, and `need` without `action: "start"`. */
	readonly waitingMs: number | null;
	/** Wall time minus `toolsMs`; null when wall time is unknown. */
	readonly modelMs: number | null;
	/** Sum of native subagent call intervals (Agent/Task), for plain Claude Code. */
	readonly subagentsMs: number | null;
	/** Union of native subagent call intervals (Agent/Task), for plain Claude Code. */
	readonly subagentsUnionMs: number | null;
}

export interface TurnUsage {
	/** Distinct requests seen (main agent, without native subagents); null when the CLI does not report them. */
	readonly requests: number | null;
	readonly start: TurnUsageStart | null;
	readonly peakContext: number | null;
	readonly lastContext: number | null;
	readonly compactions: number | null;
	readonly model: string | null;
	readonly contextWindow: number | null;
	/** The main agent alone, except `costUsd`, which in Claude already covers everything below. */
	readonly account: TokenAccount | null;
	/** Spend by model, native subagents and helper models included; null when the CLI does not break it down. */
	readonly models: Readonly<Record<string, TurnModelUsage>> | null;
	/** Everything the turn spent, when `account` is not all of it; null when it is, or when it is not known. */
	readonly everyone: TokenAccount | null;
	readonly costUsd: number | null;
	readonly costOrigin: string | null;
	readonly numTurns: number | null;
	readonly apiDurationMs: number | null;
	readonly wallMs: number | null;
	/** Tool calls by normalized name; `idu_do` calls are keyed by action (`idu_do:wait`), never by arguments. */
	readonly calls: Readonly<Record<string, number>>;
	readonly waiting: TurnUsageWaiting | null;
	readonly subagentRequests: number | null;
	readonly subagentTokens: TokenAccount | null;
	/** Whether the CLI's `result.usage` includes native subagent usage (false for Claude: only `modelUsage` does). */
	readonly subagentsInResult: boolean | null;
	/** True when no terminal result/event was seen: totals come from the requests observed so far. */
	readonly partial: boolean;
	readonly resumed: boolean | null;
	/** Wall-clock intervals measured from line arrival; every field is null when no timestamps were passed. */
	readonly times: TurnUsageTimes;
	/**
	 * True when the CLI's result totals (`modelUsage`, `total_cost_usd`) cover the whole resumed session and not only
	 * this turn: they were not used (they would count earlier turns again). False when what was spent before is known and
	 * was taken off: the figures are those of this turn (`turnOfSession`).
	 */
	readonly accumulated?: boolean;
	/** Claude only: what its session spent so far. Kept with the turn, apart from its usage, for the next one to compare with. */
	readonly session?: TurnSessionTotal;
}

export interface TurnUsageOptions {
	readonly wallMs?: number | null;
	readonly resumed?: boolean | null;
}

interface CallInfo {
	readonly key: string;
	readonly waitEligible: boolean;
	/** `idu_do` call that holds the orchestrator while it waits for an agent. */
	readonly blocking: boolean;
}

interface TimedCall {
	readonly id: string;
	readonly key: string;
	readonly blocking: boolean;
	readonly subagent: boolean;
	readonly startMs: number | null;
	endMs: number | null;
}

interface RequestEntry {
	report: UsageReport | null;
	account: TokenAccount | null;
	context: number | null;
	readonly calls: CallInfo[];
}

const WAIT_ACTIONS = new Set(["wait", "check", "list"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function measured(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function sumKnown(values: readonly (number | null)[]): number | null {
	const known = values.filter((value): value is number => value !== null);
	return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

function tokenFields(report: UsageReport): number {
	return Object.values(report.tokens).filter((value) => typeof value === "number").length + (report.reportedCostUsd !== null ? 1 : 0);
}

function sumReports(reports: readonly UsageReport[]): UsageReport | null {
	const list = reports.filter((report) => report.captured);
	if (list.length === 0) return null;
	const field = (key: keyof UsageReport["tokens"]): number | null => sumKnown(list.map((report) => (typeof report.tokens[key] === "number" ? report.tokens[key] : null)));
	const modes = new Set(list.map((report) => report.reasoningAccountingMode).filter((mode): mode is NonNullable<UsageReport["reasoningAccountingMode"]> => mode !== undefined));
	const cost = sumKnown(list.map((report) => report.reportedCostUsd));
	return {
		harness: list[0]!.harness,
		tokens: {
			inputTokens: field("inputTokens"),
			outputTokens: field("outputTokens"),
			reasoningTokens: field("reasoningTokens"),
			cacheReadTokens: field("cacheReadTokens"),
			cacheWriteTokens: field("cacheWriteTokens"),
			totalTokens: field("totalTokens"),
		},
		...(modes.size === 1 ? { reasoningAccountingMode: [...modes][0] } : modes.has("additive_disjoint") ? { reasoningAccountingMode: "additive_disjoint" as const } : {}),
		reportedCostUsd: cost,
		captured: true,
		incomplete: list.some((report) => report.incomplete),
	};
}

/** Several `result` events of one Claude process: token usage is added, the reported cost is the last accumulated one. */
function combineResultReports(reports: readonly UsageReport[]): UsageReport | null {
	if (reports.length === 0) return null;
	const last = reports[reports.length - 1]!;
	if (reports.length === 1) return last;
	const summed = sumReports(reports);
	return summed ? { ...summed, reportedCostUsd: last.reportedCostUsd } : last;
}

function parseArguments(input: unknown): unknown {
	if (typeof input !== "string") return input;
	const trimmed = input.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return input;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return input;
	}
}

function actionOf(input: unknown): { readonly action: string; readonly explicit: boolean } {
	const parsed = parseArguments(input);
	if (!isRecord(parsed)) return { action: "list", explicit: false };
	const rawAction = typeof parsed.action === "string" ? parsed.action.trim().toLowerCase() : "";
	if (rawAction) {
		const action = rawAction.replace(/[^a-z0-9_-]/g, "").slice(0, 24) || "unknown";
		return { action, explicit: true };
	}
	if (typeof parsed.look === "string" && parsed.look.trim()) return { action: "look", explicit: false };
	if (typeof parsed.need === "string" && parsed.need.trim()) return { action: "need", explicit: false };
	return { action: "list", explicit: false };
}

function isIduDoName(raw: string): boolean {
	const name = raw.trim().toLowerCase();
	return name === "idu_do" || name === "idu-do" || /^mcp__idu[-_]?pi__idu[-_]?do$/.test(name) || /^idu[-_]?pi[._]idu[-_]?do$/.test(name);
}

/** Normalized tool key: bound tools of `idu_do` go by their action, everything else by its name. Never stores arguments. */
function callInfoOf(nameRaw: string, input: unknown): CallInfo {
	const name = nameRaw.trim();
	if (isIduDoName(name)) {
		const parsed = actionOf(input);
		const raw = parseArguments(input);
		const rawAction = isRecord(raw) && typeof raw.action === "string" ? raw.action.trim().toLowerCase() : "";
		const hasNeed = isRecord(raw) && typeof raw.need === "string" && raw.need.trim() !== "";
		// `wait` always blocks; `need` without `action` (or any action but `start`) blocks too.
		const blocking = parsed.action === "wait" || (hasNeed && rawAction !== "start");
		return { key: `idu_do:${parsed.action}`, waitEligible: parsed.explicit && WAIT_ACTIONS.has(parsed.action), blocking };
	}
	const lower = name.toLowerCase();
	const mcp = /^mcp__(.+?)__(.+)$/.exec(lower);
	const normalized = (mcp ? `${mcp[1]!.replace(/[-_]+/g, "-")}.${mcp[2]!}` : lower.replace(/^idu[-_]?pi[._]/, "")).replace(/[^a-z0-9_.:-]+/g, "_").slice(0, 60) || "unknown";
	return { key: normalized, waitEligible: false, blocking: false };
}

interface ToolBlock {
	readonly name: string;
	readonly input: unknown;
	readonly id: string | null;
	readonly index: number;
}

function toolBlocksOf(content: unknown): ToolBlock[] {
	if (!Array.isArray(content)) return [];
	const found: ToolBlock[] = [];
	content.forEach((block, index) => {
		if (!isRecord(block)) return;
		if (block.type !== "tool_use" && block.type !== "toolCall" && block.type !== "tool_call") return;
		if (typeof block.name !== "string" || !block.name.trim()) return;
		found.push({ name: block.name, input: block.input ?? block.arguments, id: typeof block.id === "string" && block.id ? block.id : null, index });
	});
	return found;
}

export class TurnUsageReader {
	private readonly lines: string[] = [];
	private readonly main: RequestEntry[] = [];
	private readonly mainById = new Map<string, RequestEntry>();
	private readonly sub: RequestEntry[] = [];
	private readonly subByKey = new Map<string, RequestEntry>();
	private readonly calls: Record<string, number> = {};
	private readonly seenCallIds = new Set<string>();
	private readonly seenFallback = new Set<string>();
	private readonly compactKeys = new Set<string>();
	private pendingOpenCalls: CallInfo[] = [];
	private lastPiRequest: RequestEntry | null = null;
	private lastCommandRequest: RequestEntry | null = null;
	private aonSeq = 0;
	private piSeq = 0;
	private commandMessageSeq = 0;
	private terminalReport: UsageReport | null = null;
	private readonly resultReports: UsageReport[] = [];
	private terminalSeen = false;
	/** Claude: the requests that its last `result` counts. Those after it are of an answer that was cut. */
	private covered = 0;
	private cacheWrite1h: number | null = null;
	private models: Record<string, TurnModelUsage> | null = null;
	private model: string | null = null;
	private contextWindow: number | null = null;
	private numTurns: number | null = null;
	private apiDurationMs: number | null = null;
	private readonly timedCalls: TimedCall[] = [];
	private readonly timedById = new Map<string, TimedCall>();
	private timingSeq = 0;
	private timed = false;
	private lastAtMs: number | null = null;

	public constructor(readonly cli: string) {}

	/**
	 * Feeds one raw line of the CLI stream. Never throws; lines that are not JSON are ignored.
	 * `atMs` is when the line arrived: without it (on every line) `times` stays all null.
	 */
	public read(line: string, atMs?: number): void {
		if (typeof line !== "string" || !line.trim()) return;
		const at = typeof atMs === "number" && Number.isFinite(atMs) && atMs >= 0 ? atMs : null;
		if (at !== null) {
			this.timed = true;
			this.lastAtMs = at;
		}
		let event: unknown;
		try {
			event = JSON.parse(line) as unknown;
		} catch {
			return;
		}
		if (!isRecord(event)) return;
		if (this.cli !== "claude") this.lines.push(line);
		this.handle(event, line, at);
	}

	private rememberModel(value: unknown): void {
		if (typeof value === "string" && value.trim() && value.trim() !== "<synthetic>") {
			if (!this.model) this.model = value.trim();
		} else if (isRecord(value) && typeof value.modelId === "string" && value.modelId.trim()) {
			if (!this.model) this.model = value.modelId.trim();
		}
	}

	private applyReport(entry: RequestEntry, report: UsageReport | null): void {
		if (!report) return;
		// Claude prints each message before it ends: its output is a fraction of the real one, so it is unknown, not small.
		if (this.cli === "claude") report = { ...report, tokens: { ...report.tokens, outputTokens: null, reasoningTokens: null, totalTokens: null } };
		const replace = !entry.report || tokenFields(report) >= tokenFields(entry.report);
		if (!replace) return;
		entry.report = report;
		const account = tokenAccount(this.cli, report);
		entry.account = account;
		entry.context = account ? accountInput(account) : null;
	}

	private startTiming(id: string | null, rawName: string, info: CallInfo, at: number | null): void {
		if (id && this.timedById.has(id)) return;
		const call: TimedCall = {
			id: id ?? `anon:${++this.timingSeq}`,
			key: info.key,
			blocking: info.blocking,
			subagent: this.cli === "claude" && /^(agent|task)$/i.test(rawName.trim()),
			startMs: at,
			endMs: null,
		};
		this.timedCalls.push(call);
		if (id) this.timedById.set(id, call);
	}

	private closeTiming(id: string | null, at: number | null): void {
		if (!id) return;
		const call = this.timedById.get(id);
		if (!call || call.endMs !== null) return;
		call.endMs = at;
	}

	private startTimingFor(nameRaw: string, input: unknown, id: string | null, at: number | null): void {
		this.startTiming(id, nameRaw, callInfoOf(nameRaw, input), at);
	}

	private recordCall(
		nameRaw: string,
		input: unknown,
		options: {
			readonly blockId?: string | null;
			readonly fallbackBase?: string | null;
			readonly request?: RequestEntry | null;
			readonly at?: number | null;
			readonly timingId?: string | null;
			readonly start?: boolean;
			readonly close?: boolean;
		} = {},
	): CallInfo | null {
		const info = callInfoOf(nameRaw, input);
		const timingId = options.timingId !== undefined ? options.timingId : options.blockId ?? null;
		if (options.start) this.startTiming(timingId, nameRaw, info, options.at ?? null);
		if (options.close) this.closeTiming(timingId, options.at ?? null);
		let duplicate = false;
		if (options.blockId) {
			if (this.seenCallIds.has(options.blockId)) duplicate = true;
			else this.seenCallIds.add(options.blockId);
		} else if (options.fallbackBase) {
			const key = `${options.fallbackBase}:${info.key}`;
			if (this.seenFallback.has(key)) duplicate = true;
			else this.seenFallback.add(key);
		}
		if (duplicate) return null;
		this.calls[info.key] = (this.calls[info.key] ?? 0) + 1;
		if (options.request) options.request.calls.push(info);
		return info;
	}

	private handle(event: Record<string, unknown>, line: string, at: number | null): void {
		this.rememberModel(event.model);
		const type = typeof event.type === "string" ? event.type : "";
		const inner = type === "event" && isRecord(event.event) ? event.event : null;

		if (type === "system") {
			const subtype = typeof event.subtype === "string" ? event.subtype : "";
			if (subtype === "compact_boundary") {
				const key = typeof event.uuid === "string" && event.uuid ? event.uuid : line;
				this.compactKeys.add(key);
			}
			return;
		}

		if (type === "user" && isRecord(event.message)) {
			const content = event.message.content;
			if (Array.isArray(content)) {
				for (const block of content) {
					if (isRecord(block) && (block.type === "tool_result" || block.type === "toolResult") && typeof block.tool_use_id === "string") {
						this.closeTiming(block.tool_use_id, at);
					}
				}
			}
			return;
		}

		if (type === "tool_result" && typeof event.tool_use_id === "string") {
			this.closeTiming(event.tool_use_id, at);
			return;
		}

		if (type === "result") {
			this.terminalSeen = true;
			let report = this.reportOf(line);
			const rawUsage = isRecord(event.usage) ? event.usage : null;
			const details = rawUsage && isRecord(rawUsage.output_tokens_details) ? rawUsage.output_tokens_details : null;
			const thinking = measured(details?.thinking_tokens) ?? measured(details?.reasoning_tokens);
			if (report && thinking !== null && report.tokens.reasoningTokens === null) {
				report = { ...report, tokens: { ...report.tokens, reasoningTokens: thinking } };
			}
			if (report) {
				this.terminalReport = report;
				if (this.cli === "claude") {
					this.resultReports.push(report);
					this.covered = this.main.length;
				}
				const write1h = isRecord(rawUsage?.cache_creation) ? measured(rawUsage.cache_creation.ephemeral_1h_input_tokens) : null;
				this.cacheWrite1h = this.cli === "claude" ? sumKnown([this.cacheWrite1h, write1h]) : write1h;
			}
			this.numTurns = sumKnown([this.numTurns, measured(event.num_turns)]);
			this.apiDurationMs = sumKnown([this.apiDurationMs, measured(event.duration_api_ms)]);
			const modelUsage = isRecord(event.modelUsage) ? event.modelUsage : null;
			if (modelUsage) {
				const entries = Object.entries(modelUsage).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
				this.models = Object.fromEntries(
					entries.map(([id, entry]) => [
						id,
						{
							newInput: measured(entry.inputTokens),
							cacheRead: measured(entry.cacheReadInputTokens),
							cacheWrite: measured(entry.cacheCreationInputTokens),
							output: measured(entry.outputTokens),
							costUsd: measured(entry.costUSD),
						},
					]),
				);
				const answered = this.model ? entries.find(([id, entry]) => id === this.model || entry.canonicalModel === this.model) : undefined;
				const picked = answered ?? (entries.length === 1 ? entries[0] : undefined);
				if (picked) {
					const window = measured(picked[1].contextWindow);
					if (window !== null && window > 0) this.contextWindow = window;
					if (!this.model) this.model = picked[0];
				}
			}
			if (typeof event.contextWindow === "number" && Number.isFinite(event.contextWindow) && event.contextWindow > 0) this.contextWindow = event.contextWindow;
			return;
		}

		if (type === "assistant" && isRecord(event.message)) {
			this.handleAssistant(event, line, at);
			return;
		}

		if (type === "message_end" && isRecord(event.message) && typeof event.message.toolCallId === "string") {
			this.closeTiming(event.message.toolCallId, at);
			return;
		}

		if (type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
			this.rememberModel(event.message.model);
			this.piSeq += 1;
			const request: RequestEntry = { report: null, account: null, context: null, calls: [] };
			this.main.push(request);
			if (isRecord(event.message.usage)) this.applyReport(request, this.reportOf(line));
			const blocks = toolBlocksOf(event.message.content);
			for (const block of blocks) this.recordCall(block.name, block.input, { blockId: block.id, fallbackBase: block.id ? null : `pi:${this.piSeq}:${block.index}`, request, at, start: true });
			this.lastPiRequest = request;
			return;
		}

		if (type === "tool_execution_start" && typeof event.toolName === "string") {
			const id = typeof event.toolCallId === "string" ? event.toolCallId : null;
			const call = this.recordCall(event.toolName, event.args, { blockId: id, at, start: true });
			if (call && this.lastPiRequest) this.lastPiRequest.calls.push(call);
			return;
		}

		if (type === "tool_execution_end") {
			this.closeTiming(typeof event.toolCallId === "string" ? event.toolCallId : null, at);
			return;
		}

		if (type === "agent_settled" || type === "agent_end") {
			this.terminalSeen = true;
			return;
		}

		if (type === "tool_use" && isRecord(event.part)) {
			const part = event.part;
			const tool = typeof part.tool === "string" ? part.tool : null;
			if (!tool) return;
			const input = isRecord(part.state) ? part.state.input : undefined;
			this.rememberModel(part.model);
			const id = typeof part.id === "string" ? part.id : null;
			const status = isRecord(part.state) && typeof part.state.status === "string" ? part.state.status.toLowerCase() : "";
			const running = status === "pending" || status === "running";
			const call = this.recordCall(tool, input, { blockId: id, at, start: true, close: !running });
			if (call) this.pendingOpenCalls.push(call);
			return;
		}

		if (type === "step_finish" && isRecord(event.part)) {
			const part = event.part;
			const request: RequestEntry = { report: null, account: null, context: null, calls: [...this.pendingOpenCalls] };
			this.pendingOpenCalls = [];
			this.main.push(request);
			if (isRecord(part.tokens)) this.applyReport(request, this.reportOf(line));
			const reason = typeof part.reason === "string" ? part.reason.toLowerCase() : "";
			if (reason === "stop" || reason === "end_turn" || reason === "end-turn") this.terminalSeen = true;
			return;
		}

		if (inner) {
			const innerType = typeof inner.type === "string" ? inner.type : "";
			this.rememberModel(inner.model);
			if (innerType === "model_request_end") {
				const request: RequestEntry = { report: null, account: null, context: null, calls: [] };
				this.main.push(request);
				if (isRecord(inner.usage)) this.applyReport(request, this.reportOf(line));
				this.lastCommandRequest = request;
				return;
			}
			if (innerType === "message_end") {
				this.commandMessageSeq += 1;
				const blocks = Array.isArray(inner.content) ? inner.content : [];
				for (const block of toolBlocksOf(blocks)) {
					this.recordCall(block.name, block.input, { blockId: block.id, fallbackBase: block.id ? null : `cmdc:${this.commandMessageSeq}:${block.index}`, request: this.lastCommandRequest, at, start: true });
				}
				return;
			}
			if ((innerType === "tool_queued" || innerType === "tool_running") && typeof inner.toolName === "string") {
				const id = typeof inner.toolCallId === "string" ? inner.toolCallId : null;
				this.startTimingFor(inner.toolName, inner.input ?? inner.args ?? inner.arguments, id, at);
				return;
			}
			if ((innerType === "tool_completed" || innerType === "tool_errored" || innerType === "subagent_stop") && typeof inner.toolCallId === "string") {
				this.closeTiming(inner.toolCallId, at);
				return;
			}
			if (innerType === "tool_execution_start" && typeof inner.toolName === "string") {
				this.recordCall(inner.toolName, inner.args ?? inner.arguments ?? inner.input, { blockId: typeof inner.toolCallId === "string" ? inner.toolCallId : null, request: this.lastCommandRequest, at, start: true });
				return;
			}
			if (innerType === "tool_execution_end" || innerType === "tool_result") {
				this.closeTiming(typeof inner.toolCallId === "string" ? inner.toolCallId : null, at);
				return;
			}
			return;
		}

		if (isRecord(event.item)) {
			const item = event.item;
			if (type !== "item.started" && type !== "item.completed") return;
			const itemType = typeof item.type === "string" ? item.type : "";
			const blockId = typeof item.id === "string" ? `item:${item.id}` : null;
			const timing = { blockId, at, start: type === "item.started", close: type === "item.completed" };
			if (itemType === "command_execution") {
				this.recordCall("shell", undefined, timing);
			} else if (itemType === "mcp_tool_call") {
				const server = typeof item.server === "string" ? item.server : "mcp";
				const tool = typeof item.tool === "string" ? item.tool : "?";
				this.recordCall(`${server}.${tool}`, item.arguments, timing);
			} else if (itemType === "web_search") {
				this.recordCall("web_search", undefined, timing);
			} else if (itemType === "file_change") {
				this.recordCall("file_change", undefined, timing);
			} else if (itemType === "tool_call") {
				const call = isRecord(item.toolCall) ? item.toolCall : null;
				const fn = call && isRecord(call.function) ? call.function : null;
				const name = typeof call?.name === "string" ? call.name : typeof fn?.name === "string" ? fn.name : typeof item.name === "string" ? item.name : typeof item.tool === "string" ? item.tool : null;
				if (name && name.trim().toLowerCase() !== "exec") this.recordCall(name, call?.arguments ?? call?.input ?? fn?.arguments ?? item.arguments, timing);
			}
			return;
		}

		if (type === "turn.completed" || type === "exec.completed") {
			this.terminalSeen = true;
			return;
		}

		if (event.role === "assistant") {
			this.rememberModel(event.model);
			const blocks = toolBlocksOf(event.content);
			for (const block of blocks) this.recordCall(block.name, block.input, { blockId: block.id, at, start: true });
			if (Array.isArray(event.tool_calls)) {
				for (const item of event.tool_calls) {
					if (!isRecord(item)) continue;
					const fn = isRecord(item.function) ? item.function : null;
					const name = typeof fn?.name === "string" ? fn.name : typeof item.name === "string" ? item.name : null;
					if (name) this.recordCall(name, fn?.arguments ?? item.arguments, { blockId: typeof item.id === "string" ? item.id : null, at, start: true });
				}
			}
			if (isRecord(event.usage)) {
				const request: RequestEntry = { report: null, account: null, context: null, calls: [] };
				this.main.push(request);
				this.applyReport(request, this.reportOf(line));
			}
		}
	}

	private handleAssistant(event: Record<string, unknown>, line: string, at: number | null): void {
		const message = event.message as Record<string, unknown>;
		this.rememberModel(message.model);
		const parent = typeof event.parent_tool_use_id === "string" && event.parent_tool_use_id ? event.parent_tool_use_id : null;
		const messageId = typeof message.id === "string" && message.id ? message.id : null;
		const hasUsage = isRecord(message.usage);
		let request: RequestEntry | null = null;
		if (parent && this.cli === "claude") {
			const key = `${parent}:${messageId ?? `anon:${++this.aonSeq}`}`;
			let entry = this.subByKey.get(key);
			if (!entry) {
				entry = { report: null, account: null, context: null, calls: [] };
				this.subByKey.set(key, entry);
				this.sub.push(entry);
			}
			request = entry;
		} else if (messageId) {
			let entry = this.mainById.get(messageId);
			if (!entry) {
				entry = { report: null, account: null, context: null, calls: [] };
				this.mainById.set(messageId, entry);
				this.main.push(entry);
			}
			request = entry;
		} else if (hasUsage) {
			request = { report: null, account: null, context: null, calls: [] };
			this.main.push(request);
		}
		if (request && hasUsage) this.applyReport(request, this.reportOf(line));
		const blocks = toolBlocksOf(message.content);
		if (blocks.length > 0) {
			const base = messageId ?? `assistant:${++this.aonSeq}`;
			for (const block of blocks) this.recordCall(block.name, block.input, { blockId: block.id, fallbackBase: block.id ? null : `${base}:${block.index}`, request, at, start: true });
		}
	}

	private reportOf(line: string): UsageReport | null {
		const report = extractUsage(line, this.cli);
		return report.captured ? report : null;
	}

	/** Closes the turn and returns what was observed. `wallMs` and `resumed` come from the caller, not the screen. */
	public finish(options: TurnUsageOptions = {}): TurnUsage {
		const mainReports = this.main.map((entry) => entry.report).filter((report): report is UsageReport => report !== null);
		const subReports = this.sub.map((entry) => entry.report).filter((report): report is UsageReport => report !== null);
		// A resumed Claude session reports `result.usage` for this run only, but `modelUsage` and `total_cost_usd`
		// for the whole session. Using them would count earlier turns again, so they are marked and left out.
		const resumedClaude = this.cli === "claude" && options.resumed === true;
		const cut = this.resultReports.length > 0 ? sumReports(this.main.slice(this.covered).flatMap((entry) => (entry.report ? [entry.report] : []))) : null;
		const counted = combineResultReports(this.resultReports);
		// Of a second answer that was cut nobody gives the cost: its tokens count, and the turn says that it is partial.
		const resultSource = this.cli !== "claude" ? this.terminalReport : cut && counted ? { ...(sumReports([counted, cut]) ?? counted), reportedCostUsd: counted.reportedCostUsd } : counted;
		const sessionCost = this.cli === "claude" ? (this.resultReports.at(-1)?.reportedCostUsd ?? null) : null;
		const accumulated = resumedClaude && (this.models !== null || sessionCost !== null);
		let account: TokenAccount | null = null;
		const accountReport = resultSource && accumulated ? { ...resultSource, reportedCostUsd: null } : resultSource;
		if (accountReport) account = tokenAccount(this.cli, accountReport);
		if (account && this.cacheWrite1h !== null) account = { ...account, cacheWrite1h: this.cacheWrite1h };
		if (!account && mainReports.length > 0) {
			const summed = sumReports(mainReports);
			if (summed) account = tokenAccount(this.cli, summed);
		}
		if (!account && this.lines.length > 0) {
			const report = this.reportOf(this.lines.join("\n"));
			if (report) account = tokenAccount(this.cli, report);
		}

		const first = this.main[0] ?? null;
		const firstAccount = first?.account ?? null;
		const start: TurnUsageStart | null =
			firstAccount && (firstAccount.newInput !== null || firstAccount.cacheWrite !== null || firstAccount.cacheRead !== null)
				? {
						newInput: firstAccount.newInput,
						cacheWrite: firstAccount.cacheWrite,
						cacheRead: firstAccount.cacheRead,
						total: sumKnown([firstAccount.newInput, firstAccount.cacheWrite, firstAccount.cacheRead]),
					}
				: null;

		let peakContext: number | null = null;
		let lastContext: number | null = null;
		for (const entry of this.main) {
			if (entry.context === null) continue;
			if (peakContext === null || entry.context > peakContext) peakContext = entry.context;
			lastContext = entry.context;
		}

		let subagentTokens: TokenAccount | null = null;
		if (this.cli === "claude" && subReports.length > 0) {
			const summed = sumReports(subReports);
			if (summed) subagentTokens = tokenAccount(this.cli, summed);
		}

		let subagentsInResult: boolean | null = null;
		if (this.cli === "claude" && resultSource && this.sub.length > 0) {
			const mainCtx = sumKnown(this.main.map((entry) => entry.context));
			const subCtx = sumKnown(this.sub.map((entry) => entry.context));
			const resultCtx = account ? accountInput(account) : null;
			if (mainCtx !== null && subCtx !== null && resultCtx !== null) {
				if (resultCtx === mainCtx + subCtx && subCtx > 0) subagentsInResult = true;
				else if (resultCtx === mainCtx) subagentsInResult = false;
			} else if (mainCtx !== null && resultCtx !== null && resultCtx === mainCtx) {
				subagentsInResult = false;
			}
		}

		const calls = Object.fromEntries(Object.entries(this.calls).filter(([, count]) => count > 0).sort(([a], [b]) => a.localeCompare(b)));
		const requests = this.cli === "claude" || this.main.length > 0 ? this.main.length : null;
		const compactions = this.cli === "claude" || this.compactKeys.size > 0 ? this.compactKeys.size : null;
		const costUsd = account?.costUsd ?? null;
		const costOrigin = account?.costOrigin ?? null;
		const wallMs = measured(options.wallMs) ?? null;
		return {
			requests,
			start,
			peakContext,
			lastContext,
			compactions,
			model: this.model,
			contextWindow: this.contextWindow,
			account,
			models: accumulated ? null : this.models,
			everyone: accumulated || cut ? null : everyoneOf(this.cli, this.models, this.sub.length > 0, costUsd),
			costUsd,
			costOrigin,
			numTurns: this.numTurns,
			apiDurationMs: this.apiDurationMs,
			wallMs,
			calls,
			waiting: this.waiting(),
			subagentRequests: this.cli === "claude" ? this.sub.length : null,
			subagentTokens,
			subagentsInResult,
			partial: !this.terminalSeen || cut !== null,
			resumed: typeof options.resumed === "boolean" ? options.resumed : null,
			times: this.timesOf(wallMs),
			...(accumulated ? { accumulated: true } : {}),
			...(sessionCost !== null && this.models ? { session: { costUsd: sessionCost, models: this.models } } : {}),
		};
	}

	/** Union of the given closed intervals; zero when there are none. */
	private unionMs(intervals: readonly { readonly start: number; readonly end: number }[]): number {
		if (intervals.length === 0) return 0;
		const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
		let total = 0;
		let start = sorted[0]!.start;
		let end = sorted[0]!.end;
		for (let index = 1; index < sorted.length; index++) {
			const next = sorted[index]!;
			if (next.start <= end) {
				if (next.end > end) end = next.end;
			} else {
				total += end - start;
				start = next.start;
				end = next.end;
			}
		}
		return total + (end - start);
	}

	private timesOf(wallMs: number | null): TurnUsageTimes {
		if (!this.timed) return { toolsMs: null, waitingMs: null, modelMs: null, subagentsMs: null, subagentsUnionMs: null };
		const endAt = this.lastAtMs;
		const intervals = (filter: (call: TimedCall) => boolean): { readonly start: number; readonly end: number }[] => {
			const found: { readonly start: number; readonly end: number }[] = [];
			for (const call of this.timedCalls) {
				if (!filter(call)) continue;
				const start = call.startMs;
				const end = call.endMs ?? endAt;
				if (start === null || end === null || end < start) continue;
				found.push({ start, end });
			}
			return found;
		};
		const all = intervals(() => true);
		const waiting = intervals((call) => call.blocking);
		const toolsMs = this.unionMs(all);
		const waitingMs = this.unionMs(waiting);
		const modelMs = wallMs === null ? null : Math.max(0, wallMs - toolsMs);
		let subagentsMs: number | null = null;
		let subagentsUnionMs: number | null = null;
		if (this.cli === "claude") {
			const subs = intervals((call) => call.subagent);
			subagentsMs = subs.reduce((sum, interval) => sum + (interval.end - interval.start), 0);
			subagentsUnionMs = this.unionMs(subs);
		}
		return { toolsMs, waitingMs, modelMs, subagentsMs, subagentsUnionMs };
	}

	private waiting(): TurnUsageWaiting | null {
		if (this.main.length === 0) return null;
		let requests = 0;
		const newInput: (number | null)[] = [];
		const cacheRead: (number | null)[] = [];
		const cacheWrite: (number | null)[] = [];
		const output: (number | null)[] = [];
		for (const entry of this.main) {
			if (entry.calls.length === 0 || !entry.calls.every((call) => call.waitEligible)) continue;
			requests += 1;
			if (entry.account) {
				newInput.push(entry.account.newInput);
				cacheRead.push(entry.account.cacheRead);
				cacheWrite.push(entry.account.cacheWrite);
				output.push(accountOutput(entry.account));
			}
		}
		if (requests === 0) return { requests: 0, newInput: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		return {
			requests,
			newInput: sumKnown(newInput),
			cacheRead: sumKnown(cacheRead),
			cacheWrite: sumKnown(cacheWrite),
			output: sumKnown(output),
		};
	}
}

/** The breakdown by model added up, only when somebody besides the main agent worked. */
function everyoneOf(cli: string, byModel: Readonly<Record<string, TurnModelUsage>> | null, subagents: boolean, costUsd: number | null): TokenAccount | null {
	const models = Object.values(byModel ?? {});
	if (models.length < 2 && !subagents) return null;
	const inputTokens = sumKnown(models.map((model) => model.newInput));
	const outputTokens = sumKnown(models.map((model) => model.output));
	if (inputTokens === null && outputTokens === null) return null;
	return tokenAccount(cli, {
		harness: cli,
		tokens: {
			inputTokens,
			outputTokens,
			reasoningTokens: null,
			cacheReadTokens: sumKnown(models.map((model) => model.cacheRead)),
			cacheWriteTokens: sumKnown(models.map((model) => model.cacheWrite)),
			totalTokens: null,
		},
		reportedCostUsd: costUsd,
		captured: true,
		incomplete: false,
	});
}

/** Adding prices leaves tails such as 5.119200000000003. */
const usd = (value: number): number => Math.round(value * 1e9) / 1e9;

/**
 * The figures of one turn of a resumed session, from its total and the one that the turn before it gave: what each model spent in
 * between, native subagents and helpers included. Null when the two totals do not fit together, so nothing is known of this turn alone:
 * some figure went down, a model is not there any more, or there is less in between than what the turn itself did, which is a counter
 * that started again.
 */
export function turnOfSession(cli: string, usage: TurnUsage, earlier: TurnSessionTotal): TurnUsage | null {
	const { session, ...own } = usage;
	if (!session || !usage.account) return null;
	if (Object.keys(earlier.models).some((id) => !session.models[id])) return null;
	const models: Record<string, TurnModelUsage> = {};
	for (const [id, now] of Object.entries(session.models)) {
		const before = earlier.models[id];
		const since = (key: keyof TurnModelUsage): number | null => {
			const [last, first] = [now[key], before ? before[key] : 0];
			return last === null || first === null ? null : usd(last - first);
		};
		const spent: TurnModelUsage = { newInput: since("newInput"), cacheRead: since("cacheRead"), cacheWrite: since("cacheWrite"), output: since("output"), costUsd: since("costUsd") };
		if (Object.values(spent).some((value) => value !== null && value < 0)) return null;
		// One that only worked in earlier turns has no part in this one.
		if (Object.values(spent).some((value) => value !== 0)) models[id] = spent;
	}
	const costUsd = usd(session.costUsd - earlier.costUsd);
	const output = sumKnown(Object.values(models).map((model) => model.output));
	if (costUsd < 0 || output === null || output < (accountOutput(usage.account) ?? 0)) return null;
	const account: TokenAccount = { ...usage.account, costUsd, costOrigin: cli };
	return { ...own, account, models, everyone: everyoneOf(cli, models, (usage.subagentRequests ?? 0) > 0, costUsd), costUsd, costOrigin: cli, accumulated: false };
}

/** Convenience for tests and the lab: reads a whole stream at once. */
export function readTurnUsage(cli: string, lines: readonly string[], options: TurnUsageOptions = {}): TurnUsage {
	const reader = new TurnUsageReader(cli);
	for (const line of lines) reader.read(line);
	return reader.finish(options);
}

/** True when the reader saw anything worth recording on a reply. */
export function hasTurnUsage(usage: TurnUsage): boolean {
	return (
		(usage.requests !== null && usage.requests > 0) ||
		Object.keys(usage.calls).length > 0 ||
		usage.account !== null ||
		usage.start !== null ||
		usage.peakContext !== null ||
		usage.lastContext !== null ||
		usage.waiting !== null ||
		(usage.subagentRequests !== null && usage.subagentRequests > 0) ||
		usage.subagentTokens !== null ||
		usage.numTurns !== null ||
		usage.model !== null ||
		usage.apiDurationMs !== null ||
		(usage.compactions !== null && usage.compactions > 0)
	);
}

export interface PodaTurnTotals {
	readonly found: boolean;
	readonly turns: number;
	readonly runs: number;
	readonly newInput: number | null;
	readonly inputTotal: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly outputVisible: number | null;
	readonly reasoning: number | null;
	readonly costUsd: number | null;
	readonly runsWithoutCost: number;
	readonly runsWithoutAccounting: number;
	/** Wall time of the orchestrator's turn, when the turn record has it. */
	readonly wallMs: number | null;
	/** Sum of the wall durations reported by the agents of that turn (known ones only). */
	readonly agentsMs: number | null;
	/** Union of the agents' [start, end] intervals of that turn (old records use `at - durationMs` as start). */
	readonly agentsUnionMs: number | null;
	/** `agentsMs - agentsUnionMs`: time not lost by running agents in parallel. */
	readonly parallelSavedMs: number | null;
	readonly waiting: TurnUsageWaiting | null;
	readonly calls: Readonly<Record<string, number>>;
	readonly partial: boolean | null;
}

/** A run recorded twice (same non-null runId) counts once, keeping the last record. */
function uniqueRuns(records: readonly PodaDelegationRecord[]): PodaDelegationRecord[] {
	const last = new Map<string, number>();
	records.forEach((record, index) => {
		if (record.runId) last.set(record.runId, index);
	});
	return records.filter((record, index) => !record.runId || last.get(record.runId) === index);
}

function unionLength(intervals: readonly { readonly start: number; readonly end: number }[]): number {
	if (intervals.length === 0) return 0;
	const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
	let total = 0;
	let start = sorted[0]!.start;
	let end = sorted[0]!.end;
	for (let index = 1; index < sorted.length; index++) {
		const next = sorted[index]!;
		if (next.start <= end) {
			if (next.end > end) end = next.end;
		} else {
			total += end - start;
			start = next.start;
			end = next.end;
		}
	}
	return total + (end - start);
}

/**
 * Whether the totals by model of a turn are those of its whole session. Claude Code gives them so when it resumes one, unless what
 * was spent before was taken off (`accumulated: false`); records from before PODA knew it kept them as if they were of the turn.
 */
export function ofWholeSession(cli: string, usage: TurnUsage, resumed: boolean): boolean {
	return cli === "claude" && (usage.accumulated ?? resumed);
}

/**
 * Orchestrator plus its agents of one turn: token categories, reported API cost (and how many runs lack it),
 * wall time and waiting. Unknown values stay null and are counted apart, never turned into zero.
 * Real elapsed time, orchestrator waiting and accumulated agent time are different views and never added together.
 */
export function turnTotals(history: readonly PodaDelegationRecord[], parent: string): PodaTurnTotals {
	const turnRecords = history.filter((record) => record.kind === "turn" && record.parent === parent);
	const turn = turnRecords[turnRecords.length - 1]?.turn ?? null;
	const runs = uniqueRuns(history.filter((record) => record.kind === "run" && record.parent === parent));
	const accounts: TokenAccount[] = [];
	const whole = turn?.usage ? ofWholeSession(turn.cli, turn.usage, turn.resumed) : false;
	const own = whole ? (turn!.usage!.account ? { ...turn!.usage!.account, costUsd: null, costOrigin: null } : null) : (turn?.usage?.everyone ?? turn?.usage?.account ?? null);
	if (own) accounts.push(own);
	let runsWithoutAccounting = 0;
	let runsWithoutCost = 0;
	let costUsd: number | null = null;
	const addCost = (value: number | null): void => {
		if (value !== null) costUsd = (costUsd ?? 0) + value;
	};
	// Orchestrator and agents are different work: each cost is added once, and `own` already picks account or everyone.
	if (own) addCost(own.costUsd);
	let agentsMs: number | null = null;
	const agentIntervals: { readonly start: number; readonly end: number }[] = [];
	for (const run of runs) {
		let hasCost = false;
		if (run.accounting) {
			accounts.push(run.accounting);
			if (run.accounting.costUsd !== null) {
				addCost(run.accounting.costUsd);
				hasCost = true;
			}
		} else {
			runsWithoutAccounting += 1;
		}
		if (!hasCost) runsWithoutCost += 1;
		if (typeof run.durationMs === "number" && Number.isFinite(run.durationMs) && run.durationMs >= 0) {
			agentsMs = (agentsMs ?? 0) + run.durationMs;
			let start: number | null = null;
			if (typeof run.startedAt === "string") {
				const parsed = Date.parse(run.startedAt);
				if (Number.isFinite(parsed)) start = parsed;
			}
			if (start === null) {
				const at = Date.parse(run.at);
				if (Number.isFinite(at)) start = at - run.durationMs;
			}
			if (start !== null) agentIntervals.push({ start, end: start + run.durationMs });
		}
	}
	const agentsUnionMs = agentIntervals.length > 0 ? unionLength(agentIntervals) : null;
	const parallelSavedMs = agentsMs !== null && agentsUnionMs !== null ? agentsMs - agentsUnionMs : null;
	const sum = (pick: (account: TokenAccount) => number | null): number | null => sumKnown(accounts.map(pick));
	return {
		found: turn !== null || runs.length > 0,
		turns: turnRecords.length,
		runs: runs.length,
		newInput: sum((account) => account.newInput),
		inputTotal: sum((account) => account.inputTotal),
		cacheRead: sum((account) => account.cacheRead),
		cacheWrite: sum((account) => account.cacheWrite),
		outputVisible: sum((account) => account.outputVisible),
		reasoning: sum((account) => account.reasoning),
		costUsd,
		runsWithoutCost,
		runsWithoutAccounting,
		wallMs: turn?.usage?.wallMs ?? null,
		agentsMs,
		agentsUnionMs,
		parallelSavedMs,
		waiting: turn?.usage?.waiting ?? null,
		calls: turn?.usage?.calls ?? {},
		partial: turn?.usage?.partial ?? null,
	};
}

export interface PodaAgentRow {
	readonly runId: string | null;
	/** Slot the orchestrator asked for. */
	readonly slot: string | null;
	readonly ranSlot: string | null;
	readonly cli: string | null;
	readonly model: string | null;
	readonly startedAt: string | null;
	readonly durationMs: number | null;
	readonly newInput: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly output: number | null;
	readonly costUsd: number | null;
	readonly costKnown: boolean;
	readonly outcome: PodaRunOutcome;
	readonly stoppedBy: PodaStoppedBy | null;
	/** Calls to native subagents whose spend the CLI did not report; null when not marked. */
	readonly unreported: number | null;
}

/** One row per run of a turn, pure view over the record; unknown values stay null. */
export function agentRows(history: readonly PodaDelegationRecord[], parent: string): PodaAgentRow[] {
	return uniqueRuns(history.filter((record) => record.kind === "run" && record.parent === parent)).map((record) => {
		const account = record.accounting ?? null;
		const tokens = record.tokens ?? null;
		const output = account ? accountOutput(account) : typeof tokens?.output === "number" && Number.isFinite(tokens.output) ? tokens.output : null;
		return {
			runId: record.runId ?? null,
			slot: record.slot ?? null,
			ranSlot: record.ranSlot ?? record.slot ?? null,
			cli: record.harness ?? null,
			model: record.model ?? null,
			startedAt: record.startedAt ?? null,
			durationMs: typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0 ? record.durationMs : null,
			newInput: account ? account.newInput : null,
			cacheRead: account ? account.cacheRead : null,
			cacheWrite: account ? account.cacheWrite : null,
			output,
			costUsd: account ? account.costUsd : null,
			costKnown: account ? account.costUsd !== null : false,
			outcome: outcomeOf(record),
			stoppedBy: record.stoppedBy ?? null,
			unreported: typeof record.unreported === "number" && Number.isFinite(record.unreported) && record.unreported >= 0 ? record.unreported : null,
		};
	});
}

export interface PodaWorkSplit {
	/** Direct work of the orchestrator: edits, undos, tests, armario/mochila uses and looks. */
	readonly direct: number;
	/** Of `direct`, how many were looks (`idu_do` look). */
	readonly looks: number;
	readonly avoidedByMemory: number;
	readonly avoidedByRepeat: number;
	/** Held recalls followed in the same turn by a run with the same needHash: they did not avoid an agent. */
	readonly recallNotEnough: number;
	readonly delegated: number;
	readonly notStarted: number;
}

const DIRECT_WORK = new Set(["edit", "undo", "test", "armario", "add", "remove"]);

/** Who did the work of a turn (or of the whole history passed when `parent` is null). Pure. */
export function workSplit(history: readonly PodaDelegationRecord[], parent: string | null, calls: Readonly<Record<string, number>> | null = null): PodaWorkSplit {
	const scoped = parent === null ? history : history.filter((record) => record.parent === parent);
	const looks = Math.max(0, Math.floor(typeof calls?.["idu_do:look"] === "number" && Number.isFinite(calls["idu_do:look"]) ? calls["idu_do:look"] : 0));
	let directActions = 0;
	let avoidedByMemory = 0;
	let avoidedByRepeat = 0;
	let recallNotEnough = 0;
	for (let index = 0; index < scoped.length; index++) {
		const record = scoped[index]!;
		if (record.kind === "direct" && typeof record.direct === "string" && DIRECT_WORK.has(record.direct)) directActions += 1;
		if (record.kind !== "held") continue;
		if (record.labels.includes("repeat")) avoidedByRepeat += 1;
		if (record.labels.includes("recall")) {
			const followed = scoped.slice(index + 1).some((later) => later.kind === "run" && later.parent === record.parent && later.needHash === record.needHash);
			if (followed) recallNotEnough += 1;
			else avoidedByMemory += 1;
		}
	}
	let delegated = 0;
	let notStarted = 0;
	for (const run of uniqueRuns(scoped.filter((record) => record.kind === "run"))) {
		if (outcomeOf(run) === "not_started") notStarted += 1;
		else delegated += 1;
	}
	return { direct: directActions + looks, looks, avoidedByMemory, avoidedByRepeat, recallNotEnough, delegated, notStarted };
}
