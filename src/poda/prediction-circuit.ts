/**
 * PODA P03.0 — Predictive Circuit (Versioned Immutable PredictionRecord + Append-Only Deviations)
 *
 * Records explicit pre-execution predictions BEFORE running any model or tool,
 * preserving `unknown` strictly as `null` (NEVER fabricating estimates without
 * sufficient evidence), and links post-execution experiences as well as defects
 * discovered AFTER task completion via append-only deviation records.
 *
 * Hard epistemic guardrails:
 *  - `PredictionRecord` is versioned (`schemaVersion: 1`), checksummed, and immutable.
 *  - No autonomous learning, auto-editing, or self-repair is implemented here.
 */
import { createHash, randomUUID } from "node:crypto";
import type { ConfidenceGrade, DataClass, ExperienceRecord } from "../routing-advisor.js";
import type { PlannedBackpack } from "./backpack-planner.js";
import { appendCheckedJsonl, readCheckedJsonlWithRecovery } from "./stores.js";

export interface PredictionEstimates {
	grossTokens: number | null;
	newTokens: number | null;
	window5hPp: number | null;
	windowWeeklyPp: number | null;
	meteredCostUsd: number | null;
	additionalMonetarySpendUsd: number | null;
	apiEquivalentUsd: number | null;
	latencyMs: number | null;
}

export interface PredictionQualityExpectation {
	/** Expected verified pass probability in [0, 1], or `null` when evidence is insufficient. */
	expectedPassRate: number | null;
	confidenceGrade: ConfidenceGrade;
	evidenceSampleSize: number;
	uncertaintyNote: string;
}

export interface PredictionRiskAssessment {
	riskLevel: "low" | "medium" | "high" | "unknown";
	predictedImpact: string;
	dataClass: DataClass;
	requiresWrite: boolean;
}

export interface RejectedAlternativeSummary {
	alternativeId: string;
	kind: "route" | "model" | "capability" | "methodology" | "session";
	reason: string;
}

export interface PredictionRecord {
	readonly schemaVersion: 1;
	readonly predictionId: string;
	readonly recordedAt: string;
	readonly taskId: string;
	readonly projectId: string;
	readonly planId: string;
	readonly experimentRunId: string | null;
	readonly commitRef: string | null;
	/** False when empirical evidence is absent/insufficient; guarantees numeric estimates stay `null` rather than invented. */
	readonly evidenceSufficientForNumericEstimates: boolean;
	readonly estimates: Readonly<PredictionEstimates>;
	readonly expectedQuality: Readonly<PredictionQualityExpectation>;
	readonly expectedRisk: Readonly<PredictionRiskAssessment>;
	readonly plannedCapabilities: ReadonlyArray<{ id: string; reason: string }>;
	readonly plannedMethodology: string | null;
	readonly plannedVerification: string[];
	readonly rejectedAlternatives: ReadonlyArray<Readonly<RejectedAlternativeSummary>>;
	/** SHA-256 over the immutable prediction payload for tamper/corruption detection. */
	readonly recordHashSha256: string;
}

export interface CreatePredictionRecordInput {
	taskId: string;
	projectId: string;
	plan: PlannedBackpack;
	dataClass: DataClass;
	requiresWrite: boolean;
	predictedImpact: string;
	riskLevel?: "low" | "medium" | "high" | "unknown";
	plannedVerification?: string[];
	rejectedAlternatives?: RejectedAlternativeSummary[];
	experimentRunId?: string | null;
	commitRef?: string | null;
	/** Empirical sample size backing numeric estimates (`0` => insufficient evidence => numeric estimates MUST stay `null`!). */
	evidenceSampleSize: number;
	confidenceGrade?: ConfidenceGrade;
	uncertaintyNote?: string;
	estimates?: Partial<PredictionEstimates>;
	expectedPassRate?: number | null;
	nowFn?: () => string;
}

export interface PredictionDeviationDeltas {
	grossTokensDelta: number | null;
	newTokensDelta: number | null;
	window5hPpDelta: number | null;
	windowWeeklyPpDelta: number | null;
	additionalMonetarySpendUsdDelta: number | null;
	latencyMsDelta: number | null;
}

export interface PredictionDeviationRecord {
	readonly schemaVersion: 1;
	readonly deviationId: string;
	readonly recordedAt: string;
	readonly predictionId: string;
	readonly experienceId: string;
	readonly taskId: string;
	readonly discoveryTiming: "immediate_post_execution" | "post_completion_delayed";
	readonly deltas: Readonly<PredictionDeviationDeltas>;
	readonly verifiedPassActual: boolean | null;
	readonly defectsDiscovered: number | null;
	readonly defectSummary: string | null;
	readonly notes: string[];
	/** Hard P03.0 invariant: deviations are observational records only (zero autonomous learning/auto-edit). */
	readonly autonomousLearningApplied: false;
	readonly autoEditForbidden: true;
}

function nullableDelta(actual: number | null | undefined, predicted: number | null | undefined): number | null {
	if (
		typeof actual !== "number" ||
		!Number.isFinite(actual) ||
		typeof predicted !== "number" ||
		!Number.isFinite(predicted)
	) {
		return null;
	}
	return Math.round((actual - predicted) * 10000) / 10000;
}

/**
 * Constructs a versioned, checksummed, deeply frozen `PredictionRecord`.
 * Enforces epistemic honesty: when `evidenceSampleSize <= 0`, numeric predictions
 * are forced to `null` (`unknown !== 0`) so the system never invents fake numbers.
 */
export function createPredictionRecord(input: CreatePredictionRecordInput): PredictionRecord {
	const recordedAt = input.nowFn ? input.nowFn() : new Date().toISOString();
	const predictionId = `pred-${randomUUID()}`;
	const sufficient = Number.isFinite(input.evidenceSampleSize) && input.evidenceSampleSize > 0;

	const rawEst = input.estimates ?? {};
	const estimates: PredictionEstimates = sufficient
		? {
				grossTokens: rawEst.grossTokens ?? null,
				newTokens: rawEst.newTokens ?? null,
				window5hPp: rawEst.window5hPp ?? null,
				windowWeeklyPp: rawEst.windowWeeklyPp ?? null,
				meteredCostUsd: rawEst.meteredCostUsd ?? null,
				additionalMonetarySpendUsd: rawEst.additionalMonetarySpendUsd ?? null,
				apiEquivalentUsd: rawEst.apiEquivalentUsd ?? null,
				latencyMs: rawEst.latencyMs ?? null,
			}
		: {
				grossTokens: null,
				newTokens: null,
				window5hPp: null,
				windowWeeklyPp: null,
				meteredCostUsd: null,
				additionalMonetarySpendUsd: null,
				apiEquivalentUsd: null,
				latencyMs: null,
			};

	const expectedQuality: PredictionQualityExpectation = {
		expectedPassRate: sufficient ? (input.expectedPassRate ?? null) : null,
		confidenceGrade: sufficient ? (input.confidenceGrade ?? "exploratory_low_n") : "none",
		evidenceSampleSize: Math.max(0, Math.floor(input.evidenceSampleSize)),
		uncertaintyNote:
			input.uncertaintyNote ??
			(sufficient
				? `Backed by n=${Math.floor(input.evidenceSampleSize)} prior observation(s); uncertainty remains non-zero.`
				: "Insufficient empirical evidence (n=0); numeric predictions intentionally left null (unknown !== 0)."),
	};

	const rejectedAlternatives: RejectedAlternativeSummary[] = [
		...(input.rejectedAlternatives ?? []),
		...input.plan.rejected.map((r) => ({
			alternativeId: r.id,
			kind: "capability" as const,
			reason: `${r.reasonCode}: ${r.detail}`,
		})),
	];

	const unsignedBody = {
		schemaVersion: 1 as const,
		predictionId,
		recordedAt,
		taskId: input.taskId,
		projectId: input.projectId,
		planId: input.plan.planId,
		experimentRunId: input.experimentRunId ?? null,
		commitRef: input.commitRef ?? null,
		evidenceSufficientForNumericEstimates: sufficient,
		estimates,
		expectedQuality,
		expectedRisk: {
			riskLevel: input.riskLevel ?? (input.requiresWrite ? "medium" : "low"),
			predictedImpact: input.predictedImpact,
			dataClass: input.dataClass,
			requiresWrite: input.requiresWrite,
		},
		plannedCapabilities: input.plan.selected.map((s) => ({ id: s.id, reason: s.reason })),
		plannedMethodology: input.plan.proposals.methodologyId,
		plannedVerification: input.plannedVerification ?? [input.plan.proposals.auditLevel],
		rejectedAlternatives,
	};

	const recordHashSha256 = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	const record: PredictionRecord = { ...unsignedBody, recordHashSha256 };

	Object.freeze(record.estimates);
	Object.freeze(record.expectedQuality);
	Object.freeze(record.expectedRisk);
	Object.freeze(record.plannedCapabilities);
	Object.freeze(record.plannedVerification);
	Object.freeze(record.rejectedAlternatives);
	return Object.freeze(record);
}

/**
 * Verifies the SHA-256 hash of a persisted `PredictionRecord` to detect corruption or tampering.
 */
export function verifyPredictionRecordIntegrity(record: PredictionRecord): boolean {
	const { recordHashSha256, ...unsignedBody } = record;
	const recomputed = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return recomputed === recordHashSha256;
}

/**
 * Computes an append-only `PredictionDeviationRecord` linking a pre-execution `PredictionRecord`
 * with an observed `ExperienceRecord` (`actual - predicted`, preserving `unknown` as `null`).
 */
export function computePredictionDeviation(params: {
	prediction: PredictionRecord;
	experience: ExperienceRecord;
	accountKey?: string;
	notes?: string[];
	nowFn?: () => string;
}): PredictionDeviationRecord {
	const { prediction, experience } = params;
	const qDelta =
		params.accountKey && experience.consumption.quotaDeltaByAccount[params.accountKey]
			? experience.consumption.quotaDeltaByAccount[params.accountKey]
			: Object.values(experience.consumption.quotaDeltaByAccount)[0] ?? null;

	const deltas: PredictionDeviationDeltas = {
		grossTokensDelta: nullableDelta(
			experience.consumption.tokens?.grossTokens,
			prediction.estimates.grossTokens,
		),
		newTokensDelta: nullableDelta(
			experience.consumption.tokens?.newTokens,
			prediction.estimates.newTokens,
		),
		window5hPpDelta: nullableDelta(qDelta?.window5hPp, prediction.estimates.window5hPp),
		windowWeeklyPpDelta: nullableDelta(qDelta?.windowWeeklyPp, prediction.estimates.windowWeeklyPp),
		additionalMonetarySpendUsdDelta: nullableDelta(
			experience.consumption.additionalMonetarySpendUsd,
			prediction.estimates.additionalMonetarySpendUsd,
		),
		latencyMsDelta: nullableDelta(experience.consumption.latencyMs, prediction.estimates.latencyMs),
	};

	return Object.freeze({
		schemaVersion: 1 as const,
		deviationId: `dev-${randomUUID()}`,
		recordedAt: params.nowFn ? params.nowFn() : new Date().toISOString(),
		predictionId: prediction.predictionId,
		experienceId: experience.experienceId,
		taskId: prediction.taskId,
		discoveryTiming: "immediate_post_execution" as const,
		deltas: Object.freeze(deltas),
		verifiedPassActual: experience.outcome.verifiedPass,
		defectsDiscovered: experience.outcome.defectsCount,
		defectSummary: experience.outcome.failureClass ?? null,
		notes: params.notes ?? [],
		autonomousLearningApplied: false as const,
		autoEditForbidden: true as const,
	});
}

/**
 * Records a defect discovered AFTER task completion (e.g., regression found in review,
 * CI, or production) linked back to both the original `PredictionRecord` and `ExperienceRecord`.
 */
export function createDelayedDefectDeviation(params: {
	predictionId: string;
	experienceId: string;
	taskId: string;
	defectsDiscovered: number;
	defectSummary: string;
	notes?: string[];
	nowFn?: () => string;
}): PredictionDeviationRecord {
	return Object.freeze({
		schemaVersion: 1 as const,
		deviationId: `dev-${randomUUID()}`,
		recordedAt: params.nowFn ? params.nowFn() : new Date().toISOString(),
		predictionId: params.predictionId,
		experienceId: params.experienceId,
		taskId: params.taskId,
		discoveryTiming: "post_completion_delayed" as const,
		deltas: Object.freeze({
			grossTokensDelta: null,
			newTokensDelta: null,
			window5hPpDelta: null,
			windowWeeklyPpDelta: null,
			additionalMonetarySpendUsdDelta: null,
			latencyMsDelta: null,
		}),
		verifiedPassActual: false,
		defectsDiscovered: params.defectsDiscovered,
		defectSummary: params.defectSummary,
		notes: params.notes ?? [],
		autonomousLearningApplied: false as const,
		autoEditForbidden: true as const,
	});
}

export function appendPredictionRecord(filePath: string, record: PredictionRecord): void {
	appendCheckedJsonl(filePath, record);
}

export function readPredictionRecords(filePath: string): {
	records: PredictionRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<PredictionRecord>(filePath);
	const valid = res.records.filter((r: PredictionRecord) => verifyPredictionRecordIntegrity(r));
	const tamperedCount = res.records.length - valid.length;
	return { records: valid, corruptedLines: res.recoveredSkippedLines + tamperedCount };
}

export function appendPredictionDeviation(
	filePath: string,
	deviation: PredictionDeviationRecord,
): void {
	appendCheckedJsonl(filePath, deviation);
}

export function readPredictionDeviations(filePath: string): {
	records: PredictionDeviationRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<PredictionDeviationRecord>(filePath);
	return { records: res.records, corruptedLines: res.recoveredSkippedLines };
}

/**
 * Append-only telemetry correction record (P03.1):
 * NEVER mutates or overwrites original historical records; records verifiable
 * provenance-backed corrections (e.g. subtracting Codex session-cumulative
 * `turn.completed` totals on resumed sessions).
 */
export interface TelemetryCorrectionRecord {
	readonly schemaVersion: 1;
	readonly correctionId: string;
	readonly recordedAt: string;
	readonly targetRunId: string;
	readonly targetExperienceIds: readonly string[];
	readonly harness: string;
	readonly nativeSessionId: string | null;
	readonly correctionReason: string;
	readonly provenance: string;
	readonly originalReported: {
		cumulativeGrossTokens: number | null;
		cumulativeNewTokens: number | null;
		internalInferences: number | null;
	};
	readonly correctedValues: {
		turnBreakdowns: Array<{
			stepLabel: string;
			incrementalGrossTokens: number;
			incrementalNewTokens: number;
			incrementalModelCalls: number;
		}>;
		cumulativeGrossTokens: number;
		cumulativeNewTokens: number;
		internalInferences: number;
	};
	readonly originalRecordsPreservedUntouched: true;
	readonly recordHashSha256: string;
}

export function createTelemetryCorrectionRecord(
	input: Omit<
		TelemetryCorrectionRecord,
		"schemaVersion" | "correctionId" | "recordedAt" | "originalRecordsPreservedUntouched" | "recordHashSha256"
	> & { nowFn?: () => string },
): TelemetryCorrectionRecord {
	const { nowFn, ...rest } = input;
	const unsignedBody = {
		schemaVersion: 1 as const,
		correctionId: `tcorr-${randomUUID()}`,
		recordedAt: nowFn ? nowFn() : new Date().toISOString(),
		...rest,
		originalRecordsPreservedUntouched: true as const,
	};
	const recordHashSha256 = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return Object.freeze({ ...unsignedBody, recordHashSha256 });
}

export function verifyTelemetryCorrectionIntegrity(record: TelemetryCorrectionRecord): boolean {
	const { recordHashSha256, ...unsignedBody } = record;
	const recomputed = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return recomputed === recordHashSha256;
}

export function appendTelemetryCorrection(
	filePath: string,
	record: TelemetryCorrectionRecord,
): void {
	appendCheckedJsonl(filePath, record);
}

export function readTelemetryCorrections(filePath: string): {
	records: TelemetryCorrectionRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<TelemetryCorrectionRecord>(filePath);
	const valid = res.records.filter((r: TelemetryCorrectionRecord) =>
		verifyTelemetryCorrectionIntegrity(r),
	);
	return {
		records: valid,
		corruptedLines: res.recoveredSkippedLines + (res.records.length - valid.length),
	};
}

// ---------------------------------------------------------------------------
// Append-Only Historical Evidence Corrections (P03.3)
// ---------------------------------------------------------------------------

export type HistoricalCorrectionCategory =
	| "prompt_verifier_ambiguity"
	| "execute_code_mode_telemetry_blindspot"
	| "workspace_instruction_leak"
	| "model_failure_interpretation_limit"
	| "provider_rate_limit_http_429"
	| "poda_resolver_failure"
	| "context_compaction_information_loss"
	| "model_format_error"
	| "harness_bypass_success"
	| "predictor_honest_abstention"
	| "telemetry_contract_misattribution"
	| "sandbox_permission_block";

export interface HistoricalEvidenceFinding {
	readonly category: HistoricalCorrectionCategory;
	readonly affectedUnits: readonly string[];
	readonly summary: string;
	readonly evidenceRefs: readonly string[];
}

/**
 * Append-only historical interpretation correction record (P03.3):
 * - NEVER mutates original ExperienceRecord / PredictionRecord / micropilot-result artifacts.
 * - NEVER flips historical `FAIL` (`verifiedPass: false` / `model_failure`) to `PASS`.
 * - Explicitly documents causal/observability caveats that compromise naive interpretation.
 */
export interface HistoricalEvidenceCorrectionRecord {
	readonly schemaVersion: 1;
	readonly correctionId: string;
	readonly recordedAt: string;
	readonly targetRunId: string;
	readonly targetCommitRef: string;
	readonly targetExperienceIds: readonly string[];
	readonly preservedOriginalVerdict: {
		readonly outcomeCategory: string;
		readonly verifiedPass: false;
		readonly historicalRecordsUntouched: true;
	};
	readonly doesNotFlipFailToPass: true;
	readonly causalInterpretationCompromised: true;
	readonly findings: readonly HistoricalEvidenceFinding[];
	readonly recordHashSha256: string;
}

export function createHistoricalEvidenceCorrectionRecord(
	input: Omit<
		HistoricalEvidenceCorrectionRecord,
		"schemaVersion" | "correctionId" | "recordedAt" | "doesNotFlipFailToPass" | "recordHashSha256"
	> & { nowFn?: () => string },
): HistoricalEvidenceCorrectionRecord {
	const { nowFn, ...rest } = input;
	if (rest.preservedOriginalVerdict.verifiedPass !== false) {
		throw new Error("Historical evidence correction MUST preserve historical verifiedPass=false untouched.");
	}
	const unsignedBody = {
		schemaVersion: 1 as const,
		correctionId: `hcorr-${randomUUID()}`,
		recordedAt: nowFn ? nowFn() : new Date().toISOString(),
		...rest,
		doesNotFlipFailToPass: true as const,
	};
	const recordHashSha256 = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return Object.freeze({ ...unsignedBody, recordHashSha256 });
}

export function verifyHistoricalEvidenceCorrectionIntegrity(
	record: HistoricalEvidenceCorrectionRecord,
): boolean {
	if (record.doesNotFlipFailToPass !== true || record.preservedOriginalVerdict.verifiedPass !== false) {
		return false;
	}
	const { recordHashSha256, ...unsignedBody } = record;
	const recomputed = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return recomputed === recordHashSha256;
}

export function appendHistoricalEvidenceCorrection(
	filePath: string,
	record: HistoricalEvidenceCorrectionRecord,
): void {
	if (!verifyHistoricalEvidenceCorrectionIntegrity(record)) {
		throw new Error("Refusing to append invalid HistoricalEvidenceCorrectionRecord.");
	}
	appendCheckedJsonl(filePath, record);
}

export function readHistoricalEvidenceCorrections(filePath: string): {
	records: HistoricalEvidenceCorrectionRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<HistoricalEvidenceCorrectionRecord>(filePath);
	const valid = res.records.filter((r: HistoricalEvidenceCorrectionRecord) =>
		verifyHistoricalEvidenceCorrectionIntegrity(r),
	);
	return {
		records: valid,
		corruptedLines: res.recoveredSkippedLines + (res.records.length - valid.length),
	};
}

/**
 * Canonical append-only telemetry delta correction for PODA P02.1.3 Codex live canary
 * (`p02.1.3-b685f78-20261213-142848`): Turn 3 emitted session-cumulative `turn.completed`
 * totals (`91,506` gross / `13,170` new) instead of Turn 3 incremental delta (`37,058` gross / `1,218` new).
 * Preserves raw `ExperienceRecord` lines untouched.
 */
export function buildP0213CodexTelemetryCorrectionRecord(
	nowFn?: () => string,
): TelemetryCorrectionRecord {
	return createTelemetryCorrectionRecord({
		targetRunId: "p02.1.3-b685f78-20261213-142848",
		targetExperienceIds: [
			"exp-3c0f4b88-6e9a-4a89-bb96-8024e8599e66",
			"exp-cc796246-6db9-4b45-a54b-ba99a9c8413b",
		],
		harness: "codex",
		nativeSessionId: "019b18eb-87f0-7331-8b79-11e85e0a817e",
		correctionReason:
			"Codex CLI exec resume reports session-cumulative turn.completed totals on resumed Turn 3; subtract Turn 2 cumulative (54,448 gross / 11,952 new) so cumulative across Turn 2 + Turn 3 equals 91,506 gross / 13,170 new rather than 145,954.",
		provenance: "poda-p02-1-3-codex-evidence/SUMMARY.json#turn_completed_delta_audit",
		originalReported: {
			cumulativeGrossTokens: 145_954,
			cumulativeNewTokens: 25_122,
			internalInferences: 8,
		},
		correctedValues: {
			turnBreakdowns: [
				{
					stepLabel: "Turn 2",
					incrementalGrossTokens: 54_448,
					incrementalNewTokens: 11_952,
					incrementalModelCalls: 5,
				},
				{
					stepLabel: "Turn 3",
					incrementalGrossTokens: 37_058,
					incrementalNewTokens: 1_218,
					incrementalModelCalls: 3,
				},
			],
			cumulativeGrossTokens: 91_506,
			cumulativeNewTokens: 13_170,
			internalInferences: 8,
		},
		nowFn,
	});
}

/**
 * Canonical append-only telemetry correction for PODA P03.1-Live OpenCode Zen run
 * (`p03.1-live-1492413-20261213-152800`), proven in P03.1.1 from session export
 * `ses_d8f55ea74ffejRjhGjwU7eqpGY`: OpenCode Zen emits disjoint additive reasoning tokens
 * (+299 on Task 1 and +1,246 on Task 2; cumulative 144,835 gross / 27,075 new).
 */
export function buildP031LiveReasoningCorrectionRecord(
	nowFn?: () => string,
): TelemetryCorrectionRecord {
	return createTelemetryCorrectionRecord({
		targetRunId: "p03.1-live-1492413-20261213-152800",
		targetExperienceIds: [
			"exp-bfeaddd4-f040-4104-8618-0a6bfe686412",
			"exp-a71360f8-292b-48a3-88b8-c0bffa5159d9",
		],
		harness: "opencode",
		nativeSessionId: "ses_d8f55ea74ffejRjhGjwU7eqpGY",
		correctionReason:
			"Session export MSG[10] proved output=287 < reasoning=1077 with omitted total, establishing OpenCode Zen additive disjoint reasoning (+1,545 across Task 1 & Task 2).",
		provenance: "poda-p03-1-live-evidence/ses_d8f55ea74ffejRjhGjwU7eqpGY_msg10_audit",
		originalReported: {
			cumulativeGrossTokens: 143_290,
			cumulativeNewTokens: 25_530,
			internalInferences: 0,
		},
		correctedValues: {
			turnBreakdowns: [
				{
					stepLabel: "Task 1",
					incrementalGrossTokens: 50_799,
					incrementalNewTokens: 13_039,
					incrementalModelCalls: 0,
				},
				{
					stepLabel: "Task 2",
					incrementalGrossTokens: 94_036,
					incrementalNewTokens: 14_036,
					incrementalModelCalls: 0,
				},
			],
			cumulativeGrossTokens: 144_835,
			cumulativeNewTokens: 27_075,
			internalInferences: 0,
		},
		nowFn,
	});
}

/**
 * Append-only historical attribution correction for PODA P02.1 Codex canary
 * (`p02.1-dd38582-20261213-132624`): preserves `verifiedPass: false` untouched while
 * attributing the failure to workspace/sandbox permissions and residual config rather
 * than gpt-6.3-astra coding defect.
 */
export function buildP021CodexSandboxFailureCorrectionRecord(
	nowFn?: () => string,
): HistoricalEvidenceCorrectionRecord {
	return createHistoricalEvidenceCorrectionRecord({
		targetRunId: "p02.1-dd38582-20261213-132624",
		targetCommitRef: "dd3858256502f4a19d5c1cf65a2a9062695fa1f5",
		targetExperienceIds: ["exp-1c7aaaa3-0c28-4bcf-a10e-28b7246542ad"],
		preservedOriginalVerdict: {
			outcomeCategory: "sandbox_permission_failure",
			verifiedPass: false,
			historicalRecordsUntouched: true,
		},
		causalInterpretationCompromised: true,
		findings: [
			{
				category: "sandbox_permission_block",
				affectedUnits: ["p02-codex-canary-turn-2"],
				summary:
					"Codex 0.177.3 workspace-write + never under stock_with_residuals Windows ACL / CODEX_HOME fallback blocked write execution; failure MUST NOT be attributed to GPT-6.3-Astra coding ability.",
				evidenceRefs: [
					"poda-p02-1-codex-evidence/SUMMARY.json",
					"poda-p02-1-codex-evidence/artifacts/final-verifier.json",
				],
			},
		],
		nowFn,
	});
}

/**
 * Canonical append-only correction entry for PODA P03.2 F2 run `p03.2-f2-785f207-20261213-210600`
 * preserving all historical `model_failure` / `verifiedPass: false` verdicts intact.
 */
export function buildP032F2HistoricalCorrectionRecord(nowFn?: () => string): HistoricalEvidenceCorrectionRecord {
	return createHistoricalEvidenceCorrectionRecord({
		targetRunId: "p03.2-f2-785f207-20261213-210600",
		targetCommitRef: "785f207b6bac3896d2f2a747b81d8df488d60f0e",
		targetExperienceIds: [
			"exp-ff7fc3a0-21e1-4728-845e-20d2498bc18d",
			"exp-5bc98e9b-019a-4774-8e02-0e15c26a468a",
			"exp-d22d7a15-eccf-451e-b9ed-9d7dd5bebb52",
			"exp-39d62146-0eed-4c33-923a-41c5e8463b8e",
		],
		preservedOriginalVerdict: {
			outcomeCategory: "model_failure",
			verifiedPass: false,
			historicalRecordsUntouched: true,
		},
		causalInterpretationCompromised: true,
		findings: [
			{
				category: "prompt_verifier_ambiguity",
				affectedUnits: ["F2-A-r1", "F2-D-L0-r1", "F2-B-r1", "F2-C-r1"],
				summary:
					"F2-v1 prompt requested directCallerFiles without excluding defining module src/formatter.mjs (which contains intra-file caller formatExpressionResult), and expected re-export barrel src/index.mjs inside transitiveCallerFiles despite zero call expressions.",
				evidenceRefs: ["scripts/poda-p03-2-micropilot/corpus-and-verifiers.mjs#L33-L48", "scripts/poda-p03-2-micropilot/corpus-and-verifiers.mjs#L239-L334"],
			},
			{
				category: "execute_code_mode_telemetry_blindspot",
				affectedUnits: ["F2-D-L0-r1", "F2-C-r1"],
				summary:
					"OpenCode v2.5.1 session exports proved F2-D-L0-r1 (1x) and F2-C-r1 (2x) DID invoke codegraph_explore via JS execute sandbox (tools.codegraph.codegraph_explore); stream parser only saw outer tool 'execute', causing false-negative deliveredButUnusedIds=['mcp:codegraph']. F2-A-r1 truly had 0 calls.",
				evidenceRefs: ["ses_d8ec402a8ffelzLrFlrSQIItpN:msg_2713c43b2001Fq5uUpRonipOoz", "ses_d8ec17791ffeU5ECv9tquyjDyp:msg_2713e9bb0001xFXWkushdm5yMi"],
			},
			{
				category: "workspace_instruction_leak",
				affectedUnits: ["F2-B-r1"],
				summary:
					"F2-v1 workspace AGENTS.md embedded gentle-ai:codegraph-guidance on disk, exposing CodeGraph instructions inside Arm B (S0, 0 MCPs).",
				evidenceRefs: ["scripts/poda-p03-2-micropilot/corpus-and-verifiers.mjs#L391-L410", "ses_d8ec2bc78ffeZ81WYbYMWUTagi:msg_2713d86ee001jGp0dbHwx9LX4x"],
			},
			{
				category: "model_failure_interpretation_limit",
				affectedUnits: ["F2-A-r1", "F2-D-L0-r1", "F2-B-r1", "F2-C-r1"],
				summary:
					"All 4 arms passed functional refactor + visible/hidden/new tests; impactPass=false stemmed partly from F2-v1 specification ambiguity and codegraph_explore 1-hop prose ('4 sites in 4 files') rather than pure code-generation failure. Original FAIL records remain preserved as FAIL.",
				evidenceRefs: ["poda-p03-2-f2-report.md", "poda-p03-3-investigation-report.md"],
			},
		],
		nowFn,
	});
}

/**
 * Append-only provider availability & functional defect separation record for partial
 * P03.3 F2-v2 pilot (`p03.3-f2v2-ac88afb-20261213-223500`, commit `ac88afb`):
 * - Preserves `F2v2-B2-B-r1` (`verifiedPass: false`, `unknown_outcome`) untouched.
 * - Separates OpenCode Zen public free HTTP 429 (`FreeUsageLimitError`, `retryAfterMs: 4042000`)
 *   availability exhaustion from the observed functional defect inside the model-authored test.
 * - Preserves resolver CLI flag finding (`codegraph status --path`) so future fixed runs use a distinct revision.
 */
export function buildP033F2v2PartialPilotAvailabilityRecord(
	nowFn?: () => string,
): HistoricalEvidenceCorrectionRecord {
	return createHistoricalEvidenceCorrectionRecord({
		targetRunId: "p03.3-f2v2-ac88afb-20261213-223500",
		targetCommitRef: "ac88afb9ecc7aa47189162adb9706cd7a1bd4040",
		targetExperienceIds: ["exp-205a1725-1dd3-4379-954a-1898fec95c2f"],
		preservedOriginalVerdict: {
			outcomeCategory: "unknown_outcome",
			verifiedPass: false,
			historicalRecordsUntouched: true,
		},
		causalInterpretationCompromised: true,
		findings: [
			{
				category: "provider_rate_limit_http_429",
				affectedUnits: ["F2v2-B2-B-r1"],
				summary:
					"OpenCode Zen public free endpoint returned HTTP 429 FreeUsageLimitError (retryAfterMs=4042000) during follow-up turn in ses_d8e7038e6ffezDdiKiY5yKIA0Z, causing exit code 1 and fail-closed halt with zero auto-retry before Block 3.",
				evidenceRefs: [
					"poda-p03-3-pilot9-evidence/SUMMARY.json",
					"poda-p03-3-pilot9-report.md",
					"ses_d8e7038e6ffezDdiKiY5yKIA0Z:msg_271906575001J1pf0GPe9BV4dt",
				],
			},
			{
				category: "model_failure_interpretation_limit",
				affectedUnits: ["F2v2-B2-B-r1"],
				summary:
					"Separately from the provider HTTP 429 interruption, F2v2-B2-B-r1 already achieved impactPass=true and hiddenPass=true while failing visiblePass=false due to a self-contradicting test assertion authored by the model (assert.notEqual(computeAdjustedTax(3, 0.21), 0.63)); Block 3 remains unexecuted and any future fixed-resolver run requires a distinct experimental revision ID.",
				evidenceRefs: [
					"poda-p03-3-pilot9-evidence/artifacts/f2v2-result.json",
					"poda-p03-3-pilot9-evidence/poda-state/F2v2-B2-B-r1/experimental/p01-canary-real.jsonl",
				],
			},
		],
		nowFn,
	});
}

/**
 * Append-only historical correction for PODA P04.3-A.2 Pi + CommandCode live pilot (`P043A2-PI-LIVE-01`, commit `0837712`).
 * - Strictly preserves both original `verifiedPass: false` outcomes untouched (NEVER flips FAIL to PASS).
 * - Separates: PODA AST resolver failure (`P2`), prompt/verifier ambiguity, model format error (`P1`),
 *   observed token/latency efficiency, Pi harness bypass success vs OpenCode stall, honest shadow predictor abstention,
 *   and Pi telemetry contract labeling (`pi_additive`/`pi_turn_end`/`pi_stream`).
 */
export function buildP043A2PiLiveCorrectionRecord(
	nowFn?: () => string,
): HistoricalEvidenceCorrectionRecord {
	return createHistoricalEvidenceCorrectionRecord({
		targetRunId: "P043A2-PI-LIVE-01",
		targetCommitRef: "08377122c45486d30b7c34f87e4c03e492a8e058",
		targetExperienceIds: [
			"exp-d8b64533-b219-4264-b8fb-8a1a8a9779d9",
			"exp-c1b1af09-7495-4c0a-b670-218db71ea88f",
		],
		preservedOriginalVerdict: {
			outcomeCategory: "model_failure",
			verifiedPass: false,
			historicalRecordsUntouched: true,
		},
		causalInterpretationCompromised: true,
		findings: [
			{
				category: "poda_resolver_failure",
				affectedUnits: ["P2"],
				summary:
					"resolveStructuralImpact(ast_only) missed ESM '.js'->'.ts' import edges in resolveImportTargetAbs and returned transitiveCallerFiles=[] with analysisComplete=true on the 2-hop chain src/index.ts -> src/reporter.ts -> src/invoice.ts -> src/tax.ts; P2 never received reporter/index transitive links from R0.",
				evidenceRefs: [
					"poda-p04-3-a-2-evidence/SUMMARY.json#armResults[1]",
					"src/poda/structural-resolver.ts",
				],
			},
			{
				category: "prompt_verifier_ambiguity",
				affectedUnits: ["P1", "P2"],
				summary:
					"P043A_TASK_SPEC_PROMPT phrased transitiveCallers as 'invoke a caller of computeTaxedTotal' (interpretable as 1-hop src/reporter.ts) and wrote 'exact sorted file path arrays' broadly, whereas verifyP043AFrozenCorpusOutput required recursive 2-hop closure ['src/index.ts', 'src/reporter.ts'].",
				evidenceRefs: [
					"src/poda/p04-3-a-pilot.ts#P043A_TASK_SPEC_PROMPT",
					"src/poda/p04-3-a-pilot.ts#verifyP043AFrozenCorpusOutput",
				],
			},
			{
				category: "model_format_error",
				affectedUnits: ["P1"],
				summary:
					"Under stock_s0 without R0, P1 serialized targetFile as an array ['src/tax.ts'] instead of scalar string 'src/tax.ts' (2 defects vs P2's 1 defect; both achieved runtimeOutputOk=true).",
				evidenceRefs: [
					"poda-p04-3-a-2-evidence/ws-P1/src/impact-report.json",
					"poda-p04-3-a-2-evidence/state-P1/experimental/p01-canary-real.jsonl",
				],
			},
			{
				category: "harness_bypass_success",
				affectedUnits: ["P1", "P2"],
				summary:
					"Replacing stalled OpenCode 2.5.1 (150,137ms wall_clock timeout, 0 events) with isolated Pi v1.10.0 on identical CommandCode deepseek/deepseek-v4.1-flash yielded 434-443ms TTFB and 15,913-22,354ms completion with purchasedCreditsDelta=0.",
				evidenceRefs: [
					"poda-p04-3-a-2-report.md",
					"poda-p04-3-a-2-evidence/P043A2-PI-LIVE-01.live-budget.json",
				],
			},
			{
				category: "predictor_honest_abstention",
				affectedUnits: ["P1", "P2"],
				summary:
					"Frozen pre-execution shadow predictor (poda-supervised-shadow p04.2.1) observed n=0 direct (pi, commandcode, deepseek-v4.1-flash) samples and honestly abstained from point/range estimates instead of extrapolating cross-harness.",
				evidenceRefs: [
					"poda-p04-3-a-2-evidence/SUMMARY.json#armResults[*].shadowPrediction",
				],
			},
			{
				category: "telemetry_contract_misattribution",
				affectedUnits: ["P1", "P2"],
				summary:
					"P043A2-PI-LIVE-01 recorded Pi v1.10.0 turn_end telemetry using legacy OpenCode labels ('opencode_additive', 'opencode_step_finish', 'opencode_stream') and inferred reasoningAccountingMode='inclusive_in_output' from Pi's client-synthesized totalTokens=input+output+cacheRead+cacheWrite.",
				evidenceRefs: [
					"poda-p04-3-a-2-evidence/P043A2-PI-LIVE-01.live-budget.json",
					"poda-p04-3-a-2-evidence/state-P2/operational/P043A2-PI-LIVE-01-P2.state.json",
				],
			},
		],
		nowFn,
	});
}

/**
 * Append-only historical upward-learning correction for PODA P04.3-A.4 (`P043A4-LIVE-01`, commit `ef6c2e1`).
 * - Strictly preserves the original `B3-RESOLVE` `verifiedPass: false` outcome untouched (NEVER flips FAIL to PASS).
 * - Attributes the `B3-RESOLVE` miss (`Mismatch typeOnlyImports: received []`) specifically to context
 *   compaction information loss (`context_compaction_information_loss`), separated cleanly from AST graph
 *   traversal, model reasoning/format, and verifier defects.
 * - Explicitly warns against attributing all `B3-RESOLVE` end-to-end latency (`87,458 ms`) solely to compaction
 *   without additional controlled evidence, and documents mixed Stock/RESOLVE pooling & bounded token audit.
 */
export function buildP043A4CompactionCorrectionRecord(
	targetExperienceId = "exp-5e0084a4-9942-455e-bd60-472affd70d4d",
	nowFn?: () => string,
): HistoricalEvidenceCorrectionRecord {
	return createHistoricalEvidenceCorrectionRecord({
		targetRunId: "P043A4-LIVE-01",
		targetCommitRef: "ef6c2e1b4af308cb45cc75fc3072d9a48539bc07",
		targetExperienceIds: [targetExperienceId],
		preservedOriginalVerdict: {
			outcomeCategory: "impact_report_type_only_mismatch",
			verifiedPass: false,
			historicalRecordsUntouched: true,
		},
		causalInterpretationCompromised: true,
		findings: [
			{
				category: "context_compaction_information_loss",
				affectedUnits: ["B3-RESOLVE"],
				summary:
					"formatStructuralImpactBrief omitted typeOnlyImportFiles from the compact R0 brief delivered to B3-RESOLVE on v2-ledger-cycle, yielding Mismatch typeOnlyImports: received [] despite runtimeOutputOk=true and 0 AST graph errors. Separate from AST graph failure, model defect, and verifier error.",
				evidenceRefs: [
					"poda-p04-3-a-4-evidence/SUMMARY.json#unitResults[5]",
					"poda-p04-3-a-4-evidence/ws-B3-RESOLVE/src/impact-report.json",
					"poda-p04-3-a-4-evidence/ws-B3-S0/src/impact-report.json",
				],
			},
			{
				category: "model_failure_interpretation_limit",
				affectedUnits: ["B3-RESOLVE"],
				summary:
					"Preserve B3-RESOLVE FAIL intact. End-to-end latency (87,458 ms vs B1-RESOLVE 37,764 ms / B2-RESOLVE 49,393 ms) MUST NOT be attributed solely to the compaction defect without further controlled evidence.",
				evidenceRefs: [
					"poda-p04-3-a-4-evidence/SUMMARY.json#unitResults[5]",
				],
			},
			{
				category: "telemetry_contract_misattribution",
				affectedUnits: ["B1-S0", "B1-RESOLVE", "B2-RESOLVE", "B2-S0", "B3-S0", "B3-RESOLVE"],
				summary:
					"P043A4-LIVE-01 replay evaluated predicted medians against lowerInclusive new-token bounds as scalar newTokens under reasoningAccountingMode='unknown', motivating bound-aware interval MAE alongside exact MAE.",
				evidenceRefs: [
					"poda-p04-3-a-4-evidence/SUMMARY.json#replayEvaluation",
				],
			},
		],
		nowFn,
	});
}

// ---------------------------------------------------------------------------
// Append-Only External Verifier Reconciliation Records (P05.2-R)
// ---------------------------------------------------------------------------

export type EffectiveReconciledOutcomeStatus =
	| "reconciled_external_pass"
	| "reconciled_external_fail"
	| "preserved_internal_pass"
	| "preserved_internal_fail"
	| "unknown"
	| "conflicting_verifiers"
	| "not_applicable_abstain";

export interface ExternalVerificationReconciliationRecord {
	readonly schemaVersion: 1;
	readonly reconciliationId: string;
	readonly recordedAt: string;
	/** Timestamp when the external verifier verdict actually became available for causal temporal gating. */
	readonly availableAt: string;
	readonly linkedExperienceId: string;
	readonly experimentRunId: string;
	readonly unitId: string;
	readonly commitRef: string | null;
	readonly corpusId: string;
	readonly verifierId: string;
	readonly verifierSha256Before: string | null;
	readonly verifierSha256After: string | null;
	readonly verifierTampered: boolean;
	readonly provenance: string;
	readonly internalOutcome: {
		readonly verifiedPass: boolean | null;
		readonly visiblePass: boolean | null;
		readonly hiddenPass: boolean | null;
		readonly processTermination: string | null;
		readonly functionalQualityStatus: string | null;
	};
	readonly externalVerdict: {
		readonly passed: boolean | null;
		readonly visiblePass: boolean | null;
		readonly hiddenPass: boolean | null;
		readonly requireRegressionTest: boolean | null;
		readonly regressionTestAdded: boolean | null;
		readonly defectSummary: string | null;
	};
	readonly effectiveOutcomeStatus: EffectiveReconciledOutcomeStatus;
	readonly effectiveVerifiedPass: boolean | null;
	readonly historicalVerifiedPassMutated: false;
	readonly doesNotEquateCompletedToPass: true;
	readonly conflictDetails: string | null;
	readonly recordHashSha256: string;
}

export interface CreateExternalVerificationReconciliationInput {
	reconciliationId?: string;
	recordedAt?: string;
	availableAt: string;
	linkedExperienceId: string;
	experimentRunId: string;
	unitId: string;
	commitRef: string | null;
	corpusId: string;
	verifierId: string;
	verifierSha256Before: string | null;
	verifierSha256After: string | null;
	verifierTampered: boolean;
	provenance: string;
	internalOutcome: ExternalVerificationReconciliationRecord["internalOutcome"];
	externalVerdict: ExternalVerificationReconciliationRecord["externalVerdict"];
}

function resolveReconciledEffectiveVerdict(input: CreateExternalVerificationReconciliationInput): {
	effectiveOutcomeStatus: EffectiveReconciledOutcomeStatus;
	effectiveVerifiedPass: boolean | null;
	conflictDetails: string | null;
} {
	const internalPass = input.internalOutcome.verifiedPass;
	const externalPass = input.externalVerdict.passed;
	if (input.verifierTampered) {
		return {
			effectiveOutcomeStatus: "conflicting_verifiers",
			effectiveVerifiedPass: internalPass === false ? false : null,
			conflictDetails: "External verifier SHA-256 mismatch (verifierTampered=true); pass claim rejected.",
		};
	}
	if (internalPass === false) {
		if (externalPass === true) {
			return {
				effectiveOutcomeStatus: "conflicting_verifiers",
				effectiveVerifiedPass: false,
				conflictDetails:
					"Historical internal verifiedPass=false conflicts with external passed=true; fail preserved without flipping.",
			};
		}
		return {
			effectiveOutcomeStatus: "preserved_internal_fail",
			effectiveVerifiedPass: false,
			conflictDetails: null,
		};
	}
	if (internalPass === true) {
		if (externalPass === false) {
			return {
				effectiveOutcomeStatus: "conflicting_verifiers",
				effectiveVerifiedPass: false,
				conflictDetails:
					"Internal verifiedPass=true conflicts with external passed=false; conservatively quarantined as conflicting.",
			};
		}
		return {
			effectiveOutcomeStatus: "preserved_internal_pass",
			effectiveVerifiedPass: true,
			conflictDetails: null,
		};
	}
	// internalPass === null: NEVER equate processTermination === "completed" to pass without external evidence.
	if (input.internalOutcome.processTermination === "abstained" && externalPass === null) {
		return {
			effectiveOutcomeStatus: "not_applicable_abstain",
			effectiveVerifiedPass: null,
			conflictDetails: null,
		};
	}
	if (externalPass === true) {
		return {
			effectiveOutcomeStatus: "reconciled_external_pass",
			effectiveVerifiedPass: true,
			conflictDetails: null,
		};
	}
	if (externalPass === false) {
		return {
			effectiveOutcomeStatus: "reconciled_external_fail",
			effectiveVerifiedPass: false,
			conflictDetails: null,
		};
	}
	return {
		effectiveOutcomeStatus: "unknown",
		effectiveVerifiedPass: null,
		conflictDetails: null,
	};
}

/**
 * Creates an immutable, SHA-256 checksummed append-only reconciliation record linking an
 * external independent verifier verdict back to an immutable historical `ExperienceRecord`
 * without ever mutating raw `verifiedPass`.
 */
export function createExternalVerificationReconciliationRecord(
	input: CreateExternalVerificationReconciliationInput,
): ExternalVerificationReconciliationRecord {
	const resolved = resolveReconciledEffectiveVerdict(input);
	const unsignedBody = {
		schemaVersion: 1 as const,
		reconciliationId: input.reconciliationId ?? `vrec-${randomUUID()}`,
		recordedAt: input.recordedAt ?? input.availableAt,
		availableAt: input.availableAt,
		linkedExperienceId: input.linkedExperienceId,
		experimentRunId: input.experimentRunId,
		unitId: input.unitId,
		commitRef: input.commitRef,
		corpusId: input.corpusId,
		verifierId: input.verifierId,
		verifierSha256Before: input.verifierSha256Before,
		verifierSha256After: input.verifierSha256After,
		verifierTampered: Boolean(input.verifierTampered),
		provenance: input.provenance,
		internalOutcome: { ...input.internalOutcome },
		externalVerdict: { ...input.externalVerdict },
		effectiveOutcomeStatus: resolved.effectiveOutcomeStatus,
		effectiveVerifiedPass: resolved.effectiveVerifiedPass,
		historicalVerifiedPassMutated: false as const,
		doesNotEquateCompletedToPass: true as const,
		conflictDetails: resolved.conflictDetails,
	};
	const recordHashSha256 = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return Object.freeze({ ...unsignedBody, recordHashSha256 });
}

export function verifyExternalVerificationReconciliationIntegrity(
	record: ExternalVerificationReconciliationRecord,
): boolean {
	if (
		record.schemaVersion !== 1 ||
		record.historicalVerifiedPassMutated !== false ||
		record.doesNotEquateCompletedToPass !== true
	) {
		return false;
	}
	// Never permit a reconciliation record to flip internal verifiedPass=false to effectiveVerifiedPass=true.
	if (record.internalOutcome.verifiedPass === false && record.effectiveVerifiedPass === true) {
		return false;
	}
	const { recordHashSha256, ...unsignedBody } = record;
	const recomputed = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return recomputed === recordHashSha256;
}

export function appendExternalVerificationReconciliation(
	filePath: string,
	record: ExternalVerificationReconciliationRecord,
): void {
	if (!verifyExternalVerificationReconciliationIntegrity(record)) {
		throw new Error("Refusing to append invalid ExternalVerificationReconciliationRecord.");
	}
	appendCheckedJsonl(filePath, record);
}

export function readExternalVerificationReconciliations(filePath: string): {
	records: ExternalVerificationReconciliationRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<ExternalVerificationReconciliationRecord>(filePath);
	const valid = res.records.filter((r) => verifyExternalVerificationReconciliationIntegrity(r));
	return {
		records: valid,
		corruptedLines: res.recoveredSkippedLines + (res.records.length - valid.length),
	};
}

// ---------------------------------------------------------------------------
// Append-Only Deferred Asynchronous Billing Reconciliation (P05.2-R)
// ---------------------------------------------------------------------------

export interface BillingSnapshotPoint {
	readonly capturedAt: string;
	readonly monthlyCredits: number | null;
	readonly purchasedCredits: number | null;
	readonly remaining5hPct: number | null;
	readonly remainingWeeklyPct: number | null;
}

export interface DeferredBillingReconciliationRecord {
	readonly schemaVersion: 1;
	readonly billingReconciliationId: string;
	readonly recordedAt: string;
	readonly provider: string;
	readonly account: string;
	readonly endpoint: string;
	readonly windowLabel: string;
	readonly beforeSnapshot: BillingSnapshotPoint;
	readonly afterSnapshot: BillingSnapshotPoint;
	readonly immediatelyObservedConsumptionUsd: number | null;
	readonly pendingReconciliationUsd: number | null;
	readonly settledCreditsLaterUsd: number | null;
	readonly additionalMonetarySpendUsd: number | null;
	readonly quota5hDeltaPp: number | null;
	readonly quotaWeeklyDeltaPp: number | null;
	readonly attributionStatus: "ambiguous_concurrent_or_async" | "attributed_verified_single_run" | "observed_zero_delta";
	readonly candidateExperienceIds: readonly string[];
	readonly causalEvidenceNote: string;
	readonly doesNotAutoRetryOrMutateBudgets: true;
	readonly recordHashSha256: string;
}

export function createDeferredBillingReconciliationRecord(
	input: Omit<
		DeferredBillingReconciliationRecord,
		"schemaVersion" | "billingReconciliationId" | "recordedAt" | "doesNotAutoRetryOrMutateBudgets" | "recordHashSha256"
	> & { billingReconciliationId?: string; recordedAt?: string },
): DeferredBillingReconciliationRecord {
	const unsignedBody = {
		schemaVersion: 1 as const,
		billingReconciliationId: input.billingReconciliationId ?? `brec-${randomUUID()}`,
		recordedAt: input.recordedAt ?? input.afterSnapshot.capturedAt,
		provider: input.provider,
		account: input.account,
		endpoint: input.endpoint,
		windowLabel: input.windowLabel,
		beforeSnapshot: { ...input.beforeSnapshot },
		afterSnapshot: { ...input.afterSnapshot },
		immediatelyObservedConsumptionUsd: input.immediatelyObservedConsumptionUsd,
		pendingReconciliationUsd: input.pendingReconciliationUsd,
		settledCreditsLaterUsd: input.settledCreditsLaterUsd,
		additionalMonetarySpendUsd: input.additionalMonetarySpendUsd,
		quota5hDeltaPp: input.quota5hDeltaPp,
		quotaWeeklyDeltaPp: input.quotaWeeklyDeltaPp,
		attributionStatus: input.attributionStatus,
		candidateExperienceIds: [...input.candidateExperienceIds],
		causalEvidenceNote: input.causalEvidenceNote,
		doesNotAutoRetryOrMutateBudgets: true as const,
	};
	const recordHashSha256 = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return Object.freeze({ ...unsignedBody, recordHashSha256 });
}

export function verifyDeferredBillingReconciliationIntegrity(
	record: DeferredBillingReconciliationRecord,
): boolean {
	if (record.schemaVersion !== 1 || record.doesNotAutoRetryOrMutateBudgets !== true) {
		return false;
	}
	const { recordHashSha256, ...unsignedBody } = record;
	const recomputed = createHash("sha256").update(JSON.stringify(unsignedBody)).digest("hex");
	return recomputed === recordHashSha256;
}

export function appendDeferredBillingReconciliation(
	filePath: string,
	record: DeferredBillingReconciliationRecord,
): void {
	if (!verifyDeferredBillingReconciliationIntegrity(record)) {
		throw new Error("Refusing to append invalid DeferredBillingReconciliationRecord.");
	}
	appendCheckedJsonl(filePath, record);
}

export function readDeferredBillingReconciliations(filePath: string): {
	records: DeferredBillingReconciliationRecord[];
	corruptedLines: number;
} {
	const res = readCheckedJsonlWithRecovery<DeferredBillingReconciliationRecord>(filePath);
	const valid = res.records.filter((r) => verifyDeferredBillingReconciliationIntegrity(r));
	return {
		records: valid,
		corruptedLines: res.recoveredSkippedLines + (res.records.length - valid.length),
	};
}

/**
 * Canonical append-only billing reconciliation for the asynchronous credit settlement observed
 * between PODA P05.1 close (2026-12-14T11:46:52Z) and P05.2-LIVE preflight (2026-12-14T12:22:44Z):
 * - monthlyCredits settled asynchronously: 36.3431851239 -> 36.3410924823 (-0.0020926416 USD eq)
 * - remaining5hPct: 99.86% -> 99.85% (-0.01 pp); remainingWeeklyPct: 96.87% -> 96.86% (-0.01 pp)
 * - purchasedCredits remained 0 -> additionalMonetarySpendUsd: 0
 * - Attributed as `ambiguous_concurrent_or_async` (never pinned onto one single turn without per-request ledger IDs,
 *   never retries tasks, and never alters P05.1 historical budgets).
 */
export function buildP051ToP052AsyncBillingReconciliationRecord(): DeferredBillingReconciliationRecord {
	return createDeferredBillingReconciliationRecord({
		billingReconciliationId: "brec-p051-to-p052-async-settlement-01",
		recordedAt: "2026-12-14T12:22:44.228Z",
		provider: "commandcode",
		account: "individual-goat",
		endpoint: "https://api.commandcode.ai/v1/billing/credits",
		windowLabel: "P05.1 close -> P05.2-LIVE preflight (~35m49s inter-run settlement)",
		beforeSnapshot: {
			capturedAt: "2026-12-14T11:46:52.810Z",
			monthlyCredits: 36.3431851239,
			purchasedCredits: 0,
			remaining5hPct: 99.86,
			remainingWeeklyPct: 96.87,
		},
		afterSnapshot: {
			capturedAt: "2026-12-14T12:22:44.228Z",
			monthlyCredits: 36.3410924823,
			purchasedCredits: 0,
			remaining5hPct: 99.85,
			remainingWeeklyPct: 96.86,
		},
		immediatelyObservedConsumptionUsd: 0,
		pendingReconciliationUsd: 0,
		settledCreditsLaterUsd: 0.0020926416,
		additionalMonetarySpendUsd: 0,
		quota5hDeltaPp: 0.01,
		quotaWeeklyDeltaPp: 0.01,
		attributionStatus: "ambiguous_concurrent_or_async",
		candidateExperienceIds: [
			"exp-af796e50-655c-4934-aeb1-2133591312d0",
			"exp-ef7787c8-c5a3-4952-a4a2-ef83d7cc122f",
			"exp-a51e95d5-3c3e-440f-be5c-40242340e088",
		],
		causalEvidenceNote:
			"Delayed subscription credit settlement ($0.0020926416 monthlyCredits eq, purchasedCredits=0) observed between P05.1 end and P05.2 preflight; kept separate from single-turn attribution and historical P05.1 budget ledgers.",
	});
}

export function buildDeferredBillingLedgerSummary(
	records: readonly DeferredBillingReconciliationRecord[],
): {
	totalRecords: number;
	totalImmediatelyObservedUsd: number | null;
	totalPendingReconciliationUsd: number | null;
	totalSettledCreditsLaterUsd: number | null;
	totalAdditionalMonetarySpendUsd: number | null;
	ambiguousAttributionCount: number;
	doesNotAutoRetryOrMutateBudgets: true;
} {
	const sumNullable = (vals: Array<number | null>): number | null => {
		const present = vals.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
		if (present.length === 0) return null;
		return Math.round(present.reduce((a, b) => a + b, 0) * 1e10) / 1e10;
	};
	return {
		totalRecords: records.length,
		totalImmediatelyObservedUsd: sumNullable(records.map((r) => r.immediatelyObservedConsumptionUsd)),
		totalPendingReconciliationUsd: sumNullable(records.map((r) => r.pendingReconciliationUsd)),
		totalSettledCreditsLaterUsd: sumNullable(records.map((r) => r.settledCreditsLaterUsd)),
		totalAdditionalMonetarySpendUsd: sumNullable(records.map((r) => r.additionalMonetarySpendUsd)),
		ambiguousAttributionCount: records.filter((r) => r.attributionStatus === "ambiguous_concurrent_or_async").length,
		doesNotAutoRetryOrMutateBudgets: true,
	};
}
