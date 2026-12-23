import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { IDU_RUNTIME_DIR } from "./config-defaults.js";
import { readJsonFile, writeJsonAtomic } from "./json-file.js";
import type { PodaDelegationRecord } from "./poda/terminal/delegations.js";

/**
 * Provider-key quota readers and PODA token usage summary.
 *
 * Inspired by CC Switch's per-provider quota visibility, without depending on
 * CC Switch or opening its database. Every credential is borrowed read-only in
 * memory from the user's existing auth stores (PODA keys, OpenCode, Pi,
 * CommandCode), used for a single HTTPS GET to the provider's usage endpoint,
 * and discarded. No secret, token, or key prefix is ever returned, cached, or
 * logged.
 */

export const PROVIDER_QUOTA_CACHE_PATH = join(IDU_RUNTIME_DIR, "provider-quota-cache.json");
export const PROVIDER_QUOTA_CACHE_TTL_MS = 300_000;
const HTTP_TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const REASON_ENDPOINT = "error del proveedor";
const REASON_UNAUTHORIZED = "clave rechazada o sin permisos";
const REASON_NOT_FOUND = "endpoint de cuota no encontrado";
const REASON_NETWORK = "falló la consulta de red";
const REASON_NO_QUOTA_DATA = "la respuesta no trajo datos de cuota";
const REASON_NO_READER = "sin lector de cuota público para este proveedor";
const REASON_NO_KEY = "sin clave utilizable";
const REASON_NO_BASE_URL = "sin URL base del proveedor";

export type ProviderAuthSource = "poda-keys" | "opencode-db" | "opencode-auth" | "opencode-config" | "pi-auth" | "commandcode-auth" | "env";

export interface ProviderQuotaWindow {
	readonly id: string;
	readonly label: string;
	/** 0-100 remaining. Null when the source did not report a percentage. */
	readonly remainingPercent: number | null;
	/** 0-100 used. Null when the source did not report a percentage. */
	readonly usedPercent: number | null;
	readonly resetsAt: string | null;
	readonly status?: string | null;
}

export interface ProviderQuotaBalance {
	readonly unit: "usd" | "credits";
	readonly remaining: number | null;
	readonly used: number | null;
	readonly limit: number | null;
	readonly reset?: string | null;
	readonly detail?: string | null;
}

export interface ProviderQuotaSpend {
	readonly unit: "usd" | "credits";
	readonly daily: number | null;
	readonly weekly: number | null;
	readonly monthly: number | null;
	readonly total: number | null;
}

export interface ProviderQuotaReading {
	readonly provider: string;
	readonly label: string;
	readonly source: ProviderAuthSource;
	readonly billingModel: "plan" | "api" | "subscription" | null;
	readonly windows: readonly ProviderQuotaWindow[];
	readonly balance: ProviderQuotaBalance | null;
	readonly spend: ProviderQuotaSpend | null;
	readonly capturedAt: string;
	readonly stale: boolean;
	readonly unknownReason: string | null;
}

export interface RegisteredProviderRef {
	readonly provider: string;
	readonly label: string;
	readonly source: ProviderAuthSource;
	readonly hasLiveReader: boolean;
}

interface KeyCandidate {
	readonly source: ProviderAuthSource;
	readonly key: string;
	readonly baseUrl?: string;
}

interface InternalProviderKey extends RegisteredProviderRef {
	readonly candidates: readonly KeyCandidate[];
}

export interface ProviderQuotaDiscoveryOptions {
	readonly homeDir?: string;
	readonly xdgDataHome?: string;
	readonly xdgConfigHome?: string;
	/** Optional reader for PODA's DPAPI-sealed keys (only called for known provider ids). */
	readonly readPodaKey?: (provider: string) => string | null;
	/** Known provider ids registered in PODA's key store. */
	readonly podaKeyProviders?: readonly string[];
}

export interface ReadProviderQuotaOptions extends Omit<ProviderQuotaDiscoveryOptions, "readPodaKey"> {
	/** May take its time: opening a key starts a PowerShell, and the screen goes on meanwhile. */
	readonly readPodaKey?: (provider: string) => string | null | Promise<string | null>;
	readonly fresh?: boolean;
	readonly ttlMs?: number;
	readonly cachePath?: string;
	readonly now?: number;
	readonly fetchImpl?: typeof fetch;
	/** Asks only this provider, live, and leaves the shared cache of all of them as it is. */
	readonly only?: string;
}

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
	"opencode-go": "OpenCode Go",
	openrouter: "OpenRouter",
	commandcode: "Command Code",
	minimax: "MiniMax",
	"minimax-coding-plan": "MiniMax Coding",
	zai: "Z.ai / GLM",
	"zai-coding": "Z.ai Coding",
	kimi: "Kimi",
	"kimi-coding": "Kimi Coding",
	vercel: "Vercel AI",
	opendesign: "OpenDesign",
	moonshotai: "Moonshot",
	alibaba: "Alibaba",
	"alibaba-token-plan": "Alibaba Coding",
	openai: "OpenAI API",
	"openai-codex": "OpenAI Codex",
	groq: "Groq",
	nvidia: "NVIDIA",
	gmicloud: "GMICloud",
};

const LIVE_READER_PROVIDERS = new Set([
	"opencode-go",
	"openrouter",
	"commandcode",
	"minimax",
	"minimax-coding-plan",
	"kimi-coding",
	"zai-coding",
	"zai",
	"vercel",
	"opendesign",
]);

/** Whether a provider says over free HTTPS how much was used. OpenDesign answers, but only that its key works. */
export function hasUsageReader(provider: string): boolean {
	return LIVE_READER_PROVIDERS.has(provider) && provider !== "opendesign";
}

export function canonicalProviderId(raw: string): string {
	const id = raw.trim().toLowerCase();
	if (id === "cmdc") return "commandcode";
	if (id === "kimi-for-coding" || id === "kimi-coding") return "kimi-coding";
	if (id === "zai-coding-plan" || id === "zai-coding-cn") return "zai-coding";
	if (id === "vercel-ai-gateway" || id === "ai-gateway") return "vercel";
	if (/^open[-_]?design(?:[-_.].*)?$/i.test(id)) return "opendesign";
	return id;
}

function providerLabel(id: string): string {
	return PROVIDER_LABELS[id] ?? id;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function nonNegNum(value: unknown): number | null {
	const n = num(value);
	return n !== null && n >= 0 ? n : null;
}

function clampPercent(value: number): number {
	return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function roundMoney(value: number): number {
	return Math.round(value * 10_000) / 10_000;
}

function resetIsoFromValue(value: unknown, now: number): string | null {
	if (typeof value === "string") {
		const ms = Date.parse(value);
		if (!Number.isFinite(ms)) return null;
		if (ms < 1_577_836_800_000 || ms > now + 400 * DAY_MS) return null;
		return new Date(ms).toISOString();
	}
	const n = num(value);
	if (n === null) return null;
	// Epoch seconds are below 1e11; milliseconds are above.
	const ms = n > 0 && n < 1e11 ? n * 1000 : n;
	if (ms < 1_577_836_800_000 || ms > now + 400 * DAY_MS) return null;
	return new Date(ms).toISOString();
}

function extractSecretFromEntry(entry: unknown): string | null {
	if (typeof entry === "string") {
		const trimmed = entry.trim();
		return trimmed.length >= 8 ? trimmed : null;
	}
	const obj = asRecord(entry);
	if (!obj) return null;
	for (const field of ["key", "apiKey", "api_key", "token", "access_token", "access"]) {
		const val = obj[field];
		if (typeof val === "string" && val.trim().length >= 8) return val.trim();
	}
	return null;
}

function readAuthObject(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		return asRecord(JSON.parse(readFileSync(filePath, "utf8")));
	} catch {
		// Never surface parse errors from files that hold credentials.
		return null;
	}
}

interface SqliteCredentialRow {
	readonly integration_id?: unknown;
	readonly value?: unknown;
	readonly active?: unknown;
	readonly time_updated?: unknown;
}

const requireFromHere = createRequire(import.meta.url);

/**
 * Reads OpenCode v2's `credential` table read-only from `opencode.db`.
 * OpenCode v2 keeps newly added/rotated keys (e.g. `opencode-go`, `vercel`) in
 * SQLite and does not mirror them back into legacy `auth.json`.
 */
function readOpenCodeDbCredentials(dbPath: string): Array<{ provider: string; key: string }> {
	if (!existsSync(dbPath)) return [];
	let db: { prepare: (sql: string) => { all: () => SqliteCredentialRow[] }; close: () => void } | null = null;
	try {
		const sqlite = requireFromHere("node:sqlite") as {
			DatabaseSync?: new (path: string, opts?: { readOnly?: boolean }) => {
				prepare: (sql: string) => { all: () => SqliteCredentialRow[] };
				close: () => void;
			};
		};
		if (!sqlite.DatabaseSync) return [];
		db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
		const rows = db
			.prepare("SELECT integration_id, value, active, time_updated FROM credential WHERE integration_id IS NOT NULL ORDER BY COALESCE(active, 0) DESC, COALESCE(time_updated, 0) DESC")
			.all();
		const results: Array<{ provider: string; key: string }> = [];
		for (const row of rows) {
			if (typeof row.integration_id !== "string" || typeof row.value !== "string") continue;
			const provider = row.integration_id.trim();
			if (!provider || provider === "opencode") continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(row.value);
			} catch {
				continue;
			}
			const key = extractSecretFromEntry(parsed);
			if (key) results.push({ provider, key });
		}
		return results;
	} catch {
		// Older Node runtimes without node:sqlite or locked/older DB schemas fall back to auth.json.
		return [];
	} finally {
		try {
			db?.close();
		} catch {
			// Ignore close errors on read-only handle.
		}
	}
}

function discoverInternalKeys(options: ProviderQuotaDiscoveryOptions = {}): InternalProviderKey[] {
	const home = options.homeDir ?? homedir();
	const xdgData = options.xdgDataHome ?? (process.env.XDG_DATA_HOME || join(home, ".local", "share"));
	const xdgConfig = options.xdgConfigHome ?? (process.env.XDG_CONFIG_HOME || join(home, ".config"));
	const byProvider = new Map<string, {
		provider: string;
		label: string;
		source: ProviderAuthSource;
		hasLiveReader: boolean;
		candidates: KeyCandidate[];
		seenKeys: Set<string>;
	}>();

	const add = (rawId: string, source: ProviderAuthSource, key: string | null, baseUrl?: string): void => {
		if (!key) return;
		const id = canonicalProviderId(rawId);
		if (!id || id === "nan") return;
		let entry = byProvider.get(id);
		if (!entry) {
			entry = {
				provider: id,
				label: providerLabel(id),
				source,
				hasLiveReader: LIVE_READER_PROVIDERS.has(id),
				candidates: [],
				seenKeys: new Set(),
			};
			byProvider.set(id, entry);
		}
		if (!entry.seenKeys.has(key)) {
			entry.seenKeys.add(key);
			entry.candidates.push({ source, key, ...(baseUrl ? { baseUrl } : {}) });
		}
	};

	if (options.readPodaKey && options.podaKeyProviders) {
		for (const rawId of options.podaKeyProviders) {
			try {
				add(rawId, "poda-keys", options.readPodaKey(rawId));
			} catch {
				// Unreadable key is skipped without surfacing DPAPI details.
			}
		}
	}

	// CommandCode stores its primary API key at top level `apiKey` (and may hold coding-plan keys beside it).
	const cmdcObj = readAuthObject(join(home, ".commandcode", "auth.json"));
	if (cmdcObj) {
		const apiKey = typeof cmdcObj.apiKey === "string" && cmdcObj.apiKey.trim().length >= 8 ? cmdcObj.apiKey.trim() : null;
		add("commandcode", "commandcode-auth", apiKey);
		const mmKey = extractSecretFromEntry(cmdcObj["minimax-coding-plan"]);
		add("minimax-coding-plan", "commandcode-auth", mmKey);
	}

	// OpenCode config may define custom providers (e.g. OpenDesign) with options.baseURL + options.apiKey.
	for (const cfgPath of [join(xdgConfig, "opencode", "opencode.jsonc"), join(xdgConfig, "opencode", "opencode.json")]) {
		const cfg = readAuthObject(cfgPath);
		const providers = asRecord(cfg?.provider);
		if (!providers) continue;
		for (const [rawId, pRaw] of Object.entries(providers)) {
			if (!/open[-_]?design/i.test(rawId)) continue;
			const opts = asRecord(asRecord(pRaw)?.options);
			const key = extractSecretFromEntry(opts);
			const baseUrl = typeof opts?.baseURL === "string" && /^https:\/\//i.test(opts.baseURL.trim()) ? opts.baseURL.trim().replace(/\/+$/, "") : undefined;
			if (key && baseUrl) add("opendesign", "opencode-config", key, baseUrl);
		}
	}

	// Optional env key for Vercel AI Gateway (never logged or returned).
	const vercelKey = process.env.AI_GATEWAY_API_KEY?.trim();
	if (vercelKey && vercelKey.length >= 8) {
		add("vercel", "env", vercelKey);
	}

	// OpenCode v2 stores active/rotated credentials in SQLite `opencode.db` before legacy `auth.json`.
	for (const cred of readOpenCodeDbCredentials(join(xdgData, "opencode", "opencode.db"))) {
		add(cred.provider, "opencode-db", cred.key);
	}

	// OpenCode stores provider keys under XDG_DATA_HOME (or XDG_CONFIG_HOME on older builds).
	for (const path of [join(xdgData, "opencode", "auth.json"), join(xdgConfig, "opencode", "auth.json")]) {
		const obj = readAuthObject(path);
		if (!obj) continue;
		for (const [rawId, entry] of Object.entries(obj)) {
			add(rawId, "opencode-auth", extractSecretFromEntry(entry));
		}
	}

	// Pi agent stores provider keys under ~/.pi/agent/auth.json.
	const piObj = readAuthObject(join(home, ".pi", "agent", "auth.json"));
	if (piObj) {
		for (const [rawId, entry] of Object.entries(piObj)) {
			add(rawId, "pi-auth", extractSecretFromEntry(entry));
		}
	}

	return [...byProvider.values()]
		.map(({ seenKeys: _seen, ...rest }) => rest)
		.sort((a, b) => {
			if (a.hasLiveReader !== b.hasLiveReader) return a.hasLiveReader ? -1 : 1;
			return a.provider.localeCompare(b.provider);
		});
}

/** Lists providers with registered credentials on this machine without ever returning any secret. */
export function discoverRegisteredProviders(options: ProviderQuotaDiscoveryOptions = {}): RegisteredProviderRef[] {
	return discoverInternalKeys(options).map(({ provider, label, source, hasLiveReader }) => ({
		provider,
		label,
		source,
		hasLiveReader,
	}));
}

function unknownReading(ref: RegisteredProviderRef, reason: string, now: number): ProviderQuotaReading {
	return {
		provider: ref.provider,
		label: ref.label,
		source: ref.source,
		billingModel: null,
		windows: [],
		balance: null,
		spend: null,
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: reason,
	};
}

// ------------------------------------------------------------ OpenCode Go

/**
 * Parses `GET https://opencode.ai/zen/go/v1/usage`.
 * The endpoint reports USED percentages under `usage.{rolling,weekly,monthly}`.
 */
export function parseOpenCodeGoUsagePayload(payload: unknown, now: number, source: ProviderAuthSource = "opencode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider: "opencode-go", label: providerLabel("opencode-go"), source, hasLiveReader: true };
	const root = asRecord(payload);
	const usage = asRecord(root?.usage);
	if (!usage) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);

	const windows: ProviderQuotaWindow[] = [];
	const specs: readonly (readonly [string, string, string])[] = [
		["5h", "5h", "rolling"],
		["week", "semana", "weekly"],
		["month", "mes", "monthly"],
	];
	for (const [id, label, key] of specs) {
		const raw = asRecord(usage[key]);
		if (!raw) continue;
		const used = num(raw.percent);
		const usedPercent = used === null ? null : clampPercent(used);
		const remainingPercent = usedPercent === null ? null : clampPercent(100 - usedPercent);
		const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim() : null;
		windows.push({
			id,
			label,
			remainingPercent,
			usedPercent,
			resetsAt: resetIsoFromValue(raw.resetsAt ?? raw.resetAt ?? raw.reset_at, now),
			...(status ? { status } : {}),
		});
	}

	if (!windows.some((w) => w.remainingPercent !== null)) {
		return unknownReading(ref, REASON_NO_QUOTA_DATA, now);
	}

	return {
		provider: "opencode-go",
		label: ref.label,
		source,
		billingModel: "subscription",
		windows,
		balance: null,
		spend: null,
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

// ------------------------------------------------------------- OpenRouter

/**
 * Parses `GET https://openrouter.ai/api/v1/key`.
 * Explicitly drops `data.label`, because OpenRouter may include a key prefix there.
 */
export function parseOpenRouterKeyPayload(payload: unknown, now: number, source: ProviderAuthSource = "opencode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider: "openrouter", label: providerLabel("openrouter"), source, hasLiveReader: true };
	const root = asRecord(payload);
	const data = asRecord(root?.data);
	if (!data) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);

	const limit = nonNegNum(data.limit);
	const limitRemaining = nonNegNum(data.limit_remaining);
	const limitReset = typeof data.limit_reset === "string" && data.limit_reset.trim() ? data.limit_reset.trim() : null;
	const total = nonNegNum(data.usage);
	const daily = nonNegNum(data.usage_daily);
	const weekly = nonNegNum(data.usage_weekly);
	const monthly = nonNegNum(data.usage_monthly);

	const windows: ProviderQuotaWindow[] = [];
	if (limit !== null && limit > 0 && limitRemaining !== null) {
		const remainingPercent = clampPercent((limitRemaining / limit) * 100);
		windows.push({
			id: limitReset ?? "limit",
			label: limitReset === "daily" ? "día" : limitReset === "weekly" ? "semana" : limitReset === "monthly" ? "mes" : "límite",
			remainingPercent,
			usedPercent: clampPercent(100 - remainingPercent),
			resetsAt: null,
		});
	}

	const freeReq = asRecord(data.free_model_daily_requests);
	const freeLimit = nonNegNum(freeReq?.limit);
	const freeRemaining = nonNegNum(freeReq?.remaining);
	const freeUsed = nonNegNum(freeReq?.used);
	if (freeLimit !== null && freeLimit > 0) {
		const rem = freeRemaining ?? (freeUsed !== null ? Math.max(0, freeLimit - freeUsed) : null);
		if (rem !== null) {
			const remainingPercent = clampPercent((rem / freeLimit) * 100);
			windows.push({
				id: "free-day",
				label: "gratis/día",
				remainingPercent,
				usedPercent: clampPercent(100 - remainingPercent),
				resetsAt: null,
			});
		}
	}

	const hasAnyNumber =
		windows.length > 0 ||
		limit !== null ||
		limitRemaining !== null ||
		total !== null ||
		daily !== null ||
		weekly !== null ||
		monthly !== null;
	if (!hasAnyNumber) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);

	const usedUsd = limit !== null && limitRemaining !== null ? roundMoney(Math.max(0, limit - limitRemaining)) : total !== null ? roundMoney(total) : null;
	const balance: ProviderQuotaBalance | null =
		limit !== null || limitRemaining !== null
			? {
					unit: "usd",
					remaining: limitRemaining !== null ? roundMoney(limitRemaining) : null,
					used: usedUsd,
					limit: limit !== null ? roundMoney(limit) : null,
					reset: limitReset,
					detail: data.is_free_tier === true ? "plan gratuito" : null,
				}
			: data.is_free_tier === true
				? { unit: "usd", remaining: null, used: usedUsd, limit: null, detail: "plan gratuito" }
				: null;

	const spend: ProviderQuotaSpend | null =
		daily !== null || weekly !== null || monthly !== null || total !== null
			? {
					unit: "usd",
					daily: daily !== null ? roundMoney(daily) : null,
					weekly: weekly !== null ? roundMoney(weekly) : null,
					monthly: monthly !== null ? roundMoney(monthly) : null,
					total: total !== null ? roundMoney(total) : null,
				}
			: null;

	return {
		provider: "openrouter",
		label: ref.label,
		source,
		billingModel: "api",
		windows,
		balance,
		spend,
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

// ------------------------------------------------------------ CommandCode

/**
 * Parses `GET https://api.commandcode.ai/alpha/billing/credits`, including the
 * credit buckets (`monthlyCredits`, `purchasedCredits`, `freeCredits`) when present.
 */
export function parseCommandCodeCreditsDetail(payload: unknown, now: number, source: ProviderAuthSource = "commandcode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider: "commandcode", label: providerLabel("commandcode"), source, hasLiveReader: true };
	const root = asRecord(payload);
	const credits = asRecord(root?.credits);
	const limits = asRecord(root?.windowLimits ?? credits?.windowLimits);

	const windows: ProviderQuotaWindow[] = [];
	if (limits) {
		for (const [id, label, key] of [
			["5h", "5h", "fiveHour"],
			["week", "semana", "weekly"],
		] as const) {
			const raw = asRecord(limits[key]);
			if (!raw) continue;
			const used = nonNegNum(raw.used);
			const cap = nonNegNum(raw.cap);
			const usedPercent = used !== null && cap !== null && cap > 0 ? clampPercent((used / cap) * 100) : null;
			const remainingPercent = usedPercent === null ? null : clampPercent(100 - usedPercent);
			windows.push({
				id,
				label,
				remainingPercent,
				usedPercent,
				resetsAt: resetIsoFromValue(raw.resetAt, now),
			});
		}
	}

	const monthly = nonNegNum(credits?.monthlyCredits);
	const purchased = nonNegNum(credits?.purchasedCredits);
	const free = nonNegNum(credits?.freeCredits);
	let balance: ProviderQuotaBalance | null = null;
	if (monthly !== null || purchased !== null || free !== null) {
		const parts: string[] = [];
		if (monthly !== null) parts.push(`plan ${roundMoney(monthly)}`);
		if (purchased !== null) parts.push(`comprados ${roundMoney(purchased)}`);
		if (free !== null) parts.push(`gratis ${roundMoney(free)}`);
		const remaining = roundMoney((monthly ?? 0) + (purchased ?? 0) + (free ?? 0));
		balance = {
			unit: "credits",
			remaining,
			used: null,
			limit: null,
			detail: parts.join(" · "),
		};
	}

	if (!windows.some((w) => w.remainingPercent !== null) && !balance) {
		return unknownReading(ref, REASON_NO_QUOTA_DATA, now);
	}

	return {
		provider: "commandcode",
		label: ref.label,
		source,
		billingModel: "plan",
		windows,
		balance,
		spend: null,
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

// ------------------------------------------------------------- MiniMax

/** Parses `GET https://www.minimax.io/v1/api/openplatform/coding_plan/remains`. */
export function parseMinimaxRemainsPayload(payload: unknown, now: number, provider = "minimax", source: ProviderAuthSource = "commandcode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider, label: providerLabel(provider), source, hasLiveReader: true };
	const root = asRecord(payload);
	const baseResp = asRecord(root?.base_resp);
	const code = num(baseResp?.status_code);
	if (code !== null && code !== 0) {
		const msg = typeof baseResp?.status_msg === "string" && baseResp.status_msg.trim() ? baseResp.status_msg.trim() : `código ${code}`;
		return unknownReading(ref, /no active/i.test(msg) ? "sin plan activo" : msg, now);
	}
	const list = Array.isArray(root?.model_remains) ? root.model_remains : [];
	const windows: ProviderQuotaWindow[] = [];
	for (const item of list) {
		const rec = asRecord(item);
		if (!rec) continue;
		const total = nonNegNum(rec.current_interval_total_count);
		// MiniMax reports REMAINING count under `current_interval_usage_count` on this endpoint.
		const remaining = nonNegNum(rec.current_interval_usage_count);
		if (total === null || total <= 0 || remaining === null) continue;
		const remainingPercent = clampPercent((remaining / total) * 100);
		const modelName = typeof rec.model_name === "string" && rec.model_name.trim() ? rec.model_name.trim() : "plan";
		windows.push({
			id: modelName.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
			label: modelName,
			remainingPercent,
			usedPercent: clampPercent(100 - remainingPercent),
			resetsAt: resetIsoFromValue(rec.end_time, now),
		});
		if (windows.length >= 3) break;
	}
	if (windows.length === 0) return unknownReading(ref, "sin plan activo", now);
	return { provider, label: ref.label, source, billingModel: "subscription", windows, balance: null, spend: null, capturedAt: new Date(now).toISOString(), stale: false, unknownReason: null };
}

// ------------------------------------------------------------ Kimi Coding

/** Parses `GET https://api.kimi.com/coding/v1/usages`. */
export function parseKimiUsagePayload(payload: unknown, now: number, source: ProviderAuthSource = "opencode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider: "kimi-coding", label: providerLabel("kimi-coding"), source, hasLiveReader: true };
	const root = asRecord(payload);
	if (!root || Object.keys(root).length === 0) return unknownReading(ref, "sin plan activo", now);
	const windows: ProviderQuotaWindow[] = [];
	const usage = asRecord(root.usage);
	if (usage) {
		const limit = nonNegNum(usage.limit);
		const remaining = nonNegNum(usage.remaining);
		if (limit !== null && limit > 0 && remaining !== null) {
			const remainingPercent = clampPercent((remaining / limit) * 100);
			windows.push({ id: "week", label: "semana", remainingPercent, usedPercent: clampPercent(100 - remainingPercent), resetsAt: resetIsoFromValue(usage.resetTime ?? usage.reset_time, now) });
		}
	}
	const limits = Array.isArray(root.limits) ? root.limits : [];
	for (const item of limits) {
		const detail = asRecord(asRecord(item)?.detail);
		if (!detail) continue;
		const limit = nonNegNum(detail.limit);
		const remaining = nonNegNum(detail.remaining);
		if (limit === null || limit <= 0 || remaining === null) continue;
		const remainingPercent = clampPercent((remaining / limit) * 100);
		windows.push({ id: "5h", label: "5h", remainingPercent, usedPercent: clampPercent(100 - remainingPercent), resetsAt: resetIsoFromValue(detail.resetTime ?? detail.reset_time, now) });
	}
	if (windows.length === 0) return unknownReading(ref, "sin plan activo", now);
	return { provider: "kimi-coding", label: ref.label, source, billingModel: "subscription", windows, balance: null, spend: null, capturedAt: new Date(now).toISOString(), stale: false, unknownReason: null };
}

// ------------------------------------------------------------ Z.ai / GLM

/** Parses `GET https://api.z.ai/api/monitor/usage/quota/limit`. */
export function parseZaiQuotaPayload(payload: unknown, now: number, provider = "zai-coding", source: ProviderAuthSource = "opencode-auth"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider, label: providerLabel(provider), source, hasLiveReader: true };
	const root = asRecord(payload);
	if (!root) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);
	if (root.success === false) {
		const msg = typeof root.msg === "string" && root.msg.trim() ? root.msg.trim() : "sin plan activo";
		return unknownReading(ref, msg, now);
	}
	const data = asRecord(root.data);
	const limits = Array.isArray(data?.limits) ? data.limits : [];
	const windows: ProviderQuotaWindow[] = [];
	for (const item of limits) {
		const rec = asRecord(item);
		if (!rec) continue;
		const pct = num(rec.percentage);
		if (pct === null) continue;
		const usedPercent = clampPercent(pct);
		const remainingPercent = clampPercent(100 - usedPercent);
		const kind = typeof rec.type === "string" ? rec.type : "plan";
		const id = /TIME/i.test(kind) ? "week" : "5h";
		const label = id === "week" ? "semana" : "5h";
		windows.push({ id, label, remainingPercent, usedPercent, resetsAt: resetIsoFromValue(rec.nextResetTime ?? rec.resetTime, now) });
	}
	if (windows.length === 0) return unknownReading(ref, "sin plan activo", now);
	return { provider, label: ref.label, source, billingModel: "subscription", windows, balance: null, spend: null, capturedAt: new Date(now).toISOString(), stale: false, unknownReason: null };
}

// --------------------------------------------------------- Vercel AI Gateway

function parseMoney(value: unknown): number | null {
	const parsed = typeof value === "string" ? Number.parseFloat(value) : num(value);
	return parsed !== null && Number.isFinite(parsed) ? parsed : null;
}

/** Parses `GET https://ai-gateway.vercel.sh/v1/credits`. */
export function parseVercelCreditsPayload(payload: unknown, now: number, source: ProviderAuthSource = "env"): ProviderQuotaReading {
	const ref: RegisteredProviderRef = { provider: "vercel", label: providerLabel("vercel"), source, hasLiveReader: true };
	const root = asRecord(payload);
	if (!root) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);
	const tokenPass = asRecord(root.token_pass);
	const rawBal = parseMoney(root.balance);
	const rawUsed = parseMoney(root.total_used);
	const passRemaining = parseMoney(tokenPass?.remaining);
	const passGranted = parseMoney(tokenPass?.granted);
	const remaining = passRemaining !== null ? roundMoney(passRemaining) : rawBal !== null ? roundMoney(rawBal) : null;
	const used = rawUsed !== null ? roundMoney(rawUsed) : null;
	const limit = passGranted !== null && passGranted > 0 ? roundMoney(passGranted) : null;
	const windows: ProviderQuotaWindow[] = [];
	const passWindow = asRecord(tokenPass?.window);
	const winLimit = parseMoney(passWindow?.limit);
	const winUsed = parseMoney(passWindow?.used);
	if (winLimit !== null && winLimit > 0 && winUsed !== null && winUsed >= 0) {
		const usedPercent = clampPercent((winUsed / winLimit) * 100);
		windows.push({
			id: "5h",
			label: "5h",
			remainingPercent: clampPercent(100 - usedPercent),
			usedPercent,
			resetsAt: resetIsoFromValue(passWindow?.resets_at ?? passWindow?.resetAt, now),
		});
	}
	if (remaining === null && used === null && windows.length === 0) return unknownReading(ref, REASON_NO_QUOTA_DATA, now);
	return {
		provider: "vercel",
		label: ref.label,
		source,
		billingModel: "api",
		windows,
		balance: {
			unit: "usd",
			remaining,
			used,
			limit,
			reset: resetIsoFromValue(tokenPass?.resets_at, now),
		},
		spend: used !== null ? { unit: "usd", daily: null, weekly: null, monthly: null, total: used } : null,
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

// ------------------------------------------------------------ HTTP + cache

interface ProviderQuotaCacheFile {
	readonly version: 1;
	readonly cachedAt: string;
	readonly readings: ProviderQuotaReading[];
}

function isUsableReading(value: unknown): value is ProviderQuotaReading {
	const obj = asRecord(value);
	return (
		!!obj &&
		typeof obj.provider === "string" &&
		typeof obj.label === "string" &&
		typeof obj.source === "string" &&
		Array.isArray(obj.windows) &&
		typeof obj.capturedAt === "string"
	);
}

export function readProviderQuotaCacheIfFresh(cachePath: string, now: number, ttlMs: number): ProviderQuotaReading[] | null {
	const cached = readJsonFile<ProviderQuotaCacheFile>(cachePath);
	if (cached?.version !== 1 || !Array.isArray(cached.readings)) return null;
	const age = now - Date.parse(cached.cachedAt);
	if (!Number.isFinite(age) || age < 0 || age >= ttlMs) return null;
	const usable = cached.readings.filter(isUsableReading);
	if (usable.length === 0) return null;
	return usable.map((reading) => ({ ...reading, stale: true }));
}

function writeProviderQuotaCache(cachePath: string, readings: ProviderQuotaReading[], now: number): void {
	try {
		writeJsonAtomic(cachePath, {
			version: 1,
			cachedAt: new Date(now).toISOString(),
			readings,
		} satisfies ProviderQuotaCacheFile);
	} catch {
		// Cache write failure never fails quota display.
	}
}

function httpErrorReason(status: number, body?: string): string {
	if (status === 401 || status === 403) {
		if (body && /api_key_expired/i.test(body)) return `clave expirada (HTTP ${status})`;
		return `${REASON_UNAUTHORIZED} (HTTP ${status})`;
	}
	if (status === 404) return `${REASON_NOT_FOUND} (HTTP ${status})`;
	return `${REASON_ENDPOINT} (HTTP ${status})`;
}

async function fetchProviderReading(entry: InternalProviderKey, now: number, fetchImpl: typeof fetch): Promise<ProviderQuotaReading> {
	if (entry.candidates.length === 0) return unknownReading(entry, REASON_NO_KEY, now);

	if (entry.provider === "opendesign") {
		const candidate = entry.candidates.find((c) => c.baseUrl);
		if (!candidate?.baseUrl) {
			const fallback = entry.candidates[0];
			return unknownReading(fallback ? { ...entry, source: fallback.source } : entry, REASON_NO_BASE_URL, now);
		}
		try {
			const res = await fetchImpl(`${candidate.baseUrl}/models`, {
				headers: { Authorization: `Bearer ${candidate.key}`, Accept: "application/json" },
				signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
			});
			if (!res.ok) return unknownReading({ ...entry, source: candidate.source }, httpErrorReason(res.status), now);
			return {
				provider: "opendesign",
				label: entry.label,
				source: candidate.source,
				billingModel: null,
				windows: [],
				balance: null,
				spend: null,
				capturedAt: new Date(now).toISOString(),
				stale: false,
				unknownReason: null,
			};
		} catch {
			return unknownReading({ ...entry, source: candidate.source }, REASON_NETWORK, now);
		}
	}

	const endpoint =
		entry.provider === "opencode-go"
			? "https://opencode.ai/zen/go/v1/usage"
			: entry.provider === "openrouter"
				? "https://openrouter.ai/api/v1/key"
				: entry.provider === "commandcode"
					? "https://api.commandcode.ai/alpha/billing/credits"
					: entry.provider === "minimax" || entry.provider === "minimax-coding-plan"
						? "https://www.minimax.io/v1/api/openplatform/coding_plan/remains"
						: entry.provider === "kimi-coding"
							? "https://api.kimi.com/coding/v1/usages"
							: entry.provider === "zai-coding" || entry.provider === "zai"
								? "https://api.z.ai/api/monitor/usage/quota/limit"
								: entry.provider === "vercel"
									? "https://ai-gateway.vercel.sh/v1/credits"
									: null;
	if (!endpoint) return unknownReading(entry, REASON_NO_READER, now);

	let lastFailure: ProviderQuotaReading | null = null;
	for (const candidate of entry.candidates) {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${candidate.key}`,
			Accept: "application/json",
			...(entry.provider === "opencode-go" ? { "User-Agent": "opencode/1.0" } : {}),
		};
		try {
			const res = await fetchImpl(endpoint, { headers, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
			if (!res.ok) {
				const errBody = res.status === 401 || res.status === 403 ? await res.text().catch(() => "") : "";
				lastFailure = unknownReading({ ...entry, source: candidate.source }, httpErrorReason(res.status, errBody), now);
				// Try another registered store when this copy of the key is stale or revoked.
				if (res.status === 401 || res.status === 403) continue;
				return lastFailure;
			}
			const payload = await res.json();
			if (entry.provider === "opencode-go") return parseOpenCodeGoUsagePayload(payload, now, candidate.source);
			if (entry.provider === "openrouter") return parseOpenRouterKeyPayload(payload, now, candidate.source);
			if (entry.provider === "minimax" || entry.provider === "minimax-coding-plan") return parseMinimaxRemainsPayload(payload, now, entry.provider, candidate.source);
			if (entry.provider === "kimi-coding") return parseKimiUsagePayload(payload, now, candidate.source);
			if (entry.provider === "zai-coding" || entry.provider === "zai") return parseZaiQuotaPayload(payload, now, entry.provider, candidate.source);
			if (entry.provider === "vercel") return parseVercelCreditsPayload(payload, now, candidate.source);
			return parseCommandCodeCreditsDetail(payload, now, candidate.source);
		} catch {
			return unknownReading({ ...entry, source: candidate.source }, REASON_NETWORK, now);
		}
	}
	return lastFailure ?? unknownReading(entry, REASON_NO_KEY, now);
}

/**
 * Queries live quotas (free HTTPS GET only, never a model call) for every
 * registered provider with a known usage endpoint, and lists the remaining
 * registered providers with an explicit reason instead of omitting them.
 */
export async function readProviderQuotaReadings(options: ReadProviderQuotaOptions = {}): Promise<ProviderQuotaReading[]> {
	const now = options.now ?? Date.now();
	const ttlMs = options.ttlMs ?? PROVIDER_QUOTA_CACHE_TTL_MS;
	const cachePath = options.cachePath ?? PROVIDER_QUOTA_CACHE_PATH;

	if (!options.fresh && options.only === undefined) {
		const cached = readProviderQuotaCacheIfFresh(cachePath, now, ttlMs);
		if (cached) return cached;
	}

	const podaKeys = new Map<string, string | null>();
	for (const id of options.readPodaKey ? (options.podaKeyProviders ?? []) : []) {
		// An unreadable key is skipped without telling why.
		if (options.only === undefined || canonicalProviderId(id) === options.only) podaKeys.set(id, await Promise.resolve(id).then(options.readPodaKey).catch(() => null));
	}
	const keys = discoverInternalKeys({ ...options, readPodaKey: (id) => podaKeys.get(id) ?? null }).filter((entry) => options.only === undefined || entry.provider === options.only);
	if (keys.length === 0) return [];

	// Unit tests must never hit real vendor accounts unless fetchImpl is injected.
	const fetchImpl = options.fetchImpl ?? (process.env.NODE_TEST_CONTEXT ? undefined : fetch);

	const readings = await Promise.all(
		keys.map((entry) => {
			if (!entry.hasLiveReader) return Promise.resolve(unknownReading(entry, REASON_NO_READER, now));
			if (!fetchImpl) return Promise.resolve(unknownReading(entry, REASON_NETWORK, now));
			return fetchProviderReading(entry, now, fetchImpl);
		}),
	);

	if (options.only === undefined) writeProviderQuotaCache(cachePath, readings, now);
	return readings;
}

// -------------------------------------------------- PODA token usage rollup

export interface TokenUsageBucket {
	readonly harness: string;
	readonly model: string | null;
	readonly runs: number;
	readonly reportedRuns: number;
	readonly input: number;
	readonly output: number;
	readonly total: number;
	readonly last24hRuns: number;
	readonly last24hTotal: number;
}

export interface TokenUsageSummary {
	readonly totalRuns: number;
	readonly totalInput: number;
	readonly totalOutput: number;
	readonly totalTokens: number;
	readonly last24hRuns: number;
	readonly last24hTokens: number;
	readonly byModel: readonly TokenUsageBucket[];
}

export function summarizeDelegationTokens(records: readonly PodaDelegationRecord[], nowMs = Date.now()): TokenUsageSummary {
	const cutoff = nowMs - DAY_MS;
	const buckets = new Map<string, {
		harness: string;
		model: string | null;
		runs: number;
		reportedRuns: number;
		input: number;
		output: number;
		last24hRuns: number;
		last24hTotal: number;
	}>();

	let totalRuns = 0;
	let totalInput = 0;
	let totalOutput = 0;
	let last24hRuns = 0;
	let last24hTokens = 0;

	for (const rec of records) {
		if (rec.kind !== "run") continue;
		const harness = typeof rec.harness === "string" && rec.harness.trim() ? rec.harness.trim() : "desconocido";
		const model = typeof rec.model === "string" && rec.model.trim() ? rec.model.trim() : null;
		const key = `${harness}\0${model ?? ""}`;
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { harness, model, runs: 0, reportedRuns: 0, input: 0, output: 0, last24hRuns: 0, last24hTotal: 0 };
			buckets.set(key, bucket);
		}
		bucket.runs += 1;
		totalRuns += 1;

		const ts = Date.parse(rec.at);
		const isRecent = Number.isFinite(ts) && ts >= cutoff && ts <= nowMs + 60_000;
		if (isRecent) {
			bucket.last24hRuns += 1;
			last24hRuns += 1;
		}

		const inp = typeof rec.tokens?.input === "number" && Number.isFinite(rec.tokens.input) && rec.tokens.input > 0 ? Math.round(rec.tokens.input) : 0;
		const out = typeof rec.tokens?.output === "number" && Number.isFinite(rec.tokens.output) && rec.tokens.output > 0 ? Math.round(rec.tokens.output) : 0;
		if (inp > 0 || out > 0) {
			bucket.reportedRuns += 1;
			bucket.input += inp;
			bucket.output += out;
			totalInput += inp;
			totalOutput += out;
			if (isRecent) {
				bucket.last24hTotal += inp + out;
				last24hTokens += inp + out;
			}
		}
	}

	const byModel: TokenUsageBucket[] = [...buckets.values()]
		.map((b) => ({ ...b, total: b.input + b.output }))
		.sort((a, b) => b.total - a.total || b.runs - a.runs || a.harness.localeCompare(b.harness));

	return {
		totalRuns,
		totalInput,
		totalOutput,
		totalTokens: totalInput + totalOutput,
		last24hRuns,
		last24hTokens,
		byModel,
	};
}

// ----------------------------------------------------------------- format

function shortTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(Math.round(tokens));
}

function fmtUsd(value: number): string {
	return `$${value.toFixed(value >= 1 ? 2 : 4)}`;
}

function fmtReset(iso: string | null, nowMs: number): string {
	if (!iso) return "";
	const secs = Math.max(0, Math.round((Date.parse(iso) - nowMs) / 1000));
	if (secs < 90) return ` (reinicia en ${secs}s)`;
	const mins = Math.round(secs / 60);
	if (mins < 90) return ` (reinicia en ${mins}m)`;
	const hours = Math.floor(mins / 60);
	const rem = mins % 60;
	if (hours < 36) return ` (reinicia en ${hours}h${rem ? ` ${rem}m` : ""})`;
	return ` (reinicia en ${Math.round(hours / 24)}d)`;
}

/** Formats provider-key quotas and PODA delegation token totals for `/cuota`. */
export function formatProviderQuotaReport(
	readings: readonly ProviderQuotaReading[],
	summary: TokenUsageSummary,
	nowMs = Date.now(),
): string[] {
	const lines: string[] = [];

	lines.push("", "PROVEEDORES CON CLAVE");
	if (readings.length === 0) {
		lines.push("  sin claves de proveedor registradas");
	} else {
		for (const reading of readings) {
			const head = reading.label.padEnd(16);
			const cache = reading.stale ? " (de caché)" : "";
			if (reading.unknownReason) {
				lines.push(`  ${head} ${reading.unknownReason}${cache}`);
				continue;
			}
			const parts: string[] = [];
			for (const w of reading.windows) {
				const pct = w.remainingPercent === null ? "?" : `${Math.round(w.remainingPercent)} %`;
				const flag = w.status && w.status !== "ok" ? ` [${w.status}]` : "";
				parts.push(`${w.label} ${pct}${flag}${fmtReset(w.resetsAt, nowMs)}`);
			}
			if (reading.balance) {
				const b = reading.balance;
				if (b.unit === "usd") {
					if (b.remaining !== null && b.limit !== null) parts.push(`saldo ${fmtUsd(b.remaining)} / ${fmtUsd(b.limit)}`);
					else if (b.remaining !== null) parts.push(`saldo ${fmtUsd(b.remaining)}`);
					else if (b.detail) parts.push(b.detail);
				} else if (b.remaining !== null) {
					parts.push(`créditos ${b.remaining}${b.detail ? ` (${b.detail})` : ""}`);
				}
			}
			if (reading.spend && reading.spend.unit === "usd") {
				const sParts: string[] = [];
				if (reading.spend.daily !== null) sParts.push(`hoy ${fmtUsd(reading.spend.daily)}`);
				if (reading.spend.weekly !== null) sParts.push(`7d ${fmtUsd(reading.spend.weekly)}`);
				if (reading.spend.monthly !== null) sParts.push(`mes ${fmtUsd(reading.spend.monthly)}`);
				if (sParts.length > 0) parts.push(`gasto ${sParts.join(", ")}`);
			}
			lines.push(`  ${head} ${parts.join(" · ") || "sin datos"}${cache}`);
		}
	}

	lines.push("", "TOKENS USADOS (delegaciones PODA)");
	if (summary.totalRuns === 0) {
		lines.push("  sin delegaciones registradas todavía");
	} else {
		lines.push(
			`  total ${shortTokens(summary.totalTokens)} tok (${summary.totalRuns} ejecuciones · ${shortTokens(summary.totalInput)} in / ${shortTokens(summary.totalOutput)} out) · 24h: ${shortTokens(summary.last24hTokens)} tok (${summary.last24hRuns})`,
		);
		for (const b of summary.byModel.slice(0, 12)) {
			const name = b.model ? `${b.harness} · ${b.model}` : b.harness;
			const tok = b.total > 0 ? `${shortTokens(b.total)} tok (${shortTokens(b.input)} in / ${shortTokens(b.output)} out)` : "sin reporte de tokens";
			const recent = b.last24hTotal > 0 ? ` · 24h ${shortTokens(b.last24hTotal)}` : "";
			lines.push(`  ${name.padEnd(36)} ${String(b.runs).padStart(3)} runs · ${tok}${recent}`);
		}
		if (summary.byModel.length > 12) {
			lines.push(`  … y ${summary.byModel.length - 12} más`);
		}
	}

	return lines;
}
