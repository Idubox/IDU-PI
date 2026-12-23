/**
 * One accounting of what a harness reported, shared by the screen, the history and the orchestrator.
 *
 * Harnesses report the same things differently: Claude, OpenCode, Pi and gentle-shell give cache apart from input;
 * Codex and Command Code count cache inside input; OpenCode gives reasoning apart while Codex and Pi count it inside
 * output. Every category here is either the reported number or null: a missing number is never turned into zero.
 */
import { canonicalHarnessName } from "../../session-policy.js";
import type { ReasoningAccountingMode, UsageReport } from "../../types.js";

/** Bumps only when the categories change meaning: old records are not compared with new ones. */
export const TOKEN_ACCOUNTING_VERSION = 1 as const;
/** Same categories, but the run's native subagents and helper models are in: a Claude run read from its whole log. */
export const TOKEN_ACCOUNTING_WITH_SUBAGENTS = 2 as const;

export type CacheAccountingMode = "separate" | "inclusive" | "unknown";
export type VisibleReasoningMode = "separate" | "inclusive" | "unknown";

export interface TokenAccount {
	readonly version: typeof TOKEN_ACCOUNTING_VERSION | typeof TOKEN_ACCOUNTING_WITH_SUBAGENTS;
	readonly harness: string;
	/** Input that is not a cache read; null when an inclusive cache made it unknown. */
	readonly newInput: number | null;
	/** Total input the CLI reported (for inclusive cache it already contains the cache read). */
	readonly inputTotal: number | null;
	readonly cacheRead: number | null;
	readonly cacheWrite: number | null;
	/** How much of `cacheWrite` is kept one hour, which costs more; absent when the CLI does not say. */
	readonly cacheWrite1h?: number;
	/** Output the user can see; reasoning is apart from it when separate, already inside it when inclusive. */
	readonly outputVisible: number | null;
	readonly reasoning: number | null;
	readonly costUsd: number | null;
	/** Which CLI reported the cost; null when none did. */
	readonly costOrigin: string | null;
	readonly cacheAccounting: CacheAccountingMode;
	readonly reasoningAccounting: VisibleReasoningMode;
}

const SEPARATE_CACHE = new Set(["claude", "opencode", "pi", "gentle-shell"]);
const INCLUSIVE_CACHE = new Set(["codex", "commandcode"]);
const SEPARATE_REASONING = new Set(["opencode"]);
const INCLUSIVE_REASONING = new Set(["claude", "codex", "pi", "gentle-shell"]);

const finite = (value: number | null | undefined): number | null =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function cacheModeOf(harness: string, input: number | null, cacheRead: number | null): CacheAccountingMode {
	// A cache larger than the input can only be apart, whatever the CLI usually does.
	if (input !== null && cacheRead !== null && cacheRead > input) return "separate";
	if (SEPARATE_CACHE.has(harness)) return "separate";
	if (INCLUSIVE_CACHE.has(harness)) return "inclusive";
	return "unknown";
}

function reasoningModeOf(harness: string, declared: ReasoningAccountingMode | undefined): VisibleReasoningMode {
	if (declared === "additive_disjoint") return "separate";
	if (declared === "inclusive_in_output") return "inclusive";
	if (SEPARATE_REASONING.has(harness)) return "separate";
	if (INCLUSIVE_REASONING.has(harness)) return "inclusive";
	return "unknown";
}

/** Disjoint categories from one report, or null when the CLI said nothing at all. */
export function tokenAccount(harness: string, usage: UsageReport | undefined): TokenAccount | null {
	if (!usage?.captured) return null;
	const name = canonicalHarnessName(harness.trim().toLowerCase() || (usage.harness ?? "").trim().toLowerCase());
	const t = usage.tokens;
	const input = finite(t.inputTokens);
	const cacheRead = finite(t.cacheReadTokens);
	const cacheWrite = finite(t.cacheWriteTokens);
	const outputRaw = finite(t.outputTokens);
	const reasoning = finite(t.reasoningTokens);
	const costUsd = typeof usage.reportedCostUsd === "number" && Number.isFinite(usage.reportedCostUsd) && usage.reportedCostUsd >= 0 ? usage.reportedCostUsd : null;

	if (input === null && cacheRead === null && cacheWrite === null && outputRaw === null && reasoning === null && costUsd === null) return null;

	const cacheAccounting = cacheModeOf(name, input, cacheRead);
	// Unknown cache semantics are not subtracted: the CLI may already include the cache in input.
	// With an inclusive cache, a missing cache read leaves the new input unknown; the reported total stays apart.
	const newInput = cacheAccounting === "inclusive" ? (input !== null && cacheRead !== null ? Math.max(0, input - cacheRead) : null) : input;

	const reasoningAccounting = reasoningModeOf(name, usage.reasoningAccountingMode);
	let outputVisible = outputRaw;
	if (reasoningAccounting === "inclusive" && outputRaw !== null && reasoning !== null) {
		outputVisible = Math.max(0, outputRaw - reasoning);
	}

	return {
		version: TOKEN_ACCOUNTING_VERSION,
		harness: name,
		newInput,
		inputTotal: input,
		cacheRead,
		cacheWrite,
		outputVisible,
		reasoning,
		costUsd,
		costOrigin: costUsd === null ? null : name || "cli",
		cacheAccounting,
		reasoningAccounting,
	};
}

/** What was spent between two totals of the same conversation; null when they do not fit together. A figure missing in one stays unknown. */
export function accountSince(total: TokenAccount, earlier: TokenAccount): TokenAccount | null {
	const since = (now: number | null, before: number | null): number | null => (now === null || before === null ? null : now - before);
	const own = {
		newInput: since(total.newInput, earlier.newInput),
		inputTotal: since(total.inputTotal, earlier.inputTotal),
		cacheRead: since(total.cacheRead, earlier.cacheRead),
		cacheWrite: since(total.cacheWrite, earlier.cacheWrite),
		outputVisible: since(total.outputVisible, earlier.outputVisible),
		reasoning: since(total.reasoning, earlier.reasoning),
	};
	if (Object.values(own).some((value) => value !== null && value < 0)) return null;
	const { cacheWrite1h: _hour, ...rest } = total;
	return { ...rest, ...own, costUsd: null, costOrigin: null };
}

const sumOf = (values: readonly (number | null)[]): number | null => {
	const known = values.filter((value): value is number => value !== null);
	return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
};

/** All input processed: new input plus cache read and written. */
export function accountInput(account: TokenAccount): number | null {
	if (account.cacheAccounting === "inclusive" && account.inputTotal !== null) return account.inputTotal;
	return sumOf([account.newInput, account.cacheRead, account.cacheWrite]);
}

/** Output the run produced, with reasoning counted once when it is apart. */
export function accountOutput(account: TokenAccount): number | null {
	if (account.reasoningAccounting === "inclusive") return sumOf([account.outputVisible, account.reasoning]);
	if (account.reasoningAccounting === "separate") return sumOf([account.outputVisible, account.reasoning]);
	return account.outputVisible ?? account.reasoning;
}

/** Work that counts for usual spend and overconsumption: new input, cache written and output (reasoning included). */
export function accountWork(account: TokenAccount): number | null {
	return sumOf([account.newInput, account.cacheWrite, accountOutput(account)]);
}

/** Brief rendering: `48 new, 4.0M cache read, 232k cache write, 70k out, ~$4.06 API`. */
export function formatTokenAccount(account: TokenAccount): string {
	const fmt = (value: number): string => {
		if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
		if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
		return String(Math.round(value));
	};
	const parts: string[] = [];
	if (account.newInput !== null) parts.push(`${fmt(account.newInput)} new`);
	else if (account.inputTotal !== null) parts.push(`${fmt(account.inputTotal)} input total`);
	if (account.cacheRead !== null) parts.push(`${fmt(account.cacheRead)} cache read`);
	if (account.cacheWrite !== null) parts.push(`${fmt(account.cacheWrite)} cache write`);
	const out = accountOutput(account);
	if (out !== null) parts.push(`${fmt(out)} out`);
	if (account.costUsd !== null) parts.push(`~$${account.costUsd.toFixed(2)} API`);
	return parts.join(", ");
}
