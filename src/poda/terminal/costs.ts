/**
 * What work cost, by function, model and provider. Pure view over the record: nothing is written and no model is called.
 *
 * Three figures that are never added together: the equivalent API cost (what the CLI reported, or an estimate from a price
 * list), the money that an account paid by use says it lost, and the share of a subscription that was used. What is missing is
 * unknown, never zero.
 */
import { homedir } from "node:os";
import { getIduHome } from "../../config-defaults.js";
import { loadModelsDevJson, lookupModelPrice, type ModelPrice } from "../../optimizer/plan-economics.js";
import { outcomeOf, type PodaDelegationLedger, type PodaDelegationRecord } from "./delegations.js";
import { ranSlotOf, roleOf } from "./learning.js";
import { accountUse, BALANCE, sourceOf, tasksOf, type AccountUse, type PodaSpendSource } from "./spend.js";
import { accountInput, accountOutput, tokenAccount, type TokenAccount } from "./token-accounting.js";
import { ofWholeSession, type TurnModelUsage, type TurnUsage } from "./turn-usage.js";

// ------------------------------------------------------------ prices

export interface FoundPrice {
	readonly price: ModelPrice;
	/** Whose list it is. */
	readonly list: string;
	/** False: the one who served it publishes no price, so it is that of another seller of the same model. */
	readonly own: boolean;
}

export interface PriceBook {
	find(provider: string | null, model: string): FoundPrice | null;
}

const MAKERS: readonly (readonly [RegExp, string])[] = [
	[/^claude/, "anthropic"],
	[/^(gpt|codex|o\d)/, "openai"],
	[/^gemini/, "google"],
	[/^deepseek/, "deepseek"],
	[/^mimo/, "xiaomi"],
	[/^qwen/, "alibaba"],
];

/** A model without the names of who serves it: the same one through several providers has one name. */
export function modelName(model: string): string {
	return model.trim().toLowerCase().replace(/^.*\//, "");
}

/** Where to look for a price, in order: who served it, who made it, and two sellers that publish theirs. */
function candidates(provider: string | null, model: string): { readonly profile: string; readonly list: string; readonly own: boolean }[] {
	const clean = model.trim();
	const name = modelName(clean);
	if (!name || name === "auto") return [];
	const segments = clean.toLowerCase().split("/");
	const maker = MAKERS.find(([pattern]) => pattern.test(name))?.[1] ?? (segments.length > 1 ? segments[segments.length - 2]! : null);
	// Antigravity writes the effort in the name of the model.
	const names = [...new Set([name, name.replace(/-(low|medium|high)$/, "")])];
	const found: { profile: string; list: string; own: boolean }[] = [];
	if (provider) found.push({ profile: `${provider}/${clean.toLowerCase().startsWith(`${provider}/`) ? clean.slice(provider.length + 1) : clean}`, list: provider, own: true });
	for (const id of names) {
		if (maker) found.push({ profile: `${maker}/${id}`, list: maker, own: provider === maker });
		found.push({ profile: `commandcode/${id}`, list: "commandcode", own: provider === "commandcode" });
		if (maker) found.push({ profile: `commandcode/${maker}/${id}`, list: "commandcode", own: provider === "commandcode" }, { profile: `vercel/${maker}/${id}`, list: "vercel", own: provider === "vercel" });
	}
	return found;
}

/** Price lists already on this machine; nothing is downloaded. The big one is read only for a model not asked before. */
export function priceBook(options: { readonly homeDir?: string; readonly iduHome?: string; readonly modelsDevJson?: unknown } = {}): PriceBook {
	const homeDir = options.homeDir ?? homedir();
	const iduHome = options.iduHome ?? getIduHome();
	const known = new Map<string, FoundPrice | null>();
	let json: unknown = options.modelsDevJson;
	return {
		find: (provider, model) => {
			const key = `${provider ?? ""}\0${model}`;
			const before = known.get(key);
			if (before !== undefined) return before;
			let result: FoundPrice | null = null;
			try {
				// An old list is better than one that is older still: its age matters less than having the model.
				if (json === undefined) json = loadModelsDevJson({ homeDir, iduHome, allowStale: true });
				for (const { profile, list, own } of candidates(provider, model)) {
					const price = lookupModelPrice(profile, { homeDir, iduHome, modelsDevJson: json });
					// A plan is listed at zero: that is not what its tokens are worth.
					if (!price || (price.inputPer1M === 0 && price.outputPer1M === 0)) continue;
					result = { price, list, own };
					break;
				}
			} catch {
				result = null;
			}
			known.set(key, result);
			return result;
		},
	};
}

const BOOK_MS = 10 * 60_000;
let shared: { readonly at: number; readonly find: Map<string, FoundPrice | null> } | null = null;

/** The book of this process: remembers the prices found for a while, and not the lists, which are megabytes. */
export function sharedPriceBook(now: number = Date.now()): PriceBook {
	if (!shared || now - shared.at > BOOK_MS) shared = { at: now, find: new Map() };
	const { find: known } = shared;
	let book: PriceBook | null = null;
	return {
		find: (provider, model) => {
			const key = `${provider ?? ""}\0${model}`;
			if (!known.has(key)) known.set(key, (book ??= priceBook()).find(provider, model));
			return known.get(key) ?? null;
		},
	};
}

// ------------------------------------------------------------ the price kept with a record

const rateOk = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** The price that a record kept, as the lists give it. Null for one from before that, or that cannot be read. */
function keptPrice(record: PodaDelegationRecord): FoundPrice | null {
	const { rate } = record;
	if (!rate || !rateOk(rate.in) || !rateOk(rate.out)) return null;
	return {
		price: {
			inputPer1M: rate.in,
			outputPer1M: rate.out,
			cacheReadPer1M: rateOk(rate.read) ? rate.read : null,
			...(rateOk(rate.write) ? { cacheWritePer1M: rate.write } : {}),
			...(rateOk(rate.write1h) ? { cacheWrite1hPer1M: rate.write1h } : {}),
			...(rateOk(rate.over) ? { longContextOver: rate.over } : {}),
			source: rate.source,
		},
		list: rate.list,
		own: rate.own,
	};
}

/** The record with the price that applies to it now, when its cost is an estimate. Any other goes as it is. */
export function withRate(record: PodaDelegationRecord, book: PriceBook): PodaDelegationRecord {
	if (record.rate || (!record.accounting && !record.turn?.usage)) return record;
	let used: { readonly model: string; readonly found: FoundPrice } | null = null;
	const noting: PriceBook = {
		find: (provider, model) => {
			const found = book.find(provider, model);
			if (found) used = { model, found };
			return found;
		},
	};
	if (!costParts([record], [], noting).some((part) => part.cost.kind === "estimated") || !used) return record;
	const { model, found } = used as { readonly model: string; readonly found: FoundPrice };
	const { price } = found;
	return {
		...record,
		rate: {
			source: price.source,
			list: found.list,
			own: found.own,
			model,
			at: new Date().toISOString(),
			in: price.inputPer1M,
			out: price.outputPer1M,
			read: price.cacheReadPer1M,
			...(price.cacheWritePer1M !== undefined ? { write: price.cacheWritePer1M } : {}),
			...(price.cacheWrite1hPer1M !== undefined ? { write1h: price.cacheWrite1hPer1M } : {}),
			...(price.longContextOver !== undefined ? { over: price.longContextOver } : {}),
		},
	};
}

/** A ledger that keeps with each new record the price that applied to it. Without a price the record is written all the same. */
export function pricedLedger(ledger: PodaDelegationLedger, book?: PriceBook): PodaDelegationLedger {
	return {
		...ledger,
		record: (entry) => {
			let priced = entry;
			try {
				priced = withRate(entry, book ?? sharedPriceBook());
			} catch {
				// A record without its price is better than none.
			}
			ledger.record(priced);
		},
	};
}

// ------------------------------------------------------------ the cost of one piece of work

export interface WorkCost {
	readonly usd: number | null;
	/** `reported`: the CLI said it. `estimated`: its tokens at the price of a list. */
	readonly kind: "reported" | "estimated" | "unknown";
	/** Something that also cost is not in the figure. */
	readonly atLeast?: true;
	/** For an estimate: whose price, and whether it is of another seller. */
	readonly list?: string;
	readonly reference?: true;
	/** For an estimate of a record that kept no price: it is at the one of today, not at the one it had. */
	readonly today?: true;
	readonly why?: "no_tokens" | "no_price";
}

export interface CostSubject {
	readonly provider: string | null;
	readonly model: string;
	readonly free?: boolean;
	/** The largest request, when it is known. */
	readonly peakContext?: number | null;
	/** Part of the tokens was not counted. */
	readonly incomplete?: boolean;
}

const round6 = (value: number): number => Math.round(value * 1e6) / 1e6;

/** What this work would cost by the token. A lower bound says so; what cannot be priced is unknown. */
export function workCost(account: TokenAccount | null | undefined, subject: CostSubject, book: PriceBook): WorkCost {
	if (!account) return { usd: null, kind: "unknown", why: "no_tokens" };
	const input = accountInput(account);
	const output = accountOutput(account);
	const bound = (atLeast: boolean): { atLeast?: true } => (atLeast ? { atLeast: true } : {});
	// A CLI that does not know the price of a model says zero: with tokens spent, that is not a cost.
	if (account.costUsd !== null && (account.costUsd > 0 || subject.free === true || (input ?? 0) + (output ?? 0) === 0)) return { usd: account.costUsd, kind: "reported", ...bound(subject.incomplete === true) };
	if (account.newInput === null || output === null) return { usd: null, kind: "unknown", why: "no_tokens" };
	const found = book.find(subject.provider, subject.model);
	if (!found) return { usd: null, kind: "unknown", why: "no_price" };
	const { price } = found;
	let atLeast = subject.incomplete === true;
	let usd = account.newInput * price.inputPer1M + output * price.outputPer1M;

	if (account.cacheRead === null) atLeast = true;
	else if (account.cacheRead > 0) {
		if (price.cacheReadPer1M === null) atLeast = true;
		else usd += account.cacheRead * price.cacheReadPer1M;
	}

	// Without a price of its own, a written token is one more of input. With an inclusive cache it is already in the input.
	const writeRate = price.cacheWritePer1M ?? price.inputPer1M;
	const longRate = price.cacheWrite1hPer1M ?? writeRate;
	const counted = account.cacheAccounting === "inclusive" ? price.inputPer1M : 0;
	if (account.cacheWrite === null) atLeast ||= writeRate > price.inputPer1M && account.newInput > 0;
	else if (account.cacheWrite > 0) {
		const long = Math.min(account.cacheWrite1h ?? 0, account.cacheWrite);
		usd += (account.cacheWrite - long) * (writeRate - counted) + long * (longRate - counted);
		if (account.cacheWrite1h === undefined && longRate > writeRate) atLeast = true;
	}

	// A long request costs more, and only its total is known here.
	if (price.longContextOver !== undefined && (subject.peakContext ?? input ?? 0) > price.longContextOver) atLeast = true;
	return { usd: round6(usd / 1e6), kind: "estimated", ...bound(atLeast), list: found.list, ...(found.own ? {} : { reference: true as const }) };
}

/** A model that worked and says zero is one whose price its CLI does not know. */
const noPrice = (usage: TurnModelUsage, free: boolean): boolean => !free && usage.costUsd === 0 && [usage.newInput, usage.cacheRead, usage.cacheWrite, usage.output].some((value) => (value ?? 0) > 0);

/** The tokens of a turn, native subagents included when its CLI counts them. A cost that is of the whole session is left out: it is not of the turn. */
export function turnAccount(turn: { readonly cli: string; readonly resumed: boolean; readonly usage: TurnUsage | null }): TokenAccount | null {
	const { usage } = turn;
	if (!usage) return null;
	if (!ofWholeSession(turn.cli, usage, turn.resumed)) return usage.everyone ?? usage.account;
	return usage.account ? { ...usage.account, costUsd: null, costOrigin: null } : null;
}

/** What the orchestrator itself spent in a turn, native subagents included when its CLI counts them. */
export function turnCost(turn: { readonly cli: string; readonly model: string; readonly resumed: boolean; readonly usage: TurnUsage | null }, source: PodaSpendSource | null, book: PriceBook): WorkCost {
	const { usage } = turn;
	if (!usage) return { usd: null, kind: "unknown", why: "no_tokens" };
	const session = ofWholeSession(turn.cli, usage, turn.resumed);
	return workCost(turnAccount(turn), {
		provider: source?.provider ?? null,
		model: usage.model ?? turn.model,
		free: source?.free === true,
		peakContext: usage.peakContext,
		// Without the breakdown by model, what the native subagents spent is missing; with it, so is what a model without price did.
		incomplete: usage.partial || (session ? (usage.subagentRequests ?? 0) > 0 : Object.values(usage.models ?? {}).some((model) => noPrice(model, source?.free === true))),
	}, book);
}

// ------------------------------------------------------------ who did what

/** `other`: agents of any other role, such as consulting. `aux`: outside of the task, such as the suggestion after an answer. */
export type CostFunction = "orchestrator" | "explore" | "design" | "arch" | "work" | "audit" | "other" | "aux";
const AGENT_FUNCTIONS: ReadonlySet<string> = new Set<CostFunction>(["explore", "design", "arch", "work", "audit"]);
/** Why work counts as recovery: it did not end well, it repeats an earlier attempt, or its turn corrects or retries another. */
export type RecoveryReason = "failed" | "retry" | "correction";

export interface CostTokens {
	readonly newInput: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	readonly output: number | null;
}

/** One model in one piece of work. Every record is in exactly one function, so the parts add up to the total. */
export interface CostPart extends CostTokens {
	readonly record: PodaDelegationRecord;
	readonly fn: CostFunction;
	readonly model: string;
	readonly provider: string | null;
	readonly cost: WorkCost;
	readonly ms: number | null;
	readonly recovery: RecoveryReason | null;
}

const tokensOf = (account: TokenAccount | null): CostTokens => ({
	newInput: account?.newInput ?? null,
	cacheRead: account?.cacheRead ?? null,
	cacheWrite: account?.cacheWrite ?? null,
	output: account ? accountOutput(account) : null,
});

/** A run is known by its id and a turn by its own: written twice, the last one counts. */
export function once(records: readonly PodaDelegationRecord[]): PodaDelegationRecord[] {
	const last = new Map<string, PodaDelegationRecord>();
	records.forEach((record, index) => {
		if (record.kind !== "run" && record.kind !== "turn" && record.kind !== "aux") return;
		last.set(record.kind === "turn" && record.parent ? `turn:${record.parent}` : record.runId ? `run:${record.runId}` : `line:${index}`, record);
	});
	return [...last.values()];
}

function functionOf(record: PodaDelegationRecord): CostFunction {
	if (record.kind === "turn") return "orchestrator";
	if (record.kind === "aux") return "aux";
	const role = roleOf(ranSlotOf(record) ?? "");
	return AGENT_FUNCTIONS.has(role) ? (role as CostFunction) : "other";
}

/** The pieces of work of these records, each with its cost. `history` is where the turns that they belong to are looked up. */
export function costParts(records: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[], book: PriceBook): CostPart[] {
	const links = new Map<string, RecoveryReason>();
	for (const record of history) if (record.kind === "turn" && record.parent && record.link && record.link.kind !== "continuation") links.set(record.parent, record.link.kind);
	const parts: CostPart[] = [];
	for (const record of once(records)) {
		const fn = functionOf(record);
		const { turn } = record;
		const asked = turn?.usage?.model ?? turn?.model ?? record.model ?? "";
		const source = sourceOf(record);
		const provider = source?.provider ?? null;
		const outcome = record.kind === "run" ? outcomeOf(record) : null;
		// Nothing worked and nothing was spent.
		if (outcome === "not_started" && !record.accounting) continue;
		const lost = outcome === "failed" || outcome === "incomplete" || outcome === "stopped" || (record.kind !== "run" && (turn ? !turn.ok : record.aux === "specialist" && record.ok === false));
		const recovery: RecoveryReason | null = record.aux === "suggestion" ? null : lost ? "failed" : record.retry ? "retry" : ((record.parent && links.get(record.parent)) || null);
		const shared = { record, fn, provider, recovery };
		const kept = keptPrice(record);
		const prices: PriceBook = kept ? { find: () => kept } : book;
		const dated = (cost: WorkCost): WorkCost => (kept || cost.kind !== "estimated" ? cost : { ...cost, today: true });
		if (turn) {
			const ms = Number.isFinite(turn.wallMs) ? turn.wallMs : null;
			const models = turn.usage && !ofWholeSession(turn.cli, turn.usage, turn.resumed) ? Object.entries(turn.usage.models ?? {}) : [];
			// With helper models or native subagents, each model has its own share of the turn.
			if (models.length > 1 && models.every(([, usage]) => usage.costUsd !== null)) {
				const free = source?.free === true;
				models.forEach(([model, usage]) => {
					const partial = turn.usage!.partial;
					let cost: WorkCost = { usd: usage.costUsd, kind: "reported", ...(partial ? { atLeast: true as const } : {}) };
					if (noPrice(usage, free)) {
						const own = tokenAccount(turn.cli, { harness: turn.cli, captured: true, incomplete: partial, reportedCostUsd: null, tokens: { inputTokens: usage.newInput, outputTokens: usage.output, reasoningTokens: null, cacheReadTokens: usage.cacheRead, cacheWriteTokens: usage.cacheWrite, totalTokens: null } });
						// The price kept with the turn is that of its main model.
						cost = workCost(own, { provider, model, incomplete: partial }, book);
						if (cost.kind === "estimated") cost = { ...cost, today: true };
					}
					parts.push({ ...shared, model: modelName(model), newInput: usage.newInput, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, output: usage.output, cost, ms: model === asked ? ms : null });
				});
				continue;
			}
			parts.push({ ...shared, model: modelName(asked), ...tokensOf(turnAccount(turn)), cost: dated(turnCost(turn, source, prices)), ms });
			continue;
		}
		const account = record.accounting ?? null;
		parts.push({
			...shared,
			model: modelName(asked),
			...tokensOf(account),
			cost: dated(workCost(account, { provider, model: asked, free: source?.free === true, incomplete: (record.unreported ?? 0) > 0 }, prices)),
			ms: typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0 ? record.durationMs : null,
		});
	}
	return parts;
}

// ------------------------------------------------------------ the breakdown

export interface CostRow extends CostTokens {
	readonly key: string;
	/** Runs, turns and auxiliary calls. */
	readonly jobs: number;
	/** Equivalent API cost of what could be priced; null when nothing could. */
	readonly usd: number | null;
	/** How much of `usd` is an estimate. */
	readonly estimatedUsd: number;
	/** How much of `estimatedUsd` is at the price of today, because its record kept none. */
	readonly todayUsd: number;
	readonly atLeast: boolean;
	/** Pieces without a known cost: they are missing from `usd` and from the shares. */
	readonly unpriced: number;
	/** Time of each piece added up; pieces that worked at the same time count each. */
	readonly ms: number | null;
	/** How long the orchestrator was stopped waiting for these alone: it adds up without overlaps. Null when no record says it. */
	readonly blockedMs: number | null;
	/** Per cent of the known cost of everything. */
	readonly share: number | null;
	/** Per cent of the new input, cache written and output of everything. */
	readonly workShare: number | null;
}

export interface CostBreakdown {
	readonly total: CostRow;
	readonly byFunction: readonly CostRow[];
	readonly byModel: readonly CostRow[];
	readonly byProvider: readonly CostRow[];
	/** Part of the total, not on top of it: what went to work that failed, repeated or corrected. Each piece has one reason. */
	readonly recovery: CostRow;
	readonly recoveryByReason: readonly CostRow[];
	/** The model that orchestrated, in every function where it worked. What it did not do was left to the others. */
	readonly main: CostRow | null;
	/** Money that the accounts paid by use say they lost, by quota group. */
	readonly cash: ReadonlyMap<string, AccountUse>;
	/** What was used of each subscription or plan, by quota group and window. */
	readonly quota: ReadonlyMap<string, Readonly<Record<string, AccountUse>>>;
}

const sum = (values: readonly (number | null)[]): number | null => {
	const known = values.filter((value): value is number => value !== null);
	return known.length === 0 ? null : known.reduce((total, value) => total + value, 0);
};
const workOf = (part: CostTokens): number => (part.newInput ?? 0) + (part.cacheWrite ?? 0) + (part.output ?? 0);
const percent = (value: number, whole: number): number | null => (whole > 0 ? Math.round((value / whole) * 1000) / 10 : null);

function rowOf(key: string, parts: readonly CostPart[], all: readonly CostPart[]): CostRow {
	const usd = sum(parts.map((part) => part.cost.usd));
	const whole = sum(all.map((part) => part.cost.usd)) ?? 0;
	return {
		key,
		jobs: new Set(parts.map((part) => part.record)).size,
		newInput: sum(parts.map((part) => part.newInput)),
		cacheRead: sum(parts.map((part) => part.cacheRead)),
		cacheWrite: sum(parts.map((part) => part.cacheWrite)),
		output: sum(parts.map((part) => part.output)),
		usd: usd === null ? null : round6(usd),
		estimatedUsd: round6(sum(parts.map((part) => (part.cost.kind === "estimated" ? part.cost.usd : null))) ?? 0),
		todayUsd: round6(sum(parts.map((part) => (part.cost.today ? part.cost.usd : null))) ?? 0),
		atLeast: parts.some((part) => part.cost.atLeast === true),
		unpriced: parts.filter((part) => part.cost.usd === null).length,
		ms: sum(parts.map((part) => part.ms)),
		blockedMs: sum([...new Set(parts.map((part) => part.record))].map((record) => record.waited?.aloneMs ?? null)),
		share: usd === null ? null : percent(usd, whole),
		workShare: percent(parts.reduce((total, part) => total + workOf(part), 0), all.reduce((total, part) => total + workOf(part), 0)),
	};
}

function rowsBy(parts: readonly CostPart[], all: readonly CostPart[], keyOf: (part: CostPart) => string): CostRow[] {
	const groups = new Map<string, CostPart[]>();
	for (const part of parts) groups.set(keyOf(part), [...(groups.get(keyOf(part)) ?? []), part]);
	return [...groups].map(([key, group]) => rowOf(key, group, all)).sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1) || b.jobs - a.jobs || a.key.localeCompare(b.key));
}

/** The breakdown of some records, such as those of a task. `history` holds what else worked, to tell shared quota apart. */
export function costBreakdown(records: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[], book: PriceBook = sharedPriceBook()): CostBreakdown {
	const parts = costParts(records, history, book);
	const rows = (keyOf: (part: CostPart) => string): CostRow[] => rowsBy(parts, parts, keyOf);
	const recovered = parts.filter((part) => part.recovery !== null);
	const byModel = rows((part) => part.model || "?");
	const orchestrated = rowsBy(parts.filter((part) => part.fn === "orchestrator"), parts, (part) => part.model || "?")[0];
	const cash = new Map<string, AccountUse>();
	const quota = new Map<string, Readonly<Record<string, AccountUse>>>();
	for (const [group, uses] of accountUse(records, history)) {
		const { [BALANCE]: balance, ...windows } = uses;
		if (balance?.unit === "usd") cash.set(group, balance);
		const rest = balance && balance.unit !== "usd" ? uses : windows;
		if (Object.keys(rest).length > 0) quota.set(group, rest);
	}
	return {
		total: rowOf("total", parts, parts),
		byFunction: rows((part) => part.fn),
		byModel,
		byProvider: rows((part) => part.provider ?? "?"),
		recovery: rowOf("recovery", recovered, parts),
		recoveryByReason: rowsBy(recovered, parts, (part) => part.recovery!),
		main: orchestrated ? (byModel.find((row) => row.key === orchestrated.key) ?? null) : null,
		cash,
		quota,
	};
}

/** Every record of a task: its turns, and what was asked in them. */
export function recordsOfTask(history: readonly PodaDelegationRecord[], task: string): PodaDelegationRecord[] {
	const tasks = tasksOf(history);
	return history.filter((record) => record.parent !== null && (tasks.get(record.parent) ?? record.parent) === task);
}
