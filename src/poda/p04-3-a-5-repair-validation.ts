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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority, type DirectResolverSpec } from "../idu-do.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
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
import { P043A4_FROZEN_BUDGET, type P043A4TokenConsumptionSummary } from "./p04-3-a-4-validation.js";
import { probeCommandCodeBillingCheck, type P043ACommandCodeBillingCheck } from "./p04-3-a-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, PiRealStockExecutorAdapter } from "./real-executor.js";
import {
	ALL_STRUCTURAL_CONTEXT_CATEGORIES,
	createStructuralImpactDirectResolver,
	evaluateStructuralContextCoverage,
	isStructuralImpactArtifactFresh,
	resolveStructuralImpact,
	verifyStructuralImpactInvariants,
	type StructuralContextCategory,
	type StructuralContextCoverageReport,
	type StructuralImpactResult,
} from "./structural-resolver.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildSupervisedExperienceCorpus,
	isDeepFrozen,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorResponse } from "./types.js";

export const P043A5_REPAIR_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: P043A4_FROZEN_BUDGET.perTurnMaxGrossTokens,
	perTurnMaxNewTokens: P043A4_FROZEN_BUDGET.perTurnMaxNewTokens,
	perTurnMaxTurnEndEvents: P043A4_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
	perTurnMaxWallClockMs: P043A4_FROZEN_BUDGET.perTurnMaxWallClockMs,
	totalMaxProcesses: 1,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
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
	readonly corpusManifestSha256: string;
	readonly budgetEnvelope: typeof P043A5_REPAIR_FROZEN_BUDGET;
	readonly preflight: P043A2PiPreflightReport;
	readonly billingChecks: {
		readonly beforeRun: P043ACommandCodeBillingCheck | null;
		readonly afterRun: P043ACommandCodeBillingCheck | null;
		readonly purchasedCreditsDelta: number | null;
		readonly monthlyCreditsDelta: number | null;
		readonly delta5hPp: number | null;
		readonly deltaWeeklyPp: number | null;
	};
	readonly offlineRepairCheck: {
		readonly resolverOk: boolean;
		readonly freshnessOk: boolean;
		readonly invariantValid: boolean;
		readonly typeOnlyImportsMatched: boolean;
		readonly observedTypeOnlyImportFiles: readonly string[] | null;
		readonly briefContainsTypeOnlyLine: boolean;
		readonly coverageReport: StructuralContextCoverageReport;
	};
	readonly liveSemanticPreservation: {
		readonly originalResolverResult: Omit<StructuralImpactResult, "compactContextArtifact" | "costs" | "contextCoverage"> | null;
		readonly missionRequirements: readonly StructuralContextCategory[];
		readonly deliveredContextArtifact: string | null;
		readonly deliveredContextChars: number | null;
		readonly selectedDeliveryModality: string | null;
		readonly nineCategoryCoverage: StructuralContextCoverageReport | null;
		readonly effectiveTypeOnlyImportsPreservedInPrompt: boolean;
	};
	readonly predictiveAudit: {
		readonly priorCorpusTotalEntries: number;
		readonly priorStockS0SamplesExcludedFromResolve: number;
		readonly priorResolveSamplesInCorpus: number;
		readonly shadowPredictionChecksumBeforeExecVerified: boolean;
		readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
		readonly shadowDeviation: ShadowDeviationRecord | null;
	};
	readonly executionTelemetry: {
		readonly status: "dry_run" | "executed" | "halted_fail_closed";
		readonly blockingReasons: readonly string[];
		readonly executionOk: boolean | null;
		readonly processTermination: string | null;
		readonly interruptionCause: string | null;
		readonly capsuleCleanedUp: boolean | null;
		readonly capsuleInitMs: number | null;
		readonly prepLatencyMs: number;
		readonly timeToFirstObservableEventMs: number | null;
		readonly executionLatencyMs: number | null;
		readonly endToEndLatencyMs: number | null;
		readonly observedToolNames: readonly string[];
		readonly tokens: P043A4TokenConsumptionSummary | null;
	};
	readonly controllerDryCheckPassed: boolean;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: number;
	readonly verifiedPass: boolean | null;
	readonly runtimeOutputOk: boolean | null;
	readonly impactReportOk: boolean | null;
	readonly verificationDefects: readonly string[];
	readonly preparedNote: string;
}

function round4(v: number): number {
	return Math.round(v * 10000) / 10000;
}

/**
 * Reads historical P04.3-A.4 experience records strictly read-only from disk without mutating any historical file,
 * cloning them in-memory with verified `modality` & `taskFamily` tags so Stock S0 vs PODA RESOLVE never conflate.
 */
export function loadSegregatedP043A4PriorExperiences(p043a4EvidenceDir: string): ExperienceRecord[] {
	const unitSpecs: ReadonlyArray<{ unitId: string; modality: "stock_s0" | "poda_resolve"; taskFamily: string }> = [
		{ unitId: "B1-S0", modality: "stock_s0", taskFamily: "v2-base-tax" },
		{ unitId: "B1-RESOLVE", modality: "poda_resolve", taskFamily: "v2-base-tax" },
		{ unitId: "B2-RESOLVE", modality: "poda_resolve", taskFamily: "v2-shipping-depth5" },
		{ unitId: "B2-S0", modality: "stock_s0", taskFamily: "v2-shipping-depth5" },
		{ unitId: "B3-S0", modality: "stock_s0", taskFamily: "v2-ledger-cycle" },
		{ unitId: "B3-RESOLVE", modality: "poda_resolve", taskFamily: "v2-ledger-cycle" },
	];
	const out: ExperienceRecord[] = [];
	for (const u of unitSpecs) {
		const p = join(p043a4EvidenceDir, `state-${u.unitId}`, "experimental", "p01-canary-real.jsonl");
		if (!existsSync(p)) continue;
		const recs = readExperienceRecords(p);
		for (const r of recs) {
			out.push({
				...r,
				task: {
					...r.task,
					taskFamily: r.task.taskFamily ?? u.taskFamily,
				},
				configuration: {
					...r.configuration,
					modality: r.configuration.modality ?? u.modality,
				},
			});
		}
	}
	return out;
}

/**
 * Prepares or runs (only when `executeLive: true` + `EXPLICIT_LIVE_AUTH_TOKEN`) the single-process
 * `B3-R5-RESOLVE` repair validation on `v2-ledger-cycle`.
 */
export async function prepareP043A5RepairValidation(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043A2PiPreflightDeps;
	billingProbeFn?: (homeDir: string) => Promise<P043ACommandCodeBillingCheck | null>;
	executorFactory?: (ctx: { workspacePath: string; budgetLedgerPath: string; iduHome: string }) => PodaExecutorAdapter;
	historicalExperiencesSeed?: readonly ExperienceRecord[];
	priorP043A4EvidenceDir?: string | null;
	executeLive?: boolean;
	allowSimulatedExecution?: boolean;
	liveAuthorizationToken?: string;
}): Promise<P043A5RepairPreparationSummary> {
	if (params.executeLive && params.liveAuthorizationToken !== EXPLICIT_LIVE_AUTH_TOKEN) {
		throw new Error("Refusing P04.3-A.5 live execution without explicit EXPLICIT_LIVE_AUTH_TOKEN.");
	}
	mkdirSync(params.outputDir, { recursive: true });
	const homeDir = params.preflightDeps?.homeDir ?? homedir();
	const probeBilling = params.billingProbeFn ?? probeCommandCodeBillingCheck;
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

	// 2. Controller readiness / live execution (0 processes spawned unless explicitly authorized)
	const shouldRun = Boolean(params.executeLive || params.allowSimulatedExecution);
	const blockingReasons: string[] = [];
	if (!preflight.eligible) {
		blockingReasons.push(`Preflight ineligible: ${preflight.blockingReasons.join("; ")}`);
	}
	if (!resolverOk || !freshnessOk || !invariantValid || !typeOnlyImportsMatched || !briefContainsTypeOnlyLine) {
		blockingReasons.push("Offline B3-R5-RESOLVE deterministic repair pre-check failed.");
	}

	let billingBefore: P043ACommandCodeBillingCheck | null = null;
	if (params.executeLive && !params.allowSimulatedExecution && blockingReasons.length === 0) {
		billingBefore = await probeBilling(homeDir);
		const rem5h =
			billingBefore?.fiveHourCap && billingBefore.fiveHourUsed !== null && billingBefore.fiveHourCap > 0
				? round4((1 - billingBefore.fiveHourUsed / billingBefore.fiveHourCap) * 100)
				: null;
		const remWk =
			billingBefore?.weeklyCap && billingBefore.weeklyUsed !== null && billingBefore.weeklyCap > 0
				? round4((1 - billingBefore.weeklyUsed / billingBefore.weeklyCap) * 100)
				: null;
		if (
			!billingBefore ||
			billingBefore.httpStatus !== 200 ||
			billingBefore.purchasedCredits !== 0 ||
			billingBefore.belowThreshold !== false ||
			billingBefore.windowLimitsLimited !== true ||
			billingBefore.monthlyCredits === null ||
			billingBefore.monthlyCredits < P043A5_REPAIR_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd ||
			rem5h === null ||
			remWk === null
		) {
			blockingReasons.push(
				`PRE_EXECUTION_BILLING_OR_QUOTA_HALT: status=${billingBefore?.httpStatus ?? "null"}, purchasedCredits=${billingBefore?.purchasedCredits ?? "null"}, belowThreshold=${billingBefore?.belowThreshold ?? "null"}, monthlyCredits=${billingBefore?.monthlyCredits ?? "null"}, 5hRem=${rem5h}, weekRem=${remWk}.`,
			);
		} else if (
			rem5h < P043A5_REPAIR_FROZEN_BUDGET.reserve5hPct ||
			remWk < P043A5_REPAIR_FROZEN_BUDGET.reserveWeeklyPct
		) {
			blockingReasons.push(`QUOTA_RESERVE_FLOOR_BREACH: 5hRem=${rem5h}%, weekRem=${remWk}%.`);
		}
	}

	let controllerDryCheckPassed = false;
	let verifiedPass: boolean | null = null;
	let runtimeOutputOk: boolean | null = null;
	let impactReportOk: boolean | null = null;
	let verificationDefects: string[] = [];
	let processesStarted = 0;
	let additionalMonetarySpendUsd = 0;

	const tUnitStart = Date.now();
	const unitWs = join(params.outputDir, "ws-B3-R5-RESOLVE");
	const mat = materializeP043A3VariantWorkspace(unitWs, "v2-ledger-cycle");
	const unitStateDir = join(params.outputDir, "state-B3-R5-RESOLVE");
	const unitIduHome = join(params.outputDir, "idu-B3-R5-RESOLVE");
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);

	const catalog = discoverEcosystemCatalog({
		projectId: "p043a5-B3-R5-RESOLVE",
		workspacePath: unitWs,
		iduHome: unitIduHome,
	});
	const loadedP043A4 = params.priorP043A4EvidenceDir
		? loadSegregatedP043A4PriorExperiences(params.priorP043A4EvidenceDir)
		: [];
	const priorExperiences = [...loadedP043A4, ...(params.historicalExperiencesSeed ?? [])];
	const priorStockS0Samples = priorExperiences.filter((e) => e.configuration.modality === "stock_s0").length;
	const priorResolveSamples = priorExperiences.filter((e) => e.configuration.modality === "poda_resolve").length;

	const corpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: priorExperiences,
		historicalCorrections: [buildP043A4CompactionCorrectionRecord()],
	});

	let capturedStructuralRes: StructuralImpactResult | null = null;
	const baseResolver = createStructuralImpactDirectResolver({
		workspacePath: unitWs,
		mode: "ast_only",
	});
	const instrumentedResolver: DirectResolverSpec = {
		...baseResolver,
		execute: async (query, args) => {
			const r = (await baseResolver.execute(query, args)) as StructuralImpactResult;
			capturedStructuralRes = r;
			return r;
		},
	};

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

	const rawExecAdapter = !shouldRun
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

	let capturedPrompt: string | null = null;
	let capturedExec: PodaExecutorResponse | null = null;
	const wrappedExec: PodaExecutorAdapter = {
		...rawExecAdapter,
		execute: async (plan) => {
			capturedPrompt = plan.prompt;
			const r = await rawExecAdapter.execute(plan);
			capturedExec = r;
			return r;
		},
	};
	const prepLatencyMs = Date.now() - tUnitStart;

	let shadowPrediction: ShadowLearningRecommendationRecord | null = null;
	let shadowDeviation: ShadowDeviationRecord | null = null;
	let shadowChecksumVerified = false;
	let turnStatus: "dry_run" | "executed" | "halted_fail_closed" = !shouldRun
		? "dry_run"
		: blockingReasons.length > 0
			? "halted_fail_closed"
			: "executed";
	let endToEndLatencyMs: number | null = null;

	if (blockingReasons.length === 0 || !shouldRun) {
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
			directResolvers: [instrumentedResolver],
			executors: { pi: wrappedExec },
			verifier: shouldRun
				? {
						verifierId: "p043a5-det-verifier:v2-ledger-cycle",
						usesModelInference: false,
						verify: async () => {
							const v = verifyP043A3VariantOutput(unitWs, "v2-ledger-cycle");
							runtimeOutputOk = v.runtimeOutputOk;
							impactReportOk = v.impactReportOk;
							verificationDefects = [...v.defects];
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
		endToEndLatencyMs = Date.now() - tUnitStart;
		shadowPrediction = turn.shadowRecommendation ?? null;
		shadowDeviation = turn.shadowDeviation ?? null;
		if (shadowPrediction) {
			try {
				assertShadowPredictionFrozenAndValid(shadowPrediction);
				shadowChecksumVerified = isDeepFrozen(shadowPrediction);
			} catch {
				shadowChecksumVerified = false;
			}
		}

		controllerDryCheckPassed =
			turn.structuralContextCoverage?.sufficientForMission === true &&
			turn.executionProvenance !== "abstained" &&
			Boolean(turn.shadowRecommendation);
		processesStarted = turn.inferenceTelemetry.agentProcessesStarted;
		additionalMonetarySpendUsd = (capturedExec as PodaExecutorResponse | null)?.additionalMonetarySpendUsd ?? 0;
		if (shouldRun && turn.verification.executed) {
			verifiedPass = turn.verification.verifiedPass;
		}
		if (turn.executionProvenance === "abstained" && shouldRun) {
			turnStatus = "halted_fail_closed";
			blockingReasons.push(turn.route.rationale);
		}
	}

	const billingAfter =
		params.executeLive && !params.allowSimulatedExecution && turnStatus === "executed"
			? await probeBilling(homeDir)
			: null;

	const start5hRem =
		billingBefore?.fiveHourCap && billingBefore.fiveHourUsed !== null && billingBefore.fiveHourCap > 0
			? round4((1 - billingBefore.fiveHourUsed / billingBefore.fiveHourCap) * 100)
			: null;
	const end5hRem =
		billingAfter?.fiveHourCap && billingAfter.fiveHourUsed !== null && billingAfter.fiveHourCap > 0
			? round4((1 - billingAfter.fiveHourUsed / billingAfter.fiveHourCap) * 100)
			: null;
	const startWkRem =
		billingBefore?.weeklyCap && billingBefore.weeklyUsed !== null && billingBefore.weeklyCap > 0
			? round4((1 - billingBefore.weeklyUsed / billingBefore.weeklyCap) * 100)
			: null;
	const endWkRem =
		billingAfter?.weeklyCap && billingAfter.weeklyUsed !== null && billingAfter.weeklyCap > 0
			? round4((1 - billingAfter.weeklyUsed / billingAfter.weeklyCap) * 100)
			: null;

	const execSnap = capturedExec as PodaExecutorResponse | null;
	const structSnap = capturedStructuralRes as StructuralImpactResult | null;
	const auditTail =
		rawExecAdapter instanceof PiRealStockExecutorAdapter && rawExecAdapter.auditLog.length > 0
			? rawExecAdapter.auditLog[rawExecAdapter.auditLog.length - 1]
			: null;

	const promptText = capturedPrompt as string | null;
	const deliveredContextArtifact =
		promptText && promptText.includes("\n\n---\n\n") ? promptText.split("\n\n---\n\n")[0] : null;
	const nineCategoryCoverage =
		structSnap && deliveredContextArtifact
			? evaluateStructuralContextCoverage(structSnap, deliveredContextArtifact, {
					requiredCategories: ALL_STRUCTURAL_CONTEXT_CATEGORIES,
				})
			: null;
	const originalResolverClean = structSnap
		? (() => {
				const { compactContextArtifact: _c, costs: _k, contextCoverage: _cov, ...rest } = structSnap;
				return rest;
			})()
		: null;

	const tokenSummary: P043A4TokenConsumptionSummary | null = execSnap
		? {
				semantics: "pi_additive",
				streamEventKind: "pi_turn_end",
				turnEndEventsObserved: execSnap.streamStepEventsObserved ?? null,
				confirmedModelInferences: null,
				reasoningAccountingMode: execSnap.observedReasoningAccountingMode ?? null,
				reasoningInclusionUncertain: Boolean(execSnap.reasoningInclusionUncertain),
				components: {
					inputTokens: execSnap.observedInputTokens ?? null,
					outputTokens: execSnap.observedOutputTokens ?? null,
					reasoningTokens: execSnap.observedReasoningTokens ?? null,
					cacheReadTokens: execSnap.observedCacheReadTokens ?? null,
					cacheWriteTokens: execSnap.observedCacheWriteTokens ?? null,
					cacheReuseRatio: execSnap.observedCacheReuseRatio ?? null,
				},
				exactGrossTokens: execSnap.exactObservedGrossTokens ?? null,
				exactNewTokens: execSnap.exactObservedNewTokens ?? null,
				grossTokensBounds: execSnap.grossTokensBounds ?? null,
				newTokensBounds: execSnap.newTokensBounds ?? null,
			}
		: null;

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
		corpusManifestSha256: mat.corpusManifestSha256,
		budgetEnvelope: P043A5_REPAIR_FROZEN_BUDGET,
		preflight,
		billingChecks: {
			beforeRun: billingBefore,
			afterRun: billingAfter,
			purchasedCreditsDelta:
				billingBefore?.purchasedCredits !== null &&
				billingBefore?.purchasedCredits !== undefined &&
				billingAfter?.purchasedCredits !== null &&
				billingAfter?.purchasedCredits !== undefined
					? round4(billingAfter.purchasedCredits - billingBefore.purchasedCredits)
					: null,
			monthlyCreditsDelta:
				billingBefore?.monthlyCredits !== null &&
				billingBefore?.monthlyCredits !== undefined &&
				billingAfter?.monthlyCredits !== null &&
				billingAfter?.monthlyCredits !== undefined
					? round4(billingAfter.monthlyCredits - billingBefore.monthlyCredits)
					: null,
			delta5hPp: start5hRem !== null && end5hRem !== null ? round4(start5hRem - end5hRem) : null,
			deltaWeeklyPp: startWkRem !== null && endWkRem !== null ? round4(startWkRem - endWkRem) : null,
		},
		offlineRepairCheck: {
			resolverOk,
			freshnessOk,
			invariantValid,
			typeOnlyImportsMatched,
			observedTypeOnlyImportFiles,
			briefContainsTypeOnlyLine,
			coverageReport,
		},
		liveSemanticPreservation: {
			originalResolverResult: originalResolverClean,
			missionRequirements: P043A5_REPAIR_REQUIRED_CATEGORIES,
			deliveredContextArtifact,
			deliveredContextChars: deliveredContextArtifact?.length ?? null,
			selectedDeliveryModality: structSnap?.contextCoverage?.recommendedAction ?? coverageReport.recommendedAction,
			nineCategoryCoverage,
			effectiveTypeOnlyImportsPreservedInPrompt: Boolean(
				deliveredContextArtifact?.includes(`typeOnlyImports: ${JSON.stringify(spec.expectedImpactReport.typeOnlyImports)}`),
			),
		},
		predictiveAudit: {
			priorCorpusTotalEntries: corpus.normalizedEntries.length,
			priorStockS0SamplesExcludedFromResolve: priorStockS0Samples,
			priorResolveSamplesInCorpus: priorResolveSamples,
			shadowPredictionChecksumBeforeExecVerified: shadowChecksumVerified,
			shadowPrediction,
			shadowDeviation,
		},
		executionTelemetry: {
			status: turnStatus,
			blockingReasons,
			executionOk: execSnap?.ok ?? null,
			processTermination: execSnap?.processTermination ?? null,
			interruptionCause: execSnap?.interruptionCause ?? null,
			capsuleCleanedUp: auditTail?.capsuleCleanedUp ?? null,
			capsuleInitMs: execSnap?.capsuleInitMs ?? null,
			prepLatencyMs,
			timeToFirstObservableEventMs: execSnap?.timeToFirstObservableEventMs ?? null,
			executionLatencyMs: execSnap?.latencyMs ?? null,
			endToEndLatencyMs,
			observedToolNames: auditTail?.observedToolNames ?? [],
			tokens: tokenSummary,
		},
		controllerDryCheckPassed,
		processesStarted,
		additionalMonetarySpendUsd,
		verifiedPass,
		runtimeOutputOk,
		impactReportOk,
		verificationDefects,
		preparedNote: params.executeLive
			? "Executed single-unit bounded repair validation (B3-R5-RESOLVE on v2-ledger-cycle, 1 process cap, US$0.00 extra). Descriptive check only; neither universal generalization nor causal superiority claimed."
			: "Prepared single-unit repair validation (B3-R5-RESOLVE on v2-ledger-cycle) in dry-run ($0.00, 0 model processes). Live execution stays blocked unless separately authorized later.",
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
	return summary;
}
