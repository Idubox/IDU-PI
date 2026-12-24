/**
 * Plan economics: list prices for a profile model, the cost of a run, and
 * how much of a subscription plan that run consumed.
 *
 * Everything here is data-driven. A missing price or a missing limit yields
 * null ("sin dato"), never an estimated number: the scorecard shows that a
 * value is unknown instead of inventing one.
 *
 * This module is pure for lookups: it reads local caches and never writes on its
 * own. `refreshModelsDevCache` is the explicit exception, invoked by the caller
 * before lookups so a run can be priced against fresh data.
 */

import { mkdirSync, readdirSync, statSync, writeFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getIduHome } from "../config-defaults.js";
import { readJsonFile } from "../json-file.js";
import type { TokenUsage } from "../types.js";
import { DEFAULT_PLAN_LIMITS, type PlanLimit, type PlanLimits } from "./plan-limits-data.js";

/** Source of the list-price catalog (S4). */
export const MODELS_DEV_URL = "https://models.dev/api.json";

export interface ModelPrice {
	/** USD per 1M uncached input tokens. */
	inputPer1M: number;
	/** USD per 1M output tokens. */
	outputPer1M: number;
	/** USD per 1M cache-read tokens, or null when the source has no cache rate. */
	cacheReadPer1M: number | null;
	/** USD per 1M cache-written tokens; absent when the source lists none. */
	cacheWritePer1M?: number;
	/** The same for a cache kept one hour, where it costs more. */
	cacheWrite1hPer1M?: number;
	/** Requests with more input than this cost more than these rates; absent when there is one price. */
	longContextOver?: number;
	source: "models.dev" | "commandcode-catalog";
}

/**
 * Token counts for one run, already mapped to billing semantics by the caller.
 * This module never guesses whether cache reads are included in the input
 * count: `uncachedInputTokens` is what is billed at the full input rate and
 * `cacheReadTokens` is what is billed at the cache rate.
 */
export interface RunTokens {
	uncachedInputTokens: number | null;
	cacheReadTokens: number | null;
	outputTokens: number | null;
	reasoningTokens: number | null;
}

export interface PlanShare {
	plan: string | null;
	limitUsd: number | null;
	sharePct: number | null;
	tasksPerMonth: number | null;
	asOf: string | null;
}

/** How long `<IDU_HOME>/cache/models-dev.json` stays valid. */
const MODELS_DEV_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

type JsonObject = Record<string, unknown>;

interface ModelsDevModel {
	id?: string;
	cost?: {
		input?: number;
		output?: number;
		cache_read?: number;
	};
}

interface ModelsDevProvider {
	models?: Record<string, ModelsDevModel>;
}

type ModelsDevJson = Record<string, ModelsDevProvider | undefined>;

function isObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeStat(filePath: string): Stats | null {
	try {
		return statSync(filePath);
	} catch {
		return null;
	}
}

function round6(value: number): number {
	return Math.round(value * 1e6) / 1e6;
}

function toModelPrice(cost: Record<string, unknown>, source: ModelPrice["source"], cacheKey: string): ModelPrice | null {
	const input = cost.input;
	const output = cost.output;
	if (typeof input !== "number" || typeof output !== "number") return null;
	const cacheRead = cost[cacheKey];
	const firstTier = Array.isArray(cost.tiers) && isObject(cost.tiers[0]) && isObject(cost.tiers[0].tier) ? cost.tiers[0].tier : null;
	const over = firstTier?.type === "context" ? firstTier.size : isObject(cost.context_over_200k) ? 200_000 : undefined;
	return {
		inputPer1M: input,
		outputPer1M: output,
		cacheReadPer1M: typeof cacheRead === "number" ? cacheRead : null,
		...extraRates(cost.cache_write, undefined, over),
		source,
	};
}

/** Rates that only some lists have. A zero is how a list says that it has none. */
function extraRates(cacheWrite: unknown, cacheWrite1h: unknown, over: unknown): Pick<ModelPrice, "cacheWritePer1M" | "cacheWrite1hPer1M" | "longContextOver"> {
	const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;
	return {
		...(positive(cacheWrite) ? { cacheWritePer1M: cacheWrite } : {}),
		...(positive(cacheWrite1h) ? { cacheWrite1hPer1M: cacheWrite1h } : {}),
		...(positive(over) ? { longContextOver: over } : {}),
	};
}

/**
 * Picks the models.dev data source in precedence order:
 * injected JSON (tests), fresh `<iduHome>/cache/models-dev.json`, the OpenCode
 * cache at `<homeDir>/.cache/opencode/models.json`.
 */
function selectModelsDevJson(injected: unknown, iduHome: string, homeDir: string, now: () => number, allowStale = false): ModelsDevJson | null {
	if (injected !== undefined) {
		return isObject(injected) ? (injected as ModelsDevJson) : null;
	}
	const iduCachePath = join(iduHome, "cache", "models-dev.json");
	const iduStat = safeStat(iduCachePath);
	if (iduStat && (allowStale || now() - iduStat.mtimeMs < MODELS_DEV_CACHE_TTL_MS)) {
		const fresh = readJsonFile<unknown>(iduCachePath);
		if (isObject(fresh)) return fresh as ModelsDevJson;
	}
	const openCodeCachePath = join(homeDir, ".cache", "opencode", "models.json");
	const openCodeCache = readJsonFile<unknown>(openCodeCachePath);
	return isObject(openCodeCache) ? (openCodeCache as ModelsDevJson) : null;
}

export interface RefreshModelsDevCacheOptions {
	iduHome?: string;
	fetchImpl?: typeof fetch;
	now?: () => number;
}

/**
 * Downloads the models.dev catalog into `<iduHome>/cache/models-dev.json` when
 * the file is missing or older than 24h, and never throws.
 *
 * A failed download, a non-OK response or a malformed body leaves the old cache
 * untouched: the scorecard shows "sin dato" rather than pricing a run off
 * invented data. The caller decides when to refresh; lookups stay offline.
 */
export async function refreshModelsDevCache(
	options: RefreshModelsDevCacheOptions = {},
): Promise<{ refreshed: boolean }> {
	const iduHome = options.iduHome ?? getIduHome();
	const now = options.now ?? Date.now;
	const fetchImpl = options.fetchImpl ?? fetch;
	const cachePath = join(iduHome, "cache", "models-dev.json");
	const stat = safeStat(cachePath);
	if (stat && now() - stat.mtimeMs < MODELS_DEV_CACHE_TTL_MS) return { refreshed: false };

	try {
		const response = await fetchImpl(MODELS_DEV_URL);
		if (!response.ok) return { refreshed: false };
		const body = await response.text();
		const parsed: unknown = JSON.parse(body);
		if (!isObject(parsed)) return { refreshed: false };
		mkdirSync(dirname(cachePath), { recursive: true });
		writeFileSync(cachePath, body, "utf8");
		return { refreshed: true };
	} catch {
		return { refreshed: false };
	}
}

/**
 * Maps one harness's reported tokens onto billing semantics.
 *
 * Codex reports cache-read tokens inside `inputTokens`, so the uncached share
 * is `inputTokens - cacheReadTokens`. Every other harness (opencode, claude,
 * pi, commandcode and the rest) already reports input tokens excluding cache
 * reads. Unknown counts stay null, never zero.
 */
export function tokensForBilling(harness: string, usage: TokenUsage): RunTokens {
	const cacheRead = usage.cacheReadTokens;
	let uncached = usage.inputTokens;
	if (harness.trim().toLowerCase() === "codex" && uncached !== null && cacheRead !== null) {
		uncached = Math.max(0, uncached - cacheRead);
	}
	return {
		uncachedInputTokens: uncached,
		cacheReadTokens: cacheRead,
		outputTokens: usage.outputTokens,
		reasoningTokens: usage.reasoningTokens,
	};
}

function findModelsDevPrice(data: ModelsDevJson, provider: string, modelId: string): ModelPrice | null {
	const providerData = data[provider];
	if (!isObject(providerData) || !isObject(providerData.models)) return null;
	const models = providerData.models as Record<string, unknown>;

	let model: unknown = models[modelId];
	if (!isObject(model)) {
		// Some caches key models by `provider/id`; the value's own id still
		// matches the unambiguous canonical form.
		model =
			Object.values(models).find(
				(entry) => isObject(entry) && entry.id === `${provider}/${modelId}`,
			) ?? null;
	}
	if (!isObject(model) || !isObject(model.cost)) return null;
	return toModelPrice(model.cost, "models.dev", "cache_read");
}

/** Newest catalog file in the Command Code cache, by mtime. */
function newestCommandCodeCatalog(dir: string): string | null {
	let names: string[];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json"));
	} catch {
		return null;
	}
	let newest: string | null = null;
	let newestMs = Number.NEGATIVE_INFINITY;
	for (const name of names) {
		const stat = safeStat(join(dir, name));
		if (stat && stat.mtimeMs > newestMs) {
			newestMs = stat.mtimeMs;
			newest = name;
		}
	}
	return newest;
}

function findCommandCodePrice(modelId: string, homeDir: string): ModelPrice | null {
	const dir = join(homeDir, ".commandcode", "cache", "model-catalog", "v1");
	const newest = newestCommandCodeCatalog(dir);
	if (!newest) return null;

	const catalog = readJsonFile<unknown>(join(dir, newest));
	if (!isObject(catalog) || !isObject(catalog.body) || !Array.isArray(catalog.body.data)) return null;
	const entries = catalog.body.data.filter(isObject);

	// Catalog ids are usually `vendor/model` (matching the profile remainder
	// verbatim) but some entries use the bare model id; accept a bare match
	// only when exactly one entry carries it.
	let entry = entries.find((candidate) => candidate.id === modelId);
	if (!entry) {
		const tail = modelId.slice(modelId.lastIndexOf("/") + 1);
		const tailMatches = entries.filter((candidate) => candidate.id === tail);
		if (tailMatches.length === 1) entry = tailMatches[0];
	}
	if (!entry || !isObject(entry.pricing)) return null;

	const pricing = entry.pricing;
	const input = pricing.inputCost;
	const output = pricing.outputCost;
	if (typeof input !== "number" || typeof output !== "number") return null;
	const cacheRead = pricing.cacheReadCost;
	const firstTier = Array.isArray(pricing.contextTiers) && isObject(pricing.contextTiers[0]) ? pricing.contextTiers[0] : null;
	return {
		inputPer1M: input,
		outputPer1M: output,
		cacheReadPer1M: typeof cacheRead === "number" ? cacheRead : null,
		...extraRates(pricing.cacheWriteCost, pricing.cacheWrite1hCost, firstTier?.maxContext),
		source: "commandcode-catalog",
	};
}

/**
 * Resolves the list price for a profile model string such as
 * `opencode-go/deepseek-v4.1-flash` or
 * `command-code/deepseek/deepseek-v4.1-flash`.
 *
 * - `commandcode/<vendor>/<id>` and `command-code/<vendor>/<id>` read the
 *   newest Command Code model catalog.
 * - `<provider>/<id>` reads models.dev: injected JSON when supplied, else a
 *   fresh `<iduHome>/cache/models-dev.json`, else OpenCode's own cache. With
 *   `allowStale` the IDU cache is used whatever its age.
 * - Unknown models resolve to null.
 */
/**
 * The models.dev catalog lookupModelPrice would read (fresh IDU cache, else the
 * OpenCode cache), parsed once so callers pricing many models can pass it back
 * as `modelsDevJson`. Null when neither cache exists.
 */
export function loadModelsDevJson(opts: { homeDir?: string; iduHome?: string; now?: () => number; allowStale?: boolean } = {}): unknown {
	return selectModelsDevJson(undefined, opts.iduHome ?? getIduHome(), opts.homeDir ?? homedir(), opts.now ?? Date.now, opts.allowStale);
}

export function lookupModelPrice(
	profileModel: string,
	opts: { homeDir?: string; iduHome?: string; modelsDevJson?: unknown; now?: () => number; allowStale?: boolean } = {},
): ModelPrice | null {
	const homeDir = opts.homeDir ?? homedir();
	const iduHome = opts.iduHome ?? getIduHome();
	const now = opts.now ?? Date.now;

	const commandCodeMatch = /^(?:commandcode|command-code)\/(.+)$/.exec(profileModel);
	if (commandCodeMatch) {
		return findCommandCodePrice(commandCodeMatch[1], homeDir);
	}

	const slash = profileModel.indexOf("/");
	if (slash <= 0 || slash === profileModel.length - 1) return null;
	const provider = profileModel.slice(0, slash);
	const modelId = profileModel.slice(slash + 1);

	const data = selectModelsDevJson(opts.modelsDevJson, iduHome, homeDir, now, opts.allowStale);
	if (!data) return null;
	return findModelsDevPrice(data, provider, modelId);
}

/**
 * Cost of one run at list price, in USD, rounded to 6 decimals.
 * Null when the input or output token count is unknown.
 */
export function estimateRunCostUsd(price: ModelPrice, tokens: RunTokens): number | null {
	if (tokens.uncachedInputTokens === null || tokens.outputTokens === null) return null;
	const cacheReadRate = price.cacheReadPer1M ?? price.inputPer1M;
	const total =
		tokens.uncachedInputTokens * price.inputPer1M +
		(tokens.cacheReadTokens ?? 0) * cacheReadRate +
		(tokens.outputTokens + (tokens.reasoningTokens ?? 0)) * price.outputPer1M;
	return round6(total / 1e6);
}

function clonePlanLimits(limits: PlanLimits): PlanLimits {
	const plans: Record<string, PlanLimit> = {};
	for (const [name, plan] of Object.entries(limits.plans)) {
		plans[name] = { ...plan, limitsUsd: { ...plan.limitsUsd } };
	}
	return { asOf: limits.asOf, plans };
}

/** Deep-merges a user override into a clone of the seed limits; user values win. */
function mergePlanLimits(base: PlanLimits, user: JsonObject): PlanLimits {
	const merged = clonePlanLimits(base);
	if (typeof user.asOf === "string") merged.asOf = user.asOf;
	if (!isObject(user.plans)) return merged;
	for (const [name, rawPlan] of Object.entries(user.plans)) {
		if (!isObject(rawPlan)) continue;
		const existing = merged.plans[name];
		const plan: PlanLimit = existing
			? { ...existing, limitsUsd: { ...existing.limitsUsd } }
			: { source: "", monthlyFeeUsd: 0, limitsUsd: {} };
		if (typeof rawPlan.source === "string") plan.source = rawPlan.source;
		if (typeof rawPlan.monthlyFeeUsd === "number") plan.monthlyFeeUsd = rawPlan.monthlyFeeUsd;
		if (isObject(rawPlan.limitsUsd)) {
			for (const [modelId, limit] of Object.entries(rawPlan.limitsUsd)) {
				if (typeof limit === "number") plan.limitsUsd[modelId] = limit;
			}
		}
		merged.plans[name] = plan;
	}
	return merged;
}

/**
 * Seed plan limits deep-merged with an optional user file
 * `<iduHome>/plan-limits.json` of the same shape. User values win; a missing
 * or malformed file is ignored.
 */
export function loadPlanLimits(opts: { iduHome?: string } = {}): PlanLimits {
	const iduHome = opts.iduHome ?? getIduHome();
	const user = readJsonFile<unknown>(join(iduHome, "plan-limits.json"));
	if (!isObject(user)) return clonePlanLimits(DEFAULT_PLAN_LIMITS);
	return mergePlanLimits(DEFAULT_PLAN_LIMITS, user);
}

/**
 * Plan share for one run: what percentage of the model's monthly allowance
 * the run consumed, and how many such runs fit in the month.
 *
 * The plan is the profile model's provider prefix. Each derived value is null
 * when an input for it is missing: no cost or no limit means sharePct and
 * tasksPerMonth are null ("sin dato"). `asOf` is the limits table date and is
 * null only when the plan is not in the table at all.
 */
export function planShareForRun(
	profileModel: string,
	costUsd: number | null,
	limits: PlanLimits = loadPlanLimits(),
): PlanShare {
	const slash = profileModel.indexOf("/");
	const plan = slash > 0 ? profileModel.slice(0, slash) : null;
	const modelId = slash > 0 ? profileModel.slice(slash + 1) : profileModel;

	const planData = plan === null ? undefined : limits.plans[plan];
	const limitUsd = planData ? (planData.limitsUsd[modelId] ?? null) : null;
	const asOf = planData ? limits.asOf : null;

	const hasLimit = limitUsd !== null && limitUsd > 0;
	const sharePct = costUsd !== null && hasLimit ? round6((costUsd / limitUsd) * 100) : null;
	const tasksPerMonth = costUsd !== null && costUsd > 0 && hasLimit ? Math.floor(limitUsd / costUsd) : null;

	return { plan, limitUsd, sharePct, tasksPerMonth, asOf };
}
