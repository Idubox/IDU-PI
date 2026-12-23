/**
 * PODA terminal — plan, quota left and the user's ceiling per turn.
 *
 * Only free readings are used: cached quota or the free HTTPS endpoints that quota.ts already knows. No model is called
 * to measure. Credentials are never returned: at most the plan name those readers already know.
 */
import { join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { QUOTA_CACHE_PATH, readJsonFile, writeJsonAtomic } from "../../json-file.js";
import { readClaudeLocalPlan, readClaudeOAuthQuota, readCodexLocalPlan, readHarnessQuota } from "../../quota.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { quotaSource } from "../../slot-availability.js";
import type { ProviderQuotaReading } from "../../provider-quota.js";
import type { IduProfile, QuotaSnapshot } from "../../types.js";
import { within } from "./run-stop.js";

export const QUOTA_ACCOUNTS = ["claude", "codex", "commandcode", "antigravity"] as const;
export const QUOTA_LIMITS_VERSION = 1;
export const QUOTA_SAMPLES_VERSION = 1;
/** Cases of a slot needed before its median is said. */
export const MIN_QUOTA_CASES = 3;
/** A before reading older than this cannot isolate one delegation's spend. */
export const SAMPLE_MAX_AGE_MS = 60_000;
/** Two resets at most this far apart are the same reset. */
export const RESET_TOLERANCE_MS = 5 * 60_000;
/** The listing never waits longer than this for the accounts. */
export const QUOTA_LIST_TIMEOUT_MS = 3_000;

interface TurnQuotaState {
	readonly baselines: Map<string, QuotaSnapshot>;
}
const TURN_STATES = new WeakMap<Map<string, number>, TurnQuotaState>();
function turnStateOf(accountSpend?: Map<string, number>): TurnQuotaState {
	if (!accountSpend) return { baselines: new Map() };
	let state = TURN_STATES.get(accountSpend);
	if (!state) {
		state = { baselines: new Map() };
		TURN_STATES.set(accountSpend, state);
	}
	return state;
}
function resetsCompatible(before: string | null, after: string | null): boolean {
	if (!before || !after) return true;
	const a = Date.parse(before);
	const b = Date.parse(after);
	if (Number.isFinite(a) && Number.isFinite(b)) return Math.abs(a - b) <= RESET_TOLERANCE_MS;
	return before === after;
}
function recentSnapshot(snapshot: QuotaSnapshot | null, now: number, started = false): boolean {
	if (!snapshot) return false;
	const captured = Date.parse(snapshot.capturedAt);
	if (!Number.isFinite(captured)) return false;
	const age = now - captured;
	// A reading taken just after the start is newer than the start itself.
	return started ? age <= SAMPLE_MAX_AGE_MS : age >= 0 && age <= SAMPLE_MAX_AGE_MS;
}

export interface QuotaReaderDeps {
	readonly home?: string;
	readonly now?: () => number;
	/** Injected reader for tests; by default only cached quota and free HTTPS are read. */
	readonly readQuota?: (account: string, fresh: boolean, now: number) => Promise<QuotaSnapshot | null>;
	/** Injected reader of one provider with its own key (Vercel, OpenCode Go…); by default, its free HTTPS endpoint. */
	readonly readProvider?: (provider: string, now: number) => Promise<ProviderQuotaReading | null>;
	readonly limitsPath?: string;
	readonly samplesPath?: string;
}

export interface QuotaSample {
	readonly at: string;
	readonly slot: string;
	readonly account: string;
	readonly harness?: string;
	readonly window: string;
	/** Percentage points lost in the short window during one delegation. Approximate: other uses count too. */
	readonly deltaPercent: number;
	readonly approximate: true;
}

export interface QuotaSampleStats {
	readonly cases: number;
	readonly medianPercent: number | null;
}

export interface ShortWindow {
	readonly meterId: string;
	readonly window: string;
	readonly remainingPercent: number;
	readonly resetsAt: string | null;
}

export interface QuotaWindowView {
	readonly meter: string;
	readonly window: string;
	readonly remainingPercent: number;
	readonly resetsInSeconds: number | null;
	readonly resetsAt: string | null;
}

export function quotaLimitsPath(home: string = getIduHome()): string {
	return join(home, "poda", "limits.json");
}

export function quotaSamplesPath(home: string = getIduHome()): string {
	return join(home, "poda", "quota-samples.json");
}

/** Path of the limit file; unit tests without an explicit home never read the real one. */
export function limitsPathFor(deps: QuotaReaderDeps = {}): string | null {
	if (deps.limitsPath) return deps.limitsPath;
	if (process.env.NODE_TEST_CONTEXT && !deps.home) return null;
	return quotaLimitsPath(deps.home);
}

export function samplesPathFor(deps: QuotaReaderDeps = {}): string | null {
	if (deps.samplesPath) return deps.samplesPath;
	if (process.env.NODE_TEST_CONTEXT && !deps.home) return null;
	return quotaSamplesPath(deps.home);
}

/** Account key for a CLI name or alias; null when it has no measurable account. */
export function limitAccountOf(raw: string): string | null {
	const name = canonicalHarnessName(raw.trim().toLowerCase());
	return (QUOTA_ACCOUNTS as readonly string[]).includes(name) ? name : null;
}

export function accountOfProfile(profile: Pick<IduProfile, "harness" | "model" | "provider">): string | null {
	return quotaSource(profile as IduProfile);
}

export function accountOfAgent(agent: { readonly account?: string | null; readonly harness: string; readonly model?: string }): string | null {
	if (agent.account) {
		const known = limitAccountOf(agent.account);
		if (known) return known;
		for (const account of QUOTA_ACCOUNTS) if (agent.account.startsWith(`${account}:`)) return account;
	}
	return accountOfProfile({ harness: agent.harness, model: agent.model ?? "", provider: "" });
}

export function accountOfOrchestrator(cli: string, model = ""): string | null {
	return limitAccountOf(cli) ?? accountOfProfile({ harness: cli, model, provider: "" });
}

export function orchestratorAccountFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
	return limitAccountOf(env.PODA_ORCH_ACCOUNT ?? "") ?? accountOfOrchestrator(env.PODA_ORCH_CLI ?? "", env.PODA_ORCH_MODEL ?? "");
}

export function readQuotaLimits(path: string | null = quotaLimitsPath()): Record<string, number> {
	if (!path) return {};
	const file = readJsonFile<{ version?: unknown; limits?: unknown }>(path);
	if (!file || file.version !== QUOTA_LIMITS_VERSION || !file.limits || typeof file.limits !== "object" || Array.isArray(file.limits)) return {};
	const limits: Record<string, number> = {};
	for (const [raw, value] of Object.entries(file.limits as Record<string, unknown>)) {
		const account = limitAccountOf(raw);
		if (account && typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100) limits[account] = value;
	}
	return limits;
}

export function writeQuotaLimits(limits: Readonly<Record<string, number>>, path: string = quotaLimitsPath()): void {
	writeJsonAtomic(path, { version: QUOTA_LIMITS_VERSION, limits });
}

/** Sets or clears the ceiling of an account. */
export function updateQuotaLimit(accountRaw: string, percent: number | null, path: string | null = quotaLimitsPath()): { readonly ok: boolean; readonly message: string } {
	const account = limitAccountOf(accountRaw);
	if (!account) return { ok: false, message: `Cuenta desconocida: ${accountRaw}. Cuentas: ${QUOTA_ACCOUNTS.join(", ")}.` };
	if (percent !== null && (!Number.isFinite(percent) || percent <= 0 || percent > 100)) return { ok: false, message: "El máximo debe ser un porcentaje mayor que 0 y hasta 100, o «no» para quitarlo." };
	if (!path) return { ok: false, message: "No pude guardar el límite." };
	const limits = { ...readQuotaLimits(path) };
	if (percent === null) delete limits[account];
	else limits[account] = percent;
	try {
		writeQuotaLimits(limits, path);
	} catch {
		return { ok: false, message: "No pude guardar el límite." };
	}
	return { ok: true, message: percent === null ? `Límite de ${account} quitado.` : `Límite de ${account}: ${percent}% de la ventana corta por turno.` };
}

async function defaultReadQuota(account: string, fresh: boolean, now: number): Promise<QuotaSnapshot | null> {
	if (process.env.NODE_TEST_CONTEXT) return null;
	try {
		if (account === "claude") {
			if (!fresh) {
				const cached = await readHarnessQuota("claude", { now });
				if (cached) return cached;
			}
			// Free HTTPS read of the OAuth usage endpoint; never `claude -p /usage`, which spends a model call.
			const oauth = await readClaudeOAuthQuota(now);
			if (oauth) return oauth;
			return fresh ? null : readHarnessQuota("claude", { now });
		}
		if (account === "codex" || account === "commandcode") return readHarnessQuota(account, { now, fresh });
		if (account === "antigravity") return readHarnessQuota("antigravity", { now });
	} catch {
		// Unreadable is said, never turned into zero.
	}
	return null;
}

export async function readAccountQuota(accountRaw: string, fresh: boolean, deps: QuotaReaderDeps = {}): Promise<QuotaSnapshot | null> {
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const now = deps.now?.() ?? Date.now();
	try {
		return await (deps.readQuota ?? defaultReadQuota)(account, fresh, now);
	} catch {
		return null;
	}
}

/** Only the plan name: from the quota reading, or from local credentials that explicitly name it. */
export function planOf(accountRaw: string, snapshot: QuotaSnapshot | null, deps: QuotaReaderDeps = {}): string | null {
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const reported = snapshot?.plan;
	if (typeof reported === "string" && reported.trim()) return reported.trim();
	// Unit tests never read the real home: the plan is taken from their injected snapshot.
	if (process.env.NODE_TEST_CONTEXT) return null;
	if (account === "claude") return readClaudeLocalPlan();
	if (account === "codex") return readCodexLocalPlan();
	return null;
}

export function quotaWindowViews(snapshot: QuotaSnapshot | null): QuotaWindowView[] {
	if (!snapshot || snapshot.unknownReason || !snapshot.meters || typeof snapshot.meters !== "object") return [];
	const views: QuotaWindowView[] = [];
	for (const meter of Object.values(snapshot.meters)) {
		if (!meter || typeof meter !== "object" || !meter.windows || typeof meter.windows !== "object") continue;
		for (const [window, value] of Object.entries(meter.windows)) {
			const remainingPercent: unknown = value?.remainingPercent;
			if (typeof remainingPercent !== "number" || !Number.isFinite(remainingPercent)) continue;
			views.push({ meter: meter.label || meter.id || "plan", window, remainingPercent, resetsInSeconds: value.resetsInSeconds ?? null, resetsAt: value.resetsAt ?? null });
		}
	}
	return views;
}

/** Compact quota reading of one account, for the ledger: what is left, when it was read and when it renews. */
export interface PodaQuotaReading {
	readonly at: string;
	/** Percentage left in each window the provider gives (5h, week, month…). */
	readonly windows: Readonly<Record<string, number | null>>;
	/** When each window renews, for those that say it. */
	readonly resets?: Readonly<Record<string, string>>;
	/** Balance of an account that pays by use, as the provider gives it. */
	readonly balance?: { readonly unit: "usd" | "credits"; readonly remaining: number | null; readonly used: number | null };
}

/**
 * The reading as it is kept in a record; null when the snapshot said nothing usable. With `meterId`, only that meter: one CLI
 * can hold several apart, such as Gemini and Claude/GPT in Antigravity.
 */
export function quotaReadingOf(snapshot: QuotaSnapshot | null | undefined, meterId?: string): PodaQuotaReading | null {
	if (!snapshot || snapshot.unknownReason) return null;
	if (typeof snapshot.capturedAt !== "string" || !Number.isFinite(Date.parse(snapshot.capturedAt))) return null;
	const only = meterId !== undefined ? snapshot.meters?.[meterId] : undefined;
	if (meterId !== undefined && !only) return null;
	const views = quotaWindowViews(only ? { ...snapshot, meters: { [meterId!]: only } } : snapshot);
	if (views.length === 0) return null;
	const multi = new Set(views.map((view) => view.meter)).size > 1;
	const windows: Record<string, number | null> = {};
	const resets: Record<string, string> = {};
	for (const view of views) {
		const key = multi ? `${view.meter}.${view.window}` : view.window;
		windows[key] = Math.round(view.remainingPercent * 100) / 100;
		if (view.resetsAt) resets[key] = view.resetsAt;
	}
	return { at: snapshot.capturedAt, windows, ...(Object.keys(resets).length > 0 ? { resets } : {}) };
}

/** Whether a reading was taken fresh around `atMs` (no more than a minute old, never from the future). */
export function freshQuotaReading(reading: PodaQuotaReading | null | undefined, atMs: number, maxAgeMs = SAMPLE_MAX_AGE_MS): boolean {
	if (!reading) return false;
	const captured = Date.parse(reading.at);
	if (!Number.isFinite(captured)) return false;
	const age = atMs - captured;
	return age >= 0 && age <= maxAgeMs;
}

/**
 * The last reading of an account that is already in PODA's quota cache (written by limits.ts or info.ts):
 * a file read only, never a new network read. Null in unit tests without an explicit path.
 */
export function cachedQuotaReading(accountRaw: string, options: { readonly cachePath?: string } = {}): PodaQuotaReading | null {
	const account = limitAccountOf(accountRaw);
	if (!account) return null;
	const cachePath = options.cachePath ?? (process.env.NODE_TEST_CONTEXT ? null : QUOTA_CACHE_PATH);
	if (!cachePath) return null;
	const file = readJsonFile<{ readonly version?: unknown; readonly snapshots?: unknown }>(cachePath);
	if (!file || file.version !== 1 || !Array.isArray(file.snapshots)) return null;
	let best: QuotaSnapshot | null = null;
	let bestAt = Number.NEGATIVE_INFINITY;
	for (const raw of file.snapshots) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const snapshot = raw as QuotaSnapshot;
		if (snapshot.unknownReason || typeof snapshot.harness !== "string") continue;
		const harness = limitAccountOf(snapshot.harness) ?? snapshot.harness;
		if (harness !== account) continue;
		const at = Date.parse(snapshot.capturedAt);
		if (!Number.isFinite(at) || at <= bestAt) continue;
		best = snapshot;
		bestAt = at;
	}
	return quotaReadingOf(best);
}

const SHORT_WINDOW = /^(?:5h|session)$|5\s*h|five[\s-]*hour|session/i;

function meterForModel(meters: readonly NonNullable<QuotaSnapshot["meters"][string]>[], model: string | undefined): (typeof meters)[number] | null {
	if (meters.length <= 1) return meters[0] ?? null;
	const raw = (model ?? "").toLowerCase();
	if (!raw.trim()) return null;
	const tokens = new Set<string>();
	for (const token of raw.split(/[^a-z0-9]+/)) if (token.length >= 3) tokens.add(token);
	if (/claude|sonnet|opus|haiku/.test(raw)) tokens.add("claude");
	if (raw.includes("gemini")) tokens.add("gemini");
	if (raw.includes("gpt")) tokens.add("gpt");
	let best: { meter: (typeof meters)[number]; score: number } | null = null;
	let tie = false;
	for (const meter of meters) {
		const text = `${meter.id ?? ""} ${meter.label ?? ""}`.toLowerCase();
		let score = 0;
		for (const token of tokens) if (text.includes(token)) score += token.length;
		if (score <= 0) continue;
		if (!best || score > best.score) {
			best = { meter, score };
			tie = false;
		} else if (score === best.score) {
			tie = true;
		}
	}
	return best && !tie ? best.meter : null;
}

/** The short window (5h/session, else the shortest) with a known percentage. With several meters, the slot model's meter. */
export function shortWindowOf(snapshot: QuotaSnapshot | null, model?: string): ShortWindow | null {
	if (!snapshot || snapshot.unknownReason || !snapshot.meters || typeof snapshot.meters !== "object") return null;
	const meters = Object.values(snapshot.meters).filter((meter) => meter && typeof meter === "object" && meter.windows && typeof meter.windows === "object");
	if (meters.length === 0) return null;
	const chosen = meterForModel(meters, model);
	if (!chosen) return null;
	const candidates: ShortWindow[] = [];
	for (const [window, value] of Object.entries(chosen.windows)) {
		const remaining: unknown = value?.remainingPercent;
		if (typeof remaining !== "number" || !Number.isFinite(remaining)) continue;
		candidates.push({ meterId: chosen.id ?? "plan", window, remainingPercent: remaining, resetsAt: value.resetsAt ?? null });
	}
	if (candidates.length === 0) return null;
	return (
		candidates.find((entry) => SHORT_WINDOW.test(entry.window)) ??
		candidates.find((entry) => SHORT_WINDOW.test(entry.meterId)) ??
		candidates.sort((a, b) => (a.window === "week" ? 1 : 0) - (b.window === "week" ? 1 : 0))[0]!
	);
}

export function readQuotaSamples(path: string | null = quotaSamplesPath()): QuotaSample[] {
	if (!path) return [];
	const file = readJsonFile<{ version?: unknown; samples?: unknown }>(path);
	if (!file || file.version !== QUOTA_SAMPLES_VERSION || !Array.isArray(file.samples)) return [];
	return file.samples.flatMap((entry): QuotaSample[] => {
		if (!entry || typeof entry !== "object") return [];
		const sample = entry as Partial<QuotaSample>;
		if (
			typeof sample.at !== "string" ||
			typeof sample.slot !== "string" ||
			typeof sample.account !== "string" ||
			typeof sample.window !== "string" ||
			typeof sample.deltaPercent !== "number" ||
			!Number.isFinite(sample.deltaPercent)
		) return [];
		return [{
			at: sample.at,
			slot: sample.slot,
			account: sample.account,
			...(typeof sample.harness === "string" ? { harness: sample.harness } : {}),
			window: sample.window,
			deltaPercent: sample.deltaPercent,
			approximate: true,
		}];
	});
}

export function recordQuotaSample(sample: Omit<QuotaSample, "at" | "approximate"> & { readonly at?: string }, path: string | null = quotaSamplesPath()): void {
	if (!path) return;
	try {
		const samples = readQuotaSamples(path);
		samples.push({ ...sample, at: sample.at ?? new Date().toISOString(), approximate: true });
		while (samples.length > 4_000) samples.shift();
		writeJsonAtomic(path, { version: QUOTA_SAMPLES_VERSION, samples });
	} catch {
		// A sample that cannot be saved never fails a delegation.
	}
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function sampleStats(samples: readonly QuotaSample[], slot: string, filter: { readonly account?: string; readonly window?: string } = {}): QuotaSampleStats {
	const values = samples
		.filter((sample) => sample.slot === slot && (!filter.account || sample.account === filter.account) && (!filter.window || sample.window === filter.window))
		.map((sample) => sample.deltaPercent);
	return { cases: values.length, medianPercent: values.length >= MIN_QUOTA_CASES ? Math.round(median(values) * 10) / 10 : null };
}

/** Measures one delegation before and after, stores the approximate difference and adds it to this turn's account spend. */
export async function measureDelegation(params: {
	readonly slot: string;
	readonly account: string;
	readonly harness?: string;
	readonly model?: string;
	readonly before: QuotaSnapshot | null;
	readonly deps?: QuotaReaderDeps;
	readonly accountSpend?: Map<string, number>;
	/** True when another delegation of the same account overlapped this one. */
	readonly concurrent?: boolean;
	/** When the delegation started: the before reading must be fresh then, not when it ended. */
	readonly startedAt?: number;
	/** The reading after it, when the caller already took it: the account is not asked twice. */
	readonly after?: QuotaSnapshot | null;
}): Promise<number | null> {
	const before = shortWindowOf(params.before, params.model);
	if (!before) return null;
	const after = params.after !== undefined ? params.after : await within(readAccountQuota(params.account, true, params.deps), QUOTA_LIST_TIMEOUT_MS);
	if (!after) return null;
	const afterShort = shortWindowOf(after, params.model);
	if (!afterShort || afterShort.meterId !== before.meterId || afterShort.window !== before.window) return null;
	if (!resetsCompatible(before.resetsAt, afterShort.resetsAt)) return null;
	const delta = before.remainingPercent - afterShort.remainingPercent;
	if (!Number.isFinite(delta) || delta < 0) return null;
	const now = params.deps?.now?.() ?? Date.now();
	const started = params.startedAt !== undefined;
	const freshAt = params.startedAt ?? now;
	const state = turnStateOf(params.accountSpend);
	if (params.accountSpend && params.before && recentSnapshot(params.before, freshAt, started) && !state.baselines.has(params.account)) {
		state.baselines.set(params.account, params.before);
	}
	if (!params.concurrent && recentSnapshot(params.before, freshAt, started)) {
		recordQuotaSample(
			{
				slot: params.slot,
				account: params.account,
				...(params.harness ? { harness: params.harness } : {}),
				window: before.window,
				deltaPercent: Math.round(delta * 100) / 100,
			},
			(samplesPathFor(params.deps) ?? quotaSamplesPath(params.deps?.home)),
		);
	}
	if (params.accountSpend && !params.concurrent) params.accountSpend.set(params.account, (params.accountSpend.get(params.account) ?? 0) + delta);
	return delta;
}

function alternativesFor(
	agents: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[],
	account: string,
): string {
	const alternatives = agents
		.filter((agent) => agent.slot.toLowerCase().replace(/-\d+$/, "") === "work" && accountOfAgent(agent) !== account)
		.slice(0, 2)
		.map((agent) => agent.slot);
	return alternatives.length > 0 ? `Use ${alternatives.join(" or ")} on another account instead.` : "No work-* slot on another account is available.";
}

/** Whether a new delegation would exceed the turn ceiling of its account. Never throws. */
export async function checkAccountLimit(params: {
	readonly account: string | null;
	readonly slot: string;
	readonly model?: string;
	readonly agents: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[];
	readonly namedSlots?: readonly string[];
	readonly deps?: QuotaReaderDeps;
	readonly accountSpend?: Map<string, number>;
	/** Slots already running on this account right now. */
	readonly inFlightSlots?: readonly string[];
	/** How long the reading may take; defaults to QUOTA_LIST_TIMEOUT_MS. */
	readonly timeoutMs?: number;
}): Promise<{ readonly blocked: boolean; readonly message?: string; readonly unreadable?: string; readonly before: QuotaSnapshot | null }> {
	if (!params.account) return { blocked: false, before: null };
	const limits = readQuotaLimits(limitsPathFor(params.deps));
	const max = limits[params.account];
	const before = (await within(readAccountQuota(params.account, max !== undefined, params.deps), params.timeoutMs ?? QUOTA_LIST_TIMEOUT_MS)) ?? null;
	if (max === undefined) return { blocked: false, before };
	const now = params.deps?.now?.() ?? Date.now();
	const unreadable = `${params.account} quota could not be read; the ${max}%/turn limit was not enforced`;
	// A cached stale reading is not a usable start of the turn: treat it as unreadable, never as spend.
	if (!recentSnapshot(before, now)) return { blocked: false, before: null, unreadable };
	const short = shortWindowOf(before, params.model);
	if (!short) return { blocked: false, before, unreadable };
	const named = new Set((params.namedSlots ?? []).map((slot) => slot.toLowerCase()));
	if (named.has(params.slot.toLowerCase())) return { blocked: false, before };
	const state = turnStateOf(params.accountSpend);
	let spent = 0;
	const remember = (): void => {
		if (before && recentSnapshot(before, now)) state.baselines.set(params.account!, before);
	};
	const baseline = state.baselines.get(params.account);
	if (!baseline) {
		remember();
	} else if (before) {
		const baselineShort = shortWindowOf(baseline, params.model);
		if (
			!baselineShort ||
			baselineShort.meterId !== short.meterId ||
			baselineShort.window !== short.window ||
			!resetsCompatible(baselineShort.resetsAt, short.resetsAt)
		) {
			remember();
		} else {
			const difference = baselineShort.remainingPercent - short.remainingPercent;
			if (!Number.isFinite(difference) || difference < 0) remember();
			else spent = difference;
		}
	}
	const activeSlots = params.inFlightSlots ?? [];
	let projected = spent;
	if (activeSlots.length > 0) {
		const samples = readQuotaSamples(samplesPathFor(params.deps));
		for (const activeSlot of activeSlots) {
			const stats = sampleStats(samples, activeSlot, { account: params.account, window: short.window });
			if (stats.medianPercent === null) {
				return {
					blocked: true,
					before,
					message: `${params.account} already has ${activeSlot} running and there is no median to estimate it this turn (only one delegation at a time on that account); not starting ${params.slot}. ${alternativesFor(params.agents, params.account)}`,
				};
			}
			projected += stats.medianPercent;
		}
	}
	if (projected < max) return { blocked: false, before };
	const shown = Math.round(projected * 10) / 10;
	return {
		blocked: true,
		before,
		message: `${params.account} already used ~${shown}% of its short quota window this turn (limit ${max}%/turn); not starting ${params.slot}. ${alternativesFor(params.agents, params.account)}`,
	};
}

function windowLine(snapshot: QuotaSnapshot | null, timedOut = false): string {
	const views = quotaWindowViews(snapshot);
	if (views.length === 0) return timedOut ? "sin lectura de cuota (no respondió a tiempo)" : snapshot?.unknownReason ? "no se pudo leer la cuota" : "sin lectura de cuota";
	return views.map((view) => `${view.window} ${Math.round(view.remainingPercent)}%`).join(" · ");
}

async function readForList(account: string, deps: QuotaReaderDeps): Promise<{ readonly snapshot: QuotaSnapshot | null; readonly timedOut: boolean }> {
	let timer: NodeJS.Timeout | null = null;
	let timedOut = false;
	const read = readAccountQuota(account, false, deps);
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			resolve(null);
		}, QUOTA_LIST_TIMEOUT_MS);
	});
	try {
		const snapshot = await Promise.race([read, timeout]);
		return { snapshot, timedOut };
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** `/limite`: plan, remaining quota per window, ceiling and approximate median per slot. */
export async function quotaLimitsReport(options: {
	readonly workingDir?: string;
	readonly agents?: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[];
	readonly orchestratorAccount?: string | null;
	readonly deps?: QuotaReaderDeps;
} = {}): Promise<string> {
	const deps = options.deps ?? {};
	const limits = readQuotaLimits(limitsPathFor(deps));
	const slotAccounts = new Map<string, string>();
	for (const agent of options.agents ?? []) {
		const account = accountOfAgent(agent);
		if (account) slotAccounts.set(agent.slot, account);
	}
	if (slotAccounts.size === 0 && options.workingDir) {
		try {
			const { resolveEffectiveFleet } = await import("../../fleets.js");
			const { config } = resolveEffectiveFleet({ workingDir: options.workingDir });
			for (const [slot, profile] of Object.entries(config.profiles)) {
				const account = accountOfProfile(profile);
				if (account) slotAccounts.set(slot, account);
			}
		} catch {
			// No fleet: the four known accounts are still shown.
		}
	}
	const orchestrator = options.orchestratorAccount ? limitAccountOf(options.orchestratorAccount) : null;
	const known = new Set<string>([...QUOTA_ACCOUNTS, ...Object.keys(limits), ...slotAccounts.values(), ...(orchestrator ? [orchestrator] : [])]);
	const accounts = [...known].sort((a, b) => QUOTA_ACCOUNTS.indexOf(a as (typeof QUOTA_ACCOUNTS)[number]) - QUOTA_ACCOUNTS.indexOf(b as (typeof QUOTA_ACCOUNTS)[number]));
	const readings = await Promise.all(accounts.map((account) => readForList(account, deps)));
	const lines: string[] = [];
	for (let index = 0; index < accounts.length; index++) {
		const account = accounts[index]!;
		const { snapshot, timedOut } = readings[index]!;
		const plan = planOf(account, snapshot, deps);
		const max = limits[account];
		lines.push(`  ${account.padEnd(12)} plan ${plan ?? "desconocido"} · ${windowLine(snapshot, timedOut)} · ${max === undefined ? "sin máximo" : `máximo ${max}% de ventana corta por turno`}`);
	}
	if (slotAccounts.size > 0) {
		const samples = readQuotaSamples(samplesPathFor(deps));
		const perRun: string[] = [];
		for (const [slot, account] of [...slotAccounts].sort(([a], [b]) => a.localeCompare(b))) {
			const stats = sampleStats(samples, slot, { account });
			if (stats.medianPercent === null) continue;
			perRun.push(`  ${slot.padEnd(12)} ~${stats.medianPercent.toFixed(1)} %/ejecución (mediana de ${stats.cases} casos, aproximado)`);
		}
		if (perRun.length > 0) lines.push("", "Gasto medido por ejecución (aproximado; otros usos simultáneos cuentan):", ...perRun);
	}
	lines.push("", "El gasto del turno se mide como la diferencia entre la cuota al empezar el turno y la actual; incluye lo que gasta el orquestador.");
	return ["LÍMITE POR TURNO", ...lines].join("\n");
}

/** Brief lines for the `idu_do` listing: one per measurable account, with plan, remaining, ceiling and shared slots. */
export async function quotaAccountLines(
	agents: readonly { readonly slot: string; readonly harness: string; readonly model?: string; readonly account?: string | null }[],
	options: { readonly orchestratorAccount?: string | null; readonly deps?: QuotaReaderDeps } = {},
): Promise<string[]> {
	const deps = options.deps ?? {};
	const limits = readQuotaLimits(limitsPathFor(deps));
	const byAccount = new Map<string, string[]>();
	for (const agent of agents) {
		const account = accountOfAgent(agent);
		if (!account) continue;
		byAccount.set(account, [...(byAccount.get(account) ?? []), agent.slot]);
	}
	const orchestrator = options.orchestratorAccount ? limitAccountOf(options.orchestratorAccount) : null;
	if (orchestrator && !byAccount.has(orchestrator)) byAccount.set(orchestrator, []);
	const accounts = [...byAccount.keys()].sort((a, b) => QUOTA_ACCOUNTS.indexOf(a as (typeof QUOTA_ACCOUNTS)[number]) - QUOTA_ACCOUNTS.indexOf(b as (typeof QUOTA_ACCOUNTS)[number]));
	const readings = await Promise.all(accounts.map((account) => readForList(account, deps)));
	const lines: string[] = [];
	for (let index = 0; index < accounts.length; index++) {
		const account = accounts[index]!;
		const { snapshot, timedOut } = readings[index]!;
		const plan = planOf(account, snapshot, deps);
		const parts = [`plan ${plan ?? "desconocido"}`, windowLine(snapshot, timedOut)];
		const max = limits[account];
		if (max !== undefined) parts.push(`max ${max}%/turn`);
		if (options.orchestratorAccount === account) {
			const slots = byAccount.get(account) ?? [];
			parts.push(slots.length > 0 ? `same account as orchestrator: ${slots.join(", ")}` : "same account as orchestrator");
		}
		lines.push(`Account ${account} · ${parts.join(" · ")}`);
	}
	return lines;
}
