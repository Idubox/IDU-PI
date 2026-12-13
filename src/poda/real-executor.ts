/**
 * PODA P01 — Controlled Real Stock Executor Adapter (OpenCode first, contract agnostic).
 *
 * Reuses existing IDU-PI modules without duplication:
 * - `prepareWorkerCapsule` / `cleanupWorkerCapsule` (`src/worker-capsule.ts`)
 * - `buildWorkerArgs` / `unwrapCmdExecutable` (`src/cmdline.ts`)
 * - `buildWorkerSpawnEnv` (`src/runner.ts`)
 * - `extractUsage` (`src/usage.ts`)
 * - `extractNativeSessionId` (`src/session-ids.ts`)
 * - `killProcessTree` (`src/process-utils.ts`, Windows `taskkill /T /F` + POSIX pgkill)
 *
 * Strict guarantees:
 * 1. S0 capsule only (0 external MCPs, no `idu_do`, no proxies, no external classifiers).
 * 2. Dry-run by default; live execution requires explicit authorization + valid budget.
 * 3. Unknown OpenCode quota is NEVER treated as 0 or unlimited; requires an explicit,
 *    bounded experimental exception (`scope: "canary_d0_only"`, capped process count).
 * 4. Separates preventive limits (enforced BEFORE spawn) from reactive limits (enforced
 *    during stream; cannot retroactively prevent provider consumption already incurred).
 * 5. Never equates `step_finish` / `turn.completed` 1:1 with individual model calls:
 *    reports `streamStepEventsObserved` separately from `observedModelInferences` (`null`
 *    when provider semantics are aggregated/unproven).
 * 6. Forbids silent fallback to paid models or other providers.
 * 7. D0 synthetic ONLY in P01; internal `data-tiers.ts` tables are explicitly flagged as
 *    NOT contractual legal proof of privacy or ZDR.
 * 8. Full Windows process-tree termination + guaranteed capsule cleanup in `finally` +
 *    `outcomeUnknown: true` without automatic retries on interruption/failure.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildWorkerArgs, unwrapCmdExecutable } from "../cmdline.js";
import { killProcessTree } from "../process-utils.js";
import { buildWorkerSpawnEnv } from "../runner.js";
import { extractNativeSessionId } from "../session-ids.js";
import { extractUsage } from "../usage.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../worker-capsule.js";
import { readJsonAtomicWithIntegrity, writeJsonAtomic } from "./stores.js";
import type { BillingKind, DataClass, GateViolation } from "../routing-advisor.js";
import type { IduConfig, IduProfile, TokenUsage } from "../types.js";
import type {
	CacheReuseDenominatorKind,
	CacheWarmthState,
	PodaExecutorAdapter,
	PodaExecutorPlan,
	PodaExecutorResponse,
} from "./types.js";

export const EXPLICIT_LIVE_AUTH_TOKEN = "EXPLICIT_LIVE_AUTHORIZED" as const;

export interface UnknownQuotaCanaryException {
	enabled: boolean;
	scope: "canary_d0_only";
	maxProcesses: number;
	rationale: string;
}

export interface LiveModelAttestation {
	harness: string;
	model: string;
	provider: string;
	account: string;
	endpoint: string;
	billingKind: BillingKind;
	tariffVerifiedAt: string;
	/**
	 * Attestation MUST originate from operator/preflight verification external to
	 * the executor — never solely from executor self-declarations.
	 */
	attestationSource: "operator_verified_preflight" | "provider_catalog_verified";
	preflightEvidenceRef: string;
	noFallbackToUnapproved: true;
	disallowPaidFallback: true;
	/** Explicit honesty marker: internal `data-tiers.ts` tables are NOT contractual privacy/ZDR proof. */
	internalDataTiersNotContractualProof: true;
}

export interface CumulativeLiveBudgetUsage {
	schemaVersion: 1;
	processesStarted: number;
	/** Cumulative gross tokens observed (`input + cacheRead + cacheWrite + output`, provider-aware). */
	totalTokensObserved: number;
	/** Cumulative new/uncached tokens observed (`uncachedInput + cacheWrite + output`). */
	newTokensObserved: number;
	streamStepEventsObserved: number;
	cumulativeWallClockMs: number;
	observedMeteredUsd: number;
	lastUpdatedAt: string | null;
}

export interface PreventiveLimits {
	allowLiveExecution: boolean;
	liveAuthorizationToken: string;
	allowedDataClasses: readonly DataClass[];
	maxProcessesTotal: number;
	/** Cumulative gross token budget across turns/restarts (checked before spawn using persisted ledger). */
	maxCumulativeTokensTotal: number;
	/** Optional cumulative new/uncached token budget across turns/restarts (`uncachedInput + cacheWrite + output`). */
	maxCumulativeNewTokensTotal?: number;
	/** Cumulative stream step events across turns/restarts. */
	maxCumulativeStreamStepEvents: number;
	/** Cumulative wall-clock ms across turns/restarts. */
	maxCumulativeWallClockMs: number;
	/**
	 * Reactive monetary ceiling in USD (checked against provider-reported cost;
	 * NOT a provider-guaranteed billing cap).
	 */
	reactiveMaxMeteredUsd: number;
	/** Honest marker: controller-side USD limit is reactive, NOT a provider billing cap. */
	providerBillingCapGuaranteed: false;
	requirePureStockS0: true;
	/** Explicit bounded exception required when harness does not expose headless quota (e.g. OpenCode). */
	unknownQuotaException: UnknownQuotaCanaryException | null;
}

export interface ReactiveLimits {
	/** Max provider stream step events (`step_finish` / `turn.completed`) before killing process tree. */
	maxStreamStepEventsPerTurn: number;
	/** Max cumulative gross observed tokens (input+output+cache) per turn before killing process tree. */
	maxTotalTokensPerTurn: number;
	/** Optional max new/uncached tokens (`uncachedInput + cacheWrite + output`) per turn before killing process tree. */
	maxNewTokensPerTurn?: number;
	/** Hard wall-clock timeout per turn in milliseconds. */
	maxWallClockMs: number;
	/** Reactive monetary ceiling if provider emits cost fields during stream. */
	maxObservedMeteredUsd: number;
}

export interface RealStockExecutorConfig {
	adapterId?: string;
	harness: "opencode";
	cliVersion: string;
	workspacePath: string;
	/** Optional persistent ledger file path so cumulative limits survive controller process restarts. */
	budgetLedgerPath?: string;
	homeDir?: string;
	iduHome?: string;
	dataClass: DataClass;
	modelAttestation: LiveModelAttestation;
	preventiveLimits: PreventiveLimits;
	reactiveLimits: ReactiveLimits;
	/** Known headless quota snapshot; `null` for harnesses like OpenCode that do not expose headless quota. */
	quotaKnown: boolean;
	/** Optional external AbortSignal for manual/controller cancellation. */
	abortSignal?: AbortSignal;
	/**
	 * Test-only command override (e.g. `{ command: process.execPath, prefixArgs: ["-e", script] }`)
	 * so offline unit tests can exercise real OS spawning, streaming, reactive kill, and capsule
	 * cleanup at $0.00 with zero real LLM calls.
	 */
	testCommandOverride?: { command: string; args: string[] };
}

export function createEmptyCumulativeUsage(): CumulativeLiveBudgetUsage {
	return {
		schemaVersion: 1,
		processesStarted: 0,
		totalTokensObserved: 0,
		newTokensObserved: 0,
		streamStepEventsObserved: 0,
		cumulativeWallClockMs: 0,
		observedMeteredUsd: 0,
		lastUpdatedAt: null,
	};
}

export function loadCumulativeLiveBudgetUsage(filePath: string): CumulativeLiveBudgetUsage {
	const read = readJsonAtomicWithIntegrity<CumulativeLiveBudgetUsage>(filePath);
	if (read.corrupted) {
		throw new Error(
			`Corrupted cumulative budget ledger at "${filePath}" (${read.error ?? "integrity failure"}); failing closed to avoid resetting authorized budget.`,
		);
	}
	if (!read.data) return createEmptyCumulativeUsage();
	return {
		...read.data,
		newTokensObserved:
			typeof read.data.newTokensObserved === "number" && Number.isFinite(read.data.newTokensObserved)
				? read.data.newTokensObserved
				: 0,
	};
}

export function saveCumulativeLiveBudgetUsage(
	filePath: string,
	usage: CumulativeLiveBudgetUsage,
): void {
	writeJsonAtomic(filePath, usage);
}

export function getDefaultBudgetLedgerPath(stateRootDir: string, conversationId: string): string {
	const safe = conversationId.replace(/[^A-Za-z0-9._-]/g, "_") || "default";
	return join(stateRootDir, "operational", `${safe}.live-budget.json`);
}

export interface PreventiveGateResult {
	allowed: boolean;
	violations: GateViolation[];
	appliedUnknownQuotaException: boolean;
}

export interface CacheReuseMetrics {
	cacheWarmth: CacheWarmthState;
	cacheReuseRatio: number | null;
	denominatorKind: CacheReuseDenominatorKind;
}

/**
 * Computes honest cache warmth and effective cache reuse ratio without assuming
 * a resumed session is warm.
 *
 * - OpenCode `part.tokens`: `input` is uncached input, `cache.read` is cached read,
 *   `cache.write` is cache write -> denominator = `input + cacheRead + cacheWrite`.
 * - Codex `usage`: `input_tokens` includes `cached_input_tokens` -> denominator = `inputTokens`.
 */
export function computeCacheReuseMetrics(
	tokens: TokenUsage,
	harness: string,
): CacheReuseMetrics {
	const read = tokens.cacheReadTokens;
	if (read === null) {
		return {
			cacheWarmth: "unknown",
			cacheReuseRatio: null,
			denominatorKind: "unknown",
		};
	}

	const normHarness = harness.trim().toLowerCase();
	let denom: number | null = null;
	let kind: CacheReuseDenominatorKind = "unknown";

	if (normHarness === "opencode") {
		if (tokens.inputTokens !== null) {
			denom = tokens.inputTokens + read + (tokens.cacheWriteTokens ?? 0);
			kind = "opencode_additive";
		}
	} else if (normHarness === "codex") {
		if (tokens.inputTokens !== null) {
			denom = tokens.inputTokens;
			kind = "codex_inclusive";
		}
	} else if (tokens.inputTokens !== null) {
		denom = tokens.inputTokens + read;
		kind = "unknown";
	}

	const ratio =
		denom !== null && denom > 0
			? Math.round(Math.min(1, Math.max(0, read / denom)) * 10000) / 10000
			: null;

	return {
		cacheWarmth: read > 0 ? "observed_warm" : "observed_cold",
		cacheReuseRatio: ratio,
		denominatorKind: kind,
	};
}

/**
 * Enforces ALL preventive gates BEFORE spawning any child process (Conditions 1-7).
 */
export function validatePreventiveGates(params: {
	plan: PodaExecutorPlan;
	config: RealStockExecutorConfig;
	cumulativeUsage: CumulativeLiveBudgetUsage;
}): PreventiveGateResult {
	const { plan, config, cumulativeUsage } = params;
	const violations: GateViolation[] = [];
	let appliedUnknownQuotaException = false;

	// Condition 2: Explicit live authorization + dryRun === false + valid budget.
	if (plan.dryRun) {
		violations.push({
			code: "SECURITY_MISSING_MANDATORY_CONTROL",
			detail: "Plan has dryRun=true; live executor will never spawn in dry-run mode.",
		});
	}
	if (
		!config.preventiveLimits.allowLiveExecution ||
		config.preventiveLimits.liveAuthorizationToken !== EXPLICIT_LIVE_AUTH_TOKEN
	) {
		violations.push({
			code: "SECURITY_MISSING_MANDATORY_CONTROL",
			detail: "Missing explicit live authorization (allowLiveExecution + EXPLICIT_LIVE_AUTHORIZED).",
		});
	}

	if (
		!Number.isFinite(config.preventiveLimits.reactiveMaxMeteredUsd) ||
		config.preventiveLimits.reactiveMaxMeteredUsd < 0 ||
		!Number.isFinite(config.preventiveLimits.maxCumulativeTokensTotal) ||
		config.preventiveLimits.maxCumulativeTokensTotal <= 0 ||
		(config.preventiveLimits.maxCumulativeNewTokensTotal !== undefined &&
			(!Number.isFinite(config.preventiveLimits.maxCumulativeNewTokensTotal) ||
				config.preventiveLimits.maxCumulativeNewTokensTotal <= 0)) ||
		!Number.isFinite(config.preventiveLimits.maxCumulativeStreamStepEvents) ||
		config.preventiveLimits.maxCumulativeStreamStepEvents <= 0 ||
		!Number.isFinite(config.preventiveLimits.maxCumulativeWallClockMs) ||
		config.preventiveLimits.maxCumulativeWallClockMs <= 0 ||
		!Number.isFinite(config.reactiveLimits.maxTotalTokensPerTurn) ||
		config.reactiveLimits.maxTotalTokensPerTurn <= 0 ||
		(config.reactiveLimits.maxNewTokensPerTurn !== undefined &&
			(!Number.isFinite(config.reactiveLimits.maxNewTokensPerTurn) ||
				config.reactiveLimits.maxNewTokensPerTurn <= 0)) ||
		!Number.isFinite(config.reactiveLimits.maxStreamStepEventsPerTurn) ||
		config.reactiveLimits.maxStreamStepEventsPerTurn <= 0 ||
		!Number.isFinite(config.reactiveLimits.maxWallClockMs) ||
		config.reactiveLimits.maxWallClockMs <= 0
	) {
		violations.push({
			code: "BUDGET_UNKNOWN_METERED_COST",
			detail: "Invalid or incomplete live budget/reactive limit configuration; failing closed before spawn.",
		});
	}

	// Condition 1: Pure S0 capsule (0 MCPs, mediation="none").
	if (plan.allowedMcps.length > 0 || plan.mediation !== "none") {
		violations.push({
			code: "SECURITY_PERMISSION_MISMATCH",
			detail: `P01 requires pure S0 stock capsule (0 MCPs, mediation="none"); got allowedMcps=[${plan.allowedMcps.join(",")}], mediation="${plan.mediation}".`,
		});
	}

	// Condition 7: D0 synthetic ONLY in P01.
	if (!config.preventiveLimits.allowedDataClasses.includes(config.dataClass)) {
		violations.push({
			code: "PRIVACY_D3_FORBIDDEN",
			detail: `P01 real executor only allows dataClass in [${config.preventiveLimits.allowedDataClasses.join(",")}]; got "${config.dataClass}".`,
		});
	}

	// Condition 6 + Check 5: Verified model/provider/account/endpoint attestation from external preflight (NOT executor self-declaration).
	const att = config.modelAttestation;
	if (
		!att.model.trim() ||
		!att.provider.trim() ||
		!att.account.trim() ||
		!att.endpoint.trim() ||
		!att.tariffVerifiedAt.trim() ||
		!att.preflightEvidenceRef.trim() ||
		(att.attestationSource !== "operator_verified_preflight" &&
			att.attestationSource !== "provider_catalog_verified")
	) {
		violations.push({
			code: "PRIVACY_MISSING_ENDPOINT_IDENTITY",
			detail: "Incomplete or non-external LiveModelAttestation (model, provider, account, endpoint, tariffVerifiedAt, attestationSource, and preflightEvidenceRef are mandatory before spawn).",
		});
	}
	if (!att.noFallbackToUnapproved || !att.disallowPaidFallback) {
		violations.push({
			code: "PRIVACY_FALLBACK_UNRESTRICTED",
			detail: "Automatic fallback to unapproved or paid providers must be explicitly disabled.",
		});
	}

	// Condition 7 (operational): Resuming an OpenCode session MUST carry a valid native `ses...` ID.
	if (plan.resumed) {
		const nativeId = plan.nativeSessionId?.trim() ?? "";
		if (!nativeId || (config.harness === "opencode" && !/^ses[A-Za-z0-9_-]+$/.test(nativeId))) {
			violations.push({
				code: "SECURITY_MISSING_MANDATORY_CONTROL",
				detail: `Cannot resume ${config.harness} session without a valid native session ID (expected "ses...", got "${nativeId || "none"}").`,
			});
		}
	}

	// Cumulative preventive caps (persisted across restarts so restarts NEVER reset authorized budgets!).
	if (cumulativeUsage.processesStarted >= config.preventiveLimits.maxProcessesTotal) {
		violations.push({
			code: "BUDGET_METERED_EXCEEDED",
			detail: `Cumulative maxProcessesTotal (${config.preventiveLimits.maxProcessesTotal}) reached (${cumulativeUsage.processesStarted}).`,
		});
	}
	if (cumulativeUsage.totalTokensObserved >= config.preventiveLimits.maxCumulativeTokensTotal) {
		violations.push({
			code: "BUDGET_METERED_EXCEEDED",
			detail: `Cumulative gross token budget (${config.preventiveLimits.maxCumulativeTokensTotal}) reached (${cumulativeUsage.totalTokensObserved}).`,
		});
	}
	if (
		config.preventiveLimits.maxCumulativeNewTokensTotal !== undefined &&
		cumulativeUsage.newTokensObserved >= config.preventiveLimits.maxCumulativeNewTokensTotal
	) {
		violations.push({
			code: "BUDGET_METERED_EXCEEDED",
			detail: `Cumulative new/uncached token budget (${config.preventiveLimits.maxCumulativeNewTokensTotal}) reached (${cumulativeUsage.newTokensObserved}).`,
		});
	}
	if (
		cumulativeUsage.streamStepEventsObserved >=
		config.preventiveLimits.maxCumulativeStreamStepEvents
	) {
		violations.push({
			code: "BUDGET_METERED_EXCEEDED",
			detail: `Cumulative stream step-event budget (${config.preventiveLimits.maxCumulativeStreamStepEvents}) reached (${cumulativeUsage.streamStepEventsObserved}).`,
		});
	}
	if (cumulativeUsage.cumulativeWallClockMs >= config.preventiveLimits.maxCumulativeWallClockMs) {
		violations.push({
			code: "LATENCY_EXCEEDED",
			detail: `Cumulative wall-clock budget (${config.preventiveLimits.maxCumulativeWallClockMs}ms) reached (${cumulativeUsage.cumulativeWallClockMs}ms).`,
		});
	}
	if (
		cumulativeUsage.observedMeteredUsd > 0 &&
		cumulativeUsage.observedMeteredUsd >= config.preventiveLimits.reactiveMaxMeteredUsd
	) {
		violations.push({
			code: "BUDGET_METERED_EXCEEDED",
			detail: `Cumulative observed metered spend ($${cumulativeUsage.observedMeteredUsd}) reached reactive limit ($${config.preventiveLimits.reactiveMaxMeteredUsd}).`,
		});
	}

	// Condition 3: Unknown quota is NEVER treated as 0 or unlimited!
	if (!config.quotaKnown) {
		const exc = config.preventiveLimits.unknownQuotaException;
		const excValid =
			Boolean(exc?.enabled) &&
			exc?.scope === "canary_d0_only" &&
			config.dataClass === "D0" &&
			typeof exc?.rationale === "string" &&
			exc.rationale.trim().length > 0 &&
			exc.maxProcesses > 0 &&
			cumulativeUsage.processesStarted < exc.maxProcesses;
		if (!excValid) {
			violations.push({
				code: "QUOTA_UNKNOWN_FAIL_CLOSED",
				detail: `Harness "${config.harness}" does not expose headless quota; unknown quota is NEVER treated as 0 or unlimited and requires a valid bounded canary_d0_only exception.`,
			});
		} else {
			appliedUnknownQuotaException = true;
		}
	}

	return {
		allowed: violations.length === 0,
		violations,
		appliedUnknownQuotaException,
	};
}

/**
 * Computes gross observed tokens (`input + cacheRead + cacheWrite + output`) respecting
 * provider accounting semantics without double-counting `cacheRead` or `reasoning`.
 * Returns `null` when all constituent counters are unknown (`unknown !== 0`).
 */
export function computeObservedGrossTokens(tokens: TokenUsage, harness: string): number | null {
	const hasAny =
		tokens.inputTokens !== null ||
		tokens.outputTokens !== null ||
		tokens.cacheReadTokens !== null ||
		tokens.cacheWriteTokens !== null ||
		tokens.totalTokens !== null;
	if (!hasAny) return null;

	const inp = tokens.inputTokens ?? 0;
	const out = tokens.outputTokens ?? 0;
	const cRead = tokens.cacheReadTokens ?? 0;
	const cWrite = tokens.cacheWriteTokens ?? 0;
	const norm = harness.trim().toLowerCase();

	// OpenCode emits uncached `input` separately from `cache.read` and `cache.write`,
	// whereas `usage.ts` synthesizes `totalTokens = input + output`. Sum all prompt +
	// output components without double-counting `reasoning` (included inside output).
	if (norm === "opencode") {
		return Math.max(tokens.totalTokens ?? 0, inp + out + cRead + cWrite);
	}
	// Codex `inputTokens` ALREADY includes `cacheReadTokens` -> never double-count cacheRead!
	if (norm === "codex") {
		return Math.max(tokens.totalTokens ?? 0, inp + cWrite + out);
	}
	return tokens.totalTokens ?? inp + out;
}

/**
 * Computes new/uncached token consumption (`uncachedInput + cacheWrite + output`) respecting
 * provider semantics so cache hits are NOT conflated with fresh context/generation spend.
 * Returns `null` when neither input nor output tokens were observed (`unknown !== 0`).
 */
export function computeObservedNewTokens(tokens: TokenUsage, harness: string): number | null {
	if (
		tokens.inputTokens === null &&
		tokens.outputTokens === null &&
		tokens.cacheWriteTokens === null
	) {
		return null;
	}
	const inp = tokens.inputTokens ?? 0;
	const out = tokens.outputTokens ?? 0;
	const cRead = tokens.cacheReadTokens ?? 0;
	const cWrite = tokens.cacheWriteTokens ?? 0;
	const norm = harness.trim().toLowerCase();

	if (norm === "codex") {
		const uncachedInput = Math.max(0, inp - cRead);
		return uncachedInput + cWrite + out;
	}
	// OpenCode `input` is already uncached; `output` includes `reasoning`.
	return inp + cWrite + out;
}

export type ReactiveLimitKind =
	| "stream_step_events"
	| "total_tokens"
	| "new_tokens"
	| "wall_clock"
	| "observed_cost"
	| "unexpected_model_fallback"
	| "external_abort";

export interface ReactiveLimitBreach {
	limitKind: ReactiveLimitKind;
	detail: string;
}

export interface ReactiveAbortInfo {
	triggered: boolean;
	reason: string | null;
	/** Primary limit that triggered immediate process-tree termination. */
	limitKind: ReactiveLimitKind | null;
	/** All reactive limits simultaneously exceeded on the triggering event (distinguishes primary vs co-exceeded limits). */
	exceededLimits: ReactiveLimitBreach[];
}

export interface RealExecutorAuditArtifact {
	harness: string;
	command: string;
	args: string[];
	capsuleIsolation: string;
	capsuleCleanedUp: boolean;
	appliedUnknownQuotaException: boolean;
	reactiveAbort: ReactiveAbortInfo;
	/** Honest note: reactive limits cannot undo remote spend already incurred before stream event arrival. */
	reactiveLimitNote: string;
	internalDataTiersNotContractualProof: true;
}

/**
 * OpenCode Real Stock Executor Adapter implementing the agnostic `PodaExecutorAdapter`.
 * Keeps `dryRunSafe = false` so a `PodaController` in `dryRun: true` mode can NEVER
 * accidentally invoke this live adapter!
 */
export class OpenCodeRealStockExecutorAdapter implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness = "opencode";
	public readonly cliVersion: string;
	public readonly dryRunSafe = false;
	public readonly canApproveSecurity = false as const;

	private readonly config: RealStockExecutorConfig;
	private cumulativeUsage: CumulativeLiveBudgetUsage;
	public readonly auditLog: RealExecutorAuditArtifact[] = [];

	constructor(config: RealStockExecutorConfig) {
		this.config = config;
		this.cliVersion = config.cliVersion;
		this.adapterId = config.adapterId ?? `real-stock:${config.harness}`;
		this.cumulativeUsage = config.budgetLedgerPath
			? loadCumulativeLiveBudgetUsage(config.budgetLedgerPath)
			: createEmptyCumulativeUsage();
	}

	public getCumulativeUsage(): CumulativeLiveBudgetUsage {
		if (this.config.budgetLedgerPath) {
			this.cumulativeUsage = loadCumulativeLiveBudgetUsage(this.config.budgetLedgerPath);
		}
		return { ...this.cumulativeUsage };
	}

	private persistCumulativeUsage(): void {
		this.cumulativeUsage.lastUpdatedAt = new Date().toISOString();
		if (this.config.budgetLedgerPath) {
			saveCumulativeLiveBudgetUsage(this.config.budgetLedgerPath, this.cumulativeUsage);
		}
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		// Always reload persisted cumulative usage before checking preventive gates (Check 4).
		const currentCumulative = this.getCumulativeUsage();
		const gate = validatePreventiveGates({
			plan,
			config: this.config,
			cumulativeUsage: currentCumulative,
		});
		if (!gate.allowed) {
			return {
				ok: false,
				provenance: "real_stock_executor",
				outcomeUnknown: false,
				nativeSessionId: null,
				summary: `Preventive gate refused live execution: ${gate.violations.map((v) => `${v.code}: ${v.detail}`).join("; ")}`,
				changedFiles: [],
				commitRef: null,
				observedCacheWarmth: "unknown",
				observedCacheReuseRatio: null,
				cacheReuseDenominatorKind: "unknown",
				observedPrefixTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				observedInputTokens: null,
				observedOutputTokens: null,
				observedReasoningTokens: null,
				observedGrossTokens: null,
				observedNewTokens: null,
				processTermination: "preventive_gate_blocked",
				interruptionCause: `controller_preventive_gate:${gate.violations.map((v) => v.code).join(",")}`,
				agentProcessesStarted: 0,
				streamStepEventsObserved: 0,
				observedModelInferences: 0,
				inferenceCountSemantics: "deterministic_zero",
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				latencyMs: 0,
			};
		}

		// Prepare isolated S0 capsule (0 MCPs, zero global config mutation).
		const capsule = prepareWorkerCapsule({
			harness: this.harness,
			runId: `p01-${plan.sessionId}-${Date.now()}`,
			allowedMcps: [],
			allowEngramWrite: false,
			homeDir: this.config.homeDir,
			iduHome: this.config.iduHome,
		});

		const profile: IduProfile = {
			harness: this.harness,
			model: this.config.modelAttestation.model,
			permissions: "workspace",
			timeoutMs: this.config.reactiveLimits.maxWallClockMs,
		};
		const minimalConfig: IduConfig = {
			version: "2.4.0",
			oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
			defaultTimeoutMs: this.config.reactiveLimits.maxWallClockMs,
			maxConcurrentWorkers: 1,
			clis: {},
		};
		const built = buildWorkerArgs(profile, plan.prompt, [], minimalConfig, {
			sessionId: plan.sessionId,
			nativeSessionId: plan.resumed ? (plan.nativeSessionId ?? undefined) : undefined,
			isResumed: plan.resumed,
			stock: true,
			homeDir: this.config.homeDir,
		});

		const env = buildWorkerSpawnEnv({
			harness: this.harness,
			args: built.args,
			env: {
				...capsule.envOverrides,
				IDU_WORKER: "true",
			},
		});

		const spawnTarget = this.config.testCommandOverride
			? { command: this.config.testCommandOverride.command, args: this.config.testCommandOverride.args }
			: unwrapCmdExecutable(built.command, built.args);

		const startMs = Date.now();
		let fullStdout = "";
		let fullStderr = "";
		let streamStepEvents = 0;
		let child: ChildProcess | null = null;
		let reactiveAbort: ReactiveAbortInfo = {
			triggered: false,
			reason: null,
			limitKind: null,
			exceededLimits: [],
		};

		try {
			// Persist process launch increment IMMEDIATELY before spawning so even a hard crash counts it!
			this.cumulativeUsage.processesStarted += 1;
			this.persistCumulativeUsage();
			child = spawn(spawnTarget.command, spawnTarget.args, {
				cwd: this.config.workspacePath,
				env,
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
				detached: process.platform !== "win32",
			});

			const triggerReactiveKill = (
				limitKind: ReactiveLimitKind,
				reason: string,
				simultaneousBreaches?: ReactiveLimitBreach[],
			) => {
				if (reactiveAbort.triggered) return;
				const breaches =
					simultaneousBreaches && simultaneousBreaches.length > 0
						? simultaneousBreaches
						: [{ limitKind, detail: reason }];
				reactiveAbort = { triggered: true, reason, limitKind, exceededLimits: breaches };
				if (child) killProcessTree(child, reason);
			};

			const timer = setTimeout(() => {
				triggerReactiveKill(
					"wall_clock",
					`Reactive wall-clock timeout exceeded (${this.config.reactiveLimits.maxWallClockMs}ms).`,
				);
			}, this.config.reactiveLimits.maxWallClockMs);
			timer.unref();

			const onExternalAbort = () => {
				triggerReactiveKill("external_abort", "External AbortSignal triggered process-tree termination.");
			};
			if (this.config.abortSignal) {
				if (this.config.abortSignal.aborted) onExternalAbort();
				else this.config.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
			}

			let lineBuffer = "";
			const inspectJsonLine = (line: string) => {
				const trimmed = line.trim();
				if (!trimmed.startsWith("{")) return;
				try {
					const parsed = JSON.parse(trimmed) as Record<string, unknown>;
					const type = typeof parsed.type === "string" ? parsed.type : "";

					// Condition 6: Detect unexpected model fallback in stream!
					const echoedModel =
						typeof parsed.model === "string"
							? parsed.model
							: typeof (parsed.part as Record<string, unknown> | undefined)?.model === "string"
								? String((parsed.part as Record<string, unknown>).model)
								: null;
					if (
						echoedModel &&
						!echoedModel.toLowerCase().includes(this.config.modelAttestation.model.split("/").pop()!.toLowerCase())
					) {
						triggerReactiveKill(
							"unexpected_model_fallback",
							`Detected unexpected model "${echoedModel}" != attested "${this.config.modelAttestation.model}".`,
						);
						return;
					}

					if (type === "step_finish" || type === "turn.completed") {
						streamStepEvents += 1;
						const liveUsage = extractUsage(fullStdout, this.harness);
						const obsTotal = computeObservedGrossTokens(liveUsage.tokens, this.harness);
						const obsNew = computeObservedNewTokens(liveUsage.tokens, this.harness);
						const simultaneous: ReactiveLimitBreach[] = [];

						if (streamStepEvents > this.config.reactiveLimits.maxStreamStepEventsPerTurn) {
							simultaneous.push({
								limitKind: "stream_step_events",
								detail: `Reactive step-event limit exceeded (${streamStepEvents} > ${this.config.reactiveLimits.maxStreamStepEventsPerTurn}).`,
							});
						}
						if (obsTotal !== null && obsTotal > this.config.reactiveLimits.maxTotalTokensPerTurn) {
							simultaneous.push({
								limitKind: "total_tokens",
								detail: `Reactive gross-token limit exceeded (${obsTotal} > ${this.config.reactiveLimits.maxTotalTokensPerTurn}).`,
							});
						}
						if (
							this.config.reactiveLimits.maxNewTokensPerTurn !== undefined &&
							obsNew !== null &&
							obsNew > this.config.reactiveLimits.maxNewTokensPerTurn
						) {
							simultaneous.push({
								limitKind: "new_tokens",
								detail: `Reactive new/uncached-token limit exceeded (${obsNew} > ${this.config.reactiveLimits.maxNewTokensPerTurn}).`,
							});
						}
						if (
							liveUsage.reportedCostUsd !== null &&
							liveUsage.reportedCostUsd > this.config.reactiveLimits.maxObservedMeteredUsd
						) {
							simultaneous.push({
								limitKind: "observed_cost",
								detail: `Reactive metered cost limit exceeded ($${liveUsage.reportedCostUsd} > $${this.config.reactiveLimits.maxObservedMeteredUsd}).`,
							});
						}

						if (simultaneous.length > 0) {
							const primary = simultaneous[0];
							triggerReactiveKill(primary.limitKind, primary.detail, simultaneous);
						}
					}
				} catch {
					// Ignore non-JSON lines cleanly
				}
			};

			const exitCode: number | null = await new Promise((resolveExit) => {
				child!.stdout?.setEncoding("utf8");
				child!.stderr?.setEncoding("utf8");
				child!.stdout?.on("data", (chunk: string) => {
					fullStdout += chunk;
					lineBuffer += chunk;
					let nl = lineBuffer.indexOf("\n");
					while (nl !== -1) {
						inspectJsonLine(lineBuffer.slice(0, nl));
						lineBuffer = lineBuffer.slice(nl + 1);
						nl = lineBuffer.indexOf("\n");
					}
				});
				child!.stderr?.on("data", (chunk: string) => {
					fullStderr += chunk;
				});
				child!.on("error", (err) => {
					fullStderr += `\nspawn error: ${err.message}`;
					resolveExit(-1);
				});
				child!.on("close", (code) => {
					if (lineBuffer.trim()) inspectJsonLine(lineBuffer);
					resolveExit(code);
				});
			});

			clearTimeout(timer);
			if (this.config.abortSignal) {
				this.config.abortSignal.removeEventListener("abort", onExternalAbort);
			}

			const latencyMs = Date.now() - startMs;
			const usage = extractUsage(fullStdout, this.harness);
			const nativeSessionId = extractNativeSessionId(fullStdout, this.harness) ?? null;
			const cacheMetrics = computeCacheReuseMetrics(usage.tokens, this.harness);

			// Persist cumulative gross tokens, new/uncached tokens, stream step events, wall-clock ms, and observed spend across restarts!
			const turnObservedGrossTokens = computeObservedGrossTokens(usage.tokens, this.harness);
			const turnObservedNewTokens = computeObservedNewTokens(usage.tokens, this.harness);
			if (turnObservedGrossTokens !== null) {
				this.cumulativeUsage.totalTokensObserved += turnObservedGrossTokens;
			}
			if (turnObservedNewTokens !== null) {
				this.cumulativeUsage.newTokensObserved += turnObservedNewTokens;
			}
			this.cumulativeUsage.streamStepEventsObserved += streamStepEvents;
			this.cumulativeUsage.cumulativeWallClockMs += latencyMs;
			if (usage.reportedCostUsd !== null) {
				this.cumulativeUsage.observedMeteredUsd =
					Math.round((this.cumulativeUsage.observedMeteredUsd + usage.reportedCostUsd) * 1_000_000) /
					1_000_000;
			}
			this.persistCumulativeUsage();

			// Condition 11: Any reactive kill, timeout, external abort, or non-zero exit
			// leaves side-effect state uncertain -> outcomeUnknown = true, NEVER auto-retry!
			const failedOrAborted = reactiveAbort.triggered || exitCode !== 0;
			const processTermination = reactiveAbort.triggered
				? "reactive_limit_abort"
				: exitCode === 0
					? "completed"
					: "nonzero_exit";
			const interruptionCause = reactiveAbort.triggered
				? reactiveAbort.exceededLimits.length > 1
					? `controller_reactive_limit:${reactiveAbort.limitKind ?? "unknown"}[simultaneous:${reactiveAbort.exceededLimits.map((b) => b.limitKind).join("+")}]`
					: `controller_reactive_limit:${reactiveAbort.limitKind ?? "unknown"}`
				: exitCode !== 0
					? `executor_nonzero_exit:${exitCode ?? "null"}`
					: null;

			return {
				ok: !failedOrAborted,
				provenance: "real_stock_executor",
				outcomeUnknown: failedOrAborted,
				processTermination,
				interruptionCause,
				nativeSessionId,
				summary: reactiveAbort.triggered
					? `Reactive limit terminated process tree (${reactiveAbort.limitKind}): ${reactiveAbort.reason}`
					: exitCode === 0
						? `OpenCode S0 completed (${streamStepEvents} step_finish event(s), cache=${cacheMetrics.cacheWarmth}, reuseRatio=${cacheMetrics.cacheReuseRatio ?? "unknown"}).`
						: `OpenCode S0 exited with code ${exitCode} (outcomeUnknown=true, no auto-retry). ${fullStderr.slice(0, 160)}`,
				changedFiles: [],
				commitRef: null,
				observedCacheWarmth: cacheMetrics.cacheWarmth,
				observedCacheReuseRatio: cacheMetrics.cacheReuseRatio,
				cacheReuseDenominatorKind: cacheMetrics.denominatorKind,
				observedPrefixTokens:
					usage.tokens.inputTokens !== null
						? usage.tokens.inputTokens + (usage.tokens.cacheReadTokens ?? 0)
						: null,
				observedCacheReadTokens: usage.tokens.cacheReadTokens,
				observedCacheWriteTokens: usage.tokens.cacheWriteTokens,
				observedInputTokens: usage.tokens.inputTokens,
				observedOutputTokens: usage.tokens.outputTokens,
				observedReasoningTokens: usage.tokens.reasoningTokens,
				observedGrossTokens: turnObservedGrossTokens,
				observedNewTokens: turnObservedNewTokens,
				agentProcessesStarted: 1,
				streamStepEventsObserved: streamStepEvents,
				// Condition 4: step_finish events are NOT proven 1:1 with individual model calls!
				observedModelInferences: null,
				inferenceCountSemantics: "step_events_not_proven_1to1_model_calls",
				meteredCostUsd:
					usage.reportedCostUsd !== null
						? usage.reportedCostUsd
						: this.config.modelAttestation.billingKind === "free"
							? 0
							: null,
				apiEquivalentUsd: null,
				latencyMs,
			};
		} finally {
			// Guaranteed cleanup of ephemeral capsule directory even on abort/crash/kill.
			if (capsule.capsuleDir) {
				cleanupWorkerCapsule(capsule.capsuleDir, this.config.iduHome);
			}
			const capsuleCleanedUp = capsule.capsuleDir ? !existsSync(capsule.capsuleDir) : true;
			this.auditLog.push({
				harness: this.harness,
				command: spawnTarget.command,
				args: spawnTarget.args,
				capsuleIsolation: capsule.manifest.isolation,
				capsuleCleanedUp,
				appliedUnknownQuotaException: gate.appliedUnknownQuotaException,
				reactiveAbort,
				reactiveLimitNote:
					"Reactive limits terminate the local child process tree upon stream event arrival; tokens/spend already billed remotely prior to event emission cannot be undone by the controller.",
				internalDataTiersNotContractualProof: true,
			});
		}
	}
}
