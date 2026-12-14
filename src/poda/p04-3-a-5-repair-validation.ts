/**
 * PODA P04.3-A.5 — Small Single-Unit Repair Validation Preparation (Dry-Run Only by Default)
 *
 * Strictly prepares (WITHOUT executing live model calls) a single-process follow-up check
 * for the `formatStructuralImpactBrief` + semantic context coverage repair on `v2-ledger-cycle`
 * (`B3-R5-RESOLVE`), verifying pre-launch that `typeOnlyImports: ["src/ledger/types-only.ts"]`
 * survives R0 compaction into the exact executor prompt.
 *
 * Does NOT repeat the 6 prior P04.3-A.4 processes. Preserves all P04.3-A.4 records untouched.
 * No autonomous learning, self-editing, retries, or fallback.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { DEFAULT_ADVISOR_POLICY, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { buildP043A4CompactionCorrectionRecord } from "./prediction-circuit.js";
import {
	createCommandCodePiExecutorForP043A2,
	runP043A2PiPreflight,
	type P043A2PiPreflightDeps,
	type P043A2PiPreflightReport,
} from "./p04-3-a-2-pi-pilot.js";
import {
	P043A3_VARIANT_REGISTRY,
	materializeP043A3VariantWorkspace,
	verifyP043A3VariantOutput,
} from "./p04-3-a-3-revised-pilot.js";
import { P043A4_FROZEN_BUDGET } from "./p04-3-a-4-validation.js";
import { EXPLICIT_LIVE_AUTH_TOKEN } from "./real-executor.js";
import {
	evaluateStructuralContextCoverage,
	isStructuralImpactArtifactFresh,
	resolveStructuralImpact,
	verifyStructuralImpactInvariants,
	type StructuralContextCategory,
	type StructuralContextCoverageReport,
} from "./structural-resolver.js";
import { buildSupervisedExperienceCorpus } from "./supervised-learning.js";
import type { PodaExecutorAdapter } from "./types.js";

export const P043A5_REPAIR_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: P043A4_FROZEN_BUDGET.perTurnMaxGrossTokens,
	perTurnMaxNewTokens: P043A4_FROZEN_BUDGET.perTurnMaxNewTokens,
	perTurnMaxTurnEndEvents: P043A4_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
	perTurnMaxWallClockMs: P043A4_FROZEN_BUDGET.perTurnMaxWallClockMs,
	totalMaxProcesses: 1,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 2,
	commandCodeMaxWeeklyPp: 1,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export const P043A5_REPAIR_REQUIRED_CATEGORIES: readonly StructuralContextCategory[] = Object.freeze([
	"definitionFiles",
	"directExternalCallerFiles",
	"directReexporterFiles",
	"transitiveCallerFiles",
	"transitiveBarrelFiles",
	"typeOnlyImportFiles",
	"ambiguities",
]);

export interface P043A5RepairPreparationSummary {
	readonly schemaVersion: 1;
	readonly blockId: "P04.3-A.5";
	readonly runId: string;
	readonly commitRef: string;
	readonly preparedAt: string;
	readonly dryRunOnly: boolean;
	readonly repeatsPriorSixProcesses: false;
	readonly targetUnitId: "B3-R5-RESOLVE";
	readonly targetVariantId: "v2-ledger-cycle";
	readonly budgetEnvelope: typeof P043A5_REPAIR_FROZEN_BUDGET;
	readonly preflight: P043A2PiPreflightReport;
	readonly offlineRepairCheck: {
		readonly resolverOk: boolean;
		readonly freshnessOk: boolean;
		readonly invariantValid: boolean;
		readonly typeOnlyImportsMatched: boolean;
		readonly observedTypeOnlyImportFiles: readonly string[] | null;
		readonly briefContainsTypeOnlyLine: boolean;
		readonly coverageReport: StructuralContextCoverageReport;
	};
	readonly controllerDryCheckPassed: boolean;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: number;
	readonly verifiedPass: boolean | null;
	readonly preparedNote: string;
}

/**
 * Prepares the small P04.3-A.5 single-process repair validation offline (`$0.00`, `0` model calls by default).
 */
export async function prepareP043A5RepairValidation(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043A2PiPreflightDeps;
	executorFactory?: (ctx: { workspacePath: string; budgetLedgerPath: string; iduHome: string }) => PodaExecutorAdapter;
	historicalExperiencesSeed?: readonly ExperienceRecord[];
	executeLive?: boolean;
	allowSimulatedExecution?: boolean;
	liveAuthorizationToken?: string;
}): Promise<P043A5RepairPreparationSummary> {
	if (params.executeLive && params.liveAuthorizationToken !== EXPLICIT_LIVE_AUTH_TOKEN) {
		throw new Error("Refusing P04.3-A.5 live execution without explicit EXPLICIT_LIVE_AUTH_TOKEN.");
	}
	mkdirSync(params.outputDir, { recursive: true });
	const homeDir = params.preflightDeps?.homeDir ?? homedir();
	const preflight = await runP043A2PiPreflight(params.preflightDeps);

	// 1. Offline deterministic repair check on `v2-ledger-cycle`
	const tmpCheckDir = mkdtempSync(join(tmpdir(), "p043a5-prep-"));
	let resolverOk = false;
	let freshnessOk = false;
	let invariantValid = false;
	let typeOnlyImportsMatched = false;
	let observedTypeOnlyImportFiles: readonly string[] | null = null;
	let briefContainsTypeOnlyLine = false;
	let coverageReport: StructuralContextCoverageReport;

	const spec = P043A3_VARIANT_REGISTRY["v2-ledger-cycle"];
	try {
		const chkWs = join(tmpCheckDir, "ws");
		materializeP043A3VariantWorkspace(chkWs, "v2-ledger-cycle");
		const res = resolveStructuralImpact({
			workspacePath: chkWs,
			targetSymbol: spec.targetSymbol,
			targetFileHint: spec.targetFile,
			mode: "ast_only",
			missionRequirements: { requiredCategories: P043A5_REPAIR_REQUIRED_CATEGORIES },
		});
		resolverOk = res.ok && res.ambiguities.analysisComplete;
		freshnessOk = isStructuralImpactArtifactFresh(chkWs, res).fresh;
		invariantValid = verifyStructuralImpactInvariants(res).valid;
		observedTypeOnlyImportFiles = res.typeOnlyImportFiles ?? null;
		typeOnlyImportsMatched =
			JSON.stringify(res.typeOnlyImportFiles) === JSON.stringify(spec.expectedImpactReport.typeOnlyImports);
		briefContainsTypeOnlyLine = res.compactContextArtifact.includes(
			`typeOnlyImports: ${JSON.stringify(spec.expectedImpactReport.typeOnlyImports)}`,
		);
		coverageReport = evaluateStructuralContextCoverage(res, res.compactContextArtifact, {
			requiredCategories: P043A5_REPAIR_REQUIRED_CATEGORIES,
		});
	} finally {
		rmSync(tmpCheckDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}

	// 2. Controller dry-run readiness verification (0 processes spawned unless explicitly authorized)
	const shouldRun = Boolean(params.executeLive || params.allowSimulatedExecution);
	let controllerDryCheckPassed = false;
	let verifiedPass: boolean | null = null;
	let processesStarted = 0;
	let additionalMonetarySpendUsd = 0;

	const unitWs = join(params.outputDir, "ws-B3-R5-RESOLVE");
	materializeP043A3VariantWorkspace(unitWs, "v2-ledger-cycle");
	const unitStateDir = join(params.outputDir, "state-B3-R5-RESOLVE");
	const unitIduHome = join(params.outputDir, "idu-B3-R5-RESOLVE");
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);

	const catalog = discoverEcosystemCatalog({
		projectId: "p043a5-B3-R5-RESOLVE",
		workspacePath: unitWs,
		iduHome: unitIduHome,
	});
	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: params.historicalExperiencesSeed ?? [],
		historicalCorrections: [buildP043A4CompactionCorrectionRecord()],
	});

	const noopDryExec: PodaExecutorAdapter = {
		adapterId: "dry-pi-p043a5",
		harness: "pi",
		cliVersion: "1.10.0",
		dryRunSafe: true,
		canApproveSecurity: false,
		execute: async () => ({
			ok: true,
			provenance: "dry_run_plan",
			outcomeUnknown: false,
			nativeSessionId: null,
			summary: "Dry-run plan only ($0.00, 0 model processes started).",
			changedFiles: [],
			commitRef: null,
			observedCacheWarmth: "unknown",
			observedCacheReuseRatio: null,
			observedPrefixTokens: null,
			observedCacheReadTokens: null,
			observedCacheWriteTokens: null,
			meteredCostUsd: 0,
			additionalMonetarySpendUsd: 0,
			apiEquivalentUsd: 0,
			agentProcessesStarted: 0,
			latencyMs: 0,
		}),
	};

	const execAdapter = !shouldRun
		? noopDryExec
		: params.executorFactory
			? params.executorFactory({ workspacePath: unitWs, budgetLedgerPath, iduHome: unitIduHome })
			: createCommandCodePiExecutorForP043A2({
					workspacePath: unitWs,
					budgetLedgerPath,
					preflightEvidenceRef: `${params.runId}:p043a5-preflight`,
					homeDir,
					iduHome: unitIduHome,
					liveAuthorizationToken: params.liveAuthorizationToken ?? EXPLICIT_LIVE_AUTH_TOKEN,
					budgetOverride: {
						maxProcessesTotal: P043A5_REPAIR_FROZEN_BUDGET.totalMaxProcesses,
						maxCumulativeTokensTotal: P043A5_REPAIR_FROZEN_BUDGET.perTurnMaxGrossTokens,
						maxCumulativeNewTokensTotal: P043A5_REPAIR_FROZEN_BUDGET.perTurnMaxNewTokens,
						maxCumulativeStreamStepEvents: P043A5_REPAIR_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
						maxCumulativeWallClockMs: P043A5_REPAIR_FROZEN_BUDGET.perTurnMaxWallClockMs,
						conservativeEstimated5hPpPerTurn: 0.5,
						conservativeEstimatedWeeklyPpPerTurn: 0.25,
					},
				});

	const ctrl = new PodaController({
		conversationId: `${params.runId}-B3-R5-RESOLVE`,
		projectId: "p043a5-B3-R5-RESOLVE",
		workspacePath: unitWs,
		stateRootDir: unitStateDir,
		dryRun: !params.executeLive,
		authority: createDefaultControlPlaneAuthority({
			projectId: "p043a5-B3-R5-RESOLVE",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
			policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p04.3-a.5", mandatoryControls: ["independent_verifier"] },
		}),
		ecosystemCatalog: catalog,
		executors: { pi: execAdapter },
		verifier: shouldRun
			? {
					verifierId: "p043a5-det-verifier:v2-ledger-cycle",
					usesModelInference: false,
					verify: async () => {
						const v = verifyP043A3VariantOutput(unitWs, "v2-ledger-cycle");
						return {
							executed: true,
							verifierId: "p043a5-det-verifier:v2-ledger-cycle",
							verifiedPass: v.verifiedPass,
							defectsCount: v.defects.length,
							evidenceRefs: [v.verifiedPass ? "pass:B3-R5-RESOLVE" : `fail:${v.defects.join("|")}`],
							notes: [...v.defects],
						};
					},
				}
			: null,
		shadowLearning: {
			enabled: true,
			corpus,
			availableClis: new Set(["pi"]),
		},
	});

	const cand: RouteCandidate = {
		candidateId: "pi:commandcode:B3-R5-RESOLVE",
		label: "Pi Stock + CommandCode (B3-R5-RESOLVE)",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		billingKind: "subscription",
		permissions: "workspace",
		capsuleIsolation: "stock_with_residuals",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: "commandcode",
			effectiveAccount: "commandcode",
			effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: null,
			additionalMonetarySpendUsd: 0,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: 25_000,
			overhead: {
				startupMs: preflight.piListModelsInitMs ?? 0,
				startupUsdEq: null,
				sessionSwitchUsdEq: null,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: null,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: null,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
	};

	const turn = await ctrl.handleTurn({
		prompt: spec.prompt,
		taskClass: "multi_module",
		taskFamily: "v2-ledger-cycle",
		modalityHint: "poda_resolve",
		requestedDataClass: "D0",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [cand],
		structuralPreResolve: {
			targetSymbol: spec.targetSymbol,
			targetFileHint: spec.targetFile,
			mode: "ast_only",
			requiredCategories: P043A5_REPAIR_REQUIRED_CATEGORIES,
		},
	});

	controllerDryCheckPassed =
		turn.structuralContextCoverage?.sufficientForMission === true &&
		turn.executionProvenance !== "abstained" &&
		Boolean(turn.shadowRecommendation);
	processesStarted = turn.inferenceTelemetry.agentProcessesStarted;
	additionalMonetarySpendUsd = 0;
	if (shouldRun && turn.verification.executed) {
		verifiedPass = turn.verification.verifiedPass;
	}

	const summary: P043A5RepairPreparationSummary = {
		schemaVersion: 1,
		blockId: "P04.3-A.5",
		runId: params.runId,
		commitRef: params.commitRef,
		preparedAt: new Date().toISOString(),
		dryRunOnly: !params.executeLive,
		repeatsPriorSixProcesses: false,
		targetUnitId: "B3-R5-RESOLVE",
		targetVariantId: "v2-ledger-cycle",
		budgetEnvelope: P043A5_REPAIR_FROZEN_BUDGET,
		preflight,
		offlineRepairCheck: {
			resolverOk,
			freshnessOk,
			invariantValid,
			typeOnlyImportsMatched,
			observedTypeOnlyImportFiles,
			briefContainsTypeOnlyLine,
			coverageReport,
		},
		controllerDryCheckPassed,
		processesStarted,
		additionalMonetarySpendUsd,
		verifiedPass,
		preparedNote:
			"Prepared single-unit repair validation (B3-R5-RESOLVE on v2-ledger-cycle) in dry-run ($0.00, 0 model processes). Live execution stays blocked unless separately authorized later.",
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
	return summary;
}
