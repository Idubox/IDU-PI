/**
 * PODA P05.2-R — Unified Historical Corpus Recovery, Verifier Reconciliation,
 * Deferred Billing Reconciliation & Inventory (T01..T02b + P01..P05).
 *
 * Reuses existing PODA infrastructure cleanly with ZERO parallel memory store:
 *  - `buildHistoricalExperimentalRecords()` (`src/offline-replay.ts`)
 *  - `readExperienceRecords()`, `readExperienceVerificationRecords()` (`src/routing-advisor.ts`)
 *  - `TelemetryCorrectionRecord`, `HistoricalEvidenceCorrectionRecord`,
 *    `ExternalVerificationReconciliationRecord`, `DeferredBillingReconciliationRecord` (`src/poda/prediction-circuit.ts`)
 *  - `readCheckedJsonlWithRecoveryAndEnvelopes()` (`src/poda/stores.ts`)
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { buildHistoricalExperimentalRecords } from "../offline-replay.js";
import {
	readExperienceRecords,
	readExperienceVerificationRecords,
	type DataClass,
	type ExperiencePostVerificationRecord,
	type ExperienceRecord,
} from "../routing-advisor.js";
import {
	ARCHIVED_P01_TO_P05_META_BY_ID,
	ARCHIVED_P01_TO_P05_MISSING_EVIDENCE_RUNS,
	buildArchivedP01ToP05RawRecords,
} from "./p01-p05-archived-data.js";
import {
	buildP0213CodexTelemetryCorrectionRecord,
	buildP021CodexSandboxFailureCorrectionRecord,
	buildP031LiveReasoningCorrectionRecord,
	buildP032F2HistoricalCorrectionRecord,
	buildP033F2v2PartialPilotAvailabilityRecord,
	buildP043A2PiLiveCorrectionRecord,
	buildP043A4CompactionCorrectionRecord,
	buildP051ToP052AsyncBillingReconciliationRecord,
	buildDeferredBillingLedgerSummary,
	createExternalVerificationReconciliationRecord,
	verifyDeferredBillingReconciliationIntegrity,
	verifyExternalVerificationReconciliationIntegrity,
	verifyHistoricalEvidenceCorrectionIntegrity,
	verifyTelemetryCorrectionIntegrity,
	type DeferredBillingReconciliationRecord,
	type EffectiveReconciledOutcomeStatus,
	type ExternalVerificationReconciliationRecord,
	type HistoricalEvidenceCorrectionRecord,
	type TelemetryCorrectionRecord,
} from "./prediction-circuit.js";
import {
	getBillingReconciliationStorePath,
	getExperimentalStorePath,
	getHistoricalCorrectionStorePath,
	getTelemetryCorrectionStorePath,
	getVerificationReconciliationStorePath,
	readCheckedJsonlWithRecoveryAndEnvelopes,
} from "./stores.js";

export interface DerivedModalityResult {
	readonly rawRecordedModality: string | null;
	readonly effectiveModality: string;
	readonly modalitySource: "recorded" | "reconciled_from_archived_run";
}

/**
 * Resolves the operational modality of historical P01–P04.3-A.4 records that predated
 * the `configuration.modality` schema field, WITHOUT mutating the raw `ExperienceRecord`
 * and NEVER conflating `stock_s0`, `poda_expose`, `poda_resolve`, `traditional_idu_pi`,
 * `manual_pertinent_s0`, `direct_tool_r0`, or `abstain_r3`.
 */
export function deriveEffectiveModality(rec: ExperienceRecord): DerivedModalityResult {
	const raw = rec.configuration.modality?.trim() ? rec.configuration.modality.trim().toLowerCase() : null;
	if (raw) {
		return {
			rawRecordedModality: raw,
			effectiveModality: raw,
			modalitySource: "recorded",
		};
	}
	if (rec.configuration.routeClass === "R0_DIRECT_TOOL") {
		return {
			rawRecordedModality: null,
			effectiveModality: "direct_tool_r0",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (rec.configuration.routeClass === "R3_ABSTAIN") {
		return {
			rawRecordedModality: null,
			effectiveModality: "abstain_r3",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	const tid = rec.task.taskId;
	const mcps = new Set((rec.capabilities.enabledMcps ?? []).map((m) => m.toLowerCase()));
	if (mcps.has("idu-pi") || /^F[12]-A-r\d+$/i.test(tid)) {
		return {
			rawRecordedModality: null,
			effectiveModality: "traditional_idu_pi",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (/^F[12]-C-r\d+$/i.test(tid)) {
		return {
			rawRecordedModality: null,
			effectiveModality: "manual_pertinent_s0",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (/RESOLVE/i.test(tid) || /^P043A2-PI-LIVE-01-P2/i.test(tid)) {
		return {
			rawRecordedModality: null,
			effectiveModality: "poda_resolve",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (/EXPOSE/i.test(tid) || /^F2-D-L0-r\d+$/i.test(tid) || /^p03-1-task2/i.test(tid) || mcps.has("codegraph")) {
		return {
			rawRecordedModality: null,
			effectiveModality: "poda_expose",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (/^F1-D-L0-r\d+$/i.test(tid)) {
		return {
			rawRecordedModality: null,
			effectiveModality: "poda_s0_planned",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	if (
		/^F[12](?:v2)?-B/i.test(tid) ||
		/^p01-live-canary/i.test(tid) ||
		/^p02-codex-canary/i.test(tid) ||
		/^p03-1-task1/i.test(tid) ||
		/^P043A1-/i.test(tid) ||
		/^P043A2-PI-LIVE-01-P1/i.test(tid) ||
		/^P043A4-LIVE-01-B\d+-S0/i.test(tid)
	) {
		return {
			rawRecordedModality: null,
			effectiveModality: "stock_s0",
			modalitySource: "reconciled_from_archived_run",
		};
	}
	return {
		rawRecordedModality: null,
		effectiveModality: "unknown",
		modalitySource: "reconciled_from_archived_run",
	};
}

/** Infer milestone grouping from archived source metadata or taskId/runId cleanly. */
export function inferHistoricalMilestone(rec: ExperienceRecord): string {
	const meta = ARCHIVED_P01_TO_P05_META_BY_ID[rec.experienceId];
	if (meta?.archiveDir) {
		if (meta.archiveDir.includes("p01-run1")) return "P01.1";
		if (meta.archiveDir.includes("p01-run2")) return "P01.2";
		if (meta.archiveDir.includes("p01-run3")) return "P01.3";
		if (meta.archiveDir.includes("p02-1-codex")) return "P02.1";
		if (meta.archiveDir.includes("p02-1-2-codex")) return "P02.1.2";
		if (meta.archiveDir.includes("p02-1-3-codex")) return "P02.1.3";
		if (meta.archiveDir.includes("p03-1-live")) return "P03.1-Live";
		if (meta.archiveDir.includes("p03-2-evidence")) return "P03.2-Micropilot";
		if (meta.archiveDir.includes("p03-2-recal")) return "P03.2-Recal";
		if (meta.archiveDir.includes("p03-2-f2")) return "P03.2-F2";
		if (meta.archiveDir.includes("p03-3-pilot9")) return "P03.3-Pilot9";
		if (meta.archiveDir.includes("p04-3-a-1")) return "P04.3-A.1";
		if (meta.archiveDir.includes("p04-3-a-2")) return "P04.3-A.2";
		if (meta.archiveDir.includes("p04-3-a-4")) return "P04.3-A.4";
		if (meta.archiveDir.includes("p04-3-a-5")) return "P04.3-A.5";
		if (meta.archiveDir.includes("p051-live-01")) return "P05.1-Blocked";
		if (meta.archiveDir.includes("p05-1-live")) return "P05.1";
		if (meta.archiveDir.includes("p05-2-live")) return "P05.2-LIVE";
	}
	if (rec.experienceId.startsWith("exp-t01-")) return "T01";
	if (rec.experienceId.startsWith("exp-t02-")) return "T02";
	if (rec.experienceId.startsWith("exp-t02b-")) return "T02b";
	return rec.evidence.experimentRunId ?? rec.evidence.runId ?? "runtime_session";
}

/**
 * Canonical append-only external verifier reconciliation archive linking independent external
 * verifier outputs (including `p01-canary-verifications.jsonl`, `process*-result.json`, and both
 * P05.2-LIVE cockpit Stage 1 / Stage 2 turn results) back to their immutable `ExperienceRecord`s.
 */
export function buildP01ToP05VerificationReconciliations(
	experiences?: readonly ExperienceRecord[],
): ExternalVerificationReconciliationRecord[] {
	const rawList = experiences ?? buildArchivedP01ToP05RawRecords();
	const byId = new Map(rawList.map((r) => [r.experienceId, r]));

	const mk = (spec: {
		reconciliationId: string;
		availableAt: string;
		linkedExperienceId: string;
		experimentRunId: string;
		unitId: string;
		commitRef: string | null;
		corpusId: string;
		verifierId: string;
		verifierSha256: string;
		verifierTampered?: boolean;
		provenance: string;
		passed: boolean | null;
		visiblePass: boolean | null;
		hiddenPass: boolean | null;
		requireRegressionTest: boolean | null;
		regressionTestAdded: boolean | null;
		defectSummary: string | null;
	}): ExternalVerificationReconciliationRecord | null => {
		const rec = byId.get(spec.linkedExperienceId);
		if (!rec) return null;
		return createExternalVerificationReconciliationRecord({
			reconciliationId: spec.reconciliationId,
			recordedAt: spec.availableAt,
			availableAt: spec.availableAt,
			linkedExperienceId: rec.experienceId,
			experimentRunId: spec.experimentRunId,
			unitId: spec.unitId,
			commitRef: spec.commitRef ?? rec.evidence.commitRef,
			corpusId: spec.corpusId,
			verifierId: spec.verifierId,
			verifierSha256Before: spec.verifierSha256,
			verifierSha256After: spec.verifierSha256,
			verifierTampered: spec.verifierTampered ?? false,
			provenance: spec.provenance,
			internalOutcome: {
				verifiedPass: rec.outcome.verifiedPass,
				visiblePass: rec.outcome.visiblePass,
				hiddenPass: rec.outcome.hiddenPass,
				processTermination: rec.outcome.processTermination ?? null,
				functionalQualityStatus: rec.outcome.functionalQualityStatus ?? null,
			},
			externalVerdict: {
				passed: spec.passed,
				visiblePass: spec.visiblePass,
				hiddenPass: spec.hiddenPass,
				requireRegressionTest: spec.requireRegressionTest,
				regressionTestAdded: spec.regressionTestAdded,
				defectSummary: spec.defectSummary,
			},
		});
	};

	const SHA_DURATION = "d68391d339adeef0fe430bfac2d139cfbb10ac024101825030810d89b6ee4400";
	const SHA_P031 = "8898aaf9f820ada31d1a36b524934db8a9f21d17481893cc8a4a3426a8c2823c";
	const SHA_P051 = "70343f932ff1ce2c1bec757fa012497c26037405e4e1f35aafd1674136de8d96";
	const SHA_P052 = "1ee6de9879227b5c124cc21bec187846e5f261ad63fcb9cac85f03c9b927daa2";

	const candidates = [
		mk({
			reconciliationId: "vrec-p01-2-turn2-final",
			availableAt: "2026-12-13T14:55:23.522Z",
			linkedExperienceId: "exp-21c77f94-65d4-4539-a13d-6f698defebfa",
			experimentRunId: "p01.2-8076769-20261213-115400",
			unitId: "p01-live-canary-turn-2",
			commitRef: "8076769e736873be7966f955de2603639f3409f8",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:final",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p01-run2-evidence/poda-state/p01-canary-verifications.jsonl#ver-5a5f728d",
			passed: false,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: true,
			regressionTestAdded: false,
			defectSummary: "Reactive limit abort prior to Turn 3; regression test absent.",
		}),
		mk({
			reconciliationId: "vrec-p01-3-turn2-intermediate",
			availableAt: "2026-12-13T15:05:06.083Z",
			linkedExperienceId: "exp-cbbeb9f9-a7ff-4e78-9dc4-cd76ade89584",
			experimentRunId: "p01.3-6a3ef21-20261213-120400",
			unitId: "p01-live-canary-turn-2",
			commitRef: "6a3ef21ace87947cd5fc18931e4c7086ddcf7fa6",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:intermediate",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p01-run3-evidence/poda-state/p01-canary-verifications.jsonl#ver-c1ae02e9",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: false,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p01-3-turn3-final",
			availableAt: "2026-12-13T15:05:37.739Z",
			linkedExperienceId: "exp-0aaf249e-5867-4d7f-8ce5-cedcbb2ef630",
			experimentRunId: "p01.3-6a3ef21-20261213-120400",
			unitId: "p01-live-canary-turn-3",
			commitRef: "6a3ef21ace87947cd5fc18931e4c7086ddcf7fa6",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:final",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p01-run3-evidence/poda-state/p01-canary-verifications.jsonl#ver-6537d147",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: true,
			regressionTestAdded: true,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p02-1-turn2-final",
			availableAt: "2026-12-13T16:27:30.336Z",
			linkedExperienceId: "exp-1c7aaaa3-0c28-4bcf-a10e-28b7246542ad",
			experimentRunId: "p02.1-dd38582-20261213-132624",
			unitId: "p02-codex-canary-turn-2",
			commitRef: "dd3858256502f4a19d5c1cf65a2a9062695fa1f5",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:final",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p02-1-codex-evidence/poda-state/p01-canary-verifications.jsonl#ver-dede2750",
			passed: false,
			visiblePass: false,
			hiddenPass: false,
			requireRegressionTest: true,
			regressionTestAdded: false,
			defectSummary: "Codex sandbox workspace permission block prevented edits; external verifier failed.",
		}),
		mk({
			reconciliationId: "vrec-p02-1-2-turn2-intermediate",
			availableAt: "2026-12-13T17:14:08.943Z",
			linkedExperienceId: "exp-56a93003-1859-45b0-885b-a8eaa4bbc209",
			experimentRunId: "p02.1.2-67a30ea-20261213-141301",
			unitId: "p02-codex-canary-turn-2",
			commitRef: "67a30ea31e8f2cc98377be16a12e05120e1dd1c6",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:intermediate",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p02-1-2-codex-evidence/poda-state/p01-canary-verifications.jsonl#ver-222ce542",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: true,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p02-1-2-turn2-final",
			availableAt: "2026-12-13T17:14:28.142Z",
			linkedExperienceId: "exp-56a93003-1859-45b0-885b-a8eaa4bbc209",
			experimentRunId: "p02.1.2-67a30ea-20261213-141301",
			unitId: "p02-codex-canary-turn-2",
			commitRef: "67a30ea31e8f2cc98377be16a12e05120e1dd1c6",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:final",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p02-1-2-codex-evidence/poda-state/p01-canary-verifications.jsonl#ver-79fa05fd",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: true,
			regressionTestAdded: true,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p02-1-3-turn2-intermediate",
			availableAt: "2026-12-13T17:29:51.263Z",
			linkedExperienceId: "exp-3c0f4b88-6e9a-4a89-bb96-8024e8599e66",
			experimentRunId: "p02.1.3-b685f78-20261213-142848",
			unitId: "p02-codex-canary-turn-2",
			commitRef: "b685f7878eae0e513ef70af98759c5c43f91adf2",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:intermediate",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p02-1-3-codex-evidence/poda-state/p01-canary-verifications.jsonl#ver-295de9e5",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: true,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p02-1-3-turn3-final",
			availableAt: "2026-12-13T17:30:21.794Z",
			linkedExperienceId: "exp-cc796246-6db9-4b45-a54b-ba99a9c8413b",
			experimentRunId: "p02.1.3-b685f78-20261213-142848",
			unitId: "p02-codex-canary-turn-3",
			commitRef: "b685f7878eae0e513ef70af98759c5c43f91adf2",
			corpusId: "p01-duration-d0",
			verifierId: "p01-external-verifier:final",
			verifierSha256: SHA_DURATION,
			provenance: "poda-p02-1-3-codex-evidence/poda-state/p01-canary-verifications.jsonl#ver-9d156f4e",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: true,
			regressionTestAdded: true,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p03-1-task1",
			availableAt: "2026-12-13T18:29:05.645Z",
			linkedExperienceId: "exp-bfeaddd4-f040-4104-8618-0a6bfe686412",
			experimentRunId: "p03.1-live-1492413-20261213-152800",
			unitId: "p03-1-task1-minimal-edit",
			commitRef: "14924137ee982b410c29c04905a745002f7119f3",
			corpusId: "p03-1-dependency-d0",
			verifierId: "external:verify-p03-1:task1",
			verifierSha256: SHA_P031,
			provenance: "poda-p03-1-live-evidence/poda-state/experimental/p01-canary-verifications.jsonl#ver-93d9ddb8",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: false,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p03-1-task2",
			availableAt: "2026-12-13T18:29:41.061Z",
			linkedExperienceId: "exp-a71360f8-292b-48a3-88b8-c0bffa5159d9",
			experimentRunId: "p03.1-live-1492413-20261213-152800",
			unitId: "p03-1-task2-dependency-explore",
			commitRef: "14924137ee982b410c29c04905a745002f7119f3",
			corpusId: "p03-1-dependency-d0",
			verifierId: "external:verify-p03-1:task2",
			verifierSha256: SHA_P031,
			provenance: "poda-p03-1-live-evidence/poda-state/experimental/p01-canary-verifications.jsonl#ver-f9e10a95",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: false,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p05-1-turn1-stage1",
			availableAt: "2026-12-14T11:45:49.971Z",
			linkedExperienceId: "exp-af796e50-655c-4934-aeb1-2133591312d0",
			experimentRunId: "p051-live-02",
			unitId: "p051-turn-1",
			commitRef: "64e61ca4f250a2a88ceb7c324cdcccb72daf6d90",
			corpusId: "p051-grid-d0",
			verifierId: "p051-external-verifier:stage1",
			verifierSha256: SHA_P051,
			provenance: "poda-p05-1-live-evidence/artifacts/process1-result.json#verifier1",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p05-1-turn2-stage2",
			availableAt: "2026-12-14T11:46:25.651Z",
			linkedExperienceId: "exp-ef7787c8-c5a3-4952-a4a2-ef83d7cc122f",
			experimentRunId: "p051-live-02",
			unitId: "p051-turn-2",
			commitRef: "64e61ca4f250a2a88ceb7c324cdcccb72daf6d90",
			corpusId: "p051-grid-d0",
			verifierId: "p051-external-verifier:stage2",
			verifierSha256: SHA_P051,
			provenance: "poda-p05-1-live-evidence/artifacts/process2-result.json#verifier2",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p05-1-turn3-stage3",
			availableAt: "2026-12-14T11:46:52.810Z",
			linkedExperienceId: "exp-a51e95d5-3c3e-440f-be5c-40242340e088",
			experimentRunId: "p051-live-02",
			unitId: "p051-turn-3",
			commitRef: "64e61ca4f250a2a88ceb7c324cdcccb72daf6d90",
			corpusId: "p051-grid-d0",
			verifierId: "p051-external-verifier:stage3",
			verifierSha256: SHA_P051,
			provenance: "poda-p05-1-live-evidence/artifacts/process3-result.json#verifier3",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		}),
		// Explicitly reconcile both turns of P05.2-LIVE!
		mk({
			reconciliationId: "vrec-p05-2-live-turn1-stage1",
			availableAt: "2026-12-14T12:23:29.215Z",
			linkedExperienceId: "exp-f3b9c16c-ea6e-461d-bbd3-bb36f9a97b72",
			experimentRunId: "p052-live-01",
			unitId: "cockpit-turn-1",
			commitRef: "60037af5b18f3feaa68d151ec023e79bdde88783",
			corpusId: "p052-d0-layout-synth",
			verifierId: "p052-external-verifier:stage1",
			verifierSha256: SHA_P052,
			provenance: "poda-p05-2-live-evidence/artifacts/turn1-result.json#verifier1",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		}),
		mk({
			reconciliationId: "vrec-p05-2-live-turn2-stage2",
			availableAt: "2026-12-14T12:24:52.393Z",
			linkedExperienceId: "exp-739e887f-9150-4739-b703-206f23b76498",
			experimentRunId: "p052-live-01",
			unitId: "cockpit-turn-2",
			commitRef: "60037af5b18f3feaa68d151ec023e79bdde88783",
			corpusId: "p052-d0-layout-synth",
			verifierId: "p052-external-verifier:stage2",
			verifierSha256: SHA_P052,
			provenance: "poda-p05-2-live-evidence/artifacts/turn2-result.json#verifier2",
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		}),
	].filter((x): x is ExternalVerificationReconciliationRecord => x !== null);

	return candidates;
}

export function buildP01ToP05CanonicalCorrections(): {
	telemetryCorrections: TelemetryCorrectionRecord[];
	historicalCorrections: HistoricalEvidenceCorrectionRecord[];
	billingReconciliations: DeferredBillingReconciliationRecord[];
} {
	return {
		telemetryCorrections: [
			buildP0213CodexTelemetryCorrectionRecord(() => "2026-12-13T18:10:00.000Z"),
			buildP031LiveReasoningCorrectionRecord(() => "2026-12-13T19:05:00.000Z"),
		],
		historicalCorrections: [
			buildP021CodexSandboxFailureCorrectionRecord(() => "2026-12-13T16:40:00.000Z"),
			buildP032F2HistoricalCorrectionRecord(() => "2026-12-13T21:45:00.000Z"),
			buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z"),
			buildP043A2PiLiveCorrectionRecord(() => "2026-12-14T09:15:00.000Z"),
			buildP043A4CompactionCorrectionRecord(
				"exp-5e0084a4-9942-455e-bd60-472affd70d4d",
				() => "2026-12-14T10:20:00.000Z",
			),
		],
		billingReconciliations: [buildP051ToP052AsyncBillingReconciliationRecord()],
	};
}

/**
 * Converts legacy `ExperiencePostVerificationRecord` (`p01-canary-verifications.jsonl`) lines
 * cleanly into validated `ExternalVerificationReconciliationRecord`s on ingest.
 */
export function convertLegacyPostVerificationToReconciliation(
	v: ExperiencePostVerificationRecord,
	linkedRec?: ExperienceRecord,
): ExternalVerificationReconciliationRecord {
	return createExternalVerificationReconciliationRecord({
		reconciliationId: `vrec-${v.verificationRecordId}`,
		recordedAt: v.recordedAt,
		availableAt: v.recordedAt,
		linkedExperienceId: v.linkedExperienceId,
		experimentRunId: v.experimentRunId ?? linkedRec?.evidence.experimentRunId ?? linkedRec?.evidence.runId ?? "unknown",
		unitId: v.taskId,
		commitRef: v.commitRef ?? linkedRec?.evidence.commitRef ?? null,
		corpusId: linkedRec?.task.taskFamily ?? "runtime-corpus",
		verifierId: v.verifierId,
		verifierSha256Before: v.verifierSha256Before,
		verifierSha256After: v.verifierSha256After,
		verifierTampered: v.verifierTampered,
		provenance: `legacy_post_verification:${v.verificationRecordId}`,
		internalOutcome: {
			verifiedPass: linkedRec?.outcome.verifiedPass ?? null,
			visiblePass: linkedRec?.outcome.visiblePass ?? null,
			hiddenPass: linkedRec?.outcome.hiddenPass ?? null,
			processTermination: linkedRec?.outcome.processTermination ?? null,
			functionalQualityStatus: linkedRec?.outcome.functionalQualityStatus ?? null,
		},
		externalVerdict: {
			passed: v.passed,
			visiblePass: v.visiblePass,
			hiddenPass: v.hiddenPass,
			requireRegressionTest: v.requireRegressionTest,
			regressionTestAdded: v.regressionTestAdded,
			defectSummary: v.notes.length > 0 ? v.notes.join("; ") : null,
		},
	});
}

export interface CorpusQuarantineEntry {
	readonly experienceId: string;
	readonly milestone: string;
	readonly reason: string;
}

export interface CorpusCompositeDuplicateEntry {
	readonly compositeKey: string;
	readonly keptExperienceId: string;
	readonly shadowedExperienceId: string;
}

export interface CorpusRecoveryInventory {
	readonly foundTotal: number;
	readonly recoveredUniqueCount: number;
	readonly duplicateIdsRemoved: number;
	readonly compositeDuplicatesFlagged: readonly CorpusCompositeDuplicateEntry[];
	readonly quarantinedEntries: readonly CorpusQuarantineEntry[];
	readonly missingEvidenceEntries: typeof ARCHIVED_P01_TO_P05_MISSING_EVIDENCE_RUNS;
	readonly exclusionBreakdown: Readonly<Record<string, number>>;
	readonly countsByMilestone: Readonly<Record<string, number>>;
	readonly countsByEffectiveModality: Readonly<Record<string, number>>;
	readonly reconciledVerificationCounts: Readonly<Record<EffectiveReconciledOutcomeStatus | "no_reconciliation", number>>;
	readonly ignoredCorruptedRecords: number;
	readonly billingLedgerSummary: ReturnType<typeof buildDeferredBillingLedgerSummary>;
}

export interface RecoveredP01ToP05Dataset {
	readonly experiences: readonly ExperienceRecord[];
	readonly verificationReconciliations: readonly ExternalVerificationReconciliationRecord[];
	readonly telemetryCorrections: readonly TelemetryCorrectionRecord[];
	readonly historicalCorrections: readonly HistoricalEvidenceCorrectionRecord[];
	readonly billingReconciliations: readonly DeferredBillingReconciliationRecord[];
	readonly storeSequenceByExperienceId: ReadonlyMap<string, number>;
	readonly storeSequenceByReconciliationId: ReadonlyMap<string, number>;
	readonly storeSequenceByCorrectionId: ReadonlyMap<string, number>;
	readonly baseInventoryCounts: {
		readonly foundTotal: number;
		readonly recoveredUniqueCount: number;
		readonly duplicateIdsRemoved: number;
		readonly compositeDuplicatesFlagged: readonly CorpusCompositeDuplicateEntry[];
		readonly ignoredCorruptedRecords: number;
		readonly missingEvidenceEntries: typeof ARCHIVED_P01_TO_P05_MISSING_EVIDENCE_RUNS;
		readonly billingLedgerSummary: ReturnType<typeof buildDeferredBillingLedgerSummary>;
	};
}

export interface RecoverUnifiedCorpusOptions {
	readonly includeHistoricalT01ToT02b?: boolean;
	readonly includeArchivedP01ToP05?: boolean;
	readonly stateRootDir?: string;
	readonly extraExperiences?: readonly ExperienceRecord[];
	readonly extraVerificationReconciliations?: readonly ExternalVerificationReconciliationRecord[];
	readonly extraTelemetryCorrections?: readonly TelemetryCorrectionRecord[];
	readonly extraHistoricalCorrections?: readonly HistoricalEvidenceCorrectionRecord[];
	readonly extraBillingReconciliations?: readonly DeferredBillingReconciliationRecord[];
}

function readLocalExperiencesAndSequences(stateRootDir: string): {
	records: ExperienceRecord[];
	seqById: Map<string, number>;
	reconciliationsFromLegacy: ExternalVerificationReconciliationRecord[];
} {
	const out: ExperienceRecord[] = [];
	const seqById = new Map<string, number>();
	const legacyVers: ExperiencePostVerificationRecord[] = [];
	const expDir = join(stateRootDir, "experimental");

	// Checked envelopes (`experiences.jsonl`) carry authoritative store sequence numbers
	const expEnvPath = getExperimentalStorePath(stateRootDir);
	if (existsSync(expEnvPath)) {
		const res = readCheckedJsonlWithRecoveryAndEnvelopes<ExperienceRecord>(expEnvPath);
		for (const env of res.envelopes) {
			if (env.payload?.experienceId) {
				out.push(env.payload);
				seqById.set(env.payload.experienceId, env.seq);
			}
		}
		// Fallback for plain JSONL lines if written by appendExperienceRecord directly
		if (res.envelopes.length === 0) {
			const raw = readExperienceRecords(expEnvPath);
			raw.forEach((r, idx) => {
				out.push(r);
				seqById.set(r.experienceId, idx + 1);
			});
		}
	}

	// Standard live runner JSONL (`p01-canary-real.jsonl`)
	const canaryPath = join(expDir, "p01-canary-real.jsonl");
	if (existsSync(canaryPath)) {
		const raw = readExperienceRecords(canaryPath);
		raw.forEach((r, idx) => {
			out.push(r);
			if (!seqById.has(r.experienceId)) seqById.set(r.experienceId, idx + 1);
		});
	}

	const legacyVerPath = join(expDir, "p01-canary-verifications.jsonl");
	if (existsSync(legacyVerPath)) {
		legacyVers.push(...readExperienceVerificationRecords(legacyVerPath));
	}

	const byExpId = new Map(out.map((r) => [r.experienceId, r]));
	const reconciliationsFromLegacy = legacyVers.map((v) =>
		convertLegacyPostVerificationToReconciliation(v, byExpId.get(v.linkedExperienceId)),
	);

	return { records: out, seqById, reconciliationsFromLegacy };
}

/**
 * Loads and deduplicates the unified empirical corpus (T01..T02b + archived P01..P05 + local runtime state)
 * alongside append-only verifier reconciliations, telemetry/historical corrections, and billing ledger records.
 */
export function recoverUnifiedP01ToP05Dataset(
	options: RecoverUnifiedCorpusOptions = {},
): RecoveredP01ToP05Dataset {
	const rawExps: ExperienceRecord[] = [];
	const seqByExpId = new Map<string, number>();
	let globalOrderIdx = 0;

	if (options.includeHistoricalT01ToT02b !== false) {
		for (const r of buildHistoricalExperimentalRecords()) {
			rawExps.push(r);
			seqByExpId.set(r.experienceId, ++globalOrderIdx);
		}
	}

	const archivedP01ToP05 =
		options.includeArchivedP01ToP05 !== false ? buildArchivedP01ToP05RawRecords() : [];
	for (const r of archivedP01ToP05) {
		rawExps.push(r);
		seqByExpId.set(r.experienceId, ++globalOrderIdx);
	}

	const localLoaded = options.stateRootDir
		? readLocalExperiencesAndSequences(options.stateRootDir)
		: { records: [], seqById: new Map<string, number>(), reconciliationsFromLegacy: [] };
	for (const r of localLoaded.records) {
		rawExps.push(r);
		if (!seqByExpId.has(r.experienceId)) {
			seqByExpId.set(r.experienceId, (localLoaded.seqById.get(r.experienceId) ?? 0) + 10_000);
		}
	}
	for (const r of options.extraExperiences ?? []) {
		rawExps.push(r);
		if (!seqByExpId.has(r.experienceId)) seqByExpId.set(r.experienceId, ++globalOrderIdx + 20_000);
	}

	// Primary dedup by experienceId + secondary composite conflict guard
	const byId = new Map<string, ExperienceRecord>();
	let duplicateIdsRemoved = 0;
	const seenComposite = new Map<string, string>();
	const compositeDuplicatesFlagged: CorpusCompositeDuplicateEntry[] = [];

	for (const rec of rawExps) {
		if (byId.has(rec.experienceId)) {
			duplicateIdsRemoved += 1;
			continue;
		}
		byId.set(rec.experienceId, rec);
		const compositeKey = [
			rec.evidence.experimentRunId ?? rec.evidence.runId ?? "no_run",
			rec.task.taskId,
			rec.configuration.harness ?? "none",
			rec.configuration.model ?? "none",
			rec.recordedAt,
		].join("|");
		const priorId = seenComposite.get(compositeKey);
		if (priorId && priorId !== rec.experienceId) {
			compositeDuplicatesFlagged.push({
				compositeKey,
				keptExperienceId: priorId,
				shadowedExperienceId: rec.experienceId,
			});
		} else {
			seenComposite.set(compositeKey, rec.experienceId);
		}
	}

	// Reconciliations + corrections + billing ledgers (validated strictly by SHA-256)
	const canonicalCorrections =
		options.includeArchivedP01ToP05 !== false
			? buildP01ToP05CanonicalCorrections()
			: { telemetryCorrections: [], historicalCorrections: [], billingReconciliations: [] };
	const archivedVerRecs =
		options.includeArchivedP01ToP05 !== false
			? buildP01ToP05VerificationReconciliations([...byId.values()])
			: [];

	const verListRaw: ExternalVerificationReconciliationRecord[] = [...archivedVerRecs];
	const seqByRecId = new Map<string, number>();
	archivedVerRecs.forEach((v, i) => seqByRecId.set(v.reconciliationId, i + 1));

	let ignoredCorruptedRecords = 0;
	if (options.stateRootDir) {
		const verStore = getVerificationReconciliationStorePath(options.stateRootDir);
		if (existsSync(verStore)) {
			const res = readCheckedJsonlWithRecoveryAndEnvelopes<ExternalVerificationReconciliationRecord>(verStore);
			ignoredCorruptedRecords += res.recoveredSkippedLines;
			for (const env of res.envelopes) {
				if (!verifyExternalVerificationReconciliationIntegrity(env.payload)) {
					ignoredCorruptedRecords += 1;
					continue;
				}
				verListRaw.push(env.payload);
				seqByRecId.set(env.payload.reconciliationId, env.seq + 10_000);
			}
		}
	}
	for (const lv of localLoaded.reconciliationsFromLegacy) {
		if (verifyExternalVerificationReconciliationIntegrity(lv)) verListRaw.push(lv);
		else ignoredCorruptedRecords += 1;
	}
	for (const ev of options.extraVerificationReconciliations ?? []) {
		if (verifyExternalVerificationReconciliationIntegrity(ev)) verListRaw.push(ev);
		else ignoredCorruptedRecords += 1;
	}

	const verDedup = new Map<string, ExternalVerificationReconciliationRecord>();
	for (const vr of verListRaw) {
		if (!verDedup.has(vr.reconciliationId)) verDedup.set(vr.reconciliationId, vr);
	}

	const telListRaw: TelemetryCorrectionRecord[] = [...canonicalCorrections.telemetryCorrections];
	const histListRaw: HistoricalEvidenceCorrectionRecord[] = [...canonicalCorrections.historicalCorrections];
	const billListRaw: DeferredBillingReconciliationRecord[] = [...canonicalCorrections.billingReconciliations];
	const seqByCorrId = new Map<string, number>();

	if (options.stateRootDir) {
		const telPath = getTelemetryCorrectionStorePath(options.stateRootDir);
		if (existsSync(telPath)) {
			const res = readCheckedJsonlWithRecoveryAndEnvelopes<TelemetryCorrectionRecord>(telPath);
			ignoredCorruptedRecords += res.recoveredSkippedLines;
			for (const env of res.envelopes) {
				if (verifyTelemetryCorrectionIntegrity(env.payload)) {
					telListRaw.push(env.payload);
					seqByCorrId.set(env.payload.correctionId, env.seq + 10_000);
				} else {
					ignoredCorruptedRecords += 1;
				}
			}
		}
		const histPath = getHistoricalCorrectionStorePath(options.stateRootDir);
		if (existsSync(histPath)) {
			const res = readCheckedJsonlWithRecoveryAndEnvelopes<HistoricalEvidenceCorrectionRecord>(histPath);
			ignoredCorruptedRecords += res.recoveredSkippedLines;
			for (const env of res.envelopes) {
				if (verifyHistoricalEvidenceCorrectionIntegrity(env.payload)) {
					histListRaw.push(env.payload);
					seqByCorrId.set(env.payload.correctionId, env.seq + 10_000);
				} else {
					ignoredCorruptedRecords += 1;
				}
			}
		}
		const billPath = getBillingReconciliationStorePath(options.stateRootDir);
		if (existsSync(billPath)) {
			const res = readCheckedJsonlWithRecoveryAndEnvelopes<DeferredBillingReconciliationRecord>(billPath);
			ignoredCorruptedRecords += res.recoveredSkippedLines;
			for (const env of res.envelopes) {
				if (verifyDeferredBillingReconciliationIntegrity(env.payload)) billListRaw.push(env.payload);
				else ignoredCorruptedRecords += 1;
			}
		}
	}

	for (const tc of options.extraTelemetryCorrections ?? []) {
		if (verifyTelemetryCorrectionIntegrity(tc)) telListRaw.push(tc);
		else ignoredCorruptedRecords += 1;
	}
	for (const hc of options.extraHistoricalCorrections ?? []) {
		if (verifyHistoricalEvidenceCorrectionIntegrity(hc)) histListRaw.push(hc);
		else ignoredCorruptedRecords += 1;
	}
	for (const bc of options.extraBillingReconciliations ?? []) {
		if (verifyDeferredBillingReconciliationIntegrity(bc)) billListRaw.push(bc);
		else ignoredCorruptedRecords += 1;
	}

	const telDedup = new Map<string, TelemetryCorrectionRecord>();
	for (const tc of telListRaw) {
		if (!telDedup.has(tc.correctionId)) telDedup.set(tc.correctionId, tc);
	}
	const histDedup = new Map<string, HistoricalEvidenceCorrectionRecord>();
	for (const hc of histListRaw) {
		if (!histDedup.has(hc.correctionId)) histDedup.set(hc.correctionId, hc);
	}
	const billDedup = new Map<string, DeferredBillingReconciliationRecord>();
	for (const bc of billListRaw) {
		if (!billDedup.has(bc.billingReconciliationId)) billDedup.set(bc.billingReconciliationId, bc);
	}

	const billingList = [...billDedup.values()];
	return {
		experiences: [...byId.values()],
		verificationReconciliations: [...verDedup.values()],
		telemetryCorrections: [...telDedup.values()],
		historicalCorrections: [...histDedup.values()],
		billingReconciliations: billingList,
		storeSequenceByExperienceId: seqByExpId,
		storeSequenceByReconciliationId: seqByRecId,
		storeSequenceByCorrectionId: seqByCorrId,
		baseInventoryCounts: {
			foundTotal: rawExps.length,
			recoveredUniqueCount: byId.size,
			duplicateIdsRemoved,
			compositeDuplicatesFlagged,
			ignoredCorruptedRecords,
			missingEvidenceEntries: ARCHIVED_P01_TO_P05_MISSING_EVIDENCE_RUNS,
			billingLedgerSummary: buildDeferredBillingLedgerSummary(billingList),
		},
	};
}

/**
 * Policy filter ensuring `PodaController` never leaks private project experiences (`D1/D2/D3`)
 * across projects or into unauthorized data-policy contexts. Synthetic D0 benchmarks may inform
 * structural routing priors across projects ONLY when explicitly authorized by D0 containment.
 */
export function isExperienceAuthorizedForContext(
	rec: ExperienceRecord,
	context: {
		readonly targetProjectId: string;
		readonly targetDataClass: DataClass;
		readonly allowCrossProjectD0Benchmarks?: boolean;
	},
): { allowed: boolean; exclusionReason: string | null } {
	if (rec.task.dataClass === "D3") {
		return {
			allowed: false,
			exclusionReason: "PRIVACY_D3_ISOLATION: D3 secret-class episodes are never loaded into shared corpus contexts.",
		};
	}
	const isD1OrD2 = rec.task.dataClass === "D1" || rec.task.dataClass === "D2";
	if (isD1OrD2) {
		// Private data stays strictly scoped to the originating project; never crossed or loaded into D0.
		const recProject = rec.evidence.experimentRunId ?? rec.evidence.runId;
		const matchesProject =
			recProject === context.targetProjectId || rec.task.taskId.startsWith(`${context.targetProjectId}:`);
		if (!matchesProject || context.targetDataClass === "D0") {
			return {
				allowed: false,
				exclusionReason: `PRIVACY_${rec.task.dataClass}_CROSS_CONTEXT_BLOCKED: private episode restricted to owning authorized project.`,
			};
		}
	}
	if (rec.task.dataClass === "D0" && context.allowCrossProjectD0Benchmarks === false) {
		const matchesProject =
			rec.evidence.experimentRunId === context.targetProjectId ||
			rec.evidence.runId === context.targetProjectId;
		if (!matchesProject) {
			return {
				allowed: false,
				exclusionReason: "PROJECT_SCOPE_STRICT: cross-project D0 benchmarks disabled by filter.",
			};
		}
	}
	return { allowed: true, exclusionReason: null };
}
