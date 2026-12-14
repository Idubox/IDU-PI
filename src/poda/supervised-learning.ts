/**
 * PODA P04.1 — Offline Supervised Upward & Downward Learning Engine
 *
 * Strictly offline (US$0.00, 0 model inferences, 0 experimental quota consumed):
 *  1. Normalizes & partitions experience memory across T01, T02, T02b, P01, P02, and P03,
 *     quarantining compromised lab/observability runs and simulated fixtures from real causal claims.
 *  2. Predicts outcomes/consumption/provider availability ONLY when evidence is sufficient,
 *     preserving `null` when unknown and never dressing descriptive min/max ranges as calibrated PIs.
 *  3. Evaluates multi-provider / multi-harness / multi-model candidates across a 5-stage funnel
 *     (`discovered` -> `available` -> `verified` -> `authorized` -> `compatible`) over free tiers,
 *     sunk subscriptions (`CommandCode`, `Codex`, `OpenCode Go`, `Antigravity`, `Claude`), cheap APIs,
 *     and local models without conflating shared commercial names or switching axes.
 *  4. Emits read-only supervised proposals across backpacks, modalities (`OMIT`/`EXPOSE`/`RESOLVE`/`SPECIALIZE`),
 *     routes (`R0`–`R3`), models/effort, methodologies (`SDD`/`ODD`/`RDD`/direct), and audit/coordination,
 *     strictly protecting mandatory controls and low-frequency capabilities.
 *  5. Runs chronological zero-future-leakage offline replay against fixed baselines without ever
 *     presenting unobserved counterfactuals as observed empirical outcomes.
 */
import { classifyModelDataPolicy, isPolicyAllowed, type ModelDataPolicy } from "../data-tiers.js";
import type { EpistemicStatus } from "../offline-replay.js";
import { buildHistoricalExperimentalRecords } from "../offline-replay.js";
import type { BillingModel, DiscoveredModelCandidate, ProviderAuthSummary } from "../optimizer/types.js";
import { lookupModelPrice } from "../optimizer/plan-economics.js";
import {
	analyzeSubtractiveCandidates,
	classifyConfidenceGrade,
	computeWilsonLowerBound95,
	type BillingKind,
	type ConfidenceGrade,
	type DataClass,
	type ExperienceRecord,
	type RouteClass,
	type TaskClass,
} from "../routing-advisor.js";
import type { CapsuleIsolationLevel, DataTier, QuotaSnapshot, ReasoningEffort } from "../types.js";
import type { DeliveryModality } from "./backpack-planner.js";
import {
	verifyHistoricalEvidenceCorrectionIntegrity,
	verifyTelemetryCorrectionIntegrity,
	type HistoricalEvidenceCorrectionRecord,
	type TelemetryCorrectionRecord,
} from "./prediction-circuit.js";

// ---------------------------------------------------------------------------
// 1. Normalized Experience Memory & Failure Attribution
// ---------------------------------------------------------------------------

export type NormalizedEvidenceBucket =
	| "observed_clean"
	| "corrected_observed"
	| "compromised_excluded_from_causal"
	| "incomplete_or_unknown"
	| "simulated_or_synthetic"
	| "counterfactual_unobserved";

export type FailureAttributionKind =
	| "none"
	| "model"
	| "tool_or_resolver"
	| "controller"
	| "provider_availability"
	| "budget_or_quota"
	| "verifier_or_spec";

export type MethodologyKind = "SDD" | "ODD" | "RDD" | "direct_execution";

export interface NormalizedExperienceEntry {
	readonly record: ExperienceRecord;
	readonly bucket: NormalizedEvidenceBucket;
	readonly canonicalModel: string;
	readonly provider: string;
	readonly harness: string;
	readonly failureAttribution: FailureAttributionKind;
	readonly providerRateLimited429: boolean;
	readonly causalEligible: boolean;
	readonly telemetryAdjusted: boolean;
	readonly effectiveNewTokens: number | null;
	readonly effectiveGrossTokens: number | null;
	readonly effectiveLatencyMs: number | null;
	readonly activeCorrections: readonly HistoricalEvidenceCorrectionRecord[];
	readonly appliedTelemetryCorrections: readonly TelemetryCorrectionRecord[];
	readonly exclusionReasons: readonly string[];
}

export interface SupervisedExperienceCorpus {
	readonly normalizedEntries: readonly NormalizedExperienceEntry[];
	readonly countsByBucket: Record<NormalizedEvidenceBucket, number>;
	readonly countsByAttribution: Record<FailureAttributionKind, number>;
	readonly ignoredCorruptedCorrections: number;
}

export function normalizeCanonicalModelName(model: string | null | undefined, provider?: string | null): string {
	if (!model || !model.trim()) return "unknown";
	let norm = model.trim().toLowerCase().replace(/^custom_provider:/, "");
	const slash = norm.indexOf("/");
	if (slash > 0) {
		const prefix = norm.slice(0, slash);
		if (
			(provider && prefix === provider.toLowerCase()) ||
			["opencode", "opencode-go", "openrouter", "commandcode", "command-code", "nan", "alibaba", "openai", "openai-codex", "anthropic"].includes(prefix)
		) {
			norm = norm.slice(slash + 1);
		}
	}
	const lastSlash = norm.indexOf("/");
	if (lastSlash > 0 && /^(deepseek|xiaomi|tencent|qwen|moonshotai|minimaxai|google|anthropic|openai|meta)$/.test(norm.slice(0, lastSlash))) {
		norm = norm.slice(lastSlash + 1);
	}
	return norm.replace(/-free$/, "").replace(/:tee$/, "");
}

function classifyRecordAttribution(
	rec: ExperienceRecord,
	corrections: readonly HistoricalEvidenceCorrectionRecord[],
): { attribution: FailureAttributionKind; rateLimited429: boolean } {
	const has429 = corrections.some((c) => c.findings.some((f) => f.category === "provider_rate_limit_http_429"));
	const hasSpecAmbiguity = corrections.some((c) => c.findings.some((f) => f.category === "prompt_verifier_ambiguity"));
	const hasControllerLeakOrBlindspot = corrections.some((c) =>
		c.findings.some(
			(f) => f.category === "workspace_instruction_leak" || f.category === "execute_code_mode_telemetry_blindspot",
		),
	);
	const failClass = (rec.outcome.failureClass ?? "").toLowerCase();
	const interCause = (rec.outcome.interruptionCause ?? "").toLowerCase();

	if (has429 || /429|freeusagelimit|rate.?limit/.test(failClass) || /429|freeusagelimit|rate.?limit/.test(interCause)) {
		return { attribution: "provider_availability", rateLimited429: true };
	}
	if (
		rec.outcome.processTermination === "reactive_limit_abort" ||
		rec.outcome.processTermination === "preventive_gate_blocked" ||
		/budget|quota|reactive_limit|unknown_quota/.test(failClass) ||
		/budget|quota/.test(interCause)
	) {
		return { attribution: "budget_or_quota", rateLimited429: false };
	}
	if (hasSpecAmbiguity) {
		return { attribution: "verifier_or_spec", rateLimited429: false };
	}
	if (hasControllerLeakOrBlindspot || /capsule|sandbox|eperm|infra/.test(failClass)) {
		return { attribution: "controller", rateLimited429: false };
	}
	if (/tool|resolver|codegraph|unknown_tool/.test(failClass)) {
		return { attribution: "tool_or_resolver", rateLimited429: false };
	}
	if (rec.outcome.verifiedPass === false || /model|defect|nonzero_exit/.test(failClass)) {
		return { attribution: "model", rateLimited429: false };
	}
	return { attribution: "none", rateLimited429: false };
}

/**
 * Ingests historical T01/T02/T02b records plus P01/P02/P03 runs, validating append-only
 * correction integrity and cleanly separating real evidence from simulated, compromised,
 * incomplete, and counterfactual traces.
 */
export function buildSupervisedExperienceCorpus(params: {
	experiences?: readonly ExperienceRecord[];
	includeHistoricalT01ToT02b?: boolean;
	telemetryCorrections?: readonly TelemetryCorrectionRecord[];
	historicalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
} = {}): SupervisedExperienceCorpus {
	const rawExperiences = [
		...(params.includeHistoricalT01ToT02b !== false ? buildHistoricalExperimentalRecords() : []),
		...(params.experiences ?? []),
	];
	// Deduplicate by experienceId without losing distinct records
	const byId = new Map<string, ExperienceRecord>();
	for (const rec of rawExperiences) {
		if (!byId.has(rec.experienceId)) {
			byId.set(rec.experienceId, rec);
		}
	}

	let ignoredCorruptedCorrections = 0;
	const validTelCorr = new Map<string, TelemetryCorrectionRecord[]>();
	for (const tc of params.telemetryCorrections ?? []) {
		if (!verifyTelemetryCorrectionIntegrity(tc)) {
			ignoredCorruptedCorrections += 1;
			continue;
		}
		for (const eid of tc.targetExperienceIds) {
			const list = validTelCorr.get(eid) ?? [];
			list.push(tc);
			validTelCorr.set(eid, list);
		}
	}

	const validHistCorr = new Map<string, HistoricalEvidenceCorrectionRecord[]>();
	for (const hc of params.historicalCorrections ?? []) {
		if (!verifyHistoricalEvidenceCorrectionIntegrity(hc)) {
			ignoredCorruptedCorrections += 1;
			continue;
		}
		for (const eid of hc.targetExperienceIds) {
			const list = validHistCorr.get(eid) ?? [];
			list.push(hc);
			validHistCorr.set(eid, list);
		}
	}

	const countsByBucket: Record<NormalizedEvidenceBucket, number> = {
		observed_clean: 0,
		corrected_observed: 0,
		compromised_excluded_from_causal: 0,
		incomplete_or_unknown: 0,
		simulated_or_synthetic: 0,
		counterfactual_unobserved: 0,
	};
	const countsByAttribution: Record<FailureAttributionKind, number> = {
		none: 0,
		model: 0,
		tool_or_resolver: 0,
		controller: 0,
		provider_availability: 0,
		budget_or_quota: 0,
		verifier_or_spec: 0,
	};

	const normalizedEntries: NormalizedExperienceEntry[] = [];
	for (const rec of byId.values()) {
		const telCorrs = validTelCorr.get(rec.experienceId) ?? [];
		const histCorrs = validHistCorr.get(rec.experienceId) ?? [];
		const provider = (rec.configuration.effectiveProvider ?? rec.configuration.harness ?? "unknown").toLowerCase();
		const harness = (rec.configuration.harness ?? "none").toLowerCase();
		const canonicalModel = normalizeCanonicalModelName(rec.configuration.model, provider);
		const { attribution, rateLimited429 } = classifyRecordAttribution(rec, histCorrs);

		let effNew = rec.consumption.tokens?.newTokens ?? null;
		let effGross = rec.consumption.tokens?.grossTokens ?? null;
		const effLat = rec.consumption.latencyMs ?? null;
		for (const tc of telCorrs) {
			if (tc.targetExperienceIds.length === 1) {
				if (typeof tc.correctedValues?.cumulativeNewTokens === "number") {
					effNew = tc.correctedValues.cumulativeNewTokens;
				}
				if (typeof tc.correctedValues?.cumulativeGrossTokens === "number") {
					effGross = tc.correctedValues.cumulativeGrossTokens;
				}
			} else {
				const idx = tc.targetExperienceIds.indexOf(rec.experienceId);
				const bd = idx >= 0 ? tc.correctedValues?.turnBreakdowns?.[idx] : undefined;
				if (bd) {
					effNew = bd.incrementalNewTokens;
					effGross = bd.incrementalGrossTokens;
				}
			}
		}

		const exclusionReasons: string[] = [];
		const isSimulated = rec.sourceKind === "synthetic_fixture";
		const hasLabCausalCompromise = histCorrs.some(
			(h) =>
				h.causalInterpretationCompromised &&
				h.findings.some(
					(f) =>
						f.category === "prompt_verifier_ambiguity" ||
						f.category === "execute_code_mode_telemetry_blindspot" ||
						f.category === "workspace_instruction_leak",
				),
		);
		const isIncompleteOrUnknown =
			rec.outcome.verifiedPass === null ||
			rec.outcome.processTermination === "reactive_limit_abort" ||
			rec.outcome.processTermination === "preventive_gate_blocked" ||
			rateLimited429;

		let bucket: NormalizedEvidenceBucket;
		if (isSimulated) {
			bucket = "simulated_or_synthetic";
			exclusionReasons.push("Synthetic fixture excluded from real empirical model estimation.");
		} else if (hasLabCausalCompromise) {
			bucket = "compromised_excluded_from_causal";
			exclusionReasons.push(
				"Excluded from causal/ablation claims due to verified lab/observability defect in HistoricalEvidenceCorrectionRecord.",
			);
		} else if (isIncompleteOrUnknown) {
			bucket = "incomplete_or_unknown";
			exclusionReasons.push(
				rateLimited429
					? "Provider HTTP 429 rate-limit separated as availability evidence, not model quality pass/fail."
					: "Incomplete verification or controller interruption kept separate from verified pass/fail.",
			);
		} else if (telCorrs.length > 0 || histCorrs.length > 0) {
			bucket = "corrected_observed";
		} else {
			bucket = "observed_clean";
		}

		const causalEligible = bucket === "observed_clean" || bucket === "corrected_observed";
		countsByBucket[bucket] += 1;
		countsByAttribution[attribution] += 1;

		normalizedEntries.push({
			record: rec,
			bucket,
			canonicalModel,
			provider,
			harness,
			failureAttribution: attribution,
			providerRateLimited429: rateLimited429,
			causalEligible,
			telemetryAdjusted: telCorrs.length > 0,
			effectiveNewTokens: effNew,
			effectiveGrossTokens: effGross,
			effectiveLatencyMs: effLat,
			activeCorrections: histCorrs,
			appliedTelemetryCorrections: telCorrs,
			exclusionReasons,
		});
	}

	normalizedEntries.sort((a, b) => a.record.recordedAt.localeCompare(b.record.recordedAt));
	return {
		normalizedEntries,
		countsByBucket,
		countsByAttribution,
		ignoredCorruptedCorrections,
	};
}

// ---------------------------------------------------------------------------
// 2. Deterministic Explainable Predictor (unknown !== 0, zero fake PIs)
// ---------------------------------------------------------------------------

export interface PredictiveRangeSummary {
	readonly sampleSize: number;
	readonly median: number;
	readonly min: number;
	readonly max: number;
	readonly semantics: "exploratory_descriptive_range_not_calibrated_pi";
}

export interface PredictionQuerySpec {
	readonly taskClass: TaskClass;
	readonly dataClass: DataClass;
	readonly routeClass: RouteClass;
	readonly harness: string | null;
	readonly provider: string | null;
	readonly model: string | null;
	readonly effort?: ReasoningEffort | null;
	readonly minEvidenceSamples?: number;
}

export interface DeterministicOutcomePrediction {
	readonly sufficientEvidence: boolean;
	readonly eligibleOutcomeSampleSize: number;
	readonly totalMatchedRecordsIncludingAvailability: number;
	readonly matchPrecision: "exact_harness_provider_model" | "same_harness_canonical_model" | "task_and_route_only" | "none";
	readonly confidenceGrade: ConfidenceGrade;
	readonly successProbability: {
		readonly observedRate: number;
		readonly wilsonLowerBound95: number | null;
		readonly passes: number;
		readonly total: number;
	} | null;
	readonly newTokens: PredictiveRangeSummary | null;
	readonly grossTokens: PredictiveRangeSummary | null;
	readonly latencyMs: PredictiveRangeSummary | null;
	readonly meteredCostUsd: PredictiveRangeSummary | null;
	readonly apiEquivalentUsd: PredictiveRangeSummary | null;
	readonly quotaDelta5hPp: PredictiveRangeSummary | null;
	readonly quotaDeltaWeeklyPp: PredictiveRangeSummary | null;
	readonly providerAvailability: {
		readonly observedAttempts: number;
		readonly rateLimit429Count: number;
		readonly availabilityRate: number | null;
	};
	readonly interruptionRiskRate: number | null;
	readonly reworkRiskRate: number | null;
	readonly abstentionReasons: readonly string[];
	readonly rationale: string;
}

function summarizeNumericSeries(values: readonly number[]): PredictiveRangeSummary | null {
	const finite = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
	if (finite.length === 0) return null;
	const mid = Math.floor(finite.length / 2);
	const median =
		finite.length % 2 === 1 ? finite[mid] : Math.round(((finite[mid - 1] + finite[mid]) / 2) * 10000) / 10000;
	return {
		sampleSize: finite.length,
		median,
		min: finite[0],
		max: finite[finite.length - 1],
		semantics: "exploratory_descriptive_range_not_calibrated_pi",
	};
}

/**
 * Computes conservative predictive estimates from strictly eligible past evidence.
 * Enforces:
 * - Zero reliance on synthetic fixtures or compromised causal records.
 * - Never matches two models solely because their canonical names look similar without checking harness/provider tier,
 *   while separating exact vs canonical matches explicitly.
 * - Keeps all predictions `null` when `eligibleOutcomeSampleSize < minSamples` (default 3).
 */
export function predictTaskOutcome(
	corpus: SupervisedExperienceCorpus,
	query: PredictionQuerySpec,
): DeterministicOutcomePrediction {
	const minSamples = query.minEvidenceSamples ?? 3;
	const qProvider = (query.provider ?? query.harness ?? "unknown").toLowerCase();
	const qHarness = (query.harness ?? "none").toLowerCase();
	const qModelExact = (query.model ?? "unknown").toLowerCase();
	const qCanonical = normalizeCanonicalModelName(query.model, qProvider);

	const nonSimEntries = corpus.normalizedEntries.filter(
		(e) =>
			e.bucket !== "simulated_or_synthetic" &&
			e.bucket !== "compromised_excluded_from_causal" &&
			e.bucket !== "counterfactual_unobserved",
	);

	// 1. Provider availability tracks both clean runs & explicit HTTP 429 interruptions for that provider
	const providerAvailabilityRuns = nonSimEntries.filter(
		(e) =>
			e.provider === qProvider ||
			(e.record.configuration.effectiveProvider ?? "").toLowerCase() === qProvider,
	);
	const rateLimit429Count = providerAvailabilityRuns.filter((e) => e.providerRateLimited429).length;
	const availabilityRate =
		providerAvailabilityRuns.length > 0
			? Math.round(((providerAvailabilityRuns.length - rateLimit429Count) / providerAvailabilityRuns.length) * 1000) / 1000
			: null;

	// 2. Outcome & consumption strata: NEVER conflate different harnesses/providers blindly
	const byTaskAndRoute = nonSimEntries.filter(
		(e) => e.record.task.taskClass === query.taskClass && e.record.configuration.routeClass === query.routeClass,
	);
	const exactTupleMatches = byTaskAndRoute.filter(
		(e) =>
			e.harness === qHarness &&
			e.provider === qProvider &&
			((e.record.configuration.model ?? "unknown").toLowerCase() === qModelExact || e.canonicalModel === qCanonical),
	);
	const sameHarnessCanonMatches = byTaskAndRoute.filter(
		(e) => e.harness === qHarness && e.canonicalModel === qCanonical,
	);

	let chosenSlice: readonly NormalizedExperienceEntry[] = [];
	let matchPrecision: DeterministicOutcomePrediction["matchPrecision"] = "none";
	if (exactTupleMatches.length > 0) {
		chosenSlice = exactTupleMatches;
		matchPrecision = "exact_harness_provider_model";
	} else if (sameHarnessCanonMatches.length > 0) {
		chosenSlice = sameHarnessCanonMatches;
		matchPrecision = "same_harness_canonical_model";
	} else if (byTaskAndRoute.length > 0) {
		chosenSlice = byTaskAndRoute;
		matchPrecision = "task_and_route_only";
	}

	const eligibleOutcomeRuns = chosenSlice.filter(
		(e) => e.causalEligible && e.record.outcome.verifiedPass !== null,
	);
	const nOutcome = eligibleOutcomeRuns.length;
	const nInterrupted = chosenSlice.filter(
		(e) =>
			e.failureAttribution === "budget_or_quota" ||
			e.failureAttribution === "provider_availability",
	).length;
	const reworkRuns = eligibleOutcomeRuns.filter((e) => e.record.outcome.reworkAttempts > 0).length;

	const abstentionReasons: string[] = [];
	if (matchPrecision === "none") {
		abstentionReasons.push(`No prior empirical runs for taskClass=${query.taskClass} and routeClass=${query.routeClass}.`);
	} else if (matchPrecision === "task_and_route_only") {
		abstentionReasons.push(
			`No direct empirical history for (${qHarness}, ${qProvider}, ${qCanonical}); cross-provider/harness inference withheld.`,
		);
	}
	if (nOutcome < minSamples) {
		abstentionReasons.push(
			`Insufficient causal sample size (n=${nOutcome} < required minSamples=${minSamples}); numeric predictions withheld as null.`,
		);
	}

	const sufficientEvidence =
		nOutcome >= minSamples &&
		(matchPrecision === "exact_harness_provider_model" || matchPrecision === "same_harness_canonical_model");

	if (!sufficientEvidence) {
		return {
			sufficientEvidence: false,
			eligibleOutcomeSampleSize: nOutcome,
			totalMatchedRecordsIncludingAvailability: chosenSlice.length,
			matchPrecision,
			confidenceGrade: classifyConfidenceGrade(nOutcome),
			successProbability: null,
			newTokens: null,
			grossTokens: null,
			latencyMs: null,
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDelta5hPp: null,
			quotaDeltaWeeklyPp: null,
			providerAvailability: {
				observedAttempts: providerAvailabilityRuns.length,
				rateLimit429Count,
				availabilityRate,
			},
			interruptionRiskRate:
				chosenSlice.length >= minSamples
					? Math.round((nInterrupted / chosenSlice.length) * 1000) / 1000
					: null,
			reworkRiskRate: null,
			abstentionReasons,
			rationale: `Abstained from point/range prediction (${abstentionReasons.join(" ")})`,
		};
	}

	const passes = eligibleOutcomeRuns.filter((e) => e.record.outcome.verifiedPass === true).length;
	const observedRate = Math.round((passes / nOutcome) * 1000) / 1000;
	const wilsonLower = computeWilsonLowerBound95(passes, nOutcome);

	const q5hVals: number[] = [];
	const qWkVals: number[] = [];
	for (const e of eligibleOutcomeRuns) {
		for (const qd of Object.values(e.record.consumption.quotaDeltaByAccount)) {
			if (typeof qd.window5hPp === "number") q5hVals.push(qd.window5hPp);
			if (typeof qd.windowWeeklyPp === "number") qWkVals.push(qd.windowWeeklyPp);
		}
	}

	return {
		sufficientEvidence: true,
		eligibleOutcomeSampleSize: nOutcome,
		totalMatchedRecordsIncludingAvailability: chosenSlice.length,
		matchPrecision,
		confidenceGrade: classifyConfidenceGrade(nOutcome),
		successProbability: {
			observedRate,
			wilsonLowerBound95: wilsonLower,
			passes,
			total: nOutcome,
		},
		newTokens: summarizeNumericSeries(
			eligibleOutcomeRuns.map((e) => e.effectiveNewTokens).filter((v): v is number => v !== null),
		),
		grossTokens: summarizeNumericSeries(
			eligibleOutcomeRuns.map((e) => e.effectiveGrossTokens).filter((v): v is number => v !== null),
		),
		latencyMs: summarizeNumericSeries(
			eligibleOutcomeRuns.map((e) => e.effectiveLatencyMs).filter((v): v is number => v !== null),
		),
		meteredCostUsd: summarizeNumericSeries(
			eligibleOutcomeRuns.map((e) => e.record.consumption.meteredCostUsd).filter((v): v is number => v !== null),
		),
		apiEquivalentUsd: summarizeNumericSeries(
			eligibleOutcomeRuns.map((e) => e.record.consumption.apiEquivalentUsd).filter((v): v is number => v !== null),
		),
		quotaDelta5hPp: summarizeNumericSeries(q5hVals),
		quotaDeltaWeeklyPp: summarizeNumericSeries(qWkVals),
		providerAvailability: {
			observedAttempts: providerAvailabilityRuns.length,
			rateLimit429Count,
			availabilityRate,
		},
		interruptionRiskRate:
			chosenSlice.length > 0 ? Math.round((nInterrupted / chosenSlice.length) * 1000) / 1000 : null,
		reworkRiskRate: Math.round((reworkRuns / nOutcome) * 1000) / 1000,
		abstentionReasons: [],
		rationale: `Predicted conservatively from n=${nOutcome} ${matchPrecision} run(s) (${passes}/${nOutcome} verified pass, Wilson95 LB=${wilsonLower ?? "null"}); descriptive min/max only, not calibrated PIs.`,
	};
}

// ---------------------------------------------------------------------------
// 3. Multi-Provider / Multi-Harness 5-Stage Candidate Funnel
// ---------------------------------------------------------------------------

export type CandidateReadinessStage =
	| "discovered"
	| "available"
	| "verified"
	| "authorized"
	| "compatible";

export interface CandidateTransitionAxes {
	readonly providerChanged: boolean;
	readonly harnessChanged: boolean;
	readonly modelChanged: boolean;
	readonly effortChanged: boolean;
	readonly counterfactualRelativeToBaseline: boolean;
}

export interface EvaluatedProviderCandidate {
	readonly candidateId: string;
	readonly harness: string;
	readonly provider: string;
	readonly profileModel: string;
	readonly canonicalModel: string;
	readonly billingModel: BillingModel | "local";
	readonly billingKind: BillingKind;
	readonly privacyPolicy: ModelDataPolicy | "local_verified";
	readonly capsuleIsolation: CapsuleIsolationLevel;
	readonly pricingPer1M: { input: number | null; output: number | null; cachedRead: number | null };
	readonly quotaRemainingPct: { window5h: number | null; week: number | null };
	readonly providerAvailabilityRate: number | null;
	readonly reachedStage: CandidateReadinessStage;
	readonly stagePass: Record<CandidateReadinessStage, boolean>;
	readonly blockingReasons: readonly string[];
	readonly warnings: readonly string[];
	readonly axesVsBaseline: CandidateTransitionAxes;
	readonly expectedScore: number | null;
	readonly commercialNameWarning: string | null;
}

export interface MultiProviderSelectionRequest {
	readonly dataClass: DataClass;
	readonly taskClass: TaskClass;
	readonly requiresMcpIsolation?: boolean;
	readonly minIsolationLevel?: CapsuleIsolationLevel;
	readonly minQuotaReservePct?: number;
	readonly allowFreeWithUnverifiedRetention?: boolean;
	readonly requireVerifiedNoTraining?: boolean;
	readonly maxMeteredInputPer1M?: number;
	readonly baseline?: {
		readonly harness: string;
		readonly provider: string;
		readonly model: string;
		readonly effort?: ReasoningEffort | null;
	};
	readonly targetEffort?: ReasoningEffort | null;
	readonly candidates: readonly DiscoveredModelCandidate[];
	readonly availableClis: ReadonlySet<string>;
	readonly verifiedLocalProviders?: ReadonlySet<string>;
	readonly providers?: readonly ProviderAuthSummary[];
	readonly quotas?: readonly QuotaSnapshot[];
	readonly corpus?: SupervisedExperienceCorpus;
}

const CAPSULE_ISOLATION_BY_HARNESS: Record<string, CapsuleIsolationLevel> = {
	opencode: "certified",
	codex: "stock_with_residuals",
	claude: "stock_with_residuals",
	pi: "stock_with_residuals",
	"gentle-shell": "stock_with_residuals",
	commandcode: "partial",
	cmdc: "partial",
};

const ISOLATION_RANK: Record<CapsuleIsolationLevel, number> = {
	unsupported: 0,
	partial: 1,
	stock_with_residuals: 2,
	certified: 3,
};

function mapDataClassToTier(dc: DataClass): DataTier {
	if (dc === "D0") return "libre";
	if (dc === "D1") return "normal";
	return "critico";
}

function resolveQuotaPctForCandidate(
	harness: string,
	quotas: readonly QuotaSnapshot[],
): { window5h: number | null; week: number | null } {
	const snap = quotas.find((q) => q.harness === harness || q.source === harness);
	if (!snap || snap.stale) return { window5h: null, week: null };
	let w5: number | null = null;
	let wk: number | null = null;
	for (const meter of Object.values(snap.meters)) {
		if (typeof meter.windows["5h"]?.remainingPercent === "number") {
			w5 = w5 === null ? meter.windows["5h"].remainingPercent : Math.min(w5, meter.windows["5h"].remainingPercent);
		}
		if (typeof meter.windows.week?.remainingPercent === "number") {
			wk = wk === null ? meter.windows.week.remainingPercent : Math.min(wk, meter.windows.week.remainingPercent);
		}
	}
	return { window5h: w5, week: wk };
}

function classifyBillingKind(
	c: DiscoveredModelCandidate,
	inPrice: number | null,
	outPrice: number | null,
): BillingKind {
	if (c.harness === "local" || c.provider === "local" || c.provider === "ollama") return "local";
	if (c.billingModel === "plan") return "subscription";
	if (/-free$/i.test(c.profileModel) || (inPrice === 0 && outPrice === 0)) return "free";
	if (typeof outPrice === "number" && outPrice <= 0.8) return "low_cost_api";
	return "premium_api";
}

/**
 * Evaluates all discovered candidates (free, subscription plans like CommandCode/Codex/OpenCode Go,
 * ultra-cheap metered APIs, and local models) across the 5-stage readiness funnel.
 * Never assumes commercial model-name equivalence across different providers/harnesses.
 */
export function selectMultiProviderCandidates(
	req: MultiProviderSelectionRequest,
): {
	readonly orderedCompatible: readonly EvaluatedProviderCandidate[];
	readonly allEvaluated: readonly EvaluatedProviderCandidate[];
	readonly summaryCounts: Record<CandidateReadinessStage, number>;
} {
	const minReserve = req.minQuotaReservePct ?? 20;
	const minIsolation = req.minIsolationLevel ?? (req.requiresMcpIsolation ? "stock_with_residuals" : "partial");
	const tier = mapDataClassToTier(req.dataClass);
	const providerByKey = new Map((req.providers ?? []).map((p) => [p.provider.toLowerCase(), p]));
	const canonicalProviders = new Map<string, Set<string>>();

	for (const c of req.candidates) {
		const canon = normalizeCanonicalModelName(c.profileModel, c.provider);
		const familyKey = canon.replace(/-\d{4}$/, "").replace(/-fast$/, "");
		const s = canonicalProviders.get(familyKey) ?? new Set<string>();
		s.add(`${c.harness}:${c.provider}`);
		canonicalProviders.set(familyKey, s);
	}

	const out: EvaluatedProviderCandidate[] = [];
	const summaryCounts: Record<CandidateReadinessStage, number> = {
		discovered: 0,
		available: 0,
		verified: 0,
		authorized: 0,
		compatible: 0,
	};

	for (const c of req.candidates) {
		const harness = c.harness.toLowerCase();
		const provider = c.provider.toLowerCase();
		const canon = normalizeCanonicalModelName(c.profileModel, provider);
		const price =
			lookupModelPrice(c.profileModel, { allowStale: true }) ??
			lookupModelPrice(`${harness}/${c.modelId}`, { allowStale: true }) ??
			lookupModelPrice(`${provider}/${c.modelId}`, { allowStale: true });
		const inPrice = price?.inputPer1M ?? c.inlinePricing?.inputPer1M ?? null;
		const outPrice = price?.outputPer1M ?? c.inlinePricing?.outputPer1M ?? null;
		const crPrice = price?.cacheReadPer1M ?? null;

		const isLocal = harness === "local" || provider === "local" || provider === "ollama";
		const pAuth = providerByKey.get(provider);
		const localRuntimeVerified =
			isLocal && Boolean(req.verifiedLocalProviders?.has(provider) || pAuth?.liveEndpointQueried === true);
		let privacyPolicy: ModelDataPolicy | "local_verified" = isLocal
			? localRuntimeVerified
				? "local_verified"
				: "unverified"
			: classifyModelDataPolicy({ harness, provider, model: c.profileModel });
		if (
			!isLocal &&
			privacyPolicy === "unverified" &&
			c.billingModel === "api" &&
			typeof inPrice === "number" &&
			inPrice > 0 &&
			typeof outPrice === "number" &&
			outPrice > 0 &&
			!/(?:^|[/:_-])(?:free|contributor|stealth|big-pickle)(?=$|[/:_-])/i.test(c.profileModel)
		) {
			// Fallback consistent with `data-tiers.ts` when isolated CI/test environments omit ~/.cache/opencode/models.json
			privacyPolicy = "paid";
		}
		const billingKind = classifyBillingKind(c, inPrice, outPrice);
		const isolation = CAPSULE_ISOLATION_BY_HARNESS[harness] ?? (isLocal ? "certified" : "unsupported");
		const quotaPct = resolveQuotaPctForCandidate(harness, req.quotas ?? []);

		let providerAvailabilityRate: number | null = null;
		let rateLimitCount = 0;
		if (req.corpus) {
			const pRuns = req.corpus.normalizedEntries.filter(
				(e) =>
					e.bucket !== "simulated_or_synthetic" &&
					(e.provider === provider || (e.record.configuration.effectiveProvider ?? "").toLowerCase() === provider),
			);
			rateLimitCount = pRuns.filter((e) => e.providerRateLimited429).length;
			if (pRuns.length > 0) {
				providerAvailabilityRate = Math.round(((pRuns.length - rateLimitCount) / pRuns.length) * 1000) / 1000;
			}
		}

		const blockingReasons: string[] = [];
		const warnings: string[] = [];

		// Stage 1: discovered
		const passDiscovered = Boolean(harness && c.profileModel);
		if (passDiscovered) summaryCounts.discovered += 1;

		// Stage 2: available (CLI installed, provider not expired/invalid, local daemon verified, quota above reserve)
		let passAvailable = passDiscovered;
		if (isLocal && !localRuntimeVerified) {
			passAvailable = false;
			blockingReasons.push(`Local provider "${provider}" runtime and local-only egress are not verified.`);
		}
		if (!isLocal && !req.availableClis.has(harness)) {
			passAvailable = false;
			blockingReasons.push(`CLI harness "${harness}" is not available on host.`);
		}
		if (pAuth?.authStatus === "expired" || pAuth?.authStatus === "invalid") {
			passAvailable = false;
			blockingReasons.push(`Provider "${provider}" auth status is "${pAuth.authStatus}".`);
		}
		if (
			(quotaPct.window5h !== null && quotaPct.window5h < minReserve) ||
			(quotaPct.week !== null && quotaPct.week < minReserve)
		) {
			passAvailable = false;
			blockingReasons.push(
				`Quota below reserve floor ${minReserve}% (5h=${quotaPct.window5h ?? "null"}%, week=${quotaPct.week ?? "null"}%).`,
			);
		}
		if (rateLimitCount > 0) {
			warnings.push(`Observed ${rateLimitCount} HTTP 429 rate-limit event(s) on provider "${provider}".`);
		}
		if (passAvailable) summaryCounts.available += 1;

		// Stage 3: verified (pricing or subscription verified + privacy policy known)
		let passVerified = passAvailable;
		if (privacyPolicy === "unverified") {
			passVerified = false;
			blockingReasons.push(`Unverified privacy/training terms for "${c.profileModel}" on provider "${provider}".`);
		}
		if (billingKind !== "subscription" && billingKind !== "free" && billingKind !== "local" && inPrice === null) {
			passVerified = false;
			blockingReasons.push(`Missing metered API pricing for "${c.profileModel}".`);
		}
		if (passVerified) summaryCounts.verified += 1;

		// Stage 4: authorized (data tier D0-D3 + pricing caps)
		let passAuthorized = passVerified;
		if (req.dataClass === "D3") {
			if (!isLocal) {
				passAuthorized = false;
				blockingReasons.push("PRIVACY_D3_FORBIDDEN: remote providers prohibited for D3 data.");
			}
		} else if (!isLocal) {
			if (privacyPolicy === "open") {
				passAuthorized = false;
				blockingReasons.push(`Open training/retention terms rejected for DataClass ${req.dataClass}.`);
			} else if (
				req.requireVerifiedNoTraining &&
				privacyPolicy !== "paid" &&
				privacyPolicy !== "free-private" &&
				!req.allowFreeWithUnverifiedRetention
			) {
				passAuthorized = false;
				blockingReasons.push(`Privacy policy "${privacyPolicy}" insufficient for ${req.dataClass}.`);
			} else if (!isPolicyAllowed(privacyPolicy as ModelDataPolicy, tier)) {
				passAuthorized = false;
				blockingReasons.push(`DataClass "${req.dataClass}" (tier "${tier}") refuses "${privacyPolicy}" model.`);
			}
		}
		if (
			typeof req.maxMeteredInputPer1M === "number" &&
			typeof inPrice === "number" &&
			billingKind !== "subscription" &&
			inPrice > req.maxMeteredInputPer1M
		) {
			passAuthorized = false;
			blockingReasons.push(`Input price $${inPrice}/1M exceeds cap $${req.maxMeteredInputPer1M}/1M.`);
		}
		if (passAuthorized) summaryCounts.authorized += 1;

		// Stage 5: compatible (capsule isolation + MCP support)
		let passCompatible = passAuthorized;
		if (ISOLATION_RANK[isolation] < ISOLATION_RANK[minIsolation]) {
			passCompatible = false;
			blockingReasons.push(
				`Harness "${harness}" capsule isolation "${isolation}" is below required "${minIsolation}".`,
			);
		}
		if (req.requiresMcpIsolation && isolation === "partial") {
			passCompatible = false;
			blockingReasons.push(`Harness "${harness}" has partial isolation and fails closed on selective MCP S1.`);
		}
		if (passCompatible) summaryCounts.compatible += 1;

		const reachedStage: CandidateReadinessStage = passCompatible
			? "compatible"
			: passAuthorized
				? "authorized"
				: passVerified
					? "verified"
					: passAvailable
						? "available"
						: "discovered";

		const providerChanged = req.baseline ? provider !== req.baseline.provider.toLowerCase() : false;
		const harnessChanged = req.baseline ? harness !== req.baseline.harness.toLowerCase() : false;
		const modelChanged = req.baseline
			? canon !== normalizeCanonicalModelName(req.baseline.model, req.baseline.provider)
			: false;
		const effortChanged = Boolean(req.baseline && req.targetEffort && req.targetEffort !== req.baseline.effort);

		const familyKey = canon.replace(/-\d{4}$/, "").replace(/-fast$/, "");
		const peers = canonicalProviders.get(familyKey);
		const commercialNameWarning =
			peers && peers.size > 1
				? `Commercial family "${familyKey}" (variant "${canon}") spans ${peers.size} distinct (harness:provider) pairs; DO NOT assume identical quality, latency, cache pricing, or privacy.`
				: null;

		let expectedScore: number | null = null;
		if (passCompatible) {
			// Score prioritizes availability-adjusted efficiency (cheap APIs and sunk subscriptions outrank 429-prone free endpoints)
			const availWeight = providerAvailabilityRate ?? (billingKind === "free" ? 0.75 : 0.98);
			const costBonus =
				billingKind === "local"
					? 1.0
					: billingKind === "subscription"
						? 0.92 + ((quotaPct.week ?? 50) / 1000)
						: billingKind === "low_cost_api"
							? 0.88 - Math.min(0.3, (outPrice ?? 0.5) * 0.2)
							: billingKind === "free"
								? 0.82
								: 0.55 - Math.min(0.4, (outPrice ?? 5) * 0.02);
			const isolationBonus = ISOLATION_RANK[isolation] * 0.05;
			expectedScore = Math.round((availWeight * 0.55 + costBonus * 0.45 + isolationBonus) * 10000) / 10000;
		}

		out.push({
			candidateId: `${harness}:${provider}:${c.profileModel}`,
			harness,
			provider,
			profileModel: c.profileModel,
			canonicalModel: canon,
			billingModel: isLocal ? "local" : c.billingModel,
			billingKind,
			privacyPolicy,
			capsuleIsolation: isolation,
			pricingPer1M: { input: inPrice, output: outPrice, cachedRead: crPrice },
			quotaRemainingPct: quotaPct,
			providerAvailabilityRate,
			reachedStage,
			stagePass: {
				discovered: passDiscovered,
				available: passAvailable,
				verified: passVerified,
				authorized: passAuthorized,
				compatible: passCompatible,
			},
			blockingReasons,
			warnings,
			axesVsBaseline: {
				providerChanged,
				harnessChanged,
				modelChanged,
				effortChanged,
				counterfactualRelativeToBaseline: providerChanged || harnessChanged || modelChanged || effortChanged,
			},
			expectedScore,
			commercialNameWarning,
		});
	}

	const orderedCompatible = out
		.filter((c) => c.stagePass.compatible)
		.sort((a, b) => (b.expectedScore ?? -1) - (a.expectedScore ?? -1));

	return { orderedCompatible, allEvaluated: out, summaryCounts };
}

// ---------------------------------------------------------------------------
// 4. Supervised Subtractive & Constructive Proposal Engine (Read-Only)
// ---------------------------------------------------------------------------

export type SupervisedProposalDimension =
	| "capability_ablation"
	| "capability_retention_guard"
	| "modality_shift"
	| "route_shift"
	| "provider_or_model_validation"
	| "methodology_scope"
	| "coordination_or_audit";

export interface SupervisedRecommendationProposal {
	readonly proposalId: string;
	readonly dimension: SupervisedProposalDimension;
	readonly status: "proposed_for_validation" | "hold_insufficient_evidence" | "protected_invariant";
	readonly summary: string;
	readonly targetScope: {
		readonly taskClass?: TaskClass;
		readonly targetCapabilityId?: string;
		readonly recommendedRoute?: RouteClass;
		readonly recommendedModality?: DeliveryModality;
		readonly recommendedMethodology?: MethodologyKind;
		readonly recommendedCandidateId?: string;
		readonly effort?: ReasoningEffort;
	};
	readonly axisDelta: CandidateTransitionAxes | null;
	readonly evidenceSampleSize: number;
	readonly confidenceGrade: ConfidenceGrade;
	readonly preservesMandatoryControls: true;
	readonly autoApplyForbidden: true;
	readonly epistemicBasis: EpistemicStatus;
	readonly rationale: string;
}

const HIGH_VALUE_RARE_PATTERN = /(security|audit|rollback|guard|verifier|privacy|zdr|safety)/i;

/**
 * Generates strictly read-only supervised proposals across backpacks, modalities (`OMIT`/`EXPOSE`/
 * `RESOLVE`/`SPECIALIZE`), routes (`R0`–`R3`), models/providers/effort, methodologies (`SDD`/`ODD`/
 * `RDD`/`direct_execution`), and coordination/audits.
 *
 * Guarantees:
 * - Excludes compromised F2-v1 / synthetic records from causal ablation proposals.
 * - Never prunes mandatory controls, unobservables, or low-frequency critical capabilities.
 */
export function generateSupervisedProposals(params: {
	corpus: SupervisedExperienceCorpus;
	taskClass?: TaskClass;
	candidateEvaluation?: ReturnType<typeof selectMultiProviderCandidates>;
	minSamplesPerArm?: number;
}): {
	readonly proposals: readonly SupervisedRecommendationProposal[];
	readonly insufficientEvidenceNotes: readonly string[];
} {
	const minSamples = params.minSamplesPerArm ?? 3;
	const cleanRecords = params.corpus.normalizedEntries
		.filter((e) => e.causalEligible && (!params.taskClass || e.record.task.taskClass === params.taskClass))
		.map((e) => e.record);
	const cleanEntries = params.corpus.normalizedEntries.filter(
		(e) => e.causalEligible && (!params.taskClass || e.record.task.taskClass === params.taskClass),
	);

	const proposals: SupervisedRecommendationProposal[] = [];
	const insufficientEvidenceNotes: string[] = [];

	// 1. Subtractive capabilities with explicit low-frequency guard
	const rawSubtractive = analyzeSubtractiveCandidates(cleanRecords, { minEnabledCount: 1, maxUsedRate: 0.1 });
	for (const sub of rawSubtractive) {
		if (HIGH_VALUE_RARE_PATTERN.test(sub.componentName) || sub.componentKind === "optional_auditor") {
			proposals.push({
				proposalId: `prop-guard-${sub.componentKind}-${sub.componentName}`,
				dimension: "capability_retention_guard",
				status: "protected_invariant",
				summary: `Retain "${sub.componentName}" despite low invocation rate (${sub.usedCount}/${sub.enabledCount}).`,
				targetScope: { targetCapabilityId: `${sub.componentKind}:${sub.componentName}` },
				axisDelta: null,
				evidenceSampleSize: sub.sampleSize,
				confidenceGrade: sub.confidenceGrade,
				preservesMandatoryControls: true,
				autoApplyForbidden: true,
				epistemicBasis: "observed",
				rationale: "Low usage frequency alone does not justify pruning security/audit/safety capabilities (`usageFrequency != demonstratedBenefit`).",
			});
			continue;
		}
		if (sub.sampleSize < minSamples) {
			proposals.push({
				proposalId: `prop-hold-${sub.componentKind}-${sub.componentName}`,
				dimension: "capability_ablation",
				status: "hold_insufficient_evidence",
				summary: `Hold ablation of "${sub.componentName}" (n=${sub.sampleSize} < ${minSamples}).`,
				targetScope: { targetCapabilityId: `${sub.componentKind}:${sub.componentName}` },
				axisDelta: null,
				evidenceSampleSize: sub.sampleSize,
				confidenceGrade: sub.confidenceGrade,
				preservesMandatoryControls: true,
				autoApplyForbidden: true,
				epistemicBasis: "observed",
				rationale: sub.rationale,
			});
		} else {
			proposals.push({
				proposalId: `prop-abl-${sub.componentKind}-${sub.componentName}`,
				dimension: "capability_ablation",
				status: "proposed_for_validation",
				summary: `Propose controlled ablation trial removing optional "${sub.componentName}" (used ${sub.usedCount}/${sub.enabledCount}).`,
				targetScope: { targetCapabilityId: `${sub.componentKind}:${sub.componentName}` },
				axisDelta: null,
				evidenceSampleSize: sub.sampleSize,
				confidenceGrade: sub.confidenceGrade,
				preservesMandatoryControls: true,
				autoApplyForbidden: true,
				epistemicBasis: "observed",
				rationale: `${sub.rationale} Eligible ONLY for supervised paired ablation (mandatory controls intact).`,
			});
		}
	}

	// 2. DeliveryModality & Route R0+R1 validation signal (multi_module / structural edits)
	const multiModuleClean = cleanEntries.filter((e) => e.record.task.taskClass === "multi_module");
	if (multiModuleClean.length > 0 && multiModuleClean.length < minSamples * 2) {
		insufficientEvidenceNotes.push(
			`Multi-module clean sample size is exploratory (n=${multiModuleClean.length}); keep EXPOSE vs RESOLVE under controlled paired evaluation.`,
		);
		proposals.push({
			proposalId: "prop-modality-resolve-validation",
			dimension: "modality_shift",
			status: "hold_insufficient_evidence",
			summary: `Validate R0+R1 RESOLVE vs EXPOSE on multi_module tasks (current clean n=${multiModuleClean.length}).`,
			targetScope: { taskClass: "multi_module", recommendedRoute: "R1_SINGLE_EXECUTOR", recommendedModality: "resolve" },
			axisDelta: null,
			evidenceSampleSize: multiModuleClean.length,
			confidenceGrade: classifyConfidenceGrade(multiModuleClean.length),
			preservesMandatoryControls: true,
			autoApplyForbidden: true,
			epistemicBasis: "observed",
			rationale: "Observed savings vary by task structure (e.g. holdout aliasing vs simple baseline) and incomplete Block 3 requires paired replication before promoting RESOLVE globally.",
		});
	}

	// 3. Methodology scope guard (`direct_execution` vs `SDD`/`ODD`/`RDD`)
	proposals.push({
		proposalId: "prop-methodology-scope",
		dimension: "methodology_scope",
		status: "proposed_for_validation",
		summary: "Use direct stock execution for localized lookup/small_edit and reserve SDD/ODD coordination for multi_module/architecture changes.",
		targetScope: { taskClass: params.taskClass ?? "small_edit", recommendedMethodology: "direct_execution" },
		axisDelta: null,
		evidenceSampleSize: cleanEntries.length,
		confidenceGrade: classifyConfidenceGrade(cleanEntries.length),
		preservesMandatoryControls: true,
		autoApplyForbidden: true,
		epistemicBasis: "observed",
		rationale: "Preserves traditional IDU-PI / SDD / ODD where coordination value exceeds overhead, avoiding heavy prompt tax on isolated single-file edits.",
	});

	// 4. Coordination & mandatory verification guard
	proposals.push({
		proposalId: "prop-audit-verification-guard",
		dimension: "coordination_or_audit",
		status: "protected_invariant",
		summary: "Retain independent deterministic verifier across all write-capable routes (`R1`/`R2`); disallow parent orchestrator removal on `architecture`/`large_impl` without replay evidence.",
		targetScope: { recommendedRoute: "R2_COMPOSITE_DELEGATE" },
		axisDelta: null,
		evidenceSampleSize: cleanEntries.length,
		confidenceGrade: classifyConfidenceGrade(cleanEntries.length),
		preservesMandatoryControls: true,
		autoApplyForbidden: true,
		epistemicBasis: "observed",
		rationale: "Prevents false economy from removing independent deterministic verifiers or coordinated Engram governance where multi-agent writes happen.",
	});

	// 5. Provider availability & multi-provider validation proposal when 429 hazard exists
	const rateLimitedProviders = new Set(
		params.corpus.normalizedEntries.filter((e) => e.providerRateLimited429).map((e) => e.provider),
	);
	if (rateLimitedProviders.size > 0 && params.candidateEvaluation?.orderedCompatible.length) {
		const nonThrottled = params.candidateEvaluation.orderedCompatible.find(
			(cand) => !rateLimitedProviders.has(cand.provider),
		);
		if (nonThrottled) {
			proposals.push({
				proposalId: `prop-provider-validation-${nonThrottled.candidateId.replace(/[^a-z0-9_-]/gi, "_")}`,
				dimension: "provider_or_model_validation",
				status: "proposed_for_validation",
				summary: `Propose single-axis validation against non-throttled candidate "${nonThrottled.candidateId}" (${nonThrottled.billingKind}) after HTTP 429 on ${[...rateLimitedProviders].join(",")}.`,
				targetScope: {
					recommendedRoute: "R1_SINGLE_EXECUTOR",
					recommendedCandidateId: nonThrottled.candidateId,
				},
				axisDelta: nonThrottled.axesVsBaseline,
				evidenceSampleSize: params.corpus.normalizedEntries.filter((e) => e.providerRateLimited429).length,
				confidenceGrade: "exploratory_low_n",
				preservesMandatoryControls: true,
				autoApplyForbidden: true,
				epistemicBasis: "unobserved_counterfactual",
				rationale: `Cross-provider/harness move stays tagged counterfactual until validated in a paired block (${nonThrottled.commercialNameWarning ?? "distinct provider billing & isolation"}).`,
			});
		}
	}

	return { proposals, insufficientEvidenceNotes };
}

// ---------------------------------------------------------------------------
// 5. Chronological Offline Replay Without Future Data Leakage
// ---------------------------------------------------------------------------

export type FixedComparisonBaselineId = "always_stock_minimal" | "always_direct_or_r0" | "always_traditional_heavy";

export interface ChronologicalReplayStep {
	readonly stepIndex: number;
	readonly experienceId: string;
	readonly recordedAt: string;
	readonly taskClass: TaskClass;
	readonly observedTuple: string;
	readonly observedOutcome: {
		readonly verifiedPass: boolean | null;
		readonly newTokens: number | null;
		readonly latencyMs: number | null;
	};
	readonly priorSampleCount: number;
	readonly preStepPrediction: DeterministicOutcomePrediction;
	readonly recommendedAction: string;
	readonly recommendedCandidateId: string | null;
	readonly abstained: boolean;
	readonly abstentionReason: string | null;
	readonly discardedAlternatives: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
	readonly epistemicStatus: EpistemicStatus;
	readonly strictNoFutureLeakageVerified: true;
	readonly baselineComparisons: Record<
		FixedComparisonBaselineId,
		{ readonly action: string; readonly epistemicStatus: EpistemicStatus }
	>;
}

export interface ChronologicalOfflineReplayReport {
	readonly schemaVersion: 1;
	readonly totalChronologicalSteps: number;
	readonly observedMatchedSteps: number;
	readonly counterfactualSteps: number;
	readonly abstainedSteps: number;
	readonly zeroFutureLeakageGuaranteed: true;
	readonly counterfactualsNeverMarkedObserved: true;
	readonly steps: readonly ChronologicalReplayStep[];
}

/**
 * Evaluates PODA P04.1 recommendations step-by-step in strict timestamp order:
 * Step `t` receives ONLY `entries[0 .. t-1]` (`recordedAt < entries[t].recordedAt`),
 * guaranteeing zero future information leakage. Unobserved alternatives stay
 * strictly tagged `"unobserved_counterfactual"`.
 */
export function runChronologicalOfflineReplay(params: {
	experiences?: readonly ExperienceRecord[];
	includeHistoricalT01ToT02b?: boolean;
	telemetryCorrections?: readonly TelemetryCorrectionRecord[];
	historicalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
	minSamplesForEstimates?: number;
	candidates?: readonly DiscoveredModelCandidate[];
	availableClis?: ReadonlySet<string>;
	quotas?: readonly QuotaSnapshot[];
}): ChronologicalOfflineReplayReport {
	const fullCorpus = buildSupervisedExperienceCorpus({
		experiences: params.experiences,
		includeHistoricalT01ToT02b: params.includeHistoricalT01ToT02b,
		telemetryCorrections: params.telemetryCorrections,
		historicalCorrections: params.historicalCorrections,
	});
	// Exclude synthetic fixtures from chronological live-history replay
	const orderedReal = fullCorpus.normalizedEntries.filter(
		(e) => e.bucket !== "simulated_or_synthetic" && e.bucket !== "counterfactual_unobserved",
	);

	const steps: ChronologicalReplayStep[] = [];
	let observedMatchedSteps = 0;
	let counterfactualSteps = 0;
	let abstainedSteps = 0;

	for (let t = 0; t < orderedReal.length; t += 1) {
		const current = orderedReal[t];
		const priorRaw = orderedReal.slice(0, t).map((e) => e.record);
		const curMs = Date.parse(current.record.recordedAt);
		for (const p of priorRaw) {
			if (Date.parse(p.recordedAt) > curMs) {
				throw new Error(`Chronological replay invariant violated: future record ${p.experienceId} leaked before ${current.record.experienceId}`);
			}
		}

		// Filter corrections chronologically too: only corrections recorded AT OR BEFORE step `t`!
		const priorTel = (params.telemetryCorrections ?? []).filter((c) => Date.parse(c.recordedAt) <= curMs);
		const priorHist = (params.historicalCorrections ?? []).filter((c) => Date.parse(c.recordedAt) <= curMs);
		const priorCorpus = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: priorRaw,
			telemetryCorrections: priorTel,
			historicalCorrections: priorHist,
		});

		const pred = predictTaskOutcome(priorCorpus, {
			taskClass: current.record.task.taskClass,
			dataClass: current.record.task.dataClass,
			routeClass: current.record.configuration.routeClass,
			harness: current.harness,
			provider: current.provider,
			model: current.record.configuration.model,
			minEvidenceSamples: params.minSamplesForEstimates ?? 3,
		});

		const observedTuple = `${current.harness}:${current.provider}:${current.canonicalModel}:${current.record.configuration.routeClass}`;
		const discardedAlternatives: Array<{ id: string; reason: string }> = [];
		let recommendedAction = observedTuple;
		let recommendedCandidateId: string | null = null;
		let abstained = false;
		let abstentionReason: string | null = null;

		if (current.record.task.dataClass === "D3" && current.provider !== "local") {
			abstained = true;
			abstentionReason = "PRIVACY_D3_FORBIDDEN: remote endpoint disallowed for D3 data.";
			recommendedAction = "R3_ABSTAIN";
		} else if (params.candidates && params.candidates.length > 0 && params.availableClis) {
			const evalRes = selectMultiProviderCandidates({
				dataClass: current.record.task.dataClass,
				taskClass: current.record.task.taskClass,
				requiresMcpIsolation: current.record.capabilities.enabledMcps.length > 0,
				candidates: params.candidates,
				availableClis: params.availableClis,
				quotas: params.quotas,
				corpus: priorCorpus,
			});
			for (const rej of evalRes.allEvaluated.filter((x) => !x.stagePass.compatible)) {
				discardedAlternatives.push({
					id: rej.candidateId,
					reason: rej.blockingReasons[0] ?? `Failed stage ${rej.reachedStage}`,
				});
			}
			const prior429OnCurrent =
				pred.providerAvailability.rateLimit429Count > 0 ||
				(pred.providerAvailability.availabilityRate !== null && pred.providerAvailability.availabilityRate < 0.75);
			const healthyAlt = evalRes.orderedCompatible.find(
				(x) => x.provider !== current.provider || x.harness !== current.harness,
			);
			if (prior429OnCurrent && healthyAlt) {
				recommendedCandidateId = healthyAlt.candidateId;
				recommendedAction = `${healthyAlt.harness}:${healthyAlt.provider}:${healthyAlt.canonicalModel}:${current.record.configuration.routeClass}`;
			}
		}

		if (!abstained && recommendedAction === observedTuple && !pred.sufficientEvidence && pred.abstentionReasons.length > 0) {
			abstentionReason = pred.abstentionReasons[0];
		}
		if (abstained) abstainedSteps += 1;

		const matchesObserved = recommendedAction === observedTuple;
		const epistemicStatus: EpistemicStatus = matchesObserved ? "observed" : "unobserved_counterfactual";
		if (epistemicStatus === "observed") observedMatchedSteps += 1;
		else counterfactualSteps += 1;

		const baselineStatus = (matchesBaseline: boolean): EpistemicStatus =>
			matchesBaseline ? "observed" : "unobserved_counterfactual";

		steps.push({
			stepIndex: t + 1,
			experienceId: current.record.experienceId,
			recordedAt: current.record.recordedAt,
			taskClass: current.record.task.taskClass,
			observedTuple,
			observedOutcome: {
				verifiedPass: current.record.outcome.verifiedPass,
				newTokens: current.effectiveNewTokens,
				latencyMs: current.effectiveLatencyMs,
			},
			priorSampleCount: priorRaw.length,
			preStepPrediction: pred,
			recommendedAction,
			recommendedCandidateId,
			abstained,
			abstentionReason,
			discardedAlternatives,
			epistemicStatus,
			strictNoFutureLeakageVerified: true,
			baselineComparisons: {
				always_stock_minimal: {
					action: "R1_SINGLE_EXECUTOR:stock_minimal_s0",
					epistemicStatus: baselineStatus(
						current.record.configuration.routeClass === "R1_SINGLE_EXECUTOR" &&
							current.record.capabilities.enabledMcps.length === 0,
					),
				},
				always_direct_or_r0: {
					action: "R0_DIRECT_TOOL",
					epistemicStatus: baselineStatus(current.record.configuration.routeClass === "R0_DIRECT_TOOL"),
				},
				always_traditional_heavy: {
					action: "R2_COMPOSITE_DELEGATE",
					epistemicStatus: baselineStatus(current.record.configuration.routeClass === "R2_COMPOSITE_DELEGATE"),
				},
			},
		});
	}

	return {
		schemaVersion: 1,
		totalChronologicalSteps: steps.length,
		observedMatchedSteps,
		counterfactualSteps,
		abstainedSteps,
		zeroFutureLeakageGuaranteed: true,
		counterfactualsNeverMarkedObserved: true,
		steps,
	};
}
