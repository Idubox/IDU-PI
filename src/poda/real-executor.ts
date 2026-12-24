/**
 * PODA P01 / P02.0 — Harness-Agnostic Controlled Real Stock Executor Adapter
 * (Shared core with thin drivers for OpenCode and Codex; zero duplication).
 *
 * Reuses existing IDU-PI modules directly:
 * - `prepareWorkerCapsule` / `cleanupWorkerCapsule` (`src/worker-capsule.ts`)
 * - `buildWorkerArgs` / `unwrapCmdExecutable` (`src/cmdline.ts`)
 * - `buildWorkerSpawnEnv` (`src/runner.ts`)
 * - `codexQuotaSource` (`src/quota.ts`)
 * - `extractUsage` (`src/usage.ts`)
 * - `extractNativeSessionId` / `isUuid` (`src/session-ids.ts`)
 * - `killChildTreeAsync` (`src/poda/terminal/process-kill.ts`, Windows) and `killProcessTree` (`src/process-utils.ts`, POSIX group)
 *
 * Architectural guarantees:
 * 1. Separates config-level capsule isolation (`certified` for OpenCode S0 vs
 *    `stock_with_residuals` for Codex S0 with explicit residuals) from OS kernel
 *    sandboxing (`osKernelSandboxActive: false` unless externally containerized).
 * 2. Dry-run by default; live execution requires explicit authorization + valid budget.
 * 3. Preserves provider-specific stream & token semantics:
 *    - OpenCode `step_finish` (`opencode_additive`): emits per-step deltas; captures
 *      `firstStepCacheReuseRatio` as a prior-prefix reuse indicator (NOT exclusive
 *      proof of inter-turn cache).
 *    - Codex `turn.completed` (`codex_inclusive`): emits aggregated turn totals;
 *      NEVER equated with `step_finish`, NEVER infers internal call count, and
 *      NEVER double-counts `cached_input_tokens`.
 * 4. Strictly separates 6 economic dimensions:
 *    - `meteredCostUsd` (`null` for flat subscriptions when no pay-per-use exists)
 *    - `additionalMonetarySpendUsd` (`0` when no overage on flat plan)
 *    - `apiEquivalentUsd` (shadow reference, never invoice)
 *    - quota opportunity cost (advisor preference weight, never invoice)
 *    - minimum availability reserve floor (`reserve5hPct`, `reserveWeeklyPct`)
 *    - maximum experiment quota budget (`maxExperiment5hPp`, `maxExperimentWeeklyPp`)
 * 5. Validates quota account, model availability, windows, reset timestamps, and
 *    freshness BEFORE spawn; protects reserve floor with conservative pre-spawn
 *    estimates; marks deltas `null` on window resets or missing telemetry; and
 *    never assumes exclusive PODA attribution under concurrent account usage.
 * 6. Prohibits silent fallback to paid models or unapproved providers, and never
 *    auto-retries operations with unknown outcomes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildWorkerArgs, unwrapCmdExecutable } from "../cmdline.js";
import { readPackageVersion } from "../version.js";
import { killProcessTree } from "../process-utils.js";
import { killChildTreeAsync } from "./terminal/process-kill.js";
import { codexQuotaSource } from "../quota.js";
import { buildWorkerSpawnEnv } from "../runner.js";
import { extractNativeSessionId, isUuid } from "../session-ids.js";
import { extractUsage } from "../usage.js";
import {
	cleanupWorkerCapsule,
	detectCodexWindowsSandboxMode,
	prepareWorkerCapsule,
	type CodexCapsuleProfile,
	type PrepareWorkerCapsuleOptions,
	type PreparedWorkerCapsule,
} from "../worker-capsule.js";
import {
	inspectCodexRolloutForSession,
	type CodexRolloutTelemetrySummary,
} from "./codex-rollout.js";
import {
	DEFAULT_BACKPACK_COMPILER_REGISTRY,
	type CompiledBackpackCapsule,
} from "./backpack-compiler.js";
import type { DeliveredBackpackReport } from "./backpack-planner.js";
import {
	acquireSessionExecutionLock,
	readJsonAtomicWithIntegrity,
	SessionExecutionLockError,
	writeJsonAtomic,
} from "./stores.js";
import type {
	BillingKind,
	DataClass,
	GateViolation,
	QuotaAttributionStatus,
} from "../routing-advisor.js";
import type {
	CapsuleIsolationLevel,
	IduConfig,
	IduProfile,
	QuotaSnapshot,
	ReasoningAccountingMode,
	ReasoningEffort,
	TokenUsage,
} from "../types.js";
import type {
	CacheReuseDenominatorKind,
	CacheWarmthState,
	InferenceCountSemantics,
	PodaExecutorAdapter,
	PodaExecutorPlan,
	PodaExecutorResponse,
	StreamEventKind,
} from "./types.js";

export const EXPLICIT_LIVE_AUTH_TOKEN = "EXPLICIT_LIVE_AUTHORIZED" as const;

export type SupportedRealStockHarness = "opencode" | "codex" | "pi" | "claude";

export interface UnknownQuotaCanaryException {
	enabled: boolean;
	scope: "canary_d0_only";
	maxProcesses: number;
	rationale: string;
}

export interface QuotaBudgetControls {
	/** Minimum availability reserve floors protected BEFORE spawn (percentage points remaining). */
	reserve5hPct: number;
	reserveWeeklyPct: number;
	/** Maximum authorized consumption for THIS experiment across turns/restarts (percentage points). */
	maxExperiment5hPp: number;
	maxExperimentWeeklyPp: number;
	/** Conservative pre-spawn per-turn estimates deducted virtually when checking reserve floors. */
	conservativeEstimated5hPpPerTurn: number;
	conservativeEstimatedWeeklyPpPerTurn: number;
	/** Maximum allowed age of quota snapshot before failing closed (default: 120_000 ms). */
	maxQuotaStalenessMs?: number;
}

export interface LiveModelAttestation {
	harness: string;
	model: string;
	/** Optional reasoning effort, strictly distinct from `model` and `serviceTier`. */
	effort?: ReasoningEffort | null;
	/** Optional speed/service tier (e.g. Codex `service_tier = "fast"`), strictly distinct from `model` and `effort`. */
	serviceTier?: string | null;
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

export interface SessionCumulativeTelemetrySnapshot {
	harness: SupportedRealStockHarness;
	nativeSessionId: string;
	cumulativeInputTokens: number | null;
	cumulativeCacheReadTokens: number | null;
	cumulativeCacheWriteTokens: number | null;
	cumulativeOutputTokens: number | null;
	cumulativeReasoningTokens: number | null;
	cumulativeGrossTokens: number | null;
	cumulativeNewTokens: number | null;
	cumulativeModelCalls: number | null;
	provenance: "codex_turn_completed_and_rollout" | "codex_turn_completed" | "opencode_step_finish" | "pi_turn_end" | "claude_result";
	capturedAt: string;
}

export interface SessionIncrementalTelemetryResult {
	isResumedCumulativeDelta: boolean;
	identityMatched: boolean;
	monotonicityViolation: boolean;
	monotonicityDetail: string | null;
	provenance: string;
	incrementalTokens: TokenUsage;
	incrementalGrossTokens: number | null;
	incrementalNewTokens: number | null;
	incrementalModelCalls: number | null;
	reasoningAccountingMode?: ReasoningAccountingMode;
	firstStepOfTurnCacheReuseRatio: number | null;
	updatedSnapshot: SessionCumulativeTelemetrySnapshot;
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
	/** Cumulative account quota delta observed on 5h window during this experiment (concurrent usage possible). */
	observed5hPpUsed: number;
	/** Cumulative account quota delta observed on weekly window during this experiment (concurrent usage possible). */
	observedWeeklyPpUsed: number;
	/** Non-null when a previous turn's post-turn quota delta was unknown/stale/reset, blocking subsequent spawns fail-closed. */
	quotaBudgetUncertainReason?: string | null;
	/** Per-native-session cumulative snapshots so resumed Codex turns compute incremental deltas without double-counting. */
	sessionTelemetrySnapshots?: Record<string, SessionCumulativeTelemetrySnapshot>;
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
	/** Cumulative stream events across turns/restarts. */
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
	requirePureStockS0: boolean;
	/**
	 * Minimum acceptable config-level capsule isolation.
	 * Defaults to `"certified"` for OpenCode and `"stock_with_residuals"` for Codex
	 * (Codex MUST NOT be misclassified as `"certified"`).
	 */
	minAllowedIsolation?: "certified" | "stock_with_residuals";
	/** Explicit bounded exception required when harness does not expose headless quota (e.g. OpenCode). */
	unknownQuotaException: UnknownQuotaCanaryException | null;
	/** Explicit reserve floors and experiment quota caps when harness exposes headless quota (e.g. Codex). */
	quotaBudget?: QuotaBudgetControls | null;
}

export interface ReactiveLimits {
	/** Max provider stream events (`step_finish` for OpenCode, `turn.completed` for Codex) before killing process tree. */
	maxStreamStepEventsPerTurn: number;
	/** Max cumulative gross observed tokens per turn before killing process tree. */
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
	harness: SupportedRealStockHarness;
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
	/** Known headless quota snapshot capability (`true` for Codex, `false` for OpenCode). */
	quotaKnown: boolean;
	/** Optional injectable quota reader (defaults to `codexQuotaSource.read()` on Codex; injectable for offline tests). */
	quotaReader?: () => Promise<QuotaSnapshot>;
	/** Optional deterministic native Claude session ID factory for offline transport tests only; live default is randomUUID(). */
	claudeSessionIdFactory?: () => string;
	/** Optional clock override for deterministic freshness testing. */
	nowMsFn?: () => number;
	/** Optional external AbortSignal for manual/controller cancellation. */
	abortSignal?: AbortSignal;
	/** Isolate OpenCode `XDG_DATA_HOME` & `OPENCODE_DB` inside capsule dir so host auth.json/opencode.db are bypassed. */
	isolateOpenCodeDataHome?: boolean;
	/** Optional expected `QuotaSnapshot.harness` override when gateway billing belongs to a distinct provider (e.g. `"commandcode"` inside `opencode`). */
	expectedQuotaHarness?: string;
	/** Transient in-memory env vars injected strictly into child `spawn()` env and scrubbed immediately after spawn (never logged/persisted). */
	ephemeralEnvProvider?: () => Record<string, string>;
	/** Isolate Pi `PI_CODING_AGENT_DIR` inside capsule dir (minimal `settings.json` + sanitized `models.json`). */
	isolatePiAgentDir?: boolean;
	/** Dedicated persisted Pi `--session-dir` kept separate from disposable capsule config/auth dirs (P05.0). */
	piSessionDir?: string;
	/** Optional explicit Pi `--tools` allowlist reloaded fresh on start/resume (e.g. `["read","edit","write"]`). */
	piTools?: string[];
	/** Optional explicit Pi `--skill` files/dirs loaded per launch (in addition to `PI_BACKPACK_COMPILER`). */
	piSkills?: string[];
	/**
	 * When true, Pi skill files materialized by PODA's backpack compiler are passed
	 * explicitly with `--skill` while `--no-skills` remains active to suppress host
	 * and project auto-discovery. Without this opt-in, `--no-skills` would leave
	 * settings-only materialized skills unavailable to Pi v1.10.0.
	 */
	piExposeCompiledBackpackSkills?: boolean;
	/** Optional explicit Pi `--append-system-prompt` text/file injected fresh on start/resume. */
	piAppendSystemPrompt?: string;
	/** Isolated cockpit Pi dir that worker capsules are strictly forbidden from sharing (P05.0). */
	cockpitPiAgentDir?: string;
	/** Optional state root dir for enforcing exclusive per-session execution locks across processes (P05.0). */
	sessionLockStateRootDir?: string;
	/** Sanitized single-provider definition written into isolated `PI_CODING_AGENT_DIR/models.json`. */
	piAgentProviderConfig?: PrepareWorkerCapsuleOptions["piAgentProviderConfig"];
	/** Remove unrelated `*_API_KEY` env vars from child process env so isolated harness cannot fall back to unapproved providers. */
	stripForeignProviderApiKeys?: boolean;
	/**
	 * Optional Codex capsule profile (P02.1.2):
	 * - `"stock_with_residuals"` (default): traditional `--ignore-user-config` over `~/.codex`.
	 * - `"isolated_codex_home"`: session-persistent minimal `CODEX_HOME` outside `%TEMP%` with hardlinked `auth.json`.
	 */
	codexCapsuleProfile?: CodexCapsuleProfile;
	/** Optional Windows sandbox backend for Codex (`"unelevated"` | `"elevated"` | `null`); auto-detected on win32 when omitted. */
	codexWindowsSandboxMode?: "unelevated" | "elevated" | null;
	/** Disable optional Codex connectors (`apps`, `plugins`, `remote_plugin`, `[agents].enabled=false`) in `isolated_codex_home` (default: true). */
	codexDisableOptionalConnectors?: boolean;
	/** Enforce `CODEX_HOME` outside `os.tmpdir()` when using `isolated_codex_home` (default: true on live runs, false if `testCommandOverride` set). */
	requireCodexHomeOutsideTemp?: boolean;
	/** Enforce hardlinking `~/.codex/auth.json` without copying credentials (default: true on live runs, false if `testCommandOverride` set). */
	requireCodexAuthLink?: boolean;
	/**
	 * Test-only command override so offline unit tests can exercise real OS spawning,
	 * streaming, reactive kill, quota gating, and capsule cleanup at $0.00 with zero real LLM calls.
	 */
	testCommandOverride?: { command: string; args: string[] };
}

/**
 * Thin harness driver contract encapsulating ONLY harness-specific mechanics so
 * OpenCode, Codex, and future CLIs share one controller, budget ledger, and gate core.
 */
export interface RealHarnessDriverSpec {
	readonly harness: SupportedRealStockHarness;
	readonly defaultMinIsolation: "certified" | "stock_with_residuals";
	readonly streamEventType: "step_finish" | "turn.completed" | "turn_end" | "result";
	readonly streamEventKind: StreamEventKind;
	readonly inferenceCountSemantics: InferenceCountSemantics;
	readonly supportsPerStepFirstStepCache: boolean;
	isValidNativeSessionId(nativeId: string): boolean;
	nativeSessionFormatHint: string;
	buildExtraCodexConfigOverrides?(config: RealStockExecutorConfig): string[];
	/** Optional post-processor for CLI args (e.g. enforcing Codex safe native sandbox flags or Pi strict isolation flags). */
	transformBuiltArgs?(args: string[], config: RealStockExecutorConfig, capsule?: PreparedWorkerCapsule): string[];
	nativeCliSandboxFlag?: string | null;
	collectKnownHostResiduals?(homeDir: string | undefined): string[];
	defaultQuotaReader?: () => Promise<QuotaSnapshot>;
}

const ISOLATION_RANK: Record<CapsuleIsolationLevel, number> = {
	unsupported: 0,
	partial: 1,
	stock_with_residuals: 2,
	certified: 3,
};

function collectCodexHostResiduals(homeDir: string | undefined): string[] {
	const out: string[] = [];
	const base = homeDir ? join(homeDir, ".codex") : null;
	if (base && existsSync(join(base, "AGENTS.md"))) {
		out.push("~/.codex/AGENTS.md present and loaded even under --ignore-user-config (R-06)");
	}
	if (base && existsSync(join(base, "skills"))) {
		out.push("~/.codex/skills directory present (must verify whether skill metadata loads under --ignore-user-config)");
	}
	if (base && existsSync(join(base, "rules"))) {
		out.push("~/.codex/rules present (--ignore-rules intentionally NOT forced so mandatory project execpolicy .rules are never stripped)");
	}
	return out;
}

function collectClaudeHostResiduals(homeDir: string | undefined): string[] {
	const out: string[] = [];
	const base = homeDir ? join(homeDir, ".claude") : null;
	if (base && existsSync(join(base, "CLAUDE.md"))) {
		out.push("~/.claude/CLAUDE.md present and may load even with strict MCP config");
	}
	if (base && existsSync(join(base, "settings.json"))) {
		out.push("~/.claude/settings.json present; managed settings/hooks may still apply");
	}
	out.push("Claude OAuth/keychain auth preserved; no OS-level sandbox active; native CLI may access same-user files.");
	return out;
}

/** Distinct Claude assistant message IDs observed in stream-json; each is one API response, not a result event count. */
export function countClaudeAssistantMessageIds(stdout: string): number | null {
	const ids = new Set<string>();
	for (const line of stdout.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		try {
			const ev = JSON.parse(trimmed) as Record<string, unknown>;
			if (ev.type !== "assistant") continue;
			const msg = ev.message as Record<string, unknown> | undefined;
			const id = typeof msg?.id === "string" && msg.id.trim() ? msg.id.trim() : null;
			if (id) ids.add(id);
		} catch {
			// ignore non-JSON lines
		}
	}
	return ids.size > 0 ? ids.size : null;
}

export const REAL_HARNESS_DRIVERS: Record<SupportedRealStockHarness, RealHarnessDriverSpec> = {
	opencode: {
		harness: "opencode",
		defaultMinIsolation: "certified",
		streamEventType: "step_finish",
		streamEventKind: "opencode_step_finish",
		inferenceCountSemantics: "step_events_not_proven_1to1_model_calls",
		supportsPerStepFirstStepCache: true,
		isValidNativeSessionId: (id) => /^ses[A-Za-z0-9_-]+$/.test(id),
		nativeSessionFormatHint: "ses...",
	},
	codex: {
		harness: "codex",
		defaultMinIsolation: "stock_with_residuals",
		streamEventType: "turn.completed",
		streamEventKind: "codex_turn_completed",
		inferenceCountSemantics: "aggregated_turn_event_not_model_calls",
		supportsPerStepFirstStepCache: false,
		isValidNativeSessionId: (id) => isUuid(id),
		nativeSessionFormatHint: "UUID thread_id",
		nativeCliSandboxFlag: "workspace-write",
		buildExtraCodexConfigOverrides: (cfg) => {
			// P02.1.2 empirical fix: `codex exec` and `codex exec resume` do NOT inherit top-level
			// `--sandbox` / `--ask-for-approval` placed before `exec` (those silently fell back to
			// `read-only` + `on-request` in P02.1). Both `exec` and `exec resume` DO accept `-c`
			// config overrides AFTER `exec` / `exec resume`, and Windows requires `windows.sandbox`
			// (`"unelevated"` | `"elevated"`) so `workspace-write` does not downgrade to `read-only`.
			const overrides: string[] = [
				'sandbox_mode="workspace-write"',
				'approval_policy="never"',
			];
			const winSandbox =
				cfg.codexWindowsSandboxMode !== undefined
					? cfg.codexWindowsSandboxMode
					: process.platform === "win32"
						? detectCodexWindowsSandboxMode(cfg.homeDir)
						: null;
			if (winSandbox === "unelevated" || winSandbox === "elevated") {
				overrides.push(`windows.sandbox=${JSON.stringify(winSandbox)}`);
			}
			const tier = cfg.modelAttestation.serviceTier?.trim();
			if (tier) {
				overrides.push(`service_tier=${JSON.stringify(tier)}`);
			}
			return overrides;
		},
		transformBuiltArgs: (args, cfg) => {
			// P02.1 / P02.1.2 hard safety rule: NEVER pass --dangerously-bypass-approvals-and-sandbox!
			// Never pass `--ignore-rules` either so mandatory project `.rules` stay active.
			// When using `isolated_codex_home`, strip `--ignore-user-config` so Codex loads our
			// minimal controlled `$CODEX_HOME/config.toml` (disabling apps/plugins/agents while
			// keeping `~/.codex` untouched).
			const isIsolated = cfg.codexCapsuleProfile === "isolated_codex_home";
			return args.filter((a) => {
				if (a === "--dangerously-bypass-approvals-and-sandbox") return false;
				if (a === "--ignore-rules") return false;
				if (isIsolated && a === "--ignore-user-config") return false;
				return true;
			});
		},
		collectKnownHostResiduals: collectCodexHostResiduals,
		defaultQuotaReader: () => codexQuotaSource.read(),
	},
	pi: {
		harness: "pi",
		defaultMinIsolation: "stock_with_residuals",
		streamEventType: "turn_end",
		streamEventKind: "pi_turn_end",
		inferenceCountSemantics: "step_events_not_proven_1to1_model_calls",
		supportsPerStepFirstStepCache: true,
		isValidNativeSessionId: (id) => /^[A-Za-z0-9_-]{8,}$/.test(id) || isUuid(id),
		nativeSessionFormatHint: "Pi session ID",
		transformBuiltArgs: (args, config, capsule) => {
			const out: string[] = [];
			const prov = config.modelAttestation.provider.trim();
			const isolatedSessionDir =
				capsule?.authorizedSessionDir ?? capsule?.envOverrides?.PI_CODING_AGENT_SESSION_DIR ?? null;
			const enforceStatelessNoSession = Boolean(config.isolatePiAgentDir && !isolatedSessionDir);
			for (let i = 0; i < args.length; i++) {
				const cur = args[i];
				if (cur === "--session-id" && enforceStatelessNoSession) {
					i += 1; // drop persistent --session-id when stateless --no-session is enforced
					continue;
				}
				// Verified from Pi v1.10.0 `dist/cli/args.js`: `--mcp-config` is NOT supported;
				// strip any phantom `--mcp-config <path>` emitted by generic builder.
				if (cur === "--mcp-config" && i + 1 < args.length) {
					i += 1;
					continue;
				}
				if (cur === "--model" && i + 1 < args.length) {
					let nextModel = args[i + 1];
					const prefix = `${prov}/`;
					if (prov && nextModel.toLowerCase().startsWith(prefix.toLowerCase())) {
						nextModel = nextModel.slice(prefix.length);
					}
					out.push("--model", nextModel);
					i += 1;
					continue;
				}
				out.push(cur);
			}
			const insertAt = Math.max(0, out.indexOf("-p"));
			const extra: string[] = [];
			if (capsule?.envOverrides?.PI_CODING_AGENT_DIR && !out.includes("--agent-dir")) {
				extra.push("--agent-dir", capsule.envOverrides.PI_CODING_AGENT_DIR);
			}
			if (isolatedSessionDir && !out.includes("--session-dir")) {
				extra.push("--session-dir", isolatedSessionDir);
			}
			if (config.piTools && config.piTools.length > 0 && !out.includes("--tools")) {
				extra.push("--tools", config.piTools.join(","));
			}
			if (config.piSkills && config.piSkills.length > 0) {
				// Replace `--no-skills` when explicit verified skill paths are attached
				const noSkillsIdx = out.indexOf("--no-skills");
				if (noSkillsIdx >= 0) out.splice(noSkillsIdx, 1);
				for (const sk of config.piSkills) {
					extra.push("--skill", sk);
				}
			}
			if (config.piAppendSystemPrompt && !out.includes("--append-system-prompt")) {
				extra.push("--append-system-prompt", config.piAppendSystemPrompt);
			}
			for (const flag of ["--no-prompt-templates", "--no-themes", "--no-approve"]) {
				if (!out.includes(flag)) extra.push(flag);
			}
			if (
				enforceStatelessNoSession &&
				!out.includes("--session") &&
				!out.includes("--fork") &&
				!out.includes("--no-session")
			) {
				extra.push("--no-session");
			}
			out.splice(insertAt, 0, ...extra);
			return out;
		},
	},
	claude: {
		harness: "claude",
		defaultMinIsolation: "stock_with_residuals",
		streamEventType: "result",
		streamEventKind: "claude_result",
		inferenceCountSemantics: "claude_result_not_model_calls",
		supportsPerStepFirstStepCache: false,
		isValidNativeSessionId: (id) => isUuid(id),
		nativeSessionFormatHint: "UUID session_id",
		transformBuiltArgs: (args) => args.filter((a) => a !== "--dangerously-skip-permissions"),
		collectKnownHostResiduals: collectClaudeHostResiduals,
		// Intentionally no defaultQuotaReader: claude -p "/usage" is not verified non-generative.
	},
};

export function createEmptyCumulativeUsage(): CumulativeLiveBudgetUsage {
	return {
		schemaVersion: 1,
		processesStarted: 0,
		totalTokensObserved: 0,
		newTokensObserved: 0,
		streamStepEventsObserved: 0,
		cumulativeWallClockMs: 0,
		observedMeteredUsd: 0,
		observed5hPpUsed: 0,
		observedWeeklyPpUsed: 0,
		quotaBudgetUncertainReason: null,
		sessionTelemetrySnapshots: {},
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
		observed5hPpUsed:
			typeof read.data.observed5hPpUsed === "number" && Number.isFinite(read.data.observed5hPpUsed)
				? read.data.observed5hPpUsed
				: 0,
		observedWeeklyPpUsed:
			typeof read.data.observedWeeklyPpUsed === "number" && Number.isFinite(read.data.observedWeeklyPpUsed)
				? read.data.observedWeeklyPpUsed
				: 0,
		quotaBudgetUncertainReason:
			typeof read.data.quotaBudgetUncertainReason === "string"
				? read.data.quotaBudgetUncertainReason
				: null,
		sessionTelemetrySnapshots:
			read.data.sessionTelemetrySnapshots && typeof read.data.sessionTelemetrySnapshots === "object"
				? read.data.sessionTelemetrySnapshots
				: {},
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
	} else if (normHarness === "pi") {
		if (tokens.inputTokens !== null) {
			denom = tokens.inputTokens + read + (tokens.cacheWriteTokens ?? 0);
			kind = "pi_additive";
		}
	} else if (normHarness === "claude") {
		if (tokens.inputTokens !== null) {
			denom = tokens.inputTokens + read + (tokens.cacheWriteTokens ?? 0);
			kind = "claude_additive";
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

export interface QuotaDeltaEvaluation {
	window5hPp: number | null;
	windowWeeklyPp: number | null;
	attributionStatus: QuotaAttributionStatus;
	resetsAt5h: string | null;
	resetsAtWeekly: string | null;
	/** Per-window diagnostic classification for auditability (never claims exclusive PODA attribution). */
	window5hKind?:
		| "normal_concurrent_possible"
		| "idle_window_anchored_concurrent_possible"
		| "window_reset"
		| "anomalous_timestamp_shift"
		| "telemetry_insufficient";
	windowWeeklyKind?:
		| "normal_concurrent_possible"
		| "idle_window_anchored_concurrent_possible"
		| "window_reset"
		| "anomalous_timestamp_shift"
		| "telemetry_insufficient";
	diagnosticNote?: string;
}

export interface EvaluateQuotaDeltaOptions {
	expectedHarness?: string;
	expectedModel?: string;
	expectedPlan?: string;
	/** Observed wall-clock duration of the turn between pre- and post-turn snapshots (ms). */
	elapsedWallClockMs?: number;
	/** Maximum allowed staleness delta between snapshots before failing closed (default: 300_000 ms). */
	maxSnapshotSpanMs?: number;
}

function extractPlanWindows(snapshot: QuotaSnapshot | null | undefined) {
	const planMeter = snapshot?.meters?.plan ?? Object.values(snapshot?.meters ?? {})[0];
	const win5h = planMeter?.windows?.["5h"] ?? null;
	const winWeek = planMeter?.windows?.week ?? null;
	return { planMeter, win5h, winWeek };
}

/**
 * Validates a live quota snapshot (account/model availability, window presence,
 * reset timestamp validity, freshness, conservative reserve protection, and
 * cumulative experiment cap) BEFORE spawning a child process.
 */
export function validateLiveQuotaSnapshot(params: {
	snapshot: QuotaSnapshot | null;
	config: RealStockExecutorConfig;
	cumulativeUsage: CumulativeLiveBudgetUsage;
	nowMs?: number;
}): GateViolation[] {
	const { snapshot, config, cumulativeUsage } = params;
	const nowMs = params.nowMs ?? Date.now();
	const violations: GateViolation[] = [];
	const qb = config.preventiveLimits.quotaBudget;

	if (!qb) {
		violations.push({
			code: "QUOTA_UNKNOWN_FAIL_CLOSED",
			detail: `Harness "${config.harness}" exposes headless quota, so preventiveLimits.quotaBudget (reserve floors + experiment caps) is mandatory.`,
		});
		return violations;
	}

	if (!snapshot || snapshot.unknownReason) {
		violations.push({
			code: "QUOTA_UNKNOWN_FAIL_CLOSED",
			detail: `Quota telemetry unavailable for "${config.harness}" (${snapshot?.unknownReason ?? "missing snapshot"}); failing closed.`,
		});
		return violations;
	}

	const maxStaleMs = qb.maxQuotaStalenessMs ?? 120_000;
	const capturedMs = Date.parse(snapshot.capturedAt);
	if (snapshot.stale || !Number.isFinite(capturedMs) || Math.abs(nowMs - capturedMs) > maxStaleMs) {
		violations.push({
			code: "QUOTA_UNKNOWN_FAIL_CLOSED",
			detail: `Quota snapshot for "${config.harness}" is stale or has invalid capturedAt="${snapshot.capturedAt}" (stale=${snapshot.stale}, maxAgeMs=${maxStaleMs}).`,
		});
		return violations;
	}

	const { planMeter, win5h, winWeek } = extractPlanWindows(snapshot);
	const rem5h = win5h?.remainingPercent ?? null;
	const remWeek = winWeek?.remainingPercent ?? null;
	if (rem5h === null || remWeek === null) {
		violations.push({
			code: "QUOTA_UNKNOWN_FAIL_CLOSED",
			detail: `Incomplete quota windows for "${config.harness}" (5h=${rem5h}, week=${remWeek}); failing closed.`,
		});
		return violations;
	}

	// Check model availability when provider reports explicit per-model availability.
	if (planMeter?.models) {
		const targetNorm = config.modelAttestation.model.toLowerCase();
		for (const [modelKey, info] of Object.entries(planMeter.models)) {
			if (
				info.available === false &&
				(targetNorm === modelKey.toLowerCase() || targetNorm.includes(modelKey.toLowerCase()))
			) {
				violations.push({
					code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
					detail: `Model "${config.modelAttestation.model}" reported unavailable in quota snapshot (${info.note ?? "unavailable"}).`,
				});
			}
		}
	}

	// Protect minimum availability reserve floor using conservative pre-spawn estimate!
	if (rem5h - qb.conservativeEstimated5hPpPerTurn < qb.reserve5hPct) {
		violations.push({
			code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
			detail: `5h quota (${rem5h}%) minus conservative turn estimate (${qb.conservativeEstimated5hPpPerTurn}pp) would breach reserve floor (${qb.reserve5hPct}%).`,
		});
	}
	if (remWeek - qb.conservativeEstimatedWeeklyPpPerTurn < qb.reserveWeeklyPct) {
		violations.push({
			code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
			detail: `Weekly quota (${remWeek}%) minus conservative turn estimate (${qb.conservativeEstimatedWeeklyPpPerTurn}pp) would breach reserve floor (${qb.reserveWeeklyPct}%).`,
		});
	}

	// P02.1 Correction #4: If a prior turn left post-turn quota unknown/stale/reset/unattributable,
	// fail closed BEFORE spawning another turn because remaining experiment budget cannot be verified!
	if (cumulativeUsage.quotaBudgetUncertainReason) {
		violations.push({
			code: "QUOTA_UNKNOWN_FAIL_CLOSED",
			detail: cumulativeUsage.quotaBudgetUncertainReason,
		});
	}

	// P02.1 Correction #3: Enforce BOTH already-reached cap AND cumulative + conservative next-turn estimate
	// inside authorized experiment caps (not merely checking that prior consumption < max!).
	if (
		cumulativeUsage.observed5hPpUsed >= qb.maxExperiment5hPp ||
		cumulativeUsage.observed5hPpUsed + qb.conservativeEstimated5hPpPerTurn > qb.maxExperiment5hPp
	) {
		violations.push({
			code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
			detail: `Experiment 5h quota cap (${qb.maxExperiment5hPp}pp) would be exceeded: observed (${cumulativeUsage.observed5hPpUsed}pp) + conservative next-turn estimate (${qb.conservativeEstimated5hPpPerTurn}pp) > ${qb.maxExperiment5hPp}pp.`,
		});
	}
	if (
		cumulativeUsage.observedWeeklyPpUsed >= qb.maxExperimentWeeklyPp ||
		cumulativeUsage.observedWeeklyPpUsed + qb.conservativeEstimatedWeeklyPpPerTurn >
			qb.maxExperimentWeeklyPp
	) {
		violations.push({
			code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
			detail: `Experiment weekly quota cap (${qb.maxExperimentWeeklyPp}pp) would be exceeded: observed (${cumulativeUsage.observedWeeklyPpUsed}pp) + conservative next-turn estimate (${qb.conservativeEstimatedWeeklyPpPerTurn}pp) > ${qb.maxExperimentWeeklyPp}pp.`,
		});
	}

	return violations;
}

type SingleWindowDeltaKind =
	| "normal_concurrent_possible"
	| "idle_window_anchored_concurrent_possible"
	| "window_reset"
	| "anomalous_timestamp_shift"
	| "telemetry_insufficient";

function evaluateSingleQuotaWindowDelta(params: {
	before: { remainingPercent: number | null; resetsAt: string | null; windowSeconds?: number | null };
	after: { remainingPercent: number | null; resetsAt: string | null; windowSeconds?: number | null };
	beforeCapturedMs: number;
	afterCapturedMs: number;
	elapsedWallClockMs: number;
	defaultWindowSeconds: number;
}): { deltaPp: number | null; kind: SingleWindowDeltaKind; note: string } {
	const { before, after, beforeCapturedMs, afterCapturedMs, elapsedWallClockMs, defaultWindowSeconds } =
		params;
	const bRem = before.remainingPercent;
	const aRem = after.remainingPercent;
	if (
		bRem === null ||
		aRem === null ||
		!Number.isFinite(bRem) ||
		!Number.isFinite(aRem) ||
		bRem < 0 ||
		bRem > 100 ||
		aRem < 0 ||
		aRem > 100
	) {
		return {
			deltaPp: null,
			kind: "telemetry_insufficient",
			note: "Missing or out-of-range remainingPercent.",
		};
	}

	const bWinSec = before.windowSeconds ?? defaultWindowSeconds;
	const aWinSec = after.windowSeconds ?? defaultWindowSeconds;
	if (bWinSec !== aWinSec || bWinSec <= 0) {
		return {
			deltaPp: null,
			kind: "anomalous_timestamp_shift",
			note: `Window duration changed (${bWinSec}s -> ${aWinSec}s); refusing attribution.`,
		};
	}

	// Remaining quota increased -> unambiguous window reset!
	if (aRem > bRem) {
		return {
			deltaPp: null,
			kind: "window_reset",
			note: `Remaining quota increased (${bRem}% -> ${aRem}%); window reset detected.`,
		};
	}

	// Same resetsAt -> normal account-level delta (concurrent account activity still possible).
	if (before.resetsAt === after.resetsAt) {
		return {
			deltaPp: Math.round((bRem - aRem) * 100) / 100,
			kind: "normal_concurrent_possible",
			note: "Stable resetsAt; account delta observed (concurrent account usage possible).",
		};
	}

	// resetsAt changed while remainingPercent stayed <= before: parse timestamps strictly.
	const turnSpanMs = Math.max(0, elapsedWallClockMs, afterCapturedMs - beforeCapturedMs);
	const anchorToleranceMs = turnSpanMs + 30_000;
	const winMs = bWinSec * 1000;
	const bResetMs = before.resetsAt ? Date.parse(before.resetsAt) : Number.NaN;
	const aResetMs = after.resetsAt ? Date.parse(after.resetsAt) : Number.NaN;

	// P04.3-A.1 conservative recognition of unanchored -> anchored idle window (e.g. CommandCode 5h `used: 0, resetAt: 0` -> `null`).
	if (
		bRem === 100 &&
		aRem <= 100 &&
		before.resetsAt === null &&
		Number.isFinite(aResetMs) &&
		aResetMs >= beforeCapturedMs &&
		Math.abs(aResetMs - (afterCapturedMs + winMs)) <= anchorToleranceMs
	) {
		return {
			deltaPp: Math.round((100 - aRem) * 100) / 100,
			kind: "idle_window_anchored_concurrent_possible",
			note: "Idle 100% unanchored window anchored during turn (concurrent account usage still possible).",
		};
	}

	if (!Number.isFinite(bResetMs) || !Number.isFinite(aResetMs)) {
		return {
			deltaPp: null,
			kind: "anomalous_timestamp_shift",
			note: `Invalid resetsAt timestamp transition (${before.resetsAt} -> ${after.resetsAt}).`,
		};
	}

	const shiftMs = aResetMs - bResetMs;
	if (shiftMs < 0) {
		return {
			deltaPp: null,
			kind: "anomalous_timestamp_shift",
			note: `Backwards resetsAt shift (${shiftMs}ms); failing closed.`,
		};
	}

	// P02.1.2 conservative recognition of initial idle-window anchoring:
	// When a quota window is idle at 100%, ChatGPT `wham/usage` emits a floating
	// `resetsAt ≈ capturedAt + windowSeconds`. The first billed call anchors the
	// real window forward by a few seconds within the turn execution span.
	const preWasFloatingIdleClock = Math.abs(bResetMs - (beforeCapturedMs + winMs)) <= 15_000;
	const postAnchoredNearTurn = Math.abs(aResetMs - (afterCapturedMs + winMs)) <= anchorToleranceMs;

	if (
		bRem === 100 &&
		aRem < 100 &&
		preWasFloatingIdleClock &&
		postAnchoredNearTurn &&
		shiftMs > 0 &&
		shiftMs <= anchorToleranceMs
	) {
		return {
			deltaPp: Math.round((100 - aRem) * 100) / 100,
			kind: "idle_window_anchored_concurrent_possible",
			note: `Idle 100% window anchored during turn (+${Math.round(shiftMs / 1000)}s shift within ${Math.round(anchorToleranceMs / 1000)}s tolerance; concurrent account usage still possible).`,
		};
	}

	// Large forward jump (>= 50% of window duration) or active window (<100%) whose resetsAt changed -> real reset!
	if (shiftMs >= winMs * 0.5 || bRem < 100) {
		return {
			deltaPp: null,
			kind: "window_reset",
			note: `Active/rolled window resetsAt changed (+${Math.round(shiftMs / 1000)}s from ${bRem}%); failing closed.`,
		};
	}

	// Remaining case: 100% -> 100% floating clock or incoherent shift outside turn span -> anomalous/unattributable!
	return {
		deltaPp: null,
		kind: "anomalous_timestamp_shift",
		note: `Incoherent resetsAt shift (+${Math.round(shiftMs / 1000)}s, ${bRem}% -> ${aRem}%, preFloating=${preWasFloatingIdleClock}, postNearTurn=${postAnchoredNearTurn}); failing closed.`,
	};
}

/**
 * Computes account-level quota delta between pre-spawn and post-turn snapshots
 * WITHOUT ever claiming exclusive attribution to PODA under concurrent usage.
 *
 * Strictly distinguishes:
 * 1. Normal account delta (`observed_account_delta_concurrent_possible`)
 * 2. Initial idle 100% window anchoring (`idle_window_anchored_concurrent_possible`)
 * 3. Real window reset (`window_reset_unattributable`, fail-closed)
 * 4. Anomalous timestamp/duration shift (`anomalous_timestamp_shift_unattributable`, fail-closed)
 * 5. Missing/stale/mismatched telemetry (`telemetry_insufficient`, fail-closed)
 */
export function evaluateObservedQuotaDelta(
	before: QuotaSnapshot | null,
	after: QuotaSnapshot | null,
	options?: EvaluateQuotaDeltaOptions,
): QuotaDeltaEvaluation {
	const b = extractPlanWindows(before);
	const a = extractPlanWindows(after);
	if (
		!before ||
		!after ||
		before.stale ||
		after.stale ||
		before.unknownReason ||
		after.unknownReason ||
		!b.win5h ||
		!a.win5h ||
		!b.winWeek ||
		!a.winWeek
	) {
		return {
			window5hPp: null,
			windowWeeklyPp: null,
			attributionStatus: "telemetry_insufficient",
			resetsAt5h: a.win5h?.resetsAt ?? b.win5h?.resetsAt ?? null,
			resetsAtWeekly: a.winWeek?.resetsAt ?? b.winWeek?.resetsAt ?? null,
			window5hKind: "telemetry_insufficient",
			windowWeeklyKind: "telemetry_insufficient",
			diagnosticNote: "Missing, stale, or incomplete pre/post quota snapshot.",
		};
	}

	// Validate harness, plan, and optional expected identity coherence.
	if (
		before.harness !== after.harness ||
		before.plan !== after.plan ||
		(options?.expectedHarness && before.harness !== options.expectedHarness) ||
		(options?.expectedPlan && before.plan !== options.expectedPlan)
	) {
		return {
			window5hPp: null,
			windowWeeklyPp: null,
			attributionStatus: "telemetry_insufficient",
			resetsAt5h: a.win5h.resetsAt,
			resetsAtWeekly: a.winWeek.resetsAt,
			window5hKind: "telemetry_insufficient",
			windowWeeklyKind: "telemetry_insufficient",
			diagnosticNote: `Mismatched quota identity (before=${before.harness}/${before.plan}, after=${after.harness}/${after.plan}).`,
		};
	}

	// Validate model availability coherence when explicitly reported by provider.
	if (options?.expectedModel) {
		const targetNorm = options.expectedModel.toLowerCase();
		for (const meter of [b.planMeter, a.planMeter]) {
			if (!meter?.models) continue;
			for (const [k, info] of Object.entries(meter.models)) {
				if (
					info.available === false &&
					(targetNorm === k.toLowerCase() || targetNorm.includes(k.toLowerCase()))
				) {
					return {
						window5hPp: null,
						windowWeeklyPp: null,
						attributionStatus: "telemetry_insufficient",
						resetsAt5h: a.win5h.resetsAt,
						resetsAtWeekly: a.winWeek.resetsAt,
						window5hKind: "telemetry_insufficient",
						windowWeeklyKind: "telemetry_insufficient",
						diagnosticNote: `Model "${options.expectedModel}" marked unavailable in quota snapshot.`,
					};
				}
			}
		}
	}

	const beforeCapMs = Date.parse(before.capturedAt);
	const afterCapMs = Date.parse(after.capturedAt);
	const maxSpanMs = options?.maxSnapshotSpanMs ?? 300_000;
	if (
		!Number.isFinite(beforeCapMs) ||
		!Number.isFinite(afterCapMs) ||
		afterCapMs < beforeCapMs ||
		afterCapMs - beforeCapMs > maxSpanMs
	) {
		return {
			window5hPp: null,
			windowWeeklyPp: null,
			attributionStatus: "anomalous_timestamp_shift_unattributable",
			resetsAt5h: a.win5h.resetsAt,
			resetsAtWeekly: a.winWeek.resetsAt,
			window5hKind: "anomalous_timestamp_shift",
			windowWeeklyKind: "anomalous_timestamp_shift",
			diagnosticNote: `Anomalous capturedAt ordering or span (${before.capturedAt} -> ${after.capturedAt}, maxSpanMs=${maxSpanMs}).`,
		};
	}

	const elapsed = options?.elapsedWallClockMs ?? afterCapMs - beforeCapMs;
	const eval5h = evaluateSingleQuotaWindowDelta({
		before: b.win5h,
		after: a.win5h,
		beforeCapturedMs: beforeCapMs,
		afterCapturedMs: afterCapMs,
		elapsedWallClockMs: elapsed,
		defaultWindowSeconds: 18_000,
	});
	const evalWeek = evaluateSingleQuotaWindowDelta({
		before: b.winWeek,
		after: a.winWeek,
		beforeCapturedMs: beforeCapMs,
		afterCapturedMs: afterCapMs,
		elapsedWallClockMs: elapsed,
		defaultWindowSeconds: 604_800,
	});

	let attributionStatus: QuotaAttributionStatus;
	if (
		eval5h.kind === "telemetry_insufficient" ||
		evalWeek.kind === "telemetry_insufficient"
	) {
		attributionStatus = "telemetry_insufficient";
	} else if (
		eval5h.kind === "anomalous_timestamp_shift" ||
		evalWeek.kind === "anomalous_timestamp_shift"
	) {
		attributionStatus = "anomalous_timestamp_shift_unattributable";
	} else if (eval5h.kind === "window_reset" || evalWeek.kind === "window_reset") {
		attributionStatus = "window_reset_unattributable";
	} else if (
		eval5h.kind === "idle_window_anchored_concurrent_possible" ||
		evalWeek.kind === "idle_window_anchored_concurrent_possible"
	) {
		attributionStatus = "idle_window_anchored_concurrent_possible";
	} else {
		attributionStatus = "observed_account_delta_concurrent_possible";
	}

	return {
		window5hPp: eval5h.deltaPp,
		windowWeeklyPp: evalWeek.deltaPp,
		attributionStatus,
		resetsAt5h: a.win5h.resetsAt,
		resetsAtWeekly: a.winWeek.resetsAt,
		window5hKind: eval5h.kind,
		windowWeeklyKind: evalWeek.kind,
		diagnosticNote: `5h: ${eval5h.note} | week: ${evalWeek.note}`,
	};
}

/**
 * Enforces ALL preventive gates BEFORE spawning any child process.
 */
export function validatePreventiveGates(params: {
	plan: PodaExecutorPlan;
	config: RealStockExecutorConfig;
	cumulativeUsage: CumulativeLiveBudgetUsage;
	liveQuotaSnapshot?: QuotaSnapshot | null;
	nowMs?: number;
}): PreventiveGateResult {
	const { plan, config, cumulativeUsage } = params;
	const driver = REAL_HARNESS_DRIVERS[config.harness];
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

	// Condition 1: Stock S0 only when `requirePureStockS0` is active (0 external MCPs, mediation="none").
	// When `requirePureStockS0 === false` and an explicit P03.1 `plannedBackpack` is provided,
	// allow the backpack's policy-authorized MCPs while failing closed if `abstainRequired` is set!
	if (plan.plannedBackpack?.abstainRequired) {
		violations.push({
			code: "SECURITY_MISSING_MANDATORY_CONTROL",
			detail: `PlannedBackpack requires abstention: ${plan.plannedBackpack.abstainReason ?? "mandatory control failed"}.`,
		});
	}
	if (config.preventiveLimits.requirePureStockS0) {
		if (plan.allowedMcps.length > 0 || plan.mediation !== "none") {
			violations.push({
				code: "SECURITY_PERMISSION_MISMATCH",
				detail: `Real stock S0 adapter requires 0 MCPs and mediation="none"; got allowedMcps=[${plan.allowedMcps.join(",")}], mediation="${plan.mediation}".`,
			});
		}
	} else if (plan.allowedMcps.length > 0 && !plan.plannedBackpack) {
		violations.push({
			code: "SECURITY_PERMISSION_MISMATCH",
			detail: `Non-empty allowedMcps=[${plan.allowedMcps.join(",")}] requires a validated PlannedBackpack when requirePureStockS0=false.`,
		});
	}

	// Condition 7: Allowed data classes (D0 synthetic ONLY in P01/P02).
	if (!config.preventiveLimits.allowedDataClasses.includes(config.dataClass)) {
		violations.push({
			code: "PRIVACY_D3_FORBIDDEN",
			detail: `Real stock executor only allows dataClass in [${config.preventiveLimits.allowedDataClasses.join(",")}]; got "${config.dataClass}".`,
		});
	}

	// External preflight model/provider/account/endpoint attestation (NEVER solely executor self-declaration).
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

	// Native session validation on resume (driver-specific: `ses...` for OpenCode, UUID for Codex).
	if (plan.resumed) {
		const nativeId = plan.nativeSessionId?.trim() ?? "";
		if (!nativeId || !driver.isValidNativeSessionId(nativeId)) {
			violations.push({
				code: "SECURITY_MISSING_MANDATORY_CONTROL",
				detail: `Cannot resume ${config.harness} session without a valid native session ID (expected "${driver.nativeSessionFormatHint}", got "${nativeId || "none"}").`,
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
			detail: `Cumulative stream event budget (${config.preventiveLimits.maxCumulativeStreamStepEvents}) reached (${cumulativeUsage.streamStepEventsObserved}).`,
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

	// Quota check: unknown quota requires bounded exception; known quota validates reserve + freshness + experiment cap!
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
	} else {
		violations.push(
			...validateLiveQuotaSnapshot({
				snapshot: params.liveQuotaSnapshot ?? null,
				config,
				cumulativeUsage,
				nowMs: params.nowMs,
			}),
		);
	}

	return {
		allowed: violations.length === 0,
		violations,
		appliedUnknownQuotaException,
	};
}

const EMPIRICALLY_DISJOINT_OPENCODE_MODELS = new Set<string>([
	// Corroborated by BOTH:
	// 1) OpenCode CLI v2.5.1 binary implementation (`opencode.exe` bundle offsets @185345837, @186478030, @179727914):
	//    `Ut.visibleOutputTokens(n) = Math.max(0, (n.outputTokens ?? 0) - (n.reasoningTokens ?? 0))`,
	//    `Ah(H)` emits `{ input: nonCachedInputTokens, output: Ut.visibleOutputTokens(H), reasoning: reasoningTokens, cache }`,
	//    and `gb(e)` sums `e.input + e.output + e.reasoning + e.cache.read + e.cache.write`.
	// 2) Live telemetry export `ses_d8f55ea74ffejRjhGjwU7eqpGY` MSG[10] (`output=287 < reasoning=1077`, omitted `total`).
	"opencode/deepseek-v4.1-flash-free",
	"deepseek-v4.1-flash-free",
]);

const CORROBORATED_ADDITIVE_OPENCODE_CLI_VERSIONS = new Set<string>(["2.5.1"]);

/**
 * Classifies how `tokens.reasoningTokens` relates to `tokens.outputTokens` for a provider/stream
 * (`inclusive_in_output` vs `additive_disjoint` vs `unknown`) without guessing.
 */
export function resolveReasoningAccountingMode(params: {
	tokens: TokenUsage;
	harness: string;
	streamReasoningMode?: ReasoningAccountingMode;
	model?: string | null;
	cliVersion?: string | null;
}): ReasoningAccountingMode {
	const normHarness = params.harness.trim().toLowerCase();
	if (normHarness === "codex") {
		return "inclusive_in_output";
	}
	if (
		params.streamReasoningMode === "additive_disjoint" ||
		params.streamReasoningMode === "inclusive_in_output"
	) {
		return params.streamReasoningMode;
	}
	const reasoning = params.tokens.reasoningTokens ?? 0;
	const output = params.tokens.outputTokens;
	if (output !== null && reasoning > output) {
		return "additive_disjoint";
	}
	const normModel = params.model?.trim().toLowerCase() ?? "";
	const normCli = params.cliVersion?.trim().replace(/^v/i, "") ?? "";
	const cliVersionUnverified =
		normCli.length > 0 && !CORROBORATED_ADDITIVE_OPENCODE_CLI_VERSIONS.has(normCli);
	if (
		normHarness === "opencode" &&
		!cliVersionUnverified &&
		normModel &&
		EMPIRICALLY_DISJOINT_OPENCODE_MODELS.has(normModel) &&
		params.tokens.reasoningTokens !== null
	) {
		return "additive_disjoint";
	}
	// If `extractUsage()` explicitly marked `streamReasoningMode === "unknown"` (or Pi synthesized
	// `totalTokens = input + output + cacheRead + cacheWrite` client-side), do NOT mistake it for `inclusive_in_output`.
	if (params.streamReasoningMode === "unknown" || normHarness === "pi" || normHarness === "claude") {
		return "unknown";
	}
	if (
		params.tokens.totalTokens !== null &&
		params.tokens.inputTokens !== null &&
		output !== null &&
		reasoning > 0
	) {
		const cRead = params.tokens.cacheReadTokens ?? 0;
		const cWrite = params.tokens.cacheWriteTokens ?? 0;
		const baseSum = params.tokens.inputTokens + output;
		if (
			params.tokens.totalTokens === baseSum + reasoning ||
			params.tokens.totalTokens === baseSum + cRead + cWrite + reasoning
		) {
			return "additive_disjoint";
		}
		if (
			params.tokens.totalTokens === baseSum ||
			params.tokens.totalTokens === baseSum + cRead + cWrite
		) {
			return "inclusive_in_output";
		}
	}
	return "unknown";
}

/**
 * Computes gross observed tokens (`input + cacheRead + cacheWrite + output [+ reasoning if disjoint]`)
 * respecting provider accounting semantics without double-counting `cacheRead` or `reasoning`.
 * Returns `null` when all constituent counters are unknown (`unknown !== 0`).
 */
export function computeObservedGrossTokens(
	tokens: TokenUsage,
	harness: string,
	reasoningMode?: ReasoningAccountingMode,
): number | null {
	const hasAny =
		tokens.inputTokens !== null ||
		tokens.outputTokens !== null ||
		tokens.reasoningTokens !== null ||
		tokens.cacheReadTokens !== null ||
		tokens.cacheWriteTokens !== null ||
		tokens.totalTokens !== null;
	if (!hasAny) return null;

	const inp = tokens.inputTokens ?? 0;
	const out = tokens.outputTokens ?? 0;
	const cRead = tokens.cacheReadTokens ?? 0;
	const cWrite = tokens.cacheWriteTokens ?? 0;
	const norm = harness.trim().toLowerCase();
	const effectiveMode = reasoningMode ?? resolveReasoningAccountingMode({ tokens, harness });
	const extraReasoning =
		effectiveMode === "additive_disjoint" ? (tokens.reasoningTokens ?? 0) : 0;

	if (norm === "opencode" || norm === "pi" || norm === "claude") {
		return Math.max(tokens.totalTokens ?? 0, inp + out + extraReasoning + cRead + cWrite);
	}
	// Codex `inputTokens` ALREADY includes `cacheReadTokens` and `output` includes `reasoning` -> never double-count!
	if (norm === "codex") {
		return Math.max(tokens.totalTokens ?? 0, inp + cWrite + out);
	}
	return tokens.totalTokens ?? inp + out + extraReasoning;
}

/**
 * Computes new/uncached token consumption (`uncachedInput + cacheWrite + output [+ reasoning if disjoint]`)
 * respecting provider semantics so cache hits are NOT conflated with fresh context/generation spend.
 * Returns `null` when neither input nor output tokens were observed (`unknown !== 0`).
 */
export function computeObservedNewTokens(
	tokens: TokenUsage,
	harness: string,
	reasoningMode?: ReasoningAccountingMode,
): number | null {
	if (
		tokens.inputTokens === null &&
		tokens.outputTokens === null &&
		tokens.reasoningTokens === null &&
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
	const effectiveMode = reasoningMode ?? resolveReasoningAccountingMode({ tokens, harness });
	const extraReasoning =
		effectiveMode === "additive_disjoint" ? (tokens.reasoningTokens ?? 0) : 0;
	// OpenCode `input` is already uncached; add `reasoning` ONLY when verified `additive_disjoint`.
	return inp + cWrite + out + extraReasoning;
}

export interface TokenAccountingBounds {
	readonly reasoningAccountingMode: ReasoningAccountingMode;
	readonly reasoningInclusionUncertain: boolean;
	readonly lowerBoundGrossTokens: number | null;
	readonly conservativeUpperBoundGrossTokens: number | null;
	readonly exactGrossTokens: number | null;
	readonly lowerBoundNewTokens: number | null;
	readonly conservativeUpperBoundNewTokens: number | null;
	readonly exactNewTokens: number | null;
	readonly components: {
		readonly inputTokens: number | null;
		readonly outputTokens: number | null;
		readonly reasoningTokens: number | null;
		readonly cacheReadTokens: number | null;
		readonly cacheWriteTokens: number | null;
	};
}

/**
 * Computes conservative token bounds without pretending unknown reasoning inclusion is exact.
 * When `reasoningAccountingMode === "unknown"` and `reasoningTokens > 0`, `exactGrossTokens`
 * and `exactNewTokens` stay strictly `null`, while `[lowerBound, conservativeUpperBound]`
 * preserves safe budget bounds.
 */
export function computeTokenAccountingBounds(
	tokens: TokenUsage,
	harness: string,
	reasoningMode?: ReasoningAccountingMode,
): TokenAccountingBounds {
	const mode = reasoningMode ?? resolveReasoningAccountingMode({ tokens, harness });
	const r = tokens.reasoningTokens ?? 0;
	const uncertain = mode === "unknown" && r > 0;
	const lowerGross = computeObservedGrossTokens(tokens, harness, uncertain ? "inclusive_in_output" : mode);
	const upperGross =
		lowerGross !== null ? lowerGross + (uncertain ? r : 0) : null;
	const lowerNew = computeObservedNewTokens(tokens, harness, uncertain ? "inclusive_in_output" : mode);
	const upperNew =
		lowerNew !== null ? lowerNew + (uncertain ? r : 0) : null;
	return {
		reasoningAccountingMode: mode,
		reasoningInclusionUncertain: uncertain,
		lowerBoundGrossTokens: lowerGross,
		conservativeUpperBoundGrossTokens: upperGross,
		exactGrossTokens: uncertain ? null : lowerGross,
		lowerBoundNewTokens: lowerNew,
		conservativeUpperBoundNewTokens: upperNew,
		exactNewTokens: uncertain ? null : lowerNew,
		components: {
			inputTokens: tokens.inputTokens,
			outputTokens: tokens.outputTokens,
			reasoningTokens: tokens.reasoningTokens,
			cacheReadTokens: tokens.cacheReadTokens,
			cacheWriteTokens: tokens.cacheWriteTokens,
		},
	};
}

/**
 * P03.1 Cumulative-Resume Telemetry Accounting:
 * Codex `exec resume <UUID>` emits session-cumulative `turn.completed` and rollout totals
 * spanning all prior turns of the session. Subtracting the verified prior session snapshot
 * prevents double-counting while enforcing strict session identity, monotonicity, and provenance.
 *
 * Fail-closed rule: if session identity does not match or any cumulative counter decreases
 * relative to the prior snapshot, returns `monotonicityViolation: true` with `null` deltas.
 */
export function computeSessionIncrementalTelemetry(params: {
	harness: SupportedRealStockHarness;
	nativeSessionId: string;
	priorSnapshot: SessionCumulativeTelemetrySnapshot | null;
	observedTokens: TokenUsage;
	observedModelCalls: number | null;
	reasoningAccountingMode?: ReasoningAccountingMode;
	model?: string | null;
	rolloutTelemetry?: CodexRolloutTelemetrySummary | null;
	isResumed: boolean;
	capturedAt?: string;
}): SessionIncrementalTelemetryResult {
	const capturedAt = params.capturedAt ?? new Date().toISOString();
	const effectiveReasoningMode = resolveReasoningAccountingMode({
		tokens: params.observedTokens,
		harness: params.harness,
		streamReasoningMode: params.reasoningAccountingMode,
		model: params.model,
	});
	const curGross = computeObservedGrossTokens(
		params.observedTokens,
		params.harness,
		effectiveReasoningMode,
	);
	const curNew = computeObservedNewTokens(
		params.observedTokens,
		params.harness,
		effectiveReasoningMode,
	);
	const baseProvenance: SessionCumulativeTelemetrySnapshot["provenance"] =
		params.harness === "codex"
			? params.rolloutTelemetry?.rolloutFileFound
				? "codex_turn_completed_and_rollout"
				: "codex_turn_completed"
			: params.harness === "pi"
				? "pi_turn_end"
				: params.harness === "claude"
					? "claude_result"
					: "opencode_step_finish";

	// OpenCode emits per-turn additive step_finish frames (never session-cumulative across processes).
	if (params.harness !== "codex") {
		const addNullable = (a: number | null, b: number | null): number | null => {
			if (a === null && b === null) return null;
			return (a ?? 0) + (b ?? 0);
		};
		const prev =
			params.priorSnapshot &&
			params.priorSnapshot.harness === params.harness &&
			params.priorSnapshot.nativeSessionId === params.nativeSessionId
				? params.priorSnapshot
				: null;
		const updatedSnapshot: SessionCumulativeTelemetrySnapshot = {
			harness: params.harness,
			nativeSessionId: params.nativeSessionId,
			cumulativeInputTokens: addNullable(prev?.cumulativeInputTokens ?? null, params.observedTokens.inputTokens),
			cumulativeCacheReadTokens: addNullable(prev?.cumulativeCacheReadTokens ?? null, params.observedTokens.cacheReadTokens),
			cumulativeCacheWriteTokens: addNullable(prev?.cumulativeCacheWriteTokens ?? null, params.observedTokens.cacheWriteTokens),
			cumulativeOutputTokens: addNullable(prev?.cumulativeOutputTokens ?? null, params.observedTokens.outputTokens),
			cumulativeReasoningTokens: addNullable(prev?.cumulativeReasoningTokens ?? null, params.observedTokens.reasoningTokens),
			cumulativeGrossTokens: addNullable(prev?.cumulativeGrossTokens ?? null, curGross),
			cumulativeNewTokens: addNullable(prev?.cumulativeNewTokens ?? null, curNew),
			cumulativeModelCalls: addNullable(prev?.cumulativeModelCalls ?? null, params.observedModelCalls),
			provenance: baseProvenance,
			capturedAt,
		};
		return {
			isResumedCumulativeDelta: false,
			identityMatched: true,
			monotonicityViolation: false,
			monotonicityDetail: null,
			provenance:
				params.harness === "pi"
					? "pi_per_turn_native"
					: params.harness === "claude"
						? "claude_per_turn_stream"
						: "opencode_per_turn_native",
			incrementalTokens: { ...params.observedTokens },
			incrementalGrossTokens: curGross,
			incrementalNewTokens: curNew,
			incrementalModelCalls: params.observedModelCalls,
			reasoningAccountingMode: effectiveReasoningMode,
			firstStepOfTurnCacheReuseRatio: null,
			updatedSnapshot,
		};
	}

	// Codex fresh turn (or no prior snapshot): observed totals ARE this turn's incremental totals.
	if (!params.isResumed || !params.priorSnapshot) {
		const updatedSnapshot: SessionCumulativeTelemetrySnapshot = {
			harness: "codex",
			nativeSessionId: params.nativeSessionId,
			cumulativeInputTokens: params.observedTokens.inputTokens,
			cumulativeCacheReadTokens: params.observedTokens.cacheReadTokens,
			cumulativeCacheWriteTokens: params.observedTokens.cacheWriteTokens,
			cumulativeOutputTokens: params.observedTokens.outputTokens,
			cumulativeReasoningTokens: params.observedTokens.reasoningTokens,
			cumulativeGrossTokens: curGross,
			cumulativeNewTokens: curNew,
			cumulativeModelCalls: params.observedModelCalls,
			provenance: baseProvenance,
			capturedAt,
		};
		return {
			isResumedCumulativeDelta: false,
			identityMatched: true,
			monotonicityViolation: false,
			monotonicityDetail: null,
			provenance: `${baseProvenance}:fresh_session_turn`,
			incrementalTokens: { ...params.observedTokens },
			incrementalGrossTokens: curGross,
			incrementalNewTokens: curNew,
			incrementalModelCalls: params.observedModelCalls,
			reasoningAccountingMode: effectiveReasoningMode,
			firstStepOfTurnCacheReuseRatio: params.rolloutTelemetry?.firstCallCacheReuseRatio ?? null,
			updatedSnapshot,
		};
	}

	// Codex resumed turn: validate strict session identity first!
	const prior = params.priorSnapshot;
	const nullTokens: TokenUsage = {
		inputTokens: null,
		outputTokens: null,
		cacheReadTokens: null,
		cacheWriteTokens: null,
		reasoningTokens: null,
		totalTokens: null,
	};

	if (prior.harness !== "codex" || prior.nativeSessionId !== params.nativeSessionId) {
		return {
			isResumedCumulativeDelta: true,
			identityMatched: false,
			monotonicityViolation: true,
			monotonicityDetail: `Session identity mismatch for cumulative delta: prior=${prior.harness}:${prior.nativeSessionId} vs current=codex:${params.nativeSessionId}.`,
			provenance: `${baseProvenance}:identity_mismatch_fail_closed`,
			incrementalTokens: nullTokens,
			incrementalGrossTokens: null,
			incrementalNewTokens: null,
			incrementalModelCalls: null,
			firstStepOfTurnCacheReuseRatio: null,
			updatedSnapshot: prior,
		};
	}

	// Verify monotonicity across every counter present in both prior and current snapshots!
	const checks: Array<[string, number | null, number | null]> = [
		["inputTokens", prior.cumulativeInputTokens, params.observedTokens.inputTokens],
		["cacheReadTokens", prior.cumulativeCacheReadTokens, params.observedTokens.cacheReadTokens],
		["cacheWriteTokens", prior.cumulativeCacheWriteTokens, params.observedTokens.cacheWriteTokens],
		["outputTokens", prior.cumulativeOutputTokens, params.observedTokens.outputTokens],
		["reasoningTokens", prior.cumulativeReasoningTokens, params.observedTokens.reasoningTokens],
		["grossTokens", prior.cumulativeGrossTokens, curGross],
		["newTokens", prior.cumulativeNewTokens, curNew],
		["modelCalls", prior.cumulativeModelCalls, params.observedModelCalls],
	];
	const violations: string[] = [];
	for (const [label, prevVal, curVal] of checks) {
		if (prevVal !== null && curVal !== null && curVal < prevVal) {
			violations.push(`${label} regressed (${curVal} < ${prevVal})`);
		}
	}
	if (violations.length > 0) {
		return {
			isResumedCumulativeDelta: true,
			identityMatched: true,
			monotonicityViolation: true,
			monotonicityDetail: `Cumulative snapshot monotonicity violation: ${violations.join("; ")}.`,
			provenance: `${baseProvenance}:monotonicity_violation_fail_closed`,
			incrementalTokens: nullTokens,
			incrementalGrossTokens: null,
			incrementalNewTokens: null,
			incrementalModelCalls: null,
			firstStepOfTurnCacheReuseRatio: null,
			updatedSnapshot: prior,
		};
	}

	const diffNullable = (cur: number | null, prev: number | null): number | null => {
		if (cur === null || prev === null) return null;
		return cur - prev;
	};

	const incInput = diffNullable(params.observedTokens.inputTokens, prior.cumulativeInputTokens);
	const incCacheRead = diffNullable(params.observedTokens.cacheReadTokens, prior.cumulativeCacheReadTokens);
	const incCacheWrite = diffNullable(params.observedTokens.cacheWriteTokens, prior.cumulativeCacheWriteTokens);
	const incOutput = diffNullable(params.observedTokens.outputTokens, prior.cumulativeOutputTokens);
	const incReasoning = diffNullable(params.observedTokens.reasoningTokens, prior.cumulativeReasoningTokens);
	const incGross = diffNullable(curGross, prior.cumulativeGrossTokens);
	const incNew = diffNullable(curNew, prior.cumulativeNewTokens);
	const incCalls = diffNullable(params.observedModelCalls, prior.cumulativeModelCalls);

	// First model call of THIS resumed turn is `perCallTokens[priorCalls]` (Call `priorCalls + 1`, e.g. Call #6 in P02.1.3).
	let firstStepOfTurnCacheReuseRatio: number | null = null;
	if (
		params.rolloutTelemetry &&
		prior.cumulativeModelCalls !== null &&
		params.rolloutTelemetry.perCallTokens.length > prior.cumulativeModelCalls
	) {
		firstStepOfTurnCacheReuseRatio =
			params.rolloutTelemetry.perCallTokens[prior.cumulativeModelCalls]?.cacheReuseRatio ?? null;
	}

	const updatedSnapshot: SessionCumulativeTelemetrySnapshot = {
		harness: "codex",
		nativeSessionId: params.nativeSessionId,
		cumulativeInputTokens: params.observedTokens.inputTokens ?? prior.cumulativeInputTokens,
		cumulativeCacheReadTokens: params.observedTokens.cacheReadTokens ?? prior.cumulativeCacheReadTokens,
		cumulativeCacheWriteTokens: params.observedTokens.cacheWriteTokens ?? prior.cumulativeCacheWriteTokens,
		cumulativeOutputTokens: params.observedTokens.outputTokens ?? prior.cumulativeOutputTokens,
		cumulativeReasoningTokens: params.observedTokens.reasoningTokens ?? prior.cumulativeReasoningTokens,
		cumulativeGrossTokens: curGross ?? prior.cumulativeGrossTokens,
		cumulativeNewTokens: curNew ?? prior.cumulativeNewTokens,
		cumulativeModelCalls: params.observedModelCalls ?? prior.cumulativeModelCalls,
		provenance: baseProvenance,
		capturedAt,
	};

	return {
		isResumedCumulativeDelta: true,
		identityMatched: true,
		monotonicityViolation: false,
		monotonicityDetail: null,
		provenance: `${baseProvenance}:resumed_incremental_delta`,
		incrementalTokens: {
			inputTokens: incInput,
			outputTokens: incOutput,
			cacheReadTokens: incCacheRead,
			cacheWriteTokens: incCacheWrite,
			reasoningTokens: incReasoning,
			totalTokens: incGross,
		},
		incrementalGrossTokens: incGross,
		incrementalNewTokens: incNew,
		incrementalModelCalls: incCalls,
		firstStepOfTurnCacheReuseRatio,
		updatedSnapshot,
	};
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

export interface MaterializedSurfaceStats {
	instructionsFileBytes: number;
	instructionsFileChars: number;
	skillFilesCount: number;
	skillFilesTotalBytes: number;
	mcpConfigBytes: number;
}

export type NestedToolExecutionStatus = "attempted" | "succeeded" | "failed" | "unverifiable";

export interface NestedExecuteInvocation {
	server: string;
	tool: string;
	qualifiedName: string;
	status: NestedToolExecutionStatus;
	corroboration: "stream_tool_state_and_output" | "stream_error_text" | "code_match_uncorroborated";
	outerStatus: string | null;
	errorSnippet: string | null;
}

function stripJsCommentsPreserveCode(code: string): string {
	let out = "";
	let i = 0;
	let quote: string | null = null;
	while (i < code.length) {
		const ch = code[i];
		const next = code[i + 1] ?? "";
		if (quote) {
			out += ch;
			if (ch === "\\") {
				out += next;
				i += 2;
				continue;
			}
			if (ch === quote) quote = null;
			i += 1;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			out += ch;
			i += 1;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < code.length && code[i] !== "\n") i += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i += 1;
			i += 2;
			continue;
		}
		out += ch;
		i += 1;
	}
	return out;
}

function isStringLiteralQuotedAt(text: string, idx: number): boolean {
	let inQuote: string | null = null;
	for (let i = 0; i < idx; i += 1) {
		const ch = text[i];
		if (inQuote) {
			if (ch === "\\") {
				i += 1;
				continue;
			}
			if (ch === inQuote) inQuote = null;
		} else if (ch === "'" || ch === '"' || ch === "`") {
			inQuote = ch;
		}
	}
	return inQuote !== null;
}

/**
 * Classifies nested MCP tool calls inside OpenCode `execute` JS code-mode.
 * NEVER treats raw text inside `input.code` alone as proof of execution:
 * requires corroboration from `outerStatus` and non-empty `outputVal` without runtime tool errors.
 */
export function classifyOpenCodeExecuteToolCalls(
	inputVal: unknown,
	outputVal: unknown,
	outerStatus: string | null = null,
): NestedExecuteInvocation[] {
	const rawCode =
		typeof inputVal === "string"
			? inputVal
			: inputVal && typeof inputVal === "object" && typeof (inputVal as Record<string, unknown>).code === "string"
				? String((inputVal as Record<string, unknown>).code)
				: "";
	if (!rawCode.trim()) return [];

	const cleaned = stripJsCommentsPreserveCode(rawCode);
	const candidates: Array<{ server: string; tool: string; rawToken: string }> = [];
	const seenTokens = new Set<string>();

	const nestedRe =
		/\btools\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$-]*)|\[\s*(['"])([A-Za-z0-9_$-]+)\2\s*\])\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$-]*)|\[\s*(['"])([A-Za-z0-9_$-]+)\5\s*\])\s*\(/g;
	for (const m of cleaned.matchAll(nestedRe)) {
		if (m.index !== undefined && isStringLiteralQuotedAt(cleaned, m.index)) continue;
		const server = (m[1] ?? m[3] ?? "").trim();
		const tool = (m[4] ?? m[6] ?? "").trim();
		if (!server || !tool) continue;
		const key = `${server}:${tool}`;
		if (!seenTokens.has(key)) {
			seenTokens.add(key);
			candidates.push({ server, tool, rawToken: `${server}.${tool}` });
		}
	}

	const flatRe = /\btools\s*(?:\.\s*([A-Za-z_$][A-Za-z0-9_$-]*)|\[\s*(['"])([A-Za-z0-9_$-]+)\2\s*\])\s*\(/g;
	for (const m of cleaned.matchAll(flatRe)) {
		if (m.index !== undefined && isStringLiteralQuotedAt(cleaned, m.index)) continue;
		const combined = (m[1] ?? m[3] ?? "").trim();
		if (!combined) continue;
		const us = combined.indexOf("_");
		const server = us > 0 ? combined.slice(0, us) : combined;
		const tool = us > 0 ? combined.slice(us + 1) : combined;
		const key = `${server}:${tool}:${combined}`;
		if (!seenTokens.has(key)) {
			seenTokens.add(key);
			candidates.push({ server, tool, rawToken: combined });
		}
	}

	if (candidates.length === 0) return [];

	const outputStr =
		typeof outputVal === "string"
			? outputVal
			: outputVal !== undefined && outputVal !== null
				? JSON.stringify(outputVal)
				: "";
	const normOut = outputStr.trim();
	const hasExplicitUnknownToolError = /Unknown tool\s+'([^']+)'/i.exec(outputStr);
	const hasErrorHeader =
		outerStatus === "error" ||
		/\bError:\s*Unknown tool\b/i.test(outputStr) ||
		/^\s*(?:Error|TypeError|ReferenceError|SyntaxError):/m.test(outputStr) ||
		/"isError"\s*:\s*true/i.test(outputStr);

	return candidates.map((c) => {
		const qualifiedName = `${c.server}:${c.tool}`;
		if (hasExplicitUnknownToolError) {
			const errTarget = hasExplicitUnknownToolError[1] ?? "";
			if (
				errTarget === c.rawToken ||
				errTarget === `${c.server}_${c.tool}` ||
				errTarget === c.tool ||
				candidates.length === 1
			) {
				return {
					server: c.server,
					tool: c.tool,
					qualifiedName,
					status: "failed",
					corroboration: "stream_error_text",
					outerStatus,
					errorSnippet: outputStr.slice(0, 160),
				};
			}
			return {
				server: c.server,
				tool: c.tool,
				qualifiedName,
				status: "unverifiable",
				corroboration: "code_match_uncorroborated",
				outerStatus,
				errorSnippet: null,
			};
		}
		if (hasErrorHeader) {
			return {
				server: c.server,
				tool: c.tool,
				qualifiedName,
				status: candidates.length === 1 ? "failed" : "unverifiable",
				corroboration: candidates.length === 1 ? "stream_error_text" : "code_match_uncorroborated",
				outerStatus,
				errorSnippet: outputStr.slice(0, 160) || null,
			};
		}
		if (outerStatus === "completed" && normOut.length > 0 && normOut !== "[]" && normOut !== "{}") {
			return {
				server: c.server,
				tool: c.tool,
				qualifiedName,
				status: "succeeded",
				corroboration: "stream_tool_state_and_output",
				outerStatus,
				errorSnippet: null,
			};
		}
		return {
			server: c.server,
			tool: c.tool,
			qualifiedName,
			status: "unverifiable",
			corroboration: "code_match_uncorroborated",
			outerStatus,
			errorSnippet: null,
		};
	});
}

export interface ToolStreamSizeTelemetry {
	toolCallCount: number;
	observedInputEvents: number;
	totalInputChars: number | null;
	observedOutputEvents: number;
	totalOutputChars: number | null;
	byTool: Record<string, { calls: number; inputChars: number | null; outputChars: number | null }>;
	attributionNote: string;
}

export interface PiSkillLaunchExposure {
	/** Where the explicit skill paths came from. */
	source: "compiled_backpack" | "config_pi_skills" | "none";
	/** Explicit `--skill` paths present in the actual spawn arguments. */
	explicitSkillFiles: string[];
	/** True when `--no-skills` / `-ns` suppresses automatic host/project discovery. */
	noSkillsFlagPresent: boolean;
	/** True when host/project skill auto-discovery is disabled. */
	autoDiscoveryDisabled: boolean;
	/** Hashes of skill files materialized in the isolated capsule before cleanup. */
	materializedSkillHashes: Array<{ name: string; sha256: string }>;
	note: string;
}

export interface PiSkillMaterializationIntegrity {
	readonly before: Array<{ name: string; sha256: string }>;
	readonly after: Array<{ name: string; sha256: string }>;
	readonly unchanged: boolean;
	readonly tampered: boolean;
}

/**
 * Appends explicit, compiled-backpack skill paths to Pi launch arguments while
 * keeping `--no-skills` active. Verified against Pi v1.10.0 source:
 * `cliEnabledSkills` from `--skill` are passed as `additionalSkillPaths` and are
 * merged even when `noSkills` is true, while auto-discovered user/project skills
 * are omitted. This prevents host `~/.agents/skills` leakage and still exposes
 * only the selected capsule skill.
 */
export function applyPiCompiledBackpackSkillArgs(
	args: readonly string[],
	skillFiles: readonly string[],
): string[] {
	const out = [...args];
	if (skillFiles.length === 0) return out;
	const insertAt = Math.max(0, out.indexOf("-p"));
	const additions: string[] = [];
	if (!out.includes("--no-skills") && !out.includes("-ns")) {
		additions.push("--no-skills");
	}
	const existingExplicit = new Set<string>();
	for (let i = 0; i < out.length; i++) {
		if (out[i] === "--skill" && i + 1 < out.length) existingExplicit.add(out[i + 1]);
	}
	for (const skillFile of skillFiles) {
		if (existingExplicit.has(skillFile)) continue;
		additions.push("--skill", skillFile);
		existingExplicit.add(skillFile);
	}
	out.splice(insertAt, 0, ...additions);
	return out;
}

function hashMaterializedSkillFile(filePath: string): string | null {
	try {
		return createHash("sha256").update(readFileSync(filePath)).digest("hex");
	} catch {
		return null;
	}
}

export function describePiSkillLaunchExposure(params: {
	args: readonly string[];
	configuredPiSkills?: readonly string[];
	compiledSkillFiles?: readonly string[];
	exposureEnabled: boolean;
}): PiSkillLaunchExposure {
	const compiled = params.compiledSkillFiles ?? [];
	const configured = params.configuredPiSkills ?? [];
	const explicitSkillFiles: string[] = [];
	for (let i = 0; i < params.args.length; i++) {
		if (params.args[i] === "--skill" && i + 1 < params.args.length) {
			explicitSkillFiles.push(params.args[i + 1]);
		}
	}
	const noSkillsFlagPresent = params.args.includes("--no-skills") || params.args.includes("-ns");
	const source: PiSkillLaunchExposure["source"] =
		params.exposureEnabled && compiled.length > 0
			? "compiled_backpack"
			: configured.length > 0
				? "config_pi_skills"
				: explicitSkillFiles.length > 0
					? "compiled_backpack"
					: "none";
	const materializedSkillHashes = compiled
		.map((file) => {
			const sha256 = hashMaterializedSkillFile(file);
			return sha256 ? { name: basename(dirname(file)), sha256 } : null;
		})
		.filter((x): x is { name: string; sha256: string } => x !== null);
	return {
		source,
		explicitSkillFiles,
		noSkillsFlagPresent,
		autoDiscoveryDisabled: noSkillsFlagPresent,
		materializedSkillHashes,
		note:
			source === "compiled_backpack"
				? "Selected capsule skill files are passed explicitly via --skill while --no-skills prevents host/project auto-discovery (Pi v1.10.0 additionalSkillPaths behavior)."
				: source === "config_pi_skills"
					? "Legacy explicit config.piSkills paths are present in launch arguments."
					: "No explicit --skill paths in launch arguments; skill auto-discovery disabled by --no-skills.",
	};
}

export interface RealExecutorAuditArtifact {
	harness: SupportedRealStockHarness;
	/** Effective model provider strictly separated from CLI harness (e.g. `commandcode` on `pi`). */
	provider: string;
	command: string;
	args: string[];
	/** Config-level capsule isolation (`certified` for OpenCode S0, `stock_with_residuals` for Codex S0). */
	capsuleIsolation: CapsuleIsolationLevel;
	/** Active Codex capsule profile (`"stock_with_residuals"` vs `"isolated_codex_home"`), when applicable. */
	codexCapsuleProfile?: CodexCapsuleProfile;
	/** Effective runtime capsule label (`"S0"` vs `"S1[mcp,...]"`), never hardcoded. */
	effectiveCapsuleProfile?: string;
	/** Reasoning token accounting mode observed (`inclusive_in_output` | `additive_disjoint` | `unknown`). */
	observedReasoningAccountingMode?: ReasoningAccountingMode;
	/** Whether the capsule directory was preserved intentionally for subsequent `exec resume` turns. */
	capsulePreservedForResume?: boolean;
	/** Explicit documented residuals (e.g. Codex `~/.codex/AGENTS.md` under `--ignore-user-config`). */
	capsuleResiduals: string[];
	/** Explicit separation between config isolation and OS kernel sandboxing. */
	osIsolation: {
		kernelSandboxActive: false;
		nativeCliSandboxFlag: string | null;
		note: string;
	};
	/** Requested service/speed tier vs effectively observed tier from provider stream or rollout (`null` if unconfirmed). */
	requestedServiceTier: string | null;
	observedServiceTier: string | null;
	/** Effective runtime policies observed from rollout `turn_context`, when present. */
	effectivePolicies?: {
		sandboxPolicy: string | null;
		approvalPolicy: string | null;
		observedServiceTier: string | null;
		source: string;
	} | null;
	/** Sanitized read-only rollout telemetry summary (no raw prompts or credentials). */
	rolloutTelemetry?: CodexRolloutTelemetrySummary | null;
	/** Optional verified delivered backpack report when compiled from PlannedBackpack (P03.1). */
	deliveredBackpack?: DeliveredBackpackReport | null;
	/** Non-secret list of Pi `--tools` explicitly declared for this invocation (null on non-Pi harnesses or default). */
	declaredPiTools?: string[] | null;
	/** Effective Pi skill launch exposure when harness is Pi (materialization/args evidence, not proof of consultation). */
	piSkillExposure?: PiSkillLaunchExposure | null;
	/** Before/after materialized capsule skill hashes around actual execution (tamper detection). */
	materializedSkillIntegrity?: PiSkillMaterializationIntegrity | null;
	/** Non-secret list of unique tool names observed in the provider JSON stream (P03.1-Live). */
	observedToolNames?: string[];
	/** Corroborated nested MCP invocations inside OpenCode JS `execute` code-mode (P03.3). */
	observedNestedExecuteCalls?: NestedExecuteInvocation[];
	/** Non-secret materialized capsule file byte/char sizes before cleanup (P03.2 F2 instrumentation). */
	materializedSurfaceStats?: MaterializedSurfaceStats | null;
	/** Non-secret integer char/call counts from stream tool_use events without raw payload leakage (P03.2). */
	toolResultTelemetry?: ToolStreamSizeTelemetry;
	/** True when resumed Codex cumulative telemetry was subtracted against a prior verified session snapshot. */
	resumedCumulativeDeltaApplied?: boolean;
	capsuleCleanedUp: boolean;
	appliedUnknownQuotaException: boolean;
	quotaAttribution: QuotaAttributionStatus;
	reactiveAbort: ReactiveAbortInfo;
	/** True when the awaited child/process-tree close event was observed (verified stop after abort/timeout). */
	childProcessCloseObserved: boolean;
	/** Honest note: reactive limits cannot undo remote spend already incurred before stream event arrival. */
	reactiveLimitNote: string;
	internalDataTiersNotContractualProof: true;
}

/**
 * Shared harness-agnostic Real Stock Executor Adapter (`opencode` | `codex`).
 * Keeps `dryRunSafe = false` so a `PodaController` in `dryRun: true` mode can NEVER
 * accidentally invoke a live adapter.
 */
export class RealStockExecutorAdapter implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness: SupportedRealStockHarness;
	public readonly cliVersion: string;
	public readonly dryRunSafe = false;
	public readonly canApproveSecurity = false as const;

	private readonly config: RealStockExecutorConfig;
	private readonly driver: RealHarnessDriverSpec;
	private cumulativeUsage: CumulativeLiveBudgetUsage;
	private readonly preservedCapsulesBySession = new Map<string, string>();
	public readonly auditLog: RealExecutorAuditArtifact[] = [];

	constructor(config: RealStockExecutorConfig) {
		this.config = config;
		this.harness = config.harness;
		this.driver = REAL_HARNESS_DRIVERS[config.harness];
		this.cliVersion = config.cliVersion;
		this.adapterId = config.adapterId ?? `real-stock:${config.harness}`;
		this.cumulativeUsage = config.budgetLedgerPath
			? loadCumulativeLiveBudgetUsage(config.budgetLedgerPath)
			: createEmptyCumulativeUsage();
	}

	/**
	 * Explicitly cleans up a session-preserved isolated `CODEX_HOME` capsule once
	 * the session is closed / experiment finished (never touches `~/.codex`).
	 */
	public cleanupSessionCapsule(sessionId: string): boolean {
		const dir = this.preservedCapsulesBySession.get(sessionId);
		if (!dir) return false;
		const ok = cleanupWorkerCapsule(dir, this.config.iduHome);
		this.preservedCapsulesBySession.delete(sessionId);
		return ok;
	}

	/** Cleans up all session-preserved capsules created by this adapter instance. */
	public cleanupAllPreservedCapsules(): number {
		let cleaned = 0;
		for (const [sid, dir] of this.preservedCapsulesBySession.entries()) {
			if (cleanupWorkerCapsule(dir, this.config.iduHome)) cleaned += 1;
			this.preservedCapsulesBySession.delete(sid);
		}
		return cleaned;
	}

	public getPreservedCapsuleDir(sessionId: string): string | null {
		return this.preservedCapsulesBySession.get(sessionId) ?? null;
	}

	public getCumulativeUsage(): CumulativeLiveBudgetUsage {
		if (this.config.budgetLedgerPath) {
			this.cumulativeUsage = loadCumulativeLiveBudgetUsage(this.config.budgetLedgerPath);
		}
		return { ...this.cumulativeUsage };
	}

	/** Explicit diagnostic for P07 live gate: test transport override must never be active in LIVE mode. */
	public usesTestCommandOverride(): boolean {
		return Boolean(this.config.testCommandOverride);
	}

	/**
	 * Production control used by P07 live runner to tighten the next turn's
	 * reactive limits to the remaining block/task-run/deadline allowance. It is
	 * not a transport/collector/clock injection hook and cannot disable limits.
	 */
	public updateReactiveLimitsForNextTurn(limits: Partial<ReactiveLimits>): void {
		const merged: ReactiveLimits = {
			...this.config.reactiveLimits,
			...limits,
		};
		for (const [key, value] of Object.entries(merged)) {
			if (key === "maxNewTokensPerTurn" && value === undefined) continue;
			if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
				throw new Error(`Reactive limit ${key} must be a positive finite number; got ${String(value)}`);
			}
		}
		this.config.reactiveLimits = merged;
	}

	private persistCumulativeUsage(): void {
		this.cumulativeUsage.lastUpdatedAt = new Date().toISOString();
		if (this.config.budgetLedgerPath) {
			saveCumulativeLiveBudgetUsage(this.config.budgetLedgerPath, this.cumulativeUsage);
		}
	}

	private async readQuotaSnapshotIfSupported(): Promise<QuotaSnapshot | null> {
		if (!this.config.quotaKnown) return null;
		const reader = this.config.quotaReader ?? this.driver.defaultQuotaReader;
		if (!reader) return null;
		try {
			return await reader();
		} catch {
			return null;
		}
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		if (!this.config.sessionLockStateRootDir) {
			return this.executeUnlocked(plan);
		}
		let lockHandle: { release: () => void } | null = null;
		try {
			lockHandle = acquireSessionExecutionLock(
				this.config.sessionLockStateRootDir,
				plan.sessionId,
			);
		} catch (err: unknown) {
			if (err instanceof SessionExecutionLockError) {
				return {
					ok: false,
					provenance: "real_stock_executor",
					outcomeUnknown: false,
					nativeSessionId: null,
					summary: `Session execution lock refused concurrent execution: ${err.message}`,
					changedFiles: [],
					commitRef: null,
					observedCacheWarmth: "unknown",
					observedCacheReuseRatio: null,
					firstStepCacheReuseRatio: null,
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
					interruptionCause: `session_execution_lock_busy:${err.status.blockedByActivePid ?? "unknown"}`,
					agentProcessesStarted: 0,
					streamStepEventsObserved: 0,
					streamEventKind: this.driver.streamEventKind,
					observedModelInferences: 0,
					inferenceCountSemantics: "deterministic_zero",
					meteredCostUsd: this.config.modelAttestation.billingKind === "subscription" ? null : 0,
					additionalMonetarySpendUsd: 0,
					apiEquivalentUsd: 0,
					quotaDelta: null,
					latencyMs: 0,
				};
			}
			throw err;
		}
		try {
			return await this.executeUnlocked(plan);
		} finally {
			lockHandle.release();
		}
	}

	private async executeUnlocked(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		const currentCumulative = this.getCumulativeUsage();
		const beforeQuota = await this.readQuotaSnapshotIfSupported();
		const gate = validatePreventiveGates({
			plan,
			config: this.config,
			cumulativeUsage: currentCumulative,
			liveQuotaSnapshot: beforeQuota,
			nowMs: this.config.nowMsFn ? this.config.nowMsFn() : Date.now(),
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
				firstStepCacheReuseRatio: null,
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
				streamEventKind: this.driver.streamEventKind,
				observedModelInferences: 0,
				inferenceCountSemantics: "deterministic_zero",
				meteredCostUsd: this.config.modelAttestation.billingKind === "subscription" ? null : 0,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: 0,
				quotaDelta: null,
				latencyMs: 0,
			};
		}

		// Prepare isolated capsule: either via P03.1 Dynamic Backpack Compiler (when `plannedBackpack` +
		// `ecosystemCatalog` are attached) OR pure stock S0 via `prepareWorkerCapsule` (0 MCPs, zero global config mutation).
		const isIsolatedCodexHome =
			this.harness === "codex" && this.config.codexCapsuleProfile === "isolated_codex_home";
		const effectivePiSessionDir =
			this.harness === "pi"
				? (plan.authorizedSessionDir ?? this.config.piSessionDir ?? undefined)
				: undefined;
		const isLiveNonTest = !this.config.testCommandOverride;
		const tCapsuleInitStart = Date.now();
		let compiledBackpack: CompiledBackpackCapsule | null = null;
		let capsule;
		if (plan.plannedBackpack && plan.ecosystemCatalog) {
			compiledBackpack = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
				harness: this.harness,
				runId: `p03-${plan.sessionId}-${Date.now()}`,
				sessionId: plan.sessionId,
				plan: plan.plannedBackpack,
				catalog: plan.ecosystemCatalog,
				homeDir: this.config.homeDir,
				iduHome: this.config.iduHome,
				codexCapsuleProfile: this.harness === "codex" ? this.config.codexCapsuleProfile : undefined,
				codexModelConfig: isIsolatedCodexHome
					? {
							model: this.config.modelAttestation.model,
							effort: this.config.modelAttestation.effort ?? null,
							serviceTier: this.config.modelAttestation.serviceTier ?? null,
						}
					: undefined,
				codexWindowsSandboxMode: this.config.codexWindowsSandboxMode,
				requireCodexHomeOutsideTemp: this.config.requireCodexHomeOutsideTemp ?? isLiveNonTest,
				requireCodexAuthLink: this.config.requireCodexAuthLink ?? isLiveNonTest,
				preserveForResume: isIsolatedCodexHome,
				isolatePiAgentDir: this.harness === "pi" ? (this.config.isolatePiAgentDir ?? true) : undefined,
				piSessionDir: effectivePiSessionDir,
				cockpitPiAgentDir: this.config.cockpitPiAgentDir,
				piAgentProviderConfig: this.config.piAgentProviderConfig,
			});
			capsule = compiledBackpack.capsule;
		} else {
			capsule = prepareWorkerCapsule({
				harness: this.harness,
				runId: `p01-${plan.sessionId}-${Date.now()}`,
				allowedMcps: [],
				allowEngramWrite: false,
				homeDir: this.config.homeDir,
				iduHome: this.config.iduHome,
				codexCapsuleProfile: this.harness === "codex" ? this.config.codexCapsuleProfile : undefined,
				codexCapsuleSessionKey: isIsolatedCodexHome ? plan.sessionId : undefined,
				codexModelConfig: isIsolatedCodexHome
					? {
							model: this.config.modelAttestation.model,
							effort: this.config.modelAttestation.effort ?? null,
							serviceTier: this.config.modelAttestation.serviceTier ?? null,
						}
					: undefined,
				codexWindowsSandboxMode: this.config.codexWindowsSandboxMode,
				codexDisableOptionalConnectors: this.config.codexDisableOptionalConnectors,
				requireCodexHomeOutsideTemp: this.config.requireCodexHomeOutsideTemp ?? isLiveNonTest,
				requireCodexAuthLink: this.config.requireCodexAuthLink ?? isLiveNonTest,
				preserveForResume: isIsolatedCodexHome,
				isolateOpenCodeDataHome: this.config.isolateOpenCodeDataHome,
				isolatePiAgentDir: this.config.isolatePiAgentDir,
				piSessionDir: effectivePiSessionDir,
				cockpitPiAgentDir: this.config.cockpitPiAgentDir,
				piAgentProviderConfig: this.config.piAgentProviderConfig,
			});
		}
		if (this.config.isolateOpenCodeDataHome && this.harness === "opencode" && capsule.envOverrides.HOME) {
			const isolatedDataHome = join(capsule.envOverrides.HOME, ".local", "share");
			const isolatedOcDataDir = join(isolatedDataHome, "opencode");
			mkdirSync(isolatedOcDataDir, { recursive: true });
			capsule.envOverrides.XDG_DATA_HOME = isolatedDataHome;
			capsule.envOverrides.OPENCODE_DB = join(isolatedOcDataDir, "opencode.db");
		}
		const capsuleInitMs = Date.now() - tCapsuleInitStart;
		const deliveredBackpack: DeliveredBackpackReport | null = compiledBackpack?.deliveredReport ?? null;
		let materializedSurfaceStats: MaterializedSurfaceStats | null = null;
		if (compiledBackpack) {
			let instrBytes = 0;
			let instrChars = 0;
			const instrPath = compiledBackpack.materializedFiles.instructionsFile;
			if (instrPath && existsSync(instrPath)) {
				const buf = readFileSync(instrPath);
				instrBytes = buf.byteLength;
				instrChars = buf.toString("utf8").length;
			}
			let skillBytes = 0;
			for (const sf of compiledBackpack.materializedFiles.skillFiles) {
				if (existsSync(sf)) skillBytes += readFileSync(sf).byteLength;
			}
			const mcpCfgBytes =
				capsule.mcpConfigPath && existsSync(capsule.mcpConfigPath)
					? readFileSync(capsule.mcpConfigPath).byteLength
					: 0;
			materializedSurfaceStats = {
				instructionsFileBytes: instrBytes,
				instructionsFileChars: instrChars,
				skillFilesCount: compiledBackpack.materializedFiles.skillFiles.length,
				skillFilesTotalBytes: skillBytes,
				mcpConfigBytes: mcpCfgBytes,
			};
		}
		let resumedCumulativeDeltaApplied = false;
		if (capsule.preserveCapsuleForResume && capsule.capsuleDir) {
			this.preservedCapsulesBySession.set(plan.sessionId, capsule.capsuleDir);
		}

		const minIso = this.config.preventiveLimits.minAllowedIsolation ?? this.driver.defaultMinIsolation;
		if (ISOLATION_RANK[capsule.manifest.isolation] < ISOLATION_RANK[minIso]) {
			if (capsule.capsuleDir) cleanupWorkerCapsule(capsule.capsuleDir, this.config.iduHome);
			return {
				ok: false,
				provenance: "real_stock_executor",
				outcomeUnknown: false,
				nativeSessionId: null,
				summary: `Preventive gate refused live execution: SECURITY_INSUFFICIENT_ISOLATION (${capsule.manifest.isolation} < ${minIso}).`,
				changedFiles: [],
				commitRef: null,
				observedCacheWarmth: "unknown",
				observedCacheReuseRatio: null,
				firstStepCacheReuseRatio: null,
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
				interruptionCause: "controller_preventive_gate:SECURITY_INSUFFICIENT_ISOLATION",
				capsuleIsolation: capsule.manifest.isolation,
				capsuleResiduals: capsule.manifest.residuals,
				agentProcessesStarted: 0,
				streamStepEventsObserved: 0,
				streamEventKind: this.driver.streamEventKind,
				observedModelInferences: 0,
				inferenceCountSemantics: "deterministic_zero",
				meteredCostUsd: this.config.modelAttestation.billingKind === "subscription" ? null : 0,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: 0,
				quotaDelta: null,
				latencyMs: 0,
			};
		}

		const hostResiduals =
			this.driver.collectKnownHostResiduals && !isIsolatedCodexHome
				? this.driver.collectKnownHostResiduals(this.config.homeDir)
				: [];
		const allResiduals = [...new Set([...capsule.manifest.residuals, ...hostResiduals])];

		const profile: IduProfile = {
			harness: this.harness,
			...(this.harness === "pi" ? { provider: this.config.modelAttestation.provider } : {}),
			model: this.config.modelAttestation.model,
			effort: this.config.modelAttestation.effort ?? undefined,
			permissions: "workspace",
			timeoutMs: this.config.reactiveLimits.maxWallClockMs,
		};
		const minimalConfig: IduConfig = {
			version: readPackageVersion(),
			oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
			defaultTimeoutMs: this.config.reactiveLimits.maxWallClockMs,
			maxConcurrentWorkers: 1,
			clis: {},
		};
		const extraCodexOverrides = this.driver.buildExtraCodexConfigOverrides
			? this.driver.buildExtraCodexConfigOverrides(this.config)
			: [];
		// Keep Pi's native UUID session identifier strictly distinct from PODA's internal `plan.sessionId`
		// whenever Pi continuity uses a dedicated `--session-dir` (Turn 1 creates native UUID, Turn 2+ resumes it).
		const effectiveNativeTargetForPi =
			this.harness === "pi" && effectivePiSessionDir
				? (plan.resumed ? (plan.nativeSessionId ?? randomUUID()) : randomUUID())
				: plan.sessionId;
		const effectiveNativeTargetForClaude =
			this.harness === "claude"
				? plan.resumed
					? (plan.nativeSessionId ?? randomUUID())
					: this.config.claudeSessionIdFactory
						? this.config.claudeSessionIdFactory()
						: randomUUID()
				: null;
		if (effectiveNativeTargetForClaude !== null && !isUuid(effectiveNativeTargetForClaude)) {
			throw new Error("Claude native session target must be a valid UUID");
		}
		const built = buildWorkerArgs(profile, plan.prompt, [], minimalConfig, {
			sessionId:
				this.harness === "pi"
					? effectiveNativeTargetForPi
					: this.harness === "claude"
						? effectiveNativeTargetForClaude!
						: plan.sessionId,
			nativeSessionId: plan.resumed ? (plan.nativeSessionId ?? undefined) : undefined,
			isResumed: plan.resumed,
			stock: true,
			homeDir: this.config.homeDir,
			capsuleCodexMcpOverrides: [...(capsule.codexMcpOverrides ?? []), ...extraCodexOverrides],
		});
		let finalArgs = this.driver.transformBuiltArgs
			? this.driver.transformBuiltArgs(built.args, this.config, capsule)
			: built.args;
		let piSkillExposure: PiSkillLaunchExposure | null = null;
		if (this.harness === "pi") {
			const compiledSkillFiles = compiledBackpack?.materializedFiles.skillFiles ?? [];
			if (this.config.piExposeCompiledBackpackSkills && compiledSkillFiles.length > 0) {
				finalArgs = applyPiCompiledBackpackSkillArgs(finalArgs, compiledSkillFiles);
			}
			piSkillExposure = describePiSkillLaunchExposure({
				args: finalArgs,
				configuredPiSkills: this.config.piSkills,
				compiledSkillFiles,
				exposureEnabled: Boolean(this.config.piExposeCompiledBackpackSkills),
			});
		}

		const ephemeralEnv = this.config.ephemeralEnvProvider ? this.config.ephemeralEnvProvider() : undefined;
		const env = buildWorkerSpawnEnv({
			harness: this.harness,
			args: finalArgs,
			env: {
				...capsule.envOverrides,
				...(ephemeralEnv ?? {}),
				IDU_WORKER: "true",
			},
		});
		// Strip cockpit-only preload/network-isolation/auth vars so workers never inherit
		// the cockpit host's network-blocking audit hook or control tokens.
		for (const cockpitVar of [
			"NODE_OPTIONS",
			"HTTP_PROXY",
			"HTTPS_PROXY",
			"ALL_PROXY",
			"PODA_COCKPIT_SESSION_CONFIG",
			"PODA_COCKPIT_NET_AUDIT_LOG",
			"PODA_COCKPIT_NET_AUDIT_MODE",
			"PODA_LIVE_AUTH_TOKEN",
			"PI_OFFLINE",
		]) {
			delete env[cockpitVar];
		}
		if (this.config.stripForeignProviderApiKeys || this.config.isolatePiAgentDir || this.harness === "claude") {
			const foreignKeys = [
				"OPENAI_API_KEY",
				"GEMINI_API_KEY",
				"GOOGLE_API_KEY",
				"ANTHROPIC_API_KEY",
				"ANTHROPIC_AUTH_TOKEN",
				"OPENROUTER_API_KEY",
				"XAI_API_KEY",
				"GROQ_API_KEY",
				"MINIMAX_API_KEY",
				"ZAI_API_KEY",
				"MOONSHOT_API_KEY",
				"KIMI_API_KEY",
				"MISTRAL_API_KEY",
				"DEEPSEEK_API_KEY",
				"OPENCODE_API_KEY",
				"OPENCODE_GO_API_KEY",
				"COMMANDCODE_API_KEY",
			];
			const injectedKeys = new Set(Object.keys(ephemeralEnv ?? {}));
			for (const fk of foreignKeys) {
				if (!injectedKeys.has(fk)) {
					delete env[fk];
				}
			}
		}

		const spawnTarget = this.config.testCommandOverride
			? { command: this.config.testCommandOverride.command, args: this.config.testCommandOverride.args }
			: unwrapCmdExecutable(built.command, finalArgs);

		const startMs = Date.now();
		let fullStdout = "";
		let fullStderr = "";
		let streamStepEvents = 0;
		let firstStepCacheReuseRatio: number | null = null;
		const requestedServiceTier = this.config.modelAttestation.serviceTier ?? null;
		let observedServiceTier: string | null = null;
		let resolvedReasoningMode: ReasoningAccountingMode = "unknown";
		const observedToolNamesSet = new Set<string>();
		const observedNestedExecuteCalls: NestedExecuteInvocation[] = [];
		const toolSizeTracker = {
			toolCallCount: 0,
			observedInputEvents: 0,
			totalInputChars: 0,
			observedOutputEvents: 0,
			totalOutputChars: 0,
			byTool: new Map<string, { calls: number; inputChars: number | null; outputChars: number | null }>(),
		};
		const recordObservedToolEvent = (
			toolNameRaw: string,
			inputVal: unknown,
			outputVal: unknown,
			statusVal: string | null = null,
		) => {
			const toolName = toolNameRaw.trim();
			if (!toolName) return;
			observedToolNamesSet.add(toolName);
			if (toolName.toLowerCase() === "execute") {
				const nested = classifyOpenCodeExecuteToolCalls(inputVal, outputVal, statusVal);
				for (const inv of nested) {
					observedNestedExecuteCalls.push(inv);
					if (inv.status === "succeeded") {
						observedToolNamesSet.add(inv.qualifiedName);
					}
				}
			}
			toolSizeTracker.toolCallCount += 1;
			const inChars =
				typeof inputVal === "string"
					? inputVal.length
					: inputVal !== undefined && inputVal !== null
						? JSON.stringify(inputVal).length
						: null;
			const outChars =
				typeof outputVal === "string"
					? outputVal.length
					: outputVal !== undefined && outputVal !== null
						? JSON.stringify(outputVal).length
						: null;
			const cur = toolSizeTracker.byTool.get(toolName) ?? { calls: 0, inputChars: null, outputChars: null };
			cur.calls += 1;
			if (inChars !== null) {
				toolSizeTracker.observedInputEvents += 1;
				toolSizeTracker.totalInputChars += inChars;
				cur.inputChars = (cur.inputChars ?? 0) + inChars;
			}
			if (outChars !== null) {
				toolSizeTracker.observedOutputEvents += 1;
				toolSizeTracker.totalOutputChars += outChars;
				cur.outputChars = (cur.outputChars ?? 0) + outChars;
			}
			toolSizeTracker.byTool.set(toolName, cur);
		};
		let child: ChildProcess | null = null;
		let childProcessCloseObserved = false;
		let reactiveAbort: ReactiveAbortInfo = {
			triggered: false,
			reason: null,
			limitKind: null,
			exceededLimits: [],
		};
		let rolloutTelemetry: CodexRolloutTelemetrySummary | null = null;
		let effectivePolicies: RealExecutorAuditArtifact["effectivePolicies"] = null;
		let quotaAttribution: QuotaAttributionStatus = this.config.quotaKnown
			? "telemetry_insufficient"
			: "unknown_quota_exception";

		try {
			// Persist process launch increment IMMEDIATELY before spawning so even a hard crash counts it!
			this.cumulativeUsage.processesStarted += 1;
			this.persistCumulativeUsage();
			try {
				child = spawn(spawnTarget.command, spawnTarget.args, {
					cwd: this.config.workspacePath,
					env,
					stdio: ["ignore", "pipe", "pipe"],
					windowsHide: true,
					detached: process.platform !== "win32",
				});
			} finally {
				if (ephemeralEnv) {
					for (const k of Object.keys(ephemeralEnv)) {
						delete env[k];
						delete ephemeralEnv[k];
					}
				}
			}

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
				if (!child) return;
				// On Windows the other one ends only the process itself; this one also ends what is proven to hang from it.
				if (process.platform === "win32") void killChildTreeAsync(child);
				else killProcessTree(child, reason);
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
			let inspectedStdout = "";
			let firstObservableEventMs: number | null = null;
			const inspectJsonLine = (line: string) => {
				inspectedStdout += `${line}\n`;
				const trimmed = line.trim();
				if (!trimmed.startsWith("{")) return;
				try {
					const parsed = JSON.parse(trimmed) as Record<string, unknown>;
					if (firstObservableEventMs === null) {
						firstObservableEventMs = Math.max(0, Date.now() - startMs);
					}
					const type = typeof parsed.type === "string" ? parsed.type : "";

					// P03.1-Live: Record non-secret tool names observed in stream events (never tool args/outputs!).
					const partObj = parsed.part as Record<string, unknown> | undefined;
					const itemObj = parsed.item as Record<string, unknown> | undefined;
					if (
						type === "tool_execution_start" &&
						typeof parsed.toolName === "string" &&
						parsed.toolName.trim()
					) {
						recordObservedToolEvent(parsed.toolName, parsed.args, undefined, null);
					} else if (
						(type === "tool_use" || partObj?.type === "tool") &&
						typeof partObj?.tool === "string" &&
						partObj.tool.trim()
					) {
						const st = partObj.state as Record<string, unknown> | undefined;
						const stStatus = typeof st?.status === "string" ? st.status : null;
						recordObservedToolEvent(
							partObj.tool,
							st?.input ?? partObj.input,
							st?.output ?? st?.content ?? partObj.output,
							stStatus,
						);
					} else if (
						typeof parsed.tool === "string" &&
						parsed.tool.trim() &&
						type.includes("tool")
					) {
						recordObservedToolEvent(
							parsed.tool,
							parsed.input,
							parsed.output ?? parsed.content,
							typeof parsed.status === "string" ? parsed.status : null,
						);
					} else if (
						itemObj &&
						typeof itemObj.type === "string" &&
						itemObj.type.includes("tool") &&
						typeof itemObj.tool === "string" &&
						itemObj.tool.trim()
					) {
						const srv = typeof itemObj.server === "string" && itemObj.server.trim() ? `${itemObj.server.trim()}:` : "";
						recordObservedToolEvent(
							`${srv}${itemObj.tool.trim()}`,
							itemObj.input,
							itemObj.output ?? itemObj.content,
							typeof itemObj.status === "string" ? itemObj.status : null,
						);
					}

					// P02.1 Correction #6: Record observed service_tier ONLY when explicitly echoed by provider stream!
					const echoedTier =
						typeof parsed.service_tier === "string"
							? parsed.service_tier
							: typeof (parsed.response as Record<string, unknown> | undefined)?.service_tier === "string"
								? String((parsed.response as Record<string, unknown>).service_tier)
								: typeof (parsed.part as Record<string, unknown> | undefined)?.service_tier === "string"
									? String((parsed.part as Record<string, unknown>).service_tier)
									: null;
					if (echoedTier && echoedTier.trim()) {
						observedServiceTier = echoedTier.trim();
					}

					// Condition 6: Detect unexpected model or provider fallback in stream!
					const msgObj = parsed.message as Record<string, unknown> | undefined;
					// Claude stream-json: assistant message content blocks include tool_use entries.
					if (type === "assistant" && Array.isArray(msgObj?.content)) {
						for (const block of msgObj.content as Array<Record<string, unknown>>) {
							if (block && block.type === "tool_use" && typeof block.name === "string" && block.name.trim()) {
								recordObservedToolEvent(block.name, block.input, undefined, null);
							}
						}
					}
					const echoedProvider =
						typeof msgObj?.provider === "string"
							? msgObj.provider
							: typeof parsed.provider === "string"
								? parsed.provider
								: null;
					if (
						echoedProvider &&
						echoedProvider.trim().toLowerCase() !== this.config.modelAttestation.provider.trim().toLowerCase()
					) {
						triggerReactiveKill(
							"unexpected_model_fallback",
							`Detected unexpected provider "${echoedProvider}" != attested "${this.config.modelAttestation.provider}".`,
						);
						return;
					}
					const echoedModel =
						typeof parsed.model === "string"
							? parsed.model
							: typeof (parsed.part as Record<string, unknown> | undefined)?.model === "string"
								? String((parsed.part as Record<string, unknown>).model)
								: typeof msgObj?.model === "string"
									? String(msgObj.model)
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

					if (type === this.driver.streamEventType) {
						streamStepEvents += 1;
						const liveUsage = extractUsage(inspectedStdout, this.harness);
						// Capture first-step prior-prefix cache reuse indicator on per-step harnesses (OpenCode ONLY;
						// null on Codex aggregated turn.completed; NOT exclusive proof of inter-turn cache!).
						if (streamStepEvents === 1 && this.driver.supportsPerStepFirstStepCache) {
							firstStepCacheReuseRatio = computeCacheReuseMetrics(
								liveUsage.tokens,
								this.harness,
							).cacheReuseRatio;
						}

						const liveReasoningMode = resolveReasoningAccountingMode({
							tokens: liveUsage.tokens,
							harness: this.harness,
							streamReasoningMode: liveUsage.reasoningAccountingMode,
							model: this.config.modelAttestation.model,
							cliVersion: this.cliVersion,
						});
						const rawObsTotal = computeObservedGrossTokens(
							liveUsage.tokens,
							this.harness,
							liveReasoningMode,
						);
						const rawObsNew = computeObservedNewTokens(
							liveUsage.tokens,
							this.harness,
							liveReasoningMode,
						);
						// On resumed Codex turns, subtract prior session cumulative baseline if monotonic so
						// per-turn reactive limits evaluate THIS turn's incremental spend (not prior turns!).
						const priorSnapForReactive =
							this.harness === "codex" && plan.resumed && plan.nativeSessionId
								? (this.cumulativeUsage.sessionTelemetrySnapshots?.[plan.nativeSessionId] ?? null)
								: null;
						const obsTotal =
							rawObsTotal !== null &&
							priorSnapForReactive?.cumulativeGrossTokens !== null &&
							priorSnapForReactive?.cumulativeGrossTokens !== undefined &&
							rawObsTotal >= priorSnapForReactive.cumulativeGrossTokens
								? rawObsTotal - priorSnapForReactive.cumulativeGrossTokens
								: rawObsTotal;
						const obsNew =
							rawObsNew !== null &&
							priorSnapForReactive?.cumulativeNewTokens !== null &&
							priorSnapForReactive?.cumulativeNewTokens !== undefined &&
							rawObsNew >= priorSnapForReactive.cumulativeNewTokens
								? rawObsNew - priorSnapForReactive.cumulativeNewTokens
								: rawObsNew;
						const simultaneous: ReactiveLimitBreach[] = [];

						if (streamStepEvents > this.config.reactiveLimits.maxStreamStepEventsPerTurn) {
							simultaneous.push({
								limitKind: "stream_step_events",
								detail: `Reactive ${this.driver.streamEventType} event limit exceeded (${streamStepEvents} > ${this.config.reactiveLimits.maxStreamStepEventsPerTurn}).`,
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
					childProcessCloseObserved = true;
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
			resolvedReasoningMode = resolveReasoningAccountingMode({
				tokens: usage.tokens,
				harness: this.harness,
				streamReasoningMode: usage.reasoningAccountingMode,
				model: this.config.modelAttestation.model,
				cliVersion: this.cliVersion,
			});

			// Read-only Codex rollout telemetry inspection (extracts exact internal call count,
			// call #1 cache reuse, effective sandbox/approval/service_tier policies, and structural
			// prompt inventory without persisting raw rollout transcripts or credentials).
			if (this.harness === "codex" && nativeSessionId) {
				const effectiveCodexHome =
					capsule.envOverrides.CODEX_HOME ??
					join(this.config.homeDir ?? homedir(), ".codex");
				rolloutTelemetry = inspectCodexRolloutForSession(effectiveCodexHome, nativeSessionId);
				if (rolloutTelemetry) {
					effectivePolicies = {
						sandboxPolicy: rolloutTelemetry.effectivePolicies.sandboxPolicy,
						approvalPolicy: rolloutTelemetry.effectivePolicies.approvalPolicy,
						observedServiceTier: rolloutTelemetry.effectivePolicies.observedServiceTier,
						source: rolloutTelemetry.effectivePolicies.source,
					};
					if (!observedServiceTier && rolloutTelemetry.effectivePolicies.observedServiceTier) {
						observedServiceTier = rolloutTelemetry.effectivePolicies.observedServiceTier;
					}
					if (
						firstStepCacheReuseRatio === null &&
						rolloutTelemetry.firstCallCacheReuseRatio !== null
					) {
						firstStepCacheReuseRatio = rolloutTelemetry.firstCallCacheReuseRatio;
					}
				}
			}

			// P03.1 Cumulative-Resume Telemetry Accounting:
			// For Codex resumed sessions, compute incremental turn deltas against the persisted
			// prior session snapshot so `turn.completed` cumulative totals are NEVER double-counted.
			const effectiveSessionKey = nativeSessionId ?? (plan.resumed ? (plan.nativeSessionId ?? null) : null);
			const priorSessionSnapshot = effectiveSessionKey
				? (this.cumulativeUsage.sessionTelemetrySnapshots?.[effectiveSessionKey] ?? null)
				: null;
			const streamObservedModelCalls =
				this.harness === "claude"
					? countClaudeAssistantMessageIds(fullStdout)
					: rolloutTelemetry?.internalModelCallsObserved ?? null;
			const deltaEval = effectiveSessionKey
				? computeSessionIncrementalTelemetry({
						harness: this.harness,
						nativeSessionId: effectiveSessionKey,
						priorSnapshot: priorSessionSnapshot,
						observedTokens: usage.tokens,
						observedModelCalls: streamObservedModelCalls,
						reasoningAccountingMode: resolvedReasoningMode,
						model: this.config.modelAttestation.model,
						rolloutTelemetry,
						isResumed: plan.resumed,
					})
				: null;
			if (deltaEval) {
				resumedCumulativeDeltaApplied = deltaEval.isResumedCumulativeDelta && !deltaEval.monotonicityViolation;
				if (!this.cumulativeUsage.sessionTelemetrySnapshots) {
					this.cumulativeUsage.sessionTelemetrySnapshots = {};
				}
				this.cumulativeUsage.sessionTelemetrySnapshots[effectiveSessionKey!] = deltaEval.updatedSnapshot;
				if (deltaEval.isResumedCumulativeDelta && deltaEval.firstStepOfTurnCacheReuseRatio !== null) {
					firstStepCacheReuseRatio = deltaEval.firstStepOfTurnCacheReuseRatio;
				}
			}
			const effectiveTurnTokens = deltaEval ? deltaEval.incrementalTokens : usage.tokens;
			const cacheMetrics = computeCacheReuseMetrics(effectiveTurnTokens, this.harness);
			const tokenBounds = computeTokenAccountingBounds(effectiveTurnTokens, this.harness, resolvedReasoningMode);
			const turnObservedGrossTokens = deltaEval
				? deltaEval.incrementalGrossTokens
				: computeObservedGrossTokens(usage.tokens, this.harness, resolvedReasoningMode);
			const turnObservedNewTokens = deltaEval
				? deltaEval.incrementalNewTokens
				: computeObservedNewTokens(usage.tokens, this.harness, resolvedReasoningMode);
			const turnObservedModelInferences = deltaEval
				? deltaEval.incrementalModelCalls
				: (streamObservedModelCalls ?? null);

			// Post-turn quota read for headless-quota harnesses (e.g. Codex) with conservative
			// idle-window anchoring recognition, window-reset detection, and concurrency honesty.
			const afterQuota = await this.readQuotaSnapshotIfSupported();
			let quotaDelta: PodaExecutorResponse["quotaDelta"] = null;
			if (this.config.quotaKnown) {
				const evaluated = evaluateObservedQuotaDelta(beforeQuota, afterQuota, {
					expectedHarness: this.config.expectedQuotaHarness ?? this.harness,
					expectedModel: this.config.modelAttestation.model,
					elapsedWallClockMs: latencyMs,
				});
				quotaAttribution = evaluated.attributionStatus;
				quotaDelta = {
					accountKey: this.config.modelAttestation.account,
					...evaluated,
				};
				if (evaluated.window5hPp !== null) {
					this.cumulativeUsage.observed5hPpUsed =
						Math.round((this.cumulativeUsage.observed5hPpUsed + evaluated.window5hPp) * 100) / 100;
				}
				if (evaluated.windowWeeklyPp !== null) {
					this.cumulativeUsage.observedWeeklyPpUsed =
						Math.round((this.cumulativeUsage.observedWeeklyPpUsed + evaluated.windowWeeklyPp) * 100) / 100;
				}
				// P02.1 / P02.1.2 Fail-Closed: block subsequent spawns whenever post-turn quota
				// is unknown, stale, real-reset, or anomalous timestamp shift!
				if (
					evaluated.window5hPp === null ||
					evaluated.windowWeeklyPp === null ||
					evaluated.attributionStatus === "window_reset_unattributable" ||
					evaluated.attributionStatus === "anomalous_timestamp_shift_unattributable" ||
					evaluated.attributionStatus === "telemetry_insufficient"
				) {
					this.cumulativeUsage.quotaBudgetUncertainReason = `Post-turn quota attribution unverified (${evaluated.attributionStatus}; 5h=${evaluated.window5hPp}, week=${evaluated.windowWeeklyPp}); blocking subsequent spawns fail-closed.`;
				}
			}

			// Persist incremental gross tokens, new/uncached tokens, stream events, wall-clock ms, and spend across restarts!
			// When reasoning inclusion is ambiguous, persist the conservative upper bound (never the lower bound).
			const ledgerGrossDelta = tokenBounds.reasoningInclusionUncertain
				? tokenBounds.conservativeUpperBoundGrossTokens
				: turnObservedGrossTokens;
			const ledgerNewDelta = tokenBounds.reasoningInclusionUncertain
				? tokenBounds.conservativeUpperBoundNewTokens
				: turnObservedNewTokens;
			if (ledgerGrossDelta !== null) {
				this.cumulativeUsage.totalTokensObserved += ledgerGrossDelta;
			}
			if (ledgerNewDelta !== null) {
				this.cumulativeUsage.newTokensObserved += ledgerNewDelta;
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

			// Section 5 billing distinction:
			// - Flat subscriptions (`subscription`): `meteredCostUsd` is `null` (no per-use billing),
			//   while `additionalMonetarySpendUsd` records incremental spend (`0` if no overage).
			// - Free tiers (`free`): `meteredCostUsd: 0`, `additionalMonetarySpendUsd: 0`.
			// - Metered APIs (`metered_api`): both reflect observed metered USD (or `null` if unknown).
			const billingKind = this.config.modelAttestation.billingKind;
			const meteredCostUsd =
				billingKind === "subscription"
					? null
					: usage.reportedCostUsd !== null
						? usage.reportedCostUsd
						: billingKind === "free"
							? 0
							: null;
			const additionalMonetarySpendUsd =
				usage.reportedCostUsd !== null
					? usage.reportedCostUsd
					: billingKind === "subscription" || billingKind === "free"
						? 0
						: null;

			const observedPrefixTokens =
				effectiveTurnTokens.inputTokens !== null
					? this.harness === "codex"
						? effectiveTurnTokens.inputTokens
						: effectiveTurnTokens.inputTokens + (effectiveTurnTokens.cacheReadTokens ?? 0)
					: null;

			const observedToolNames = [...observedToolNamesSet].sort();
			// Map observed tool invocations back to planned MCP capability IDs honestly:
			// ONLY directly observed tools OR corroborated `succeeded` nested `execute` calls mark verifiedUsed!
			// Failed or uncorroborated nested `execute` calls go into `unverifiableUsageIds` rather than false-negative unused.
			const verifiedUsedCapabilityIds: string[] = [];
			const unverifiableUsageIds: string[] = [];
			if (plan.plannedBackpack && plan.ecosystemCatalog && observedToolNames.length > 0) {
				const byId = new Map(plan.ecosystemCatalog.entries.map((e) => [e.id, e]));
				for (const sel of plan.plannedBackpack.selected) {
					const entry = byId.get(sel.id);
					if (!entry || entry.domain !== "mcp_server") continue;
					if (sel.deliveryModality === "resolve" || sel.deliveryModality === "omit") continue;
					const normName = entry.name.toLowerCase();
					const directMatch = observedToolNames.some(
						(t) => t.toLowerCase() !== "execute" && t.toLowerCase().includes(normName),
					);
					const nestedMatches = observedNestedExecuteCalls.filter(
						(n) =>
							n.server.toLowerCase() === normName ||
							n.qualifiedName.toLowerCase().includes(normName),
					);
					const anyNestedSucceeded = nestedMatches.some((n) => n.status === "succeeded");
					if (directMatch || anyNestedSucceeded) {
						verifiedUsedCapabilityIds.push(entry.id);
					} else if (nestedMatches.length > 0 || observedToolNames.some((t) => t.toLowerCase() === "execute")) {
						unverifiableUsageIds.push(entry.id);
					}
				}
			}

			const resolvedMcps = capsule.manifest.resolvedMcps ?? [];
			const effectiveCapsuleProfile =
				resolvedMcps.length > 0 ? `S1[${resolvedMcps.join(",")}]` : "S0";

			return {
				ok: !failedOrAborted,
				provenance: "real_stock_executor",
				outcomeUnknown: failedOrAborted,
				processTermination,
				interruptionCause,
				capsuleIsolation: capsule.manifest.isolation,
				codexCapsuleProfile: capsule.codexCapsuleProfile,
				capsuleResiduals: allResiduals,
				requestedServiceTier,
				observedServiceTier,
				effectivePolicies,
				rolloutTelemetry,
				deliveredBackpack,
				verifiedUsedCapabilityIds,
				unverifiableUsageIds,
				nativeSessionId,
				summary: reactiveAbort.triggered
					? `Reactive limit terminated process tree (${reactiveAbort.limitKind}): ${reactiveAbort.reason}`
					: exitCode === 0
						? `${this.harness} ${effectiveCapsuleProfile} (${capsule.manifest.isolation}) completed (${streamStepEvents} ${this.driver.streamEventType} event(s), cache=${cacheMetrics.cacheWarmth}, reuseRatio=${cacheMetrics.cacheReuseRatio ?? "unknown"}).`
						: `${this.harness} ${effectiveCapsuleProfile} exited with code ${exitCode} (outcomeUnknown=true, no auto-retry). ${fullStderr.slice(0, 160)}`,
				changedFiles: [],
				commitRef: null,
				observedCacheWarmth: cacheMetrics.cacheWarmth,
				observedCacheReuseRatio: cacheMetrics.cacheReuseRatio,
				firstStepCacheReuseRatio,
				cacheReuseDenominatorKind: cacheMetrics.denominatorKind,
				observedPrefixTokens,
				observedCacheReadTokens: effectiveTurnTokens.cacheReadTokens,
				observedCacheWriteTokens: effectiveTurnTokens.cacheWriteTokens,
				observedInputTokens: effectiveTurnTokens.inputTokens,
				observedOutputTokens: effectiveTurnTokens.outputTokens,
				observedReasoningTokens: effectiveTurnTokens.reasoningTokens,
				observedReasoningAccountingMode: resolvedReasoningMode,
				observedGrossTokens: turnObservedGrossTokens,
				observedNewTokens: turnObservedNewTokens,
				exactObservedGrossTokens: tokenBounds.exactGrossTokens,
				exactObservedNewTokens: tokenBounds.exactNewTokens,
				grossTokensBounds:
					tokenBounds.lowerBoundGrossTokens !== null && tokenBounds.conservativeUpperBoundGrossTokens !== null
						? {
								lowerInclusive: tokenBounds.lowerBoundGrossTokens,
								conservativeUpperDisjoint: tokenBounds.conservativeUpperBoundGrossTokens,
							}
						: null,
				newTokensBounds:
					tokenBounds.lowerBoundNewTokens !== null && tokenBounds.conservativeUpperBoundNewTokens !== null
						? {
								lowerInclusive: tokenBounds.lowerBoundNewTokens,
								conservativeUpperDisjoint: tokenBounds.conservativeUpperBoundNewTokens,
							}
						: null,
				reasoningInclusionUncertain: tokenBounds.reasoningInclusionUncertain,
				agentProcessesStarted: 1,
				streamStepEventsObserved: streamStepEvents,
				streamEventKind: this.driver.streamEventKind,
				// Stdout stream events are NOT 1:1 with model calls; only when rollout inspection
				// confirms exact deduplicated token_count records do we report observedModelInferences!
				observedModelInferences: turnObservedModelInferences,
				inferenceCountSemantics:
					turnObservedModelInferences !== null &&
					turnObservedModelInferences !== undefined
						? "exact_provider_calls"
						: this.driver.inferenceCountSemantics,
				meteredCostUsd,
				additionalMonetarySpendUsd,
				apiEquivalentUsd: null,
				quotaDelta,
				latencyMs,
				capsuleInitMs,
				timeToFirstObservableEventMs: firstObservableEventMs,
			};
		} finally {
			// Capture post-run materialized skill hashes BEFORE capsule cleanup so any
			// in-turn modification/deletion of the frozen skill is detected.
			const compiledSkillFilesAfter = compiledBackpack?.materializedFiles.skillFiles ?? [];
			const postRunSkillHashes = compiledSkillFilesAfter
				.map((file) => {
					const sha256 = hashMaterializedSkillFile(file);
					return sha256 ? { name: basename(dirname(file)), sha256 } : null;
				})
				.filter((x): x is { name: string; sha256: string } => x !== null);
			const beforeSkillHashes = piSkillExposure?.materializedSkillHashes ?? [];
			const materializedSkillIntegrity: PiSkillMaterializationIntegrity = {
				before: beforeSkillHashes,
				after: postRunSkillHashes,
				unchanged: JSON.stringify(beforeSkillHashes) === JSON.stringify(postRunSkillHashes),
				tampered:
					beforeSkillHashes.length !== postRunSkillHashes.length ||
					JSON.stringify(beforeSkillHashes) !== JSON.stringify(postRunSkillHashes),
			};
			// Clean up ephemeral capsules immediately; preserve isolated CODEX_HOME capsules
			// across turns when `preserveCapsuleForResume` is true so `exec resume <UUID>`
			// can locate `sessions/` cleanly (cleaned via `cleanupSessionCapsule` at session close).
			const preservedForResume = Boolean(capsule.preserveCapsuleForResume && capsule.capsuleDir);
			if (capsule.capsuleDir && !preservedForResume) {
				cleanupWorkerCapsule(capsule.capsuleDir, this.config.iduHome);
			}
			const capsuleCleanedUp = preservedForResume
				? false
				: capsule.capsuleDir
					? !existsSync(capsule.capsuleDir)
					: true;
			this.auditLog.push({
				harness: this.harness,
				provider: this.config.modelAttestation.provider,
				command: spawnTarget.command,
				args: this.config.testCommandOverride ? finalArgs : spawnTarget.args,
				capsuleIsolation: capsule.manifest.isolation,
				codexCapsuleProfile: capsule.codexCapsuleProfile,
				effectiveCapsuleProfile:
					(capsule.manifest.resolvedMcps?.length ?? 0) > 0
						? `S1[${capsule.manifest.resolvedMcps.join(",")}]`
						: "S0",
				observedReasoningAccountingMode: resolvedReasoningMode,
				capsulePreservedForResume: preservedForResume,
				capsuleResiduals: allResiduals,
				osIsolation: {
					kernelSandboxActive: false,
					nativeCliSandboxFlag: this.driver.nativeCliSandboxFlag ?? null,
					note: this.driver.nativeCliSandboxFlag
						? `CLI native sandbox flag "${this.driver.nativeCliSandboxFlag}" requested via subcommand -c overrides (never --dangerously-bypass-approvals-and-sandbox); external OS container/VM isolation is not active.`
						: "Config-level capsule isolation is distinct from OS kernel sandboxing; child process runs under the current OS user without an AppContainer/VM.",
				},
				requestedServiceTier,
				observedServiceTier,
				effectivePolicies,
				rolloutTelemetry,
				deliveredBackpack,
				declaredPiTools: this.harness === "pi" ? (this.config.piTools ?? null) : null,
				piSkillExposure,
				materializedSkillIntegrity,
				observedToolNames: [...observedToolNamesSet].sort(),
				observedNestedExecuteCalls,
				materializedSurfaceStats,
				toolResultTelemetry: {
					toolCallCount: toolSizeTracker.toolCallCount,
					observedInputEvents: toolSizeTracker.observedInputEvents,
					totalInputChars:
						toolSizeTracker.observedInputEvents > 0 ? toolSizeTracker.totalInputChars : null,
					observedOutputEvents: toolSizeTracker.observedOutputEvents,
					totalOutputChars:
						toolSizeTracker.observedOutputEvents > 0 ? toolSizeTracker.totalOutputChars : null,
					byTool: Object.fromEntries([...toolSizeTracker.byTool.entries()].sort(([a], [b]) => a.localeCompare(b))),
					attributionNote:
						"Character/byte counts measured structurally without inferring per-item provider token billing.",
				},
				resumedCumulativeDeltaApplied,
				capsuleCleanedUp,
				appliedUnknownQuotaException: gate.appliedUnknownQuotaException,
				quotaAttribution,
				reactiveAbort,
				childProcessCloseObserved,
				reactiveLimitNote:
					"Reactive limits terminate the local child process tree upon stream event arrival; tokens/spend already billed remotely prior to event emission cannot be undone by the controller.",
				internalDataTiersNotContractualProof: true,
			});
		}
	}
}

/**
 * Backward-compatible thin wrapper for OpenCode S0 (validated in PODA P01.3).
 */
export class OpenCodeRealStockExecutorAdapter extends RealStockExecutorAdapter {
	public override readonly harness = "opencode" as const;

	constructor(config: Omit<RealStockExecutorConfig, "harness"> & { harness?: SupportedRealStockHarness }) {
		if (config.harness && config.harness !== "opencode") {
			throw new Error(`OpenCodeRealStockExecutorAdapter requires harness="opencode", got "${config.harness}".`);
		}
		super({
			...config,
			harness: "opencode",
			preventiveLimits: {
				...config.preventiveLimits,
				minAllowedIsolation: config.preventiveLimits.minAllowedIsolation ?? "certified",
			},
		});
	}
}

/**
 * Thin wrapper for Codex S0 (`stock_with_residuals` — NEVER misclassified as `certified`).
 * Preserves project `.rules` security controls (does NOT pass `--ignore-rules`),
 * separates `model`, `effort`, and `serviceTier`, and enforces live 5h/weekly quota safety.
 */
export class CodexRealStockExecutorAdapter extends RealStockExecutorAdapter {
	public override readonly harness = "codex" as const;

	constructor(config: Omit<RealStockExecutorConfig, "harness"> & { harness?: SupportedRealStockHarness }) {
		if (config.harness && config.harness !== "codex") {
			throw new Error(`CodexRealStockExecutorAdapter requires harness="codex", got "${config.harness}".`);
		}
		super({
			...config,
			harness: "codex",
			preventiveLimits: {
				...config.preventiveLimits,
				minAllowedIsolation: config.preventiveLimits.minAllowedIsolation ?? "stock_with_residuals",
			},
		});
	}
}

/**
 * Thin wrapper for Pi (`@earendil-works/pi-coding-agent` v1.10.0) using isolated
 * `PI_CODING_AGENT_DIR` (`stock_with_residuals`), `--no-extensions --no-skills
 * --no-prompt-templates --no-themes --no-context-files --no-mcp --no-approve`,
 * foreign `*_API_KEY` stripping, and stream provider/model attestation checks.
 */
export class PiRealStockExecutorAdapter extends RealStockExecutorAdapter {
	public override readonly harness = "pi" as const;

	constructor(config: Omit<RealStockExecutorConfig, "harness"> & { harness?: SupportedRealStockHarness }) {
		if (config.harness && config.harness !== "pi") {
			throw new Error(`PiRealStockExecutorAdapter requires harness="pi", got "${config.harness}".`);
		}
		super({
			...config,
			harness: "pi",
			preventiveLimits: {
				...config.preventiveLimits,
				minAllowedIsolation: config.preventiveLimits.minAllowedIsolation ?? "stock_with_residuals",
			},
		});
	}
}
