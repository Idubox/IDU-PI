import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Local lookup for real model context windows and API-equivalent pricing.
 *
 * Reads OpenCode's cached models.dev catalog (`~/.cache/opencode/models.json`)
 * lazily in memory with zero network calls. Never throws and never guesses a
 * window when the catalog is absent or does not list the model.
 */

export interface ModelCostRates {
	/** USD per 1M fresh input tokens. */
	readonly input: number;
	/** USD per 1M output tokens. */
	readonly output: number;
	/** USD per 1M cache-read tokens. */
	readonly cacheRead: number;
}

export interface ModelCatalogEntry {
	readonly contextLimit: number | null;
	readonly outputLimit: number | null;
	readonly cost: ModelCostRates | null;
}

const EMPTY_ENTRY: ModelCatalogEntry = Object.freeze({ contextLimit: null, outputLimit: null, cost: null });

interface CatalogCache {
	readonly path: string;
	readonly mtimeMs: number;
	readonly exact: Map<string, ModelCatalogEntry>;
	readonly byModelId: Map<string, ModelCatalogEntry>;
}

let cachedCatalog: CatalogCache | null = null;

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const posInt = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null);

function defaultCatalogPath(): string {
	return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "opencode", "models.json");
}

function readCatalog(catalogPath: string): CatalogCache | null {
	try {
		if (!existsSync(catalogPath)) return null;
		const mtimeMs = statSync(catalogPath).mtimeMs;
		if (cachedCatalog && cachedCatalog.path === catalogPath && cachedCatalog.mtimeMs === mtimeMs) {
			return cachedCatalog;
		}
		const raw = JSON.parse(readFileSync(catalogPath, "utf8")) as Record<string, unknown>;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		const exact = new Map<string, ModelCatalogEntry>();
		const byModelId = new Map<string, ModelCatalogEntry>();
		for (const [providerId, providerRaw] of Object.entries(raw)) {
			if (!providerRaw || typeof providerRaw !== "object" || Array.isArray(providerRaw)) continue;
			const models = (providerRaw as { models?: unknown }).models;
			if (!models || typeof models !== "object" || Array.isArray(models)) continue;
			const provKey = providerId.toLowerCase();
			for (const [modelKey, modelRaw] of Object.entries(models as Record<string, unknown>)) {
				if (!modelRaw || typeof modelRaw !== "object" || Array.isArray(modelRaw)) continue;
				const obj = modelRaw as { id?: unknown; limit?: { context?: unknown; output?: unknown }; cost?: { input?: unknown; output?: unknown; cache_read?: unknown } };
				const contextLimit = posInt(obj.limit?.context);
				const outputLimit = posInt(obj.limit?.output);
				const inCost = num(obj.cost?.input);
				const outCost = num(obj.cost?.output);
				const cacheCost = num(obj.cost?.cache_read) ?? 0;
				const cost: ModelCostRates | null = inCost !== null || outCost !== null ? { input: inCost ?? 0, output: outCost ?? 0, cacheRead: cacheCost } : null;
				if (contextLimit === null && cost === null) continue;
				const entry: ModelCatalogEntry = { contextLimit, outputLimit, cost };
				const normKey = modelKey.toLowerCase();
				exact.set(`${provKey}/${normKey}`, entry);
				if (typeof obj.id === "string" && obj.id.trim()) exact.set(`${provKey}/${obj.id.trim().toLowerCase()}`, entry);
				if (!byModelId.has(normKey)) byModelId.set(normKey, entry);
			}
		}
		cachedCatalog = { path: catalogPath, mtimeMs, exact, byModelId };
		return cachedCatalog;
	} catch {
		return null;
	}
}

/**
 * Looks up a model's real context limit and pricing from OpenCode's local catalog.
 * Handles exact `provider/model` ids and strips trailing `-MMDD` / `-YYYYMMDD`
 * snapshot suffixes when the exact dated id is absent.
 */
export function lookupModelInfo(model: string, catalogPath: string = defaultCatalogPath()): ModelCatalogEntry {
	const clean = model.trim().toLowerCase();
	if (!clean || clean === "auto") return EMPTY_ENTRY;
	const catalog = readCatalog(catalogPath);
	if (!catalog) return EMPTY_ENTRY;

	const candidates = [clean];
	// e.g. vercel/deepseek/deepseek-v4.1-flash-1214 -> vercel/deepseek/deepseek-v4.1-flash
	const undated = clean.replace(/-(?:\d{4}|\d{8})$/, "");
	if (undated !== clean) candidates.push(undated);
	for (const candidate of candidates) {
		const hit = catalog.exact.get(candidate);
		if (hit) return hit;
	}
	// Fallback to bare model id (without leading provider prefix).
	for (const candidate of candidates) {
		const slash = candidate.indexOf("/");
		if (slash > 0) {
			const tail = candidate.slice(slash + 1);
			const tailHit = catalog.byModelId.get(tail);
			if (tailHit) return tailHit;
		}
		const direct = catalog.byModelId.get(candidate);
		if (direct) return direct;
	}
	return EMPTY_ENTRY;
}

/** Estimates API-equivalent USD cost for one turn when the CLI omits `reportedCostUsd`. */
export function estimateTurnCostUsd(
	model: string,
	tokens: { readonly input: number | null; readonly output: number | null } | null | undefined,
	cacheReadTokens?: number | null,
	catalogPath: string = defaultCatalogPath(),
): number | null {
	if (!tokens) return null;
	const info = lookupModelInfo(model, catalogPath);
	if (!info.cost) return null;
	const totalInput = typeof tokens.input === "number" && Number.isFinite(tokens.input) && tokens.input > 0 ? tokens.input : 0;
	const output = typeof tokens.output === "number" && Number.isFinite(tokens.output) && tokens.output > 0 ? tokens.output : 0;
	const cached = typeof cacheReadTokens === "number" && Number.isFinite(cacheReadTokens) && cacheReadTokens > 0 ? Math.min(cacheReadTokens, totalInput) : 0;
	const freshInput = Math.max(0, totalInput - cached);
	if (totalInput === 0 && output === 0) return null;
	const usd = (freshInput * info.cost.input + cached * info.cost.cacheRead + output * info.cost.output) / 1_000_000;
	return Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 100_000) / 100_000 : null;
}

/** Short human formatting for context limits: 1M, 1.05M, 200K, 128K. */
export function formatContextLimit(limit: number): string {
	if (limit >= 1_000_000) {
		const m = limit / 1_000_000;
		return m % 1 === 0 ? `${m.toFixed(0)}M` : `${m.toFixed(2).replace(/\.?0+$/, "")}M`;
	}
	if (limit >= 1_000) return `${Math.round(limit / 1_000)}K`;
	return String(limit);
}

export interface ResolvedContextWindow {
	/** Confirmed window, or null when it cannot be trusted. */
	readonly limit: number | null;
	/** 1-100, or null when the limit is unknown. */
	readonly percent: number | null;
}

/**
 * Resolves the context window in order of trust: report from the CLI, catalog by the real model id,
 * catalog by the configured name, unknown. A catalog window smaller than what was already measured is wrong.
 */
export function resolveContextWindow(options: {
	readonly context: number | null;
	readonly reportedLimit?: number | null;
	readonly modelId?: string | null;
	readonly configuredModel?: string | null;
	readonly catalogPath?: string;
}): ResolvedContextWindow {
	const positive = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);
	const context = typeof options.context === "number" && Number.isFinite(options.context) && options.context >= 0 ? options.context : null;
	let limit = positive(options.reportedLimit);
	let fromCatalog = false;
	if (limit === null && typeof options.modelId === "string" && options.modelId.trim()) {
		const found = lookupModelInfo(options.modelId.trim(), options.catalogPath).contextLimit;
		if (found !== null) {
			limit = found;
			fromCatalog = true;
		}
	}
	if (limit === null && typeof options.configuredModel === "string" && options.configuredModel.trim()) {
		const found = lookupModelInfo(options.configuredModel.trim(), options.catalogPath).contextLimit;
		if (found !== null) {
			limit = found;
			fromCatalog = true;
		}
	}
	if (fromCatalog && limit !== null && context !== null && context > limit) limit = null;
	const percent = context === null || limit === null ? null : Math.min(100, Math.max(1, Math.ceil((context / limit) * 100)));
	return { limit, percent };
}
