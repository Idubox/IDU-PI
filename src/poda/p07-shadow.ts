/**
 * PODA P07-A — shadow-only cerebellum wrapper and multi-dimensional marginal
 * utility records. Reuses existing `ShadowLearningRecommendationRecord`,
 * `SupervisedRecommendationProposal` and frozen-check helpers; it never changes
 * active predictor behavior and grants zero execution authority.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	assertShadowPredictionFrozenAndValid,
	verifyShadowRecommendationIntegrity,
	type ShadowLearningRecommendationRecord,
	type SupervisedRecommendationProposal,
} from "./supervised-learning.js";
import {
	deepFreezeP07,
	sha256P07Canonical,
	type P07ProfileId,
	type P07TaskId,
} from "./p07-policy.js";

export type P07ShadowProposalAction =
	| "keep_stock"
	| "keep_assistance"
	| "withdraw_optional_capability"
	| "expand_assistance"
	| "abstain_insufficient_evidence";

export const P07_SHADOW_PROPOSAL_ACTIONS: readonly P07ShadowProposalAction[] = Object.freeze([
	"keep_stock",
	"keep_assistance",
	"withdraw_optional_capability",
	"expand_assistance",
	"abstain_insufficient_evidence",
]);

export interface P07ShadowDecisionEvidence {
	readonly sufficientEvidence: boolean;
	readonly targetMatchedOutcomeSamples: number;
	readonly confidenceGrade: string;
	readonly matchPrecision: string;
	readonly abstentionReasons: readonly string[];
	readonly calibrationWarning: string;
}

export function extractP07ShadowDecisionEvidence(
	shadow: ShadowLearningRecommendationRecord,
): P07ShadowDecisionEvidence {
	return {
		sufficientEvidence: shadow.uncertaintyAndRisks.sufficientEvidence,
		targetMatchedOutcomeSamples: shadow.evidenceSummary.targetMatchedOutcomeSamples,
		confidenceGrade: shadow.evidenceSummary.confidenceGrade,
		matchPrecision: shadow.evidenceSummary.matchPrecision,
		abstentionReasons: [...shadow.abstentionReasons],
		calibrationWarning: shadow.uncertaintyAndRisks.calibrationWarning,
	};
}

export interface P07ShadowProposalConfiguration {
	readonly taskId: P07TaskId;
	readonly taskFamily: string;
	readonly profileId: P07ProfileId;
	readonly profileManifestFingerprintSha256: string;
	readonly backpackFingerprint: string | null;
	readonly harness: string | null;
	readonly provider: string | null;
	readonly model: string | null;
	readonly modelRevision: string | null;
	readonly effort: string | null;
}

export interface P07ShadowProposalRecord {
	readonly schemaVersion: 1;
	readonly proposalId: string;
	readonly policyId: "p07-supervised-subtractive-shadow/v1";
	readonly recordedAt: string;
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
	readonly profileManifestFingerprintSha256: string;
	readonly action: P07ShadowProposalAction;
	readonly targetOptionalCapabilityId: string | null;
	readonly configuration: P07ShadowProposalConfiguration;
	readonly evidence: {
		readonly sourceShadowRecordId: string;
		readonly sourceShadowHashSha256: string;
		readonly sourceSupervisedProposalIds: readonly string[];
		readonly evidenceSampleSize: number;
		readonly totalCorpusEntries: number;
		readonly causalEligibleSamples: number;
		readonly targetMatchedOutcomeSamples: number;
		readonly matchPrecision: string;
		readonly sufficientEvidence: boolean;
		readonly confidenceGrade: string;
		readonly abstentionReasons: readonly string[];
	};
	readonly uncertainty: {
		readonly calibrationWarning: string;
		readonly interruptionRiskRate: number | null;
		readonly reworkRiskRate: number | null;
		readonly notes: readonly string[];
	};
	readonly reasons: readonly string[];
	readonly unobservedCounterfactualDisclosure: {
		readonly differsFromActive: boolean;
		readonly counterfactualMarkedObserved: false;
		readonly measuredSavingsClaimed: false;
		readonly note: string;
	};
	readonly preservesMandatoryControls: true;
	readonly shadowOnlyZeroExecutionAuthority: true;
	readonly autoApplyForbidden: true;
	readonly frozenBeforeExecution: true;
	readonly recordHashSha256: string;
	readonly activePredictorBehaviorModified: false;
}

export function deriveP07ShadowProposalAction(params: {
	profileId: P07ProfileId;
	optionalCapabilityIds: readonly string[];
	evidence: P07ShadowDecisionEvidence;
	existingSupervisedProposals?: readonly SupervisedRecommendationProposal[];
	minSamples?: number;
}): { action: P07ShadowProposalAction; targetOptionalCapabilityId: string | null; reasons: string[] } {
	const minSamples = params.minSamples ?? 3;
	const optionalIds = [...params.optionalCapabilityIds];
	const sample = params.evidence.targetMatchedOutcomeSamples;
	const proposals = params.existingSupervisedProposals ?? [];
	if (!params.evidence.sufficientEvidence || sample < minSamples) {
		return {
			action: "abstain_insufficient_evidence",
			targetOptionalCapabilityId: optionalIds[0] ?? null,
			reasons: [
				`Insufficient causal evidence for exact configuration/model revision (n=${sample} < ${minSamples} or not sufficient).`,
				...params.evidence.abstentionReasons,
				params.evidence.calibrationWarning,
			],
		};
	}
	if (optionalIds.length > 0) {
		const ablation = proposals.find(
			(p) =>
				p.dimension === "capability_ablation" &&
				p.status === "proposed_for_validation" &&
				optionalIds.includes(p.targetScope.targetCapabilityId ?? ""),
		);
		if (ablation) {
			return {
				action: "withdraw_optional_capability",
				targetOptionalCapabilityId: ablation.targetScope.targetCapabilityId ?? optionalIds[0],
				reasons: [
					`Existing supervised proposal ${ablation.proposalId} proposes controlled optional ablation; mandatory controls remain protected.`,
					"Low usage alone is not proof of dispensability; removal requires supervised paired ablation with independent verification and reversal.",
					ablation.rationale,
				],
			};
		}
		const guard = proposals.find(
			(p) =>
				p.dimension === "capability_retention_guard" &&
				optionalIds.includes(p.targetScope.targetCapabilityId ?? ""),
		);
		if (guard) {
			return {
				action: "keep_assistance",
				targetOptionalCapabilityId: guard.targetScope.targetCapabilityId ?? optionalIds[0],
				reasons: [
					`Existing retention guard ${guard.proposalId} protects this assistance despite low usage.`,
					guard.rationale,
				],
			};
		}
		return {
			action: "keep_assistance",
			targetOptionalCapabilityId: optionalIds[0],
			reasons: [
				"Sufficient evidence available for exact revision/configuration; assistive profile remains current selection (shadow only, no application).",
			],
		};
	}
	const expansion = proposals.find(
		(p) =>
			p.status === "proposed_for_validation" &&
			(p.dimension === "modality_shift" || p.dimension === "route_shift") &&
			(p.targetScope.recommendedModality === "expose" ||
				p.targetScope.recommendedModality === "specialize"),
	);
	if (expansion) {
		return {
			action: "expand_assistance",
			targetOptionalCapabilityId: null,
			reasons: [
				`Existing supervised proposal ${expansion.proposalId} supports validating a richer optional assistance level.`,
				expansion.rationale,
			],
		};
	}
	return {
		action: "keep_stock",
		targetOptionalCapabilityId: null,
		reasons: [
			"Sufficient evidence available for exact revision/configuration; stock baseline remains current selection (shadow only, no application).",
		],
	};
}

export function buildP07ShadowProposal(params: {
	taskId: P07TaskId;
	taskFamily: string;
	profileId: P07ProfileId;
	profileManifestFingerprintSha256: string;
	modelRevision: string | null;
	recordedAt: string;
	existingShadow: ShadowLearningRecommendationRecord;
	existingSupervisedProposals?: readonly SupervisedRecommendationProposal[];
	optionalCapabilityIds?: readonly string[];
}): P07ShadowProposalRecord {
	assertShadowPredictionFrozenAndValid(params.existingShadow);
	if (!verifyShadowRecommendationIntegrity(params.existingShadow)) {
		throw new Error("P07 shadow proposal requires an integrity-verified existing shadow recommendation.");
	}
	const shadow = params.existingShadow;
	const evidence = extractP07ShadowDecisionEvidence(shadow);
	const derived = deriveP07ShadowProposalAction({
		profileId: params.profileId,
		optionalCapabilityIds: params.optionalCapabilityIds ?? [],
		evidence,
		existingSupervisedProposals: params.existingSupervisedProposals,
	});
	const actual = shadow.actualDecision;
	const unsignedBody = {
		schemaVersion: 1 as const,
		proposalId: `p07-sp-${sha256P07Canonical({
			shadowId: shadow.shadowId,
			shadowHash: shadow.recordHashSha256,
			profileId: params.profileId,
			action: derived.action,
			recordedAt: params.recordedAt,
		}).slice(0, 16)}`,
		policyId: "p07-supervised-subtractive-shadow/v1" as const,
		recordedAt: params.recordedAt,
		taskId: params.taskId,
		profileId: params.profileId,
		profileManifestFingerprintSha256: params.profileManifestFingerprintSha256,
		action: derived.action,
		targetOptionalCapabilityId: derived.targetOptionalCapabilityId,
		configuration: {
			taskId: params.taskId,
			taskFamily: params.taskFamily,
			profileId: params.profileId,
			profileManifestFingerprintSha256: params.profileManifestFingerprintSha256,
			backpackFingerprint: actual.backpackFingerprint ?? null,
			harness: actual.harness ?? null,
			provider: actual.provider ?? null,
			model: actual.model ?? null,
			modelRevision: params.modelRevision,
			effort: actual.effort ?? null,
		},
		evidence: {
			sourceShadowRecordId: shadow.shadowId,
			sourceShadowHashSha256: shadow.recordHashSha256,
			sourceSupervisedProposalIds: (params.existingSupervisedProposals ?? []).map((p) => p.proposalId),
			evidenceSampleSize: evidence.targetMatchedOutcomeSamples,
			totalCorpusEntries: shadow.evidenceSummary.totalCorpusEntries,
			causalEligibleSamples: shadow.evidenceSummary.causalEligibleSamples,
			targetMatchedOutcomeSamples: evidence.targetMatchedOutcomeSamples,
			matchPrecision: evidence.matchPrecision,
			sufficientEvidence: evidence.sufficientEvidence,
			confidenceGrade: evidence.confidenceGrade,
			abstentionReasons: [...evidence.abstentionReasons],
		},
		uncertainty: {
			calibrationWarning: evidence.calibrationWarning,
			interruptionRiskRate: shadow.uncertaintyAndRisks.interruptionRiskRate,
			reworkRiskRate: shadow.uncertaintyAndRisks.reworkRiskRate,
			notes: [
				"Uncertainty is preserved from the existing shadow recommendation; no new calibrated estimate is invented.",
				...(evidence.sufficientEvidence ? [] : ["Insufficient evidence: withhold recommendation rather than applying a default."]),
			],
		},
		reasons: derived.reasons,
		unobservedCounterfactualDisclosure: {
			differsFromActive: shadow.decisionDiff.differs,
			counterfactualMarkedObserved: false as const,
			measuredSavingsClaimed: false as const,
			note: "Any non-selected intervention outcome remains an unobserved counterfactual; it is never reported as measured savings.",
		},
		preservesMandatoryControls: true as const,
		shadowOnlyZeroExecutionAuthority: true as const,
		autoApplyForbidden: true as const,
		frozenBeforeExecution: true as const,
		activePredictorBehaviorModified: false as const,
	};
	const record: P07ShadowProposalRecord = {
		...unsignedBody,
		recordHashSha256: sha256P07Canonical(unsignedBody),
	};
	return deepFreezeP07(record);
}

export function verifyP07ShadowProposalIntegrity(record: P07ShadowProposalRecord): boolean {
	if (
		!record ||
		record.schemaVersion !== 1 ||
		record.frozenBeforeExecution !== true ||
		record.shadowOnlyZeroExecutionAuthority !== true ||
		record.autoApplyForbidden !== true ||
		record.preservesMandatoryControls !== true ||
		record.activePredictorBehaviorModified !== false
	) {
		return false;
	}
	const { recordHashSha256, ...unsignedBody } = record;
	return sha256P07Canonical(unsignedBody) === recordHashSha256;
}

export function assertP07ShadowProposalFrozenAndValid(record: P07ShadowProposalRecord): void {
	if (!record.frozenBeforeExecution) {
		throw new Error("P07_SHADOW_PROPOSAL_INTEGRITY_FAILED: frozenBeforeExecution must be true.");
	}
	if (!Object.isFrozen(record)) {
		throw new Error("P07_SHADOW_PROPOSAL_INTEGRITY_FAILED: record must be deeply frozen.");
	}
	if (!verifyP07ShadowProposalIntegrity(record)) {
		throw new Error("P07_SHADOW_PROPOSAL_INTEGRITY_FAILED: recordHashSha256 verification failed.");
	}
}

export function appendP07ShadowProposal(filePath: string, record: P07ShadowProposalRecord): void {
	assertP07ShadowProposalFrozenAndValid(record);
	mkdirSync(dirname(filePath), { recursive: true });
	appendFileSync(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

export function readP07ShadowProposals(filePath: string): {
	records: P07ShadowProposalRecord[];
	corruptedLines: number;
	tamperedRecords: number;
} {
	if (!existsSync(filePath)) return { records: [], corruptedLines: 0, tamperedRecords: 0 };
	const lines = readFileSync(filePath, "utf8").split(/\r?\n/).filter((l) => l.trim());
	const records: P07ShadowProposalRecord[] = [];
	let corruptedLines = 0;
	let tamperedRecords = 0;
	for (const line of lines) {
		try {
			const parsed = JSON.parse(line) as P07ShadowProposalRecord;
			if (verifyP07ShadowProposalIntegrity(parsed)) records.push(parsed);
			else tamperedRecords += 1;
		} catch {
			corruptedLines += 1;
		}
	}
	return { records, corruptedLines, tamperedRecords };
}

export interface P07UtilityObservation {
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
	readonly verifiedPass: boolean | null;
	readonly defectsCount: number | null;
	readonly newTokens: number | null;
	readonly cachedTokens: number | null;
	readonly grossTokens: number | null;
	readonly wallClockMs: number | null;
	readonly quotaShortPp: number | null;
	readonly quotaWeeklyPp: number | null;
	readonly delegationCount: number | null;
	readonly handoffCount: number | null;
	readonly verificationExecutions: number;
	readonly reworkAttempts: number | null;
	readonly lateDefectsCount: number;
	readonly lateDefectNotes: readonly string[];
}

export interface P07MarginalUtilityReport {
	readonly schemaVersion: 1;
	readonly policyId: "p07-marginal-utility/v1";
	readonly recordedAt: string;
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
	readonly modelRevision: string | null;
	readonly syntheticOnly: boolean;
	readonly efficiencyEvidenceStatus:
		| "synthetic_offline_not_real_efficiency_evidence"
		| "observed_multidimensional_not_scalar_causal";
	readonly dimensions: {
		readonly verifiedQuality: {
			readonly verifiedPass: boolean | null;
			readonly defectsCount: number | null;
			readonly reworkAttempts: number | null;
		};
		readonly tokens: {
			readonly newTokens: number | null;
			readonly cachedTokens: number | null;
			readonly grossTokens: number | null;
		};
		readonly time: { readonly wallClockMs: number | null };
		readonly quota: { readonly shortPp: number | null; readonly weeklyPp: number | null };
		readonly coordination: { readonly delegationCount: number | null; readonly handoffCount: number | null };
		readonly verifications: { readonly executionsCount: number };
		readonly lateDefects: { readonly count: number; readonly notes: readonly string[] };
	};
	readonly noScalarCrossProviderCostFunction: true;
	readonly counterfactualDisclosure: {
		readonly unobservedResultMarkedMeasured: false;
		readonly measuredSavingsClaimed: false;
		readonly note: string;
	};
}

export function buildP07MarginalUtilityReport(params: {
	observation: P07UtilityObservation;
	recordedAt: string;
	modelRevision: string | null;
	syntheticOnly: boolean;
}): P07MarginalUtilityReport {
	const o = params.observation;
	return deepFreezeP07({
		schemaVersion: 1 as const,
		policyId: "p07-marginal-utility/v1" as const,
		recordedAt: params.recordedAt,
		taskId: o.taskId,
		profileId: o.profileId,
		modelRevision: params.modelRevision,
		syntheticOnly: params.syntheticOnly,
		efficiencyEvidenceStatus: params.syntheticOnly
			? ("synthetic_offline_not_real_efficiency_evidence" as const)
			: ("observed_multidimensional_not_scalar_causal" as const),
		dimensions: {
			verifiedQuality: {
				verifiedPass: o.verifiedPass,
				defectsCount: o.defectsCount,
				reworkAttempts: o.reworkAttempts,
			},
			tokens: {
				newTokens: o.newTokens,
				cachedTokens: o.cachedTokens,
				grossTokens: o.grossTokens,
			},
			time: { wallClockMs: o.wallClockMs },
			quota: { shortPp: o.quotaShortPp, weeklyPp: o.quotaWeeklyPp },
			coordination: { delegationCount: o.delegationCount, handoffCount: o.handoffCount },
			verifications: { executionsCount: o.verificationExecutions },
			lateDefects: { count: o.lateDefectsCount, notes: [...o.lateDefectNotes] },
		},
		noScalarCrossProviderCostFunction: true as const,
		counterfactualDisclosure: {
			unobservedResultMarkedMeasured: false as const,
			measuredSavingsClaimed: false as const,
			note: "Dimensions are reported separately; no cross-provider scalar cost score and no measured savings for unobserved counterfactuals.",
		},
	});
}

export interface P07UnobservedCounterfactualRecord {
	readonly schemaVersion: 1;
	readonly taskId: P07TaskId;
	readonly observedProfileId: P07ProfileId;
	readonly counterfactualProfileId: P07ProfileId;
	readonly epistemicStatus: "unobserved_counterfactual";
	readonly measuredSavingsClaimed: false;
	readonly observedEvidenceRefs: readonly string[];
	readonly note: string;
}

export function buildP07UnobservedCounterfactualRecord(params: {
	taskId: P07TaskId;
	observedProfileId: P07ProfileId;
	counterfactualProfileId: P07ProfileId;
	observedEvidenceRefs: readonly string[];
}): P07UnobservedCounterfactualRecord {
	return deepFreezeP07({
		schemaVersion: 1 as const,
		taskId: params.taskId,
		observedProfileId: params.observedProfileId,
		counterfactualProfileId: params.counterfactualProfileId,
		epistemicStatus: "unobserved_counterfactual" as const,
		measuredSavingsClaimed: false as const,
		observedEvidenceRefs: [...params.observedEvidenceRefs],
		note: "Outcome for the non-selected profile is counterfactual and is never presented as measured savings.",
	});
}

/**
 * Compares synthetic offline observations only to label the acceptance scenario.
 * It deliberately returns no scalar cost and marks real efficiency evidence false.
 */
export function evaluateP07OfflinePairScenario(params: {
	taskId: P07TaskId;
	baseline: P07UtilityObservation;
	candidate: P07UtilityObservation;
}): {
	scenarioLabel: "assistance_helps" | "assistance_hurts" | "inconclusive_or_mixed";
	syntheticOnly: true;
	realEfficiencyEvidence: false;
	noScalarCostFunction: true;
	qualityDelta: {
		baselinePassed: boolean | null;
		candidatePassed: boolean | null;
	};
	separateDimensionDeltas: {
		newTokensDelta: number | null;
		cachedTokensDelta: number | null;
		grossTokensDelta: number | null;
		wallClockMsDelta: number | null;
		defectsDelta: number | null;
		reworkDelta: number | null;
		lateDefectsDelta: number;
	};
	note: string;
} {
	const b = params.baseline.verifiedPass;
	const c = params.candidate.verifiedPass;
	let label: "assistance_helps" | "assistance_hurts" | "inconclusive_or_mixed" =
		"inconclusive_or_mixed";
	if (b === false && c === true) label = "assistance_helps";
	else if (b === true && c === false) label = "assistance_hurts";
	const delta = (a: number | null, b: number | null): number | null =>
		a === null || b === null ? null : b - a;
	return deepFreezeP07({
		scenarioLabel: label,
		syntheticOnly: true as const,
		realEfficiencyEvidence: false as const,
		noScalarCostFunction: true as const,
		qualityDelta: { baselinePassed: b, candidatePassed: c },
		separateDimensionDeltas: {
			newTokensDelta: delta(params.baseline.newTokens, params.candidate.newTokens),
			cachedTokensDelta: delta(params.baseline.cachedTokens, params.candidate.cachedTokens),
			grossTokensDelta: delta(params.baseline.grossTokens, params.candidate.grossTokens),
			wallClockMsDelta: delta(params.baseline.wallClockMs, params.candidate.wallClockMs),
			defectsDelta: delta(params.baseline.defectsCount, params.candidate.defectsCount),
			reworkDelta: delta(params.baseline.reworkAttempts, params.candidate.reworkAttempts),
			lateDefectsDelta: params.candidate.lateDefectsCount - params.baseline.lateDefectsCount,
		},
		note: "Synthetic scripted offline scenario only; these metrics do not constitute real efficiency evidence.",
	});
}
