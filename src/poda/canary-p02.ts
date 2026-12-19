/**
 * PODA P02.0 — Offline Contracts for Codex Canary Budget (P02.1),
 * IDU-PI Continuity & Engram Reuse Inventory, and Controlled Continuity Matrix (P02.2).
 *
 * Strictly zero-spend offline specification (no live model calls, no quota consumption).
 */
import type { QuotaBudgetControls } from "./real-executor.js";

/**
 * Provisional budget for future P02.1 Codex canary (subject to independent operator
 * approval before any live Codex process is started).
 */
export const P02_1_PROVISIONAL_CODEX_BUDGET = {
	approvalRequiredBeforeLive: true as const,
	dataClass: "D0" as const,
	harness: "codex" as const,
	expectedCliVersion: "0.177.3",
	/** Operator configuration separated honestly into model, effort, and speed/service tier. */
	operatorConfig: {
		model: "gpt-6.3-astra",
		effort: "medium",
		serviceTier: "fast",
		billingKind: "subscription" as const,
		plan: "plus",
	},
	expectedConfigIsolation: "stock_with_residuals" as const,
	osKernelSandboxActive: false as const,
	/** Pay-per-use metered billing is null on flat ChatGPT Plus subscription; incremental USD = 0. */
	meteredCostUsd: null as null,
	additionalMonetarySpendUsd: 0 as const,
	maxProcesses: 2,
	maxStreamEventsPerTurn: 12,
	maxCumulativeStreamEvents: 24,
	maxGrossTokensPerTurn: 160_000,
	maxCumulativeGrossTokens: 320_000,
	maxNewTokensPerTurn: 25_000,
	maxCumulativeNewTokens: 50_000,
	maxWallClockMsPerTurn: 90_000,
	maxCumulativeWallClockMs: 240_000,
	reactiveMaxMeteredUsd: 0.05,
	providerBillingCapGuaranteed: false as const,
	quotaControls: {
		reserve5hPct: 20,
		reserveWeeklyPct: 25,
		maxExperiment5hPp: 5,
		maxExperimentWeeklyPp: 2,
		conservativeEstimated5hPpPerTurn: 2.5,
		conservativeEstimatedWeeklyPpPerTurn: 1,
		maxQuotaStalenessMs: 120_000,
	} satisfies QuotaBudgetControls,
} as const;

/**
 * PODA P02.1.2 — Optional isolated `CODEX_HOME` capsule profile specification.
 * Kept strictly separate from `stock_with_residuals` so future comparisons remain
 * methodologically valid. NEVER declared `certified` before live exposure verification.
 */
export const P02_1_2_ISOLATED_CODEX_PROFILE_SPEC = {
	profileId: "isolated_codex_home" as const,
	comparisonBaselineProfileId: "stock_with_residuals" as const,
	declaredIsolationBeforeLiveVerification: "stock_with_residuals" as const,
	mustResideOutsideSystemTemp: true as const,
	authWiringMode: "scoped_readonly_no_refresh_token_zero_wipe_cleanup" as const,
	sandboxMode: "workspace-write" as const,
	approvalPolicy: "never" as const,
	forbidsDangerouslyBypass: true as const,
	preservesProjectExecpolicyRules: true as const,
	windowsSandboxBackendMirroredFromOperator: ["unelevated", "elevated"] as const,
	disabledOptionalConnectors: ["features.apps=false", "features.plugins=false", "features.remote_plugin=false", "agents.enabled=false"] as const,
	preservesCapsuleAcrossResumeTurns: true as const,
	supportsFutureReadOnlyEngramOptIn: true as const,
	budgetUnchangedFromP021: {
		maxProcesses: 2,
		maxExperiment5hPp: 5,
		maxExperimentWeeklyPp: 2,
		additionalMonetarySpendUsd: 0,
	},
} as const;

export interface IduPiReusableMechanism {
	modulePath: string;
	capability: string;
	reusedByPoda: boolean;
	howPodaReusesIt: string;
	requiresParentLlm: false;
}

/**
 * Explicit inventory of existing IDU-PI continuity and Engram memory coordination
 * mechanisms that PODA reuses without duplicating infrastructure or requiring a parent LLM.
 */
export function describeIduPiReusableContinuityAndMemoryArchitecture(): {
	reusableMechanisms: IduPiReusableMechanism[];
	coordinatedMemoryWithoutParentLlm: string;
	competitiveReferenceBaseline: string;
} {
	return {
		reusableMechanisms: [
			{
				modulePath: "src/session-ids.ts",
				capability: "Native session/thread ID extraction (`ses...` for OpenCode, UUID `thread_id` for Codex) and deterministic UUID validation",
				reusedByPoda: true,
				howPodaReusesIt: "Called directly inside RealStockExecutorAdapter to capture and fail-closed validate resumed native sessions.",
				requiresParentLlm: false,
			},
			{
				modulePath: "src/session-tree.ts",
				capability: "Append-only concurrent-safe session lineage (`tree.jsonl`) and sticky data-tier tracking across folders/resumes",
				reusedByPoda: true,
				howPodaReusesIt: "PODA preserves the exact same append-only lineage + sticky data-class monotonicity semantics in `PodaOperationalState` without mutating traditional IDU-PI's tree.",
				requiresParentLlm: false,
			},
			{
				modulePath: "src/worker-memory.ts",
				capability: "Read-only Engram MCP tool allowlist (`ENGRAM_READ_ONLY_TOOLS` 10 read tools vs 17 blocked write tools), `memory_candidates` protocol, and secret redaction",
				reusedByPoda: true,
				howPodaReusesIt: "Optional read-only Engram access when a task selects `stock+mcp` (`S1`), while keeping Engram schemas completely absent from `S0` stock executors.",
				requiresParentLlm: false,
			},
			{
				modulePath: "src/worker-capsule.ts",
				capability: "Zero-copy S0/S1 capsule preparation (`certified` OpenCode, `stock_with_residuals` Codex) and guaranteed cleanup",
				reusedByPoda: true,
				howPodaReusesIt: "Shared directly by RealStockExecutorAdapter for both OpenCode and Codex with explicit residual reporting.",
				requiresParentLlm: false,
			},
			{
				modulePath: "src/quota.ts",
				capability: "Headless 5h/weekly quota probe (`codexQuotaSource`) with reset timestamps and per-model availability",
				reusedByPoda: true,
				howPodaReusesIt: "Invoked pre-spawn and post-turn by RealStockExecutorAdapter on Codex with staleness, reserve-floor, window-reset, and concurrency-honesty checks.",
				requiresParentLlm: false,
			},
			{
				modulePath: "src/usage.ts",
				capability: "Cross-harness JSONL token normalization (`step_finish`, `turn.completed`, `cached_input_tokens`, `reasoning_tokens`)",
				reusedByPoda: true,
				howPodaReusesIt: "Invoked directly by RealStockExecutorAdapter with provider-specific additive vs inclusive accounting and zero double-counting.",
				requiresParentLlm: false,
			},
		],
		coordinatedMemoryWithoutParentLlm:
			"PODA coordinates durable memory writes deterministically on the controller side (via OptionalSemanticMemoryProvider + file locking + D0-D3 policy scrubbing + secret redaction) without requiring an always-on parent LLM or loading Engram tool schemas into every worker.",
		competitiveReferenceBaseline:
			"Traditional IDU-PI (persistent native worker sessions + read-only Engram queries + orchestrator-coordinated writes) is preserved as an active competitive reference baseline for future 4-way comparisons: (1) persistent stock, (2) stock + selective memory, (3) traditional IDU-PI, and (4) dynamic PODA.",
	};
}

export interface P02ContinuityRegimeSpec {
	regimeId: "M1_RESUMED_SESSION" | "M2_FRESH_SAME_EXECUTOR" | "M3_MODEL_SWITCH_SAME_HARNESS" | "M4_HARNESS_SWITCH_BOUNDED_HANDOFF";
	description: string;
	assumesNewSessionIsCold: false;
	cacheHonestyNote: string;
	requiresEquivalentInitialState: true;
	requiresFrozenTaskAndVerifier: true;
}

/**
 * Experimental specification for future P02.2 continuity & switching matrix (M1-M4).
 * Enforces equivalent initial states, frozen tasks/verifiers, controlled order,
 * full session traceability, and honest cache attribution (never assuming a new
 * session is guaranteed cold because providers may reuse shared prefixes).
 */
export function buildP02ContinuityMatrixSpec(): {
	regimes: P02ContinuityRegimeSpec[];
	historicalP01DataPolicy: string;
	futureFourWayComparisonArms: string[];
} {
	return {
		regimes: [
			{
				regimeId: "M1_RESUMED_SESSION",
				description: "Turn 2 resumes exact native session created in Turn 1 on the same harness/model.",
				assumesNewSessionIsCold: false,
				cacheHonestyNote: "Report both firstStepCacheReuseRatio (when exposed) and full-turn observedCacheReuseRatio; causal continuity savings are estimated via paired M1 - M2 delta.",
				requiresEquivalentInitialState: true,
				requiresFrozenTaskAndVerifier: true,
			},
			{
				regimeId: "M2_FRESH_SAME_EXECUTOR",
				description: "Turn 2 starts a brand-new session on the same harness/model from the exact same post-Turn-1 repository state.",
				assumesNewSessionIsCold: false,
				cacheHonestyNote: "A fresh session is NOT assumed cold automatically: providers may serve shared system/prefix cache hits; measure actual cacheReadTokens and compare directly against M1.",
				requiresEquivalentInitialState: true,
				requiresFrozenTaskAndVerifier: true,
			},
			{
				regimeId: "M3_MODEL_SWITCH_SAME_HARNESS",
				description: "Turn 2 switches to a second authorized model within the same harness from the exact same post-Turn-1 repository state.",
				assumesNewSessionIsCold: false,
				cacheHonestyNote: "Session fingerprint changes; measure actual cache loss, startup latency, and verified quality against computeCacheSwitchEconomics.",
				requiresEquivalentInitialState: true,
				requiresFrozenTaskAndVerifier: true,
			},
			{
				regimeId: "M4_HARNESS_SWITCH_BOUNDED_HANDOFF",
				description: "Turn 2 switches harness (OpenCode <-> Codex) from the exact same post-Turn-1 repository state with a bounded AbsenceCatchupBrief.",
				assumesNewSessionIsCold: false,
				cacheHonestyNote: "Measure handoff overhead, residual config differences (OpenCode certified vs Codex stock_with_residuals), quota delta, and verified pass rate.",
				requiresEquivalentInitialState: true,
				requiresFrozenTaskAndVerifier: true,
			},
		],
		historicalP01DataPolicy:
			"Historical P01 runs (Run 1: 65b7af4, Run 2: 8076769, Run 3: 6a3ef21) serve as exploratory and calibration evidence; they may only enter Phase 3B.1 comparative tables when strictly compatible with the frozen experimental block.",
		futureFourWayComparisonArms: [
			"1. Persistent stock CLI (S0 with native session reuse, no external MCPs)",
			"2. Stock CLI + selective memory (S1 read-only Engram / bounded memory)",
			"3. Traditional IDU-PI (persistent worker sessions + Engram + orchestrator-coordinated writes)",
			"4. Dynamic PODA (pre-launch R0/R1/R2/R3 routing across OpenCode/Codex with optional components)",
		],
	};
}
