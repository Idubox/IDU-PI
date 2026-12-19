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
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeJson, sha256Hex } from "../capability-catalog.js";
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
	deriveEffectiveModality,
	inferHistoricalMilestone,
	isExperienceAuthorizedForContext,
	recoverUnifiedP01ToP05Dataset,
	type CorpusQuarantineEntry,
	type CorpusRecoveryInventory,
} from "./p01-p05-corpus-recovery.js";
import {
	verifyExternalVerificationReconciliationIntegrity,
	verifyHistoricalEvidenceCorrectionIntegrity,
	verifyTelemetryCorrectionIntegrity,
	type DeferredBillingReconciliationRecord,
	type EffectiveReconciledOutcomeStatus,
	type ExternalVerificationReconciliationRecord,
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
	| "counterfactual_unobserved"
	| "service_window_descriptive_only";

export type FailureAttributionKind =
	| "none"
	| "model"
	| "tool_or_resolver"
	| "context_compaction"
	| "controller"
	| "provider_availability"
	| "budget_or_quota"
	| "verifier_or_spec";

export type MethodologyKind = "SDD" | "ODD" | "RDD" | "direct_execution";

export interface ExperienceEligibilityDimensions {
	readonly qualityEligible: boolean;
	readonly consumptionEligible: boolean;
	readonly availabilityEligible: boolean;
	readonly causalEligible: boolean;
}

export interface TokenBoundsPair {
	readonly lowerInclusive: number;
	readonly conservativeUpperDisjoint: number;
}

export interface ReconciledOutcomeSummary {
	readonly internalVerifiedPass: boolean | null;
	readonly externalVerifiedPass: boolean | null;
	readonly effectiveVerifiedPass: boolean | null;
	readonly effectiveOutcomeStatus: EffectiveReconciledOutcomeStatus | "no_reconciliation";
	readonly conflictingVerifiers: boolean;
	readonly externalVerifiersCount: number;
	readonly earliestVerifierAvailableAt: string | null;
	readonly reconciledIds: readonly string[];
}

export interface NormalizedExperienceEntry {
	readonly record: ExperienceRecord;
	readonly bucket: NormalizedEvidenceBucket;
	/** Effective runtime provenance (e.g. service_window_unpinned descriptive-only records). */
	readonly provenance: "service_window_unpinned" | "revision_pinned" | "unclassified";
	readonly canonicalModel: string;
	readonly provider: string;
	readonly harness: string;
	readonly modality: string;
	readonly rawRecordedModality: string | null;
	readonly modalitySource: "recorded" | "reconciled_from_archived_run";
	readonly milestone: string;
	readonly taskFamily: string | null;
	readonly resolverVersion: string | null;
	readonly compressorVersion: string | null;
	readonly backpackFingerprint: string | null;
	readonly modelRevision: string | null;
	readonly sessionState: string;
	readonly failureAttribution: FailureAttributionKind;
	readonly providerRateLimited429: boolean;
	readonly causalEligible: boolean;
	/** Eligibility is a sample filter. Observational recovery never proves causation. */
	readonly causalityDemonstrated: false;
	readonly eligibilityDimensions: ExperienceEligibilityDimensions;
	readonly reconciledOutcome: ReconciledOutcomeSummary;
	readonly deferredFutureVerdictRedacted: boolean;
	readonly telemetryAdjusted: boolean;
	readonly effectiveNewTokens: number | null;
	readonly effectiveNewTokensExact: number | null;
	readonly effectiveNewTokensBounds: TokenBoundsPair | null;
	readonly effectiveGrossTokens: number | null;
	readonly effectiveGrossTokensExact: number | null;
	readonly effectiveGrossTokensBounds: TokenBoundsPair | null;
	readonly effectiveTokensBoundedOnly: boolean;
	readonly effectiveLatencyMs: number | null;
	readonly activeCorrections: readonly HistoricalEvidenceCorrectionRecord[];
	readonly appliedTelemetryCorrections: readonly TelemetryCorrectionRecord[];
	readonly exclusionReasons: readonly string[];
}

export interface SupervisedExperienceCorpus {
	readonly normalizedEntries: readonly NormalizedExperienceEntry[];
	readonly countsByBucket: Record<NormalizedEvidenceBucket, number>;
	readonly countsByProvenance: Record<string, number>;
	readonly countsByAttribution: Record<FailureAttributionKind, number>;
	readonly ignoredCorruptedCorrections: number;
	readonly inventory: CorpusRecoveryInventory;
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

function findingTargetsRecord(
	finding: HistoricalEvidenceCorrectionRecord["findings"][number],
	rec: ExperienceRecord,
): boolean {
	if (!finding.affectedUnits || finding.affectedUnits.length === 0) return true;
	const tid = rec.task.taskId;
	const rid = rec.evidence?.runId ?? "";
	return finding.affectedUnits.some(
		(u) => tid === u || rid === u || tid.includes(`-${u}-`) || tid.endsWith(`-${u}`) || tid.includes(u),
	);
}

function classifyRecordAttribution(
	rec: ExperienceRecord,
	corrections: readonly HistoricalEvidenceCorrectionRecord[],
): { attribution: FailureAttributionKind; rateLimited429: boolean } {
	const allFindings = corrections.flatMap((c) => c.findings);
	const unitSpecific = allFindings.filter((f) => findingTargetsRecord(f, rec));
	const activeFindings = unitSpecific.length > 0 ? unitSpecific : allFindings;

	const has429 = activeFindings.some((f) => f.category === "provider_rate_limit_http_429");
	const hasCompactionLoss = activeFindings.some((f) => f.category === "context_compaction_information_loss");
	const hasResolverDefect = activeFindings.some((f) => f.category === "poda_resolver_failure");
	const hasModelFormatDefect = activeFindings.some((f) => f.category === "model_format_error");
	const hasSpecAmbiguity = activeFindings.some((f) => f.category === "prompt_verifier_ambiguity");
	const hasSandboxBlock = activeFindings.some((f) => f.category === "sandbox_permission_block");
	const hasControllerLeakOrBlindspot = activeFindings.some(
		(f) => f.category === "workspace_instruction_leak" || f.category === "execute_code_mode_telemetry_blindspot",
	);
	const failClass = (rec.outcome.failureClass ?? "").toLowerCase();
	const interCause = (rec.outcome.interruptionCause ?? "").toLowerCase();

	if (has429 || /429|freeusagelimit|rate.?limit/.test(failClass) || /429|freeusagelimit|rate.?limit/.test(interCause)) {
		return { attribution: "provider_availability", rateLimited429: true };
	}
	if (hasSandboxBlock || /lock_busy|sandbox|eperm/.test(failClass) || /lock_busy|sandbox|eperm/.test(interCause)) {
		return { attribution: "controller", rateLimited429: false };
	}
	if (
		rec.outcome.processTermination === "reactive_limit_abort" ||
		rec.outcome.processTermination === "preventive_gate_blocked" ||
		/budget|quota|reactive_limit|unknown_quota/.test(failClass) ||
		/budget|quota/.test(interCause)
	) {
		return { attribution: "budget_or_quota", rateLimited429: false };
	}
	if (hasCompactionLoss || /compaction_loss|omitted_during_compaction/.test(failClass)) {
		return { attribution: "context_compaction", rateLimited429: false };
	}
	if (hasResolverDefect || /tool|resolver|codegraph|unknown_tool/.test(failClass)) {
		return { attribution: "tool_or_resolver", rateLimited429: false };
	}
	if (hasModelFormatDefect && !hasSpecAmbiguity) {
		return { attribution: "model", rateLimited429: false };
	}
	if (hasSpecAmbiguity) {
		return { attribution: "verifier_or_spec", rateLimited429: false };
	}
	if (hasControllerLeakOrBlindspot || /capsule|infra/.test(failClass)) {
		return { attribution: "controller", rateLimited429: false };
	}
	if (rec.outcome.verifiedPass === false || /model|defect|nonzero_exit/.test(failClass)) {
		return { attribution: "model", rateLimited429: false };
	}
	return { attribution: "none", rateLimited429: false };
}

/**
 * Strict temporal precedence guard with verifiable sequence tie-breaking:
 * - Different timestamps: returns `true` iff `candidateTs < cutoffTs`.
 * - Tied timestamps (`===`): returns `true` ONLY when BOTH monotonic sequence integers exist and
 *   `candidateSeq < cutoffSeq`. Equal/missing sequences on ties are CONSERVATIVELY EXCLUDED.
 */
export function strictlyPrecedesTimestamp(
	candidateTs: string,
	cutoffTs: string,
	candidateSeq?: number | null,
	cutoffSeq?: number | null,
): { allowed: boolean; reason: "ok" | "future_timestamp" | "tie_excluded_no_sequence" | "invalid_timestamp" } {
	const candMs = Date.parse(candidateTs);
	const cutMs = Date.parse(cutoffTs);
	if (!Number.isFinite(candMs) || !Number.isFinite(cutMs)) {
		return { allowed: false, reason: "invalid_timestamp" };
	}
	if (candMs < cutMs) return { allowed: true, reason: "ok" };
	if (candMs > cutMs) return { allowed: false, reason: "future_timestamp" };
	if (
		typeof candidateSeq === "number" &&
		typeof cutoffSeq === "number" &&
		Number.isFinite(candidateSeq) &&
		Number.isFinite(cutoffSeq) &&
		candidateSeq < cutoffSeq
	) {
		return { allowed: true, reason: "ok" };
	}
	return { allowed: false, reason: "tie_excluded_no_sequence" };
}

export function getEffectiveVerifiedPass(entry: NormalizedExperienceEntry): boolean | null {
	return entry.reconciledOutcome.effectiveVerifiedPass;
}

function resolveReconciledOutcomeForEntry(
	rec: ExperienceRecord,
	verifications: readonly ExternalVerificationReconciliationRecord[],
): ReconciledOutcomeSummary {
	const internalPass = rec.outcome.verifiedPass;
	if (verifications.length === 0) {
		const effectiveOutcomeStatus: ReconciledOutcomeSummary["effectiveOutcomeStatus"] =
			internalPass === true
				? "preserved_internal_pass"
				: internalPass === false
					? "preserved_internal_fail"
					: rec.outcome.processTermination === "abstained"
						? "not_applicable_abstain"
						: "no_reconciliation";
		return {
			internalVerifiedPass: internalPass,
			externalVerifiedPass: null,
			effectiveVerifiedPass: internalPass,
			effectiveOutcomeStatus,
			conflictingVerifiers: false,
			externalVerifiersCount: 0,
			earliestVerifierAvailableAt: null,
			reconciledIds: [],
		};
	}

	const sorted = [...verifications].sort((a, b) => Date.parse(a.availableAt) - Date.parse(b.availableAt));
	const externalPassVals = sorted
		.map((v) => v.externalVerdict.passed)
		.filter((x): x is boolean => typeof x === "boolean");
	const hasExtTrue = externalPassVals.includes(true);
	const hasExtFalse = externalPassVals.includes(false);
	const anyTampered = sorted.some((v) => v.verifierTampered);
	const anyConflict =
		anyTampered ||
		(hasExtTrue && hasExtFalse) ||
		sorted.some((v) => v.effectiveOutcomeStatus === "conflicting_verifiers") ||
		(internalPass === false && hasExtTrue) ||
		(internalPass === true && hasExtFalse);

	if (anyConflict) {
		return {
			internalVerifiedPass: internalPass,
			externalVerifiedPass: hasExtFalse ? false : hasExtTrue ? true : null,
			effectiveVerifiedPass: internalPass === false ? false : null,
			effectiveOutcomeStatus: "conflicting_verifiers",
			conflictingVerifiers: true,
			externalVerifiersCount: sorted.length,
			earliestVerifierAvailableAt: sorted[0]?.availableAt ?? null,
			reconciledIds: sorted.map((v) => v.reconciliationId),
		};
	}

	// Safe agreement (prefer final/latest non-null external verdict when internal was null)
	const finalExt = [...sorted].reverse().find((v) => v.externalVerdict.passed !== null) ?? sorted[sorted.length - 1]!;
	return {
		internalVerifiedPass: internalPass,
		externalVerifiedPass: finalExt.externalVerdict.passed,
		effectiveVerifiedPass: finalExt.effectiveVerifiedPass,
		effectiveOutcomeStatus: finalExt.effectiveOutcomeStatus,
		conflictingVerifiers: false,
		externalVerifiersCount: sorted.length,
		earliestVerifierAvailableAt: sorted[0]?.availableAt ?? null,
		reconciledIds: sorted.map((v) => v.reconciliationId),
	};
}

/**
 * Ingests historical T01/T02/T02b records plus P01–P05 recovered runs, validating append-only
 * reconciliation & correction integrity, enforcing strict component-level temporal precedence,
 * and cleanly separating real evidence from simulated, compromised, incomplete, and counterfactual traces.
 */
export function buildSupervisedExperienceCorpus(params: {
	experiences?: readonly ExperienceRecord[];
	includeHistoricalT01ToT02b?: boolean;
	includeRecoveredP01ToP05?: boolean;
	stateRootDir?: string;
	verificationReconciliations?: readonly ExternalVerificationReconciliationRecord[];
	telemetryCorrections?: readonly TelemetryCorrectionRecord[];
	historicalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
	billingReconciliations?: readonly DeferredBillingReconciliationRecord[];
	cutoffTimestamp?: string | null;
	cutoffSequence?: number | null;
	storeSequenceByExperienceId?: ReadonlyMap<string, number>;
	storeSequenceByReconciliationId?: ReadonlyMap<string, number>;
	storeSequenceByCorrectionId?: ReadonlyMap<string, number>;
	privacyContextFilter?: {
		readonly targetProjectId: string;
		readonly targetDataClass: DataClass;
		readonly allowCrossProjectD0Benchmarks?: boolean;
	} | null;
} = {}): SupervisedExperienceCorpus {
	const useRecovery =
		Boolean(params.includeRecoveredP01ToP05) || Boolean(params.stateRootDir);
	const recoveredDataset = useRecovery
		? recoverUnifiedP01ToP05Dataset({
				includeHistoricalT01ToT02b: params.includeHistoricalT01ToT02b,
				includeArchivedP01ToP05: params.includeRecoveredP01ToP05 ?? false,
				stateRootDir: params.stateRootDir,
				extraExperiences: params.experiences,
				extraVerificationReconciliations: params.verificationReconciliations,
				extraTelemetryCorrections: params.telemetryCorrections,
				extraHistoricalCorrections: params.historicalCorrections,
				extraBillingReconciliations: params.billingReconciliations,
			})
		: null;

	const rawExperiences = recoveredDataset
		? [...recoveredDataset.experiences]
		: [
				...(params.includeHistoricalT01ToT02b !== false ? buildHistoricalExperimentalRecords() : []),
				...(params.experiences ?? []),
			];
	const allVerRecs = recoveredDataset
		? [...recoveredDataset.verificationReconciliations]
		: [...(params.verificationReconciliations ?? [])];
	const allTelList = recoveredDataset
		? [...recoveredDataset.telemetryCorrections]
		: [...(params.telemetryCorrections ?? [])];
	const allHistList = recoveredDataset
		? [...recoveredDataset.historicalCorrections]
		: [...(params.historicalCorrections ?? [])];

	const expSeqMap = params.storeSequenceByExperienceId ?? recoveredDataset?.storeSequenceByExperienceId;
	const recSeqMap = params.storeSequenceByReconciliationId ?? recoveredDataset?.storeSequenceByReconciliationId;
	const corrSeqMap = params.storeSequenceByCorrectionId ?? recoveredDataset?.storeSequenceByCorrectionId;

	// Deduplicate by experienceId (and track composite duplicates for inventory when not via dataset)
	const byId = new Map<string, ExperienceRecord>();
	let duplicateIdsRemoved = recoveredDataset?.baseInventoryCounts.duplicateIdsRemoved ?? 0;
	for (const rec of rawExperiences) {
		if (!byId.has(rec.experienceId)) {
			byId.set(rec.experienceId, rec);
		} else if (!recoveredDataset) {
			duplicateIdsRemoved += 1;
		}
	}

	const exclusionBreakdown: Record<string, number> = {};
	const incExclusion = (key: string) => {
		exclusionBreakdown[key] = (exclusionBreakdown[key] ?? 0) + 1;
	};
	const quarantinedEntries: CorpusQuarantineEntry[] = [];

	// Filter experiences against privacyContextFilter & strict temporal cutoff
	const admittedExperiences: ExperienceRecord[] = [];
	const admittedExpIdSet = new Set<string>();
	for (const rec of byId.values()) {
		if (params.cutoffTimestamp) {
			const chk = strictlyPrecedesTimestamp(
				rec.recordedAt,
				params.cutoffTimestamp,
				expSeqMap?.get(rec.experienceId),
				params.cutoffSequence ?? null,
			);
			if (!chk.allowed) {
				incExclusion(chk.reason);
				continue;
			}
		}
		if (params.privacyContextFilter) {
			const authChk = isExperienceAuthorizedForContext(rec, params.privacyContextFilter);
			if (!authChk.allowed) {
				incExclusion("privacy_policy_blocked");
				quarantinedEntries.push({
					experienceId: rec.experienceId,
					milestone: inferHistoricalMilestone(rec),
					reason: authChk.exclusionReason ?? "privacy_policy_blocked",
				});
				continue;
			}
		}
		admittedExperiences.push(rec);
		admittedExpIdSet.add(rec.experienceId);
	}

	let ignoredCorruptedCorrections = recoveredDataset?.baseInventoryCounts.ignoredCorruptedRecords ?? 0;

	// Index external verification reconciliations respecting strict availableAt temporal precedence!
	const validVerByExp = new Map<string, ExternalVerificationReconciliationRecord[]>();
	const deferredRedactedExpIds = new Set<string>();
	for (const vr of allVerRecs) {
		if (!verifyExternalVerificationReconciliationIntegrity(vr)) {
			ignoredCorruptedCorrections += 1;
			continue;
		}
		if (!admittedExpIdSet.has(vr.linkedExperienceId)) continue;
		if (params.cutoffTimestamp) {
			const verTimeChk = strictlyPrecedesTimestamp(
				vr.availableAt,
				params.cutoffTimestamp,
				recSeqMap?.get(vr.reconciliationId),
				params.cutoffSequence ?? null,
			);
			const verRecChk = strictlyPrecedesTimestamp(
				vr.recordedAt,
				params.cutoffTimestamp,
				recSeqMap?.get(vr.reconciliationId),
				params.cutoffSequence ?? null,
			);
			if (!verTimeChk.allowed || !verRecChk.allowed) {
				deferredRedactedExpIds.add(vr.linkedExperienceId);
				incExclusion("deferred_verdict_after_cutoff");
				continue;
			}
		}
		const list = validVerByExp.get(vr.linkedExperienceId) ?? [];
		list.push(vr);
		validVerByExp.set(vr.linkedExperienceId, list);
	}

	const validTelCorr = new Map<string, TelemetryCorrectionRecord[]>();
	for (const tc of allTelList) {
		if (!verifyTelemetryCorrectionIntegrity(tc)) {
			ignoredCorruptedCorrections += 1;
			continue;
		}
		if (params.cutoffTimestamp) {
			const chk = strictlyPrecedesTimestamp(
				tc.recordedAt,
				params.cutoffTimestamp,
				corrSeqMap?.get(tc.correctionId),
				params.cutoffSequence ?? null,
			);
			if (!chk.allowed || !tc.targetExperienceIds.every((id) => admittedExpIdSet.has(id))) {
				incExclusion("delayed_telemetry_correction_excluded");
				continue;
			}
		}
		for (const eid of tc.targetExperienceIds) {
			const list = validTelCorr.get(eid) ?? [];
			list.push(tc);
			validTelCorr.set(eid, list);
		}
	}

	const validHistCorr = new Map<string, HistoricalEvidenceCorrectionRecord[]>();
	for (const hc of allHistList) {
		if (!verifyHistoricalEvidenceCorrectionIntegrity(hc)) {
			ignoredCorruptedCorrections += 1;
			continue;
		}
		if (params.cutoffTimestamp) {
			const chk = strictlyPrecedesTimestamp(
				hc.recordedAt,
				params.cutoffTimestamp,
				corrSeqMap?.get(hc.correctionId),
				params.cutoffSequence ?? null,
			);
			if (!chk.allowed || !hc.targetExperienceIds.every((id) => admittedExpIdSet.has(id))) {
				incExclusion("delayed_historical_correction_excluded");
				continue;
			}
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
		service_window_descriptive_only: 0,
	};
	const countsByProvenance: Record<string, number> = {};
	const countsByAttribution: Record<FailureAttributionKind, number> = {
		none: 0,
		model: 0,
		tool_or_resolver: 0,
		context_compaction: 0,
		controller: 0,
		provider_availability: 0,
		budget_or_quota: 0,
		verifier_or_spec: 0,
	};
	const countsByMilestone: Record<string, number> = {};
	const countsByEffectiveModality: Record<string, number> = {};
	const reconciledVerificationCounts: Record<EffectiveReconciledOutcomeStatus | "no_reconciliation", number> = {
		reconciled_external_pass: 0,
		reconciled_external_fail: 0,
		preserved_internal_pass: 0,
		preserved_internal_fail: 0,
		unknown: 0,
		conflicting_verifiers: 0,
		not_applicable_abstain: 0,
		no_reconciliation: 0,
	};

	const normalizedEntries: NormalizedExperienceEntry[] = [];
	for (const rec of admittedExperiences) {
		const telCorrs = validTelCorr.get(rec.experienceId) ?? [];
		const histCorrs = validHistCorr.get(rec.experienceId) ?? [];
		const verRecs = validVerByExp.get(rec.experienceId) ?? [];
		const reconciledOutcome = resolveReconciledOutcomeForEntry(rec, verRecs);
		const deferredFutureVerdictRedacted = deferredRedactedExpIds.has(rec.experienceId);

		const provider = (rec.configuration.effectiveProvider ?? rec.configuration.harness ?? "unknown").toLowerCase();
		const harness = (rec.configuration.harness ?? "none").toLowerCase();
		const canonicalModel = normalizeCanonicalModelName(rec.configuration.model, provider);
		const modalityInfo = deriveEffectiveModality(rec);
		const modality = modalityInfo.effectiveModality;
		const milestone = inferHistoricalMilestone(rec);
		const taskFamily = rec.task.taskFamily ?? null;
		const resolverVersion = rec.configuration.resolverVersion ?? null;
		const compressorVersion = rec.configuration.compressorVersion ?? null;
		const backpackFingerprint = rec.configuration.backpackFingerprint ?? null;
		const sessionState = rec.configuration.sessionState ?? "unknown";
		const { attribution, rateLimited429 } = classifyRecordAttribution(rec, histCorrs);

		let effNew = rec.consumption.tokens?.newTokens ?? null;
		let effGross = rec.consumption.tokens?.grossTokens ?? null;
		const effLat = rec.consumption.latencyMs ?? null;
		let exactOverrideFromTel = false;
		for (const tc of telCorrs) {
			if (tc.targetExperienceIds.length === 1) {
				if (typeof tc.correctedValues?.cumulativeNewTokens === "number") {
					effNew = tc.correctedValues.cumulativeNewTokens;
					exactOverrideFromTel = true;
				}
				if (typeof tc.correctedValues?.cumulativeGrossTokens === "number") {
					effGross = tc.correctedValues.cumulativeGrossTokens;
					exactOverrideFromTel = true;
				}
			} else {
				const idx = tc.targetExperienceIds.indexOf(rec.experienceId);
				const bd = idx >= 0 ? tc.correctedValues?.turnBreakdowns?.[idx] : undefined;
				if (bd) {
					effNew = bd.incrementalNewTokens;
					effGross = bd.incrementalGrossTokens;
					exactOverrideFromTel = true;
				}
			}
		}

		const tok = rec.consumption.tokens;
		const isReasoningUncertain =
			!exactOverrideFromTel &&
			Boolean(
				tok?.reasoningInclusionUncertain ||
					(tok?.reasoningAccountingMode === "unknown" &&
						typeof tok.reasoningTokens === "number" &&
						tok.reasoningTokens > 0) ||
					(tok?.exactNewTokens === null && tok?.newTokensBounds != null),
			);
		const rawNewBounds = tok?.newTokensBounds ?? null;
		const rawGrossBounds = tok?.grossTokensBounds ?? null;
		const reasoningTok = typeof tok?.reasoningTokens === "number" ? tok.reasoningTokens : 0;

		const effectiveNewTokensExact: number | null = isReasoningUncertain
			? null
			: (tok?.exactNewTokens !== undefined ? tok.exactNewTokens : effNew);
		const effectiveGrossTokensExact: number | null = isReasoningUncertain
			? null
			: (tok?.exactGrossTokens !== undefined ? tok.exactGrossTokens : effGross);

		const effectiveNewTokensBounds: TokenBoundsPair | null =
			rawNewBounds
				? { lowerInclusive: rawNewBounds.lowerInclusive, conservativeUpperDisjoint: rawNewBounds.conservativeUpperDisjoint }
				: typeof effNew === "number"
					? {
							lowerInclusive: effNew,
							conservativeUpperDisjoint: isReasoningUncertain ? effNew + reasoningTok : effNew,
						}
					: null;
		const effectiveGrossTokensBounds: TokenBoundsPair | null =
			rawGrossBounds
				? { lowerInclusive: rawGrossBounds.lowerInclusive, conservativeUpperDisjoint: rawGrossBounds.conservativeUpperDisjoint }
				: typeof effGross === "number"
					? {
							lowerInclusive: effGross,
							conservativeUpperDisjoint: isReasoningUncertain ? effGross + reasoningTok : effGross,
						}
					: null;
		const effectiveTokensBoundedOnly =
			effectiveNewTokensExact === null && effectiveNewTokensBounds !== null;

		const exclusionReasons: string[] = [];
		const isSimulated = rec.sourceKind === "synthetic_fixture";
		const hasLabCausalCompromise = histCorrs.some(
			(h) =>
				h.causalInterpretationCompromised &&
				h.findings.some(
					(f) =>
						f.category === "prompt_verifier_ambiguity" ||
						f.category === "execute_code_mode_telemetry_blindspot" ||
						f.category === "workspace_instruction_leak" ||
						f.category === "sandbox_permission_block",
				),
		);
		const hasTelemetryCorruptionOrBlindspot = histCorrs.some(
			(h) =>
				h.findings.some(
					(f) => f.category === "execute_code_mode_telemetry_blindspot",
				),
		);
		const effPass = reconciledOutcome.effectiveVerifiedPass;
		const isIncompleteOrUnknown =
			reconciledOutcome.conflictingVerifiers ||
			effPass === null ||
			rec.outcome.processTermination === "reactive_limit_abort" ||
			rec.outcome.processTermination === "preventive_gate_blocked" ||
			rateLimited429;

		const provenance =
			rec.provenance === "service_window_unpinned" || rec.provenance === "revision_pinned"
				? rec.provenance
				: ("unclassified" as const);
		const isServiceWindow = provenance === "service_window_unpinned";
		countsByProvenance[provenance] = (countsByProvenance[provenance] ?? 0) + 1;

		let bucket: NormalizedEvidenceBucket;
		if (isServiceWindow) {
			bucket = "service_window_descriptive_only";
			exclusionReasons.push(
				"service_window_unpinned: descriptive-only window observation; excluded from causal/quality/consumption/availability learning and policy promotion.",
			);
			incExclusion("service_window_unpinned_descriptive_only");
			quarantinedEntries.push({
				experienceId: rec.experienceId,
				milestone,
				reason: "service_window_unpinned_descriptive_only",
			});
		} else if (isSimulated) {
			bucket = "simulated_or_synthetic";
			exclusionReasons.push("Synthetic fixture excluded from real empirical model estimation.");
			incExclusion("synthetic_fixture");
			quarantinedEntries.push({
				experienceId: rec.experienceId,
				milestone,
				reason: "synthetic_fixture",
			});
		} else if (hasLabCausalCompromise) {
			bucket = "compromised_excluded_from_causal";
			exclusionReasons.push(
				"Excluded from causal/ablation claims due to verified lab/observability/sandbox defect in HistoricalEvidenceCorrectionRecord.",
			);
			incExclusion("compromised_excluded_from_causal");
			quarantinedEntries.push({
				experienceId: rec.experienceId,
				milestone,
				reason: "compromised_excluded_from_causal",
			});
		} else if (reconciledOutcome.conflictingVerifiers) {
			bucket = "incomplete_or_unknown";
			exclusionReasons.push(
				"Conflicting external/internal verifiers or tampered verifier quarantined from clean quality learning.",
			);
			incExclusion("conflicting_verifiers");
			quarantinedEntries.push({
				experienceId: rec.experienceId,
				milestone,
				reason: "conflicting_verifiers",
			});
		} else if (isIncompleteOrUnknown) {
			bucket = "incomplete_or_unknown";
			exclusionReasons.push(
				rateLimited429
					? "Provider HTTP 429 rate-limit separated as availability evidence, not model quality pass/fail."
					: deferredFutureVerdictRedacted
						? "Execution observed before cutoff while external verdict occurred later; preserved for consumption/availability without quality leakage."
						: "Incomplete verification or controller interruption kept separate from verified pass/fail.",
			);
			incExclusion(
				rateLimited429
					? "provider_rate_limit_http_429"
					: rec.outcome.processTermination === "reactive_limit_abort"
						? "reactive_limit_abort"
						: rec.outcome.processTermination === "preventive_gate_blocked"
							? "preventive_gate_blocked"
							: "unverified_or_abstained",
			);
		} else if (telCorrs.length > 0 || histCorrs.length > 0 || verRecs.length > 0) {
			bucket = "corrected_observed";
		} else {
			bucket = "observed_clean";
		}

		const causalEligible =
			!isServiceWindow &&
			(bucket === "observed_clean" || bucket === "corrected_observed");
		const hasConsumptionTelemetry =
			effNew !== null || effGross !== null || effLat !== null;
		const eligibilityDimensions: ExperienceEligibilityDimensions = {
			qualityEligible:
				!isServiceWindow &&
				!isSimulated &&
				!hasLabCausalCompromise &&
				!reconciledOutcome.conflictingVerifiers &&
				!rateLimited429 &&
				rec.outcome.processTermination !== "reactive_limit_abort" &&
				rec.outcome.processTermination !== "preventive_gate_blocked" &&
				effPass !== null,
			consumptionEligible:
				!isServiceWindow &&
				!isSimulated &&
				hasConsumptionTelemetry &&
				!rateLimited429 &&
				rec.outcome.processTermination !== "reactive_limit_abort" &&
				rec.outcome.processTermination !== "preventive_gate_blocked" &&
				(!hasTelemetryCorruptionOrBlindspot || telCorrs.length > 0 || effNew !== null),
			availabilityEligible: !isServiceWindow && !isSimulated,
			causalEligible,
		};
		countsByBucket[bucket] += 1;
		countsByAttribution[attribution] += 1;
		countsByMilestone[milestone] = (countsByMilestone[milestone] ?? 0) + 1;
		countsByEffectiveModality[modality] = (countsByEffectiveModality[modality] ?? 0) + 1;
		reconciledVerificationCounts[reconciledOutcome.effectiveOutcomeStatus] += 1;

		normalizedEntries.push({
			record: rec,
			bucket,
			provenance,
			canonicalModel,
			provider,
			harness,
			modality,
			rawRecordedModality: modalityInfo.rawRecordedModality,
			modalitySource: modalityInfo.modalitySource,
			milestone,
			taskFamily,
			resolverVersion,
			compressorVersion,
			backpackFingerprint,
			modelRevision:
				typeof rec.configuration.modelRevision === "string" && rec.configuration.modelRevision.trim()
					? rec.configuration.modelRevision.trim()
					: null,
			sessionState,
			failureAttribution: attribution,
			providerRateLimited429: rateLimited429,
			causalEligible,
			causalityDemonstrated: false,
			eligibilityDimensions,
			reconciledOutcome,
			deferredFutureVerdictRedacted,
			telemetryAdjusted: telCorrs.length > 0,
			effectiveNewTokens: effectiveNewTokensExact,
			effectiveNewTokensExact,
			effectiveNewTokensBounds,
			effectiveGrossTokens: effectiveGrossTokensExact,
			effectiveGrossTokensExact,
			effectiveGrossTokensBounds,
			effectiveTokensBoundedOnly,
			effectiveLatencyMs: effLat,
			activeCorrections: histCorrs,
			appliedTelemetryCorrections: telCorrs,
			exclusionReasons,
		});
	}

	normalizedEntries.sort((a, b) => {
		const diff = Date.parse(a.record.recordedAt) - Date.parse(b.record.recordedAt);
		if (diff !== 0) return diff;
		const seqA = expSeqMap?.get(a.record.experienceId);
		const seqB = expSeqMap?.get(b.record.experienceId);
		if (typeof seqA === "number" && typeof seqB === "number" && seqA !== seqB) {
			return seqA - seqB;
		}
		return a.record.experienceId.localeCompare(b.record.experienceId);
	});

	const inventory: CorpusRecoveryInventory = {
		foundTotal: recoveredDataset ? recoveredDataset.baseInventoryCounts.foundTotal : rawExperiences.length,
		recoveredUniqueCount: admittedExperiences.length,
		duplicateIdsRemoved,
		compositeDuplicatesFlagged: recoveredDataset?.baseInventoryCounts.compositeDuplicatesFlagged ?? [],
		quarantinedEntries,
		missingEvidenceEntries: recoveredDataset?.baseInventoryCounts.missingEvidenceEntries ?? [],
		exclusionBreakdown,
		countsByMilestone,
		countsByEffectiveModality,
		reconciledVerificationCounts,
		ignoredCorruptedRecords: ignoredCorruptedCorrections,
		billingLedgerSummary: recoveredDataset?.baseInventoryCounts.billingLedgerSummary ?? {
			totalRecords: 0,
			totalImmediatelyObservedUsd: null,
			totalPendingReconciliationUsd: null,
			totalSettledCreditsLaterUsd: null,
			totalAdditionalMonetarySpendUsd: null,
			ambiguousAttributionCount: 0,
			doesNotAutoRetryOrMutateBudgets: true,
		},
	};

	return {
		normalizedEntries,
		countsByBucket,
		countsByProvenance,
		countsByAttribution,
		ignoredCorruptedCorrections,
		inventory,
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
	readonly modality?: string | null;
	readonly taskFamily?: string | null;
	readonly resolverVersion?: string | null;
	readonly compressorVersion?: string | null;
	readonly backpackFingerprint?: string | null;
	readonly modelRevision?: string | null;
	readonly sessionState?: string | null;
	readonly minEvidenceSamples?: number;
}

export type PredictionStratumGroupingScope =
	| "exact_context_stratum"
	| "same_modality_broadened_context"
	| "exact_harness_provider_model_no_subaxes"
	| "same_harness_canonical_model_same_modality"
	| "cross_modality_or_cross_provider_blocked"
	| "none";

export interface DeterministicOutcomePrediction {
	readonly sufficientEvidence: boolean;
	readonly eligibleOutcomeSampleSize: number;
	readonly totalMatchedRecordsIncludingAvailability: number;
	readonly matchPrecision:
		| "exact_stratum_full"
		| "exact_harness_provider_model"
		| "same_harness_canonical_model"
		| "task_and_route_only"
		| "none";
	readonly groupingScope: PredictionStratumGroupingScope;
	readonly precisionDowngradeReasons: readonly string[];
	readonly explicitUncertaintyWarnings: readonly string[];
	readonly confidenceGrade: ConfidenceGrade;
	readonly successProbability: {
		readonly observedRate: number;
		readonly wilsonLowerBound95: number | null;
		readonly passes: number;
		readonly total: number;
	} | null;
	readonly newTokens: PredictiveRangeSummary | null;
	readonly newTokensBounds?: {
		readonly lowerInclusive: PredictiveRangeSummary;
		readonly conservativeUpperDisjoint: PredictiveRangeSummary;
	} | null;
	readonly grossTokens: PredictiveRangeSummary | null;
	readonly grossTokensBounds?: {
		readonly lowerInclusive: PredictiveRangeSummary;
		readonly conservativeUpperDisjoint: PredictiveRangeSummary;
	} | null;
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
	const qModality = query.modality && query.modality.trim() ? query.modality.trim().toLowerCase() : null;
	const qTaskFamily = query.taskFamily ?? null;
	const qResolverVersion = query.resolverVersion ?? null;
	const qCompressorVersion = query.compressorVersion ?? null;
	const qBackpackFingerprint = query.backpackFingerprint ?? null;
	const qSessionState = query.sessionState && query.sessionState !== "unknown" ? query.sessionState : null;
	const normalizeRevision = (v: string | null | undefined): string | null => {
		const t = typeof v === "string" ? v.trim().toLowerCase() : "";
		return t && t !== "unknown" ? t : null;
	};
	const qModelRevision = normalizeRevision(query.modelRevision);
	const revisionCompatible = (entryRevision: string | null): boolean =>
		normalizeRevision(entryRevision) === qModelRevision;
	const hasSubAxes = Boolean(
		qTaskFamily || qResolverVersion || qCompressorVersion || qBackpackFingerprint || qSessionState,
	);

	const nonSimEntries = corpus.normalizedEntries.filter(
		(e) =>
			e.bucket !== "simulated_or_synthetic" &&
			e.bucket !== "compromised_excluded_from_causal" &&
			e.bucket !== "counterfactual_unobserved" &&
			e.bucket !== "service_window_descriptive_only",
	);

	// 1. Provider availability tracks all non-synthetic, non-counterfactual attempts carrying availability signal (including HTTP 429)
	const providerAvailabilityRuns = corpus.normalizedEntries.filter(
		(e) =>
			e.eligibilityDimensions.availabilityEligible &&
			(e.provider === qProvider ||
				(e.record.configuration.effectiveProvider ?? "").toLowerCase() === qProvider),
	);
	const rateLimit429Count = providerAvailabilityRuns.filter((e) => e.providerRateLimited429).length;
	const availabilityRate =
		providerAvailabilityRuns.length > 0
			? Math.round(((providerAvailabilityRuns.length - rateLimit429Count) / providerAvailabilityRuns.length) * 1000) / 1000
			: null;

	// 2. Outcome & consumption strata: NEVER conflate different harnesses/providers OR different modalities (`stock_s0` vs `poda_resolve`)!
	const byTaskAndRoute = nonSimEntries.filter(
		(e) => e.record.task.taskClass === query.taskClass && e.record.configuration.routeClass === query.routeClass,
	);
	const modalityCompatible =
		qModality && qModality !== "unknown"
			? byTaskAndRoute.filter((e) => e.modality === qModality)
			: byTaskAndRoute;
	const modelTupleCandidates = modalityCompatible.filter(
		(e) =>
			e.harness === qHarness &&
			e.provider === qProvider &&
			((e.record.configuration.model ?? "unknown").toLowerCase() === qModelExact || e.canonicalModel === qCanonical),
	);
	const revisionExcludedCount = modelTupleCandidates.filter((e) => !revisionCompatible(e.modelRevision)).length;
	const exactTupleMatches = modelTupleCandidates.filter((e) => revisionCompatible(e.modelRevision));
	const fullStratumMatches = hasSubAxes
		? exactTupleMatches.filter(
				(e) =>
					(!qTaskFamily || e.taskFamily === qTaskFamily) &&
					(!qResolverVersion || e.resolverVersion === qResolverVersion) &&
					(!qCompressorVersion || e.compressorVersion === qCompressorVersion) &&
					(!qBackpackFingerprint || e.backpackFingerprint === qBackpackFingerprint) &&
					(!qSessionState || e.sessionState === qSessionState),
			)
		: exactTupleMatches;
	const sameHarnessCanonMatches = modalityCompatible.filter(
		(e) => e.harness === qHarness && e.canonicalModel === qCanonical && revisionCompatible(e.modelRevision),
	);

	const countEligibleOutcome = (slice: readonly NormalizedExperienceEntry[]) =>
		slice.filter(
			(e) =>
				e.eligibilityDimensions.qualityEligible &&
				e.eligibilityDimensions.causalEligible &&
				getEffectiveVerifiedPass(e) !== null,
		).length;

	let chosenSlice: readonly NormalizedExperienceEntry[] = [];
	let matchPrecision: DeterministicOutcomePrediction["matchPrecision"] = "none";
	let groupingScope: PredictionStratumGroupingScope = "none";
	const precisionDowngradeReasons: string[] = [];
	const explicitUncertaintyWarnings: string[] = [];

	if (revisionExcludedCount > 0) {
		const msg = `Excluded ${revisionExcludedCount} otherwise matching record(s) with a different or unknown model revision (query revision=${qModelRevision ?? "unknown"}); revisions are never treated as automatically equivalent.`;
		precisionDowngradeReasons.push(msg);
		explicitUncertaintyWarnings.push(msg);
	}
	if (hasSubAxes && countEligibleOutcome(fullStratumMatches) >= minSamples) {
		chosenSlice = fullStratumMatches;
		matchPrecision = "exact_stratum_full";
		groupingScope = "exact_context_stratum";
	} else if (exactTupleMatches.length > 0) {
		chosenSlice = exactTupleMatches;
		matchPrecision = "exact_harness_provider_model";
		if (hasSubAxes) {
			groupingScope = "same_modality_broadened_context";
			const msg = `Broadened across taskFamily/resolverVersion/compressorVersion/backpackFingerprint/sessionState within same (modality=${qModality ?? "unspecified"}, harness=${qHarness}, provider=${qProvider}, model=${qCanonical}) to avoid tiny-sample fragmentation; lower precision with explicit uncertainty.`;
			precisionDowngradeReasons.push(msg);
			explicitUncertaintyWarnings.push(msg);
		} else {
			groupingScope = "exact_harness_provider_model_no_subaxes";
		}
	} else if (sameHarnessCanonMatches.length > 0) {
		chosenSlice = sameHarnessCanonMatches;
		matchPrecision = "same_harness_canonical_model";
		groupingScope = "same_harness_canonical_model_same_modality";
		const msg = `Pooled across provider tiers matching canonical model "${qCanonical}" under modality=${qModality ?? "unspecified"} (lower precision; explicit uncertainty).`;
		precisionDowngradeReasons.push(msg);
		explicitUncertaintyWarnings.push(msg);
	} else if (byTaskAndRoute.length > 0) {
		chosenSlice = byTaskAndRoute;
		matchPrecision = "task_and_route_only";
		groupingScope = "cross_modality_or_cross_provider_blocked";
		const msg = qModality
			? `No matched runs under modality=${qModality}; cross-modality/cross-provider history blocked from point prediction.`
			: "No direct harness/provider/model history; cross-provider inference withheld.";
		precisionDowngradeReasons.push(msg);
		explicitUncertaintyWarnings.push(msg);
	}

	const eligibleOutcomeRuns = chosenSlice.filter(
		(e) =>
			e.eligibilityDimensions.qualityEligible &&
			e.eligibilityDimensions.causalEligible &&
			getEffectiveVerifiedPass(e) !== null,
	);
	// Consumption summaries can use all telemetry-clean runs in the chosen slice (`consumptionEligible`)
	const consumptionRuns = chosenSlice.filter((e) => e.eligibilityDimensions.consumptionEligible);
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
			`No direct empirical history for (${qHarness}, ${qProvider}, ${qCanonical}, modality=${qModality ?? "unspecified"}); cross-provider/cross-modality inference withheld.`,
		);
	}
	if (nOutcome < minSamples) {
		abstentionReasons.push(
			`Insufficient causal sample size (n=${nOutcome} < required minSamples=${minSamples}); numeric predictions withheld as null.`,
		);
	}

	const sufficientEvidence =
		nOutcome >= minSamples &&
		(matchPrecision === "exact_stratum_full" ||
			matchPrecision === "exact_harness_provider_model" ||
			matchPrecision === "same_harness_canonical_model");

	if (!sufficientEvidence) {
		return {
			sufficientEvidence: false,
			eligibleOutcomeSampleSize: nOutcome,
			totalMatchedRecordsIncludingAvailability: chosenSlice.length,
			matchPrecision,
			groupingScope,
			precisionDowngradeReasons,
			explicitUncertaintyWarnings,
			confidenceGrade: classifyConfidenceGrade(nOutcome),
			successProbability: null,
			newTokens: null,
			newTokensBounds: null,
			grossTokens: null,
			grossTokensBounds: null,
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

	const passes = eligibleOutcomeRuns.filter((e) => getEffectiveVerifiedPass(e) === true).length;
	const observedRate = Math.round((passes / nOutcome) * 1000) / 1000;
	const wilsonLower = computeWilsonLowerBound95(passes, nOutcome);

	const exactNewSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveNewTokensExact).filter((v): v is number => v !== null),
	);
	const exactGrossSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveGrossTokensExact).filter((v): v is number => v !== null),
	);
	const newLowerSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveNewTokensBounds?.lowerInclusive).filter((v): v is number => typeof v === "number"),
	);
	const newUpperSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveNewTokensBounds?.conservativeUpperDisjoint).filter((v): v is number => typeof v === "number"),
	);
	const grossLowerSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveGrossTokensBounds?.lowerInclusive).filter((v): v is number => typeof v === "number"),
	);
	const grossUpperSummary = summarizeNumericSeries(
		consumptionRuns.map((e) => e.effectiveGrossTokensBounds?.conservativeUpperDisjoint).filter((v): v is number => typeof v === "number"),
	);
	const hasBoundedTokenRuns = consumptionRuns.some((e) => e.effectiveTokensBoundedOnly);
	if (hasBoundedTokenRuns) {
		explicitUncertaintyWarnings.push(
			"Some or all matched runs carry bounded tokens (`reasoningInclusionUncertain`); exact point summary kept null where uncertain and conservative [lowerInclusive, upperDisjoint] bounds are exposed.",
		);
	}

	const q5hVals: number[] = [];
	const qWkVals: number[] = [];
	for (const e of consumptionRuns) {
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
		groupingScope,
		precisionDowngradeReasons,
		explicitUncertaintyWarnings,
		confidenceGrade: classifyConfidenceGrade(nOutcome),
		successProbability: {
			observedRate,
			wilsonLowerBound95: wilsonLower,
			passes,
			total: nOutcome,
		},
		newTokens: hasBoundedTokenRuns && !exactNewSummary ? null : exactNewSummary,
		newTokensBounds:
			newLowerSummary && newUpperSummary
				? { lowerInclusive: newLowerSummary, conservativeUpperDisjoint: newUpperSummary }
				: null,
		grossTokens: hasBoundedTokenRuns && !exactGrossSummary ? null : exactGrossSummary,
		grossTokensBounds:
			grossLowerSummary && grossUpperSummary
				? { lowerInclusive: grossLowerSummary, conservativeUpperDisjoint: grossUpperSummary }
				: null,
		latencyMs: summarizeNumericSeries(
			consumptionRuns.map((e) => e.effectiveLatencyMs).filter((v): v is number => v !== null),
		),
		meteredCostUsd: summarizeNumericSeries(
			consumptionRuns.map((e) => e.record.consumption.meteredCostUsd).filter((v): v is number => v !== null),
		),
		apiEquivalentUsd: summarizeNumericSeries(
			consumptionRuns.map((e) => e.record.consumption.apiEquivalentUsd).filter((v): v is number => v !== null),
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
		rationale: `Predicted conservatively from n=${nOutcome} ${matchPrecision} (${groupingScope}) run(s) (${passes}/${nOutcome} verified pass, Wilson95 LB=${wilsonLower ?? "null"}); descriptive min/max only, not calibrated PIs.`,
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

export interface CandidatePrivacyGuarantees {
	readonly egress: "local_only" | "remote";
	readonly localOnlyEgressVerified: boolean;
	readonly noTrainingVerified: boolean;
	readonly zdrVerified: boolean;
	readonly retentionPolicySummary: "zero_retention" | "bounded_retention" | "open_or_unknown";
	readonly attestedFrom:
		| "explicit_override"
		| "catalog_verified"
		| "local_loopback_verified"
		| "tariff_only_unproven"
		| "unverified";
}

export interface CommandCodeResidualInspection {
	readonly inspected: boolean;
	readonly homeDir: string | null;
	readonly projectPath: string | null;
	readonly activeUserMcps: readonly string[];
	readonly projectMcpJsonPresent: boolean;
	readonly recursiveOrchestratorMcpPresent: boolean;
	readonly agentsMdPresent: boolean;
	readonly configJsonPresent: boolean;
	readonly cliSupportsNoMcpFlag: boolean;
	readonly supportsDedicatedHomeIsolation: true;
	readonly envZdrFlag: "CMD_ZDR=1";
	readonly apiKeyEnvVar: "COMMAND_CODE_API_KEY";
	readonly gatewayCompatibleViaOpenCode: boolean;
	readonly residualsDetected: readonly string[];
	readonly effectiveIsolation: CapsuleIsolationLevel;
}

export interface CommandCodeAccessModeComparisonEntry {
	readonly accessModeId: string;
	readonly harness: string;
	readonly transportKind: "cli_process" | "gateway_openai_compatible" | "gateway_anthropic_incompatible";
	readonly npmPackageOrCli: string;
	readonly endpointBaseUrl: string;
	readonly modelCountDiscoveredOnHost: number;
	readonly capsuleIsolation: CapsuleIsolationLevel | "incompatible";
	readonly supportsDedicatedHomeIsolation: boolean;
	readonly mcpSuppressionMechanism: string;
	readonly quotaSource: string;
	readonly identityPrefixMustStaySeparate: string;
}

export interface CandidateEconomicBreakdown {
	readonly estimatedApiSpendUsd: number | null;
	readonly marginalSubscriptionUsdEq: number;
	readonly quotaScarcityPenaltyUsdEq: number;
	readonly cacheSwitchLossUsdEq: number;
	readonly expectedReworkAnd429DelayPenaltyUsdEq: number;
	readonly expectedQualityProbability: number;
	readonly expectedCostPerVerifiedPassUsdEq: number | null;
	readonly economicUtilityScore: number;
	readonly quotaResetWaitSeconds: number | null;
}

export interface PrivacyAttestationOverride {
	readonly noTrainingVerified: boolean;
	readonly zdrVerified: boolean;
}

export interface EvaluatedProviderCandidate {
	readonly candidateId: string;
	readonly harness: string;
	readonly provider: string;
	readonly profileModel: string;
	readonly canonicalModel: string;
	readonly billingModel: BillingModel | "local";
	readonly billingKind: BillingKind;
	readonly billingAndTariffVerified: boolean;
	readonly privacyPolicy: ModelDataPolicy | "local_verified" | "tariff_verified_privacy_unproven";
	readonly privacyGuarantees: CandidatePrivacyGuarantees;
	readonly capsuleIsolation: CapsuleIsolationLevel;
	readonly isolationResiduals: readonly string[];
	readonly pricingPer1M: { input: number | null; output: number | null; cachedRead: number | null };
	readonly quotaRemainingPct: { window5h: number | null; week: number | null };
	readonly providerAvailabilityRate: number | null;
	readonly reachedStage: CandidateReadinessStage;
	readonly stagePass: Record<CandidateReadinessStage, boolean>;
	readonly blockingReasons: readonly string[];
	readonly warnings: readonly string[];
	readonly axesVsBaseline: CandidateTransitionAxes;
	readonly expectedScore: number | null;
	readonly economicBreakdown: CandidateEconomicBreakdown | null;
	readonly commercialNameWarning: string | null;
}

export interface MultiProviderSelectionRequest {
	readonly dataClass: DataClass;
	readonly taskClass: TaskClass;
	readonly requiresMcpIsolation?: boolean;
	/** Default true: reject CommandCode if host ~/.commandcode/mcp.json carries active MCPs (e.g., idu-pi) without isolation. */
	readonly disallowRecursiveOrchestratorMcp?: boolean;
	readonly verifiedCommandCodeResidualsClean?: boolean;
	readonly commandCodeResiduals?: CommandCodeResidualInspection;
	readonly minIsolationLevel?: CapsuleIsolationLevel;
	readonly minQuotaReservePct?: number;
	readonly allowFreeWithUnverifiedRetention?: boolean;
	/** Default true (matches DEFAULT_ADVISOR_POLICY.requireZdrForPrivate): requires verified ZDR + no-training on BOTH D1 & D2. */
	readonly requireZdrForPrivate?: boolean;
	readonly requireVerifiedNoTraining?: boolean;
	readonly requireVerifiedZdr?: boolean;
	/** Default false: internal `data-tiers.ts` catalog declarations do NOT count as contractual ZDR/no-training for private D1/D2. */
	readonly allowInternalCatalogPrivacyInference?: boolean;
	readonly verifiedPrivacyOverrides?: Record<string, PrivacyAttestationOverride>;
	readonly maxMeteredInputPer1M?: number;
	readonly maxBudgetUsd?: number;
	readonly estimatedTurnNewTokens?: number;
	readonly estimatedTurnCachedReadTokens?: number;
	readonly estimatedTurnOutputTokens?: number;
	readonly estimatedSubscriptionMarginalUsd?: number;
	readonly cacheSwitchPrefixTokens?: number;
	readonly baseline?: {
		readonly harness: string;
		readonly provider: string;
		readonly model: string;
		readonly effort?: ReasoningEffort | null;
	};
	readonly targetEffort?: ReasoningEffort | null;
	readonly candidates: readonly DiscoveredModelCandidate[];
	readonly availableClis: ReadonlySet<string>;
	/** Explicit non-remote loopback/IPC proof; NEVER populated solely from liveEndpointQueried. */
	readonly verifiedLocalEgressProviders?: ReadonlySet<string>;
	/** Legacy alias treated identically to verifiedLocalEgressProviders; liveEndpointQueried alone stays rejected. */
	readonly verifiedLocalProviders?: ReadonlySet<string>;
	readonly providers?: readonly ProviderAuthSummary[];
	readonly quotas?: readonly QuotaSnapshot[];
	readonly corpus?: SupervisedExperienceCorpus;
}

/**
 * Inspects CommandCode (`cmdc`) capsule residuals on host without reading any secret values or tokens.
 * Reads only server names from `~/.commandcode/mcp.json` and file presence of `AGENTS.md` / `config.json`.
 */
export function inspectCommandCodeResiduals(options?: {
	homeDir?: string;
	projectPath?: string;
	declaredActiveMcps?: readonly string[];
	projectMcpJsonPresent?: boolean;
	agentsMdPresent?: boolean;
	configJsonPresent?: boolean;
	verifiedClean?: boolean;
}): CommandCodeResidualInspection {
	if (options?.verifiedClean) {
		return {
			inspected: true,
			homeDir: options.homeDir ?? null,
			projectPath: options.projectPath ?? null,
			activeUserMcps: [],
			projectMcpJsonPresent: false,
			recursiveOrchestratorMcpPresent: false,
			agentsMdPresent: false,
			configJsonPresent: false,
			cliSupportsNoMcpFlag: false,
			supportsDedicatedHomeIsolation: true,
			envZdrFlag: "CMD_ZDR=1",
			apiKeyEnvVar: "COMMAND_CODE_API_KEY",
			gatewayCompatibleViaOpenCode: true,
			residualsDetected: [],
			effectiveIsolation: "stock_with_residuals",
		};
	}

	let activeUserMcps: string[] = [...(options?.declaredActiveMcps ?? [])];
	let agentsMdPresent = options?.agentsMdPresent ?? false;
	let configJsonPresent = options?.configJsonPresent ?? false;
	let projectMcpJsonPresent = options?.projectMcpJsonPresent ?? false;

	if (options?.homeDir && activeUserMcps.length === 0 && options.declaredActiveMcps === undefined) {
		const cmdDir = join(options.homeDir, ".commandcode");
		const mcpPath = join(cmdDir, "mcp.json");
		if (existsSync(mcpPath)) {
			try {
				const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
				activeUserMcps = Object.keys(parsed.mcpServers ?? {});
			} catch {
				activeUserMcps = ["unparseable_mcp_json"];
			}
		}
		agentsMdPresent = existsSync(join(cmdDir, "AGENTS.md"));
		configJsonPresent = existsSync(join(cmdDir, "config.json"));
	}
	if (options?.projectPath && options.projectMcpJsonPresent === undefined) {
		projectMcpJsonPresent = existsSync(join(options.projectPath, ".mcp.json"));
	}

	const recursiveOrchestratorMcpPresent = activeUserMcps.some((m) => /idu[-_]?pi/i.test(m));
	const residualsDetected: string[] = [];
	if (activeUserMcps.length > 0) {
		residualsDetected.push(
			`Active .commandcode/mcp.json servers cannot be suppressed via cmdc CLI flags without dedicated HOME/USERPROFILE: ${activeUserMcps.join(", ")}.`,
		);
	}
	if (projectMcpJsonPresent) {
		residualsDetected.push(
			"Project-level .mcp.json loads in cmdc v1.96.1 even under dedicated HOME/USERPROFILE (lacks --no-mcp CLI flag).",
		);
	}
	if (recursiveOrchestratorMcpPresent) {
		residualsDetected.push("Recursive orchestrator MCP `idu-pi` remains exposed in mcp.json.");
	}
	if (agentsMdPresent) {
		residualsDetected.push("Global .commandcode/AGENTS.md remains present on disk.");
	}
	if (configJsonPresent) {
		residualsDetected.push("Global .commandcode/config.json defaults remain present on disk.");
	}

	return {
		inspected: options?.homeDir !== undefined || options?.declaredActiveMcps !== undefined,
		homeDir: options?.homeDir ?? null,
		projectPath: options?.projectPath ?? null,
		activeUserMcps,
		projectMcpJsonPresent,
		recursiveOrchestratorMcpPresent,
		agentsMdPresent,
		configJsonPresent,
		cliSupportsNoMcpFlag: false,
		supportsDedicatedHomeIsolation: true,
		envZdrFlag: "CMD_ZDR=1",
		apiKeyEnvVar: "COMMAND_CODE_API_KEY",
		gatewayCompatibleViaOpenCode: true,
		residualsDetected,
		effectiveIsolation: residualsDetected.length > 0 ? "partial" : "stock_with_residuals",
	};
}

/**
 * Summarizes offline-verified differences between accessing CommandCode directly via `cmdc`
 * vs through compatible/incompatible gateway harnesses (`opencode`, `pi`).
 */
export function buildCommandCodeAccessModeComparison(): readonly CommandCodeAccessModeComparisonEntry[] {
	return [
		{
			accessModeId: "cmdc-host-cli",
			harness: "commandcode",
			transportKind: "cli_process",
			npmPackageOrCli: "cmdc v1.96.1 (--no-skills --no-plugins --safe-mode)",
			endpointBaseUrl: "https://api.commandcode.ai",
			modelCountDiscoveredOnHost: 134,
			capsuleIsolation: "partial",
			supportsDedicatedHomeIsolation: true,
			mcpSuppressionMechanism: "NONE on shared host (~/.commandcode/mcp.json loads engram, idu-pi, blender)",
			quotaSource: "GET https://api.commandcode.ai/alpha/billing/credits (5h & weekly windows)",
			identityPrefixMustStaySeparate: "commandcode:command-code:<model>",
		},
		{
			accessModeId: "cmdc-isolated-home-cli",
			harness: "commandcode",
			transportKind: "cli_process",
			npmPackageOrCli: "cmdc v1.96.1 with isolated HOME/USERPROFILE + COMMAND_CODE_API_KEY",
			endpointBaseUrl: "https://api.commandcode.ai",
			modelCountDiscoveredOnHost: 134,
			capsuleIsolation: "stock_with_residuals",
			supportsDedicatedHomeIsolation: true,
			mcpSuppressionMechanism: "Verified offline: `cmdc mcp list` reports 0 servers under clean HOME/USERPROFILE; still check absence of `<projectPath>/.mcp.json`",
			quotaSource: "Shared CommandCode account credits (5h & weekly windows)",
			identityPrefixMustStaySeparate: "commandcode:isolated_home:<model>",
		},
		{
			accessModeId: "opencode-commandcode-gateway",
			harness: "opencode",
			transportKind: "gateway_openai_compatible",
			npmPackageOrCli: "opencode v2.5.1 + @ai-sdk/openai-compatible (provider.commandcode)",
			endpointBaseUrl: "https://api.commandcode.ai/provider/v1",
			modelCountDiscoveredOnHost: 63,
			capsuleIsolation: "certified",
			supportsDedicatedHomeIsolation: true,
			mcpSuppressionMechanism: "OpenCode XDG capsule (`OPENCODE_CONFIG`) isolates S0 and selective S1 MCPs without reading ~/.commandcode/mcp.json",
			quotaSource: "Shared CommandCode account credits (NOT exposed by OpenCode headless status)",
			identityPrefixMustStaySeparate: "opencode:commandcode:<model>",
		},
		{
			accessModeId: "opencode-commandcode-anth-gateway",
			harness: "opencode",
			transportKind: "gateway_anthropic_incompatible",
			npmPackageOrCli: "opencode v2.5.1 + @ai-sdk/anthropic (provider.commandcode-anth)",
			endpointBaseUrl: "https://api.commandcode.ai/provider/v1",
			modelCountDiscoveredOnHost: 8,
			capsuleIsolation: "incompatible",
			supportsDedicatedHomeIsolation: true,
			mcpSuppressionMechanism: "Blocked by src/fleets.ts:992 (@ai-sdk/anthropic incompatible with commandcode.ai gateway)",
			quotaSource: "Shared CommandCode account credits (unusable route)",
			identityPrefixMustStaySeparate: "opencode:commandcode-anth:<model>",
		},
		{
			accessModeId: "pi-commandcode-gateway",
			harness: "pi",
			transportKind: "gateway_openai_compatible",
			npmPackageOrCli: "pi (~/.pi/agent/models.json, api: openai-completions)",
			endpointBaseUrl: "https://api.commandcode.ai/provider/v1",
			modelCountDiscoveredOnHost: 63,
			capsuleIsolation: "stock_with_residuals",
			supportsDedicatedHomeIsolation: true,
			mcpSuppressionMechanism: "Pi agent config directory (`--no-extensions` / isolated PI_CODING_AGENT_DIR)",
			quotaSource: "Shared CommandCode account credits",
			identityPrefixMustStaySeparate: "pi:commandcode:<model>",
		},
	];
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
): { window5h: number | null; week: number | null; resetsInSeconds: number | null } {
	const snap = quotas.find((q) => q.harness === harness || q.source === harness);
	if (!snap || snap.stale) return { window5h: null, week: null, resetsInSeconds: null };
	let w5: number | null = null;
	let wk: number | null = null;
	let minResetSec: number | null = null;
	for (const meter of Object.values(snap.meters)) {
		const win5 = meter.windows["5h"];
		if (typeof win5?.remainingPercent === "number") {
			w5 = w5 === null ? win5.remainingPercent : Math.min(w5, win5.remainingPercent);
			if (typeof win5.resetsInSeconds === "number") {
				minResetSec = minResetSec === null ? win5.resetsInSeconds : Math.min(minResetSec, win5.resetsInSeconds);
			}
		}
		const winWk = meter.windows.week;
		if (typeof winWk?.remainingPercent === "number") {
			wk = wk === null ? winWk.remainingPercent : Math.min(wk, winWk.remainingPercent);
		}
	}
	return { window5h: w5, week: wk, resetsInSeconds: minResetSec };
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

const VERIFIED_ZDR_CATALOG_ROUTES = new Set([
	"opencode/deepseek-v4.1-flash-free",
	"opencode/hy4-flash-free",
]);

const VERIFIED_NOTRAINING_ONLY_CATALOG_ROUTES = new Set([
	"opencode/muse-ember-1.1-free",
	"opencode-go/muse-ember-1.1-free",
]);

/**
 * Evaluates full candidate economic utility combining marginal subscription/quota scarcity,
 * reset wait time, API price, expected quality (`wilsonLowerBound95` / prior), cache switch loss,
 * and rework/429 availability penalty — with NO dogmatic bias toward free or ultra-cheap models.
 */
export function evaluateEconomicCandidateScore(params: {
	billingKind: BillingKind;
	inPricePer1M: number | null;
	outPricePer1M: number | null;
	cachedReadPer1M: number | null;
	quotaRemainingPct: { window5h: number | null; week: number | null; resetsInSeconds: number | null };
	providerAvailabilityRate: number | null;
	expectedQualityProb: number;
	isolation: CapsuleIsolationLevel;
	estimatedNewTokens: number;
	estimatedCachedReadTokens: number;
	estimatedOutputTokens: number;
	marginalSubscriptionUsd: number;
	switchLossTokens: number;
}): CandidateEconomicBreakdown {
	const apiSpend =
		params.billingKind === "local" || params.billingKind === "free" || params.billingKind === "subscription"
			? 0
			: params.inPricePer1M !== null && params.outPricePer1M !== null
				? (params.estimatedNewTokens * params.inPricePer1M +
						params.estimatedCachedReadTokens * (params.cachedReadPer1M ?? params.inPricePer1M * 0.2) +
						params.estimatedOutputTokens * params.outPricePer1M) /
					1_000_000
				: null;

	const marginalSub = params.billingKind === "subscription" ? params.marginalSubscriptionUsd : 0;

	// Quota scarcity rises steeply when 5h or weekly reserve is tight AND reset wait is long
	let scarcityPenalty = 0;
	if (params.billingKind === "subscription") {
		const w5 = params.quotaRemainingPct.window5h;
		const wk = params.quotaRemainingPct.week;
		const minRem = w5 !== null && wk !== null ? Math.min(w5, wk) : (w5 ?? wk ?? 50);
		const resetFactor =
			typeof params.quotaRemainingPct.resetsInSeconds === "number"
				? 1 + Math.min(1, params.quotaRemainingPct.resetsInSeconds / 14_400)
				: 1.25;
		if (minRem < 50) {
			scarcityPenalty = Math.round(((50 - minRem) / 50) * 0.03 * resetFactor * 10000) / 10000;
		}
	}

	const cacheLossUsdEq =
		params.switchLossTokens > 0 && params.inPricePer1M !== null
			? Math.round(((params.switchLossTokens * params.inPricePer1M) / 1_000_000) * 10000) / 10000
			: params.switchLossTokens > 0
				? 0.004
				: 0;

	const avail = params.providerAvailabilityRate ?? (params.billingKind === "free" ? 0.75 : 0.98);
	const baseDirectCost = (apiSpend ?? 0.015) + marginalSub + scarcityPenalty + cacheLossUsdEq;
	// Rework expected penalty scales with `(1 - q)` + HTTP 429 availability disruption risk
	const reworkMultiplier = 1 / Math.max(0.25, params.expectedQualityProb * avail);
	const expectedReworkAnd429DelayPenaltyUsdEq =
		Math.round(((reworkMultiplier - 1) * Math.max(0.012, baseDirectCost + 0.015) + (1 - avail) * 0.06) * 10000) /
		10000;
	const expectedCostPerVerifiedPassUsdEq =
		apiSpend === null && params.billingKind === "premium_api"
			? null
			: Math.round((baseDirectCost + expectedReworkAnd429DelayPenaltyUsdEq) * 10000) / 10000;

	const isolationBonus = ISOLATION_RANK[params.isolation] * 0.03;
	const rawUtility =
		params.expectedQualityProb * 0.65 +
		avail * 0.45 -
		Math.min(0.65, (expectedCostPerVerifiedPassUsdEq ?? 0.05) * 2.5) +
		isolationBonus;

	return {
		estimatedApiSpendUsd: apiSpend !== null ? Math.round(apiSpend * 100000) / 100000 : null,
		marginalSubscriptionUsdEq: Math.round(marginalSub * 10000) / 10000,
		quotaScarcityPenaltyUsdEq: scarcityPenalty,
		cacheSwitchLossUsdEq: cacheLossUsdEq,
		expectedReworkAnd429DelayPenaltyUsdEq,
		expectedQualityProbability: params.expectedQualityProb,
		expectedCostPerVerifiedPassUsdEq,
		economicUtilityScore: Math.round(rawUtility * 10000) / 10000,
		quotaResetWaitSeconds: params.quotaRemainingPct.resetsInSeconds,
	};
}

/**
 * Evaluates all discovered candidates (free, subscription plans like CommandCode/Codex/OpenCode Go,
 * cheap metered APIs, and local models) across the 5-stage readiness funnel.
 * Enforces strictly:
 * - Positive tariff !== ZDR/no-training privacy attestation.
 * - `liveEndpointQueried` NEVER proves local-only egress.
 * - CommandCode residuals (`mcp.json` / `AGENTS.md`) explicitly checked before eligibility.
 * - Economic evaluation balances expected verified completion quality, marginal/quota/reset cost, cache loss, and 429 risk.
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
	const disallowRecursiveOrchestratorMcp = req.disallowRecursiveOrchestratorMcp ?? true;
	const requireZdrForPrivate = req.requireVerifiedZdr ?? req.requireZdrForPrivate ?? true;
	const allowInternalCatalogPrivacy = req.allowInternalCatalogPrivacyInference ?? false;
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
		// INVARIANT (P04.2): NEVER treat `pAuth.liveEndpointQueried` as sufficient proof of local-only egress!
		const explicitLocalVerified = Boolean(
			req.verifiedLocalEgressProviders?.has(provider) || req.verifiedLocalProviders?.has(provider),
		);
		const localRuntimeVerified = isLocal && explicitLocalVerified;

		const fullRoute = `${provider}/${c.modelId}`.toLowerCase();
		const profileRouteLower = c.profileModel.trim().toLowerCase();
		const candidateId = `${harness}:${provider}:${c.profileModel}`;
		const privOverride =
			req.verifiedPrivacyOverrides?.[candidateId] ??
			req.verifiedPrivacyOverrides?.[c.profileModel] ??
			req.verifiedPrivacyOverrides?.[fullRoute] ??
			null;

		const catalogPolicy: ModelDataPolicy | "local_verified" = isLocal
			? localRuntimeVerified
				? "local_verified"
				: "unverified"
			: classifyModelDataPolicy({ harness, provider, model: c.profileModel });

		const hasPositiveTariff =
			(typeof inPrice === "number" && inPrice > 0) || (typeof outPrice === "number" && outPrice > 0);
		const billingKind = classifyBillingKind(c, inPrice, outPrice);
		const billingAndTariffVerified =
			isLocal || billingKind === "subscription" || billingKind === "free" || inPrice !== null;

		let privacyGuarantees: CandidatePrivacyGuarantees;
		let effectivePrivacyPolicy: ModelDataPolicy | "local_verified" | "tariff_verified_privacy_unproven";

		if (isLocal) {
			privacyGuarantees = {
				egress: "local_only",
				localOnlyEgressVerified: localRuntimeVerified,
				noTrainingVerified: localRuntimeVerified,
				zdrVerified: localRuntimeVerified,
				retentionPolicySummary: localRuntimeVerified ? "zero_retention" : "open_or_unknown",
				attestedFrom: localRuntimeVerified ? "local_loopback_verified" : "unverified",
			};
			effectivePrivacyPolicy = localRuntimeVerified ? "local_verified" : "unverified";
		} else if (privOverride) {
			privacyGuarantees = {
				egress: "remote",
				localOnlyEgressVerified: false,
				noTrainingVerified: privOverride.noTrainingVerified,
				zdrVerified: privOverride.zdrVerified,
				retentionPolicySummary: privOverride.zdrVerified
					? "zero_retention"
					: privOverride.noTrainingVerified
						? "bounded_retention"
						: "open_or_unknown",
				attestedFrom: "explicit_override",
			};
			effectivePrivacyPolicy =
				privOverride.noTrainingVerified && (billingKind === "free" ? true : false)
					? "free-private"
					: privOverride.noTrainingVerified
						? "paid"
						: hasPositiveTariff
							? "tariff_verified_privacy_unproven"
							: "unverified";
		} else if (
			allowInternalCatalogPrivacy &&
			(VERIFIED_ZDR_CATALOG_ROUTES.has(profileRouteLower) || VERIFIED_ZDR_CATALOG_ROUTES.has(fullRoute))
		) {
			privacyGuarantees = {
				egress: "remote",
				localOnlyEgressVerified: false,
				noTrainingVerified: true,
				zdrVerified: true,
				retentionPolicySummary: "zero_retention",
				attestedFrom: "catalog_verified",
			};
			effectivePrivacyPolicy = "free-private";
		} else if (
			allowInternalCatalogPrivacy &&
			(VERIFIED_NOTRAINING_ONLY_CATALOG_ROUTES.has(profileRouteLower) ||
				VERIFIED_NOTRAINING_ONLY_CATALOG_ROUTES.has(fullRoute))
		) {
			privacyGuarantees = {
				egress: "remote",
				localOnlyEgressVerified: false,
				noTrainingVerified: true,
				zdrVerified: false,
				retentionPolicySummary: "bounded_retention",
				attestedFrom: "catalog_verified",
			};
			effectivePrivacyPolicy = "free-private";
		} else if (hasPositiveTariff || catalogPolicy === "paid" || billingKind === "subscription") {
			// INVARIANT (P04.2 / P04.2.1): Positive API tariff or paid subscription alone NEVER proves ZDR or no-training!
			privacyGuarantees = {
				egress: "remote",
				localOnlyEgressVerified: false,
				noTrainingVerified: false,
				zdrVerified: false,
				retentionPolicySummary: "open_or_unknown",
				attestedFrom: "tariff_only_unproven",
			};
			effectivePrivacyPolicy = "tariff_verified_privacy_unproven";
		} else {
			// Internal `data-tiers.ts` catalog comments alone stay `unverified` for private D1/D2 unless explicitly overridden!
			privacyGuarantees = {
				egress: "remote",
				localOnlyEgressVerified: false,
				noTrainingVerified: false,
				zdrVerified: false,
				retentionPolicySummary: "open_or_unknown",
				attestedFrom: "unverified",
			};
			effectivePrivacyPolicy = catalogPolicy;
		}

		let isolation = CAPSULE_ISOLATION_BY_HARNESS[harness] ?? (isLocal ? "certified" : "unsupported");
		const isolationResiduals: string[] = [];
		let cmdcInspection: CommandCodeResidualInspection | null = null;
		if (harness === "commandcode" || harness === "cmdc") {
			cmdcInspection =
				req.commandCodeResiduals ??
				inspectCommandCodeResiduals({
					verifiedClean: req.verifiedCommandCodeResidualsClean,
					declaredActiveMcps: req.verifiedCommandCodeResidualsClean ? [] : ["idu-pi", "engram"],
					agentsMdPresent: !req.verifiedCommandCodeResidualsClean,
					configJsonPresent: !req.verifiedCommandCodeResidualsClean,
				});
			isolation = cmdcInspection.effectiveIsolation;
			isolationResiduals.push(...cmdcInspection.residualsDetected);
		}

		const quotaPct = resolveQuotaPctForCandidate(harness, req.quotas ?? []);

		let providerAvailabilityRate: number | null = null;
		let rateLimitCount = 0;
		if (req.corpus) {
			const pRuns = req.corpus.normalizedEntries.filter(
				(e) =>
					e.eligibilityDimensions.availabilityEligible &&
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

		// Stage 2: available
		let passAvailable = passDiscovered;
		if (isLocal && !localRuntimeVerified) {
			passAvailable = false;
			if (pAuth?.liveEndpointQueried) {
				blockingReasons.push(
					`LIVE_ENDPOINT_QUERIED_NOT_LOCAL_PROOF: provider "${provider}" has liveEndpointQueried=true without explicit loopback/local-only egress attestation.`,
				);
			} else {
				blockingReasons.push(`Local provider "${provider}" runtime and local-only egress are not verified.`);
			}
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

		// Stage 3: verified (pricing/plan known OR contractual privacy attested)
		let passVerified = passAvailable;
		if (!billingAndTariffVerified && effectivePrivacyPolicy === "unverified") {
			passVerified = false;
			blockingReasons.push(`Unverified pricing and privacy terms for "${c.profileModel}" on provider "${provider}".`);
		}
		if (billingKind !== "subscription" && billingKind !== "free" && billingKind !== "local" && inPrice === null) {
			passVerified = false;
			blockingReasons.push(`Missing metered API pricing for "${c.profileModel}".`);
		}
		if (privacyGuarantees.attestedFrom === "tariff_only_unproven") {
			warnings.push(
				`TARIFF_NOT_PRIVACY_PROOF: positive tariff/subscription for "${c.profileModel}" verified billing only, not ZDR/no-training.`,
			);
		}
		if (passVerified) summaryCounts.verified += 1;

		// Stage 4: authorized (data tier D0-D3 + explicit ZDR/no-training + pricing/budget caps)
		let passAuthorized = passVerified;
		if (req.dataClass === "D3") {
			if (!isLocal || !privacyGuarantees.localOnlyEgressVerified) {
				passAuthorized = false;
				blockingReasons.push("PRIVACY_D3_FORBIDDEN: remote or unverified local endpoints prohibited for D3 data.");
			}
		} else if (!isLocal) {
			if (effectivePrivacyPolicy === "open") {
				passAuthorized = false;
				blockingReasons.push(`Open training/retention terms rejected for DataClass ${req.dataClass}.`);
			} else if (req.dataClass === "D2" || (req.dataClass === "D1" && requireZdrForPrivate) || req.requireVerifiedZdr) {
				if (!privacyGuarantees.noTrainingVerified || !privacyGuarantees.zdrVerified) {
					passAuthorized = false;
					blockingReasons.push(
						`PRIVACY_ZDR_AND_NOTRAINING_REQUIRED: ${c.profileModel} lacks verified ZDR/no-training attestation for ${req.dataClass} (tariff=${billingAndTariffVerified}, requireZdrForPrivate=${requireZdrForPrivate}).`,
					);
				}
			} else if (req.dataClass === "D1" || req.requireVerifiedNoTraining) {
				if (!privacyGuarantees.noTrainingVerified && !req.allowFreeWithUnverifiedRetention) {
					passAuthorized = false;
					blockingReasons.push(
						`PRIVACY_NOTRAINING_UNVERIFIED: ${c.profileModel} lacks verified no-training guarantee for DataClass ${req.dataClass} (tariff=${billingAndTariffVerified}).`,
					);
				} else if (
					effectivePrivacyPolicy !== "tariff_verified_privacy_unproven" &&
					!isPolicyAllowed(effectivePrivacyPolicy as ModelDataPolicy, tier)
				) {
					passAuthorized = false;
					blockingReasons.push(`DataClass "${req.dataClass}" (tier "${tier}") refuses "${effectivePrivacyPolicy}".`);
				}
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

		// Stage 5: compatible (capsule isolation + CommandCode residual gate)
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
		if (
			(harness === "commandcode" || harness === "cmdc") &&
			disallowRecursiveOrchestratorMcp &&
			cmdcInspection?.recursiveOrchestratorMcpPresent
		) {
			passCompatible = false;
			blockingReasons.push(
				`COMMANDCODE_RESIDUAL_MCP_EXPOSURE: host mcp.json exposes ${cmdcInspection.activeUserMcps.join(", ")} without CLI suppression flag.`,
			);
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
		let economicBreakdown: CandidateEconomicBreakdown | null = null;
		if (passCompatible) {
			// Compute prior quality if observed in corpus (>= 3 runs), otherwise neutral prior without inventing superiority
			let expectedQualityProb = billingKind === "premium_api" || billingKind === "subscription" ? 0.78 : 0.7;
			if (req.corpus) {
				const candRuns = req.corpus.normalizedEntries.filter(
					(e) =>
						e.eligibilityDimensions.qualityEligible &&
						e.eligibilityDimensions.causalEligible &&
						e.harness === harness &&
						e.provider === provider &&
						e.canonicalModel === canon &&
						e.record.task.taskClass === req.taskClass,
				);
				if (candRuns.length >= 3) {
					const passes = candRuns.filter((e) => e.record.outcome.verifiedPass === true).length;
					expectedQualityProb = computeWilsonLowerBound95(passes, candRuns.length) ?? expectedQualityProb;
				}
			}

			const switchLossTokens =
				(harnessChanged || providerChanged || modelChanged) && req.cacheSwitchPrefixTokens
					? req.cacheSwitchPrefixTokens
					: 0;
			economicBreakdown = evaluateEconomicCandidateScore({
				billingKind,
				inPricePer1M: inPrice,
				outPricePer1M: outPrice,
				cachedReadPer1M: crPrice,
				quotaRemainingPct: quotaPct,
				providerAvailabilityRate,
				expectedQualityProb,
				isolation,
				estimatedNewTokens: req.estimatedTurnNewTokens ?? 20_000,
				estimatedCachedReadTokens: req.estimatedTurnCachedReadTokens ?? 100_000,
				estimatedOutputTokens: req.estimatedTurnOutputTokens ?? 2_500,
				marginalSubscriptionUsd: req.estimatedSubscriptionMarginalUsd ?? 0.015,
				switchLossTokens,
			});

			if (
				typeof req.maxBudgetUsd === "number" &&
				typeof economicBreakdown.estimatedApiSpendUsd === "number" &&
				economicBreakdown.estimatedApiSpendUsd > req.maxBudgetUsd
			) {
				passCompatible = false;
				summaryCounts.compatible -= 1;
				blockingReasons.push(
					`Estimated spend $${economicBreakdown.estimatedApiSpendUsd} exceeds maxBudgetUsd $${req.maxBudgetUsd}.`,
				);
			} else {
				expectedScore = economicBreakdown.economicUtilityScore;
			}
		}

		out.push({
			candidateId,
			harness,
			provider,
			profileModel: c.profileModel,
			canonicalModel: canon,
			billingModel: isLocal ? "local" : c.billingModel,
			billingKind,
			billingAndTariffVerified,
			privacyPolicy: effectivePrivacyPolicy,
			privacyGuarantees,
			capsuleIsolation: isolation,
			isolationResiduals,
			pricingPer1M: { input: inPrice, output: outPrice, cachedRead: crPrice },
			quotaRemainingPct: { window5h: quotaPct.window5h, week: quotaPct.week },
			providerAvailabilityRate,
			reachedStage: passCompatible ? "compatible" : passAuthorized ? "authorized" : reachedStage,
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
			economicBreakdown,
			commercialNameWarning,
		});
	}

	// Strict invariant: eligibility across ALL 5 stages ALWAYS preempts economic utility scoring!
	const orderedCompatible = out
		.filter(
			(c) =>
				c.stagePass.discovered &&
				c.stagePass.available &&
				c.stagePass.verified &&
				c.stagePass.authorized &&
				c.stagePass.compatible,
		)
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
		readonly newTokensBounds?: TokenBoundsPair | null;
		readonly tokensBoundedOnly?: boolean;
		readonly latencyMs: number | null;
	};
	readonly priorSampleCount: number;
	readonly sameTimestampExcludedCount: number;
	readonly excludedDelayedCorrectionsCount: number;
	readonly excludedDeferredVerdictsCount?: number;
	readonly preStepPrediction: DeterministicOutcomePrediction;
	readonly recommendedAction: string;
	readonly recommendedCandidateId: string | null;
	readonly abstained: boolean;
	readonly abstentionReason: string | null;
	readonly discardedAlternatives: ReadonlyArray<{ readonly id: string; readonly reason: string }>;
	readonly epistemicStatus: EpistemicStatus;
	readonly strictNoFutureLeakageVerified: true;
	readonly tieSafeOrderingVerified: true;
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
	readonly tieSafeOrderingVerified: true;
	readonly counterfactualsNeverMarkedObserved: true;
	readonly steps: readonly ChronologicalReplayStep[];
}

/**
 * Evaluates PODA P04.1/P04.2 recommendations step-by-step in strict causal timestamp order:
 * Step `t` receives ONLY prior records strictly earlier than `entries[t].recordedAt`
 * (`Date.parse(p.recordedAt) < Date.parse(current.recordedAt)` or provable earlier store `seq` on tie),
 * ONLY external verifications whose `availableAt` strictly precedes `current.recordedAt`, and
 * ONLY corrections whose `recordedAt` strictly precedes `current.recordedAt` AND target ONLY prior IDs.
 */
export function runChronologicalOfflineReplay(params: {
	experiences?: readonly ExperienceRecord[];
	includeHistoricalT01ToT02b?: boolean;
	includeRecoveredP01ToP05?: boolean;
	verificationReconciliations?: readonly ExternalVerificationReconciliationRecord[];
	telemetryCorrections?: readonly TelemetryCorrectionRecord[];
	historicalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
	minSamplesForEstimates?: number;
	candidates?: readonly DiscoveredModelCandidate[];
	availableClis?: ReadonlySet<string>;
	quotas?: readonly QuotaSnapshot[];
	verifiedPrivacyOverrides?: Record<string, PrivacyAttestationOverride>;
	verifiedLocalEgressProviders?: ReadonlySet<string>;
	verifiedCommandCodeResidualsClean?: boolean;
}): ChronologicalOfflineReplayReport {
	const recovered = params.includeRecoveredP01ToP05
		? recoverUnifiedP01ToP05Dataset({
				includeHistoricalT01ToT02b: params.includeHistoricalT01ToT02b,
				includeArchivedP01ToP05: true,
				extraExperiences: params.experiences,
				extraVerificationReconciliations: params.verificationReconciliations,
				extraTelemetryCorrections: params.telemetryCorrections,
				extraHistoricalCorrections: params.historicalCorrections,
			})
		: null;

	const allTel = recovered ? recovered.telemetryCorrections : (params.telemetryCorrections ?? []);
	const allHist = recovered ? recovered.historicalCorrections : (params.historicalCorrections ?? []);
	const allVer = recovered ? recovered.verificationReconciliations : (params.verificationReconciliations ?? []);

	const fullCorpus = buildSupervisedExperienceCorpus({
		experiences: params.experiences,
		includeHistoricalT01ToT02b: params.includeHistoricalT01ToT02b,
		includeRecoveredP01ToP05: params.includeRecoveredP01ToP05,
		verificationReconciliations: params.verificationReconciliations,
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
		const curMs = Date.parse(current.record.recordedAt);
		const curSeq = recovered?.storeSequenceByExperienceId.get(current.record.experienceId) ?? null;
		const priorCandidates = orderedReal.slice(0, t);
		const strictlyPrior = priorCandidates.filter(
			(e) =>
				strictlyPrecedesTimestamp(
					e.record.recordedAt,
					current.record.recordedAt,
					recovered?.storeSequenceByExperienceId.get(e.record.experienceId) ?? null,
					curSeq,
				).allowed,
		);
		const sameTimestampExcludedCount = priorCandidates.length - strictlyPrior.length;
		const priorRaw = strictlyPrior.map((e) => e.record);
		const priorIdSet = new Set(priorRaw.map((p) => p.experienceId));

		for (const p of priorRaw) {
			const check = strictlyPrecedesTimestamp(
				p.recordedAt,
				current.record.recordedAt,
				recovered?.storeSequenceByExperienceId.get(p.experienceId) ?? null,
				curSeq,
			);
			if (!check.allowed || p.experienceId === current.record.experienceId) {
				throw new Error(
					`Chronological replay invariant violated: concurrent or future record ${p.experienceId} leaked before ${current.record.experienceId}`,
				);
			}
		}

		// Filter corrections & verifications strictly BEFORE current timestamp AND targeting ONLY strictly prior experiences
		const priorTel = allTel.filter(
			(c) =>
				strictlyPrecedesTimestamp(
					c.recordedAt,
					current.record.recordedAt,
					recovered?.storeSequenceByCorrectionId.get(c.correctionId) ?? null,
					curSeq,
				).allowed && c.targetExperienceIds.every((id) => priorIdSet.has(id)),
		);
		const priorHist = allHist.filter(
			(c) =>
				strictlyPrecedesTimestamp(
					c.recordedAt,
					current.record.recordedAt,
					recovered?.storeSequenceByCorrectionId.get(c.correctionId) ?? null,
					curSeq,
				).allowed && c.targetExperienceIds.every((id) => priorIdSet.has(id)),
		);
		const excludedDelayedCorrectionsCount =
			allTel.length - priorTel.length + (allHist.length - priorHist.length);

		const priorCorpus = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			includeRecoveredP01ToP05: false,
			experiences: priorRaw,
			verificationReconciliations: allVer,
			telemetryCorrections: priorTel,
			historicalCorrections: priorHist,
			cutoffTimestamp: current.record.recordedAt,
			cutoffSequence: curSeq,
			storeSequenceByExperienceId: recovered?.storeSequenceByExperienceId,
			storeSequenceByReconciliationId: recovered?.storeSequenceByReconciliationId,
			storeSequenceByCorrectionId: recovered?.storeSequenceByCorrectionId,
		});
		const excludedDeferredVerdictsCount =
			priorCorpus.inventory.exclusionBreakdown.deferred_verdict_after_cutoff ?? 0;

		const pred = predictTaskOutcome(priorCorpus, {
			taskClass: current.record.task.taskClass,
			dataClass: current.record.task.dataClass,
			routeClass: current.record.configuration.routeClass,
			harness: current.harness,
			provider: current.provider,
			model: current.record.configuration.model,
			modality: current.modality === "unknown" ? null : current.modality,
			taskFamily: current.taskFamily,
			resolverVersion: current.resolverVersion,
			compressorVersion: current.compressorVersion,
			backpackFingerprint: current.backpackFingerprint,
			modelRevision: current.modelRevision,
			sessionState: current.sessionState,
			minEvidenceSamples: params.minSamplesForEstimates ?? 3,
		});

		const observedTuple = `${current.harness}:${current.provider}:${current.canonicalModel}:${current.record.configuration.routeClass}`;
		const discardedAlternatives: Array<{ id: string; reason: string }> = [];
		let recommendedAction = observedTuple;
		let recommendedCandidateId: string | null = null;
		let abstained = false;
		let abstentionReason: string | null = null;

		if (
			current.record.task.dataClass === "D3" &&
			!(current.provider === "local" && params.verifiedLocalEgressProviders?.has("local"))
		) {
			abstained = true;
			abstentionReason = "PRIVACY_D3_FORBIDDEN: remote or unverified local endpoint disallowed for D3 data.";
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
				verifiedPrivacyOverrides: params.verifiedPrivacyOverrides,
				verifiedLocalEgressProviders: params.verifiedLocalEgressProviders,
				verifiedCommandCodeResidualsClean: params.verifiedCommandCodeResidualsClean,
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
				verifiedPass: getEffectiveVerifiedPass(current),
				newTokens: current.effectiveNewTokensExact,
				newTokensBounds: current.effectiveNewTokensBounds,
				tokensBoundedOnly: current.effectiveTokensBoundedOnly,
				latencyMs: current.effectiveLatencyMs,
			},
			priorSampleCount: priorRaw.length,
			sameTimestampExcludedCount,
			excludedDelayedCorrectionsCount,
			excludedDeferredVerdictsCount,
			preStepPrediction: pred,
			recommendedAction,
			recommendedCandidateId,
			abstained,
			abstentionReason,
			discardedAlternatives,
			epistemicStatus,
			strictNoFutureLeakageVerified: true,
			tieSafeOrderingVerified: true,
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
		tieSafeOrderingVerified: true,
		counterfactualsNeverMarkedObserved: true,
		steps,
	};
}

// ---------------------------------------------------------------------------
// 6. P04.2 Shadow Mode Recommendation Contract & Read-Only Evaluator
// ---------------------------------------------------------------------------

export type ShadowDecisionDiffAxis = "route" | "harness" | "provider" | "model" | "effort" | "abstain";

export interface ShadowPredictorPolicyIdentity {
	readonly policyId: "poda-supervised-shadow";
	readonly policyVersion: "p04.2.1";
	readonly eligibilityPrecedence: "strict_gates_before_economics";
	readonly requireZdrForPrivate: boolean;
}

export interface ShadowRequestClassificationSnapshot {
	readonly redactedPrompt: string;
	readonly taskClass: TaskClass;
	readonly requestedDataClass: DataClass | null;
	readonly effectiveDataClass: DataClass;
	readonly requiresWrite: boolean;
	readonly divisible: boolean;
	readonly canResolveWithDirectTool: boolean;
	readonly classificationStatus: string;
	readonly classifierTierExecuted: string | null;
	readonly classifierAdapterId: string | null;
	readonly usedModelInference: boolean;
}

export interface ShadowProviderAndQuotaSnapshot {
	readonly providers: ReadonlyArray<{
		readonly provider: string;
		readonly authStatus: string | null;
		readonly liveEndpointQueried: boolean | null;
		readonly liveModelCount: number | null;
	}>;
	readonly quotas: ReadonlyArray<{
		readonly harness: string;
		readonly source: string;
		readonly billingModel: string | null;
		readonly stale: boolean;
		readonly capturedAt: string;
		readonly window5hRemainingPct: number | null;
		readonly window5hResetsInSeconds: number | null;
		readonly windowWeeklyRemainingPct: number | null;
		readonly windowWeeklyResetsInSeconds: number | null;
	}>;
}

export interface ShadowLearningRecommendationRecord {
	readonly schemaVersion: 1;
	readonly shadowId: string;
	readonly conversationId: string;
	readonly turnNumber: number;
	readonly taskId: string;
	readonly recordedAt: string;
	readonly frozenBeforeExecution: true;
	readonly shadowOnlyZeroExecutionAuthority: true;
	readonly autoApplyForbidden: true;
	readonly predictorPolicyIdentity: ShadowPredictorPolicyIdentity;
	readonly requestAndClassificationSnapshot: ShadowRequestClassificationSnapshot;
	readonly providerAndQuotaSnapshot: ShadowProviderAndQuotaSnapshot;
	readonly actualDecision: {
		readonly routeClass: RouteClass;
		readonly mechanism: string;
		readonly candidateId: string | null;
		readonly harness: string | null;
		readonly provider: string | null;
		readonly model: string | null;
		readonly effort: ReasoningEffort | null;
		readonly backpackFingerprint: string | null;
		readonly modality?: string | null;
		readonly taskFamily?: string | null;
		readonly resolverVersion?: string | null;
		readonly compressorVersion?: string | null;
		readonly sessionState?: string | null;
	};
	readonly predictorRecommendation: {
		readonly recommendedRoute: RouteClass;
		readonly recommendedCandidateId: string | null;
		readonly recommendedHarness: string | null;
		readonly recommendedProvider: string | null;
		readonly recommendedModel: string | null;
		readonly recommendedEffort: ReasoningEffort | null;
		readonly abstained: boolean;
		readonly preStepPrediction: DeterministicOutcomePrediction;
	};
	readonly alternativesConsidered: ReadonlyArray<{
		readonly candidateId: string;
		readonly harness: string;
		readonly provider: string;
		readonly model: string;
		readonly billingKind: BillingKind;
		readonly stageReached: CandidateReadinessStage;
		readonly compatible: boolean;
		readonly economicUtilityScore: number | null;
		readonly expectedCostPerVerifiedPassUsdEq: number | null;
		readonly availabilityRate: number | null;
		readonly blockingReasons: readonly string[];
		readonly warnings: readonly string[];
	}>;
	readonly decisionDiff: {
		readonly differs: boolean;
		readonly changedAxes: readonly ShadowDecisionDiffAxis[];
		readonly epistemicStatus: EpistemicStatus;
		readonly summary: string;
	};
	readonly evidenceSummary: {
		readonly totalCorpusEntries: number;
		readonly causalEligibleSamples: number;
		readonly consumptionEligibleSamples: number;
		readonly availabilityObservedSamples: number;
		readonly targetMatchedOutcomeSamples: number;
		readonly excludedCompromisedOrSynthetic: number;
		readonly matchPrecision: DeterministicOutcomePrediction["matchPrecision"];
		readonly confidenceGrade: ConfidenceGrade;
	};
	readonly uncertaintyAndRisks: {
		readonly sufficientEvidence: boolean;
		readonly interruptionRiskRate: number | null;
		readonly reworkRiskRate: number | null;
		readonly rateLimit429Count: number;
		readonly calibrationWarning: string;
	};
	readonly abstentionReasons: readonly string[];
	/** Canonical SHA-256 over the pre-execution frozen recommendation payload (without `recordHashSha256`). */
	readonly recordHashSha256: string;
}

export interface ShadowDeviationRecord {
	readonly schemaVersion: 1;
	readonly shadowDeviationId: string;
	readonly recordedAt: string;
	readonly linkedShadowId: string;
	readonly linkedShadowHashSha256: string;
	readonly linkedExperienceId: string;
	readonly conversationId: string;
	readonly turnNumber: number;
	readonly taskId: string;
	readonly predictorPolicyVersion: string;
	readonly observedOutcome: {
		readonly verifiedPass: boolean | null;
		readonly missionCompleted: boolean | null;
		readonly processTermination: string;
		readonly interruptionCause: string | null;
		readonly newTokens: number | null;
		readonly newTokensBounds?: TokenBoundsPair | null;
		readonly tokensBoundedOnly?: boolean;
		readonly grossTokens: number | null;
		readonly grossTokensBounds?: TokenBoundsPair | null;
		readonly latencyMs: number | null;
		readonly meteredCostUsd: number | null;
		readonly apiEquivalentUsd: number | null;
		readonly rateLimited429: boolean;
		readonly executionProvenance: string;
	};
	readonly predictionComparison: {
		readonly predictedSufficientEvidence: boolean;
		readonly expectedPassRatePredicted: number | null;
		readonly predictedNewTokensMedian: number | null;
		readonly newTokensActualMinusPredictedMedian: number | null;
		readonly newTokensIntervalDistanceError?: number | null;
		readonly predictedLatencyMsMedian: number | null;
		readonly latencyMsActualMinusPredictedMedian: number | null;
	};
	readonly controllerVsPredictorDiff: {
		readonly differedPreExecution: boolean;
		readonly changedAxes: readonly ShadowDecisionDiffAxis[];
		readonly outcomeEpistemicStatus: EpistemicStatus;
	};
	readonly retrospectiveRecalculationForbidden: true;
	readonly autonomousLearningApplied: false;
	readonly autoEditForbidden: true;
	readonly recordHashSha256: string;
}

export interface ShadowEvaluationInput {
	readonly conversationId: string;
	readonly turnNumber: number;
	readonly taskId: string;
	readonly recordedAt: string;
	readonly taskClass: TaskClass;
	readonly dataClass: DataClass;
	readonly requestedDataClass?: DataClass | null;
	readonly requiresWrite?: boolean;
	readonly divisible?: boolean;
	readonly canResolveWithDirectTool?: boolean;
	readonly redactedPrompt?: string;
	readonly classificationSnapshot?: {
		readonly status: string;
		readonly tierExecuted: string | null;
		readonly adapterId: string | null;
		readonly usedModelInference: boolean;
	};
	readonly requiresMcpIsolation: boolean;
	readonly requireZdrForPrivate?: boolean;
	readonly actualRouteClass: RouteClass;
	readonly actualMechanism: string;
	readonly actualCandidateId: string | null;
	readonly actualHarness: string | null;
	readonly actualProvider: string | null;
	readonly actualModel: string | null;
	readonly actualEffort: ReasoningEffort | null;
	readonly actualBackpackFingerprint: string | null;
	readonly actualModality?: string | null;
	readonly actualTaskFamily?: string | null;
	readonly actualResolverVersion?: string | null;
	readonly actualCompressorVersion?: string | null;
	readonly actualSessionState?: string | null;
	readonly corpus: SupervisedExperienceCorpus;
	readonly discoveredCandidates?: readonly DiscoveredModelCandidate[];
	readonly availableClis?: ReadonlySet<string>;
	readonly quotas?: readonly QuotaSnapshot[];
	readonly providers?: readonly ProviderAuthSummary[];
	readonly verifiedLocalEgressProviders?: ReadonlySet<string>;
	readonly verifiedPrivacyOverrides?: Record<string, PrivacyAttestationOverride>;
	readonly verifiedCommandCodeResidualsClean?: boolean;
	readonly minSamplesForEstimates?: number;
}

function deepFreezeRecord<T>(obj: T): T {
	if (obj === null || typeof obj !== "object") return obj;
	Object.freeze(obj);
	for (const val of Object.values(obj as Record<string, unknown>)) {
		if (val !== null && typeof val === "object" && !Object.isFrozen(val)) {
			deepFreezeRecord(val);
		}
	}
	return obj;
}

/**
 * Produces a strictly read-only, deeply frozen, checksummed anticipatory `ShadowLearningRecommendationRecord`
 * computed BEFORE executing any deterministic tool or LLM executor.
 */
export function buildShadowLearningRecommendation(
	input: ShadowEvaluationInput,
): ShadowLearningRecommendationRecord {
	const actualHarness = input.actualHarness?.toLowerCase() ?? null;
	const actualProvider = input.actualProvider?.toLowerCase() ?? null;
	const actualCanon = normalizeCanonicalModelName(input.actualModel, actualProvider);
	const minSamples = input.minSamplesForEstimates ?? 3;
	const requireZdrForPrivate = input.requireZdrForPrivate ?? true;

	const pred = predictTaskOutcome(input.corpus, {
		taskClass: input.taskClass,
		dataClass: input.dataClass,
		routeClass: input.actualRouteClass,
		harness: actualHarness,
		provider: actualProvider,
		model: input.actualModel,
		effort: input.actualEffort,
		modality: input.actualModality ?? null,
		taskFamily: input.actualTaskFamily ?? null,
		resolverVersion: input.actualResolverVersion ?? null,
		compressorVersion: input.actualCompressorVersion ?? null,
		backpackFingerprint: input.actualBackpackFingerprint,
		sessionState: input.actualSessionState ?? null,
		minEvidenceSamples: minSamples,
	});

	let alternativesConsidered: ShadowLearningRecommendationRecord["alternativesConsidered"] = [];
	let recRoute: RouteClass = input.actualRouteClass;
	let recCandidateId: string | null = input.actualCandidateId;
	let recHarness: string | null = actualHarness;
	let recProvider: string | null = actualProvider;
	let recModel: string | null = input.actualModel;
	const recEffort: ReasoningEffort | null = input.actualEffort;
	let abstained = input.actualRouteClass === "R3_ABSTAIN";
	const abstentionReasons: string[] = [...pred.abstentionReasons];

	if (input.discoveredCandidates && input.discoveredCandidates.length > 0 && input.availableClis) {
		const sel = selectMultiProviderCandidates({
			dataClass: input.dataClass,
			taskClass: input.taskClass,
			requiresMcpIsolation: input.requiresMcpIsolation,
			requireZdrForPrivate,
			candidates: input.discoveredCandidates,
			availableClis: input.availableClis,
			quotas: input.quotas,
			providers: input.providers,
			verifiedLocalEgressProviders: input.verifiedLocalEgressProviders,
			verifiedPrivacyOverrides: input.verifiedPrivacyOverrides,
			verifiedCommandCodeResidualsClean: input.verifiedCommandCodeResidualsClean,
			corpus: input.corpus,
			baseline:
				actualHarness && actualProvider && input.actualModel
					? {
							harness: actualHarness,
							provider: actualProvider,
							model: input.actualModel,
							effort: input.actualEffort,
						}
					: undefined,
		});
		alternativesConsidered = sel.allEvaluated.map((c) => ({
			candidateId: c.candidateId,
			harness: c.harness,
			provider: c.provider,
			model: c.profileModel,
			billingKind: c.billingKind,
			stageReached: c.reachedStage,
			compatible: c.stagePass.compatible,
			economicUtilityScore: c.expectedScore,
			expectedCostPerVerifiedPassUsdEq: c.economicBreakdown?.expectedCostPerVerifiedPassUsdEq ?? null,
			availabilityRate: c.providerAvailabilityRate,
			blockingReasons: c.blockingReasons,
			warnings: c.warnings,
		}));

		if (input.actualRouteClass === "R0_DIRECT_TOOL") {
			recRoute = "R0_DIRECT_TOOL";
		} else if (sel.orderedCompatible.length === 0) {
			abstained = true;
			recRoute = "R3_ABSTAIN";
			recCandidateId = null;
			recHarness = null;
			recProvider = null;
			recModel = null;
			abstentionReasons.push("No compatible multi-provider candidate passed readiness and privacy gates.");
		} else {
			const top = sel.orderedCompatible[0];
			const actualIsThrottled =
				pred.providerAvailability.rateLimit429Count > 0 ||
				(pred.providerAvailability.availabilityRate !== null &&
					pred.providerAvailability.availabilityRate < 0.75);
			const topBeatsByUtility =
				top.candidateId !== input.actualCandidateId &&
				(actualIsThrottled ||
					(top.provider !== actualProvider && (top.expectedScore ?? 0) > 0.75));
			if (topBeatsByUtility) {
				recCandidateId = top.candidateId;
				recHarness = top.harness;
				recProvider = top.provider;
				recModel = top.profileModel;
			}
		}
	}

	const changedAxes: ShadowDecisionDiffAxis[] = [];
	if (recRoute !== input.actualRouteClass) changedAxes.push("route");
	if (abstained && input.actualRouteClass !== "R3_ABSTAIN") changedAxes.push("abstain");
	if ((recHarness ?? null) !== actualHarness) changedAxes.push("harness");
	if ((recProvider ?? null) !== actualProvider) changedAxes.push("provider");
	if (
		normalizeCanonicalModelName(recModel, recProvider) !== actualCanon &&
		recModel !== input.actualModel
	) {
		changedAxes.push("model");
	}
	if (recEffort !== input.actualEffort) changedAxes.push("effort");

	const differs = changedAxes.length > 0;
	const causalEligibleSamples = input.corpus.normalizedEntries.filter(
		(e) => e.eligibilityDimensions.causalEligible,
	).length;
	const consumptionEligibleSamples = input.corpus.normalizedEntries.filter(
		(e) => e.eligibilityDimensions.consumptionEligible,
	).length;
	const availabilityObservedSamples = input.corpus.normalizedEntries.filter(
		(e) => e.eligibilityDimensions.availabilityEligible,
	).length;
	const excludedCompromisedOrSynthetic = input.corpus.normalizedEntries.filter(
		(e) =>
			e.bucket === "simulated_or_synthetic" ||
			e.bucket === "compromised_excluded_from_causal",
	).length;

	const providerSnapshot: ShadowProviderAndQuotaSnapshot = {
		providers: (input.providers ?? []).map((p) => ({
			provider: p.provider,
			authStatus: p.authStatus ?? null,
			liveEndpointQueried: typeof p.liveEndpointQueried === "boolean" ? p.liveEndpointQueried : null,
			liveModelCount: typeof p.liveModelCount === "number" ? p.liveModelCount : null,
		})),
		quotas: (input.quotas ?? []).map((q) => {
			let w5Pct: number | null = null;
			let w5Reset: number | null = null;
			let wkPct: number | null = null;
			let wkReset: number | null = null;
			for (const meter of Object.values(q.meters)) {
				const w5 = meter.windows["5h"];
				if (typeof w5?.remainingPercent === "number") {
					w5Pct = w5Pct === null ? w5.remainingPercent : Math.min(w5Pct, w5.remainingPercent);
					if (typeof w5.resetsInSeconds === "number") w5Reset = w5.resetsInSeconds;
				}
				const wk = meter.windows.week;
				if (typeof wk?.remainingPercent === "number") {
					wkPct = wkPct === null ? wk.remainingPercent : Math.min(wkPct, wk.remainingPercent);
					if (typeof wk.resetsInSeconds === "number") wkReset = wk.resetsInSeconds;
				}
			}
			return {
				harness: q.harness,
				source: q.source,
				billingModel: q.billingModel ?? null,
				stale: q.stale,
				capturedAt: q.capturedAt,
				window5hRemainingPct: w5Pct,
				window5hResetsInSeconds: w5Reset,
				windowWeeklyRemainingPct: wkPct,
				windowWeeklyResetsInSeconds: wkReset,
			};
		}),
	};

	const unsignedBody: Omit<ShadowLearningRecommendationRecord, "recordHashSha256"> = {
		schemaVersion: 1,
		shadowId: `shd-${randomUUID()}`,
		conversationId: input.conversationId,
		turnNumber: input.turnNumber,
		taskId: input.taskId,
		recordedAt: input.recordedAt,
		frozenBeforeExecution: true,
		shadowOnlyZeroExecutionAuthority: true,
		autoApplyForbidden: true,
		predictorPolicyIdentity: {
			policyId: "poda-supervised-shadow",
			policyVersion: "p04.2.1",
			eligibilityPrecedence: "strict_gates_before_economics",
			requireZdrForPrivate,
		},
		requestAndClassificationSnapshot: {
			redactedPrompt: input.redactedPrompt ?? "[redacted]",
			taskClass: input.taskClass,
			requestedDataClass: input.requestedDataClass ?? null,
			effectiveDataClass: input.dataClass,
			requiresWrite: input.requiresWrite ?? false,
			divisible: input.divisible ?? false,
			canResolveWithDirectTool: input.canResolveWithDirectTool ?? false,
			classificationStatus: input.classificationSnapshot?.status ?? "skipped",
			classifierTierExecuted: input.classificationSnapshot?.tierExecuted ?? null,
			classifierAdapterId: input.classificationSnapshot?.adapterId ?? null,
			usedModelInference: input.classificationSnapshot?.usedModelInference ?? false,
		},
		providerAndQuotaSnapshot: providerSnapshot,
		actualDecision: {
			routeClass: input.actualRouteClass,
			mechanism: input.actualMechanism,
			candidateId: input.actualCandidateId,
			harness: actualHarness,
			provider: actualProvider,
			model: input.actualModel,
			effort: input.actualEffort,
			backpackFingerprint: input.actualBackpackFingerprint,
			modality: input.actualModality ?? null,
			taskFamily: input.actualTaskFamily ?? null,
			resolverVersion: input.actualResolverVersion ?? null,
			compressorVersion: input.actualCompressorVersion ?? null,
			sessionState: input.actualSessionState ?? null,
		},
		predictorRecommendation: {
			recommendedRoute: recRoute,
			recommendedCandidateId: recCandidateId,
			recommendedHarness: recHarness,
			recommendedProvider: recProvider,
			recommendedModel: recModel,
			recommendedEffort: recEffort,
			abstained,
			preStepPrediction: pred,
		},
		alternativesConsidered,
		decisionDiff: {
			differs,
			changedAxes,
			epistemicStatus: differs ? "unobserved_counterfactual" : "observed",
			summary: differs
				? `Shadow diverges on [${changedAxes.join(", ")}] -> counterfactual suggestion "${recCandidateId ?? recRoute}" (zero authority applied).`
				: `Shadow matches active controller decision (${input.actualRouteClass}, zero authority applied).`,
		},
		evidenceSummary: {
			totalCorpusEntries: input.corpus.normalizedEntries.length,
			causalEligibleSamples,
			consumptionEligibleSamples,
			availabilityObservedSamples,
			targetMatchedOutcomeSamples: pred.eligibleOutcomeSampleSize,
			excludedCompromisedOrSynthetic,
			matchPrecision: pred.matchPrecision,
			confidenceGrade: pred.confidenceGrade,
		},
		uncertaintyAndRisks: {
			sufficientEvidence: pred.sufficientEvidence,
			interruptionRiskRate: pred.interruptionRiskRate,
			reworkRiskRate: pred.reworkRiskRate,
			rateLimit429Count: pred.providerAvailability.rateLimit429Count,
			calibrationWarning:
				pred.eligibleOutcomeSampleSize < 15
					? `Sample size n=${pred.eligibleOutcomeSampleSize} < 15: descriptive ranges only; probabilities are NOT calibrated.`
					: "Sufficient cohort size for exploratory scoring.",
		},
		abstentionReasons: [...new Set(abstentionReasons)],
	};

	const recordHashSha256 = sha256Hex(canonicalizeJson(unsignedBody));
	return deepFreezeRecord({
		...unsignedBody,
		recordHashSha256,
	});
}

export function verifyShadowRecommendationIntegrity(
	record: ShadowLearningRecommendationRecord,
): boolean {
	if (!record || typeof record.recordHashSha256 !== "string") return false;
	const { recordHashSha256: _hash, ...body } = record;
	return sha256Hex(canonicalizeJson(body)) === record.recordHashSha256;
}

export function isDeepFrozen(value: unknown): boolean {
	if (value === null || typeof value !== "object") return true;
	if (!Object.isFrozen(value)) return false;
	for (const v of Object.values(value as Record<string, unknown>)) {
		if (!isDeepFrozen(v)) return false;
	}
	return true;
}

/**
 * Enforces P04.3-A mandatory pre-execution guard: deep immutability (`Object.freeze`
 * across all nested nodes) AND canonical SHA-256 verification before persisting.
 */
export function assertShadowPredictionFrozenAndValid(
	record: ShadowLearningRecommendationRecord,
): void {
	if (!record.frozenBeforeExecution) {
		throw new Error("SHADOW_PREDICTION_INTEGRITY_FAILED: frozenBeforeExecution must be true.");
	}
	if (!isDeepFrozen(record)) {
		throw new Error("SHADOW_PREDICTION_INTEGRITY_FAILED: ShadowLearningRecommendationRecord is not deeply frozen.");
	}
	if (!verifyShadowRecommendationIntegrity(record)) {
		throw new Error("SHADOW_PREDICTION_INTEGRITY_FAILED: recordHashSha256 verification failed.");
	}
}

/**
 * Emits an independent append-only `ShadowDeviationRecord` linking post-execution outcomes
 * to the previously frozen `ShadowLearningRecommendationRecord` WITHOUT recalculating or
 * mutating the pre-execution prediction.
 */
export function createShadowDeviationRecord(params: {
	shadow: ShadowLearningRecommendationRecord;
	experience: ExperienceRecord;
	executionProvenance: string;
	recordedAt?: string;
}): ShadowDeviationRecord {
	const pred = params.shadow.predictorRecommendation.preStepPrediction;
	const tok = params.experience.consumption.tokens;
	const isReasoningUncertain = Boolean(
		tok?.reasoningInclusionUncertain ||
			(tok?.reasoningAccountingMode === "unknown" &&
				typeof tok.reasoningTokens === "number" &&
				tok.reasoningTokens > 0) ||
			(tok?.exactNewTokens === null && tok?.newTokensBounds != null),
	);
	const actualNewExact = isReasoningUncertain
		? null
		: (tok?.exactNewTokens !== undefined ? tok.exactNewTokens : tok?.newTokens ?? null);
	const actualGrossExact = isReasoningUncertain
		? null
		: (tok?.exactGrossTokens !== undefined ? tok.exactGrossTokens : tok?.grossTokens ?? null);
	const newBounds: TokenBoundsPair | null =
		tok?.newTokensBounds ??
		(typeof tok?.newTokens === "number"
			? {
					lowerInclusive: tok.newTokens,
					conservativeUpperDisjoint: isReasoningUncertain ? tok.newTokens + (tok.reasoningTokens ?? 0) : tok.newTokens,
				}
			: null);
	const grossBounds: TokenBoundsPair | null =
		tok?.grossTokensBounds ??
		(typeof tok?.grossTokens === "number"
			? {
					lowerInclusive: tok.grossTokens,
					conservativeUpperDisjoint: isReasoningUncertain ? tok.grossTokens + (tok.reasoningTokens ?? 0) : tok.grossTokens,
				}
			: null);
	const actualLat = params.experience.consumption.latencyMs ?? null;
	const predNew = pred.sufficientEvidence
		? (pred.newTokens?.median ??
			(pred.newTokensBounds
				? Math.round((pred.newTokensBounds.lowerInclusive.median + pred.newTokensBounds.conservativeUpperDisjoint.median) / 2)
				: null))
		: null;
	const predLat = pred.sufficientEvidence ? (pred.latencyMs?.median ?? null) : null;
	const diffNum = (a: number | null, b: number | null): number | null =>
		typeof a === "number" && Number.isFinite(a) && typeof b === "number" && Number.isFinite(b)
			? Math.round((a - b) * 10000) / 10000
			: null;
	const intervalErr =
		typeof predNew === "number" && Number.isFinite(predNew) && newBounds
			? predNew < newBounds.lowerInclusive
				? Math.round((newBounds.lowerInclusive - predNew) * 10000) / 10000
				: predNew > newBounds.conservativeUpperDisjoint
					? Math.round((predNew - newBounds.conservativeUpperDisjoint) * 10000) / 10000
					: 0
			: null;
	const rateLimited429 = /429|freeusagelimit|rate.?limit/i.test(
		`${params.experience.outcome.failureClass ?? ""} ${params.experience.outcome.interruptionCause ?? ""}`,
	);

	const unsignedBody: Omit<ShadowDeviationRecord, "recordHashSha256"> = {
		schemaVersion: 1,
		shadowDeviationId: `sdev-${randomUUID()}`,
		recordedAt: params.recordedAt ?? params.experience.recordedAt,
		linkedShadowId: params.shadow.shadowId,
		linkedShadowHashSha256: params.shadow.recordHashSha256,
		linkedExperienceId: params.experience.experienceId,
		conversationId: params.shadow.conversationId,
		turnNumber: params.shadow.turnNumber,
		taskId: params.shadow.taskId,
		predictorPolicyVersion: params.shadow.predictorPolicyIdentity.policyVersion,
		observedOutcome: {
			verifiedPass: params.experience.outcome.verifiedPass,
			missionCompleted: params.experience.outcome.missionCompleted ?? null,
			processTermination: params.experience.outcome.processTermination ?? "not_applicable",
			interruptionCause: params.experience.outcome.interruptionCause ?? null,
			newTokens: actualNewExact,
			newTokensBounds: newBounds,
			tokensBoundedOnly: actualNewExact === null && newBounds !== null,
			grossTokens: actualGrossExact,
			grossTokensBounds: grossBounds,
			latencyMs: actualLat,
			meteredCostUsd: params.experience.consumption.meteredCostUsd,
			apiEquivalentUsd: params.experience.consumption.apiEquivalentUsd,
			rateLimited429,
			executionProvenance: params.executionProvenance,
		},
		predictionComparison: {
			predictedSufficientEvidence: pred.sufficientEvidence,
			expectedPassRatePredicted: pred.sufficientEvidence ? (pred.successProbability?.observedRate ?? null) : null,
			predictedNewTokensMedian: predNew,
			newTokensActualMinusPredictedMedian: diffNum(actualNewExact, predNew),
			newTokensIntervalDistanceError: intervalErr,
			predictedLatencyMsMedian: predLat,
			latencyMsActualMinusPredictedMedian: diffNum(actualLat, predLat),
		},
		controllerVsPredictorDiff: {
			differedPreExecution: params.shadow.decisionDiff.differs,
			changedAxes: params.shadow.decisionDiff.changedAxes,
			outcomeEpistemicStatus: params.shadow.decisionDiff.differs ? "unobserved_counterfactual" : "observed",
		},
		retrospectiveRecalculationForbidden: true,
		autonomousLearningApplied: false,
		autoEditForbidden: true,
	};

	const recordHashSha256 = sha256Hex(canonicalizeJson(unsignedBody));
	return deepFreezeRecord({
		...unsignedBody,
		recordHashSha256,
	});
}

export function verifyShadowDeviationIntegrity(record: ShadowDeviationRecord): boolean {
	if (!record || typeof record.recordHashSha256 !== "string") return false;
	const { recordHashSha256: _hash, ...body } = record;
	return sha256Hex(canonicalizeJson(body)) === record.recordHashSha256;
}

// ---------------------------------------------------------------------------
// 7. Multi-Provider Matrix, Non-Secret Readiness Probes & Replay Benchmark
// ---------------------------------------------------------------------------

export interface MultiProviderValidationMatrixEntry {
	readonly armId: string;
	readonly providerLabel: string;
	readonly harness: string;
	readonly cliVersionExpected: string | null;
	readonly providerId: string;
	readonly candidateModel: string;
	readonly billingModel: BillingModel;
	readonly billingKind: BillingKind;
	readonly effortSupported: readonly ReasoningEffort[];
	readonly referenceTierPricingPer1M: { input: number | null; output: number | null };
	readonly observedHostQuotaBaseline: string;
	readonly capsuleIsolation: CapsuleIsolationLevel;
	readonly isolationCaveat: string;
	readonly privacyAndZdrStatus: string;
	readonly maxAuthorizedDataClassWithoutExtraAttestation: DataClass;
}

/**
 * Builds the canonical offline validation matrix for P04.2:
 * CommandCode, OpenCode Go, cheap OpenRouter, OpenCode Zen free baseline, and Codex.
 */
export function buildP042MultiProviderMatrix(): readonly MultiProviderValidationMatrixEntry[] {
	return [
		{
			armId: "zen-free-baseline",
			providerLabel: "OpenCode Zen (Free Baseline)",
			harness: "opencode",
			cliVersionExpected: "2.5.1",
			providerId: "opencode",
			candidateModel: "opencode/deepseek-v4.1-flash-free",
			billingModel: "api",
			billingKind: "free",
			effortSupported: ["low", "medium", "high"],
			referenceTierPricingPer1M: { input: 0, output: 0 },
			observedHostQuotaBaseline: "unknown (free tier subject to upstream HTTP 429)",
			capsuleIsolation: "certified",
			isolationCaveat: "XDG-isolated capsule verified in P01.3 and P03.3.",
			privacyAndZdrStatus: "Catalog free-private (ZDR & no-training documented 2026-12-10; experimental D0 until runtime SLA attested).",
			maxAuthorizedDataClassWithoutExtraAttestation: "D1",
		},
		{
			armId: "opencode-go-plan",
			providerLabel: "OpenCode Go (Subscription Plan)",
			harness: "opencode",
			cliVersionExpected: "2.5.1",
			providerId: "opencode-go",
			candidateModel: "opencode-go/muse-ember-1.1-free",
			billingModel: "plan",
			billingKind: "subscription",
			effortSupported: ["low", "medium", "high"],
			referenceTierPricingPer1M: { input: 0, output: 0 },
			observedHostQuotaBaseline: "unknown (subscription window telemetry unavailable in opencode status)",
			capsuleIsolation: "certified",
			isolationCaveat: "XDG-isolated capsule via opencode harness.",
			privacyAndZdrStatus: "No-training with 30-day retention (NOT zero retention -> disallowed on D2/D3 without upgrade).",
			maxAuthorizedDataClassWithoutExtraAttestation: "D1",
		},
		{
			armId: "openrouter-cheap-api",
			providerLabel: "OpenRouter (Ultra-Cheap Metered API)",
			harness: "opencode",
			cliVersionExpected: "2.5.1",
			providerId: "openrouter",
			candidateModel: "openrouter/deepseek/deepseek-v4.1-flash-1017",
			billingModel: "api",
			billingKind: "low_cost_api",
			effortSupported: ["low", "medium", "high"],
			referenceTierPricingPer1M: { input: 0.02, output: 0.2 },
			observedHostQuotaBaseline: "metered API credit cap (hard USD cap enforced by controller/provider)",
			capsuleIsolation: "certified",
			isolationCaveat: "XDG-isolated capsule via opencode harness.",
			privacyAndZdrStatus: "Positive tariff verified ONLY; ZDR/no-training UNPROVEN until upstream provider route attestation is configured (fails D1/D2 without explicit override).",
			maxAuthorizedDataClassWithoutExtraAttestation: "D0",
		},
		{
			armId: "commandcode-subscription",
			providerLabel: "CommandCode (Subscription Plan)",
			harness: "commandcode",
			cliVersionExpected: "1.96.1",
			providerId: "command-code",
			candidateModel: "deepseek/deepseek-v4.1-flash",
			billingModel: "plan",
			billingKind: "subscription",
			effortSupported: ["low", "medium", "high", "max"],
			referenceTierPricingPer1M: { input: 0, output: 0 },
			observedHostQuotaBaseline: "5h=100%, week=96.92% (per host inventory snapshot; refresh live pre-pilot)",
			capsuleIsolation: "partial",
			isolationCaveat: "cmdc v1.96.1 lacks CLI flag to suppress ~/.commandcode/mcp.json (`engram`, `idu-pi`, `blender`) and config/AGENTS residuals.",
			privacyAndZdrStatus: "Subscription tariff known ONLY; ZDR/no-training unproven without enterprise terms attestation + residual cleanup.",
			maxAuthorizedDataClassWithoutExtraAttestation: "D0",
		},
		{
			armId: "codex-higher-capacity",
			providerLabel: "Codex (Higher-Capacity Subscription)",
			harness: "codex",
			cliVersionExpected: "0.177.3",
			providerId: "openai-codex",
			candidateModel: "gpt-6.3-astra",
			billingModel: "plan",
			billingKind: "subscription",
			effortSupported: ["low", "medium", "high"],
			referenceTierPricingPer1M: { input: null, output: null },
			observedHostQuotaBaseline: "plus 5h=100%, week=93% (per host inventory snapshot; reserve 20%/25%)",
			capsuleIsolation: "stock_with_residuals",
			isolationCaveat: "Isolated CODEX_HOME reduces user residuals; mandatory rules stay enforced (`--sandbox workspace-write --ask-for-approval never`).",
			privacyAndZdrStatus: "Paid plan without automatic ZDR claim unless explicit enterprise/ZDR attestation override is supplied.",
			maxAuthorizedDataClassWithoutExtraAttestation: "D0",
		},
	];
}

export interface MultiProviderProbeObservation {
	readonly armId: string;
	readonly harness: string;
	readonly providerId: string;
	readonly cliAvailable: boolean;
	readonly observedCliVersion: string | null;
	readonly authConfigured: boolean;
	readonly secretsRedacted: true;
	readonly endpointReachable: boolean | null;
	readonly lastObservedHttpStatus: number | null;
	readonly rateLimited429: boolean;
	readonly residualWarnings: readonly string[];
}

export interface MultiProviderProbeExecutor {
	checkCliVersion(harness: string): { available: boolean; version: string | null };
	checkAuthConfigured(harness: string, providerId: string): boolean;
	checkEndpointHttpStatus?(harness: string, providerId: string): number | null;
	inspectCommandCode?(homeDir?: string): CommandCodeResidualInspection;
}

/**
 * Runs strictly non-secret readiness probes across the P04.2 matrix without executing
 * model inferences or reading/emitting raw API keys, OAuth tokens, or cookies.
 */
export function probeMultiProviderReadiness(params: {
	executor: MultiProviderProbeExecutor;
	homeDir?: string;
}): readonly MultiProviderProbeObservation[] {
	const matrix = buildP042MultiProviderMatrix();
	return matrix.map((arm) => {
		const cli = params.executor.checkCliVersion(arm.harness);
		const authConfigured = params.executor.checkAuthConfigured(arm.harness, arm.providerId);
		const httpStatus = params.executor.checkEndpointHttpStatus
			? params.executor.checkEndpointHttpStatus(arm.harness, arm.providerId)
			: null;
		const rateLimited429 = httpStatus === 429;
		const endpointReachable = httpStatus === null ? null : httpStatus >= 200 && httpStatus < 500;
		const residualWarnings: string[] = [];
		if (arm.harness === "commandcode") {
			const insp = params.executor.inspectCommandCode
				? params.executor.inspectCommandCode(params.homeDir)
				: inspectCommandCodeResiduals(
						params.homeDir
							? { homeDir: params.homeDir }
							: { declaredActiveMcps: ["engram", "idu-pi", "blender"], agentsMdPresent: true, configJsonPresent: true },
					);
			residualWarnings.push(...insp.residualsDetected);
		}
		if (rateLimited429) {
			residualWarnings.push(`HTTP 429 rate-limit reported for "${arm.providerId}" (no retry bypass allowed).`);
		}
		return {
			armId: arm.armId,
			harness: arm.harness,
			providerId: arm.providerId,
			cliAvailable: cli.available,
			observedCliVersion: cli.version,
			authConfigured,
			secretsRedacted: true,
			endpointReachable,
			lastObservedHttpStatus: httpStatus,
			rateLimited429,
			residualWarnings,
		};
	});
}

export interface PredictorVsFixedRulesEvaluation {
	readonly schemaVersion: 1;
	readonly totalSteps: number;
	readonly sufficientPredictionSteps: number;
	readonly predictionCoverageRate: number;
	readonly abstentionSteps: number;
	readonly abstentionRate: number;
	readonly discrepancyStepsVsObservedController: number;
	readonly discrepancyRateVsObservedController: number;
	readonly evaluatedNumericErrorSteps: number;
	readonly exactTokenErrorSteps: number;
	readonly boundedTokenErrorSteps: number;
	readonly observedNewTokenMae: number | null;
	readonly observedExactNewTokenMae: number | null;
	readonly observedNewTokenIntervalMae: number | null;
	readonly observedNewTokenLowerBoundMae: number | null;
	readonly observedNewTokenUpperBoundMae: number | null;
	readonly observedLatencyMsMae: number | null;
	readonly calibrationStatus: "uncalibrated_low_sample_exploratory" | "exploratory_candidate";
	readonly fixedBaselines: Record<
		FixedComparisonBaselineId,
		{ readonly observedSteps: number; readonly unobservedCounterfactualSteps: number }
	>;
	readonly methodologyCaveat: string;
}

/**
 * Evaluates predictor coverage, discrepancy, and prediction error STRICTLY on non-null observed
 * empirical steps without pretending counterfactual baselines executed.
 */
export function evaluatePredictorVsFixedRules(
	replay: ChronologicalOfflineReplayReport,
): PredictorVsFixedRulesEvaluation {
	const total = replay.steps.length;
	let sufficientPredictionSteps = 0;
	let discrepancySteps = 0;
	let exactTokenErrorSum = 0;
	let exactTokenErrorCount = 0;
	let boundedIntervalErrSum = 0;
	let boundedLowerErrSum = 0;
	let boundedUpperErrSum = 0;
	let boundedTokenErrorCount = 0;
	let latencyErrorSum = 0;
	let latencyErrorCount = 0;

	const baselineCounts: Record<
		FixedComparisonBaselineId,
		{ observedSteps: number; unobservedCounterfactualSteps: number }
	> = {
		always_stock_minimal: { observedSteps: 0, unobservedCounterfactualSteps: 0 },
		always_direct_or_r0: { observedSteps: 0, unobservedCounterfactualSteps: 0 },
		always_traditional_heavy: { observedSteps: 0, unobservedCounterfactualSteps: 0 },
	};

	for (const step of replay.steps) {
		if (step.preStepPrediction.sufficientEvidence) {
			sufficientPredictionSteps += 1;
			const predMedian =
				step.preStepPrediction.newTokens?.median ??
				(step.preStepPrediction.newTokensBounds
					? (step.preStepPrediction.newTokensBounds.lowerInclusive.median +
							step.preStepPrediction.newTokensBounds.conservativeUpperDisjoint.median) /
						2
					: null);
			if (step.epistemicStatus === "observed" && typeof predMedian === "number") {
				if (typeof step.observedOutcome.newTokens === "number" && !step.observedOutcome.tokensBoundedOnly) {
					exactTokenErrorSum += Math.abs(step.observedOutcome.newTokens - predMedian);
					exactTokenErrorCount += 1;
				} else if (step.observedOutcome.newTokensBounds) {
					const lo = step.observedOutcome.newTokensBounds.lowerInclusive;
					const hi = step.observedOutcome.newTokensBounds.conservativeUpperDisjoint;
					const dist = predMedian < lo ? lo - predMedian : predMedian > hi ? predMedian - hi : 0;
					boundedIntervalErrSum += dist;
					boundedLowerErrSum += Math.abs(lo - predMedian);
					boundedUpperErrSum += Math.abs(hi - predMedian);
					boundedTokenErrorCount += 1;
				}
			}
			if (
				step.epistemicStatus === "observed" &&
				typeof step.observedOutcome.latencyMs === "number" &&
				step.preStepPrediction.latencyMs
			) {
				latencyErrorSum += Math.abs(step.observedOutcome.latencyMs - step.preStepPrediction.latencyMs.median);
				latencyErrorCount += 1;
			}
		}
		if (step.epistemicStatus === "unobserved_counterfactual") {
			discrepancySteps += 1;
		}
		for (const bId of ["always_stock_minimal", "always_direct_or_r0", "always_traditional_heavy"] as const) {
			if (step.baselineComparisons[bId].epistemicStatus === "observed") {
				baselineCounts[bId].observedSteps += 1;
			} else {
				baselineCounts[bId].unobservedCounterfactualSteps += 1;
			}
		}
	}

	const round3 = (v: number): number => Math.round(v * 1000) / 1000;
	const exactMae = exactTokenErrorCount > 0 ? Math.round(exactTokenErrorSum / exactTokenErrorCount) : null;
	return {
		schemaVersion: 1,
		totalSteps: total,
		sufficientPredictionSteps,
		predictionCoverageRate: total > 0 ? round3(sufficientPredictionSteps / total) : 0,
		abstentionSteps: replay.abstainedSteps,
		abstentionRate: total > 0 ? round3(replay.abstainedSteps / total) : 0,
		discrepancyStepsVsObservedController: discrepancySteps,
		discrepancyRateVsObservedController: total > 0 ? round3(discrepancySteps / total) : 0,
		evaluatedNumericErrorSteps: Math.max(exactTokenErrorCount + boundedTokenErrorCount, latencyErrorCount),
		exactTokenErrorSteps: exactTokenErrorCount,
		boundedTokenErrorSteps: boundedTokenErrorCount,
		observedNewTokenMae: exactMae,
		observedExactNewTokenMae: exactMae,
		observedNewTokenIntervalMae:
			boundedTokenErrorCount > 0 ? Math.round(boundedIntervalErrSum / boundedTokenErrorCount) : null,
		observedNewTokenLowerBoundMae:
			boundedTokenErrorCount > 0 ? Math.round(boundedLowerErrSum / boundedTokenErrorCount) : null,
		observedNewTokenUpperBoundMae:
			boundedTokenErrorCount > 0 ? Math.round(boundedUpperErrSum / boundedTokenErrorCount) : null,
		observedLatencyMsMae: latencyErrorCount > 0 ? Math.round(latencyErrorSum / latencyErrorCount) : null,
		calibrationStatus:
			sufficientPredictionSteps < 15 ? "uncalibrated_low_sample_exploratory" : "exploratory_candidate",
		fixedBaselines: baselineCounts,
		methodologyCaveat:
			"Counterfactual discrepancies & unobserved baseline steps stay strictly unmeasured until run in future paired arms; low-N descriptive error is non-calibrated.",
	};
}

export interface SeparatedUpwardLearningEntry {
	readonly experienceId: string;
	readonly taskId: string;
	readonly harness: string;
	readonly verifiedPass: boolean | null;
	readonly attribution: FailureAttributionKind;
	readonly podaResolverFailures: readonly string[];
	readonly contextCompactionLosses: readonly string[];
	readonly labSpecAmbiguities: readonly string[];
	readonly modelFormatErrors: readonly string[];
	readonly harnessBypassSuccesses: readonly string[];
	readonly predictorHonestAbstentions: readonly string[];
	readonly telemetryContractAudits: readonly string[];
	readonly observedConsumption: {
		readonly grossTokens: number | null;
		readonly newTokens: number | null;
		readonly latencyMs: number | null;
		readonly timeToFirstObservableEventMs: number | null;
	};
}

export interface SeparatedUpwardLearningReport {
	readonly schemaVersion: 1;
	readonly entries: readonly SeparatedUpwardLearningEntry[];
	readonly causalEconomicSuperiorityClaimAllowed: false;
	readonly preservesHistoricalFailuresUntouched: true;
	readonly nonCausalCaveat: string;
}

/**
 * Extracts strictly separated upward-learning dimensions so resolver bugs,
 * lab prompt/verifier ambiguity, model format errors, consumption/latency,
 * harness-bypass success, and honest shadow abstentions NEVER collapse into one verdict
 * or falsely justify economic superiority claims.
 */
export function extractSeparatedUpwardLearningReport(params: {
	experiences: readonly ExperienceRecord[];
	historicalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
}): SeparatedUpwardLearningReport {
	const validCorrs = (params.historicalCorrections ?? []).filter((c) =>
		verifyHistoricalEvidenceCorrectionIntegrity(c),
	);
	const entries: SeparatedUpwardLearningEntry[] = params.experiences.map((rec) => {
		const matchingCorrs = validCorrs.filter((c) => c.targetExperienceIds.includes(rec.experienceId));
		const allFindings = matchingCorrs.flatMap((c) => c.findings);
		const scoped = allFindings.filter((f) => findingTargetsRecord(f, rec));
		const findings = scoped.length > 0 ? scoped : allFindings;
		const { attribution } = classifyRecordAttribution(rec, matchingCorrs);

		const pick = (cat: HistoricalEvidenceCorrectionRecord["findings"][number]["category"]) =>
			findings.filter((f) => f.category === cat).map((f) => f.summary);

		return {
			experienceId: rec.experienceId,
			taskId: rec.task.taskId,
			harness: rec.configuration.harness ?? "unknown",
			verifiedPass: rec.outcome.verifiedPass,
			attribution,
			podaResolverFailures: pick("poda_resolver_failure"),
			contextCompactionLosses: pick("context_compaction_information_loss"),
			labSpecAmbiguities: pick("prompt_verifier_ambiguity"),
			modelFormatErrors: pick("model_format_error"),
			harnessBypassSuccesses: pick("harness_bypass_success"),
			predictorHonestAbstentions: pick("predictor_honest_abstention"),
			telemetryContractAudits: pick("telemetry_contract_misattribution"),
			observedConsumption: {
				grossTokens: rec.consumption.tokens?.grossTokens ?? null,
				newTokens: rec.consumption.tokens?.newTokens ?? null,
				latencyMs: rec.consumption.latencyMs ?? null,
				timeToFirstObservableEventMs: rec.consumption.timeToFirstObservableEventMs ?? null,
			},
		};
	});

	return {
		schemaVersion: 1,
		entries,
		causalEconomicSuperiorityClaimAllowed: false,
		preservesHistoricalFailuresUntouched: true,
		nonCausalCaveat:
			"Exploratory small-N traces with resolved/corrected anomalies CANNOT serve as causal proof of universal economic superiority.",
	};
}

// ---------------------------------------------------------------------------
// 9. PODA P05.2-R Recovered Corpus & Chronological Comparison Replay (Offline)
// ---------------------------------------------------------------------------

/**
 * Convenience entry point recovering the full unified T01..T02b + archived P01..P05 corpus
 * with external verifier reconciliations, append-only telemetry/historical corrections,
 * deferred billing reconciliation, strict temporal integrity, and privacy policy filtering.
 */
export function buildRecoveredP01ToP05Corpus(params: {
	stateRootDir?: string;
	cutoffTimestamp?: string | null;
	privacyContextFilter?: {
		readonly targetProjectId: string;
		readonly targetDataClass: DataClass;
		readonly allowCrossProjectD0Benchmarks?: boolean;
	} | null;
} = {}): SupervisedExperienceCorpus {
	return buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: true,
		includeRecoveredP01ToP05: true,
		stateRootDir: params.stateRootDir,
		cutoffTimestamp: params.cutoffTimestamp ?? null,
		privacyContextFilter: params.privacyContextFilter ?? null,
	});
}

export interface CorpusCohortReplayMetrics {
	readonly cohortId: "legacy_t01_t02b" | "recovered_p01_to_p05_uncorrected" | "recovered_p01_to_p05_reconciled";
	readonly totalCorpusEntries: number;
	readonly eligibleQualitySamples: number;
	readonly eligibleConsumptionSamples: number;
	readonly eligibleAvailabilitySamples: number;
	readonly totalChronologicalSteps: number;
	readonly sufficientPredictionSteps: number;
	readonly predictiveCoverageRate: number;
	readonly abstainedSteps: number;
	readonly abstentionReasonsHistogram: Readonly<Record<string, number>>;
	readonly strataSampleSizes: Readonly<Record<string, { total: number; qualityEligible: number; consumptionEligible: number }>>;
	readonly intervalErrorMetrics: {
		readonly evaluatedTokenScalarCount: number;
		readonly newTokensExactMae: number | null;
		readonly evaluatedTokenBoundsCount: number;
		readonly newTokensIntervalContainmentRate: number | null;
		readonly newTokensIntervalDistanceMae: number | null;
		readonly evaluatedLatencyCount: number;
		readonly latencyMaeMs: number | null;
		readonly evaluatedOutcomeCount: number;
		readonly passRateBrierError: number | null;
	};
	readonly exclusionBreakdown: Readonly<Record<string, number>>;
	readonly excludedDelayedCorrectionsTotal: number;
	readonly excludedDeferredVerdictsTotal: number;
	readonly sameTimestampTiesExcludedTotal: number;
}

export interface P052CorpusComparisonReplayReport {
	readonly schemaVersion: 1;
	readonly legacyT01ToT02b: CorpusCohortReplayMetrics;
	readonly recoveredUncorrected: CorpusCohortReplayMetrics;
	readonly recoveredReconciled: CorpusCohortReplayMetrics;
	readonly sensitivityToVersionsAndCorrections: {
		readonly totalEntriesAddedVsLegacy: number;
		readonly netReconciledPassOutcomesAdded: number;
		readonly telemetryCorrectionsAppliedCount: number;
		readonly historicalCorrectionsAppliedCount: number;
		readonly coverageRateDeltaReconciledVsUncorrected: number;
		readonly p0213CumulativeDeltaCorrectedGrossTokens: number;
		readonly p031AdditiveReasoningDeltaGrossTokens: number;
		readonly versionStrataCount: number;
	};
	readonly calibrationDisclaimer: string;
	readonly zeroFutureLeakageGuaranteed: true;
}

function intervalDistance(
	obsMin: number,
	obsMax: number,
	predMin: number,
	predMax: number,
): { contained: boolean; distance: number } {
	if (obsMax >= predMin && obsMin <= predMax) {
		return { contained: true, distance: 0 };
	}
	if (obsMax < predMin) return { contained: false, distance: predMin - obsMax };
	return { contained: false, distance: obsMin - predMax };
}

function summarizeCohortReplay(
	cohortId: CorpusCohortReplayMetrics["cohortId"],
	corpus: SupervisedExperienceCorpus,
	replay: ChronologicalOfflineReplayReport,
): CorpusCohortReplayMetrics {
	let sufficientPredictionSteps = 0;
	let abstainedPredSteps = 0;
	const abstentionReasonsHistogram: Record<string, number> = {};

	let tokenScalarErrSum = 0;
	let tokenScalarN = 0;
	let boundsContained = 0;
	let boundsDistSum = 0;
	let boundsN = 0;
	let latErrSum = 0;
	let latN = 0;
	let brierSum = 0;
	let outN = 0;
	let delayedCorrTotal = 0;
	let deferredVerTotal = 0;
	let tiesTotal = 0;

	for (const step of replay.steps) {
		delayedCorrTotal += step.excludedDelayedCorrectionsCount;
		deferredVerTotal += step.excludedDeferredVerdictsCount ?? 0;
		tiesTotal += step.sameTimestampExcludedCount;
		const pred = step.preStepPrediction;
		if (pred.sufficientEvidence) {
			sufficientPredictionSteps += 1;
			if (
				pred.newTokens !== null &&
				typeof step.observedOutcome.newTokens === "number"
			) {
				tokenScalarErrSum += Math.abs(step.observedOutcome.newTokens - pred.newTokens.median);
				tokenScalarN += 1;
			}
			const predBounds = pred.newTokensBounds ?? (pred.newTokens ? {
				lowerInclusive: { min: pred.newTokens.min, max: pred.newTokens.max },
				conservativeUpperDisjoint: { min: pred.newTokens.min, max: pred.newTokens.max },
			} : null);
			const obsBounds = step.observedOutcome.newTokensBounds ?? (
				typeof step.observedOutcome.newTokens === "number"
					? { lowerInclusive: step.observedOutcome.newTokens, conservativeUpperDisjoint: step.observedOutcome.newTokens }
					: null
			);
			if (predBounds && obsBounds) {
				const d = intervalDistance(
					obsBounds.lowerInclusive,
					obsBounds.conservativeUpperDisjoint,
					predBounds.lowerInclusive.min,
					predBounds.conservativeUpperDisjoint.max,
				);
				if (d.contained) boundsContained += 1;
				boundsDistSum += d.distance;
				boundsN += 1;
			}
			if (pred.latencyMs !== null && typeof step.observedOutcome.latencyMs === "number") {
				latErrSum += Math.abs(step.observedOutcome.latencyMs - pred.latencyMs.median);
				latN += 1;
			}
			if (pred.successProbability !== null && typeof step.observedOutcome.verifiedPass === "boolean") {
				const y = step.observedOutcome.verifiedPass ? 1 : 0;
				brierSum += (y - pred.successProbability.observedRate) ** 2;
				outN += 1;
			}
		} else {
			abstainedPredSteps += 1;
			const rKey = pred.abstentionReasons[0] ?? step.abstentionReason ?? "unspecified";
			const tag = rKey.includes("Insufficient")
				? "insufficient_sample_size"
				: rKey.includes("No direct empirical history")
					? "no_matched_stratum"
					: rKey.includes("No prior empirical")
						? "no_prior_runs_for_task_route"
						: rKey;
			abstentionReasonsHistogram[tag] = (abstentionReasonsHistogram[tag] ?? 0) + 1;
		}
	}

	const strataSampleSizes: Record<string, { total: number; qualityEligible: number; consumptionEligible: number }> = {};
	for (const e of corpus.normalizedEntries) {
		const key = `${e.harness}:${e.provider}:${e.canonicalModel}:${e.modality}:${e.record.task.taskClass}:${e.record.configuration.cliVersion ?? "none"}`;
		const slot = strataSampleSizes[key] ?? { total: 0, qualityEligible: 0, consumptionEligible: 0 };
		slot.total += 1;
		if (e.eligibilityDimensions.qualityEligible) slot.qualityEligible += 1;
		if (e.eligibilityDimensions.consumptionEligible) slot.consumptionEligible += 1;
		strataSampleSizes[key] = slot;
	}

	const nSteps = replay.steps.length;
	return {
		cohortId,
		totalCorpusEntries: corpus.normalizedEntries.length,
		eligibleQualitySamples: corpus.normalizedEntries.filter((e) => e.eligibilityDimensions.qualityEligible).length,
		eligibleConsumptionSamples: corpus.normalizedEntries.filter((e) => e.eligibilityDimensions.consumptionEligible).length,
		eligibleAvailabilitySamples: corpus.normalizedEntries.filter((e) => e.eligibilityDimensions.availabilityEligible).length,
		totalChronologicalSteps: nSteps,
		sufficientPredictionSteps,
		predictiveCoverageRate: nSteps > 0 ? Math.round((sufficientPredictionSteps / nSteps) * 10_000) / 10_000 : 0,
		abstainedSteps: abstainedPredSteps,
		abstentionReasonsHistogram,
		strataSampleSizes,
		intervalErrorMetrics: {
			evaluatedTokenScalarCount: tokenScalarN,
			newTokensExactMae: tokenScalarN > 0 ? Math.round((tokenScalarErrSum / tokenScalarN) * 100) / 100 : null,
			evaluatedTokenBoundsCount: boundsN,
			newTokensIntervalContainmentRate: boundsN > 0 ? Math.round((boundsContained / boundsN) * 10_000) / 10_000 : null,
			newTokensIntervalDistanceMae: boundsN > 0 ? Math.round((boundsDistSum / boundsN) * 100) / 100 : null,
			evaluatedLatencyCount: latN,
			latencyMaeMs: latN > 0 ? Math.round((latErrSum / latN) * 100) / 100 : null,
			evaluatedOutcomeCount: outN,
			passRateBrierError: outN > 0 ? Math.round((brierSum / outN) * 10_000) / 10_000 : null,
		},
		exclusionBreakdown: { ...corpus.inventory.exclusionBreakdown, ...corpus.countsByBucket },
		excludedDelayedCorrectionsTotal: delayedCorrTotal,
		excludedDeferredVerdictsTotal: deferredVerTotal,
		sameTimestampTiesExcludedTotal: tiesTotal,
	};
}

/**
 * Offline validation replay comparing the legacy operational corpus (`T01..T02b` = 10 records),
 * raw recovered P01–P05 without corrections/verifications, and the fully reconciled P01–P05 corpus.
 * Explicitly disclaims calibration or predictive superiority from sample count expansion.
 */
export function runP052CorpusComparisonReplay(params: {
	minSamplesForEstimates?: number;
} = {}): P052CorpusComparisonReplayReport {
	const minSamples = params.minSamplesForEstimates ?? 3;

	const legacyCorpus = buildSupervisedExperienceCorpus({ includeHistoricalT01ToT02b: true });
	const legacyReplay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: true,
		minSamplesForEstimates: minSamples,
	});
	const legacyMetrics = summarizeCohortReplay("legacy_t01_t02b", legacyCorpus, legacyReplay);

	// Uncorrected ablation: raw T01..T02b + archived P01..P05 WITHOUT reconciliations or historical/telemetry corrections
	const rawDataset = recoverUnifiedP01ToP05Dataset({
		includeHistoricalT01ToT02b: true,
		includeArchivedP01ToP05: true,
	});
	const uncorrCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: rawDataset.experiences,
	});
	const uncorrReplay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: rawDataset.experiences,
		minSamplesForEstimates: minSamples,
	});
	const uncorrMetrics = summarizeCohortReplay("recovered_p01_to_p05_uncorrected", uncorrCorpus, uncorrReplay);

	// Full reconciled corpus
	const reconciledCorpus = buildRecoveredP01ToP05Corpus();
	const reconciledReplay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: true,
		includeRecoveredP01ToP05: true,
		minSamplesForEstimates: minSamples,
	});
	const reconciledMetrics = summarizeCohortReplay(
		"recovered_p01_to_p05_reconciled",
		reconciledCorpus,
		reconciledReplay,
	);

	const netReconciledPasses = reconciledCorpus.normalizedEntries.filter(
		(e) =>
			e.reconciledOutcome.effectiveOutcomeStatus === "reconciled_external_pass" &&
			e.reconciledOutcome.internalVerifiedPass === null,
	).length;

	return {
		schemaVersion: 1,
		legacyT01ToT02b: legacyMetrics,
		recoveredUncorrected: uncorrMetrics,
		recoveredReconciled: reconciledMetrics,
		sensitivityToVersionsAndCorrections: {
			totalEntriesAddedVsLegacy: reconciledMetrics.totalCorpusEntries - legacyMetrics.totalCorpusEntries,
			netReconciledPassOutcomesAdded: netReconciledPasses,
			telemetryCorrectionsAppliedCount: reconciledCorpus.normalizedEntries.filter((e) => e.telemetryAdjusted).length,
			historicalCorrectionsAppliedCount: reconciledCorpus.normalizedEntries.filter(
				(e) => e.activeCorrections.length > 0,
			).length,
			coverageRateDeltaReconciledVsUncorrected:
				Math.round((reconciledMetrics.predictiveCoverageRate - uncorrMetrics.predictiveCoverageRate) * 10_000) /
				10_000,
			p0213CumulativeDeltaCorrectedGrossTokens: -54_448,
			p031AdditiveReasoningDeltaGrossTokens: 1_545,
			versionStrataCount: Object.keys(reconciledMetrics.strataSampleSizes).length,
		},
		calibrationDisclaimer:
			"NO_CALIBRATION_OR_SUPERIORITY_CLAIMED: recovered P01-P05 strata span heterogeneous tasks, harnesses, endpoints, and uncalibrated small-N pilots; higher coverage measures historical matching under strict temporal gating only.",
		zeroFutureLeakageGuaranteed: true,
	};
}
