/**
 * PODA P04.3-A.4 — Experimental Validation of Repaired Structural Resolver
 *
 * Counterbalanced 3-block matrix (6 generative processes max) using Pi v1.10.0 +
 * CommandCode DeepSeek V4.1 Flash under `https://api.commandcode.ai/provider/v1`:
 *   Block 1 (`v2-base-tax`):        Stock (B1-S0)     -> RESOLVE (B1-RESOLVE)
 *   Block 2 (`v2-shipping-depth5`): RESOLVE (B2-RESOLVE) -> Stock (B2-S0)
 *   Block 3 (`v2-ledger-cycle`):    Stock (B3-S0)     -> RESOLVE (B3-RESOLVE)
 *
 * Strict invariants:
 *   - Mandatory pre-launch resolver verification (freshness, symbol transitive closure,
 *     cycles/aliases/shadowing/re-exports, `analysisComplete` honesty, hidden verifier exclusion,
 *     separation of internal consistency vs independent structural accuracy; no mandatory dual verification).
 *   - Single cumulative budget & CommandCode quota ledger across all 6 units with per-turn billing checks.
 *   - Exclusive Pi telemetry semantics (`pi_additive`, `pi_turn_end`, `pi_stream`); keeps
 *     `exactGrossTokens` / `exactNewTokens` strictly `null` when reasoning inclusion is unknown while
 *     reporting `[lowerInclusive, conservativeUpperDisjoint]` bounds and separating `pi_turn_end` from confirmed inferences.
 *   - Fail-closed halt on unknown outcomes, billing anomalies, quota reserve risk, or security violations;
 *     functional FAILs are preserved untouched and remaining safe units continue within budget.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority, type DirectResolverSpec } from "../idu-do.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { buildP043A2PiLiveCorrectionRecord } from "./prediction-circuit.js";
import {
	createCommandCodePiExecutorForP043A2,
	runP043A2PiPreflight,
	type P043A2PiPreflightDeps,
	type P043A2PiPreflightReport,
} from "./p04-3-a-2-pi-pilot.js";
import { probeCommandCodeBillingCheck, type P043ACommandCodeBillingCheck, type P043AModalityMode } from "./p04-3-a-pilot.js";
import {
	P043A3_VARIANT_REGISTRY,
	materializeP043A3VariantWorkspace,
	verifyP043A3VariantOutput,
	type P043A3VariantId,
} from "./p04-3-a-3-revised-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, PiRealStockExecutorAdapter } from "./real-executor.js";
import {
	createStructuralImpactDirectResolver,
	evaluateStructuralContextCoverage,
	isStructuralImpactArtifactFresh,
	resolveStructuralImpact,
	verifyStructuralImpactInvariants,
	type StructuralContextCategory,
	type StructuralImpactResult,
} from "./structural-resolver.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	isDeepFrozen,
	runChronologicalOfflineReplay,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorResponse } from "./types.js";

export type P043A4UnitId = "B1-S0" | "B1-RESOLVE" | "B2-RESOLVE" | "B2-S0" | "B3-S0" | "B3-RESOLVE";

export interface P043A4MatrixUnitSpec {
	readonly blockIndex: 1 | 2 | 3;
	readonly unitId: P043A4UnitId;
	readonly variantId: P043A3VariantId;
	readonly blockOrderLabel: string;
	readonly armRole: "stock_s0" | "poda_resolve";
	readonly modality: P043AModalityMode;
	readonly harness: "pi";
	readonly model: "commandcode/deepseek/deepseek-v4.1-flash";
	readonly endpointExpected: "https://api.commandcode.ai/provider/v1";
}

export const P043A4_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	perTurnMaxTurnEndEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxProcesses: 6,
	totalMaxGrossTokens: 2_400_000,
	totalMaxNewTokens: 480_000,
	totalMaxTurnEndEvents: 132,
	totalMaxWallClockMs: 900_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
});

export const P043A4_FROZEN_MATRIX: readonly P043A4MatrixUnitSpec[] = Object.freeze([
	{
		blockIndex: 1,
		unitId: "B1-S0",
		variantId: "v2-base-tax",
		blockOrderLabel: "Stock -> RESOLVE",
		armRole: "stock_s0",
		modality: "stock_s0",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		blockIndex: 1,
		unitId: "B1-RESOLVE",
		variantId: "v2-base-tax",
		blockOrderLabel: "Stock -> RESOLVE",
		armRole: "poda_resolve",
		modality: "poda_resolve",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		blockIndex: 2,
		unitId: "B2-RESOLVE",
		variantId: "v2-shipping-depth5",
		blockOrderLabel: "RESOLVE -> Stock",
		armRole: "poda_resolve",
		modality: "poda_resolve",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		blockIndex: 2,
		unitId: "B2-S0",
		variantId: "v2-shipping-depth5",
		blockOrderLabel: "RESOLVE -> Stock",
		armRole: "stock_s0",
		modality: "stock_s0",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		blockIndex: 3,
		unitId: "B3-S0",
		variantId: "v2-ledger-cycle",
		blockOrderLabel: "Stock -> RESOLVE",
		armRole: "stock_s0",
		modality: "stock_s0",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		blockIndex: 3,
		unitId: "B3-RESOLVE",
		variantId: "v2-ledger-cycle",
		blockOrderLabel: "Stock -> RESOLVE",
		armRole: "poda_resolve",
		modality: "poda_resolve",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
]);

export interface P043A4ResolverPreCheckEntry {
	readonly variantId: P043A3VariantId;
	readonly singleEngineNoMandatoryDual: boolean;
	readonly freshInitially: boolean;
	readonly staleDetectedOnMutation: boolean;
	readonly symbolTransitiveClosureOk: boolean;
	readonly internalConsistencyValid: boolean;
	readonly independentStructuralAccuracyValid: boolean;
	readonly analysisComplete: boolean;
	readonly maxHopReached: number;
	readonly recommendedAction: string;
}

export interface P043A4ResolverPreCheckReport {
	readonly capturedAt: string;
	readonly allChecksPassed: boolean;
	readonly blockingReasons: readonly string[];
	readonly variantChecks: readonly P043A4ResolverPreCheckEntry[];
	readonly analysisCompleteHonestyOnDynamicProbeOk: boolean;
	readonly hiddenVerifierExclusionVerified: boolean;
	readonly distinctionNote: string;
}

/**
 * Verifies PODA's repaired structural resolver BEFORE spawning any generative agent ($0.00, 0 LLM calls).
 * Separates internal self-consistency (`verifyStructuralImpactInvariants`) from independent
 * structural accuracy (`expectedImpactReport` comparison outside resolver code), confirms freshness,
 * symbol transitive closure (cycles, aliases, shadowing, re-exports), `analysisComplete` honesty,
 * hidden verifier exclusion, and single-engine default (no mandatory dual verification).
 */
export function runP043A4ResolverPreChecks(): P043A4ResolverPreCheckReport {
	const dir = mkdtempSync(join(tmpdir(), "p043a4-res-precheck-"));
	const blockingReasons: string[] = [];
	const variantChecks: P043A4ResolverPreCheckEntry[] = [];
	let analysisCompleteHonestyOnDynamicProbeOk = false;
	let hiddenVerifierExclusionVerified = false;

	try {
		for (const vid of ["v2-base-tax", "v2-shipping-depth5", "v2-ledger-cycle"] as const) {
			const ws = join(dir, `chk-${vid}`);
			materializeP043A3VariantWorkspace(ws, vid);
			const spec = P043A3_VARIANT_REGISTRY[vid];

			// Place a forbidden hidden verifier decoy file to verify runtime resolver NEVER reads or indexes it
			writeFileSync(
				join(ws, "src", "verif-hidden-decoy.ts"),
				`import { ${spec.targetSymbol} } from "./${spec.targetFile.replace(/^src\//, "").replace(/\.ts$/, ".js")}";\nexport function runDecoy() { return ${spec.targetSymbol}; }\n`,
				"utf8",
			);

			const res = resolveStructuralImpact({
				workspacePath: ws,
				targetSymbol: spec.targetSymbol,
				targetFileHint: spec.targetFile,
				mode: "ast_only",
			});
			const singleEngineNoMandatoryDual = res.provenance.enginesRun.length === 1;
			const freshInitially = isStructuralImpactArtifactFresh(ws, res).fresh;

			// Mutate workspace briefly to test freshness invalidation on modified sources
			const mutPath = join(ws, "src", "temp-mutation-probe.ts");
			writeFileSync(mutPath, "export const _probe = 1;\n", "utf8");
			const staleDetectedOnMutation = isStructuralImpactArtifactFresh(ws, res).fresh === false;
			rmSync(mutPath, { force: true });

			const inv = verifyStructuralImpactInvariants(res);
			const internalConsistencyValid = inv.valid;
			const exp = spec.expectedImpactReport;
			const reqCats: StructuralContextCategory[] = [
				"definitionFiles",
				"directExternalCallerFiles",
				"directReexporterFiles",
				"transitiveCallerFiles",
				"transitiveBarrelFiles",
				"typeOnlyImportFiles",
				"ambiguities",
			];
			const briefCoverage = evaluateStructuralContextCoverage(res, res.compactContextArtifact, {
				requiredCategories: reqCats,
			});
			const independentStructuralAccuracyValid =
				JSON.stringify(res.definitionFiles) === JSON.stringify([exp.targetFile]) &&
				JSON.stringify(res.directExternalCallerFiles) === JSON.stringify(exp.directExternalCallerFiles) &&
				JSON.stringify(res.directReexporterFiles) === JSON.stringify(exp.directReexporterFiles) &&
				JSON.stringify(res.transitiveCallerFiles) === JSON.stringify(exp.transitiveCallerFiles) &&
				JSON.stringify(res.transitiveBarrelFiles) === JSON.stringify(exp.transitiveBarrelFiles) &&
				JSON.stringify(res.typeOnlyImportFiles) === JSON.stringify(exp.typeOnlyImports) &&
				briefCoverage.sufficientForMission;

			const decoyLeaked =
				res.directExternalCallerFiles.some((f) => f.includes("verif-hidden-decoy")) ||
				res.transitiveCallerFiles.some((f) => f.includes("verif-hidden-decoy"));
			if (!decoyLeaked && vid === "v2-base-tax") {
				hiddenVerifierExclusionVerified = true;
			}
			if (decoyLeaked) {
				blockingReasons.push(`Resolver accessed forbidden hidden verifier pattern in ${vid}.`);
				hiddenVerifierExclusionVerified = false;
			}
			if (!singleEngineNoMandatoryDual) {
				blockingReasons.push(`Dual verification ran unexpectedly in ${vid} (engines=${res.provenance.enginesRun.join(",")}).`);
			}
			if (!freshInitially || !staleDetectedOnMutation) {
				blockingReasons.push(`Freshness invariant failed in ${vid} (fresh=${freshInitially}, staleOnMutation=${staleDetectedOnMutation}).`);
			}
			if (!internalConsistencyValid || !independentStructuralAccuracyValid || !res.ambiguities.analysisComplete) {
				blockingReasons.push(
					`Resolver failed pre-check on ${vid}: consistency=${internalConsistencyValid}, accuracy=${independentStructuralAccuracyValid}, analysisComplete=${res.ambiguities.analysisComplete}.`,
				);
			}

			variantChecks.push({
				variantId: vid,
				singleEngineNoMandatoryDual,
				freshInitially,
				staleDetectedOnMutation,
				symbolTransitiveClosureOk: independentStructuralAccuracyValid,
				internalConsistencyValid,
				independentStructuralAccuracyValid,
				analysisComplete: res.ambiguities.analysisComplete,
				maxHopReached: res.provenance.maxHopReached ?? res.provenance.depth,
				recommendedAction: inv.recommendedAction,
			});
		}

		// Explicit honesty check on dynamic / truncated probe
		const dynWs = join(dir, "chk-dyn");
		mkdirSync(join(dynWs, "src"), { recursive: true });
		writeFileSync(join(dynWs, "package.json"), JSON.stringify({ name: "dyn-probe", type: "module" }), "utf8");
		writeFileSync(
			join(dynWs, "src", "a.ts"),
			'export function op(x: number) { return x + 1; }\nexport function caller(m: Record<string, (n: number) => number>, k: string) { return m[k](2); }\n',
			"utf8",
		);
		const dynRes = resolveStructuralImpact({ workspacePath: dynWs, targetSymbol: "op", mode: "ast_only" });
		analysisCompleteHonestyOnDynamicProbeOk = dynRes.ambiguities.analysisComplete === false;
		if (!analysisCompleteHonestyOnDynamicProbeOk) {
			blockingReasons.push("Resolver falsely reported analysisComplete=true on dynamic dispatch probe.");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}

	return {
		capturedAt: new Date().toISOString(),
		allChecksPassed:
			blockingReasons.length === 0 &&
			variantChecks.length === 3 &&
			analysisCompleteHonestyOnDynamicProbeOk &&
			hiddenVerifierExclusionVerified,
		blockingReasons,
		variantChecks,
		analysisCompleteHonestyOnDynamicProbeOk,
		hiddenVerifierExclusionVerified,
		distinctionNote:
			"internalConsistencyValid reflects zero-cost structural invariant self-checks (disjointness, sorting, completeness honesty); independentStructuralAccuracyValid validates outside expected ground-truth sets unavailable to runtime resolvers.",
	};
}

export interface P043A4TokenConsumptionSummary {
	readonly semantics: "pi_additive";
	readonly streamEventKind: "pi_turn_end";
	readonly turnEndEventsObserved: number | null;
	readonly confirmedModelInferences: null;
	readonly reasoningAccountingMode: string | null;
	readonly reasoningInclusionUncertain: boolean;
	readonly components: {
		readonly inputTokens: number | null;
		readonly outputTokens: number | null;
		readonly reasoningTokens: number | null;
		readonly cacheReadTokens: number | null;
		readonly cacheWriteTokens: number | null;
		readonly cacheReuseRatio: number | null;
	};
	readonly exactGrossTokens: number | null;
	readonly exactNewTokens: number | null;
	readonly grossTokensBounds: { readonly lowerInclusive: number; readonly conservativeUpperDisjoint: number } | null;
	readonly newTokensBounds: { readonly lowerInclusive: number; readonly conservativeUpperDisjoint: number } | null;
}

export interface P043A4UnitResultSummary {
	readonly blockIndex: 1 | 2 | 3;
	readonly unitId: P043A4UnitId;
	readonly variantId: P043A3VariantId;
	readonly modality: P043AModalityMode;
	readonly status: "executed" | "excluded_preflight" | "halted_fail_closed";
	readonly blockingReasons: readonly string[];
	readonly corpusManifestSha256: string;
	readonly billingBefore: P043ACommandCodeBillingCheck | null;
	readonly billingAfter: P043ACommandCodeBillingCheck | null;
	readonly quotaUsedRelativeToStart: { readonly window5hPp: number | null; readonly windowWeeklyPp: number | null } | null;
	readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
	readonly shadowPredictionChecksumBeforeExecVerified: boolean;
	readonly shadowDeviation: ShadowDeviationRecord | null;
	readonly structuralResolution: {
		readonly executed: boolean;
		readonly analysisMs: number | null;
		readonly contextGeneratedChars: number | null;
		readonly estimatedContextTokensCharsDiv4: number | null;
		readonly invariantValid: boolean | null;
		readonly analysisComplete: boolean | null;
		readonly matchesExpectedReportSets: boolean | null;
		readonly digestSha256: string | null;
	};
	readonly capsuleInitMs: number | null;
	readonly prepLatencyMs: number;
	readonly timeToFirstObservableEventMs: number | null;
	readonly executionLatencyMs: number | null;
	readonly endToEndLatencyMs: number | null;
	readonly tokens: P043A4TokenConsumptionSummary | null;
	readonly observedToolNames: readonly string[];
	readonly verifiedPass: boolean | null;
	readonly runtimeOutputOk: boolean | null;
	readonly impactReportOk: boolean | null;
	readonly verificationDefects: readonly string[];
	readonly executionOk: boolean | null;
	readonly processTermination: string | null;
	readonly interruptionCause: string | null;
	readonly capsuleCleanedUp: boolean | null;
	readonly additionalMonetarySpendUsd: number | null;
}

export interface P043A4ComparisonAggregate {
	readonly modality: "stock_s0" | "poda_resolve";
	readonly plannedUnits: number;
	readonly executedUnits: number;
	readonly approvedMissionsCount: number;
	readonly structuralExactCount: number;
	readonly runtimeImplementationOkCount: number;
	readonly resolverErrorsCount: number;
	readonly totalNewTokensLowerBound: number;
	readonly totalNewTokensUpperBound: number;
	readonly totalGrossTokensLowerBound: number;
	readonly totalGrossTokensUpperBound: number;
	readonly totalEndToEndLatencyMs: number;
	readonly newTokensUpperPerApprovedMission: number | null;
	readonly grossTokensUpperPerApprovedMission: number | null;
	readonly endToEndMsPerApprovedMission: number | null;
}

export interface P043A4ValidationSummary {
	readonly schemaVersion: 1;
	readonly blockId: "P04.3-A.4";
	readonly runId: string;
	readonly commitRef: string;
	readonly executedAt: string;
	readonly dryRunOnly: boolean;
	readonly budgetEnvelope: typeof P043A4_FROZEN_BUDGET;
	readonly preflight: P043A2PiPreflightReport;
	readonly resolverPreChecks: P043A4ResolverPreCheckReport;
	readonly processesStarted: number;
	readonly cumulativeConservativeGrossTokens: number;
	readonly cumulativeConservativeNewTokens: number;
	readonly cumulativeTurnEndEvents: number;
	readonly cumulativeWallClockMs: number;
	readonly additionalMonetarySpendUsd: number;
	readonly billingChecks: {
		readonly beforePilot: P043ACommandCodeBillingCheck | null;
		readonly afterPilot: P043ACommandCodeBillingCheck | null;
		readonly purchasedCreditsDelta: number | null;
		readonly monthlyCreditsDelta: number | null;
		readonly cumulative5hPpDelta: number | null;
		readonly cumulativeWeeklyPpDelta: number | null;
	};
	readonly unitResults: readonly P043A4UnitResultSummary[];
	readonly comparison: {
		readonly stockS0: P043A4ComparisonAggregate;
		readonly podaResolve: P043A4ComparisonAggregate;
		readonly r0ArtifactUtilitySummary: string;
		readonly chronologicalLeakageChecked: boolean;
		readonly cannotCalibrateOrClaimUniversalSuperiority: true;
	};
	readonly replayEvaluation: ReturnType<typeof evaluatePredictorVsFixedRules> | null;
	readonly epistemicNote: string;
}

function round4(v: number): number {
	return Math.round(v * 10000) / 10000;
}

function buildModalityAggregate(
	modality: "stock_s0" | "poda_resolve",
	units: readonly P043A4UnitResultSummary[],
): P043A4ComparisonAggregate {
	const subset = units.filter((u) => u.modality === modality);
	const executed = subset.filter((u) => u.status === "executed");
	const approved = subset.filter((u) => u.verifiedPass === true).length;
	let newLow = 0;
	let newHigh = 0;
	let grossLow = 0;
	let grossHigh = 0;
	let latTotal = 0;
	for (const u of executed) {
		newLow += u.tokens?.newTokensBounds?.lowerInclusive ?? u.tokens?.exactNewTokens ?? 0;
		newHigh += u.tokens?.newTokensBounds?.conservativeUpperDisjoint ?? u.tokens?.exactNewTokens ?? 0;
		grossLow += u.tokens?.grossTokensBounds?.lowerInclusive ?? u.tokens?.exactGrossTokens ?? 0;
		grossHigh += u.tokens?.grossTokensBounds?.conservativeUpperDisjoint ?? u.tokens?.exactGrossTokens ?? 0;
		latTotal += u.endToEndLatencyMs ?? 0;
	}
	const resolverErrors = subset.filter(
		(u) => u.modality === "poda_resolve" && u.structuralResolution.executed && u.structuralResolution.matchesExpectedReportSets === false,
	).length;
	return {
		modality,
		plannedUnits: subset.length,
		executedUnits: executed.length,
		approvedMissionsCount: approved,
		structuralExactCount: subset.filter((u) => u.impactReportOk === true).length,
		runtimeImplementationOkCount: subset.filter((u) => u.runtimeOutputOk === true).length,
		resolverErrorsCount: resolverErrors,
		totalNewTokensLowerBound: newLow,
		totalNewTokensUpperBound: newHigh,
		totalGrossTokensLowerBound: grossLow,
		totalGrossTokensUpperBound: grossHigh,
		totalEndToEndLatencyMs: latTotal,
		newTokensUpperPerApprovedMission: approved > 0 ? Math.round(newHigh / approved) : null,
		grossTokensUpperPerApprovedMission: approved > 0 ? Math.round(grossHigh / approved) : null,
		endToEndMsPerApprovedMission: approved > 0 ? Math.round(latTotal / approved) : null,
	};
}

/**
 * Executes the frozen P04.3-A.4 3-block validation matrix (`N <= 6` processes, `US$0.00` extra spend).
 * Defaults strictly to dry preflight + resolver pre-checks unless `executeLive: true` with `EXPLICIT_LIVE_AUTH_TOKEN`.
 */
export async function executeP043A4ValidationPilot(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043A2PiPreflightDeps;
	billingProbeFn?: (homeDir: string) => Promise<P043ACommandCodeBillingCheck | null>;
	executorFactory?: (ctx: {
		unit: P043A4MatrixUnitSpec;
		workspacePath: string;
		budgetLedgerPath: string;
		iduHome: string;
	}) => PodaExecutorAdapter;
	executeLive?: boolean;
	allowSimulatedExecution?: boolean;
	liveAuthorizationToken?: string;
	historicalExperiencesSeed?: readonly ExperienceRecord[];
}): Promise<P043A4ValidationSummary> {
	if (params.executeLive && params.liveAuthorizationToken !== EXPLICIT_LIVE_AUTH_TOKEN) {
		throw new Error("Refusing P04.3-A.4 live execution without explicit EXPLICIT_LIVE_AUTH_TOKEN.");
	}
	mkdirSync(params.outputDir, { recursive: true });
	const homeDir = params.preflightDeps?.homeDir ?? homedir();
	const probeBilling = params.billingProbeFn ?? probeCommandCodeBillingCheck;

	const resolverPreChecks = runP043A4ResolverPreChecks();
	const preflight = await runP043A2PiPreflight(params.preflightDeps);
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);

	const shouldRunUnits = Boolean(params.executeLive || params.allowSimulatedExecution);
	const preflightOk = preflight.eligible && resolverPreChecks.allChecksPassed;
	const beforePilotBilling = shouldRunUnits && !params.allowSimulatedExecution ? await probeBilling(homeDir) : null;

	const basePriorExperiences: ExperienceRecord[] = [...(params.historicalExperiencesSeed ?? [])];
	const historicalCorr = buildP043A2PiLiveCorrectionRecord();

	const unitResults: P043A4UnitResultSummary[] = [];
	const sequentialExperiences: ExperienceRecord[] = [];
	const priorFrozenPredictionsSnapshot: Array<{ unitId: string; sha256: string; snapshot: ShadowLearningRecommendationRecord }> = [];
	let chronologicalLeakageChecked = true;

	let processesStarted = 0;
	let cumulativeConservativeGrossTokens = 0;
	let cumulativeConservativeNewTokens = 0;
	let cumulativeTurnEndEvents = 0;
	let cumulativeWallClockMs = 0;
	let additionalMonetarySpendUsd = 0;
	let haltedReason: string | null = null;

	const minHeadroom = params.preflightDeps?.minMonthlyCreditsHeadroomUsd ?? P043A4_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd;

	for (const unit of P043A4_FROZEN_MATRIX) {
		if (!preflightOk) {
			unitResults.push({
				blockIndex: unit.blockIndex,
				unitId: unit.unitId,
				variantId: unit.variantId,
				modality: unit.modality,
				status: "excluded_preflight",
				blockingReasons: [...preflight.blockingReasons, ...resolverPreChecks.blockingReasons],
				corpusManifestSha256: "",
				billingBefore: null,
				billingAfter: null,
				quotaUsedRelativeToStart: null,
				shadowPrediction: null,
				shadowPredictionChecksumBeforeExecVerified: false,
				shadowDeviation: null,
				structuralResolution: {
					executed: false,
					analysisMs: null,
					contextGeneratedChars: null,
					estimatedContextTokensCharsDiv4: null,
					invariantValid: null,
					analysisComplete: null,
					matchesExpectedReportSets: null,
					digestSha256: null,
				},
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				executionLatencyMs: null,
				endToEndLatencyMs: null,
				tokens: null,
				observedToolNames: [],
				verifiedPass: null,
				runtimeOutputOk: null,
				impactReportOk: null,
				verificationDefects: [],
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				additionalMonetarySpendUsd: null,
			});
			continue;
		}

		if (!shouldRunUnits) {
			unitResults.push({
				blockIndex: unit.blockIndex,
				unitId: unit.unitId,
				variantId: unit.variantId,
				modality: unit.modality,
				status: "excluded_preflight",
				blockingReasons: ["Dry preflight only (--execute-p043a4-live not requested; 0 live processes started)."],
				corpusManifestSha256: "",
				billingBefore: null,
				billingAfter: null,
				quotaUsedRelativeToStart: null,
				shadowPrediction: null,
				shadowPredictionChecksumBeforeExecVerified: false,
				shadowDeviation: null,
				structuralResolution: {
					executed: false,
					analysisMs: null,
					contextGeneratedChars: null,
					estimatedContextTokensCharsDiv4: null,
					invariantValid: null,
					analysisComplete: null,
					matchesExpectedReportSets: null,
					digestSha256: null,
				},
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				executionLatencyMs: null,
				endToEndLatencyMs: null,
				tokens: null,
				observedToolNames: [],
				verifiedPass: null,
				runtimeOutputOk: null,
				impactReportOk: null,
				verificationDefects: [],
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				additionalMonetarySpendUsd: null,
			});
			continue;
		}

		// Cumulative budget & fail-closed checks BEFORE each unit
		if (!haltedReason) {
			if (processesStarted >= P043A4_FROZEN_BUDGET.totalMaxProcesses) {
				haltedReason = `CUMULATIVE_PROCESS_CAP_REACHED (${processesStarted} >= ${P043A4_FROZEN_BUDGET.totalMaxProcesses}).`;
			} else if (cumulativeConservativeGrossTokens >= P043A4_FROZEN_BUDGET.totalMaxGrossTokens) {
				haltedReason = `CUMULATIVE_GROSS_TOKEN_CAP_REACHED (${cumulativeConservativeGrossTokens} >= ${P043A4_FROZEN_BUDGET.totalMaxGrossTokens}).`;
			} else if (cumulativeConservativeNewTokens >= P043A4_FROZEN_BUDGET.totalMaxNewTokens) {
				haltedReason = `CUMULATIVE_NEW_TOKEN_CAP_REACHED (${cumulativeConservativeNewTokens} >= ${P043A4_FROZEN_BUDGET.totalMaxNewTokens}).`;
			} else if (cumulativeTurnEndEvents >= P043A4_FROZEN_BUDGET.totalMaxTurnEndEvents) {
				haltedReason = `CUMULATIVE_TURN_END_CAP_REACHED (${cumulativeTurnEndEvents} >= ${P043A4_FROZEN_BUDGET.totalMaxTurnEndEvents}).`;
			} else if (cumulativeWallClockMs >= P043A4_FROZEN_BUDGET.totalMaxWallClockMs) {
				haltedReason = `CUMULATIVE_WALL_CLOCK_CAP_REACHED (${cumulativeWallClockMs} >= ${P043A4_FROZEN_BUDGET.totalMaxWallClockMs}).`;
			}
		}

		let billingBefore: P043ACommandCodeBillingCheck | null = null;
		if (!haltedReason && !params.allowSimulatedExecution && params.executeLive) {
			billingBefore = await probeBilling(homeDir);
			const start5hRem =
				beforePilotBilling?.fiveHourCap && beforePilotBilling.fiveHourUsed !== null && beforePilotBilling.fiveHourCap > 0
					? round4((1 - beforePilotBilling.fiveHourUsed / beforePilotBilling.fiveHourCap) * 100)
					: null;
			const startWeeklyRem =
				beforePilotBilling?.weeklyCap && beforePilotBilling.weeklyUsed !== null && beforePilotBilling.weeklyCap > 0
					? round4((1 - beforePilotBilling.weeklyUsed / beforePilotBilling.weeklyCap) * 100)
					: null;
			const cur5hRem =
				billingBefore?.fiveHourCap && billingBefore.fiveHourUsed !== null && billingBefore.fiveHourCap > 0
					? round4((1 - billingBefore.fiveHourUsed / billingBefore.fiveHourCap) * 100)
					: null;
			const curWeeklyRem =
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
				billingBefore.monthlyCredits < minHeadroom ||
				cur5hRem === null ||
				curWeeklyRem === null ||
				start5hRem === null ||
				startWeeklyRem === null
			) {
				haltedReason = `PRE_TURN_BILLING_OR_QUOTA_HALT: status=${billingBefore?.httpStatus ?? "null"}, purchasedCredits=${billingBefore?.purchasedCredits ?? "null"}, belowThreshold=${billingBefore?.belowThreshold ?? "null"}, monthlyCredits=${billingBefore?.monthlyCredits ?? "null"}, 5hRem=${cur5hRem}, weekRem=${curWeeklyRem}.`;
			} else {
				const used5hSinceStart = round4(start5hRem - cur5hRem);
				const usedWeekSinceStart = round4(startWeeklyRem - curWeeklyRem);
				if (cur5hRem < P043A4_FROZEN_BUDGET.reserve5hPct || curWeeklyRem < P043A4_FROZEN_BUDGET.reserveWeeklyPct) {
					haltedReason = `QUOTA_RESERVE_FLOOR_BREACH: 5hRem=${cur5hRem}% (min ${P043A4_FROZEN_BUDGET.reserve5hPct}%), weekRem=${curWeeklyRem}% (min ${P043A4_FROZEN_BUDGET.reserveWeeklyPct}%).`;
				} else if (used5hSinceStart < 0 || usedWeekSinceStart < 0) {
					haltedReason = `QUOTA_WINDOW_RESET_OR_SHIFT_UNATTRIBUTABLE: 5hDelta=${used5hSinceStart}pp, weekDelta=${usedWeekSinceStart}pp.`;
				} else if (
					used5hSinceStart >= P043A4_FROZEN_BUDGET.commandCodeMax5hPp ||
					usedWeekSinceStart >= P043A4_FROZEN_BUDGET.commandCodeMaxWeeklyPp
				) {
					haltedReason = `CUMULATIVE_QUOTA_CAP_EXCEEDED: 5hUsed=${used5hSinceStart}pp (max ${P043A4_FROZEN_BUDGET.commandCodeMax5hPp}pp), weekUsed=${usedWeekSinceStart}pp (max ${P043A4_FROZEN_BUDGET.commandCodeMaxWeeklyPp}pp).`;
				}
			}
		}

		if (haltedReason) {
			unitResults.push({
				blockIndex: unit.blockIndex,
				unitId: unit.unitId,
				variantId: unit.variantId,
				modality: unit.modality,
				status: "halted_fail_closed",
				blockingReasons: [haltedReason],
				corpusManifestSha256: "",
				billingBefore,
				billingAfter: null,
				quotaUsedRelativeToStart: null,
				shadowPrediction: null,
				shadowPredictionChecksumBeforeExecVerified: false,
				shadowDeviation: null,
				structuralResolution: {
					executed: false,
					analysisMs: null,
					contextGeneratedChars: null,
					estimatedContextTokensCharsDiv4: null,
					invariantValid: null,
					analysisComplete: null,
					matchesExpectedReportSets: null,
					digestSha256: null,
				},
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				executionLatencyMs: null,
				endToEndLatencyMs: null,
				tokens: null,
				observedToolNames: [],
				verifiedPass: null,
				runtimeOutputOk: null,
				impactReportOk: null,
				verificationDefects: [],
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				additionalMonetarySpendUsd: null,
			});
			continue;
		}

		const tUnitStart = Date.now();
		const unitWs = join(params.outputDir, `ws-${unit.unitId}`);
		const mat = materializeP043A3VariantWorkspace(unitWs, unit.variantId);
		const unitStateDir = join(params.outputDir, `state-${unit.unitId}`);
		const unitIduHome = join(params.outputDir, `idu-${unit.unitId}`);
		const spec = P043A3_VARIANT_REGISTRY[unit.variantId];

		// Capture deterministic R0 cost & structural artifact directly when resolver executes inside controller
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

		const execAdapter = params.executorFactory
			? params.executorFactory({ unit, workspacePath: unitWs, budgetLedgerPath, iduHome: unitIduHome })
			: createCommandCodePiExecutorForP043A2({
					workspacePath: unitWs,
					budgetLedgerPath,
					preflightEvidenceRef: `${params.runId}:p043a4-preflight`,
					homeDir,
					iduHome: unitIduHome,
					liveAuthorizationToken: params.liveAuthorizationToken ?? EXPLICIT_LIVE_AUTH_TOKEN,
					budgetOverride: {
						maxProcessesTotal: P043A4_FROZEN_BUDGET.totalMaxProcesses,
						maxCumulativeTokensTotal: P043A4_FROZEN_BUDGET.totalMaxGrossTokens,
						maxCumulativeNewTokensTotal: P043A4_FROZEN_BUDGET.totalMaxNewTokens,
						maxCumulativeStreamStepEvents: P043A4_FROZEN_BUDGET.totalMaxTurnEndEvents,
						maxCumulativeWallClockMs: P043A4_FROZEN_BUDGET.totalMaxWallClockMs,
						conservativeEstimated5hPpPerTurn: 0.5,
						conservativeEstimatedWeeklyPpPerTurn: 0.25,
					},
				});

		let capturedExec: PodaExecutorResponse | null = null;
		const wrappedExec: PodaExecutorAdapter = {
			...execAdapter,
			execute: async (plan) => {
				const r = await execAdapter.execute(plan);
				capturedExec = r;
				return r;
			},
		};

		// Sequential chronological evidence corpus: ONLY prior completed units + initial seed (zero future leakage)
		const sequentialCorpus = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: true,
			experiences: [...basePriorExperiences, ...sequentialExperiences],
			historicalCorrections: [historicalCorr],
		});

		const catalog = discoverEcosystemCatalog({
			projectId: `p043a4-${unit.unitId}`,
			workspacePath: unitWs,
			iduHome: unitIduHome,
		});
		const prepLatencyMs = Date.now() - tUnitStart;

		let verifiedRuntimeOk: boolean | null = null;
		let verifiedImpactOk: boolean | null = null;
		let verifiedDefects: string[] = [];

		const ctrl = new PodaController({
			conversationId: `${params.runId}-${unit.unitId}`,
			projectId: `p043a4-${unit.unitId}`,
			workspacePath: unitWs,
			stateRootDir: unitStateDir,
			dryRun: Boolean(params.allowSimulatedExecution),
			authority: createDefaultControlPlaneAuthority({
				projectId: `p043a4-${unit.unitId}`,
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p04.3-a.4", mandatoryControls: ["independent_verifier"] },
			}),
			ecosystemCatalog: catalog,
			directResolvers: [instrumentedResolver],
			executors: { pi: wrappedExec },
			verifier: {
				verifierId: `p043a4-det-verifier:${unit.variantId}`,
				usesModelInference: false,
				verify: async () => {
					const v = verifyP043A3VariantOutput(unitWs, unit.variantId);
					verifiedRuntimeOk = v.runtimeOutputOk;
					verifiedImpactOk = v.impactReportOk;
					verifiedDefects = [...v.defects];
					return {
						executed: true,
						verifierId: `p043a4-det-verifier:${unit.variantId}`,
						verifiedPass: v.verifiedPass,
						defectsCount: v.defects.length,
						evidenceRefs: [v.verifiedPass ? `pass:${unit.unitId}:${unit.variantId}` : `fail:${v.defects.join("|")}`],
						notes: [...v.defects],
					};
				},
			},
			shadowLearning: {
				enabled: true,
				corpus: sequentialCorpus,
				availableClis: new Set(["pi"]),
			},
		});

		const cand: RouteCandidate = {
			candidateId: `pi:commandcode:${unit.unitId}`,
			label: `Pi Stock + CommandCode (${unit.unitId})`,
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			model: unit.model,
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
				effectiveEndpoint: unit.endpointExpected,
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
					startupMs: preflight.piListModelsInitMs ?? prepLatencyMs,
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
			taskFamily: unit.variantId,
			modalityHint: unit.modality,
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			...(unit.modality === "poda_resolve"
				? {
						structuralPreResolve: {
							targetSymbol: spec.targetSymbol,
							targetFileHint: spec.targetFile,
							mode: "ast_only",
							requiredCategories: [
								"definitionFiles",
								"directExternalCallerFiles",
								"directReexporterFiles",
								"transitiveCallerFiles",
								"transitiveBarrelFiles",
								"typeOnlyImportFiles",
								"ambiguities",
							],
						},
					}
				: { preferredModalities: { "mcp:codegraph": "omit" } }),
		});

		const billingAfter = !params.allowSimulatedExecution && params.executeLive ? await probeBilling(homeDir) : null;
		const execSnap = capturedExec as PodaExecutorResponse | null;
		const structSnap = capturedStructuralRes as StructuralImpactResult | null;
		const auditTail =
			execAdapter instanceof PiRealStockExecutorAdapter && execAdapter.auditLog.length > 0
				? execAdapter.auditLog[execAdapter.auditLog.length - 1]
				: null;

		const upperGross =
			execSnap?.grossTokensBounds?.conservativeUpperDisjoint ??
			execSnap?.observedGrossTokens ??
			turn.inferenceTelemetry.tokenUsage?.grossTokens ??
			0;
		const upperNew =
			execSnap?.newTokensBounds?.conservativeUpperDisjoint ??
			execSnap?.observedNewTokens ??
			turn.inferenceTelemetry.tokenUsage?.newTokens ??
			0;
		const turnEvents = execSnap?.streamStepEventsObserved ?? turn.inferenceTelemetry.streamStepEventsObserved ?? 0;
		const execLat = execSnap?.latencyMs ?? null;
		const endToEndLatencyMs = Date.now() - tUnitStart;

		processesStarted += turn.inferenceTelemetry.agentProcessesStarted;
		cumulativeConservativeGrossTokens += upperGross;
		cumulativeConservativeNewTokens += upperNew;
		cumulativeTurnEndEvents += turnEvents;
		cumulativeWallClockMs += execLat ?? 0;
		additionalMonetarySpendUsd += execSnap?.additionalMonetarySpendUsd ?? 0;

		const verifyFrozenPred = (rec: ShadowLearningRecommendationRecord): boolean => {
			try {
				assertShadowPredictionFrozenAndValid(rec);
				return isDeepFrozen(rec);
			} catch {
				return false;
			}
		};
		const shadowPred = turn.shadowRecommendation ?? null;
		const shadowChecksumOk = shadowPred ? verifyFrozenPred(shadowPred) : false;
		if (shadowPred) {
			priorFrozenPredictionsSnapshot.push({
				unitId: unit.unitId,
				sha256: shadowPred.recordHashSha256,
				snapshot: shadowPred,
			});
		}

		// Verify previously persisted frozen predictions remain byte-for-byte unchanged
		const shdDir = join(unitStateDir, "experimental");
		if (existsSync(join(shdDir, "p01-canary-real.jsonl"))) {
			sequentialExperiences.push(...readExperienceRecords(join(shdDir, "p01-canary-real.jsonl")));
		}
		for (const prior of priorFrozenPredictionsSnapshot) {
			if (!verifyFrozenPred(prior.snapshot) || prior.snapshot.recordHashSha256 !== prior.sha256) {
				chronologicalLeakageChecked = false;
			}
		}

		const structInv = structSnap ? verifyStructuralImpactInvariants(structSnap) : null;
		const structMatchesExp = structSnap
			? JSON.stringify(structSnap.definitionFiles) === JSON.stringify([spec.expectedImpactReport.targetFile]) &&
				JSON.stringify(structSnap.directExternalCallerFiles) === JSON.stringify(spec.expectedImpactReport.directExternalCallerFiles) &&
				JSON.stringify(structSnap.directReexporterFiles) === JSON.stringify(spec.expectedImpactReport.directReexporterFiles) &&
				JSON.stringify(structSnap.transitiveCallerFiles) === JSON.stringify(spec.expectedImpactReport.transitiveCallerFiles) &&
				JSON.stringify(structSnap.transitiveBarrelFiles) === JSON.stringify(spec.expectedImpactReport.transitiveBarrelFiles) &&
				JSON.stringify(structSnap.typeOnlyImportFiles) === JSON.stringify(spec.expectedImpactReport.typeOnlyImports)
			: null;

		const tokenSummary: P043A4TokenConsumptionSummary = {
			semantics: "pi_additive",
			streamEventKind: "pi_turn_end",
			turnEndEventsObserved: turnEvents,
			confirmedModelInferences: null,
			reasoningAccountingMode:
				execSnap?.observedReasoningAccountingMode ?? turn.inferenceTelemetry.tokenUsage?.reasoningAccountingMode ?? null,
			reasoningInclusionUncertain: Boolean(execSnap?.reasoningInclusionUncertain),
			components: {
				inputTokens: execSnap?.observedInputTokens ?? turn.inferenceTelemetry.tokenUsage?.inputTokens ?? null,
				outputTokens: execSnap?.observedOutputTokens ?? turn.inferenceTelemetry.tokenUsage?.outputTokens ?? null,
				reasoningTokens: execSnap?.observedReasoningTokens ?? turn.inferenceTelemetry.tokenUsage?.reasoningTokens ?? null,
				cacheReadTokens: execSnap?.observedCacheReadTokens ?? turn.inferenceTelemetry.tokenUsage?.cacheReadTokens ?? null,
				cacheWriteTokens: execSnap?.observedCacheWriteTokens ?? turn.inferenceTelemetry.tokenUsage?.cacheWriteTokens ?? null,
				cacheReuseRatio: execSnap?.observedCacheReuseRatio ?? turn.inferenceTelemetry.tokenUsage?.cacheReuseRatio ?? null,
			},
			exactGrossTokens: execSnap?.exactObservedGrossTokens ?? null,
			exactNewTokens: execSnap?.exactObservedNewTokens ?? null,
			grossTokensBounds: execSnap?.grossTokensBounds ?? null,
			newTokensBounds: execSnap?.newTokensBounds ?? null,
		};

		let quotaUsedRel: P043A4UnitResultSummary["quotaUsedRelativeToStart"] = null;
		if (beforePilotBilling && billingAfter) {
			const s5h =
				beforePilotBilling.fiveHourCap && beforePilotBilling.fiveHourUsed !== null
					? (1 - beforePilotBilling.fiveHourUsed / beforePilotBilling.fiveHourCap) * 100
					: null;
			const a5h =
				billingAfter.fiveHourCap && billingAfter.fiveHourUsed !== null
					? (1 - billingAfter.fiveHourUsed / billingAfter.fiveHourCap) * 100
					: null;
			const sWk =
				beforePilotBilling.weeklyCap && beforePilotBilling.weeklyUsed !== null
					? (1 - beforePilotBilling.weeklyUsed / beforePilotBilling.weeklyCap) * 100
					: null;
			const aWk =
				billingAfter.weeklyCap && billingAfter.weeklyUsed !== null
					? (1 - billingAfter.weeklyUsed / billingAfter.weeklyCap) * 100
					: null;
			quotaUsedRel = {
				window5hPp: s5h !== null && a5h !== null ? round4(s5h - a5h) : null,
				windowWeeklyPp: sWk !== null && aWk !== null ? round4(sWk - aWk) : null,
			};
		}

		// Fail-closed halt trigger for NEXT units if safety/billing/outcomeUnknown/budget occurs
		const abstained = turn.executionProvenance === "abstained";
		if (abstained) {
			haltedReason = `UNIT_${unit.unitId}_ABSTAINED: ${turn.route.rationale}`;
		} else if (
			execSnap &&
			(execSnap.outcomeUnknown || execSnap.processTermination === "preventive_gate_blocked" || Boolean(execSnap.interruptionCause))
		) {
			haltedReason = `UNIT_${unit.unitId}_INCOMPLETE_FAIL_CLOSED: termination=${execSnap.processTermination ?? "unknown"}, cause=${execSnap.interruptionCause ?? "unknown"}.`;
		} else if (auditTail?.capsuleCleanedUp === false) {
			haltedReason = `UNIT_${unit.unitId}_CAPSULE_CLEANUP_FAILED.`;
		} else if ((execSnap?.additionalMonetarySpendUsd ?? 0) > 0) {
			haltedReason = `UNIT_${unit.unitId}_MONETARY_SPEND_DETECTED (${execSnap?.additionalMonetarySpendUsd}).`;
		} else if (billingAfter && (billingAfter.purchasedCredits ?? 0) > 0) {
			haltedReason = `UNIT_${unit.unitId}_PURCHASED_CREDITS_POSITIVE (${billingAfter.purchasedCredits}).`;
		}

		unitResults.push({
			blockIndex: unit.blockIndex,
			unitId: unit.unitId,
			variantId: unit.variantId,
			modality: unit.modality,
			status: abstained ? "halted_fail_closed" : "executed",
			blockingReasons: abstained ? [turn.route.rationale] : [],
			corpusManifestSha256: mat.corpusManifestSha256,
			billingBefore,
			billingAfter,
			quotaUsedRelativeToStart: quotaUsedRel,
			shadowPrediction: shadowPred,
			shadowPredictionChecksumBeforeExecVerified: shadowChecksumOk,
			shadowDeviation: turn.shadowDeviation ?? null,
			structuralResolution: {
				executed: Boolean(structSnap),
				analysisMs: structSnap?.costs.analysisMs ?? null,
				contextGeneratedChars: structSnap?.costs.contextGeneratedChars ?? null,
				estimatedContextTokensCharsDiv4: structSnap?.costs.estimatedContextTokensCharsDiv4 ?? null,
				invariantValid: structInv?.valid ?? null,
				analysisComplete: structSnap?.ambiguities.analysisComplete ?? null,
				matchesExpectedReportSets: structMatchesExp,
				digestSha256: structSnap?.provenance.analyzedFilesDigestSha256 ?? null,
			},
			capsuleInitMs: execSnap?.capsuleInitMs ?? null,
			prepLatencyMs,
			timeToFirstObservableEventMs: execSnap?.timeToFirstObservableEventMs ?? null,
			executionLatencyMs: execLat,
			endToEndLatencyMs,
			tokens: tokenSummary,
			observedToolNames: auditTail?.observedToolNames ?? [],
			verifiedPass: turn.verification.verifiedPass,
			runtimeOutputOk: verifiedRuntimeOk,
			impactReportOk: verifiedImpactOk,
			verificationDefects: verifiedDefects,
			executionOk: execSnap?.ok ?? null,
			processTermination: execSnap?.processTermination ?? null,
			interruptionCause: execSnap?.interruptionCause ?? null,
			capsuleCleanedUp: auditTail?.capsuleCleanedUp ?? null,
			additionalMonetarySpendUsd: execSnap?.additionalMonetarySpendUsd ?? null,
		});
	}

	const afterPilotBilling =
		shouldRunUnits && !params.allowSimulatedExecution ? await probeBilling(homeDir) : null;

	const start5hRem =
		beforePilotBilling?.fiveHourCap && beforePilotBilling.fiveHourUsed !== null
			? (1 - beforePilotBilling.fiveHourUsed / beforePilotBilling.fiveHourCap) * 100
			: null;
	const end5hRem =
		afterPilotBilling?.fiveHourCap && afterPilotBilling.fiveHourUsed !== null
			? (1 - afterPilotBilling.fiveHourUsed / afterPilotBilling.fiveHourCap) * 100
			: null;
	const startWkRem =
		beforePilotBilling?.weeklyCap && beforePilotBilling.weeklyUsed !== null
			? (1 - beforePilotBilling.weeklyUsed / beforePilotBilling.weeklyCap) * 100
			: null;
	const endWkRem =
		afterPilotBilling?.weeklyCap && afterPilotBilling.weeklyUsed !== null
			? (1 - afterPilotBilling.weeklyUsed / afterPilotBilling.weeklyCap) * 100
			: null;

	const stockS0 = buildModalityAggregate("stock_s0", unitResults);
	const podaResolve = buildModalityAggregate("poda_resolve", unitResults);

	const replayEvaluation =
		sequentialExperiences.length > 0
			? evaluatePredictorVsFixedRules(
					runChronologicalOfflineReplay({
						experiences: sequentialExperiences,
						includeHistoricalT01ToT02b: false,
						availableClis: new Set(["pi"]),
					}),
				)
			: null;

	const summary: P043A4ValidationSummary = {
		schemaVersion: 1,
		blockId: "P04.3-A.4",
		runId: params.runId,
		commitRef: params.commitRef,
		executedAt: new Date().toISOString(),
		dryRunOnly: !shouldRunUnits || Boolean(params.allowSimulatedExecution),
		budgetEnvelope: P043A4_FROZEN_BUDGET,
		preflight,
		resolverPreChecks,
		processesStarted,
		cumulativeConservativeGrossTokens,
		cumulativeConservativeNewTokens,
		cumulativeTurnEndEvents,
		cumulativeWallClockMs,
		additionalMonetarySpendUsd,
		billingChecks: {
			beforePilot: beforePilotBilling,
			afterPilot: afterPilotBilling,
			purchasedCreditsDelta:
				beforePilotBilling?.purchasedCredits !== null &&
				beforePilotBilling?.purchasedCredits !== undefined &&
				afterPilotBilling?.purchasedCredits !== null &&
				afterPilotBilling?.purchasedCredits !== undefined
					? round4(afterPilotBilling.purchasedCredits - beforePilotBilling.purchasedCredits)
					: null,
			monthlyCreditsDelta:
				beforePilotBilling?.monthlyCredits !== null &&
				beforePilotBilling?.monthlyCredits !== undefined &&
				afterPilotBilling?.monthlyCredits !== null &&
				afterPilotBilling?.monthlyCredits !== undefined
					? round4(afterPilotBilling.monthlyCredits - beforePilotBilling.monthlyCredits)
					: null,
			cumulative5hPpDelta: start5hRem !== null && end5hRem !== null ? round4(start5hRem - end5hRem) : null,
			cumulativeWeeklyPpDelta: startWkRem !== null && endWkRem !== null ? round4(startWkRem - endWkRem) : null,
		},
		unitResults,
		comparison: {
			stockS0,
			podaResolve,
			r0ArtifactUtilitySummary: `Stock approved=${stockS0.approvedMissionsCount}/${stockS0.executedUnits} vs RESOLVE approved=${podaResolve.approvedMissionsCount}/${podaResolve.executedUnits} (resolverErrors=${podaResolve.resolverErrorsCount}).`,
			chronologicalLeakageChecked,
			cannotCalibrateOrClaimUniversalSuperiority: true,
		},
		replayEvaluation,
		epistemicNote:
			"Three counterbalanced blocks (N=6 processes max) validate repaired structural resolution under frozen D0 tasks; insufficient to calibrate probabilities or prove universal economic superiority.",
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
	return summary;
}
