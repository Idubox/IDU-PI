import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { getIduHome } from "./config-defaults.js";
import type { CapsuleIsolationLevel, ReasoningAccountingMode } from "./types.js";

// ---------------------------------------------------------------------------
// 1. Abstract Route Decisions vs. Execution Mechanisms (PODA & IDU-PI shared)
// ---------------------------------------------------------------------------

/**
 * Abstract routing decision, intentionally decoupled from the concrete harness,
 * CLI, or active-session topology so both IDU-PI (from inside an active parent)
 * and PODA (externally, before launching any agent) share one evaluator core.
 */
export type RouteClass =
	| "R0_DIRECT_TOOL"
	| "R1_SINGLE_EXECUTOR"
	| "R2_COMPOSITE_DELEGATE"
	| "R3_ABSTAIN";

/** Concrete execution mechanism selected beneath an abstract RouteClass. */
export type ExecutionMechanism =
	| "local_cli"
	| "local_mcp"
	| "remote_mcp"
	| "cached_verified_artifact"
	| "existing_session"
	| "new_stock_session"
	| "delegated_stock_and_verify"
	| "abstain";

export type TaskClass =
	| "lookup"
	| "small_edit"
	| "multi_module"
	| "architecture"
	| "large_impl";

/**
 * Data classification tiers aligned with PODA §9 & IDU-PI data tiers:
 * - D0: public / synthetic (no secrets or third-party private data)
 * - D1: internal / confidential (local-only or verified no-training + ZDR)
 * - D2: sensitive / restricted (local isolated by default; remote only with explicit authorization + verified guarantees)
 * - D3: secrets / credentials (never sent to prompts, remote endpoints, or semantic memory)
 */
export type DataClass = "D0" | "D1" | "D2" | "D3";

export type BillingKind =
	| "none"
	| "free"
	| "local"
	| "low_cost_api"
	| "subscription"
	| "premium_api";

export type EgressKind = "local_only" | "remote_endpoint" | "unknown";
export type TrainingPolicy = "deny" | "allow" | "unknown";
export type RetentionPolicy = "zero" | "bounded" | "unknown";

export type ConfidenceGrade =
	| "none"
	| "exploratory_low_n"
	| "pilot"
	| "confirmatory";

export type ExperienceSourceKind =
	| "observed_experiment"
	| "observed_production"
	| "synthetic_fixture";

// ---------------------------------------------------------------------------
// 2. Privacy, Security & Account Quota Contracts (unknown !== 0)
// ---------------------------------------------------------------------------

export interface PrivacyAttestation {
	egress: EgressKind;
	training: TrainingPolicy;
	retention: RetentionPolicy;
	/** True only when terms, account/plan, and endpoint activation were verified documentally/operationally. */
	policyVerified: boolean;
	effectiveProvider: string | null;
	effectiveAccount: string | null;
	effectiveEndpoint: string | null;
	/** True when unapproved provider/tier fallback is explicitly disabled. */
	noFallbackToUnapproved: boolean;
	/** Required for remote endpoints on D2 (sensitive/restricted) data. */
	explicitRemoteAuthorization?: boolean;
	/** True only for local mechanisms proven never to expose D3 secrets into prompts/telemetry. */
	secretSafeMechanism?: boolean;
}

/**
 * Privacy/egress descriptor for any tool or MCP server — including R0 direct tools
 * and intermediary MCPs attached to R1/R2 executors.
 */
export interface ToolEndpointPolicy {
	name: string;
	egress: EgressKind;
	training: TrainingPolicy;
	retention: RetentionPolicy;
	policyVerified: boolean;
	effectiveEndpoint: string | null;
	/** Mandatory security tools/guards cannot be removed by subtractive optimization. */
	mandatory?: boolean;
}

/** Quota snapshot for a single account. `null` means unknown and MUST NEVER be read as 0. */
export interface AccountQuotaState {
	accountKey: string;
	remaining5hPct: number | null;
	remainingWeeklyPct: number | null;
	capturedAt: string | null;
	stale: boolean;
	/** Reserve floor in percentage points that must remain available after execution. */
	reserve5hPct?: number;
	reserveWeeklyPct?: number;
}

/** Expected or observed quota consumption in percentage points. `null` = unknown, NEVER 0. */
export interface QuotaDelta {
	window5hPp: number | null;
	windowWeeklyPp: number | null;
}

// ---------------------------------------------------------------------------
// 3. Separated Economic Breakdown (Zero Double-Counting, unknown !== 0)
// ---------------------------------------------------------------------------

export interface OverheadComponents {
	startupMs: number | null;
	startupUsdEq: number | null;
	sessionSwitchUsdEq: number | null;
	cacheLossUsdEq: number | null;
	/** Overhead of global MCP schemas, skills, and prompt instructions on the active path. */
	toolSurfaceUsdEq: number | null;
	/** Cost of running the classifier/evaluator itself. */
	classificationUsdEq: number | null;
	/** Cost of independent verification, diff review, or secondary audit. */
	auditAndReviewUsdEq: number | null;
	/** Expected redo/rework cost when a delegated or direct attempt fails verification. */
	expectedReworkUsdEq: number | null;
	/** Orchestrator/agent blocking wait cost (USD-equivalent). */
	blockingWaitUsdEq?: number | null;
	/** Explicit retry cost (USD-equivalent), separate from expected rework. */
	retriesUsdEq?: number | null;
	/** Explicit correction cost (USD-equivalent), separate from expected rework. */
	correctionsUsdEq?: number | null;
	/**
	 * Anti-double-counting flag: when true, parent coordination / EV cost is
	 * already captured inside the parent's `apiEquivalentUsd` / `meteredCostUsd`
	 * telemetry and MUST NOT be added a second time.
	 */
	coordinationIncludedInParentTelemetry: boolean;
}

export interface TokenTelemetryBreakdown {
	inputTokens: number | null;
	outputTokens: number | null;
	reasoningTokens: number | null;
	cacheReadTokens: number | null;
	cacheWriteTokens: number | null;
	/** Gross tokens across prompt + cache + output without double-counting, or `null` if unknown. */
	grossTokens: number | null;
	/** New/uncached consumption (`uncachedInput + cacheWrite + output`), or `null` if unknown. */
	newTokens: number | null;
	/** Full-turn aggregate cache reuse ratio (combines prior-prefix + intra-turn reuse), or `null` if unknown. */
	cacheReuseRatio: number | null;
	/**
	 * Indicator of prior-prefix cache reuse on the first step event of a turn (when provider emits
	 * per-step deltas), or `null` when unavailable. NOT exclusive proof of inter-turn session cache
	 * because providers may also reuse shared prefixes on new sessions.
	 */
	firstStepCacheReuseRatio?: number | null;
	semantics: "opencode_additive" | "pi_additive" | "claude_additive" | "codex_inclusive" | "unknown";
	/** Whether `reasoningTokens` is already inside `outputTokens`, disjoint/additive, or unconfirmed. */
	reasoningAccountingMode?: ReasoningAccountingMode;
	/** Exact gross tokens ONLY when reasoning inclusion is confirmed; `null` when uncertain (unknown !== exact). */
	exactGrossTokens?: number | null;
	/** Exact new tokens ONLY when reasoning inclusion is confirmed; `null` when uncertain. */
	exactNewTokens?: number | null;
	/** Conservative bounds `[lowerInclusive, conservativeUpperDisjoint]` when exact inclusion is uncertain. */
	grossTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	newTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	reasoningInclusionUncertain?: boolean;
}

export type QuotaAttributionStatus =
	| "observed_account_delta_concurrent_possible"
	| "idle_window_anchored_concurrent_possible"
	| "window_reset_unattributable"
	| "anomalous_timestamp_shift_unattributable"
	| "telemetry_insufficient"
	| "unknown_quota_exception"
	| "not_applicable";

export interface EconomicBreakdown {
	/**
	 * Pay-per-use metered billing (USD).
	 * Strictly `null` for flat-rate subscriptions (e.g. ChatGPT Plus) when no per-use billing exists,
	 * `0` for verified free-tier routes reporting $0, and real USD only for metered API billing.
	 */
	meteredCostUsd: number | null;
	/**
	 * Incremental monetary spend observed on top of any existing flat subscription (`0` if no overage,
	 * `null` if unknown). Kept strictly distinct from `meteredCostUsd` and `apiEquivalentUsd`.
	 */
	additionalMonetarySpendUsd?: number | null;
	/** Reference list-price API equivalent (USD), kept strictly separate from `meteredCostUsd` and `additionalMonetarySpendUsd`. */
	apiEquivalentUsd: number | null;
	/** Quota delta per account and window. Missing entries or `null` fields remain unknown, never 0. */
	quotaDeltaByAccount: Record<string, QuotaDelta>;
	/** Explicit attribution honesty for account quota deltas (never assumes exclusive PODA attribution under concurrency). */
	quotaAttribution?: QuotaAttributionStatus;
	/** End-to-end wall-clock latency in milliseconds, or `null` when unknown. */
	latencyMs: number | null;
	/** Elapsed milliseconds from process launch to first observable JSON/stream event (`null` if none/unknown). */
	timeToFirstObservableEventMs?: number | null;
	/** Optional fine-grained token telemetry (`null` fields mean unknown, NEVER coerced to 0). */
	tokens?: TokenTelemetryBreakdown | null;
	overhead: OverheadComponents;
}

export interface QualityEvidence {
	sampleSize: number;
	verifiedPasses: number;
	verifiedFailures: number;
	/** Observed fraction of runs requiring parent rework / redo after failed verification. */
	reworkRate: number | null;
	/** Mean verified defect count per run, or `null` when unmeasured. */
	meanDefects: number | null;
	/** True when this evidence comes from synthetic fixtures rather than real experimental/production runs. */
	fromSyntheticFixtures?: boolean;
}

export interface RouteCandidate {
	candidateId: string;
	routeClass: Exclude<RouteClass, "R3_ABSTAIN">;
	mechanism: ExecutionMechanism;
	label: string;
	harness: string | null;
	model: string | null;
	/** Optional observed/declared provider model revision; never inferred from the API alias. */
	modelRevision?: string | null;
	billingKind: BillingKind;
	permissions: "read-only" | "workspace";
	capsuleIsolation: CapsuleIsolationLevel | "not_applicable";
	privacy: PrivacyAttestation;
	/** Intermediary MCPs/tools invoked on this route (also subject to privacy/security hard gates). */
	tools: ToolEndpointPolicy[];
	/** Security controls active on this route (e.g. "sandbox", "independent_verifier", "read_only_engram"). */
	activeControls: string[];
	/** Optional capabilities enabled on this route (tracked for subtractive analysis). */
	optionalCapabilities?: {
		mcps?: string[];
		skills?: string[];
		instructions?: string[];
		optionalAuditors?: string[];
	};
	economics: EconomicBreakdown;
	quality: QualityEvidence;
	/** Optional route availability now; false is unavailable, undefined is unknown (warning). */
	available?: boolean;
	/** Alias for `available` for callers that name the field `availableNow`. */
	availableNow?: boolean;
	/** Optional resources this route has (compared against task.requiredResources). */
	resources?: string[];
}

export interface TaskSignals {
	taskId: string;
	description: string;
	taskClass: TaskClass;
	dataClass: DataClass;
	requiresWrite: boolean;
	/** True when independent sub-blocks can be delegated cleanly without tight coupling. */
	divisible: boolean;
	/** True when a deterministic local tool (R0) can answer the request without LLM inference. */
	canResolveWithDirectTool: boolean;
	/** Estimated changed lines or inspection footprint, when available. */
	estimatedScopeLines?: number | null;
	/** Resources the task requires (candidates list what they have). */
	requiredResources?: string[];
}

export interface AdvisorPolicy {
	policyVersion: string;
	/** Hard monetary cap on `meteredCostUsd` (never compared against `apiEquivalentUsd`). */
	maxMeteredSpendUsd: number | null;
	/** Hard latency ceiling in milliseconds, if any. */
	maxLatencyMs: number | null;
	/** Minimum acceptable quality lower bound (0..1) when sample evidence exists. */
	minQualityBar: number;
	/** Require verified zero data retention (ZDR) on D1/D2 remote routes (default: true). */
	requireZdrForPrivate: boolean;
	/** Minimum capsule isolation required for LLM executors (R1/R2). */
	minIsolationForExecutors: CapsuleIsolationLevel | "any";
	/** Security controls that MUST be present on every eligible route; never monetized or dropped. */
	mandatoryControls: string[];
	/** Default reserve floors when an account does not declare its own reserve. */
	defaultReserve5hPct: number;
	defaultReserveWeeklyPct: number;
	/** When true, unknown/stale quota or a reserve that cannot be guaranteed blocks selection rather than warning. */
	failClosedOnUnknownQuota: boolean;
	/** When false, candidates with `sampleSize === 0` cannot be auto-selected and escalate to abstain. */
	allowUnobservedCandidates: boolean;
	/** When true, a free route's known zero metered price counts as its cost; otherwise it competes by API equivalent. */
	preferFree: boolean;
	/**
	 * Explicit opportunity-cost weights (preferences, NOT invoices):
	 * - `quotaShadowUsdPerPp`: USD opportunity weight per percentage point on the binding window
	 *   (uses the binding window per account so overlapping 5h/weekly windows are NOT double-counted).
	 * - `latencyUsdPerSecond`: USD opportunity weight per second.
	 * - `apiEquivalentWeight`: weight placed on API-equivalent reference cost when comparing plans.
	 */
	weights: {
		quotaShadowUsdPerPp: number;
		latencyUsdPerSecond: number;
		apiEquivalentWeight: number;
	};
}

export const DEFAULT_ADVISOR_POLICY: AdvisorPolicy = {
	policyVersion: "poda-advisor/v0.3",
	maxMeteredSpendUsd: 0.5,
	maxLatencyMs: null,
	minQualityBar: 0.6,
	requireZdrForPrivate: true,
	minIsolationForExecutors: "stock_with_residuals",
	mandatoryControls: ["independent_verifier"],
	defaultReserve5hPct: 20,
	defaultReserveWeeklyPct: 25,
	failClosedOnUnknownQuota: false,
	allowUnobservedCandidates: true,
	preferFree: false,
	weights: {
		quotaShadowUsdPerPp: 0.25,
		latencyUsdPerSecond: 0.002,
		apiEquivalentWeight: 1.0,
	},
};

export interface GateViolation {
	code:
		| "PRIVACY_D3_FORBIDDEN"
		| "PRIVACY_TRAINING_NOT_DENIED"
		| "PRIVACY_ZDR_REQUIRED"
		| "PRIVACY_UNVERIFIED_POLICY"
		| "PRIVACY_MISSING_ENDPOINT_IDENTITY"
		| "PRIVACY_FALLBACK_UNRESTRICTED"
		| "PRIVACY_D2_REMOTE_UNAUTHORISED"
		| "PRIVACY_INTERMEDIARY_TOOL_DENIED"
		| "SECURITY_MISSING_MANDATORY_CONTROL"
		| "SECURITY_INSUFFICIENT_ISOLATION"
		| "SECURITY_PERMISSION_MISMATCH"
		| "CAPABILITY_R0_NOT_APPLICABLE"
		| "CAPABILITY_MISSING_RESOURCE"
		| "ROUTE_UNAVAILABLE"
		| "BUDGET_METERED_EXCEEDED"
		| "BUDGET_UNKNOWN_METERED_COST"
		| "LATENCY_EXCEEDED"
		| "LATENCY_UNKNOWN_FOR_CAP"
		| "QUOTA_EXHAUSTED_OR_BELOW_RESERVE"
		| "QUOTA_UNKNOWN_FAIL_CLOSED"
		| "QUALITY_BELOW_BAR"
		| "QUALITY_UNOBSERVED_FORBIDDEN";
	detail: string;
}

export interface EvaluatedCandidate {
	candidateId: string;
	routeClass: Exclude<RouteClass, "R3_ABSTAIN">;
	mechanism: ExecutionMechanism;
	label: string;
	eligible: boolean;
	violations: GateViolation[];
	warnings: string[];
	/** Effective total API-equivalent reference cost after anti-double-counting. `null` if unknown. */
	effectiveApiEquivalentUsd: number | null;
	/** Effective metered spend (USD). `null` if unknown. */
	effectiveMeteredCostUsd: number | null;
	/** Composite preference score J(a) used ONLY among hard-gate-eligible candidates; null when weighted data is unknown. */
	score: number | null;
	/** Which money basis produced the score term. */
	costBasis: "metered" | "api_equivalent" | "free_zero" | "unknown";
	/** Overhead components counted once each. */
	overheadBreakdown: OverheadBreakdown;
	qualityStats: {
		sampleSize: number;
		observedPassRate: number | null;
		wilsonLowerBound95: number | null;
		confidenceGrade: ConfidenceGrade;
		reworkRate: number | null;
	};
	unknownFields: string[];
}

export interface OverheadBreakdown {
	preparationUsdEq: number;
	toolContextUsdEq: number;
	coordinationUsdEq: number;
	blockingWaitUsdEq: number;
	reviewUsdEq: number;
	retriesUsdEq: number;
	correctionsUsdEq: number;
	reworkUsdEq: number;
	totalUsdEq: number;
}

export interface DecisionAlternative {
	candidateId: string;
	reason: string;
}

export interface DecisionPart {
	reason: string;
	bestRejectedAlternative: DecisionAlternative | null;
	missingData: string[];
}

export interface RoutingDecisions {
	/** Is delegating worth it or is working directly better. */
	delegateVsDirect: DecisionPart & { choice: "delegate" | "direct" | "abstain" };
	/** To whom (selected candidate). */
	target: DecisionPart & { candidateId: string | null };
	/** Audit advice only, from existing risk/evidence data; never an obligation. */
	audit: DecisionPart & { recommended: boolean; obligation: false };
	/** Must the advisor abstain. */
	abstain: DecisionPart & { mustAbstain: boolean };
}

export interface RoutingRecommendation {
	policyVersion: string;
	taskId: string;
	recommendedRoute: RouteClass;
	recommendedMechanism: ExecutionMechanism;
	selectedCandidateId: string | null;
	rationale: string;
	/** Explicit runner-up / rejected alternatives with reasons (issue #795 requirement). */
	alternatives: EvaluatedCandidate[];
	/** Honest epistemic warnings (low sample size, unknown quota/cost, synthetic evidence). */
	warnings: string[];
	/** Separated decisions (delegate vs direct, target, audit advice, abstention). */
	decisions: RoutingDecisions;
}

// ---------------------------------------------------------------------------
// 4. Honest Small-Sample Statistics & Isolation Ordering
// ---------------------------------------------------------------------------

const ISOLATION_RANK: Record<CapsuleIsolationLevel, number> = {
	unsupported: 0,
	partial: 1,
	stock_with_residuals: 2,
	certified: 3,
};

export function classifyConfidenceGrade(sampleSize: number): ConfidenceGrade {
	if (sampleSize <= 0) return "none";
	if (sampleSize < 5) return "exploratory_low_n";
	if (sampleSize < 20) return "pilot";
	return "confirmatory";
}

/**
 * Wilson score 95% lower bound for binomial proportions.
 * Returns `null` when `n === 0` (unknown is never coerced to 0 or 1).
 * Rounded to 2 decimals when `n < 10` to avoid false precision on tiny samples.
 */
export function computeWilsonLowerBound95(passes: number, total: number): number | null {
	if (!Number.isFinite(total) || total <= 0) return null;
	const clampedPasses = Math.max(0, Math.min(passes, total));
	const p = clampedPasses / total;
	const z = 1.96;
	const z2 = z * z;
	const denom = 1 + z2 / total;
	const center = p + z2 / (2 * total);
	const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
	const raw = Math.max(0, (center - margin) / denom);
	return total < 10 ? Math.round(raw * 100) / 100 : Math.round(raw * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// 5. Hard Privacy, Security, Quota, Budget & Quality Gates
// ---------------------------------------------------------------------------

function checkPrivacyAttestation(
	dataClass: DataClass,
	privacy: PrivacyAttestation,
	requireZdrForPrivate: boolean,
): GateViolation[] {
	const violations: GateViolation[] = [];

	if (dataClass === "D3") {
		if (!(privacy.egress === "local_only" && privacy.secretSafeMechanism === true)) {
			violations.push({
				code: "PRIVACY_D3_FORBIDDEN",
				detail: "D3 secrets/credentials cannot enter prompts, remote endpoints, or non-secret-safe tools.",
			});
		}
		return violations;
	}

	if (dataClass === "D0") {
		if (!privacy.policyVerified && privacy.egress !== "local_only") {
			violations.push({
				code: "PRIVACY_UNVERIFIED_POLICY",
				detail: "Remote D0 route still requires reviewed provider terms (policyVerified=true).",
			});
		}
		return violations;
	}

	// D1 (internal/confidential) and D2 (sensitive/restricted): fail-closed!
	if (privacy.egress === "unknown") {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: `Data egress is unknown; fail-closed on ${dataClass}.`,
		});
		return violations;
	}

	if (privacy.egress === "local_only") {
		if (!privacy.policyVerified) {
			violations.push({
				code: "PRIVACY_UNVERIFIED_POLICY",
				detail: `Local-only egress must still be verified (no hidden telemetry/egress) for ${dataClass}.`,
			});
		}
		return violations;
	}

	// Remote endpoint on D1 or D2
	if (dataClass === "D2" && !privacy.explicitRemoteAuthorization) {
		violations.push({
			code: "PRIVACY_D2_REMOTE_UNAUTHORISED",
			detail: "D2 sensitive/restricted data stays local by default unless explicitRemoteAuthorization=true.",
		});
	}
	if (!privacy.policyVerified) {
		violations.push({
			code: "PRIVACY_UNVERIFIED_POLICY",
			detail: `Remote provider policy is not verified for ${dataClass} (fail-closed).`,
		});
	}
	if (!privacy.effectiveProvider || !privacy.effectiveAccount || !privacy.effectiveEndpoint) {
		violations.push({
			code: "PRIVACY_MISSING_ENDPOINT_IDENTITY",
			detail: "Effective provider, account, and endpoint must all be declared and verified for private remote routes.",
		});
	}
	if (!privacy.noFallbackToUnapproved) {
		violations.push({
			code: "PRIVACY_FALLBACK_UNRESTRICTED",
			detail: "Remote private route must prohibit fallback to unapproved providers/endpoints.",
		});
	}
	if (privacy.training !== "deny") {
		violations.push({
			code: "PRIVACY_TRAINING_NOT_DENIED",
			detail: `Remote route training policy is "${privacy.training}"; "deny" is required for ${dataClass}.`,
		});
	}
	if (requireZdrForPrivate && privacy.retention !== "zero") {
		violations.push({
			code: "PRIVACY_ZDR_REQUIRED",
			detail: `Remote route retention policy is "${privacy.retention}"; verified zero data retention ("zero") is required for ${dataClass}.`,
		});
	}

	return violations;
}

function checkIntermediaryTools(
	dataClass: DataClass,
	tools: ToolEndpointPolicy[],
	requireZdrForPrivate: boolean,
	explicitRemoteAuthorization = false,
): GateViolation[] {
	const violations: GateViolation[] = [];
	if (dataClass === "D0") return violations;

	for (const tool of tools) {
		if (dataClass === "D3" && tool.egress !== "local_only") {
			violations.push({
				code: "PRIVACY_INTERMEDIARY_TOOL_DENIED",
				detail: `Tool "${tool.name}" has egress="${tool.egress}" and is denied on D3 data.`,
			});
			continue;
		}
		if (tool.egress === "local_only") {
			if (!tool.policyVerified) {
				violations.push({
					code: "PRIVACY_INTERMEDIARY_TOOL_DENIED",
					detail: `Local tool "${tool.name}" has unverified egress/telemetry policy on ${dataClass}.`,
				});
			}
			continue;
		}
		// Remote or unknown tool egress on D1/D2: apply the same fail-closed bar!
		// D2 leaves the machine only when the user authorized it, also through the tool of a local model.
		const failsRemote =
			(dataClass === "D2" && !explicitRemoteAuthorization) ||
			tool.egress === "unknown" ||
			!tool.policyVerified ||
			!tool.effectiveEndpoint ||
			tool.training !== "deny" ||
			(requireZdrForPrivate && tool.retention !== "zero");
		if (failsRemote) {
			violations.push({
				code: "PRIVACY_INTERMEDIARY_TOOL_DENIED",
				detail: `Intermediary/direct tool "${tool.name}" fails ${dataClass} privacy gate (egress=${tool.egress}, training=${tool.training}, retention=${tool.retention}, verified=${tool.policyVerified}).`,
			});
		}
	}
	return violations;
}

/**
 * Sums known overhead components in USD-equivalent while preventing double-counting
 * when parent coordination/classification is already included in parent telemetry.
 */
export function computeOverheadBreakdown(ov: OverheadComponents): OverheadBreakdown {
	const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
	const sumKnown = (...parts: Array<number | null | undefined>): number => {
		let sum = 0;
		for (const part of parts) if (part !== null && part !== undefined) sum += part;
		return round6(sum);
	};
	const preparationUsdEq = sumKnown(ov.startupUsdEq, ov.sessionSwitchUsdEq, ov.cacheLossUsdEq);
	const toolContextUsdEq = sumKnown(ov.toolSurfaceUsdEq);
	// Never add classification/coordination twice if already captured in parent telemetry!
	const coordinationUsdEq = ov.coordinationIncludedInParentTelemetry ? 0 : sumKnown(ov.classificationUsdEq);
	const blockingWaitUsdEq = sumKnown(ov.blockingWaitUsdEq);
	const reviewUsdEq = sumKnown(ov.auditAndReviewUsdEq);
	const retriesUsdEq = sumKnown(ov.retriesUsdEq);
	const correctionsUsdEq = sumKnown(ov.correctionsUsdEq);
	const reworkUsdEq = sumKnown(ov.expectedReworkUsdEq);
	const totalUsdEq = round6(
		preparationUsdEq +
			toolContextUsdEq +
			coordinationUsdEq +
			blockingWaitUsdEq +
			reviewUsdEq +
			retriesUsdEq +
			correctionsUsdEq +
			reworkUsdEq,
	);
	return {
		preparationUsdEq,
		toolContextUsdEq,
		coordinationUsdEq,
		blockingWaitUsdEq,
		reviewUsdEq,
		retriesUsdEq,
		correctionsUsdEq,
		reworkUsdEq,
		totalUsdEq,
	};
}

export function computeKnownOverheadUsdEq(ov: OverheadComponents): number {
	return computeOverheadBreakdown(ov).totalUsdEq;
}

/**
 * Computes effective API-equivalent cost while preventing double-counting when
 * parent coordination/classification is already included in parent telemetry.
 * Strictly preserves `null` when base `apiEquivalentUsd` is unknown (unknown !== 0).
 */
export function computeEffectiveApiEquivalentUsd(econ: EconomicBreakdown): number | null {
	if (econ.apiEquivalentUsd === null) return null;
	const total = econ.apiEquivalentUsd + computeKnownOverheadUsdEq(econ.overhead);
	return Math.round(total * 1_000_000) / 1_000_000;
}

/**
 * Evaluates all candidates deterministically against hard privacy, security,
 * quota, budget, and quality gates BEFORE comparing economic preference scores.
 *
 * Works completely standalone (zero LLM calls, zero active parent session needed).
 */
export function evaluateRouting(params: {
	task: TaskSignals;
	candidates: RouteCandidate[];
	accounts: Record<string, AccountQuotaState>;
	policy?: Partial<AdvisorPolicy>;
}): RoutingRecommendation {
	const policy: AdvisorPolicy = {
		...DEFAULT_ADVISOR_POLICY,
		...params.policy,
		weights: {
			...DEFAULT_ADVISOR_POLICY.weights,
			...(params.policy?.weights ?? {}),
		},
	};
	const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

	const evaluated: EvaluatedCandidate[] = [];
	const overheads: OverheadComponents[] = [];
	const globalWarnings: string[] = [];

	for (const candidate of params.candidates) {
		const violations: GateViolation[] = [];
		const warnings: string[] = [];
		const unknownFields: string[] = [];

		// Gate 0: Applicability, availability, required resources & permissions
		if (candidate.routeClass === "R0_DIRECT_TOOL" && !params.task.canResolveWithDirectTool) {
			violations.push({
				code: "CAPABILITY_R0_NOT_APPLICABLE",
				detail: "Task cannot be resolved deterministically by a direct tool without LLM reasoning.",
			});
		}
		const availability = candidate.available ?? candidate.availableNow;
		if (candidate.mechanism === "abstain") {
			violations.push({ code: "ROUTE_UNAVAILABLE", detail: `"${candidate.candidateId}" does no work: to abstain is the answer when no route is left, not a route.` });
		} else if (availability === false) {
			violations.push({
				code: "ROUTE_UNAVAILABLE",
				detail: `Route "${candidate.candidateId}" is not available now.`,
			});
		} else if (availability === undefined) {
			unknownFields.push("available");
			warnings.push(`Route availability for "${candidate.candidateId}" is unknown (presumed available).`);
		}
		const candidateResources = new Set(candidate.resources ?? []);
		for (const required of params.task.requiredResources ?? []) {
			if (!candidateResources.has(required)) {
				violations.push({
					code: "CAPABILITY_MISSING_RESOURCE",
					detail: `Route "${candidate.candidateId}" lacks required resource "${required}".`,
				});
			}
		}
		if (params.task.requiresWrite && candidate.permissions !== "workspace") {
			violations.push({
				code: "SECURITY_PERMISSION_MISMATCH",
				detail: `Task requires workspace writes, but candidate "${candidate.candidateId}" is read-only.`,
			});
		}

		// Gate 1: Privacy (applies equally to R0 direct tools, R1 single executors, and R2 composite routes!)
		violations.push(
			...checkPrivacyAttestation(params.task.dataClass, candidate.privacy, policy.requireZdrForPrivate),
		);
		violations.push(
			...checkIntermediaryTools(params.task.dataClass, candidate.tools, policy.requireZdrForPrivate, candidate.privacy.explicitRemoteAuthorization === true),
		);

		// Gate 2: Mandatory security controls & capsule isolation
		const activeControlSet = new Set(candidate.activeControls);
		for (const reqCtrl of policy.mandatoryControls) {
			if (!activeControlSet.has(reqCtrl)) {
				violations.push({
					code: "SECURITY_MISSING_MANDATORY_CONTROL",
					detail: `Missing mandatory security control "${reqCtrl}".`,
				});
			}
		}
		if (
			candidate.routeClass !== "R0_DIRECT_TOOL" &&
			policy.minIsolationForExecutors !== "any"
		) {
			if (candidate.capsuleIsolation === "not_applicable") {
				violations.push({
					code: "SECURITY_INSUFFICIENT_ISOLATION",
					detail: "Executor route must declare capsule isolation level.",
				});
			} else if (
				// Written so that a level nobody knows, which has no rank, is refused too.
				!(ISOLATION_RANK[candidate.capsuleIsolation] >= ISOLATION_RANK[policy.minIsolationForExecutors])
			) {
				violations.push({
					code: "SECURITY_INSUFFICIENT_ISOLATION",
					detail: `Capsule isolation "${candidate.capsuleIsolation}" is below required "${policy.minIsolationForExecutors}".`,
				});
			}
		}

		// Gate 3: Account quota & reserve floor (unknown !== 0)
		// Always include the account the candidate actually runs on, even when quotaDeltaByAccount is silent.
		let bindingQuotaDeltaSum = 0;
		const quotaDeltaUnknown: string[] = [];
		const effectiveAccount = candidate.privacy.effectiveAccount;
		const accountKeys = new Set(Object.keys(candidate.economics.quotaDeltaByAccount));
		if (effectiveAccount) accountKeys.add(effectiveAccount);
		// Naming what it takes from another account, such as the one of the orchestrator, does not say which is its own.
		const subscription = candidate.billingKind === "subscription";
		// Credit and free plans run out too; what never leaves the computer has no account.
		if (!effectiveAccount && (subscription || (candidate.billingKind !== "none" && candidate.privacy.egress !== "local_only"))) {
			const reason = `"${candidate.candidateId}" spends ${subscription ? "a subscription" : "an account"} and does not say which: its quota cannot be checked.`;
			unknownFields.push("effectiveAccount");
			if (subscription) quotaDeltaUnknown.push("unnamed account");
			if (policy.failClosedOnUnknownQuota) violations.push({ code: "QUOTA_UNKNOWN_FAIL_CLOSED", detail: reason });
			else warnings.push(reason);
		}
		for (const accountKey of accountKeys) {
			const acc = params.accounts[accountKey];
			const reserve5h = acc?.reserve5hPct ?? policy.defaultReserve5hPct;
			const reserveWeek = acc?.reserveWeeklyPct ?? policy.defaultReserveWeeklyPct;
			const rem5h = acc?.remaining5hPct ?? null;
			const remWeek = acc?.remainingWeeklyPct ?? null;
			const stale = acc?.stale === true;
			const declared = candidate.economics.quotaDeltaByAccount[accountKey];
			const delta = declared ?? { window5hPp: null, windowWeeklyPp: null };

			const missingQuota: string[] = [];
			if (!acc) missingQuota.push("account");
			if (rem5h === null) missingQuota.push("remaining5hPct");
			if (remWeek === null) missingQuota.push("remainingWeeklyPct");
			if (stale) missingQuota.push("stale");
			if (missingQuota.length > 0) {
				unknownFields.push(`quota.${accountKey}`);
				const reason = `Quota for account "${accountKey}" is unknown or stale (missing: ${missingQuota.join(", ")}); never treated as 0.`;
				if (policy.failClosedOnUnknownQuota) {
					violations.push({ code: "QUOTA_UNKNOWN_FAIL_CLOSED", detail: reason });
				} else {
					warnings.push(reason);
				}
			}

			if (rem5h !== null) {
				if (rem5h <= 0 || rem5h < reserve5h) {
					violations.push({
						code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
						detail: `Account "${accountKey}" 5h remaining (${rem5h}%) is already exhausted or below reserve (${reserve5h}%).`,
					});
				} else if (delta.window5hPp !== null && rem5h - delta.window5hPp < reserve5h) {
					violations.push({
						code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
						detail: `Account "${accountKey}" 5h remaining (${rem5h}% - ${delta.window5hPp}pp) would breach reserve (${reserve5h}%).`,
					});
				}
			}
			if (remWeek !== null) {
				if (remWeek <= 0 || remWeek < reserveWeek) {
					violations.push({
						code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
						detail: `Account "${accountKey}" weekly remaining (${remWeek}%) is already exhausted or below reserve (${reserveWeek}%).`,
					});
				} else if (delta.windowWeeklyPp !== null && remWeek - delta.windowWeeklyPp < reserveWeek) {
					violations.push({
						code: "QUOTA_EXHAUSTED_OR_BELOW_RESERVE",
						detail: `Account "${accountKey}" weekly remaining (${remWeek}% - ${delta.windowWeeklyPp}pp) would breach reserve (${reserveWeek}%).`,
					});
				}
			}

			// Single binding window per account so overlapping 5h/weekly windows are NEVER double-counted!
			// An undeclared delta only matters for a subscription account the candidate runs on.
			const deltaRequired = declared !== undefined || candidate.billingKind === "subscription";
			if (deltaRequired) {
				const missingDelta: string[] = [];
				if (delta.window5hPp === null) missingDelta.push("window5hPp");
				if (delta.windowWeeklyPp === null) missingDelta.push("windowWeeklyPp");
				if (missingDelta.length > 0) {
					unknownFields.push(`quotaDelta.${accountKey}`);
					quotaDeltaUnknown.push(...missingDelta.map((m) => `${accountKey}.${m}`));
					const reason = `Quota delta for account "${accountKey}" is unknown (missing: ${missingDelta.join(", ")}); not treated as 0.`;
					// What it will take is not known, so a mandatory reserve cannot be promised.
					if (policy.failClosedOnUnknownQuota) violations.push({ code: "QUOTA_UNKNOWN_FAIL_CLOSED", detail: reason });
					else warnings.push(reason);
				} else {
					bindingQuotaDeltaSum += Math.max(delta.window5hPp!, delta.windowWeeklyPp!);
				}
			}
		}

		// Gate 4: Hard spending cap (strictly on meteredCostUsd, never mixing apiEquivalentUsd)
		const metered = candidate.economics.meteredCostUsd;
		const meteredRoute = candidate.billingKind === "low_cost_api" || candidate.billingKind === "premium_api";
		if (metered === null) {
			if (meteredRoute) {
				unknownFields.push("meteredCostUsd");
				const reason = `Metered route "${candidate.candidateId}" has unknown meteredCostUsd (never treated as 0).`;
				if (policy.maxMeteredSpendUsd !== null) {
					violations.push({
						code: "BUDGET_UNKNOWN_METERED_COST",
						detail: `Spend cap $${policy.maxMeteredSpendUsd.toFixed(4)} cannot be guaranteed: ${reason}`,
					});
				} else {
					warnings.push(reason);
				}
			} else if (candidate.billingKind === "subscription") {
				unknownFields.push("meteredCostUsd");
			}
		} else if (policy.maxMeteredSpendUsd !== null && metered > policy.maxMeteredSpendUsd) {
			violations.push({
				code: "BUDGET_METERED_EXCEEDED",
				detail: `Metered cost $${metered.toFixed(4)} exceeds hard cap $${policy.maxMeteredSpendUsd.toFixed(4)}.`,
			});
		}

		// Gate 5: Hard latency cap
		const latencyMs = candidate.economics.latencyMs;
		if (latencyMs === null) {
			unknownFields.push("latencyMs");
			if (policy.maxLatencyMs !== null) {
				violations.push({
					code: "LATENCY_UNKNOWN_FOR_CAP",
					detail: `Latency cap ${policy.maxLatencyMs}ms cannot be guaranteed: latencyMs is unknown.`,
				});
			}
		} else if (policy.maxLatencyMs !== null && latencyMs > policy.maxLatencyMs) {
			violations.push({
				code: "LATENCY_EXCEEDED",
				detail: `Expected latency ${latencyMs}ms exceeds cap ${policy.maxLatencyMs}ms.`,
			});
		}

		// Gate 6: Quality floor & honest small-sample reporting
		const { sampleSize, verifiedPasses, reworkRate } = candidate.quality;
		const confidenceGrade = classifyConfidenceGrade(sampleSize);
		const observedPassRate =
			sampleSize > 0 ? Math.round((verifiedPasses / sampleSize) * 1000) / 1000 : null;
		const wilsonLowerBound95 = computeWilsonLowerBound95(verifiedPasses, sampleSize);

		if (sampleSize === 0) {
			unknownFields.push("quality.passRate");
			if (!policy.allowUnobservedCandidates) {
				violations.push({
					code: "QUALITY_UNOBSERVED_FORBIDDEN",
					detail: "Candidate has n=0 verified samples and allowUnobservedCandidates=false.",
				});
			} else {
				warnings.push("Unobserved candidate (n=0); no empirical pass rate available.");
			}
		} else {
			if (confidenceGrade === "exploratory_low_n") {
				warnings.push(`Small sample (n=${sampleSize}, exploratory_low_n): pass estimate is not statistically confirmatory.`);
			}
			if (candidate.quality.fromSyntheticFixtures) {
				warnings.push("Quality evidence originates from synthetic fixtures, not production runs.");
			}
			// Compare Wilson lower bound when n >= 5; for exploratory n < 5 compare observed rate
			// while warning explicitly so small exploratory trials don't get falsely rejected purely by sample-size penalty
			// unless they actually have failures!
			const effectiveQualityCheck =
				sampleSize >= 5 ? wilsonLowerBound95! : observedPassRate!;
			if (effectiveQualityCheck < policy.minQualityBar) {
				violations.push({
					code: "QUALITY_BELOW_BAR",
					detail: `Quality metric ${effectiveQualityCheck} (n=${sampleSize}, grade=${confidenceGrade}) is below minQualityBar=${policy.minQualityBar}.`,
				});
			}
		}

		const effectiveApiEq = computeEffectiveApiEquivalentUsd(candidate.economics);
		if (effectiveApiEq === null && candidate.billingKind !== "none") {
			unknownFields.push("apiEquivalentUsd");
		}

		// Money basis: metered when known and > 0, else API equivalent (free zero only with preferFree).
		let baseMoney: number | null = null;
		let costBasis: EvaluatedCandidate["costBasis"] = "unknown";
		if (metered !== null && metered > 0) {
			baseMoney = metered;
			costBasis = "metered";
		} else if (policy.preferFree && metered === 0) {
			baseMoney = 0;
			costBasis = "free_zero";
		} else if (candidate.economics.apiEquivalentUsd !== null) {
			baseMoney = candidate.economics.apiEquivalentUsd;
			costBasis = "api_equivalent";
		}

		// The rework may come in money, as a rate that repeats that part of the work, or both ways: the larger one, once and never both.
		const reworkSaid = [candidate.economics.overhead.expectedReworkUsdEq, reworkRate !== null && baseMoney !== null ? round6(reworkRate * baseMoney) : null].filter((value): value is number => value !== null);
		const overhead: OverheadComponents = { ...candidate.economics.overhead, expectedReworkUsdEq: reworkSaid.length > 0 ? Math.max(...reworkSaid) : null };
		const overheadBreakdown = computeOverheadBreakdown(overhead);
		overheads.push(overhead);

		const rankedUnknownReasons: string[] = [];
		if (baseMoney === null) {
			const missing: string[] = [];
			if (metered === null) missing.push("meteredCostUsd");
			if (candidate.economics.apiEquivalentUsd === null) missing.push("apiEquivalentUsd");
			if (missing.length === 0) missing.push("cost");
			rankedUnknownReasons.push("cost");
			warnings.push(
				`Cost is unknown (missing: ${missing.join(", ")}); ranked after candidates with known cost.`,
			);
		}
		if (quotaDeltaUnknown.length > 0 && policy.weights.quotaShadowUsdPerPp !== 0) {
			rankedUnknownReasons.push("quotaDelta");
			warnings.push(
				`Weighted quota term is unknown (missing: quotaDelta.${quotaDeltaUnknown.join(", quotaDelta.")}); not treated as 0.`,
			);
		}
		if (latencyMs === null && policy.weights.latencyUsdPerSecond !== 0) {
			rankedUnknownReasons.push("latencyMs");
			warnings.push("Latency is unknown (missing: latencyMs); not treated as 0 and ranked after candidates with known latency.");
		}

		const eligible = violations.length === 0;
		let score: number | null = null;
		if (eligible && rankedUnknownReasons.length === 0) {
			const weightedBase =
				costBasis === "api_equivalent"
					? baseMoney! * policy.weights.apiEquivalentWeight
					: baseMoney!;
			const quotaTerm = bindingQuotaDeltaSum * policy.weights.quotaShadowUsdPerPp;
			const latencyTerm = (latencyMs! / 1000) * policy.weights.latencyUsdPerSecond;
			// Rework is counted once via overheadBreakdown.reworkUsdEq (never also inflating metered).
			score = round6(weightedBase + overheadBreakdown.totalUsdEq + quotaTerm + latencyTerm);
		}

		evaluated.push({
			candidateId: candidate.candidateId,
			routeClass: candidate.routeClass,
			mechanism: candidate.mechanism,
			label: candidate.label,
			eligible,
			violations,
			warnings,
			effectiveApiEquivalentUsd: effectiveApiEq,
			effectiveMeteredCostUsd: metered,
			score,
			costBasis,
			overheadBreakdown,
			qualityStats: {
				sampleSize,
				observedPassRate,
				wilsonLowerBound95,
				confidenceGrade,
				reworkRate,
			},
			unknownFields,
		});
	}

	// An overhead that one route declares and another does not know: the silent one is charged the worst declared, or saying nothing would win.
	const comparable = evaluated.flatMap((one, index) => (one.score === null ? [] : [{ overhead: overheads[index]!, one }]));
	for (const part of ["startupUsdEq", "sessionSwitchUsdEq", "cacheLossUsdEq", "toolSurfaceUsdEq", "classificationUsdEq", "blockingWaitUsdEq", "auditAndReviewUsdEq", "retriesUsdEq", "correctionsUsdEq", "expectedReworkUsdEq"] as const) {
		const applies = ({ overhead }: { overhead: OverheadComponents }): boolean => part !== "classificationUsdEq" || !overhead.coordinationIncludedInParentTelemetry;
		const worst = Math.max(0, ...comparable.filter(applies).map(({ overhead }) => overhead[part] ?? 0));
		// What the rest of the work costs is said to be missing even when nobody declares more than zero.
		if (worst === 0 && part !== "auditAndReviewUsdEq" && part !== "expectedReworkUsdEq" && part !== "classificationUsdEq") continue;
		for (const each of comparable) {
			if (!applies(each) || (each.overhead[part] !== null && each.overhead[part] !== undefined)) continue;
			each.one.score = round6(each.one.score! + worst);
			each.one.unknownFields.push(`overhead.${part}`);
			each.one.warnings.push(`Overhead ${part} is unknown; compared as the worst that another route declares ($${worst}), never as 0.`);
		}
	}

	const routeOrder: Record<string, number> = {
		R0_DIRECT_TOOL: 0,
		R1_SINGLE_EXECUTOR: 1,
		R2_COMPOSITE_DELEGATE: 2,
	};
	const inputIndex = new Map(evaluated.map((e, i) => [e.candidateId, i]));
	const eligibleOnes = evaluated
		.filter((e) => e.eligible)
		.sort((a, b) => {
			if (a.score !== null && b.score !== null) {
				if (a.score !== b.score) return a.score - b.score;
				// At the same price, the one that says what it costs.
				const silent = (e: EvaluatedCandidate): number => e.unknownFields.filter((field) => field.startsWith("overhead.")).length;
				if (silent(a) !== silent(b)) return silent(a) - silent(b);
				const byClass = (routeOrder[a.routeClass] ?? 9) - (routeOrder[b.routeClass] ?? 9);
				if (byClass !== 0) return byClass;
				return (inputIndex.get(a.candidateId) ?? 0) - (inputIndex.get(b.candidateId) ?? 0);
			}
			if (a.score !== null) return -1;
			if (b.score !== null) return 1;
			// Between unknowns keep a stable order.
			return (inputIndex.get(a.candidateId) ?? 0) - (inputIndex.get(b.candidateId) ?? 0);
		});

	const describeAlternative = (alt: EvaluatedCandidate, winner: EvaluatedCandidate | null): DecisionAlternative => {
		if (!alt.eligible) {
			return {
				candidateId: alt.candidateId,
				reason: `Denied: ${alt.violations.map((v) => `${v.code} (${v.detail})`).join("; ")}`,
			};
		}
		if (alt.score !== null && winner?.score != null) {
			return {
				candidateId: alt.candidateId,
				reason: `Eligible but scored ${alt.score} vs selected ${winner.score} (higher preference cost).`,
			};
		}
		if (alt.score !== null) {
			return { candidateId: alt.candidateId, reason: `Eligible with score ${alt.score}.` };
		}
		return {
			candidateId: alt.candidateId,
			reason: `Eligible but weighted data is unknown (${alt.unknownFields.join(", ") || "unknown"}); ranked after known-cost candidates.`,
		};
	};
	const bestRejected = (winner: EvaluatedCandidate | null): DecisionAlternative | null => {
		if (winner) {
			const nextEligible = eligibleOnes.find((e) => e.candidateId !== winner.candidateId);
			if (nextEligible) return describeAlternative(nextEligible, winner);
			const denied = evaluated
				.filter((e) => !e.eligible)
				.sort((a, b) => a.violations.length - b.violations.length)[0];
			return denied ? describeAlternative(denied, winner) : null;
		}
		const firstDenied = evaluated
			.filter((e) => !e.eligible)
			.sort((a, b) => a.violations.length - b.violations.length)[0];
		return firstDenied ? describeAlternative(firstDenied, null) : null;
	};
	const allUnknown = [...new Set(evaluated.flatMap((e) => e.unknownFields))].sort();

	if (eligibleOnes.length === 0) {
		const perCandidate = evaluated
			.map((e) => {
				if (e.eligible) return `${e.candidateId}: eligible`;
				const limits = e.violations.map((v) => `${v.code} (${v.detail})`).join("; ");
				return `${e.candidateId}: ${limits}`;
			})
			.join(" | ");
		const rationale =
			evaluated.length === 0
				? "Abstaining: no candidate routes were supplied."
				: `Abstaining: no candidate route met mandatory limits. ${perCandidate}`;
		return {
			policyVersion: policy.policyVersion,
			taskId: params.task.taskId,
			recommendedRoute: "R3_ABSTAIN",
			recommendedMechanism: "abstain",
			selectedCandidateId: null,
			rationale,
			alternatives: evaluated,
			warnings: [...globalWarnings, "No route satisfied all hard security, privacy, quota, budget, and quality constraints."],
			decisions: {
				delegateVsDirect: {
					choice: "abstain",
					reason: "No eligible route; cannot say delegating beats working directly.",
					bestRejectedAlternative: bestRejected(null),
					missingData: allUnknown,
				},
				target: {
					candidateId: null,
					reason: "No candidate met the mandatory limits.",
					bestRejectedAlternative: bestRejected(null),
					missingData: allUnknown,
				},
				audit: {
					recommended: false,
					obligation: false,
					reason: "Advice only, never an obligation: no route was selected, so no work needs audit advice yet.",
					bestRejectedAlternative: null,
					missingData: allUnknown,
				},
				abstain: {
					mustAbstain: true,
					reason: rationale,
					bestRejectedAlternative: bestRejected(null),
					missingData: allUnknown,
				},
			},
		};
	}

	const winner = eligibleOnes[0];
	const runnerUp = eligibleOnes[1];
	const runnerUpNote = runnerUp
		? ` Runner-up "${runnerUp.candidateId}" (${runnerUp.routeClass}) scored ${runnerUp.score ?? "N/D (unknown weighted data)"}.`
		: "";
	const winnerIsUnknown = winner.score === null;
	const winnerNote = winnerIsUnknown
		? ` Winner has unknown weighted data (${winner.unknownFields.join(", ") || "unknown"}); no known-cost eligible candidate existed.`
		: "";
	const winnerMissing = winner.unknownFields;
	// A quota that nobody could read was not passed: it is said, not counted among the gates.
	const quotaUnknown = winnerMissing.filter((field) => field === "effectiveAccount" || /^quota(Delta)?\./.test(field));
	const gates = quotaUnknown.length ? "privacy, security, budget, and quality gates" : "privacy, security, quota, budget, and quality gates";
	const quotaNote = quotaUnknown.length ? ` Its quota is NOT guaranteed: ${quotaUnknown.join(", ")} unknown, so it may have none left.` : "";

	const riskReasons: string[] = [];
	if (winner.routeClass === "R2_COMPOSITE_DELEGATE") riskReasons.push("delegated work");
	if (winner.qualityStats.sampleSize === 0) riskReasons.push("no quality samples (unobserved)");
	if (winner.qualityStats.observedPassRate !== null && winner.qualityStats.observedPassRate < 1) {
		riskReasons.push(`observed pass rate ${winner.qualityStats.observedPassRate}`);
	}
	if (winner.qualityStats.reworkRate !== null && winner.qualityStats.reworkRate > 0) {
		riskReasons.push(`rework rate ${winner.qualityStats.reworkRate}`);
	}
	if (["multi_module", "architecture", "large_impl"].includes(params.task.taskClass)) {
		riskReasons.push(`task class ${params.task.taskClass}`);
	}
	const auditRecommended = riskReasons.length > 0;
	const auditReason = auditRecommended
		? `Advice only, never an obligation: risk/evidence (${riskReasons.join("; ")}) makes an independent audit worth considering.`
		: "Advice only, never an obligation: task is small with clean verified evidence; an independent audit is not indicated by the available data.";
	const bestRejectedForWinner = bestRejected(winner);

	return {
		policyVersion: policy.policyVersion,
		taskId: params.task.taskId,
		recommendedRoute: winner.routeClass,
		recommendedMechanism: winner.mechanism,
		selectedCandidateId: winner.candidateId,
		rationale: `Selected "${winner.candidateId}" (${winner.routeClass} via ${winner.mechanism}) with preference score ${winner.score ?? "N/D"} after passing all hard ${gates}.${quotaNote}${runnerUpNote}${winnerNote}`,
		alternatives: evaluated,
		warnings: [...globalWarnings, ...winner.warnings],
		decisions: {
			delegateVsDirect: {
				choice: winner.routeClass === "R2_COMPOSITE_DELEGATE" ? "delegate" : "direct",
				reason:
					winner.routeClass === "R2_COMPOSITE_DELEGATE"
						? `Delegating via "${winner.candidateId}" scored best among eligible routes.`
						: `Working directly via "${winner.candidateId}" scored best among eligible routes.`,
				bestRejectedAlternative: bestRejectedForWinner,
				missingData: winnerMissing,
			},
			target: {
				candidateId: winner.candidateId,
				reason: `Selected "${winner.candidateId}" (${winner.label}) as the best eligible route.`,
				bestRejectedAlternative: bestRejectedForWinner,
				missingData: winnerMissing,
			},
			audit: {
				recommended: auditRecommended,
				obligation: false,
				reason: auditReason,
				bestRejectedAlternative: {
					candidateId: auditRecommended ? "skip_audit" : "independent_audit",
					reason: auditRecommended
						? "Skipping audit leaves the noted risk/evidence unverified."
						: "An audit would add review cost without a risk signal in the available data.",
				},
				missingData: winnerMissing,
			},
			abstain: {
				mustAbstain: false,
				reason: `An eligible route was found ("${winner.candidateId}"), so abstention is not required.`,
				bestRejectedAlternative: bestRejectedForWinner,
				missingData: winnerMissing,
			},
		},
	};
}

// ---------------------------------------------------------------------------
// 6. Persistent Experience Contract (Independent of Engram, Append-Only)
// ---------------------------------------------------------------------------

export interface CapabilityUsageTrace {
	enabledMcps: string[];
	usedMcps: string[];
	enabledSkills: string[];
	usedSkills: string[];
	enabledInstructions: string[];
	usedInstructions: string[];
	optionalAuditorsEnabled: string[];
	optionalAuditorsUsed: string[];
	/** Optional mediators (e.g. `idu_do`), proxies, and classifiers tracked for subtractive ablation. */
	enabledMediators?: string[];
	usedMediators?: string[];
	enabledClassifiers?: string[];
	usedClassifiers?: string[];
	enabledProxies?: string[];
	usedProxies?: string[];
	/** Capabilities delivered whose usage could not be observed (never treated as unused false negatives). */
	unverifiableMcps?: string[];
	unverifiableSkills?: string[];
	unverifiableInstructions?: string[];
	unverifiableAuditors?: string[];
	/** Mandatory controls active during this run; subtractive proposals may NEVER remove them. */
	mandatoryControls: string[];
}

export type ProcessTerminationStatus =
	| "completed"
	| "reactive_limit_abort"
	| "preventive_gate_blocked"
	| "nonzero_exit"
	| "abstained"
	| "not_applicable";

export type FunctionalQualityStatus =
	| "verified_pass"
	| "verified_fail"
	| "unverified"
	| "not_applicable";

export interface ExperienceOutcome {
	/** Strictly `null` when no verification executed; NEVER conflated with controller budget aborts. */
	verifiedPass: boolean | null;
	visiblePass: boolean | null;
	hiddenPass: boolean | null;
	defectsCount: number | null;
	reworkAttempts: number;
	delegationsCompleted: number;
	blockedAttempts: number;
	failureClass: string | null;
	/** Whether an independent or deterministic verifier actually ran for this episode. */
	verificationExecuted?: boolean;
	/** Decoupled process/execution termination state (separate from model functional quality). */
	processTermination?: ProcessTerminationStatus;
	/** Whether the turn's end-to-end mission completed (`false` on policy/budget abort, `null` if unverified). */
	missionCompleted?: boolean | null;
	/** Explicit cause when interrupted (e.g. `controller_reactive_limit:total_tokens`), never misattributed to model defect. */
	interruptionCause?: string | null;
	/** Decoupled functional quality classification independent of controller policy interrupts. */
	functionalQualityStatus?: FunctionalQualityStatus;
}

/**
 * Append-only post-verification evidence linked to an existing immutable ExperienceRecord.
 * Never overwrites or mutates the original ExperienceRecord.
 */
export interface ExperiencePostVerificationRecord {
	verificationRecordId: string;
	schemaVersion: 1;
	recordedAt: string;
	linkedExperienceId: string;
	taskId: string;
	experimentRunId: string | null;
	commitRef: string | null;
	verifierId: string;
	requireRegressionTest: boolean;
	passed: boolean;
	visiblePass: boolean;
	hiddenPass: boolean;
	regressionTestAdded: boolean;
	verifierTampered: boolean;
	verifierSha256Before: string;
	verifierSha256After: string;
	changedFiles: string[];
	unexpectedFiles: string[];
	notes: string[];
}

/**
 * Versioned, immutable, independent experience record.
 * Each execution gets its own unique `experienceId` so episodes NEVER collide
 * or overwrite each other via shared `topic_key`s.
 */
export type ExperienceProvenance =
	| "service_window_unpinned"
	| "revision_pinned"
	| "unclassified";

export interface ExperienceRecord {
	experienceId: string;
	schemaVersion: 1;
	recordedAt: string;
	/** Effective provenance classification; service-window records are descriptive only. */
	provenance?: ExperienceProvenance | null;
	sourceKind: ExperienceSourceKind;
	task: {
		taskId: string;
		taskClass: TaskClass;
		dataClass: DataClass;
		divisible: boolean;
		requiresWrite: boolean;
		/** Optional benchmark/task family identifier (e.g. `"v2-ledger-cycle"`) for stratified prediction audit. */
		taskFamily?: string | null;
	};
	configuration: {
		routeClass: RouteClass;
		mechanism: ExecutionMechanism;
		harness: string | null;
		cliVersion: string | null;
		model: string | null;
		billingKind: BillingKind;
		effectiveProvider: string | null;
		effectiveEndpoint: string | null;
		effectiveAccount: string | null;
		capsuleIsolation: CapsuleIsolationLevel | "not_applicable";
		configHash: string | null;
		policyVersion: string;
		/** Optional delivery modality (`"stock_s0"`, `"poda_resolve"`, `"poda_expose"`, etc.). */
		modality?: string | null;
		/** Optional deterministic resolver version used before executor launch. */
		resolverVersion?: string | null;
		/** Optional compact brief compressor version used before executor launch. */
		compressorVersion?: string | null;
		/** Optional backpack configuration fingerprint. */
		backpackFingerprint?: string | null;
		/** Optional session continuity state observed when launching this run. */
		sessionState?: "fresh" | "resumed" | "hot_switched" | "unknown" | null;
		/** Optional provider/model revision observed or declared (e.g. 1017, 1214, unknown); never auto-derived from API alias. */
		modelRevision?: string | null;
	};
	capabilities: CapabilityUsageTrace;
	consumption: EconomicBreakdown;
	outcome: ExperienceOutcome;
	evidence: {
		runId: string;
		experimentRunId?: string | null;
		commitRef: string | null;
		verifierRef?: string | null;
		diffLinesAdded: number | null;
		diffLinesRemoved: number | null;
		evidenceRefs: string[];
		limitations: string[];
	};
}

export function getExperienceStorePath(iduHome?: string): string {
	return join(iduHome ?? getIduHome(), "experience", "experiences.jsonl");
}

export function createExperienceRecord(
	input: Omit<ExperienceRecord, "experienceId" | "schemaVersion" | "recordedAt"> & {
		experienceId?: string;
		recordedAt?: string;
	},
): ExperienceRecord {
	return {
		...input,
		experienceId: input.experienceId ?? `exp-${randomUUID()}`,
		schemaVersion: 1,
		recordedAt: input.recordedAt ?? new Date().toISOString(),
	};
}

/**
 * Appends a single immutable ExperienceRecord to a local JSONL store.
 * Completely decoupled from Engram so worker/executor contexts stay stock.
 */
export function appendExperienceRecord(
	record: ExperienceRecord,
	storePath = getExperienceStorePath(),
): ExperienceRecord {
	mkdirSync(dirname(storePath), { recursive: true });
	appendFileSync(storePath, `${JSON.stringify(record)}\n`, "utf8");
	return record;
}

export function createExperiencePostVerificationRecord(
	input: Omit<ExperiencePostVerificationRecord, "verificationRecordId" | "schemaVersion" | "recordedAt"> & {
		verificationRecordId?: string;
		recordedAt?: string;
	},
): ExperiencePostVerificationRecord {
	return {
		...input,
		verificationRecordId: input.verificationRecordId ?? `ver-${randomUUID()}`,
		schemaVersion: 1,
		recordedAt: input.recordedAt ?? new Date().toISOString(),
	};
}

export function appendExperienceVerificationRecord(
	record: ExperiencePostVerificationRecord,
	storePath: string,
): ExperiencePostVerificationRecord {
	mkdirSync(dirname(storePath), { recursive: true });
	appendFileSync(storePath, `${JSON.stringify(record)}\n`, "utf8");
	return record;
}

export function readExperienceVerificationRecords(
	storePath: string,
): ExperiencePostVerificationRecord[] {
	if (!existsSync(storePath)) return [];
	const lines = readFileSync(storePath, "utf8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const out: ExperiencePostVerificationRecord[] = [];
	for (const line of lines) {
		try {
			const parsed = JSON.parse(line) as ExperiencePostVerificationRecord;
			if (parsed?.schemaVersion !== 1 || typeof parsed.verificationRecordId !== "string") continue;
			out.push(parsed);
		} catch {
			// Skip malformed lines without corrupting valid append-only history
		}
	}
	return out;
}

export function readExperienceRecords(
	storePath = getExperienceStorePath(),
	filter?: { sourceKind?: ExperienceSourceKind; taskClass?: TaskClass },
): ExperienceRecord[] {
	if (!existsSync(storePath)) return [];
	const lines = readFileSync(storePath, "utf8")
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	const out: ExperienceRecord[] = [];
	for (const line of lines) {
		try {
			const parsed = JSON.parse(line) as ExperienceRecord;
			if (parsed?.schemaVersion !== 1 || typeof parsed.experienceId !== "string") continue;
			if (filter?.sourceKind && parsed.sourceKind !== filter.sourceKind) continue;
			if (filter?.taskClass && parsed.task?.taskClass !== filter.taskClass) continue;
			out.push(parsed);
		} catch {
			// Skip malformed lines without corrupting valid history
		}
	}
	return out;
}

/**
 * Aggregates empirical quality evidence from prior ExperienceRecords without
 * mixing synthetic fixtures into real observations unless explicitly requested.
 */
export function summarizeExperienceForQuality(
	records: ExperienceRecord[],
	options: { includeSynthetic?: boolean } = {},
): QualityEvidence {
	const filtered = options.includeSynthetic
		? records
		: records.filter((r) => r.sourceKind !== "synthetic_fixture");
	let sampleSize = 0;
	let verifiedPasses = 0;
	let verifiedFailures = 0;
	let reworkRuns = 0;
	let defectSum = 0;
	let defectSamples = 0;

	for (const rec of filtered) {
		if (rec.outcome.verifiedPass === null) continue;
		sampleSize++;
		if (rec.outcome.verifiedPass) verifiedPasses++;
		else verifiedFailures++;
		if (rec.outcome.reworkAttempts > 0) reworkRuns++;
		if (rec.outcome.defectsCount !== null) {
			defectSum += rec.outcome.defectsCount;
			defectSamples++;
		}
	}

	return {
		sampleSize,
		verifiedPasses,
		verifiedFailures,
		reworkRate: sampleSize > 0 ? Math.round((reworkRuns / sampleSize) * 1000) / 1000 : null,
		meanDefects: defectSamples > 0 ? Math.round((defectSum / defectSamples) * 1000) / 1000 : null,
		fromSyntheticFixtures:
			filtered.length > 0 && filtered.every((r) => r.sourceKind === "synthetic_fixture"),
	};
}

// ---------------------------------------------------------------------------
// 7. Subtractive Self-Improvement Proposals (Read-Only, Never Auto-Edits Security)
// ---------------------------------------------------------------------------

export type SubtractiveComponentKind =
	| "mcp"
	| "skill"
	| "instruction"
	| "optional_auditor"
	| "mediator"
	| "classifier"
	| "proxy";

export interface SubtractiveProposal {
	componentKind: SubtractiveComponentKind;
	componentName: string;
	enabledCount: number;
	usedCount: number;
	unusedRate: number;
	sampleSize: number;
	confidenceGrade: ConfidenceGrade;
	/** Guaranteed invariant: mandatory controls are never targeted by subtractive ablation. */
	preservesMandatoryControls: true;
	/** Phase 2 guardrail: no autonomous editing of the security core or production config. */
	autoEditForbidden: true;
	rationale: string;
}

/**
 * Identifies optional capabilities (MCPs, skills, instructions, optional auditors)
 * that were enabled across recorded runs without being used, producing read-only
 * ablation proposals for human review / controlled experiments.
 *
 * Never targets any component listed in `mandatoryControls`.
 */
export function analyzeSubtractiveCandidates(
	records: ExperienceRecord[],
	options: { minEnabledCount?: number; maxUsedRate?: number } = {},
): SubtractiveProposal[] {
	const minEnabled = options.minEnabledCount ?? 1;
	const maxUsedRate = options.maxUsedRate ?? 0.1;

	const mandatorySet = new Set<string>();
	for (const rec of records) {
		for (const ctrl of rec.capabilities.mandatoryControls) {
			mandatorySet.add(ctrl.toLowerCase());
		}
	}

	const stats = new Map<string, { kind: SubtractiveComponentKind; name: string; enabled: number; used: number }>();
	const track = (
		kind: SubtractiveComponentKind,
		enabledList: string[],
		usedList: string[],
		unverifiableList: string[] = [],
	) => {
		const usedSet = new Set(usedList.map((s) => s.toLowerCase()));
		const unvSet = new Set(unverifiableList.map((s) => s.toLowerCase()));
		for (const raw of enabledList) {
			const name = raw.trim();
			if (!name) continue;
			const lower = name.toLowerCase();
			if (mandatorySet.has(lower)) continue;
			// Non-observable capabilities (where neither usage nor non-usage could be observed)
			// must NEVER feed false-negative ablation candidates unless proven used!
			if (!usedSet.has(lower) && unvSet.has(lower)) continue;
			const key = `${kind}:${lower}`;
			const cur = stats.get(key) ?? { kind, name, enabled: 0, used: 0 };
			cur.enabled += 1;
			if (usedSet.has(lower)) cur.used += 1;
			stats.set(key, cur);
		}
	};

	for (const rec of records) {
		track("mcp", rec.capabilities.enabledMcps, rec.capabilities.usedMcps, rec.capabilities.unverifiableMcps ?? []);
		track("skill", rec.capabilities.enabledSkills, rec.capabilities.usedSkills, rec.capabilities.unverifiableSkills ?? []);
		track(
			"instruction",
			rec.capabilities.enabledInstructions,
			rec.capabilities.usedInstructions,
			rec.capabilities.unverifiableInstructions ?? [],
		);
		track(
			"optional_auditor",
			rec.capabilities.optionalAuditorsEnabled,
			rec.capabilities.optionalAuditorsUsed,
			rec.capabilities.unverifiableAuditors ?? [],
		);
		track("mediator", rec.capabilities.enabledMediators ?? [], rec.capabilities.usedMediators ?? []);
		track("classifier", rec.capabilities.enabledClassifiers ?? [], rec.capabilities.usedClassifiers ?? []);
		track("proxy", rec.capabilities.enabledProxies ?? [], rec.capabilities.usedProxies ?? []);
	}

	const proposals: SubtractiveProposal[] = [];
	for (const entry of stats.values()) {
		if (entry.enabled < minEnabled) continue;
		const usedRate = entry.used / entry.enabled;
		if (usedRate > maxUsedRate) continue;
		const unusedRate = Math.round((1 - usedRate) * 1000) / 1000;
		proposals.push({
			componentKind: entry.kind,
			componentName: entry.name,
			enabledCount: entry.enabled,
			usedCount: entry.used,
			unusedRate,
			sampleSize: entry.enabled,
			confidenceGrade: classifyConfidenceGrade(entry.enabled),
			preservesMandatoryControls: true,
			autoEditForbidden: true,
			rationale: `Optional ${entry.kind} "${entry.name}" was enabled in ${entry.enabled} run(s) and used in ${entry.used} (unused rate ${(unusedRate * 100).toFixed(1)}%). Candidate for controlled ablation experiment without removing mandatory controls.`,
		});
	}

	return proposals.sort((a, b) => b.enabledCount - a.enabledCount || a.componentName.localeCompare(b.componentName));
}

// ---------------------------------------------------------------------------
// 8. Provider-Aware Cache Switch Economics & Adaptive Bypass (Phase 3A.4)
// ---------------------------------------------------------------------------

/**
 * Explicit cache-write tariff semantics per provider so we NEVER double-count
 * base input + cache write on providers where cacheWrite is a replacement rate
 * (e.g. Anthropic's 1.25x/2x replacement rate vs additive surcharge models).
 * Adapted from TheoOliveira/pi-jev (MIT) without assuming universality.
 */
export type CacheWritePricingMode =
	| "replacement_rate"
	| "additive_surcharge"
	| "included_in_input"
	| "unknown";

export interface ProviderCachePricing {
	provider: string;
	model: string;
	inputUsdPerMTok: number | null;
	cacheReadUsdPerMTok: number | null;
	cacheWriteUsdPerMTok: number | null;
	cacheWriteMode: CacheWritePricingMode;
	/** True when changing thinking/effort level invalidates prompt cache (e.g. Anthropic budget_tokens). */
	effortChangeInvalidatesCache: boolean | "unknown";
	pricingVerifiedAt: string | null;
}

export interface CacheSwitchEconomicsInput {
	prefixTokens: number | null;
	currentPricing: ProviderCachePricing;
	targetPricing: ProviderCachePricing;
	startupUsdEq?: number | null;
	sessionSwitchUsdEq?: number | null;
	contextRebuildUsdEq?: number | null;
	classificationUsdEq?: number | null;
	expectedReworkDeltaUsdEq?: number | null;
	/** Configurable confidence curve parameters (minConf..maxConf scaled by marginUsd / scaleUsd). */
	confidenceCurve?: {
		minConfidence: number;
		maxConfidence: number;
		scaleUsd: number;
	};
}

export interface CacheSwitchEconomicsResult {
	stayPrefixCostUsdEq: number | null;
	switchPrefixCostUsdEq: number | null;
	cacheLossUsdEq: number | null;
	totalSwitchMarginUsdEq: number | null;
	requiredConfidence: number | null;
	effortChangePreservesCache: boolean | "unknown";
	unknownFields: string[];
}

function computePrefixWriteUsd(tokens: number, pricing: ProviderCachePricing): number | null {
	switch (pricing.cacheWriteMode) {
		case "replacement_rate":
			if (pricing.cacheWriteUsdPerMTok === null) return null;
			return (tokens / 1_000_000) * pricing.cacheWriteUsdPerMTok;
		case "additive_surcharge":
			if (pricing.inputUsdPerMTok === null || pricing.cacheWriteUsdPerMTok === null) return null;
			return (tokens / 1_000_000) * (pricing.inputUsdPerMTok + pricing.cacheWriteUsdPerMTok);
		case "included_in_input":
			if (pricing.inputUsdPerMTok === null) return null;
			return (tokens / 1_000_000) * pricing.inputUsdPerMTok;
		case "unknown":
		default:
			return null;
	}
}

export function computeCacheSwitchEconomics(
	input: CacheSwitchEconomicsInput,
): CacheSwitchEconomicsResult {
	const unknownFields: string[] = [];
	const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

	const effortChangePreservesCache: boolean | "unknown" =
		input.currentPricing.effortChangeInvalidatesCache === "unknown"
			? "unknown"
			: !input.currentPricing.effortChangeInvalidatesCache;

	if (input.prefixTokens === null) {
		unknownFields.push("prefixTokens");
	}
	if (input.currentPricing.cacheReadUsdPerMTok === null) {
		unknownFields.push("currentPricing.cacheReadUsdPerMTok");
	}
	if (input.targetPricing.cacheWriteMode === "unknown") {
		unknownFields.push("targetPricing.cacheWriteMode");
	}

	const stayPrefixCostUsdEq =
		input.prefixTokens !== null && input.currentPricing.cacheReadUsdPerMTok !== null
			? round6((input.prefixTokens / 1_000_000) * input.currentPricing.cacheReadUsdPerMTok)
			: null;

	const rawSwitchPrefix =
		input.prefixTokens !== null ? computePrefixWriteUsd(input.prefixTokens, input.targetPricing) : null;
	const switchPrefixCostUsdEq = rawSwitchPrefix !== null ? round6(rawSwitchPrefix) : null;
	if (input.prefixTokens !== null && switchPrefixCostUsdEq === null) {
		unknownFields.push("targetPricing.cacheWriteTariff");
	}

	const cacheLossUsdEq =
		stayPrefixCostUsdEq !== null && switchPrefixCostUsdEq !== null
			? round6(Math.max(0, switchPrefixCostUsdEq - stayPrefixCostUsdEq))
			: null;

	// Track explicit extra switching costs without treating null as 0.
	const extraEntries: Array<[string, number | null | undefined]> = [
		["startupUsdEq", input.startupUsdEq],
		["sessionSwitchUsdEq", input.sessionSwitchUsdEq],
		["contextRebuildUsdEq", input.contextRebuildUsdEq],
		["classificationUsdEq", input.classificationUsdEq],
		["expectedReworkDeltaUsdEq", input.expectedReworkDeltaUsdEq],
	];
	let extraSum = 0;
	let hasUnknownExtra = false;
	for (const [name, val] of extraEntries) {
		if (val === undefined) continue;
		if (val === null) {
			hasUnknownExtra = true;
			unknownFields.push(name);
		} else {
			extraSum += val;
		}
	}

	const totalSwitchMarginUsdEq =
		cacheLossUsdEq !== null && !hasUnknownExtra
			? round6(Math.max(0, cacheLossUsdEq + extraSum))
			: null;

	const curve = input.confidenceCurve ?? {
		minConfidence: 0.65,
		maxConfidence: 0.95,
		scaleUsd: 0.05,
	};
	const requiredConfidence =
		totalSwitchMarginUsdEq !== null && curve.scaleUsd > 0
			? Math.round(
					(curve.minConfidence +
						(curve.maxConfidence - curve.minConfidence) *
							(1 - Math.exp(-totalSwitchMarginUsdEq / curve.scaleUsd))) *
						10_000,
				) / 10_000
			: null;

	return {
		stayPrefixCostUsdEq,
		switchPrefixCostUsdEq,
		cacheLossUsdEq,
		totalSwitchMarginUsdEq,
		requiredConfidence,
		effortChangePreservesCache,
		unknownFields: [...new Set(unknownFields)],
	};
}

export interface AdaptiveBypassInput {
	/** Real serialized schema tokens for direct Stock exposure (`null` if unknown). */
	directSchemaTokens: number | null;
	/** Fixed per-turn tokens of the `idu_do` / proxy facade (`null` if unknown). */
	mediatedFacadeTokens: number | null;
	/** On-demand schema/signature tokens retrieved during the task (`null` if unknown). */
	mediatedRetrievedTokens: number | null;
	expectedTurns: number | null;
	expectedDiscoveryTurns: number | null;
	/** Expected prefix cache hit fraction in [0, 1] after turn 1 (`null` if unknown). */
	expectedCacheHitRate: number | null;
	pricing: ProviderCachePricing | null;
	classificationCostUsdEq: number | null;
	classificationLatencyMs: number | null;
	/** Net startup/lazy-spawn cost delta (`mediated - direct`, negative when lazy spawn saves). */
	startupDeltaUsdEq: number | null;
	directReworkRate: number | null;
	mediatedReworkRate: number | null;
	reworkUnitCostUsdEq: number | null;
	/** True when host client already defers tools natively (double-search risk). */
	clientDefersToolsNatively: boolean;
	/** True when `idu_do` is explicitly configured as always-loaded (`alwaysLoad` / `idu_do_only`). */
	mediatorAlwaysLoaded?: boolean;
	contextWindowTokens: number | null;
	/** Safe fraction of context window usable by static tool schemas (default: 0.25). */
	maxSchemaContextFraction?: number;
	latencyUsdPerSecond?: number;
}

export interface AdaptiveBypassDecision {
	recommendedMediation: "none" | "idu_do";
	evidenceStatus: "computed" | "context_limit_forced" | "insufficient_evidence";
	directExpectedUsdEq: number | null;
	mediatedExpectedUsdEq: number | null;
	/** Positive when `idu_do` is expected to save cost over direct exposure. */
	netSavingsUsdEq: number | null;
	doubleSearchRisk: boolean;
	unknownFields: string[];
	rationale: string;
}

/**
 * Adaptive, threshold-free bypass evaluator for PODA and IDU-PI.
 * NEVER uses a hardcoded tool-count threshold (such as 30-45 tools); instead
 * models real serialized schema tokens, cache pricing semantics, turn count,
 * discovery turns, classification overhead, latency, and rework rates.
 */
export function evaluateAdaptiveBypass(input: AdaptiveBypassInput): AdaptiveBypassDecision {
	const unknownFields: string[] = [];
	const doubleSearchRisk = input.clientDefersToolsNatively && !input.mediatorAlwaysLoaded;
	const maxFrac = input.maxSchemaContextFraction ?? 0.25;
	const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;

	// 1. Hard context-window ceiling check when both values are known.
	if (
		input.directSchemaTokens !== null &&
		input.contextWindowTokens !== null &&
		input.directSchemaTokens > input.contextWindowTokens * maxFrac
	) {
		return {
			recommendedMediation: "idu_do",
			evidenceStatus: "context_limit_forced",
			directExpectedUsdEq: null,
			mediatedExpectedUsdEq: null,
			netSavingsUsdEq: null,
			doubleSearchRisk,
			unknownFields,
			rationale: `Direct schema footprint (${input.directSchemaTokens} tokens) exceeds ${(maxFrac * 100).toFixed(0)}% of context window (${input.contextWindowTokens}); mediation via idu_do or capsule pruning is required.`,
		};
	}

	const requiredNumerics: Array<[string, number | null]> = [
		["directSchemaTokens", input.directSchemaTokens],
		["mediatedFacadeTokens", input.mediatedFacadeTokens],
		["mediatedRetrievedTokens", input.mediatedRetrievedTokens],
		["expectedTurns", input.expectedTurns],
		["expectedDiscoveryTurns", input.expectedDiscoveryTurns],
		["expectedCacheHitRate", input.expectedCacheHitRate],
		["classificationCostUsdEq", input.classificationCostUsdEq],
		["startupDeltaUsdEq", input.startupDeltaUsdEq],
	];
	for (const [field, val] of requiredNumerics) {
		if (val === null) unknownFields.push(field);
	}
	if (!input.pricing) {
		unknownFields.push("pricing");
	} else {
		if (input.pricing.inputUsdPerMTok === null) unknownFields.push("pricing.inputUsdPerMTok");
		if (input.pricing.cacheReadUsdPerMTok === null) unknownFields.push("pricing.cacheReadUsdPerMTok");
		if (input.pricing.cacheWriteMode === "unknown") unknownFields.push("pricing.cacheWriteMode");
	}

	if (unknownFields.length > 0) {
		return {
			recommendedMediation: "none",
			evidenceStatus: "insufficient_evidence",
			directExpectedUsdEq: null,
			mediatedExpectedUsdEq: null,
			netSavingsUsdEq: null,
			doubleSearchRisk,
			unknownFields: [...new Set(unknownFields)],
			rationale: `Insufficient economic inputs (${unknownFields.join(", ")}); defaulting conservatively to subtractive bypass (none / Stock S0-S1) without fabricating unknown costs as zero.`,
		};
	}

	const pricing = input.pricing!;
	const turns = Math.max(1, input.expectedTurns!);
	const discoveryTurns = Math.max(0, input.expectedDiscoveryTurns!) + (doubleSearchRisk ? 1 : 0);
	const hitRate = Math.min(1, Math.max(0, input.expectedCacheHitRate!));
	const inputRate = pricing.inputUsdPerMTok!;
	const cacheReadRate = pricing.cacheReadUsdPerMTok!;

	const surfaceCostOverTurns = (tokens: number, totalTurns: number): number | null => {
		const turn1 = computePrefixWriteUsd(tokens, pricing);
		if (turn1 === null) return null;
		const followUpTurns = Math.max(0, totalTurns - 1);
		const perFollowUp =
			(tokens / 1_000_000) * (hitRate * cacheReadRate + (1 - hitRate) * inputRate);
		return turn1 + followUpTurns * perFollowUp;
	};

	const directSurface = surfaceCostOverTurns(input.directSchemaTokens!, turns);
	const mediatedSurface = surfaceCostOverTurns(
		input.mediatedFacadeTokens!,
		turns + discoveryTurns,
	);
	if (directSurface === null || mediatedSurface === null) {
		return {
			recommendedMediation: "none",
			evidenceStatus: "insufficient_evidence",
			directExpectedUsdEq: null,
			mediatedExpectedUsdEq: null,
			netSavingsUsdEq: null,
			doubleSearchRisk,
			unknownFields: ["pricing.cacheWriteTariff"],
			rationale: "Target provider cache-write tariff is unknown; defaulting to bypass (none).",
		};
	}

	// Retrieved on-demand schema tokens are injected after discovery (charged at input rate).
	const retrievedCost = (input.mediatedRetrievedTokens! / 1_000_000) * inputRate;
	const latencyWeight = input.latencyUsdPerSecond ?? DEFAULT_ADVISOR_POLICY.weights.latencyUsdPerSecond;
	const classificationLatencyPenalty =
		input.classificationLatencyMs !== null
			? (input.classificationLatencyMs / 1000) * latencyWeight
			: 0;

	const reworkUnit = input.reworkUnitCostUsdEq ?? 0;
	const directRework =
		input.directReworkRate !== null && input.reworkUnitCostUsdEq !== null
			? input.directReworkRate * reworkUnit
			: 0;
	const mediatedRework =
		input.mediatedReworkRate !== null && input.reworkUnitCostUsdEq !== null
			? input.mediatedReworkRate * reworkUnit
			: 0;

	const directExpectedUsdEq = round6(directSurface + directRework);
	const mediatedExpectedUsdEq = round6(
		mediatedSurface +
			retrievedCost +
			input.classificationCostUsdEq! +
			classificationLatencyPenalty +
			input.startupDeltaUsdEq! +
			mediatedRework,
	);
	const netSavingsUsdEq = round6(directExpectedUsdEq - mediatedExpectedUsdEq);

	const recommendedMediation: "none" | "idu_do" =
		mediatedExpectedUsdEq < directExpectedUsdEq ? "idu_do" : "none";

	return {
		recommendedMediation,
		evidenceStatus: "computed",
		directExpectedUsdEq,
		mediatedExpectedUsdEq,
		netSavingsUsdEq,
		doubleSearchRisk,
		unknownFields: [],
		rationale:
			recommendedMediation === "idu_do"
				? `idu_do expected cost ($${mediatedExpectedUsdEq}) beats direct exposure ($${directExpectedUsdEq}) by $${netSavingsUsdEq} across ${turns} turn(s) (discovery=${discoveryTurns}, cacheHit=${(hitRate * 100).toFixed(0)}%).`
				: `Bypassing idu_do/proxy (Stock direct $${directExpectedUsdEq} <= mediated $${mediatedExpectedUsdEq}) saves $${Math.abs(netSavingsUsdEq)} across ${turns} turn(s)${doubleSearchRisk ? " and avoids native client double-search overhead" : ""}.`,
	};
}
