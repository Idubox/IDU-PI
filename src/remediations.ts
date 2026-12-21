import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "./config.js";
import type { IduProfile, RunRecord, StructuredErrorClass } from "./types.js";
import { withHomeLockIfPossible } from "./home-lock.js";

export const ACCOUNT_BREAKER_BACKOFF_MS = [
	15 * 60 * 1000, // 15m
	60 * 60 * 1000, // 1h
	4 * 60 * 60 * 1000, // 4h
] as const;
export const ACCOUNT_BREAKER_MAX_MS = 6 * 60 * 60 * 1000; // 6h cap
export const DEFAULT_VERSION_QUARANTINE_TTL_MS = 8 * 60 * 60 * 1000; // 8h (6h-12h band)
export const DEFAULT_TIMEOUT_OVERRIDE_TTL_MS = 60 * 60 * 60 * 1000; // 60h (48h-72h band)
export const MIN_TIMEOUT_SAMPLES = 5;
export const MIN_QUARANTINE_SAMPLES = 3;
/**
 * Failures of an account, not of a CLI version: they open an account breaker, never a version quarantine. A provider that is
 * down or a model that is missing stay out: a broken CLI can report those too.
 */
export const ACCOUNT_LIMIT_CLASSES: ReadonlySet<string> = new Set(["QUOTA_EXHAUSTED", "AUTH_EXPIRED"]);
/**
 * Failures that may be the provider's or the model's, and may be a broken CLI's: one of them alone neither quarantines a
 * version nor clears it.
 */
export const INCONCLUSIVE_CLASSES: ReadonlySet<string> = new Set(["MODEL_NOT_IN_PLAN", "PROVIDER_UNAVAILABLE"]);

export interface AccountBreakerEntry {
	id: string;
	accountKey: string;
	reason: string;
	errorClass: StructuredErrorClass;
	strikes: number;
	openedAt: string;
	expiresAt: string;
}

export interface VersionQuarantineEntry {
	id: string;
	harness: string;
	cliVersion: string;
	cliBinarySha256?: string;
	reason: string;
	errorClass: StructuredErrorClass;
	sampleSize: number;
	openedAt: string;
	expiresAt: string;
}

export interface TimeoutOverrideEntry {
	id: string;
	profile: string;
	timeoutMs: number;
	floorMs: number;
	hardMaxMs: number;
	sampleSize: number;
	censoredCount: number;
	reason: string;
	updatedAt: string;
	expiresAt: string;
}

export interface RemediationsDocument {
	schemaVersion: 1;
	updatedAt: string;
	accountBreakers: Record<string, AccountBreakerEntry>;
	versionQuarantines: Record<string, VersionQuarantineEntry>;
	timeoutOverrides: Record<string, TimeoutOverrideEntry>;
}

export interface TimeoutSample {
	durationMs: number;
	timedOut: boolean;
}

export interface CensoredTimeoutEstimate {
	action: "keep" | "increase" | "adjust";
	recommendedTimeoutMs: number;
	p95Ms: number | null;
	upperTailCensored: boolean;
	sampleSize: number;
	censoredCount: number;
	reason: string;
}

export interface DispatchRemediationVerdict {
	noRulesActive: boolean;
	/** SHA-256 prefix of canonical active remediations, "none" if none active, or null when --no-rules is active. */
	activeRuleSetHash: string | null;
	matchedRuleIds: string[];
	accountKey: string;
	blockedBy:
		| { kind: "account_breaker"; id: string; accountKey: string; reason: string; expiresAt: string }
		| { kind: "version_quarantine"; id: string; harness: string; cliVersion: string; reason: string; expiresAt: string }
		| null;
	effectiveTimeoutMs: number;
	timeoutOverrideApplied: boolean;
	corruptStoreRecovered: boolean;
}

export function isNoRulesActive(opts?: { noRules?: boolean; env?: NodeJS.ProcessEnv }): boolean {
	if (opts?.noRules === true) return true;
	const env = opts?.env ?? process.env;
	const flag = (env.IDU_NO_RULES || "").trim().toLowerCase();
	if (flag === "1" || flag === "true" || flag === "yes") return true;
	const mode = (env.IDU_RULES_MODE || "").trim().toLowerCase();
	return mode === "off" || mode === "disabled";
}

/**
 * Resolves a provider+auth-slot account key so shared-quota profiles
 * (e.g. consult-1 + design-1 on Anthropic Claude subscription) share one breaker,
 * NEVER keyed by profile name.
 */
export function resolveAccountKey(profile: Pick<IduProfile, "harness" | "provider" | "model">): string {
	const harness = (profile.harness || "unknown").trim().toLowerCase();
	const model = (profile.model || "").trim().toLowerCase();
	// OpenCode names the provider inside the model: `opencode-go/x` is its paid
	// plan and `opencode/x` another account, the one with the free models. Other
	// providers hold a key of their own there, never another CLI's subscription.
	const named = harness === "opencode" && model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
	const own = ["", "opencode", "opencode-go", "commandcode"].includes(named);
	const provider = (profile.provider || (own ? named : `opencode/${named}`)).trim().toLowerCase();

	if (harness === "antigravity" || harness === "agy") {
		if (model.includes("gemini")) return "antigravity:gemini-models";
		return "antigravity:claude-and-gpt-models";
	}
	if (harness === "commandcode" || harness === "cmdc" || provider === "commandcode") {
		return "commandcode:plan";
	}
	if (provider === "nan" || model.startsWith("nan/") || model.includes(":nan/")) {
		return "nan:default";
	}
	if (provider === "anthropic" || harness === "claude") {
		return "anthropic:claude-subscription";
	}
	if (provider === "openai" || model.startsWith("openai/") || harness === "codex") {
		return "openai:default";
	}
	if (provider) {
		return `${provider}:default`;
	}
	return `${harness}:default`;
}

/**
 * The key of one model at one provider: what waits when the provider says that model is not there for this account. Other
 * models of the same provider, and the same CLI with other providers, keep working.
 */
export function resolveModelKey(profile: Pick<IduProfile, "harness" | "provider" | "model">): string {
	const harness = (profile.harness || "").trim().toLowerCase();
	const provider = (profile.provider || "").trim().toLowerCase();
	let id = (profile.model || "").trim().toLowerCase().replace(/#.*$/, "");
	// The provider is already in the account key: only its own prefix is taken off, the rest of the path names the model.
	// `openrouter/vendor-a/foo` and `openrouter/vendor-b/foo` are two models.
	if (provider && id.startsWith(`${provider}/`)) id = id.slice(provider.length + 1);
	else if (!provider && harness === "opencode" && id.includes("/")) id = id.slice(id.indexOf("/") + 1);
	return `${resolveAccountKey(profile)}|model:${id || "unknown"}`;
}

/**
 * Whether what an error says is about one model: that it is not there, not in the plan or not available. A bare 403 or a
 * permission denied may be the profile's own setup, and does not make a model wait for everyone.
 */
export function namesModelProblem(text: string | undefined): boolean {
	return /\b(?:model[ _](?:is )?(?:unavailable|not[ _]available)|model[ _]not[ _]found|no such model|unknown model|unsupported[ _]model|model[^\n]{0,60}\bnot in your plan|model_not_in_plan)\b/i.test(text ?? "");
}

/** The text of an error, read again: a quarantine written before idu-pi knew it was the provider's says so in its reason. */
const PROVIDER_REASON = /\b(?:model (?:is )?(?:unavailable|not available)|no such model|unknown model|model not found|not in your plan|quota|rate limit|insufficient credit|credit balance|service unavailable|overloaded|unauthorized|invalid api key)\b/i;

/**
 * Whether a version quarantine stands. One opened for an account's limit, or for what the provider said of a model, says
 * nothing of the CLI: older idu-pi wrote such entries, and each one stopped every account and model on that CLI.
 */
export function quarantineStands(entry: Pick<VersionQuarantineEntry, "errorClass" | "reason">): boolean {
	if (ACCOUNT_LIMIT_CLASSES.has(entry.errorClass) || INCONCLUSIVE_CLASSES.has(entry.errorClass)) return false;
	// Only an envelope the CLI could not name is read again: a spawn failure or a timeout is the CLI's, whatever its text says.
	return !(entry.errorClass === "HARNESS_ERROR_ENVELOPE" && PROVIDER_REASON.test(entry.reason));
}

export function getRemediationsPath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "remediations.json");
}

function createEmptyDocument(nowMs = Date.now()): RemediationsDocument {
	return {
		schemaVersion: 1,
		updatedAt: new Date(nowMs).toISOString(),
		accountBreakers: {},
		versionQuarantines: {},
		timeoutOverrides: {},
	};
}

function isNotExpired(expiresAt: string | undefined, nowMs: number): boolean {
	if (!expiresAt) return false;
	const ts = new Date(expiresAt).getTime();
	return Number.isFinite(ts) && ts > nowMs;
}

export function loadRemediations(opts?: {
	iduHome?: string;
	nowMs?: number;
}): { doc: RemediationsDocument; corruptRecovered: boolean } {
	const filePath = getRemediationsPath(opts?.iduHome);
	const nowMs = opts?.nowMs ?? Date.now();
	if (!existsSync(filePath)) {
		return { doc: createEmptyDocument(nowMs), corruptRecovered: false };
	}
	try {
		const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<RemediationsDocument>;
		if (!parsed || typeof parsed !== "object") {
			return { doc: createEmptyDocument(nowMs), corruptRecovered: true };
		}
		const doc = createEmptyDocument(nowMs);
		doc.updatedAt = typeof parsed.updatedAt === "string" ? parsed.updatedAt : doc.updatedAt;

		if (parsed.accountBreakers && typeof parsed.accountBreakers === "object") {
			for (const [k, v] of Object.entries(parsed.accountBreakers)) {
				if (v && typeof v === "object" && isNotExpired(v.expiresAt, nowMs)) {
					doc.accountBreakers[k] = v;
				}
			}
		}
		if (parsed.versionQuarantines && typeof parsed.versionQuarantines === "object") {
			for (const [k, v] of Object.entries(parsed.versionQuarantines)) {
				if (v && typeof v === "object" && isNotExpired(v.expiresAt, nowMs)) {
					doc.versionQuarantines[k] = v;
				}
			}
		}
		if (parsed.timeoutOverrides && typeof parsed.timeoutOverrides === "object") {
			for (const [k, v] of Object.entries(parsed.timeoutOverrides)) {
				if (v && typeof v === "object" && isNotExpired(v.expiresAt, nowMs)) {
					doc.timeoutOverrides[k] = v;
				}
			}
		}
		return { doc, corruptRecovered: false };
	} catch {
		// Fail-open: a corrupt remediations.json must NEVER crash the runner or dispatch.
		return { doc: createEmptyDocument(nowMs), corruptRecovered: true };
	}
}

export function saveRemediations(doc: RemediationsDocument, iduHome?: string): void {
	const filePath = getRemediationsPath(iduHome);
	const dir = dirname(filePath);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
	const serialized = JSON.stringify(doc, null, 2) + "\n";
	writeFileSync(tmpPath, serialized, "utf8");
	try {
		renameSync(tmpPath, filePath);
	} catch {
		writeFileSync(filePath, serialized, "utf8");
	}
}

export function computeActiveRuleSetHash(doc: RemediationsDocument): string {
	const activeKeys = [
		...Object.keys(doc.accountBreakers)
			.sort()
			.map((k) => `breaker:${k}:${doc.accountBreakers[k].expiresAt}`),
		...Object.keys(doc.versionQuarantines)
			.sort()
			.map((k) => `quarantine:${k}:${doc.versionQuarantines[k].expiresAt}`),
		...Object.keys(doc.timeoutOverrides)
			.sort()
			.map((k) => `timeout:${k}:${doc.timeoutOverrides[k].timeoutMs}:${doc.timeoutOverrides[k].expiresAt}`),
	];
	if (activeKeys.length === 0) return "none";
	return createHash("sha256").update(activeKeys.join("|")).digest("hex").slice(0, 16);
}

/**
 * Opens or escalates an account-level circuit breaker with bounded backoff
 * (15m -> 1h -> 4h, capped at 6h), or honors structured `retryAfterMs` / `resetsAt`.
 */
export function openAccountBreaker(opts: {
	accountKey: string;
	errorClass: StructuredErrorClass;
	reason: string;
	retryAfterMs?: number;
	resetsAt?: string;
	iduHome?: string;
	nowMs?: number;
}): AccountBreakerEntry {
	return withHomeLockIfPossible(() => {
		const nowMs = opts.nowMs ?? Date.now();
		const { doc } = loadRemediations({ iduHome: opts.iduHome, nowMs });
		const existing = doc.accountBreakers[opts.accountKey];
		const strikes = existing ? existing.strikes + 1 : 1;

		let durationMs: number;
		if (typeof opts.retryAfterMs === "number" && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) {
			durationMs = Math.min(opts.retryAfterMs, ACCOUNT_BREAKER_MAX_MS);
		} else if (opts.resetsAt) {
			const resetTs = new Date(opts.resetsAt).getTime();
			const delta = Number.isFinite(resetTs) ? resetTs - nowMs : NaN;
			durationMs =
				Number.isFinite(delta) && delta > 0
					? Math.min(delta, ACCOUNT_BREAKER_MAX_MS)
					: ACCOUNT_BREAKER_BACKOFF_MS[Math.min(strikes - 1, ACCOUNT_BREAKER_BACKOFF_MS.length - 1)];
		} else {
			durationMs = Math.min(
				ACCOUNT_BREAKER_BACKOFF_MS[Math.min(strikes - 1, ACCOUNT_BREAKER_BACKOFF_MS.length - 1)],
				ACCOUNT_BREAKER_MAX_MS,
			);
		}

		const entry: AccountBreakerEntry = {
			id: `breaker:${opts.accountKey}`,
			accountKey: opts.accountKey,
			reason: opts.reason,
			errorClass: opts.errorClass,
			strikes,
			openedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + durationMs).toISOString(),
		};
		doc.accountBreakers[opts.accountKey] = entry;
		doc.updatedAt = new Date(nowMs).toISOString();
		saveRemediations(doc, opts.iduHome);
		return entry;
	}, opts.iduHome);
}

export function openVersionQuarantine(opts: {
	harness: string;
	cliVersion: string;
	cliBinarySha256?: string;
	errorClass: StructuredErrorClass;
	reason: string;
	sampleSize?: number;
	ttlMs?: number;
	iduHome?: string;
	nowMs?: number;
}): VersionQuarantineEntry {
	return withHomeLockIfPossible(() => {
		const nowMs = opts.nowMs ?? Date.now();
		const harness = opts.harness.trim().toLowerCase();
		const cliVersion = (opts.cliVersion || "unknown").trim();
		const key = `${harness}@${cliVersion}`;
		const ttlMs = Math.max(60_000, Math.min(opts.ttlMs ?? DEFAULT_VERSION_QUARANTINE_TTL_MS, 12 * 60 * 60 * 1000));

		const { doc } = loadRemediations({ iduHome: opts.iduHome, nowMs });
		const entry: VersionQuarantineEntry = {
			id: `quarantine:${key}`,
			harness,
			cliVersion,
			...(opts.cliBinarySha256 ? { cliBinarySha256: opts.cliBinarySha256 } : {}),
			reason: opts.reason,
			errorClass: opts.errorClass,
			sampleSize: opts.sampleSize ?? 1,
			openedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
		};
		doc.versionQuarantines[key] = entry;
		doc.updatedAt = new Date(nowMs).toISOString();
		saveRemediations(doc, opts.iduHome);
		return entry;
	}, opts.iduHome);
}

/**
 * Evaluates protocol anomaly rate for `(harness, cliVersion)` over `n >= 3` runs
 * and opens a TTL quarantine when the protocol failure rate meets/exceeds `threshold`.
 */
export function maybeQuarantineVersionByProtocolRate(opts: {
	harness: string;
	cliVersion: string;
	cliBinarySha256?: string;
	protocolFailures: number;
	totalRuns: number;
	errorClass: StructuredErrorClass;
	threshold?: number;
	iduHome?: string;
	nowMs?: number;
}): VersionQuarantineEntry | null {
	if (opts.totalRuns < MIN_QUARANTINE_SAMPLES) return null;
	const rate = opts.protocolFailures / opts.totalRuns;
	const threshold = opts.threshold ?? 0.5;
	if (rate < threshold) return null;
	return openVersionQuarantine({
		harness: opts.harness,
		cliVersion: opts.cliVersion,
		cliBinarySha256: opts.cliBinarySha256,
		errorClass: opts.errorClass,
		sampleSize: opts.totalRuns,
		reason: `Protocol error rate ${(rate * 100).toFixed(0)}% (${opts.protocolFailures}/${opts.totalRuns}) on ${opts.harness}@${opts.cliVersion}`,
		iduHome: opts.iduHome,
		nowMs: opts.nowMs,
	});
}

/**
 * Releases all active quarantines for a harness when a newly upgraded binary
 * passes the SHA256 conformance canary.
 */
export function releaseHarnessQuarantines(
	harness: string,
	opts?: { iduHome?: string; nowMs?: number },
): string[] {
	return withHomeLockIfPossible(() => {
		const nowMs = opts?.nowMs ?? Date.now();
		const normHarness = harness.trim().toLowerCase();
		const { doc } = loadRemediations({ iduHome: opts?.iduHome, nowMs });
		const released: string[] = [];
		for (const [key, entry] of Object.entries(doc.versionQuarantines)) {
			if (entry.harness === normHarness) {
				delete doc.versionQuarantines[key];
				released.push(key);
			}
		}
		if (released.length > 0) {
			doc.updatedAt = new Date(nowMs).toISOString();
			saveRemediations(doc, opts?.iduHome);
		}
		return released;
	}, opts?.iduHome);
}

/**
 * Right-censored Kaplan-Meier survival estimator for profile timeouts.
 * Runs cut off by timeout (`timedOut === true`) are treated as right-censored
 * observations, never as true completion durations.
 *
 * - Sample size < 5: keeps `currentTimeoutMs` unchanged.
 * - Upper tail fully censored (S(t_max) > 0.05, so p95 is undefined): steps UP
 *   conservatively to `min(round(current * 1.5), hardMaxMs)`.
 * - Never drops below the compiled `floorMs`.
 */
export function estimateCensoredTimeoutMs(
	samples: TimeoutSample[],
	bounds: { currentTimeoutMs: number; floorMs: number; hardMaxMs: number },
): CensoredTimeoutEstimate {
	const valid = samples.filter((s) => Number.isFinite(s.durationMs) && s.durationMs > 0);
	const censoredCount = valid.filter((s) => s.timedOut).length;
	const floorMs = Math.max(1_000, bounds.floorMs);
	const hardMaxMs = Math.max(floorMs, bounds.hardMaxMs);
	const currentTimeoutMs = Math.min(Math.max(bounds.currentTimeoutMs, floorMs), hardMaxMs);

	if (valid.length < MIN_TIMEOUT_SAMPLES) {
		return {
			action: "keep",
			recommendedTimeoutMs: currentTimeoutMs,
			p95Ms: null,
			upperTailCensored: censoredCount > 0,
			sampleSize: valid.length,
			censoredCount,
			reason: `Insufficient sample size (${valid.length} < ${MIN_TIMEOUT_SAMPLES}); keeping timeout unchanged.`,
		};
	}

	// Group by unique sorted event times; at each time t, count completions (events) and censorings.
	const sorted = [...valid].sort((a, b) => a.durationMs - b.durationMs);
	const times = Array.from(new Set(sorted.map((s) => s.durationMs))).sort((a, b) => a - b);

	let atRisk = sorted.length;
	let survival = 1.0;
	let p95Ms: number | null = null;

	for (const t of times) {
		let completionsAtT = 0;
		let censoredAtT = 0;
		for (const s of sorted) {
			if (s.durationMs === t) {
				if (s.timedOut) censoredAtT += 1;
				else completionsAtT += 1;
			}
		}
		if (completionsAtT > 0 && atRisk > 0) {
			survival *= 1 - completionsAtT / atRisk;
			if (p95Ms === null && survival <= 0.05 + 1e-9) {
				p95Ms = t;
			}
		}
		atRisk -= completionsAtT + censoredAtT;
	}

	// Upper tail is censored when survival never drops to <= 0.05 because the longest runs hit timeout.
	const upperTailCensored = p95Ms === null && censoredCount > 0;
	if (upperTailCensored) {
		const stepped = Math.min(Math.round(currentTimeoutMs * 1.5), hardMaxMs);
		const recommendedTimeoutMs = Math.max(floorMs, stepped);
		return {
			action: recommendedTimeoutMs > currentTimeoutMs ? "increase" : "keep",
			recommendedTimeoutMs,
			p95Ms: null,
			upperTailCensored: true,
			sampleSize: valid.length,
			censoredCount,
			reason: `Upper tail right-censored (${censoredCount}/${valid.length} timed out, S(t_max)=${survival.toFixed(2)}); applying conservative 1.5x step bounded by hardMaxMs.`,
		};
	}

	const rawTarget = Math.round((p95Ms ?? currentTimeoutMs) * 1.15);
	// Never drop below floorMs, and never shrink timeout while censored timeouts exist in the window.
	const minAllowed = censoredCount > 0 ? Math.max(floorMs, currentTimeoutMs) : floorMs;
	const recommendedTimeoutMs = Math.min(Math.max(rawTarget, minAllowed), hardMaxMs);

	return {
		action:
			recommendedTimeoutMs > currentTimeoutMs
				? "increase"
				: recommendedTimeoutMs !== currentTimeoutMs
					? "adjust"
					: "keep",
		recommendedTimeoutMs,
		p95Ms,
		upperTailCensored: false,
		sampleSize: valid.length,
		censoredCount,
		reason: `Kaplan-Meier p95=${p95Ms ?? "n/a"}ms (${censoredCount}/${valid.length} censored).`,
	};
}

export function upsertTimeoutOverride(opts: {
	profile: string;
	samples: TimeoutSample[];
	currentTimeoutMs: number;
	floorMs: number;
	hardMaxMs: number;
	ttlMs?: number;
	iduHome?: string;
	nowMs?: number;
}): { estimate: CensoredTimeoutEstimate; entry: TimeoutOverrideEntry | null } {
	return withHomeLockIfPossible(() => {
		const nowMs = opts.nowMs ?? Date.now();
		const estimate = estimateCensoredTimeoutMs(opts.samples, {
			currentTimeoutMs: opts.currentTimeoutMs,
			floorMs: opts.floorMs,
			hardMaxMs: opts.hardMaxMs,
		});
		if (estimate.action === "keep") {
			return { estimate, entry: null };
		}

		const ttlMs = Math.max(
			48 * 60 * 60 * 1000,
			Math.min(opts.ttlMs ?? DEFAULT_TIMEOUT_OVERRIDE_TTL_MS, 72 * 60 * 60 * 1000),
		);
		const { doc } = loadRemediations({ iduHome: opts.iduHome, nowMs });
		const entry: TimeoutOverrideEntry = {
			id: `timeout:${opts.profile}`,
			profile: opts.profile,
			timeoutMs: estimate.recommendedTimeoutMs,
			floorMs: opts.floorMs,
			hardMaxMs: opts.hardMaxMs,
			sampleSize: estimate.sampleSize,
			censoredCount: estimate.censoredCount,
			reason: estimate.reason,
			updatedAt: new Date(nowMs).toISOString(),
			expiresAt: new Date(nowMs + ttlMs).toISOString(),
		};
		doc.timeoutOverrides[opts.profile] = entry;
		doc.updatedAt = new Date(nowMs).toISOString();
		saveRemediations(doc, opts.iduHome);
		return { estimate, entry };
	}, opts.iduHome);
}

export function evaluateRemediationsForDispatch(opts: {
	profileName: string;
	profile: Pick<IduProfile, "harness" | "provider" | "model">;
	cliVersion?: string;
	baseTimeoutMs: number;
	floorTimeoutMs?: number;
	hardMaxTimeoutMs?: number;
	noRules?: boolean;
	env?: NodeJS.ProcessEnv;
	iduHome?: string;
	nowMs?: number;
}): DispatchRemediationVerdict {
	const accountKey = resolveAccountKey(opts.profile);
	if (isNoRulesActive({ noRules: opts.noRules, env: opts.env })) {
		return {
			noRulesActive: true,
			activeRuleSetHash: null,
			matchedRuleIds: [],
			accountKey,
			blockedBy: null,
			effectiveTimeoutMs: opts.baseTimeoutMs,
			timeoutOverrideApplied: false,
			corruptStoreRecovered: false,
		};
	}

	const { doc, corruptRecovered } = loadRemediations({ iduHome: opts.iduHome, nowMs: opts.nowMs });
	const activeRuleSetHash = computeActiveRuleSetHash(doc);
	const matchedRuleIds: string[] = [];

	// The account waits, or only this model of it.
	const breaker = doc.accountBreakers[accountKey] ?? doc.accountBreakers[resolveModelKey(opts.profile)];
	if (breaker) {
		matchedRuleIds.push(breaker.id);
		return {
			noRulesActive: false,
			activeRuleSetHash,
			matchedRuleIds,
			accountKey,
			blockedBy: {
				kind: "account_breaker",
				id: breaker.id,
				accountKey: breaker.accountKey,
				reason: breaker.reason,
				expiresAt: breaker.expiresAt,
			},
			effectiveTimeoutMs: opts.baseTimeoutMs,
			timeoutOverrideApplied: false,
			corruptStoreRecovered: corruptRecovered,
		};
	}

	const harnessKey = (opts.profile.harness || "unknown").trim().toLowerCase();
	const versionKey = opts.cliVersion ? `${harnessKey}@${opts.cliVersion.trim()}` : undefined;
	const quarantine = [versionKey ? doc.versionQuarantines[versionKey] : undefined, doc.versionQuarantines[`${harnessKey}@unknown`]].find(
		(entry) => entry !== undefined && quarantineStands(entry),
	);
	if (quarantine) {
		matchedRuleIds.push(quarantine.id);
		return {
			noRulesActive: false,
			activeRuleSetHash,
			matchedRuleIds,
			accountKey,
			blockedBy: {
				kind: "version_quarantine",
				id: quarantine.id,
				harness: quarantine.harness,
				cliVersion: quarantine.cliVersion,
				reason: quarantine.reason,
				expiresAt: quarantine.expiresAt,
			},
			effectiveTimeoutMs: opts.baseTimeoutMs,
			timeoutOverrideApplied: false,
			corruptStoreRecovered: corruptRecovered,
		};
	}

	let effectiveTimeoutMs = opts.baseTimeoutMs;
	let timeoutOverrideApplied = false;
	const override = doc.timeoutOverrides[opts.profileName];
	if (override) {
		const floor = Math.max(opts.floorTimeoutMs ?? opts.baseTimeoutMs, override.floorMs);
		const cap = opts.hardMaxTimeoutMs ? Math.min(opts.hardMaxTimeoutMs, override.hardMaxMs) : override.hardMaxMs;
		const clamped = Math.min(Math.max(override.timeoutMs, floor), Math.max(floor, cap));
		if (clamped !== opts.baseTimeoutMs) {
			effectiveTimeoutMs = clamped;
			timeoutOverrideApplied = true;
			matchedRuleIds.push(override.id);
		}
	}

	return {
		noRulesActive: false,
		activeRuleSetHash,
		matchedRuleIds,
		accountKey,
		blockedBy: null,
		effectiveTimeoutMs,
		timeoutOverrideApplied,
		corruptStoreRecovered: corruptRecovered,
	};
}

export interface PostRunRemediationOutcome {
	updated: boolean;
	actions: Array<
		| { kind: "account_breaker_opened"; accountKey: string; expiresAt: string }
		| { kind: "version_quarantined"; harness: string; cliVersion: string; expiresAt: string }
		| { kind: "version_quarantine_released"; harness: string; releasedKeys: string[] }
		| { kind: "timeout_override_updated"; profile: string; timeoutMs: number; expiresAt: string }
	>;
}

function readRecentSessionRecords(iduHome: string, cutoffMs: number): RunRecord[] {
	const sessionsDir = join(iduHome, "sessions");
	if (!existsSync(sessionsDir)) return [];
	let files: string[] = [];
	try {
		files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
	} catch {
		return [];
	}
	const out: RunRecord[] = [];
	for (const file of files) {
		try {
			const rec = JSON.parse(readFileSync(join(sessionsDir, file), "utf8")) as RunRecord;
			if (!rec || typeof rec.runId !== "string" || typeof rec.status !== "string") continue;
			if (rec.status === "running" || rec.status === "pending") continue;
			const tsStr = rec.completedAt || rec.startedAt;
			const tsMs = tsStr ? new Date(tsStr).getTime() : NaN;
			if (!Number.isFinite(tsMs) || tsMs < cutoffMs) continue;
			out.push(rec);
		} catch {
			// skip unreadable/corrupt session records
		}
	}
	return out;
}

/**
 * Live post-run feedback hook invoked by `runner.ts` after `RunRecord` is
 * persisted. Fail-open and strictly bypassed under `--no-rules` / `IDU_NO_RULES=1`.
 *
 * Writes ONLY bounded TTL data to `${IDU_HOME}/remediations.json`:
 * 1) Account-level circuit breaker on `QUOTA_EXHAUSTED` / `AUTH_EXPIRED`
 * 2) `(harness, cliVersion)` quarantine when protocol error rate >= 50% over n >= 3 runs (24h)
 *    and instant quarantine release when a new `cliBinarySha256` completes cleanly
 * 3) Right-censored Kaplan-Meier timeout adjustment on timeout runs (n >= 5, 14d window)
 */
export function recordRunOutcomeForRemediations(
	record: RunRecord,
	opts?: { iduHome?: string; nowMs?: number; noRules?: boolean; env?: NodeJS.ProcessEnv },
): PostRunRemediationOutcome {
	if (isNoRulesActive({ noRules: opts?.noRules, env: opts?.env })) {
		return { updated: false, actions: [] };
	}

	const iduHome = opts?.iduHome ?? getIduHome();
	const nowMs = opts?.nowMs ?? Date.now();
	const actions: PostRunRemediationOutcome["actions"] = [];

	// 1a. A model the provider says is not there for this account: that model waits, on every CLI; the rest of the account works.
	if (record.status !== "completed" && record.errorClass === "MODEL_NOT_IN_PLAN" && record.profile && namesModelProblem(record.error)) {
		const accountKey = resolveModelKey(record.profile);
		const entry = openAccountBreaker({
			accountKey,
			errorClass: record.errorClass,
			reason: `${record.errorClass} observed on run ${record.runId}: ${(record.error ?? "").slice(0, 300)}`,
			iduHome,
			nowMs,
		});
		actions.push({ kind: "account_breaker_opened", accountKey, expiresAt: entry.expiresAt });
	}

	// 1b. Account-wide breaker strictly on QUOTA_EXHAUSTED / AUTH_EXPIRED (never on model-specific 403)
	if (
		record.status !== "completed" &&
		(record.errorClass === "QUOTA_EXHAUSTED" || record.errorClass === "AUTH_EXPIRED")
	) {
		const accountKey = resolveAccountKey(record.profile);
		const entry = openAccountBreaker({
			accountKey,
			errorClass: record.errorClass,
			reason: `${record.errorClass} observed on run ${record.runId} (${record.request?.profile || record.profile?.harness || "unknown"})`,
			// A plan that ran out for the week is not back in fifteen minutes.
			...(record.errorClass === "QUOTA_EXHAUSTED" && /\b(?:week|month)ly\b/i.test(record.error ?? "") ? { retryAfterMs: ACCOUNT_BREAKER_MAX_MS } : {}),
			iduHome,
			nowMs,
		});
		actions.push({
			kind: "account_breaker_opened",
			accountKey,
			expiresAt: entry.expiresAt,
		});
	}

	// 2a. Auto-release prior harness quarantine when an upgraded binary SHA completes cleanly
	if (record.status === "completed" && record.profile?.harness && record.cliBinarySha256) {
		const normHarness = record.profile.harness.trim().toLowerCase();
		const { doc } = loadRemediations({ iduHome, nowMs });
		const hasOlderQuarantine = Object.values(doc.versionQuarantines).some(
			(q) =>
				q.harness === normHarness &&
				q.cliBinarySha256 &&
				q.cliBinarySha256 !== record.cliBinarySha256,
		);
		if (hasOlderQuarantine) {
			const releasedKeys = releaseHarnessQuarantines(normHarness, { iduHome, nowMs });
			if (releasedKeys.length > 0) {
				actions.push({
					kind: "version_quarantine_released",
					harness: normHarness,
					releasedKeys,
				});
			}
		}
	}

	// 2b. Protocol anomaly quarantine over n >= 3 runs of the same (harness, cliVersion) in last 24h
	if (
		record.status !== "completed" &&
		record.failureOrigin === "cli_protocol" &&
		record.profile?.harness &&
		record.cliVersion
	) {
		const normHarness = record.profile.harness.trim().toLowerCase();
		const cliVersion = record.cliVersion.trim();
		const recent24h = readRecentSessionRecords(iduHome, nowMs - 24 * 60 * 60 * 1000);
		// Ensure current record is included even if caller didn't persist it to disk first
		const seenIds = new Set(recent24h.map((r) => r.runId));
		if (!seenIds.has(record.runId)) recent24h.push(record);

		const matching = recent24h.filter(
			(r) =>
				(r.profile?.harness || "").trim().toLowerCase() === normHarness &&
				(r.cliVersion || "").trim() === cliVersion,
		);
		const protocolFailures = matching.filter(
			(r) => r.status !== "completed" && r.failureOrigin === "cli_protocol",
		).length;

		const q = maybeQuarantineVersionByProtocolRate({
			harness: normHarness,
			cliVersion,
			cliBinarySha256: record.cliBinarySha256,
			protocolFailures,
			totalRuns: matching.length,
			errorClass: record.errorClass ?? "HARNESS_ERROR_ENVELOPE",
			iduHome,
			nowMs,
		});
		if (q) {
			actions.push({
				kind: "version_quarantined",
				harness: normHarness,
				cliVersion,
				expiresAt: q.expiresAt,
			});
		}
	}

	// 3. Right-censored Kaplan-Meier timeout adjustment on timeout runs (n >= 5 in last 14d)
	if (record.status === "timeout" && record.request?.profile) {
		const profileName = record.request.profile;
		const recent14d = readRecentSessionRecords(iduHome, nowMs - 14 * 24 * 60 * 60 * 1000);
		const seenIds = new Set(recent14d.map((r) => r.runId));
		if (!seenIds.has(record.runId)) recent14d.push(record);

		const samples: TimeoutSample[] = [];
		for (const r of recent14d) {
			if (r.request?.profile !== profileName) continue;
			if (r.activeRuleSetHash === null) continue;
			if (r.status !== "completed" && r.status !== "timeout") continue;
			const dur =
				typeof r.elapsedMs === "number" && r.elapsedMs > 0
					? r.elapsedMs
					: r.startedAt && r.completedAt
						? new Date(r.completedAt).getTime() - new Date(r.startedAt).getTime()
						: NaN;
			if (Number.isFinite(dur) && dur > 0) {
				samples.push({ durationMs: dur, timedOut: r.status === "timeout" });
			}
		}

		const floorMs = record.profile?.timeoutMs ?? 300_000;
		const hardMaxMs = record.profile?.hardCapMs ?? Math.max(floorMs * 3, 1_800_000);
		// The new time grows from the current one, so both belong to the same turn.
		const { entry } = withHomeLockIfPossible(
			() =>
				upsertTimeoutOverride({
					profile: profileName,
					samples,
					currentTimeoutMs: loadRemediations({ iduHome, nowMs }).doc.timeoutOverrides[profileName]?.timeoutMs ?? floorMs,
					floorMs,
					hardMaxMs,
					iduHome,
					nowMs,
				}),
			iduHome,
		);
		if (entry) {
			actions.push({
				kind: "timeout_override_updated",
				profile: profileName,
				timeoutMs: entry.timeoutMs,
				expiresAt: entry.expiresAt,
			});
		}
	}

	return { updated: actions.length > 0, actions };
}
