/**
 * Who pays for what a model did, and what its account had left before and after.
 *
 * Two halves. The first takes the facts while the work goes on: the provider, an opaque account id, the group that shares one
 * quota, and readings over free HTTPS, never a model call. The second reads the record and says what a difference between two
 * readings proves. The record keeps the readings, not the conclusion: that another screen used the same account at the same
 * time is only known later.
 */
import { createHash } from "node:crypto";
import { getIduHome } from "../../config-defaults.js";
import { classifyModelDataPolicy } from "../../data-tiers.js";
import { canonicalProviderId, hasUsageReader, readProviderQuotaReadings, type ProviderQuotaReading } from "../../provider-quota.js";
import { resolveAccountKey } from "../../remediations.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { quotaSource } from "../../slot-availability.js";
import type { QuotaSnapshot } from "../../types.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { limitAccountOf, quotaReadingOf, readAccountQuota, RESET_TOLERANCE_MS, SAMPLE_MAX_AGE_MS, type PodaQuotaReading, type QuotaReaderDeps } from "./limits.js";

/** `subscription` and `plan` are paid by the period, `api` by use. Null: nobody said it. */
export type PodaBilling = "plan" | "api" | "subscription";

export interface PodaSpendSource {
	/** Who serves the model and charges for it. Null when neither the profile nor the CLI says it. */
	readonly provider: string | null;
	/** Tells accounts apart on this machine and says nothing of whose they are. Another login in the same CLI keeps the same id. */
	readonly account: string;
	/** Everything with the same group spends the same quota, whatever CLI or agent it comes from. */
	readonly group: string;
	readonly billing: PodaBilling | null;
	/** The model is a free one, by its name or its listed price. */
	readonly free?: true;
}

/** How these charge does not depend on the login. For the rest, only a reading of the account says it. */
const KNOWN_BILLING: Readonly<Record<string, PodaBilling>> = {
	commandcode: "plan",
	"opencode-go": "subscription",
	"kimi-coding": "subscription",
	"zai-coding": "subscription",
	"minimax-coding-plan": "subscription",
	vercel: "api",
	openrouter: "api",
};

/** idu-pi names the account of these keys as the one their CLI measures. */
const GROUP_OF_KEY: Readonly<Record<string, string>> = { "anthropic:claude-subscription": "claude", "openai:default": "codex", "commandcode:plan": "commandcode" };
/** CLIs whose models are named `provider/model`. */
const NAMES_PROVIDER = new Set(["pi", "gentle-shell"]);

export interface SpendProfile {
	readonly harness: string;
	readonly provider?: string;
	readonly model?: string;
}

/** Who pays for a run of this profile. Null without a CLI. Never throws. */
export function spendSource(profile: SpendProfile, billing: PodaBilling | null = null): PodaSpendSource | null {
	if (!profile.harness?.trim()) return null;
	try {
		const harness = canonicalHarnessName(profile.harness);
		const model = (profile.model ?? "").trim();
		const stated = profile.provider?.trim() || (NAMES_PROVIDER.has(harness) && model.includes("/") ? model.slice(0, model.indexOf("/")) : "");
		const full = { harness, model, ...(stated ? { provider: stated } : {}) };
		const key = resolveAccountKey(full);
		const owner = key.slice(0, key.indexOf(":")).replace(/^opencode\//, "");
		const measured = quotaSource(full);
		// Without a provider anywhere, idu-pi names the account after the CLI: that is not a provider.
		const known = measured !== null || stated !== "" || owner !== harness || model.toLowerCase().startsWith(`${owner}/`);
		const group = measured === "antigravity" ? key : (GROUP_OF_KEY[key] ?? canonicalProviderId(owner));
		const policy = classifyModelDataPolicy(full);
		return {
			provider: known ? canonicalProviderId(owner) : null,
			// Two meters of Antigravity are one account.
			account: `acc-${createHash("sha256").update(`poda-account\0${getIduHome()}\0${measured === "antigravity" ? "antigravity" : key}`).digest("hex").slice(0, 10)}`,
			group,
			billing: billing ?? KNOWN_BILLING[group] ?? null,
			...(policy === "open" || policy === "free-private" ? { free: true as const } : {}),
		};
	} catch {
		return null;
	}
}

// ------------------------------------------------------------ readings

export interface PodaAccountReading {
	readonly reading: PodaQuotaReading | null;
	/** The whole reading, for the accounts that `/limite` measures. */
	readonly snapshot: QuotaSnapshot | null;
	readonly billing: PodaBilling | null;
}

export function accountReadingOf(snapshot: QuotaSnapshot | null | undefined, group: string): PodaAccountReading {
	const meter = group.includes(":") ? group.slice(group.indexOf(":") + 1) : undefined;
	return { reading: quotaReadingOf(snapshot, meter), snapshot: snapshot ?? null, billing: snapshot && !snapshot.unknownReason ? snapshot.billingModel : null };
}

/** A provider's reading as the record keeps it: percentages, renewals and balance, never the key or its label. */
export function providerReadingOf(raw: ProviderQuotaReading | null | undefined): PodaQuotaReading | null {
	if (!raw || raw.unknownReason || !Number.isFinite(Date.parse(raw.capturedAt))) return null;
	const known = raw.windows.filter((window) => typeof window.remainingPercent === "number" && Number.isFinite(window.remainingPercent));
	const resets = known.filter((window) => window.resetsAt !== null);
	const balance = raw.balance && (raw.balance.remaining !== null || raw.balance.used !== null) ? { unit: raw.balance.unit, remaining: raw.balance.remaining, used: raw.balance.used } : null;
	if (known.length === 0 && !balance) return null;
	return {
		at: raw.capturedAt,
		windows: Object.fromEntries(known.map((window) => [window.id, window.remainingPercent])),
		...(resets.length > 0 ? { resets: Object.fromEntries(resets.map((window) => [window.id, window.resetsAt!])) } : {}),
		...(balance ? { balance } : {}),
	};
}

/** Whether asking this account what it has left is free. Antigravity answers only through a model, so it is never asked. */
export function freeToRead(group: string): boolean {
	const account = limitAccountOf(group.split(":")[0]!);
	return account !== null ? account !== "antigravity" : hasUsageReader(group);
}

/** What an account has left now, over free HTTPS; for Antigravity, its last known reading. Never a model call, never throws. */
export async function readSpendQuota(group: string, deps: QuotaReaderDeps = {}): Promise<PodaAccountReading | null> {
	const account = limitAccountOf(group.split(":")[0]!);
	if (account) {
		const snapshot = await readAccountQuota(account, true, deps);
		return snapshot ? accountReadingOf(snapshot, group) : null;
	}
	if (!hasUsageReader(group)) return null;
	const now = deps.now?.() ?? Date.now();
	try {
		// Unit tests never read the user's keys.
		const raw = deps.readProvider ? await deps.readProvider(group, now) : process.env.NODE_TEST_CONTEXT ? null : ((await readProviderQuotaReadings({ only: group, now }))[0] ?? null);
		const reading = providerReadingOf(raw);
		return reading ? { reading, snapshot: null, billing: raw?.billingModel ?? null } : null;
	} catch {
		return null;
	}
}

// ------------------------------------------------------------ what a difference proves

/**
 * `observed`: the account went down that much and PODA had nothing else on it. `shared`: other work of PODA used it at the same
 * time, so the figure is of the account and of nobody alone. `estimated`: the first reading was old, so it may hold earlier use.
 * `below`: it did not move, which only says that it was less than `step`. `unknown`: nothing can be said. What the user does with
 * the same account outside PODA cannot be seen in any of them.
 */
export type QuotaUseKind = "observed" | "estimated" | "shared" | "below" | "unknown";

export interface QuotaUse {
	readonly kind: QuotaUseKind;
	/** Percentage points, dollars or credits. Null, never zero, when `below` or `unknown`. */
	readonly amount: number | null;
	readonly unit: "percent" | "usd" | "credits";
	/** The smallest change that the readings show. */
	readonly step: number;
	readonly why?: "no_reading" | "renewed" | "went_up";
}

export const BALANCE = "balance";
const WORK_KINDS: ReadonlySet<string> = new Set(["run", "turn", "aux"]);

type Step = { readonly amount: number | null; readonly unit: QuotaUse["unit"]; readonly step: number; readonly why?: QuotaUse["why"] };

/** How much one window, or the balance, went down between two readings; null amount when they cannot be compared. */
function stepBetween(name: string, before: PodaQuotaReading | null, after: PodaQuotaReading | null): Step {
	if (name === BALANCE) {
		const unit = (after?.balance ?? before?.balance)?.unit ?? "usd";
		const b = before?.balance;
		const a = after?.balance;
		const step = 0.0001;
		if (!a || !b || a.unit !== b.unit) return { amount: null, unit, step, why: "no_reading" };
		// What was used only grows; what remains also changes when the user adds money.
		const down = a.used !== null && b.used !== null ? a.used - b.used : a.remaining !== null && b.remaining !== null ? b.remaining - a.remaining : null;
		if (down === null) return { amount: null, unit, step, why: "no_reading" };
		return down < 0 ? { amount: null, unit, step, why: "went_up" } : { amount: Math.round(down * 10_000) / 10_000, unit, step };
	}
	const b = before?.windows[name];
	const a = after?.windows[name];
	if (typeof b !== "number" || typeof a !== "number") return { amount: null, unit: "percent", step: 1, why: "no_reading" };
	// Several providers give whole points only: two whole figures do not prove anything finer.
	const step = Number.isInteger(b) && Number.isInteger(a) ? 1 : 0.01;
	const renewsBefore = Date.parse(before!.resets?.[name] ?? "");
	const renewsAfter = Date.parse(after!.resets?.[name] ?? "");
	const readAt = Date.parse(after!.at);
	if (Number.isFinite(renewsBefore)) {
		if (renewsBefore <= readAt) return { amount: null, unit: "percent", step, why: "renewed" };
		// The renewal of a window nobody has used yet slides with the clock: a real one moves by the length of the window.
		if (Number.isFinite(renewsAfter) && Math.abs(renewsAfter - renewsBefore) > readAt - Date.parse(before!.at) + RESET_TOLERANCE_MS) return { amount: null, unit: "percent", step, why: "renewed" };
	}
	const down = Math.round((b - a) * 100) / 100;
	return down < 0 ? { amount: null, unit: "percent", step, why: "went_up" } : { amount: down, unit: "percent", step };
}

const namesIn = (readings: readonly (PodaQuotaReading | null)[]): string[] => [
	...new Set(readings.flatMap((reading) => (reading ? [...Object.keys(reading.windows), ...(reading.balance ? [BALANCE] : [])] : []))),
];

interface Span {
	readonly start: number;
	readonly end: number;
}

function spanOf(record: PodaDelegationRecord): Span | null {
	const at = Date.parse(record.at);
	const length = record.turn?.wallMs ?? record.durationMs ?? 0;
	const started = Date.parse(record.startedAt ?? "");
	const start = Number.isFinite(started) ? started : at - length;
	return Number.isFinite(start) ? { start, end: Math.max(start + length, start) } : null;
}

const workedOut = new Map<string, PodaSpendSource | null>();

/**
 * Who was paid for a record. Those from before this kept no source: it is worked out from the CLI and the model, once for each
 * pair, because telling a free model reads a price list of megabytes.
 */
export function sourceOf(record: PodaDelegationRecord): PodaSpendSource | null {
	if (record.source) return record.source;
	const harness = record.turn?.cli ?? record.harness ?? "";
	const model = record.turn?.model ?? record.model ?? "";
	const key = [getIduHome(), harness, model].join("\0");
	let source = workedOut.get(key);
	if (source === undefined) {
		source = spendSource({ harness, model });
		workedOut.set(key, source);
	}
	return source;
}

/** The quota a record spent, or null when nobody knows. */
function groupOf(record: PodaDelegationRecord): string | null {
	const source = sourceOf(record);
	return source?.provider ? source.group : (record.source?.group ?? null);
}

const sameWork = (a: PodaDelegationRecord, b: PodaDelegationRecord): boolean => a === b || (Boolean(a.runId) && a.runId === b.runId);

/** Whether other work of PODA was, or may have been, on the same quota in that time. */
function othersIn(span: Span, group: string, mine: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[]): boolean {
	return history.some((other) => {
		if (!WORK_KINDS.has(other.kind) || mine.some((record) => sameWork(record, other))) return false;
		if (other.kind === "run" && outcomeOf(other) === "not_started") return false;
		const theirs = spanOf(other);
		if (!theirs || theirs.start >= span.end || theirs.end <= span.start) return false;
		const otherGroup = groupOf(other);
		return otherGroup === null || otherGroup === group;
	});
}

const quotaIn = (record: PodaDelegationRecord): PodaDelegationRecord["quota"] | null => record.quota ?? record.turn?.quota ?? null;
const isOld = (before: PodaQuotaReading | null, record: PodaDelegationRecord): boolean => {
	const start = spanOf(record)?.start;
	return before !== null && start !== undefined && start - Date.parse(before.at) > SAMPLE_MAX_AGE_MS;
};

function kindOf(amount: number | null, shared: boolean, old: boolean): QuotaUseKind {
	if (amount === null) return "unknown";
	// An account that did not move bounds everybody that used it.
	if (amount === 0) return "below";
	return shared ? "shared" : old ? "estimated" : "observed";
}

/** What the readings of one record prove, by window. Null when it kept none. */
export function quotaUseOf(record: PodaDelegationRecord, history: readonly PodaDelegationRecord[]): Readonly<Record<string, QuotaUse>> | null {
	const quota = quotaIn(record);
	const group = groupOf(record);
	if (!quota || !group || (!quota.before && !quota.after)) return null;
	const { before, after } = quota;
	const shared = quota.concurrent === true || (before !== null && after !== null && othersIn({ start: Date.parse(before.at), end: Date.parse(after.at) }, group, [record], history));
	const uses: Record<string, QuotaUse> = {};
	for (const name of namesIn([before, after])) {
		const found = stepBetween(name, before, after);
		uses[name] = { kind: kindOf(found.amount, shared, isOld(before, record)), amount: found.amount || null, unit: found.unit, step: found.step, ...(found.why ? { why: found.why } : {}) };
	}
	return uses;
}

export interface AccountUse extends QuotaUse {
	/** Part of the time has no comparable readings (a renewal in between, for example): the figure is only of the rest. */
	readonly incomplete: boolean;
}

/**
 * What a set of records, such as those of one task, took from each quota, by group and window. Work that overlapped is counted
 * once, over the readings of all of it: adding up the difference of each run would count the same use several times.
 */
export function accountUse(records: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[]): ReadonlyMap<string, Readonly<Record<string, AccountUse>>> {
	const byGroup = new Map<string, { record: PodaDelegationRecord; before: PodaQuotaReading; after: PodaQuotaReading }[]>();
	const unread = new Map<string, PodaDelegationRecord[]>();
	for (const record of records) {
		const quota = quotaIn(record);
		const group = groupOf(record);
		if (!group) continue;
		if (!quota?.before || !quota.after) {
			if (WORK_KINDS.has(record.kind) && !(record.kind === "run" && outcomeOf(record) === "not_started")) unread.set(group, [...(unread.get(group) ?? []), record]);
			continue;
		}
		byGroup.set(group, [...(byGroup.get(group) ?? []), { record, before: quota.before, after: quota.after }]);
	}
	const result = new Map<string, Readonly<Record<string, AccountUse>>>();
	for (const [group, items] of byGroup) {
		const timeOf = (reading: PodaQuotaReading): number => Date.parse(reading.at);
		const clusters: { start: number; end: number; items: typeof items }[] = [];
		for (const item of [...items].sort((a, b) => timeOf(a.before) - timeOf(b.before))) {
			const last = clusters[clusters.length - 1];
			if (last && timeOf(item.before) <= last.end) {
				last.items.push(item);
				last.end = Math.max(last.end, timeOf(item.after));
			} else clusters.push({ start: timeOf(item.before), end: timeOf(item.after), items: [item] });
		}
		// Work of these same records that no pair of readings covers: what it took is missing from the figure.
		const uncovered = (unread.get(group) ?? []).some((record) => {
			const span = spanOf(record);
			return !span || !clusters.some((cluster) => cluster.start <= span.start && cluster.end >= span.end);
		});
		const uses: Record<string, AccountUse> = {};
		for (const name of namesIn(items.flatMap((item) => [item.before, item.after]))) {
			let amount: number | null = null;
			let step = 0;
			let unit: QuotaUse["unit"] = "percent";
			let shared = false;
			let old = false;
			let incomplete = uncovered;
			let why: QuotaUse["why"];
			for (const cluster of clusters) {
				const readings = [...new Map(cluster.items.flatMap((item) => [item.before, item.after]).map((reading) => [reading.at, reading])).values()].sort((a, b) => timeOf(a) - timeOf(b));
				for (let index = 1; index < readings.length; index++) {
					const found = stepBetween(name, readings[index - 1]!, readings[index]!);
					unit = found.unit;
					step = Math.max(step, found.step);
					if (found.amount === null) {
						incomplete = true;
						why = found.why;
					} else amount = Math.round(((amount ?? 0) + found.amount) * 10_000) / 10_000;
				}
				shared ||= othersIn(cluster, group, records, history);
				old ||= isOld(cluster.items[0]!.before, cluster.items[0]!.record);
			}
			uses[name] = { kind: kindOf(amount, shared, old), amount: amount || null, unit, step, incomplete, ...(why ? { why } : {}) };
		}
		result.set(group, uses);
	}
	return result;
}

/** The task of each turn: the turn that opened it. A turn recorded without one, as all the old ones, is a task of its own. */
export function tasksOf(history: readonly PodaDelegationRecord[]): ReadonlyMap<string, string> {
	const tasks = new Map<string, string>();
	for (const record of history) if (record.kind === "turn" && record.parent) tasks.set(record.parent, record.task ?? record.parent);
	return tasks;
}
