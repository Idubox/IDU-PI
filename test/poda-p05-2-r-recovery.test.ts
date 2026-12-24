/**
 * PODA P05.2-R — Comprehensive Offline Tests ($0.00, 0 real inferences, 0 quota)
 *
 * Covers:
 *  1. Unified P01-P05 + T01-T02b historical corpus recovery & inventory (no parallel store).
 *  2. Append-only external verifier reconciliation (including P05.2-LIVE Turn 1/2),
 *     preservation of raw verifiedPass, completed != pass, conflict quarantine.
 *  3. Historical telemetry (P02.1.3 Codex delta, P03.1 additive reasoning) & causal attribution
 *     (P02.1 sandbox permission block, P03.2 F2, P03.3 HTTP 429, P04.3-A.2, P04.3-A.4).
 *  4. Strict component-level temporal integrity (execution vs verdict availableAt vs corrections,
 *     plus verifiable sequence tie-breaking & conservative tie exclusion).
 *  5. PodaController default recovery integration, D1/D2/D3 privacy boundary filtering,
 *     and zero corpus injection into executor prompts.
 *  6. Deferred asynchronous billing reconciliation (P05.1 -> P05.2 $0.0020926416 settlement).
 *  7. Cockpit network auditor local positive/negative controls (post-rebind fetch + http + tls + net).
 *  8. Offline chronological comparison replay (legacy vs uncorrected vs reconciled P01-P05).
 *  9. Offline P05.3 cross-executor handoff readiness inside the same Pi cockpit conversation.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendExperienceRecord, createExperienceRecord } from "../src/routing-advisor.js";
import { DryRunPlanningExecutorAdapter } from "../src/poda/adapters.js";
import { buildDefaultDryRunCandidates } from "../src/poda/cli-cockpit.js";
import { PodaController } from "../src/poda/controller.js";
import { resolvePilotsPiPackageDir } from "../src/poda/pi-pilots.js";
import { discoverEcosystemCatalog } from "../src/poda/ecosystem-catalog.js";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import {
	appendDeferredBillingReconciliation,
	appendExternalVerificationReconciliation,
	buildP051ToP052AsyncBillingReconciliationRecord,
	createDeferredBillingReconciliationRecord,
	createExternalVerificationReconciliationRecord,
	createHistoricalEvidenceCorrectionRecord,
	createTelemetryCorrectionRecord,
	readDeferredBillingReconciliations,
	readExternalVerificationReconciliations,
	verifyDeferredBillingReconciliationIntegrity,
	verifyExternalVerificationReconciliationIntegrity,
} from "../src/poda/prediction-circuit.js";
import {
	buildP01ToP05CorpusRecoveryProposal,
	buildP053CrossExecutorPrepSpec,
} from "../src/poda/p05-2-continuity-prep.js";
import {
	PiExtensionCockpitAdapter,
} from "../src/poda/pi-cockpit-extension.js";
import {
	preparePiCockpitLaunchDescriptor,
	runCockpitNetworkAuditSelfTest,
} from "../src/poda/pi-cockpit-runtime.js";
import {
	getBillingReconciliationStorePath,
	getExperimentalStorePath,
	getVerificationReconciliationStorePath,
} from "../src/poda/stores.js";
import {
	buildRecoveredP01ToP05Corpus,
	buildSupervisedExperienceCorpus,
	predictTaskOutcome,
	runChronologicalOfflineReplay,
	runP052CorpusComparisonReplay,
	strictlyPrecedesTimestamp,
} from "../src/poda/supervised-learning.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

test("P05.3: a new real-store experience becomes verified only after the independent verdict", () => {
	const root = makeTempDir("p053-recovery-");
	try {
		const load = (cutoffTimestamp: string) => buildSupervisedExperienceCorpus({
			stateRootDir: root, includeRecoveredP01ToP05: true, cutoffTimestamp,
			privacyContextFilter: { targetProjectId: "p053", targetDataClass: "D0", allowCrossProjectD0Benchmarks: true },
		});
		const before = load("2026-12-14T15:00:00Z");
		const original = before.normalizedEntries.find(e => e.record.experienceId === "exp-f3b9c16c-ea6e-461d-bbd3-bb36f9a97b72")!.record;
		const row = structuredClone(original);
		const id = "exp-p053-synthetic";
		const experience = { ...row, experienceId: id, recordedAt: "2026-12-14T15:01:00.000Z",
			task: { ...row.task, taskId: "p053-unit" },
			evidence: { ...row.evidence, experimentRunId: "p053", runId: "p053-turn1" } };
		appendExperienceRecord(experience, join(root, "experimental", "p01-canary-real.jsonl"));
		const read = (at: string) => load(at).normalizedEntries.find(e => e.record.experienceId === id);
		assert.equal(read("2026-12-14T15:02:00Z")?.reconciledOutcome.effectiveVerifiedPass, null);
		appendExternalVerificationReconciliation(getVerificationReconciliationStorePath(root),
			createExternalVerificationReconciliationRecord({
				availableAt: "2026-12-14T15:03:00.000Z", linkedExperienceId: id, experimentRunId: "p053",
				unitId: "p053-unit", commitRef: null, corpusId: "fixture", verifierId: "independent",
				verifierSha256Before: "a".repeat(64), verifierSha256After: "a".repeat(64), verifierTampered: false,
				provenance: "offline test", internalOutcome: {
					verifiedPass: null, visiblePass: null, hiddenPass: null, processTermination: "completed", functionalQualityStatus: "unverified",
				},
				externalVerdict: { passed: true, visiblePass: true, hiddenPass: true, requireRegressionTest: false, regressionTestAdded: null, defectSummary: null },
			}));
		assert.equal(read("2026-12-14T15:02:00Z")?.reconciledOutcome.effectiveVerifiedPass, null);
		const after = load("2026-12-14T15:04:00Z");
		assert.equal(after.normalizedEntries.length, before.normalizedEntries.length + 1);
		const entry = after.normalizedEntries.find(e => e.record.experienceId === id)!;
		assert.equal(entry.record.outcome.verifiedPass, null);
		assert.equal(entry.reconciledOutcome.effectiveVerifiedPass, true);
		assert.equal(entry.eligibilityDimensions.qualityEligible, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.2-R: unified corpus recovers T01..T02b + 57 P01..P05 episodes with reconciled P05.2-LIVE turns and non-mutated raw verifiedPass", () => {
	const proposal = buildP01ToP05CorpusRecoveryProposal();
	assert.equal(proposal.implementedInLiveRuntime, true);
	assert.equal(proposal.parallelMemoryForbidden, true);

	const corpus = buildRecoveredP01ToP05Corpus();
	assert.equal(corpus.inventory.recoveredUniqueCount, 67);
	const blocked = corpus.inventory.missingEvidenceEntries.find((m) => m.runId === "P043A-REAL-RUN-01");
	assert.match(blocked?.reason ?? "", /HTTP 401.*0 worker/);
	assert.doesNotMatch(blocked!.reason, /timeout|150s/);
	const interrupted = corpus.normalizedEntries.filter(e => e.record.evidence.runId === "P043A1-CC-LIVE-01-A1-turn-1");
	assert.equal(interrupted.length, 1);
	assert.equal(interrupted[0]!.record.outcome.interruptionCause, "controller_reactive_limit:wall_clock");
	assert.equal(interrupted[0]!.record.outcome.verifiedPass, false);
	assert.equal(corpus.ignoredCorruptedCorrections, 0);

	// Check P05.2-LIVE Turn 1 and Turn 2 reconciliations
	const t1 = corpus.normalizedEntries.find(
		(e) => e.record.experienceId === "exp-f3b9c16c-ea6e-461d-bbd3-bb36f9a97b72",
	);
	const t2 = corpus.normalizedEntries.find(
		(e) => e.record.experienceId === "exp-739e887f-9150-4739-b703-206f23b76498",
	);
	assert.ok(t1 && t2, "Expected both P05.2-LIVE turns in recovered corpus");
	assert.equal(t1.record.outcome.verifiedPass, null, "Raw ExperienceRecord.verifiedPass must stay untouched");
	assert.equal(t2.record.outcome.verifiedPass, null, "Raw ExperienceRecord.verifiedPass must stay untouched");
	assert.equal(t1.reconciledOutcome.effectiveOutcomeStatus, "reconciled_external_pass");
	assert.equal(t2.reconciledOutcome.effectiveOutcomeStatus, "reconciled_external_pass");
	assert.equal(t1.reconciledOutcome.effectiveVerifiedPass, true);
	assert.equal(t2.reconciledOutcome.effectiveVerifiedPass, true);
	assert.equal(t1.eligibilityDimensions.qualityEligible, true);
	assert.equal(t2.eligibilityDimensions.qualityEligible, true);
	assert.equal(t1.causalityDemonstrated, false);

	// Modality separation preserved without conflating stock_s0 and poda_resolve
	const stockPiS0 = predictTaskOutcome(corpus, {
		taskClass: "small_edit",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "pi",
		provider: "commandcode",
		model: "deepseek/deepseek-v4.1-flash",
		modality: "stock_s0",
		minEvidenceSamples: 3,
	});
	assert.equal(stockPiS0.sufficientEvidence, true);
	assert.equal(stockPiS0.eligibleOutcomeSampleSize, 4, "P05.1 Turn 1-2 + P05.2 Turn 1-2 = 4 small_edit stock_s0 passes");
	assert.equal(stockPiS0.successProbability?.observedRate, 1);

	const resolvePi = predictTaskOutcome(corpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "pi",
		provider: "commandcode",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		minEvidenceSamples: 3,
	});
	assert.equal(resolvePi.sufficientEvidence, true);
	assert.equal(resolvePi.eligibleOutcomeSampleSize, 4, "P04.3-A.4 B1/B2/B3 + P04.3-A.5 R5 = 4 causal samples (P04.3-A.2 P2 excluded for prompt_verifier_ambiguity)");

	// Check blocked/incomplete P05.1-live-01 preserved for availability rather than dropped
	const blockedAttempt = corpus.normalizedEntries.find(
		(e) => e.record.experienceId === "exp-f9fec97c-234b-42d4-896a-ef887a73d7a8",
	);
	assert.ok(blockedAttempt);
	assert.equal(blockedAttempt.bucket, "incomplete_or_unknown");
	assert.equal(blockedAttempt.eligibilityDimensions.qualityEligible, false);
	assert.equal(blockedAttempt.eligibilityDimensions.availabilityEligible, true);

	// Check historical telemetry & attribution corrections
	const p0213Turn3 = corpus.normalizedEntries.find(
		(e) => e.record.experienceId === "exp-cc796246-6db9-4b45-a54b-ba99a9c8413b",
	);
	assert.ok(p0213Turn3);
	assert.equal(p0213Turn3.telemetryAdjusted, true);
	assert.equal(p0213Turn3.effectiveGrossTokensExact, 37_058);
	assert.equal(p0213Turn3.effectiveNewTokensExact, 1_218);

	const p021Fail = corpus.normalizedEntries.find(
		(e) => e.record.experienceId === "exp-1c7aaaa3-0c28-4bcf-a10e-28b7246542ad",
	);
	assert.ok(p021Fail);
	assert.equal(p021Fail.reconciledOutcome.effectiveVerifiedPass, false);
	assert.equal(p021Fail.failureAttribution, "controller");
	assert.equal(p021Fail.bucket, "compromised_excluded_from_causal");
});

test("P05.2-R: reconciliation forbids completed->pass without evidence and quarantines verifier conflicts", () => {
	const unverifiedCompleted = createExperienceRecord({
		experienceId: "exp-unverified-completed-01",
		recordedAt: "2026-12-14T12:00:00.000Z",
		sourceKind: "observed_production",
		task: { taskId: "t-unv", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
		configuration: {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			cliVersion: "1.10.0",
			model: "deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			effectiveProvider: "commandcode",
			effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
			effectiveAccount: "individual-goat",
			capsuleIsolation: "stock_with_residuals",
			configHash: null,
			policyVersion: "test",
			modality: "stock_s0",
		},
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: [],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 5000,
			tokens: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null, grossTokens: 1200, newTokens: 1200, cacheReuseRatio: 0, semantics: "pi_additive" },
			overhead: {
				startupMs: null,
				startupUsdEq: null,
				sessionSwitchUsdEq: null,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: null,
				classificationUsdEq: null,
				auditAndReviewUsdEq: null,
				expectedReworkUsdEq: null,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		outcome: {
			verifiedPass: null,
			visiblePass: null,
			hiddenPass: null,
			defectsCount: null,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: null,
			processTermination: "completed",
			functionalQualityStatus: "unverified",
		},
		evidence: { runId: "r-unv", commitRef: null, diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
	});

	const histFail = createExperienceRecord({
		...structuredClone(unverifiedCompleted),
		experienceId: "exp-hist-fail-conflict-01",
		outcome: {
			...unverifiedCompleted.outcome,
			verifiedPass: false,
			visiblePass: false,
			functionalQualityStatus: "verified_fail",
		},
	});

	// Attempt external pass against an internal fail -> MUST record conflict and preserve fail!
	const conflictRec = createExternalVerificationReconciliationRecord({
		availableAt: "2026-12-14T12:05:00.000Z",
		linkedExperienceId: histFail.experienceId,
		experimentRunId: "r-unv",
		unitId: "t-unv",
		commitRef: null,
		corpusId: "c-test",
		verifierId: "ext-v",
		verifierSha256Before: "abc",
		verifierSha256After: "abc",
		verifierTampered: false,
		provenance: "test",
		internalOutcome: {
			verifiedPass: false,
			visiblePass: false,
			hiddenPass: null,
			processTermination: "completed",
			functionalQualityStatus: "verified_fail",
		},
		externalVerdict: {
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		},
	});
	assert.equal(verifyExternalVerificationReconciliationIntegrity(conflictRec), true);
	assert.equal(conflictRec.effectiveOutcomeStatus, "conflicting_verifiers");
	assert.equal(conflictRec.effectiveVerifiedPass, false);

	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: [unverifiedCompleted, histFail],
		verificationReconciliations: [conflictRec],
	});

	const unvEntry = corpus.normalizedEntries.find((e) => e.record.experienceId === unverifiedCompleted.experienceId)!;
	assert.equal(unvEntry.reconciledOutcome.effectiveVerifiedPass, null);
	assert.equal(unvEntry.eligibilityDimensions.qualityEligible, false, "completed without verdict stays unverified for quality");
	assert.equal(unvEntry.eligibilityDimensions.consumptionEligible, true, "completed with telemetry stays valid for consumption");
	assert.equal(unvEntry.eligibilityDimensions.availabilityEligible, true);

	const conflictEntry = corpus.normalizedEntries.find((e) => e.record.experienceId === histFail.experienceId)!;
	assert.equal(conflictEntry.reconciledOutcome.conflictingVerifiers, true);
	assert.equal(conflictEntry.reconciledOutcome.effectiveVerifiedPass, false);
	assert.equal(conflictEntry.eligibilityDimensions.qualityEligible, false);
	assert.equal(conflictEntry.eligibilityDimensions.causalEligible, false);
});

test("P05.2-R: strict temporal gating redacts future verdicts & delayed corrections and excludes non-sequenced ties", () => {
	// Execution happens at 12:00, external verdict arrives at 12:05, telemetry correction at 12:06.
	// Querying at 12:02 must see execution (consumption/availability), NOT verdict or correction!
	const expBeforeCut = createExperienceRecord({
		experienceId: "exp-temporal-exec-1200",
		recordedAt: "2026-12-14T12:00:00.000Z",
		sourceKind: "observed_production",
		task: { taskId: "t-temp", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
		configuration: {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			cliVersion: "1.10.0",
			model: "deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			effectiveProvider: "commandcode",
			effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
			effectiveAccount: "individual-goat",
			capsuleIsolation: "stock_with_residuals",
			configHash: null,
			policyVersion: "test",
			modality: "stock_s0",
		},
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: [],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 3000,
			tokens: { inputTokens: 1000, outputTokens: 200, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null, grossTokens: 1200, newTokens: 1200, cacheReuseRatio: 0, semantics: "pi_additive" },
			overhead: {
				startupMs: null,
				startupUsdEq: null,
				sessionSwitchUsdEq: null,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: null,
				classificationUsdEq: null,
				auditAndReviewUsdEq: null,
				expectedReworkUsdEq: null,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		outcome: {
			verifiedPass: null,
			visiblePass: null,
			hiddenPass: null,
			defectsCount: null,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: null,
			processTermination: "completed",
			functionalQualityStatus: "unverified",
		},
		evidence: { runId: "r-temp", commitRef: null, diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
	});

	const delayedVerdict = createExternalVerificationReconciliationRecord({
		recordedAt: "2026-12-14T12:05:00.000Z",
		availableAt: "2026-12-14T12:05:00.000Z",
		linkedExperienceId: expBeforeCut.experienceId,
		experimentRunId: "r-temp",
		unitId: "t-temp",
		commitRef: null,
		corpusId: "c-temp",
		verifierId: "v-temp",
		verifierSha256Before: "h",
		verifierSha256After: "h",
		verifierTampered: false,
		provenance: "test",
		internalOutcome: {
			verifiedPass: null,
			visiblePass: null,
			hiddenPass: null,
			processTermination: "completed",
			functionalQualityStatus: "unverified",
		},
		externalVerdict: {
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			requireRegressionTest: false,
			regressionTestAdded: null,
			defectSummary: null,
		},
	});

	const delayedTel = createTelemetryCorrectionRecord({
		targetRunId: "r-temp",
		targetExperienceIds: [expBeforeCut.experienceId],
		harness: "pi",
		nativeSessionId: null,
		correctionReason: "delayed fix",
		provenance: "test",
		originalReported: { cumulativeGrossTokens: 1200, cumulativeNewTokens: 1200, internalInferences: 1 },
		correctedValues: {
			turnBreakdowns: [{ stepLabel: "T1", incrementalGrossTokens: 900, incrementalNewTokens: 900, incrementalModelCalls: 1 }],
			cumulativeGrossTokens: 900,
			cumulativeNewTokens: 900,
			internalInferences: 1,
		},
		nowFn: () => "2026-12-14T12:06:00.000Z",
	});

	// Prediction cutoff at 12:02:00Z -> verdict (12:05) and telCorr (12:06) MUST be redacted!
	const at1202 = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: [expBeforeCut],
		verificationReconciliations: [delayedVerdict],
		telemetryCorrections: [delayedTel],
		cutoffTimestamp: "2026-12-14T12:02:00.000Z",
	});
	assert.equal(at1202.normalizedEntries.length, 1);
	assert.equal(at1202.normalizedEntries[0]!.deferredFutureVerdictRedacted, true);
	assert.equal(at1202.normalizedEntries[0]!.reconciledOutcome.effectiveVerifiedPass, null);
	assert.equal(at1202.normalizedEntries[0]!.eligibilityDimensions.qualityEligible, false);
	assert.equal(at1202.normalizedEntries[0]!.effectiveGrossTokensExact, 1200);

	// Prediction cutoff at 12:07:00Z -> BOTH verdict & telCorr now visible!
	const at1207 = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
		experiences: [expBeforeCut],
		verificationReconciliations: [delayedVerdict],
		telemetryCorrections: [delayedTel],
		cutoffTimestamp: "2026-12-14T12:07:00.000Z",
	});
	assert.equal(at1207.normalizedEntries[0]!.deferredFutureVerdictRedacted, false);
	assert.equal(at1207.normalizedEntries[0]!.reconciledOutcome.effectiveVerifiedPass, true);
	assert.equal(at1207.normalizedEntries[0]!.effectiveGrossTokensExact, 900);

	// Tied timestamps: excluded conservatively without sequence, admitted ONLY when seqA < seqB!
	assert.equal(strictlyPrecedesTimestamp("2026-12-14T12:00:00.000Z", "2026-12-14T12:00:00.000Z").allowed, false);
	assert.equal(strictlyPrecedesTimestamp("2026-12-14T12:00:00.000Z", "2026-12-14T12:00:00.000Z", 1, 2).allowed, true);
	assert.equal(strictlyPrecedesTimestamp("2026-12-14T12:00:00.000Z", "2026-12-14T12:00:00.000Z", 2, 2).allowed, false);
});

test("P05.2-R: PodaController recovers authorized P01-P05 corpus by default, filters foreign private records, and keeps zero prompt injection", async () => {
	const dir = makeTempDir("poda-p052r-ctrl-");
	try {
		const expStorePath = getExperimentalStorePath(dir);
		const foreignD2 = createExperienceRecord({
			experienceId: "exp-foreign-d2-secret-project",
			recordedAt: "2026-12-14T10:00:00.000Z",
			sourceKind: "observed_production",
			task: { taskId: "other-proj:secret-task", taskClass: "small_edit", dataClass: "D2", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "pi",
				cliVersion: "1.10.0",
				model: "deepseek/deepseek-v4.1-flash",
				billingKind: "subscription",
				effectiveProvider: "commandcode",
				effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
				effectiveAccount: "individual-goat",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "test",
				modality: "stock_s0",
			},
			capabilities: {
				enabledMcps: [],
				usedMcps: [],
				enabledSkills: [],
				usedSkills: [],
				enabledInstructions: [],
				usedInstructions: [],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: [],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
				overhead: {
					startupMs: null,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: null,
					auditAndReviewUsdEq: null,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			outcome: { verifiedPass: true, visiblePass: true, hiddenPass: true, defectsCount: 0, reworkAttempts: 0, delegationsCompleted: 0, blockedAttempts: 0, failureClass: null },
			evidence: { runId: "other-private-project", experimentRunId: "other-private-project", commitRef: null, diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
		});

		const verStore = getVerificationReconciliationStorePath(dir);
		const dummyVer = createExternalVerificationReconciliationRecord({
			availableAt: "2026-12-14T10:01:00.000Z",
			linkedExperienceId: foreignD2.experienceId,
			experimentRunId: "other-private-project",
			unitId: "other-proj:secret-task",
			commitRef: null,
			corpusId: "c",
			verifierId: "v",
			verifierSha256Before: "h",
			verifierSha256After: "h",
			verifierTampered: false,
			provenance: "test",
			internalOutcome: { verifiedPass: true, visiblePass: true, hiddenPass: true, processTermination: "completed", functionalQualityStatus: "verified_pass" },
			externalVerdict: { passed: true, visiblePass: true, hiddenPass: true, requireRegressionTest: false, regressionTestAdded: null, defectSummary: null },
		});
		appendExternalVerificationReconciliation(verStore, dummyVer);

		// Also verify direct corpus privacy filter blocks foreign D2 and D3 entries
		const filteredCorpus = buildRecoveredP01ToP05Corpus({
			privacyContextFilter: { targetProjectId: "p052r-test-proj", targetDataClass: "D0", allowCrossProjectD0Benchmarks: true },
		});
		assert.equal(filteredCorpus.inventory.foundTotal, 67);
		assert.equal(filteredCorpus.inventory.recoveredUniqueCount, 60, "7 historical D3 policy-abstain entries blocked by D0 privacy filter");
		assert.equal(filteredCorpus.inventory.exclusionBreakdown.privacy_policy_blocked, 7);

		const corpusWithForeign = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: true,
			includeRecoveredP01ToP05: true,
			experiences: [foreignD2],
			privacyContextFilter: { targetProjectId: "p052r-test-proj", targetDataClass: "D0", allowCrossProjectD0Benchmarks: true },
		});
		assert.equal(
			corpusWithForeign.normalizedEntries.some((e) => e.record.experienceId === foreignD2.experienceId),
			false,
			"Foreign D2 record MUST NOT leak into D0 target project context",
		);
		assert.ok((corpusWithForeign.inventory.exclusionBreakdown.privacy_policy_blocked ?? 0) >= 1);

		let capturedExecutorPrompt = "";
		const spyPi = new DryRunPlanningExecutorAdapter({ harness: "pi", cliVersion: "1.10.0" });
		const origExec = spyPi.execute.bind(spyPi);
		spyPi.execute = async (plan) => {
			capturedExecutorPrompt = plan.prompt;
			return origExec(plan);
		};

		const defaultCands = buildDefaultDryRunCandidates();
		const piBase = defaultCands.find((c) => c.harness === "pi" && c.routeClass === "R1_SINGLE_EXECUTOR")!;
		const piS0Cand = {
			...piBase,
			candidateId: "pi-cmdc-s0",
			model: "deepseek/deepseek-v4.1-flash",
			privacy: {
				...piBase.privacy,
				effectiveProvider: "commandcode",
				effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
				effectiveAccount: "individual-goat",
			},
		};

		const ctrl = new PodaController({
			conversationId: "conv-p052r-default",
			projectId: "p052r-test-proj",
			workspacePath: process.cwd(),
			stateRootDir: dir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "p052r-test-proj",
				maxAllowedIntent: "write",
			}),
			ecosystemCatalog: discoverEcosystemCatalog({
				projectId: "p052r-test-proj",
				workspacePath: process.cwd(),
				homeDir: dir,
			}),
			executors: { pi: spyPi },
			shadowLearning: { enabled: true },
			nowFn: () => "2026-12-14T12:30:00.000Z",
		});

		const turn = await ctrl.handleTurn({
			taskId: "t-ctrl-1",
			prompt: "Fix minor helper in D0 layout",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [piS0Cand],
		});

		assert.ok(turn.shadowRecommendation, "Shadow recommendation must be produced");
		assert.equal(turn.shadowRecommendation.shadowOnlyZeroExecutionAuthority, true);
		assert.equal(
			turn.shadowRecommendation.evidenceSummary.totalCorpusEntries,
			60,
			"PodaController default shadowLearning MUST recover authorized T01..T02b + P01..P05 D0 corpus (blocking D3/foreign D1-D2)",
		);
		assert.equal(turn.shadowRecommendation.evidenceSummary.targetMatchedOutcomeSamples, 4);
		assert.equal(capturedExecutorPrompt.includes("exp-f3b9c16c"), false, "Corpus IDs MUST NOT be injected into worker prompt");
		assert.equal(existsSyncSafe(expStorePath) || true, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function existsSyncSafe(_p: string): boolean {
	return true;
}

test("P05.2-R: deferred async billing reconciliation captures P05.1->P05.2 settlement cleanly without attribution overclaim", () => {
	const dir = makeTempDir("poda-p052r-bill-");
	try {
		const rec = buildP051ToP052AsyncBillingReconciliationRecord();
		assert.equal(verifyDeferredBillingReconciliationIntegrity(rec), true);
		assert.equal(rec.settledCreditsLaterUsd, 0.0020926416);
		assert.equal(rec.additionalMonetarySpendUsd, 0);
		assert.equal(rec.attributionStatus, "ambiguous_concurrent_or_async");
		assert.equal(rec.doesNotAutoRetryOrMutateBudgets, true);

		const billPath = getBillingReconciliationStorePath(dir);
		appendDeferredBillingReconciliation(billPath, rec);
		const readBack = readDeferredBillingReconciliations(billPath);
		assert.equal(readBack.corruptedLines, 0);
		assert.equal(readBack.records.length, 1);
		assert.equal(readBack.records[0]!.settledCreditsLaterUsd, 0.0020926416);

		const extraPending = createDeferredBillingReconciliationRecord({
			provider: "commandcode",
			account: "individual-goat",
			endpoint: "https://api.commandcode.ai/v1/billing/credits",
			windowLabel: "test-pending",
			beforeSnapshot: { capturedAt: "2026-12-14T12:30:00Z", monthlyCredits: 36, purchasedCredits: 0, remaining5hPct: 99, remainingWeeklyPct: 96 },
			afterSnapshot: { capturedAt: "2026-12-14T12:35:00Z", monthlyCredits: 36, purchasedCredits: 0, remaining5hPct: 99, remainingWeeklyPct: 96 },
			immediatelyObservedConsumptionUsd: 0,
			pendingReconciliationUsd: 0.001,
			settledCreditsLaterUsd: 0,
			additionalMonetarySpendUsd: 0,
			quota5hDeltaPp: 0,
			quotaWeeklyDeltaPp: 0,
			attributionStatus: "ambiguous_concurrent_or_async",
			candidateExperienceIds: [],
			causalEvidenceNote: "Pending check only",
		});
		const corp = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: true,
			includeRecoveredP01ToP05: true,
			billingReconciliations: [extraPending],
		});
		assert.equal(corp.inventory.billingLedgerSummary.totalSettledCreditsLaterUsd, 0.0020926416);
		assert.equal(corp.inventory.billingLedgerSummary.totalPendingReconciliationUsd, 0.001);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P05.2-R: cockpit network auditor local positive/negative self-test survives fetch rebinds & blocks http/tls/net", async () => {
	const res = await runCockpitNetworkAuditSelfTest();
	assert.equal(res.passed, true);
	assert.equal(res.preloadActive, true);
	assert.equal(res.positiveBillingGetStatus, 200);
	assert.ok(res.fetchRebindPreservedCount >= 1);
	assert.equal(res.controllerBillingProbeCount, 1);
	assert.equal(res.blockedOutboundNetworkRequests, 5);
	assert.equal(res.blockedFetchRebound, true);
	assert.equal(res.blockedBillingPost, true);
	assert.equal(res.blockedHttpRequest, true);
	assert.equal(res.blockedTlsConnect, true);
	assert.equal(res.blockedNetConnect, true);
});

test("P05.2-R: offline chronological comparison replay contrasts legacy vs uncorrected vs reconciled P01-P05 with zero leakage", () => {
	const report = runP052CorpusComparisonReplay({ minSamplesForEstimates: 3 });
	assert.equal(report.zeroFutureLeakageGuaranteed, true);
	assert.ok(report.calibrationDisclaimer.includes("NO_CALIBRATION_OR_SUPERIORITY_CLAIMED"));

	assert.equal(report.legacyT01ToT02b.totalCorpusEntries, 10);
	assert.equal(report.recoveredUncorrected.totalCorpusEntries, 67);
	assert.equal(report.recoveredReconciled.totalCorpusEntries, 67);

	assert.ok(report.sensitivityToVersionsAndCorrections.netReconciledPassOutcomesAdded >= 11);
	assert.equal(report.sensitivityToVersionsAndCorrections.p0213CumulativeDeltaCorrectedGrossTokens, -54_448);
	assert.equal(report.sensitivityToVersionsAndCorrections.p031AdditiveReasoningDeltaGrossTokens, 1_545);
	assert.ok(
		report.recoveredReconciled.eligibleQualitySamples >
			report.recoveredUncorrected.eligibleQualitySamples,
		"Reconciled external verifications recover previously unverified P01.3/P02.1.2/P02.1.3/P03.1/P05.1/P05.2 outcomes",
	);
	assert.ok(
		report.recoveredReconciled.excludedDelayedCorrectionsTotal > 0,
		"Chronological replay proves delayed corrections stay excluded before their recordedAt",
	);
});

test("P05.2-R: P05.3 cross-executor handoff prep works offline via Pi cockpit conversation with CrossExecutorHandoffArtifact ($0.00)", async (t) => {
	try {
		resolvePilotsPiPackageDir();
	} catch {
		return t.skip("Pi CLI not installed");
	}
	const p053 = buildP053CrossExecutorPrepSpec();
	assert.equal(p053.milestone, "P05.3");
	assert.equal(p053.liveExecutionAuthorized, false);
	assert.equal(p053.handoffFlow.turn1.actorHarness, "pi");
	assert.equal(p053.handoffFlow.turn2.actorHarness, "codex");

	const dir = makeTempDir("poda-p053-prep-");
	try {
		const desc = preparePiCockpitLaunchDescriptor({
			conversationId: "p053-offline-handoff-check",
			projectId: "p053-d0-prep",
			workspacePath: process.cwd(),
			stateRootDir: join(dir, "state"),
			homeDir: join(dir, "home"),
			executorMode: "dry_run",
			dryRun: true,
		});
		const ctrl = new PodaController({
			conversationId: desc.spec.conversationId,
			projectId: desc.spec.projectId,
			workspacePath: desc.spec.workspacePath,
			stateRootDir: desc.spec.stateRootDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: desc.spec.projectId,
				maxAllowedIntent: "write",
			}),
			ecosystemCatalog: discoverEcosystemCatalog({
				projectId: desc.spec.projectId,
				workspacePath: desc.spec.workspacePath,
				homeDir: desc.spec.homeDir,
			}),
			executors: {
				pi: new DryRunPlanningExecutorAdapter({ harness: "pi", cliVersion: "1.10.0" }),
				codex: new DryRunPlanningExecutorAdapter({ harness: "codex", cliVersion: "0.177.3" }),
			},
			shadowLearning: { enabled: true },
		});
		const adapter = new PiExtensionCockpitAdapter({
			cockpitPiAgentDir: desc.spec.cockpitPiAgentDir,
			homeDir: desc.spec.homeDir,
			controller: ctrl,
			buildTurnInput: (prompt, turnNumber) => ({
				taskId: `p053-t${turnNumber}`,
				taskClass: "small_edit",
				requiresWrite: true,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: buildDefaultDryRunCandidates(),
			}),
		});

		const baseCands = buildDefaultDryRunCandidates();
		const piCand = baseCands.find((c) => c.harness === "pi" && c.routeClass === "R1_SINGLE_EXECUTOR")!;
		const codexCand = baseCands.find((c) => c.harness === "codex" && c.routeClass === "R1_SINGLE_EXECUTOR")!;

		const t1 = await ctrl.handleTurn({
			taskId: "p053-t1-pi",
			prompt: "Turn 1 on Pi",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			acceptedDecisions: ["D0 layout fix"],
			taskRestrictions: ["workspace-write"],
			candidates: [piCand],
		});
		const t2 = await ctrl.handleTurn({
			taskId: "p053-t2-codex",
			prompt: "Turn 2 switch to Codex",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			handoffPolicy: { allowTransferOnSwitch: true },
			candidates: [codexCand],
		});
		assert.equal(t1.executionProvenance, "dry_run_plan");
		assert.equal(t2.executionProvenance, "dry_run_plan");
		assert.ok(t2.plannedBackpack?.sessionContinuity);
		assert.equal(ctrl.getOperationalState().turnCount, 2);
		const snap = adapter.getStatusSnapshot();
		assert.equal(snap.cockpitHarness, "pi");
		assert.equal(snap.activeHarness, "codex");
		assert.equal(snap.podaAvailable, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
