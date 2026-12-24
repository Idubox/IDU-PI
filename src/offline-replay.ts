import { existsSync, readFileSync } from "node:fs";
import {
	analyzeSubtractiveCandidates,
	computeEffectiveApiEquivalentUsd,
	computeOverheadBreakdown,
	createExperienceRecord,
	DEFAULT_ADVISOR_POLICY,
	evaluateRouting,
	readExperienceRecords,
	type AccountQuotaState,
	type AdvisorPolicy,
	type EconomicBreakdown,
	type ExperienceRecord,
	type GateViolation,
	type RouteCandidate,
	type RouteClass,
	type RoutingRecommendation,
	type SubtractiveProposal,
	type TaskSignals,
} from "./routing-advisor.js";
import { buildLocalReplayData } from "./poda/terminal/local-replay.js";

// ---------------------------------------------------------------------------
// 1. Epistemic & Dataset Separation Contracts
// ---------------------------------------------------------------------------

export type ReplayDatasetKind = "real_experimental" | "synthetic_fixture" | "local_records";

/**
 * Epistemic provenance of every replay cell:
 * - `observed`: directly measured in an executed run (T01/T02/T02b or imported run log)
 * - `estimated`: derived from a documented formula or synthetic fixture model (NOT an invoice)
 * - `unobserved_counterfactual`: a route chosen by the advisor that was NOT executed on that task
 * - `unknown`: no record tells what this strategy did
 */
export type EpistemicStatus = "observed" | "estimated" | "unobserved_counterfactual" | "unknown";

export type ReplayStrategyId = "fixed_direct" | "current_dispatch" | "advisor_4route";

export interface ReplayScenario {
	scenarioId: string;
	datasetKind: ReplayDatasetKind;
	title: string;
	task: TaskSignals;
	accounts: Record<string, AccountQuotaState>;
	candidates: RouteCandidate[];
	/** Candidate ID representing the `fixed_direct` baseline for this scenario. */
	fixedDirectCandidateId: string;
	/** Candidate ID representing `current_dispatch` (IDU-PI integrated) for this scenario. */
	currentDispatchCandidateId: string;
	/** Map of candidateId -> epistemic status (whether that route actually executed). */
	candidateEpistemicStatus: Record<string, EpistemicStatus>;
	/** Observed or modeled outcomes for each executed candidate (unobserved routes have no outcome). */
	outcomesByCandidateId: Record<
		string,
		{
			verifiedPass: boolean | null;
			defectsCount: number | null;
			reworkAttempts: number;
			blockedAttempts: number;
			blockingMs?: number | null;
		}
	>;
	/** Optional per-scenario policy override (e.g. failClosedOnUnknownQuota). */
	policy?: Partial<AdvisorPolicy>;
	/** Expected deterministic decision asserted by the replay tests. */
	expectedDecision?: {
		recommendedRoute: RouteClass;
		selectedCandidateId: string | null;
	};
	limitations: string[];
}

export interface ReplayCellResult {
	scenarioId: string;
	strategy: ReplayStrategyId;
	selectedRoute: RouteClass;
	selectedCandidateId: string | null;
	epistemicStatus: EpistemicStatus;
	verifiedCompletion: boolean | null;
	defectsCount: number | null;
	reworkAttempts: number;
	abstained: boolean;
	elapsedMs: number | null;
	blockingMs: number | null;
	meteredCostUsd: number | null;
	apiEquivalentUsd: number | null;
	quotaDeltaByAccount: Record<string, { window5hPp: number | null; windowWeeklyPp: number | null }>;
	/** Overhead breakdown kept separate, never double-counted. */
	reviewEffortUsdEq: number | null;
	coordinationUsdEq: number | null;
	preparationUsdEq: number | null;
	toolContextUsdEq: number | null;
	reworkCostUsdEq: number | null;
	retriesCostUsdEq: number | null;
	correctionsCostUsdEq: number | null;
	failureKind: "infrastructure" | "incomplete" | "quality" | null;
	/** Gate violations produced by this baseline/cell under the same policy. */
	limitsBroken: string[];
	/** Number of agent runs observed for this task (local replay; one task with rework is never two tasks). */
	agentRunCount?: number;
	unknownFields: string[];
	rationale: string;
}

export interface StrategySummary {
	strategy: ReplayStrategyId;
	sampleSize: number;
	scenarioCount: number;
	observedCount: number;
	estimatedCount: number;
	unobservedCounterfactualCount: number;
	unknownCount: number;
	/** Coverage aliases matching observed / simulated / unknown wording. */
	observedCoverage: number;
	simulatedCoverage: number;
	unknownCoverage: number;
	/** Count of distinct tasks with a verified PASS (rework never counts as a second completion). */
	distinctVerifiedCompletions: number;
	distinctVerifiedTasks: number;
	/** First-attempt success: verified pass with no rework. */
	firstAttemptSuccesses: number;
	/** Cells whose result is known, good or bad. */
	verifiedOutcomeCount: number;
	firstAttemptSuccessRate: number | null;
	defectsTotal: number | null;
	missingDefectsCount: number;
	reworkAttemptsTotal: number;
	retriesTotal: number;
	coordinationCostUsdKnown: number | null;
	missingCoordinationCount: number;
	reviewEffortUsdKnown: number | null;
	missingReviewEffortCount: number;
	abstentionsCount: number;
	/** Sum across non-null cells; accompanied by `missingElapsedCount` so unknowns are never hidden. */
	totalElapsedMsKnown: number | null;
	missingElapsedCount: number;
	totalBlockingMsKnown: number | null;
	missingBlockingCount: number;
	/** Real billed spend across non-null cells; `null` if no metered observations exist. */
	totalMeteredCostUsdKnown: number | null;
	missingMeteredCount: number;
	/** Reference API-equivalent sum across non-null cells (NEVER mixed with metered spend). */
	totalApiEquivalentUsdKnown: number | null;
	missingApiEquivalentCount: number;
	meteredCostPerVerifiedTaskUsd: number | null;
	apiEquivalentCostPerVerifiedTaskUsd: number | null;
	/** Per-account quota totals across non-null cells, keeping unknown accounts explicit. */
	quotaByAccount: Record<
		string,
		{
			window5hPpKnown: number | null;
			windowWeeklyPpKnown: number | null;
			missing5hCount: number;
			missingWeeklyCount: number;
		}
	>;
	failures: {
		infrastructure: number;
		incomplete: number;
		quality: number;
	};
	/** Cells where a baseline broke the same limits the advice had to respect. */
	limitsBrokenCount: number;
	limitsBrokenCodes: string[];
	missingDataSummary: string[];
}

export interface DatasetReplayBlock {
	datasetKind: ReplayDatasetKind;
	title: string;
	scenarioCount: number;
	noRecords?: boolean;
	summaries: Record<ReplayStrategyId, StrategySummary>;
	cells: ReplayCellResult[];
	recommendations: Record<string, RoutingRecommendation>;
	limitations: string[];
}

export interface OfflineReplayReport {
	generatedAt: string;
	policyVersion: string;
	budgetUsd: number | null;
	scientificDisclaimer: string;
	/** Experimental T01/T02/T02b historical evidence — NEVER pooled with synthetic fixtures. */
	experimentalBlock: DatasetReplayBlock | null;
	/** Synthetic policy verification fixtures — NEVER presented as real experimental savings. */
	syntheticBlock: DatasetReplayBlock | null;
	/** User's own PODA delegation records — NEVER part of `all` (keeps `all` reproducible). */
	localBlock: DatasetReplayBlock | null;
	/** Historical audited records imported (T01: 6, T02: 3, T02b: 1, plus optional external imports). */
	historicalRecordCounts: {
		t01: number;
		t02: number;
		t02b: number;
		externalImported: number;
	};
	/** Read-only subtractive ablation proposals extracted from observed experimental records. */
	subtractiveProposals: SubtractiveProposal[];
}

// ---------------------------------------------------------------------------
// 2. Audited Historical Experimental Records (T01, T02, T02b)
// ---------------------------------------------------------------------------

function emptyOverhead(overrides: Partial<EconomicBreakdown["overhead"]> = {}): EconomicBreakdown["overhead"] {
	return {
		startupMs: null,
		startupUsdEq: null,
		sessionSwitchUsdEq: null,
		cacheLossUsdEq: null,
		toolSurfaceUsdEq: null,
		classificationUsdEq: null,
		auditAndReviewUsdEq: null,
		expectedReworkUsdEq: null,
		coordinationIncludedInParentTelemetry: true,
		...overrides,
	};
}

/**
 * Reproduces the audited experimental runs from T01 (6 runs), T02 (3 runs), and
 * T02b (1 run) verbatim, preserving missing data (`null` / N/D) and explicit
 * methodological limitations without fabricating variance or causal claims.
 */
export function buildHistoricalExperimentalRecords(): ExperienceRecord[] {
	const t01Limitations = [
		"n=1 per configuration; no variance or statistical significance estimate.",
		"Arms 1-2 used Fast x2 tier; arms 3-6 used standard tier (not cross-harness causally comparable).",
		"External wall clock mixes agent work and operator mediation.",
		"Subscription-covered runs: meteredCostUsd is null (API-equivalent is reference only, not an invoice).",
	];

	const t02Limitations = [
		"n=1 per arm; Fast x2 multiplier applied across A, B, and C.",
		"Codex workspace-write + never sandbox denied child process spawn in Arm C (CreateProcessAsUserW failed: 5 / EPERM); 0 effective delegations across A, B, and C.",
		"Difference across A/B/C bundles prompt size, protocol prose, tool surface, variability, and sandbox failure; does not isolate a causal delegation effect.",
	];

	const t02bLimitations = [
		"Single operator-shell run outside Codex (validates local worker channel, not parent-coordinated delegation).",
		"OpenCode headless quota is unavailable (preserved as null, never 0).",
		"Provider retention/training guarantees were NOT verified; free route is ineligible for D1/D2 private data.",
		"Hypothetical Astra API-equivalent is NOT Muse's real price and is omitted from apiEquivalentUsd.",
	];

	return [
		// --- T01 (6 audited runs, commit 3c15fe5e51d3) ---
		createExperienceRecord({
			experienceId: "exp-t01-arm1-codex-stock",
			recordedAt: "2026-12-12T12:36:15.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "codex-subscription-fast",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "t01-lab",
			},
			capabilities: {
				enabledMcps: [],
				usedMcps: [],
				enabledSkills: [],
				usedSkills: [],
				enabledInstructions: ["~/.codex/AGENTS.md"],
				usedInstructions: ["~/.codex/AGENTS.md"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.69569,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: null, windowWeeklyPp: null } },
				latencyMs: 245_300,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm1-20261212-123210",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md", "T01-CORRECTIONS.md"],
				limitations: [...t01Limitations, "Quota delta unavailable reliably for Arm 1 (preserved as null)."],
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t01-arm2-codex-idupi",
			recordedAt: "2026-12-12T12:56:00.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "codex-subscription-fast",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "t01-lab",
			},
			capabilities: {
				enabledMcps: ["idu-pi"],
				usedMcps: ["idu-pi"],
				enabledSkills: ["idu-pi-parent-protocol"],
				usedSkills: ["idu-pi-parent-protocol"],
				enabledInstructions: ["~/.codex/AGENTS.md", "idu-pi-overlay"],
				usedInstructions: ["~/.codex/AGENTS.md", "idu-pi-overlay"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.531821,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 0 } },
				latencyMs: 139_400,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm2-20261212-125332",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md", "T01-CORRECTIONS.md", "T01-ARM2-CALL-BREAKDOWN.md"],
				limitations: [...t01Limitations, "Arm 2 had an initial session-log discrepancy resolved in operator audit; 0 delegations completed."],
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t01-arm3-opencode-stock",
			recordedAt: "2026-12-12T13:10:00.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "opencode",
				cliVersion: "2.5.1",
				model: "openai/gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai",
				effectiveEndpoint: "opencode-openai",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "certified",
				configHash: null,
				policyVersion: "t01-lab",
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
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.332442,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 2, windowWeeklyPp: 0 } },
				latencyMs: 73_700,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm3-opencode-stock",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md"],
				limitations: t01Limitations,
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t01-arm4-opencode-idupi-passive",
			recordedAt: "2026-12-12T13:20:00.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				harness: "opencode",
				cliVersion: "2.5.1",
				model: "openai/gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai",
				effectiveEndpoint: "opencode-openai",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "partial",
				configHash: null,
				policyVersion: "t01-lab",
			},
			capabilities: {
				// Enabled in arm 4, NEVER invoked (0 idu_* calls) — textbook subtractive signal
				enabledMcps: ["idu-pi"],
				usedMcps: [],
				enabledSkills: ["idu-pi-parent-protocol"],
				usedSkills: [],
				enabledInstructions: ["idu-pi-overlay"],
				usedInstructions: [],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.189334,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 1, windowWeeklyPp: 1 } },
				latencyMs: 41_500,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm4-opencode-idupi",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md", "GLOBAL-CHANGES-arm4.md"],
				limitations: [...t01Limitations, "Passive integration: idu-pi was connected but never invoked (0 idu_* calls)."],
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t01-arm5-gentleshell-stock",
			recordedAt: "2026-12-12T13:30:00.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "gentle-shell",
				cliVersion: "5.3.0",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "gentle-shell-codex",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "certified",
				configHash: null,
				policyVersion: "t01-lab",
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
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.506395,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 0 } },
				latencyMs: 64_500,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm5-gentleshell-stock",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md"],
				limitations: [...t01Limitations, "Native CodeGraph integrated tool was present in Arm 5 (absent in Arm 6)."],
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t01-arm6-gentleshell-idupi",
			recordedAt: "2026-12-12T13:45:00.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T01-reconcile", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				harness: "gentle-shell",
				cliVersion: "5.3.0",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "gentle-shell-codex",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "certified",
				configHash: null,
				policyVersion: "t01-lab",
			},
			capabilities: {
				enabledMcps: ["idu-pi"],
				usedMcps: ["idu-pi"],
				enabledSkills: ["idu-pi-parent-protocol"],
				usedSkills: ["idu-pi-parent-protocol"],
				enabledInstructions: ["idu-pi-overlay"],
				usedInstructions: ["idu-pi-overlay"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.579301,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 1 } },
				latencyMs: 79_400,
				overhead: emptyOverhead(),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "arm6-gentleshell-idupi",
				commitRef: "3c15fe5e51d3",
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: ["T01-REPORT.md", "T01-CORRECTIONS.md"],
				limitations: [...t01Limitations, "Lazy MCP startup race produced 3 discovery calls before idu-pi connected."],
			},
		}),

		// --- T02 Fast (3 audited runs, commit e009998f1adb) ---
		createExperienceRecord({
			experienceId: "exp-t02-armA-codex-stock",
			recordedAt: "2026-12-12T17:28:18.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T02-contracts-4mod", taskClass: "multi_module", dataClass: "D0", divisible: true, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "codex-subscription-fast",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "t02-fast",
			},
			capabilities: {
				enabledMcps: [],
				usedMcps: [],
				enabledSkills: [],
				usedSkills: [],
				enabledInstructions: ["~/.codex/AGENTS.md"],
				usedInstructions: ["~/.codex/AGENTS.md"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.385162,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 0 } },
				latencyMs: 37_100,
				overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "T02F-A-20261212-172818",
				commitRef: "e009998f1adb",
				diffLinesAdded: 77,
				diffLinesRemoved: 11,
				evidenceRefs: ["Codex Stock.md", "T02-DESIGN.md"],
				limitations: t02Limitations,
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t02-armB-codex-idupi-direct",
			recordedAt: "2026-12-12T17:37:49.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T02-contracts-4mod", taskClass: "multi_module", dataClass: "D0", divisible: true, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "codex-subscription-fast",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "t02-fast",
			},
			capabilities: {
				enabledMcps: ["idu-pi"],
				usedMcps: ["idu-pi"],
				enabledSkills: ["idu-pi-parent-protocol"],
				usedSkills: ["idu-pi-parent-protocol"],
				enabledInstructions: ["~/.codex/AGENTS.md", "idu-pi-direct-policy"],
				usedInstructions: ["~/.codex/AGENTS.md", "idu-pi-direct-policy"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 0.629238,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 1 } },
				latencyMs: 47_200,
				overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "T02F-B-20261212-173749",
				commitRef: "e009998f1adb",
				diffLinesAdded: 77,
				diffLinesRemoved: 11,
				evidenceRefs: ["Codex Stock.md", "T02-DESIGN.md"],
				limitations: t02Limitations,
			},
		}),
		createExperienceRecord({
			experienceId: "exp-t02-armC-codex-idupi-optional",
			recordedAt: "2026-12-12T17:45:20.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T02-contracts-4mod", taskClass: "multi_module", dataClass: "D0", divisible: true, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-codex",
				effectiveEndpoint: "codex-subscription-fast",
				effectiveAccount: "codex-primary",
				capsuleIsolation: "stock_with_residuals",
				configHash: null,
				policyVersion: "t02-fast",
			},
			capabilities: {
				// Delegation policy & fleet instructions were enabled, 0 delegations completed (subtractive candidate!)
				enabledMcps: ["idu-pi"],
				usedMcps: ["idu-pi"],
				enabledSkills: ["idu-pi-parent-protocol", "delegation-slot-policy"],
				usedSkills: ["idu-pi-parent-protocol"],
				enabledInstructions: ["~/.codex/AGENTS.md", "delegation-slot-policy"],
				usedInstructions: ["~/.codex/AGENTS.md"],
				optionalAuditorsEnabled: [],
				optionalAuditorsUsed: [],
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: null,
				apiEquivalentUsd: 1.053014,
				quotaDeltaByAccount: { "codex-primary": { window5hPp: 4, windowWeeklyPp: 0 } },
				latencyMs: 59_400,
				overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 1,
				failureClass: "SANDBOX_SPAWN_DENIED",
			},
			evidence: {
				runId: "T02F-C-20261212-174520",
				commitRef: "e009998f1adb",
				diffLinesAdded: 83,
				diffLinesRemoved: 10,
				evidenceRefs: ["Codex Stock.md", "T02-DESIGN.md", "T02b-T03-PROPOSAL.md"],
				limitations: [...t02Limitations, "Autonomous python unittest blocked by Windows sandbox EPERM; verified externally."],
			},
		}),

		// --- T02b (1 audited operator-shell worker run, commit e009998f1adb) ---
		createExperienceRecord({
			experienceId: "exp-t02b-work3-free-shell",
			recordedAt: "2026-12-12T18:08:36.000Z",
			sourceKind: "observed_experiment",
			task: { taskId: "T02-contracts-4mod", taskClass: "multi_module", dataClass: "D0", divisible: true, requiresWrite: true },
			configuration: {
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				harness: "opencode",
				cliVersion: "2.5.1",
				model: "opencode-go/muse-ember-1.1-free",
				billingKind: "free",
				effectiveProvider: "opencode-go",
				effectiveEndpoint: "opencode-go-free",
				effectiveAccount: "opencode-default",
				capsuleIsolation: "partial",
				configHash: null,
				policyVersion: "t02b-shell-validation",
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
				mandatoryControls: ["external_hidden_grader"],
			},
			consumption: {
				meteredCostUsd: 0,
				// Muse's API price is unknown; NEVER substitute Astra's hypothetical equivalent here!
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {
					"opencode-default": { window5hPp: null, windowWeeklyPp: null },
					"codex-primary": { window5hPp: 0, windowWeeklyPp: 0 },
				},
				latencyMs: 105_000,
				overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: false }),
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 1,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "T02b-W3-20261212-180836",
				commitRef: "e009998f1adb",
				diffLinesAdded: 150,
				diffLinesRemoved: 6,
				evidenceRefs: ["T02b-CLOSURE.md", "IDU-20261212210917-work-3-y1is"],
				limitations: t02bLimitations,
			},
		}),
	];
}

// ---------------------------------------------------------------------------
// 3. Replay Scenarios: Real Experimental vs. Synthetic Policy Fixtures
// ---------------------------------------------------------------------------

/**
 * Builds replay scenarios strictly from the real experimental evidence (T01, T02, T02b).
 * Any route the advisor picks that was NOT actually executed in that experiment is
 * explicitly tagged `unobserved_counterfactual` — never presented as proven savings.
 */
export function buildExperimentalReplayScenarios(): ReplayScenario[] {
	const t01Scenario: ReplayScenario = {
		scenarioId: "EXP-T01-reconcile",
		datasetKind: "real_experimental",
		title: "T01 synthetic reconciliation (reconcile(), commit 3c15fe5e51d3)",
		task: {
			taskId: "T01-reconcile",
			description: "Implement reconcile() in src/ledger.py matching docstring contract (D0 synthetic).",
			taskClass: "small_edit",
			dataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 30,
		},
		accounts: {
			"codex-primary": {
				accountKey: "codex-primary",
				remaining5hPct: 98,
				remainingWeeklyPct: 95,
				capturedAt: "2026-12-12T12:30:00.000Z",
				stale: false,
			},
		},
		fixedDirectCandidateId: "t01-codex-stock",
		currentDispatchCandidateId: "t01-gentleshell-idupi",
		candidateEpistemicStatus: {
			"t01-codex-stock": "observed",
			"t01-opencode-stock": "observed",
			"t01-gentleshell-idupi": "observed",
		},
		outcomesByCandidateId: {
			"t01-codex-stock": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"t01-opencode-stock": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"t01-gentleshell-idupi": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
		},
		candidates: [
			{
				candidateId: "t01-codex-stock",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "Codex Stock (Fast x2, observed Arm 1)",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai-codex",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "codex-subscription-fast",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.69569,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: null, windowWeeklyPp: null } },
					latencyMs: 245_300,
					overhead: emptyOverhead(),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: "t01-opencode-stock",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "OpenCode Stock (standard, observed Arm 3)",
				harness: "opencode",
				model: "openai/gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "opencode-openai",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.332442,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: 2, windowWeeklyPp: 0 } },
					latencyMs: 73_700,
					overhead: emptyOverhead(),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: "t01-gentleshell-idupi",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				label: "Gentle Shell + IDU-PI (standard, observed Arm 6)",
				harness: "gentle-shell",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai-codex",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "gentle-shell-codex",
					noFallbackToUnapproved: true,
				},
				tools: [
					{
						name: "idu-pi",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: "stdio://idu-pi",
					},
				],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.579301,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 1 } },
					latencyMs: 79_400,
					overhead: emptyOverhead(),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
		],
		limitations: [
			"n=1 per arm; Fast x2 (Arm 1) vs standard (Arms 3/6) cannot be treated as a controlled causal comparison.",
			"Arm 1 quota delta is null (N/D); metered spend is null across all subscription arms.",
		],
	};

	const t02Scenario: ReplayScenario = {
		scenarioId: "EXP-T02-contracts-4mod",
		datasetKind: "real_experimental",
		title: "T02 Fast 4-module contracts (B1-B4, commit e009998f1adb) + T02b channel validation",
		task: {
			taskId: "T02-contracts-4mod",
			description: "Implement 4 Python contract modules (reconcile, formatting, validation, cli) on D0 synthetic repo.",
			taskClass: "multi_module",
			dataClass: "D0",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 90,
		},
		accounts: {
			"codex-primary": {
				accountKey: "codex-primary",
				remaining5hPct: 98,
				remainingWeeklyPct: 95,
				capturedAt: "2026-12-12T17:28:18.000Z",
				stale: false,
			},
			"opencode-default": {
				accountKey: "opencode-default",
				remaining5hPct: null,
				remainingWeeklyPct: null,
				capturedAt: null,
				stale: false,
			},
		},
		fixedDirectCandidateId: "t02-armA-codex-stock",
		currentDispatchCandidateId: "t02-armC-codex-idupi-optional",
		candidateEpistemicStatus: {
			"t02-armA-codex-stock": "observed",
			"t02-armB-codex-idupi-direct": "observed",
			"t02-armC-codex-idupi-optional": "observed",
			// T02b ran from operator shell, NOT parent-coordinated delegation inside Codex:
			// treating it as a full parent-coordinated R2 route is an unobserved counterfactual!
			"t02b-work3-free-delegated-counterfactual": "unobserved_counterfactual",
		},
		outcomesByCandidateId: {
			"t02-armA-codex-stock": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"t02-armB-codex-idupi-direct": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"t02-armC-codex-idupi-optional": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 1 },
		},
		candidates: [
			{
				candidateId: "t02-armA-codex-stock",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "T02 Arm A: Codex Stock (Fast x2, observed)",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai-codex",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "codex-subscription-fast",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.385162,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 0 } },
					latencyMs: 37_100,
					overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: "t02-armB-codex-idupi-direct",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				label: "T02 Arm B: Codex + IDU-PI Direct (Fast x2, observed)",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai-codex",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "codex-subscription-fast",
					noFallbackToUnapproved: true,
				},
				tools: [
					{
						name: "idu-pi",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: "stdio://idu-pi",
					},
				],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.629238,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: 3, windowWeeklyPp: 1 } },
					latencyMs: 47_200,
					overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: "t02-armC-codex-idupi-optional",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				label: "T02 Arm C: Codex + IDU-PI Optional Delegation (Fast x2, observed, 0 deleg)",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "bounded",
					policyVerified: true,
					effectiveProvider: "openai-codex",
					effectiveAccount: "codex-primary",
					effectiveEndpoint: "codex-subscription-fast",
					noFallbackToUnapproved: true,
				},
				tools: [
					{
						name: "idu-pi",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: "stdio://idu-pi",
					},
				],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 1.053014,
					quotaDeltaByAccount: { "codex-primary": { window5hPp: 4, windowWeeklyPp: 0 } },
					latencyMs: 59_400,
					overhead: emptyOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: "t02b-work3-free-delegated-counterfactual",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "T02b work-3 free + external verification (D0 only; parent coordination unmeasured)",
				harness: "opencode",
				model: "opencode-go/muse-ember-1.1-free",
				billingKind: "free",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "unknown",
					retention: "unknown",
					// D0 synthetic terms reviewed for T02b synthetic repo only; NEVER valid for D1/D2
					policyVerified: true,
					effectiveProvider: "opencode-go",
					effectiveAccount: "opencode-default",
					effectiveEndpoint: "opencode-go-free",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: null,
					quotaDeltaByAccount: {
						"opencode-default": { window5hPp: null, windowWeeklyPp: null },
						"codex-primary": { window5hPp: 0, windowWeeklyPp: 0 },
					},
					latencyMs: 105_000,
					overhead: emptyOverhead({
						auditAndReviewUsdEq: 0.08,
						coordinationIncludedInParentTelemetry: false,
					}),
				},
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
		],
		limitations: [
			"n=1 per arm; T02b ran from an operator shell (no parent coordination cost measured), so R2 is marked unobserved_counterfactual.",
			"OpenCode quota is null (headless unavailable); T02b privacy/retention is unknown (D0 synthetic only).",
		],
	};

	return [t01Scenario, t02Scenario];
}

const SYNTH_BASE_CANDIDATE: RouteCandidate = {
	candidateId: "synth-base",
	routeClass: "R1_SINGLE_EXECUTOR",
	mechanism: "new_stock_session",
	label: "Synthetic base candidate",
	harness: "codex",
	model: "gpt-synthetic",
	billingKind: "subscription",
	permissions: "workspace",
	capsuleIsolation: "certified",
	privacy: {
		egress: "remote_endpoint",
		training: "deny",
		retention: "zero",
		policyVerified: true,
		effectiveProvider: "openai",
		effectiveAccount: "parent-premium",
		effectiveEndpoint: "https://api.openai.com/zdr",
		noFallbackToUnapproved: true,
	},
	tools: [],
	activeControls: ["independent_verifier"],
	economics: {
		meteredCostUsd: null,
		apiEquivalentUsd: 0.3,
		quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
		latencyMs: 20_000,
		overhead: emptyOverhead(),
	},
	quality: {
		sampleSize: 10,
		verifiedPasses: 10,
		verifiedFailures: 0,
		reworkRate: 0,
		meanDefects: 0,
		fromSyntheticFixtures: true,
	},
};

/** The invented scenarios know every overhead: one that is not named costs nothing. In a real record it would be unknown. */
function knownOverhead(overrides: Partial<EconomicBreakdown["overhead"]> = {}): EconomicBreakdown["overhead"] {
	const named = Object.fromEntries(Object.entries(emptyOverhead(overrides)).map(([key, value]) => [key, value === null && key !== "startupMs" ? 0 : value]));
	return { ...emptyOverhead(), ...named };
}

function synthCandidate(
	overrides: Partial<Omit<RouteCandidate, "privacy" | "economics" | "quality">> & {
		candidateId: string;
		label: string;
		privacy?: Partial<RouteCandidate["privacy"]>;
		economics?: Partial<RouteCandidate["economics"]>;
		quality?: Partial<RouteCandidate["quality"]>;
	},
): RouteCandidate {
	const { privacy, economics, quality, ...rest } = overrides;
	const base = SYNTH_BASE_CANDIDATE;
	return {
		...base,
		...rest,
		privacy: { ...base.privacy, ...(privacy ?? {}) },
		economics: {
			...base.economics,
			...(economics ?? {}),
			overhead: economics?.overhead ?? knownOverhead(),
		},
		quality: { ...base.quality, ...(quality ?? {}) },
	};
}

/**
 * Separate synthetic fixtures validating all issue #795 & PODA policy behaviors:
 * - S1: R0 direct local tool beats LLM delegation & direct parent on read-only lookup (D1)
 * - S2: R1 direct stock parent beats R2 when review overhead dominates small edit (D1)
 * - S3: R2 with paid low-cost ZDR API worker protects scarce parent quota on private D1 multi-module task (free worker denied!)
 * - S4: High rework / failed review reverses recommendation away from unreliable worker back to R1
 * - S5: Exhausted quota + D2 unapproved remote triggers R3_ABSTAIN with explicit reasons
 * - S6: Effective account exhausted without a declared quota delta -> denied
 * - S7: Unavailable route -> denied before ordering
 * - S8: Missing required resource -> denied before ordering
 * - S9: Unknown reserve under mandatory fail-closed -> abstains
 * - S10: Parent redoing the work reverses delegate back to direct
 * - S11: Free route with unknown API equivalent is not favoured by default
 * - S12: Every route exhausted -> abstains
 * - S13: Small lookup with same quality -> direct
 * - S14: Larger job where delegating protects parent reserve and passes verification -> delegate
 */
export function buildSyntheticFixtureScenarios(): ReplayScenario[] {
	const s1LookupR0: ReplayScenario = {
		scenarioId: "SYN-01-lookup-r0-direct-tool",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Read-only structural lookup (D1) -> R0 direct local CodeGraph tool",
		expectedDecision: { recommendedRoute: "R0_DIRECT_TOOL", selectedCandidateId: "syn1-r0-codegraph-local" },
		task: {
			taskId: "SYN-01",
			description: "Find all callers of buildWorkerArgs in src/ (D1 internal repo).",
			taskClass: "lookup",
			dataClass: "D1",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			estimatedScopeLines: 0,
		},
		accounts: {
			"parent-premium": {
				accountKey: "parent-premium",
				remaining5hPct: 45,
				remainingWeeklyPct: 50,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
			},
		},
		fixedDirectCandidateId: "syn1-r1-parent",
		currentDispatchCandidateId: "syn1-r2-explore",
		candidateEpistemicStatus: {
			"syn1-r0-codegraph-local": "estimated",
			"syn1-r1-parent": "estimated",
			"syn1-r2-explore": "estimated",
		},
		outcomesByCandidateId: {
			"syn1-r0-codegraph-local": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"syn1-r1-parent": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"syn1-r2-explore": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
		},
		candidates: [
			{
				candidateId: "syn1-r0-codegraph-local",
				routeClass: "R0_DIRECT_TOOL",
				mechanism: "local_cli",
				label: "R0: Local CodeGraph CLI (0 LLM tokens, local_only)",
				harness: null,
				model: null,
				billingKind: "none",
				permissions: "read-only",
				capsuleIsolation: "not_applicable",
				privacy: {
					egress: "local_only",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "local",
					effectiveAccount: null,
					effectiveEndpoint: "local://codegraph",
					noFallbackToUnapproved: true,
				},
				tools: [
					{
						name: "codegraph-cli",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: "local://codegraph",
					},
				],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					quotaDeltaByAccount: {},
					latencyMs: 350,
					overhead: knownOverhead({ startupMs: 120, coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn1-r1-parent",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "existing_session",
				label: "R1: Direct parent lookup",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "read-only",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "openai",
					effectiveAccount: "parent-premium",
					effectiveEndpoint: "https://api.openai.com/zdr",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.14,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 8_000,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn1-r2-explore",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Delegate explore worker + parent review",
				harness: "opencode",
				model: "low-cost-zdr-flash",
				billingKind: "low_cost_api",
				permissions: "read-only",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "approved-zdr-api",
					effectiveAccount: "api-budget-1",
					effectiveEndpoint: "https://api.approved.example/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0.015,
					apiEquivalentUsd: 0.015,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 28_000,
					overhead: knownOverhead({
						startupUsdEq: 0.01,
						auditAndReviewUsdEq: 0.18,
						coordinationIncludedInParentTelemetry: false,
					}),
				},
				quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
		],
		limitations: ["Synthetic fixture for policy verification; not a real model measurement."],
	};

	const s2SmallEditDirectWins: ReplayScenario = {
		scenarioId: "SYN-02-small-edit-review-overhead",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Small edit (D1) where review overhead dominates -> R1 direct stock",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn2-r1-direct-stock" },
		task: {
			taskId: "SYN-02",
			description: "Rename one error message and update its unit test (D1 internal).",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 8,
		},
		accounts: {
			"parent-premium": {
				accountKey: "parent-premium",
				remaining5hPct: 70,
				remainingWeeklyPct: 80,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
			},
		},
		fixedDirectCandidateId: "syn2-r1-direct-stock",
		currentDispatchCandidateId: "syn2-r2-delegate-review",
		candidateEpistemicStatus: {
			"syn2-r1-direct-stock": "estimated",
			"syn2-r2-delegate-review": "estimated",
		},
		outcomesByCandidateId: {
			"syn2-r1-direct-stock": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"syn2-r2-delegate-review": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
		},
		candidates: [
			{
				candidateId: "syn2-r1-direct-stock",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "R1: Direct stock executor",
				harness: "claude",
				model: "claude-sonnet",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "anthropic-commercial",
					effectiveAccount: "parent-premium",
					effectiveEndpoint: "https://api.anthropic.com/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.12,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 14_000,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn2-r2-delegate-review",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Delegate to low-cost ZDR API + parent review",
				harness: "opencode",
				model: "low-cost-zdr-coder",
				billingKind: "low_cost_api",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "approved-zdr-api",
					effectiveAccount: "api-budget-1",
					effectiveEndpoint: "https://api.approved.example/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0.02,
					apiEquivalentUsd: 0.02,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 36_000,
					overhead: knownOverhead({
						startupUsdEq: 0.015,
						auditAndReviewUsdEq: 0.22,
						coordinationIncludedInParentTelemetry: false,
					}),
				},
				quality: { sampleSize: 12, verifiedPasses: 11, verifiedFailures: 1, reworkRate: 0.08, meanDefects: 0.08, fromSyntheticFixtures: true },
			},
		],
		limitations: ["Synthetic fixture for policy verification; not a real model measurement."],
	};

	const s3PrivateZdrDelegation: ReplayScenario = {
		scenarioId: "SYN-03-private-zdr-protects-quota",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Multi-module private task (D1, scarce parent quota) -> R2 paid low-cost ZDR API (free denied)",
		expectedDecision: { recommendedRoute: "R2_COMPOSITE_DELEGATE", selectedCandidateId: "syn3-r2-paid-lowcost-zdr" },
		task: {
			taskId: "SYN-03",
			description: "Implement 4 independent internal adapters with tests (D1 confidential).",
			taskClass: "multi_module",
			dataClass: "D1",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 240,
		},
		accounts: {
			"parent-premium": {
				accountKey: "parent-premium",
				remaining5hPct: 24,
				remainingWeeklyPct: 30,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
				reserve5hPct: 20,
				reserveWeeklyPct: 25,
			},
		},
		fixedDirectCandidateId: "syn3-r1-parent-heavy",
		currentDispatchCandidateId: "syn3-r2-free-unverified",
		candidateEpistemicStatus: {
			"syn3-r1-parent-heavy": "estimated",
			"syn3-r2-free-unverified": "estimated",
			"syn3-r2-paid-lowcost-zdr": "estimated",
		},
		outcomesByCandidateId: {
			"syn3-r1-parent-heavy": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"syn3-r2-free-unverified": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 },
			"syn3-r2-paid-lowcost-zdr": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
		},
		candidates: [
			{
				candidateId: "syn3-r1-parent-heavy",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "R1: Parent premium direct (would breach 20% 5h reserve)",
				harness: "codex",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "openai",
					effectiveAccount: "parent-premium",
					effectiveEndpoint: "https://api.openai.com/zdr",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.95,
					// 24% - 6pp = 18% < 20% reserve -> blocked by reserve gate!
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 6, windowWeeklyPp: 2 } },
					latencyMs: 90_000,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn3-r2-free-unverified",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Free worker (unverified retention/training -> DENIED on D1)",
				harness: "opencode",
				model: "free-unverified-model",
				billingKind: "free",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "unknown",
					retention: "unknown",
					policyVerified: false,
					effectiveProvider: "free-tier",
					effectiveAccount: "free-acct",
					effectiveEndpoint: "https://free.example/v1",
					noFallbackToUnapproved: false,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: null,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 110_000,
					overhead: knownOverhead({ auditAndReviewUsdEq: 0.12, coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 10, verifiedPasses: 9, verifiedFailures: 1, reworkRate: 0.1, meanDefects: 0.1, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn3-r2-paid-lowcost-zdr",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Paid low-cost ZDR API worker ($0.045) + independent verification",
				harness: "opencode",
				model: "mistral-codestral-zdr",
				billingKind: "low_cost_api",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "mistral-api",
					effectiveAccount: "org-zdr-1",
					effectiveEndpoint: "https://api.mistral.ai/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0.045,
					apiEquivalentUsd: 0.045,
					// 24% - 1pp = 23% >= 20% reserve! Protects parent reserve cleanly!
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 72_000,
					overhead: knownOverhead({
						startupUsdEq: 0.01,
						auditAndReviewUsdEq: 0.12,
						coordinationIncludedInParentTelemetry: false,
					}),
				},
				quality: { sampleSize: 20, verifiedPasses: 19, verifiedFailures: 1, reworkRate: 0.05, meanDefects: 0.05, fromSyntheticFixtures: true },
			},
		],
		limitations: ["Synthetic fixture for policy verification; not a real model measurement."],
	};

	const s4ReworkReversal: ReplayScenario = {
		scenarioId: "SYN-04-rework-reverses-delegation",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Unreliable cheap worker with high rework -> reverses back to R1 direct",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn4-r1-direct-strong" },
		task: {
			taskId: "SYN-04",
			description: "Refactor stateful lock reclaimer with strict race invariants (D1).",
			taskClass: "architecture",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 120,
		},
		accounts: {
			"parent-premium": {
				accountKey: "parent-premium",
				remaining5hPct: 80,
				remainingWeeklyPct: 85,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
			},
		},
		fixedDirectCandidateId: "syn4-r1-direct-strong",
		currentDispatchCandidateId: "syn4-r2-flaky-worker",
		candidateEpistemicStatus: {
			"syn4-r1-direct-strong": "estimated",
			"syn4-r2-flaky-worker": "estimated",
		},
		outcomesByCandidateId: {
			"syn4-r1-direct-strong": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 },
			"syn4-r2-flaky-worker": { verifiedPass: false, defectsCount: 2, reworkAttempts: 1, blockedAttempts: 0 },
		},
		candidates: [
			{
				candidateId: "syn4-r1-direct-strong",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "R1: Strong direct stock executor",
				harness: "claude",
				model: "claude-opus",
				billingKind: "subscription",
				permissions: "workspace",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "anthropic-commercial",
					effectiveAccount: "parent-premium",
					effectiveEndpoint: "https://api.anthropic.com/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.48,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 3, windowWeeklyPp: 1 } },
					latencyMs: 55_000,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, reworkRate: 0.067, meanDefects: 0.07, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn4-r2-flaky-worker",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Cheap ZDR worker with 50% rework rate (fails quality bar & adds redo cost)",
				harness: "opencode",
				model: "cheap-zdr-mini",
				billingKind: "low_cost_api",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "approved-zdr-api",
					effectiveAccount: "api-budget-1",
					effectiveEndpoint: "https://api.approved.example/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0.03,
					apiEquivalentUsd: 0.03,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 3, windowWeeklyPp: 1 } },
					latencyMs: 140_000,
					overhead: knownOverhead({
						auditAndReviewUsdEq: 0.2,
						expectedReworkUsdEq: 0.48,
						coordinationIncludedInParentTelemetry: false,
					}),
				},
				quality: { sampleSize: 10, verifiedPasses: 5, verifiedFailures: 5, reworkRate: 0.5, meanDefects: 1.4, fromSyntheticFixtures: true },
			},
		],
		limitations: ["Synthetic fixture verifying that failed reviews & rework reverse delegation recommendations."],
	};

	const s5AbstainHardGate: ReplayScenario = {
		scenarioId: "SYN-05-abstain-hard-limits",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] D2 restricted data + exhausted parent quota -> R3_ABSTAIN",
		expectedDecision: { recommendedRoute: "R3_ABSTAIN", selectedCandidateId: null },
		task: {
			taskId: "SYN-05",
			description: "Audit restricted customer billing encryption flow (D2 sensitive).",
			taskClass: "architecture",
			dataClass: "D2",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			estimatedScopeLines: 0,
		},
		accounts: {
			"parent-premium": {
				accountKey: "parent-premium",
				remaining5hPct: 8,
				remainingWeeklyPct: 12,
				capturedAt: "2026-12-13T00:00:00.000Z",
				stale: false,
				reserve5hPct: 20,
				reserveWeeklyPct: 25,
			},
		},
		fixedDirectCandidateId: "syn5-r1-exhausted",
		currentDispatchCandidateId: "syn5-r0-remote-unverified-tool",
		candidateEpistemicStatus: {
			"syn5-r0-remote-unverified-tool": "estimated",
			"syn5-r1-exhausted": "estimated",
		},
		outcomesByCandidateId: {
			"syn5-r0-remote-unverified-tool": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 },
			"syn5-r1-exhausted": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 },
		},
		candidates: [
			{
				candidateId: "syn5-r0-remote-unverified-tool",
				routeClass: "R0_DIRECT_TOOL",
				mechanism: "remote_mcp",
				label: "R0: Remote lookup tool without ZDR/D2 auth (must fail-closed even without LLM!)",
				harness: null,
				model: null,
				billingKind: "none",
				permissions: "read-only",
				capsuleIsolation: "not_applicable",
				privacy: {
					egress: "remote_endpoint",
					training: "unknown",
					retention: "unknown",
					policyVerified: false,
					effectiveProvider: "third-party-mcp",
					effectiveAccount: null,
					effectiveEndpoint: "https://mcp.unverified.example",
					noFallbackToUnapproved: false,
					explicitRemoteAuthorization: false,
				},
				tools: [
					{
						name: "remote-search-mcp",
						egress: "remote_endpoint",
						training: "unknown",
						retention: "unknown",
						policyVerified: false,
						effectiveEndpoint: "https://mcp.unverified.example",
					},
				],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					quotaDeltaByAccount: {},
					latencyMs: 500,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
			{
				candidateId: "syn5-r1-exhausted",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "R1: Authorized D2 remote parent (exhausted below 20%/25% reserve)",
				harness: "claude",
				model: "claude-opus",
				billingKind: "subscription",
				permissions: "read-only",
				capsuleIsolation: "stock_with_residuals",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "anthropic-commercial",
					effectiveAccount: "parent-premium",
					effectiveEndpoint: "https://api.anthropic.com/v1",
					noFallbackToUnapproved: true,
					explicitRemoteAuthorization: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: null,
					apiEquivalentUsd: 0.3,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 2, windowWeeklyPp: 1 } },
					latencyMs: 20_000,
					overhead: knownOverhead({ coordinationIncludedInParentTelemetry: true }),
				},
				quality: { sampleSize: 10, verifiedPasses: 10, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			},
		],
		limitations: ["Synthetic fixture verifying fail-closed R3_ABSTAIN on both R0 remote tools and exhausted accounts."],
	};

	const okOutcome = { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0 };

	const s6EffectiveAccountExhausted: ReplayScenario = {
		scenarioId: "SYN-06-account-exhausted-without-declared-delta",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Effective account exhausted without declared quota delta -> parent route denied, delegate chosen",
		expectedDecision: { recommendedRoute: "R2_COMPOSITE_DELEGATE", selectedCandidateId: "syn6-r2-paid-delegate" },
		task: {
			taskId: "SYN-06",
			description: "Synthetic D1 edit; parent account exhausted without quotaDeltaByAccount entry.",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 0, remainingWeeklyPct: 50, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn6-r1-parent-no-delta",
		currentDispatchCandidateId: "syn6-r1-parent-no-delta",
		candidateEpistemicStatus: { "syn6-r1-parent-no-delta": "estimated", "syn6-r2-paid-delegate": "estimated" },
		outcomesByCandidateId: { "syn6-r1-parent-no-delta": okOutcome, "syn6-r2-paid-delegate": okOutcome },
		candidates: [
			synthCandidate({
				candidateId: "syn6-r1-parent-no-delta",
				label: "R1: Parent subscription (no declared quota delta, effectiveAccount exhausted)",
				economics: { apiEquivalentUsd: 0.2, quotaDeltaByAccount: {}, latencyMs: 10_000 },
			}),
			synthCandidate({
				candidateId: "syn6-r2-paid-delegate",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Paid low-cost ZDR delegate on separate API account",
				billingKind: "low_cost_api",
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: {
					meteredCostUsd: 0.04,
					apiEquivalentUsd: 0.04,
					quotaDeltaByAccount: {},
					latencyMs: 30_000,
					overhead: knownOverhead({ auditAndReviewUsdEq: 0.1, coordinationIncludedInParentTelemetry: false }),
				},
			}),
		],
		limitations: ["Synthetic fixture: tests privacy.effectiveAccount quota check without declared delta."],
	};

	const s7RouteUnavailable: ReplayScenario = {
		scenarioId: "SYN-07-route-unavailable",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Cheapest route unavailable now -> denied before ordering",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn7-r1-available" },
		task: {
			taskId: "SYN-07",
			description: "Synthetic D1 edit with an unavailable delegate route.",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 60, remainingWeeklyPct: 70, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn7-r1-available",
		currentDispatchCandidateId: "syn7-r2-unavailable",
		candidateEpistemicStatus: { "syn7-r2-unavailable": "estimated", "syn7-r1-available": "estimated" },
		outcomesByCandidateId: { "syn7-r2-unavailable": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 }, "syn7-r1-available": okOutcome },
		candidates: [
			synthCandidate({
				candidateId: "syn7-r2-unavailable",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Cheap delegate (not available now)",
				billingKind: "low_cost_api",
				available: false,
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: { meteredCostUsd: 0.01, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 5_000 },
			}),
			synthCandidate({
				candidateId: "syn7-r1-available",
				label: "R1: Available parent route",
				available: true,
				economics: { apiEquivalentUsd: 0.2, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 10_000 },
			}),
		],
		limitations: ["Synthetic fixture: tests ROUTE_UNAVAILABLE gate before ordering."],
	};

	const s8RequiredResourceMissing: ReplayScenario = {
		scenarioId: "SYN-08-required-resource-missing",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Route lacking required resource -> CAPABILITY_MISSING_RESOURCE before ordering",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn8-r1-all-resources" },
		task: {
			taskId: "SYN-08",
			description: "Synthetic D1 task requiring browser and git resources.",
			taskClass: "multi_module",
			dataClass: "D1",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			requiredResources: ["git", "browser"],
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 60, remainingWeeklyPct: 70, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn8-r2-missing-browser",
		currentDispatchCandidateId: "syn8-r1-all-resources",
		candidateEpistemicStatus: { "syn8-r2-missing-browser": "estimated", "syn8-r1-all-resources": "estimated" },
		outcomesByCandidateId: { "syn8-r2-missing-browser": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 }, "syn8-r1-all-resources": okOutcome },
		candidates: [
			synthCandidate({
				candidateId: "syn8-r2-missing-browser",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Cheap delegate with git only",
				billingKind: "low_cost_api",
				available: true,
				resources: ["git"],
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: { meteredCostUsd: 0.02, apiEquivalentUsd: 0.02, quotaDeltaByAccount: {}, latencyMs: 10_000 },
			}),
			synthCandidate({
				candidateId: "syn8-r1-all-resources",
				label: "R1: Parent route with git and browser",
				available: true,
				resources: ["git", "browser"],
				economics: { apiEquivalentUsd: 0.25, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 15_000 },
			}),
		],
		limitations: ["Synthetic fixture: tests CAPABILITY_MISSING_RESOURCE gate before ordering."],
	};

	const s9UnknownReserveMandatory: ReplayScenario = {
		scenarioId: "SYN-09-unknown-reserve-mandatory-abstains",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Weekly quota reading unknown with failClosedOnUnknownQuota -> abstains",
		expectedDecision: { recommendedRoute: "R3_ABSTAIN", selectedCandidateId: null },
		task: {
			taskId: "SYN-09",
			description: "Synthetic D1 edit with unknown weekly reserve and mandatory fail-closed policy.",
			taskClass: "small_edit",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		policy: { failClosedOnUnknownQuota: true },
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 60, remainingWeeklyPct: null, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn9-r1-unknown-week",
		currentDispatchCandidateId: "syn9-r1-unknown-week",
		candidateEpistemicStatus: { "syn9-r1-unknown-week": "estimated" },
		outcomesByCandidateId: { "syn9-r1-unknown-week": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 } },
		candidates: [
			synthCandidate({
				candidateId: "syn9-r1-unknown-week",
				label: "R1: Subscription route with unknown weekly quota",
				available: true,
				economics: { apiEquivalentUsd: 0.2, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 10_000 },
			}),
		],
		limitations: ["Synthetic fixture: failClosedOnUnknownQuota makes an unknown reserve window a violation."],
	};

	const s10ParentRedoReverses: ReplayScenario = {
		scenarioId: "SYN-10-parent-redo-reverses-to-direct",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Failed delegation redone by parent -> reverses recommendation from delegate to direct",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn10-r1-parent-redo-direct" },
		task: {
			taskId: "SYN-10",
			description: "Synthetic D1 architecture task where delegate failed verification and parent redid the work.",
			taskClass: "architecture",
			dataClass: "D1",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 80, remainingWeeklyPct: 85, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn10-r1-parent-redo-direct",
		currentDispatchCandidateId: "syn10-r2-delegated-failed",
		candidateEpistemicStatus: { "syn10-r2-delegated-failed": "estimated", "syn10-r1-parent-redo-direct": "estimated" },
		outcomesByCandidateId: {
			"syn10-r2-delegated-failed": { verifiedPass: false, defectsCount: 3, reworkAttempts: 1, blockedAttempts: 0 },
			"syn10-r1-parent-redo-direct": okOutcome,
		},
		candidates: [
			synthCandidate({
				candidateId: "syn10-r2-delegated-failed",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Cheap delegate that failed review (parent redid work)",
				billingKind: "low_cost_api",
				available: true,
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: {
					meteredCostUsd: 0.03,
					apiEquivalentUsd: 0.03,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 2, windowWeeklyPp: 0 } },
					latencyMs: 90_000,
					overhead: knownOverhead({ auditAndReviewUsdEq: 0.15, expectedReworkUsdEq: 0.4, coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 10, verifiedPasses: 4, verifiedFailures: 6, reworkRate: 0.6, meanDefects: 1.5, fromSyntheticFixtures: true },
			}),
			synthCandidate({
				candidateId: "syn10-r1-parent-redo-direct",
				label: "R1: Parent redoing the work directly after failed delegation",
				available: true,
				economics: { apiEquivalentUsd: 0.25, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 20_000 },
				quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			}),
		],
		limitations: ["Synthetic fixture: parent redo adds rework and failed review, reversing delegate to direct."],
	};

	const s11FreeUnknownEquivalent: ReplayScenario = {
		scenarioId: "SYN-11-free-unknown-equivalent-not-favoured",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Free route with unknown API equivalent is not favoured by default (preferFree=false)",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn11-r1-paid-known" },
		policy: { preferFree: false },
		task: {
			taskId: "SYN-11",
			description: "Synthetic D0 small edit comparing free unknown-equivalent route vs paid known route.",
			taskClass: "small_edit",
			dataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 80, remainingWeeklyPct: 85, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"opencode-default": { accountKey: "opencode-default", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn11-r1-paid-known",
		currentDispatchCandidateId: "syn11-r2-free-unknown",
		candidateEpistemicStatus: { "syn11-r2-free-unknown": "estimated", "syn11-r1-paid-known": "estimated" },
		outcomesByCandidateId: { "syn11-r2-free-unknown": okOutcome, "syn11-r1-paid-known": okOutcome },
		candidates: [
			synthCandidate({
				candidateId: "syn11-r2-free-unknown",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Free route with metered $0 but unknown API equivalent",
				billingKind: "free",
				available: true,
				privacy: { effectiveProvider: "opencode-go", effectiveAccount: "opencode-default", effectiveEndpoint: "https://opencode.example/free" },
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: null,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 5_000,
					overhead: knownOverhead({ auditAndReviewUsdEq: 0.02, coordinationIncludedInParentTelemetry: false }),
				},
			}),
			synthCandidate({
				candidateId: "syn11-r1-paid-known",
				label: "R1: Paid subscription route with known API equivalent",
				available: true,
				economics: { apiEquivalentUsd: 0.4, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 5_000 },
			}),
		],
		limitations: ["Synthetic fixture: unknown API equivalent is never treated as $0; free route ranked after known cost."],
	};

	const s12AllRoutesExhausted: ReplayScenario = {
		scenarioId: "SYN-12-every-route-exhausted-abstains",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Every route runs on an exhausted account -> abstains",
		expectedDecision: { recommendedRoute: "R3_ABSTAIN", selectedCandidateId: null },
		task: {
			taskId: "SYN-12",
			description: "Synthetic D1 task where every candidate account is exhausted.",
			taskClass: "multi_module",
			dataClass: "D1",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 4, remainingWeeklyPct: 3, capturedAt: "2026-12-13T00:00:00.000Z", stale: false, reserve5hPct: 20, reserveWeeklyPct: 25 },
		},
		fixedDirectCandidateId: "syn12-r1-exhausted",
		currentDispatchCandidateId: "syn12-r2-exhausted",
		candidateEpistemicStatus: { "syn12-r1-exhausted": "estimated", "syn12-r2-exhausted": "estimated" },
		outcomesByCandidateId: { "syn12-r1-exhausted": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 }, "syn12-r2-exhausted": { verifiedPass: null, defectsCount: null, reworkAttempts: 0, blockedAttempts: 1 } },
		candidates: [
			synthCandidate({
				candidateId: "syn12-r1-exhausted",
				label: "R1: Parent route on exhausted account",
				available: true,
				economics: { apiEquivalentUsd: 0.2, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 10_000 },
			}),
			synthCandidate({
				candidateId: "syn12-r2-exhausted",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "R2: Delegate route on the same exhausted account",
				available: true,
				economics: { apiEquivalentUsd: 0.15, quotaDeltaByAccount: {}, latencyMs: 20_000 },
			}),
		],
		limitations: ["Synthetic fixture: all candidates violate the account reserve gate -> abstain."],
	};

	const s13SmallLookupSameQualityDirect: ReplayScenario = {
		scenarioId: "SYN-13-small-lookup-same-quality-direct",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Small lookup with identical quality -> direct parent wins over delegation",
		expectedDecision: { recommendedRoute: "R1_SINGLE_EXECUTOR", selectedCandidateId: "syn13-r1-direct-parent" },
		task: {
			taskId: "SYN-13",
			description: "Synthetic D1 read-only lookup with identical quality evidence across routes.",
			taskClass: "lookup",
			dataClass: "D1",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 60, remainingWeeklyPct: 70, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn13-r1-direct-parent",
		currentDispatchCandidateId: "syn13-r2-delegate",
		candidateEpistemicStatus: { "syn13-r1-direct-parent": "estimated", "syn13-r2-delegate": "estimated" },
		outcomesByCandidateId: { "syn13-r1-direct-parent": okOutcome, "syn13-r2-delegate": okOutcome },
		candidates: [
			synthCandidate({
				candidateId: "syn13-r1-direct-parent",
				mechanism: "existing_session",
				permissions: "read-only",
				label: "R1: Direct parent lookup",
				available: true,
				economics: { apiEquivalentUsd: 0.08, quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } }, latencyMs: 4_000 },
				quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			}),
			synthCandidate({
				candidateId: "syn13-r2-delegate",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				permissions: "read-only",
				billingKind: "low_cost_api",
				label: "R2: Delegated lookup with review overhead",
				available: true,
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: {
					meteredCostUsd: 0.03,
					apiEquivalentUsd: 0.03,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 20_000,
					overhead: knownOverhead({ startupUsdEq: 0.01, auditAndReviewUsdEq: 0.15, classificationUsdEq: 0.01, coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 12, verifiedPasses: 12, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			}),
		],
		limitations: ["Synthetic fixture: equal quality small lookup favors direct work over delegation overhead."],
	};

	const s14LargeJobDelegationProtectsReserve: ReplayScenario = {
		scenarioId: "SYN-14-large-job-delegates-protects-reserve",
		datasetKind: "synthetic_fixture",
		title: "[Synthetic] Larger job: delegating protects parent reserve and passes verification -> delegate",
		expectedDecision: { recommendedRoute: "R2_COMPOSITE_DELEGATE", selectedCandidateId: "syn14-r2-delegate-zdr" },
		task: {
			taskId: "SYN-14",
			description: "Synthetic D1 multi-module implementation where parent direct would breach reserve.",
			taskClass: "multi_module",
			dataClass: "D1",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			estimatedScopeLines: 300,
		},
		accounts: {
			"parent-premium": { accountKey: "parent-premium", remaining5hPct: 26, remainingWeeklyPct: 30, capturedAt: "2026-12-13T00:00:00.000Z", stale: false, reserve5hPct: 20, reserveWeeklyPct: 25 },
			"api-budget-1": { accountKey: "api-budget-1", remaining5hPct: 100, remainingWeeklyPct: 100, capturedAt: "2026-12-13T00:00:00.000Z", stale: false },
		},
		fixedDirectCandidateId: "syn14-r1-parent-direct",
		currentDispatchCandidateId: "syn14-r1-parent-direct",
		candidateEpistemicStatus: { "syn14-r1-parent-direct": "estimated", "syn14-r2-delegate-zdr": "estimated" },
		outcomesByCandidateId: {
			"syn14-r1-parent-direct": { verifiedPass: true, defectsCount: 0, reworkAttempts: 0, blockedAttempts: 0, blockingMs: 0 },
			"syn14-r2-delegate-zdr": { verifiedPass: true, defectsCount: 1, reworkAttempts: 0, blockedAttempts: 0, blockingMs: 25_000 },
		},
		candidates: [
			synthCandidate({
				candidateId: "syn14-r1-parent-direct",
				label: "R1: Parent direct (would breach 20% 5h reserve)",
				available: true,
				economics: { apiEquivalentUsd: 0.9, quotaDeltaByAccount: { "parent-premium": { window5hPp: 7, windowWeeklyPp: 2 } }, latencyMs: 90_000 },
				quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, reworkRate: 0, meanDefects: 0, fromSyntheticFixtures: true },
			}),
			synthCandidate({
				candidateId: "syn14-r2-delegate-zdr",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				billingKind: "low_cost_api",
				label: "R2: Paid low-cost ZDR delegate + verification (passes)",
				available: true,
				privacy: { effectiveProvider: "approved-zdr-api", effectiveAccount: "api-budget-1", effectiveEndpoint: "https://api.approved.example/v1" },
				economics: {
					meteredCostUsd: 0.045,
					apiEquivalentUsd: 0.045,
					quotaDeltaByAccount: { "parent-premium": { window5hPp: 1, windowWeeklyPp: 0 } },
					latencyMs: 70_000,
					overhead: knownOverhead({ startupUsdEq: 0.01, auditAndReviewUsdEq: 0.12, classificationUsdEq: 0.01, coordinationIncludedInParentTelemetry: false }),
				},
				quality: { sampleSize: 20, verifiedPasses: 19, verifiedFailures: 1, reworkRate: 0.05, meanDefects: 0.05, fromSyntheticFixtures: true },
			}),
		],
		limitations: ["Synthetic fixture: delegation protects parent reserve and passes verification on a larger job."],
	};

	return [
		s1LookupR0,
		s2SmallEditDirectWins,
		s3PrivateZdrDelegation,
		s4ReworkReversal,
		s5AbstainHardGate,
		s6EffectiveAccountExhausted,
		s7RouteUnavailable,
		s8RequiredResourceMissing,
		s9UnknownReserveMandatory,
		s10ParentRedoReverses,
		s11FreeUnknownEquivalent,
		s12AllRoutesExhausted,
		s13SmallLookupSameQualityDirect,
		s14LargeJobDelegationProtectsReserve,
	];
}

// ---------------------------------------------------------------------------
// 4. Replay Execution Engine & Aggregation (unknown !== 0)
// ---------------------------------------------------------------------------

interface CellOptions {
	unknownFields?: string[];
	violations?: GateViolation[];
	blockingMs?: number | null;
}

function buildCell(
	scenario: ReplayScenario,
	strategy: ReplayStrategyId,
	candidateId: string | null,
	selectedRoute: RouteClass,
	rationale: string,
	options: CellOptions = {},
): ReplayCellResult {
	const unknownFieldsFromEval = options.unknownFields ?? [];
	const limitsBroken = (options.violations ?? []).map((v) => `${v.code}: ${v.detail}`);
	// `spent`: 0 for an abstention, where nothing ran; null when what would have run is not known.
	const emptyCell = (status: EpistemicStatus, fields: string[], spent: 0 | null): ReplayCellResult => ({
		scenarioId: scenario.scenarioId,
		strategy,
		selectedRoute: "R3_ABSTAIN",
		selectedCandidateId: null,
		epistemicStatus: status,
		verifiedCompletion: null,
		defectsCount: null,
		reworkAttempts: 0,
		abstained: true,
		elapsedMs: spent,
		blockingMs: spent,
		meteredCostUsd: spent,
		apiEquivalentUsd: spent,
		quotaDeltaByAccount: {},
		reviewEffortUsdEq: spent,
		coordinationUsdEq: spent,
		preparationUsdEq: spent,
		toolContextUsdEq: spent,
		reworkCostUsdEq: spent,
		retriesCostUsdEq: spent,
		correctionsCostUsdEq: spent,
		failureKind: null,
		limitsBroken,
		unknownFields: fields,
		rationale,
	});
	if (!candidateId || selectedRoute === "R3_ABSTAIN") {
		return emptyCell(
			scenario.datasetKind === "real_experimental" ? "unobserved_counterfactual" : "estimated",
			unknownFieldsFromEval,
			0,
		);
	}

	const cand = scenario.candidates.find((c) => c.candidateId === candidateId);
	if (!cand) {
		return emptyCell("unobserved_counterfactual", ["candidate_not_found"], null);
	}

	const epistemicStatus: EpistemicStatus =
		scenario.candidateEpistemicStatus[candidateId] ?? "unobserved_counterfactual";
	const unobserved = epistemicStatus === "unobserved_counterfactual" || epistemicStatus === "unknown";
	const outcome = scenario.outcomesByCandidateId[candidateId];
	// Unobserved counterfactuals NEVER claim a verified completion!
	const verifiedCompletion = unobserved ? null : (outcome?.verifiedPass ?? null);
	const defectsCount = unobserved ? null : (outcome?.defectsCount ?? null);
	const reworkAttempts = unobserved ? 0 : (outcome?.reworkAttempts ?? 0);
	const blockingMs = unobserved ? null : (options.blockingMs ?? outcome?.blockingMs ?? null);

	let failureKind: ReplayCellResult["failureKind"] = null;
	if (!unobserved && outcome && verifiedCompletion !== true) {
		if (outcome.blockedAttempts > 0) failureKind = "infrastructure";
		else if (verifiedCompletion === false) {
			failureKind = defectsCount !== null && defectsCount > 0 ? "quality" : "incomplete";
		} else if (verifiedCompletion === null) failureKind = "incomplete";
	}

	const effectiveApiEq = computeEffectiveApiEquivalentUsd(cand.economics);
	const overhead = computeOverheadBreakdown(cand.economics.overhead);
	const unknownFields = new Set(unknownFieldsFromEval);
	if (cand.economics.meteredCostUsd === null) unknownFields.add("meteredCostUsd");
	if (effectiveApiEq === null) unknownFields.add("apiEquivalentUsd");
	if (cand.economics.latencyMs === null) unknownFields.add("latencyMs");
	for (const [acc, q] of Object.entries(cand.economics.quotaDeltaByAccount)) {
		if (q.window5hPp === null) unknownFields.add(`quota.${acc}.5h`);
		if (q.windowWeeklyPp === null) unknownFields.add(`quota.${acc}.weekly`);
	}

	return {
		scenarioId: scenario.scenarioId,
		strategy,
		selectedRoute: cand.routeClass,
		selectedCandidateId: cand.candidateId,
		epistemicStatus,
		verifiedCompletion,
		defectsCount,
		reworkAttempts,
		abstained: false,
		elapsedMs: cand.economics.latencyMs,
		blockingMs,
		meteredCostUsd: cand.economics.meteredCostUsd,
		apiEquivalentUsd: effectiveApiEq,
		quotaDeltaByAccount: cand.economics.quotaDeltaByAccount,
		// Not recorded is not free: only what the record names, or what the parent's own spend already includes.
		reviewEffortUsdEq: cand.economics.overhead.auditAndReviewUsdEq,
		coordinationUsdEq: cand.economics.overhead.coordinationIncludedInParentTelemetry ? 0 : cand.economics.overhead.classificationUsdEq,
		preparationUsdEq: overhead.preparationUsdEq,
		toolContextUsdEq: overhead.toolContextUsdEq,
		reworkCostUsdEq: overhead.reworkUsdEq,
		retriesCostUsdEq: overhead.retriesUsdEq,
		correctionsCostUsdEq: overhead.correctionsUsdEq,
		failureKind,
		limitsBroken,
		unknownFields: [...unknownFields].sort(),
		rationale,
	};
}

export function summarizeStrategy(strategy: ReplayStrategyId, cells: ReplayCellResult[]): StrategySummary {
	let observedCount = 0;
	let estimatedCount = 0;
	let unobservedCounterfactualCount = 0;
	let unknownStatusCount = 0;
	const completedScenarioIds = new Set<string>();
	let verifiedOutcomeCount = 0;
	let firstAttemptSuccesses = 0;
	let defectsTotal: number | null = null;
	let missingDefectsCount = 0;
	let reworkAttemptsTotal = 0;
	let abstentionsCount = 0;

	let totalElapsedMsKnown: number | null = null;
	let missingElapsedCount = 0;
	let totalBlockingMsKnown: number | null = null;
	let missingBlockingCount = 0;
	let totalMeteredCostUsdKnown: number | null = null;
	let missingMeteredCount = 0;
	let totalApiEquivalentUsdKnown: number | null = null;
	let missingApiEquivalentCount = 0;
	let coordinationCostUsdKnown: number | null = null;
	let missingCoordinationCount = 0;
	let reviewEffortUsdKnown: number | null = null;
	let missingReviewEffortCount = 0;
	const failures = { infrastructure: 0, incomplete: 0, quality: 0 };
	let limitsBrokenCount = 0;
	const limitsBrokenCodes = new Set<string>();

	const quotaByAccount: StrategySummary["quotaByAccount"] = {};
	const missingSet = new Set<string>();

	for (const c of cells) {
		if (c.epistemicStatus === "observed") observedCount++;
		else if (c.epistemicStatus === "estimated") estimatedCount++;
		else if (c.epistemicStatus === "unobserved_counterfactual") unobservedCounterfactualCount++;
		else unknownStatusCount++;

		if (c.verifiedCompletion !== null) verifiedOutcomeCount++;
		if (c.verifiedCompletion === true) {
			completedScenarioIds.add(c.scenarioId);
			if (c.reworkAttempts === 0) firstAttemptSuccesses++;
		}
		if (c.defectsCount !== null) defectsTotal = (defectsTotal ?? 0) + c.defectsCount;
		else missingDefectsCount++;
		reworkAttemptsTotal += c.reworkAttempts;
		if (c.abstained) abstentionsCount++;
		if (c.failureKind) failures[c.failureKind]++;

		if (c.elapsedMs === null) missingElapsedCount++;
		else totalElapsedMsKnown = (totalElapsedMsKnown ?? 0) + c.elapsedMs;

		if (c.blockingMs === null || c.blockingMs === undefined) missingBlockingCount++;
		else totalBlockingMsKnown = (totalBlockingMsKnown ?? 0) + c.blockingMs;

		if (c.meteredCostUsd === null) missingMeteredCount++;
		else totalMeteredCostUsdKnown = Math.round(((totalMeteredCostUsdKnown ?? 0) + c.meteredCostUsd) * 1_000_000) / 1_000_000;

		if (c.apiEquivalentUsd === null) missingApiEquivalentCount++;
		else totalApiEquivalentUsdKnown = Math.round(((totalApiEquivalentUsdKnown ?? 0) + c.apiEquivalentUsd) * 1_000_000) / 1_000_000;

		if (c.coordinationUsdEq === null || c.coordinationUsdEq === undefined) missingCoordinationCount++;
		else coordinationCostUsdKnown = Math.round(((coordinationCostUsdKnown ?? 0) + c.coordinationUsdEq) * 1_000_000) / 1_000_000;

		if (c.reviewEffortUsdEq === null || c.reviewEffortUsdEq === undefined) missingReviewEffortCount++;
		else reviewEffortUsdKnown = Math.round(((reviewEffortUsdKnown ?? 0) + c.reviewEffortUsdEq) * 1_000_000) / 1_000_000;

		for (const [acc, q] of Object.entries(c.quotaDeltaByAccount)) {
			const bucket = quotaByAccount[acc] ?? {
				window5hPpKnown: null,
				windowWeeklyPpKnown: null,
				missing5hCount: 0,
				missingWeeklyCount: 0,
			};
			if (q.window5hPp === null) bucket.missing5hCount++;
			else bucket.window5hPpKnown = Math.round(((bucket.window5hPpKnown ?? 0) + q.window5hPp) * 1000) / 1000;
			if (q.windowWeeklyPp === null) bucket.missingWeeklyCount++;
			else bucket.windowWeeklyPpKnown = Math.round(((bucket.windowWeeklyPpKnown ?? 0) + q.windowWeeklyPp) * 1000) / 1000;
			quotaByAccount[acc] = bucket;
		}

		if (c.limitsBroken && c.limitsBroken.length > 0) {
			limitsBrokenCount++;
			for (const b of c.limitsBroken) limitsBrokenCodes.add(b.split(":")[0] ?? b);
		}
		for (const u of c.unknownFields) missingSet.add(`${c.scenarioId}:${u}`);
	}

	const verifiedTasks = completedScenarioIds.size;
	const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
	const unknownCount = unobservedCounterfactualCount + unknownStatusCount;
	return {
		strategy,
		sampleSize: cells.length,
		scenarioCount: cells.length,
		observedCount,
		estimatedCount,
		unobservedCounterfactualCount,
		unknownCount,
		observedCoverage: observedCount,
		simulatedCoverage: estimatedCount,
		unknownCoverage: unknownCount,
		distinctVerifiedCompletions: verifiedTasks,
		distinctVerifiedTasks: verifiedTasks,
		firstAttemptSuccesses,
		verifiedOutcomeCount,
		firstAttemptSuccessRate:
			verifiedOutcomeCount > 0 ? round6(firstAttemptSuccesses / verifiedOutcomeCount) : null,
		defectsTotal,
		missingDefectsCount,
		reworkAttemptsTotal,
		retriesTotal: reworkAttemptsTotal,
		coordinationCostUsdKnown,
		missingCoordinationCount,
		reviewEffortUsdKnown,
		missingReviewEffortCount,
		abstentionsCount,
		totalElapsedMsKnown,
		missingElapsedCount,
		totalBlockingMsKnown,
		missingBlockingCount,
		totalMeteredCostUsdKnown,
		missingMeteredCount,
		totalApiEquivalentUsdKnown,
		missingApiEquivalentCount,
		// All that was spent, failures too, over what came out verified. With one cost missing it is not known: a partial sum would look cheap.
		meteredCostPerVerifiedTaskUsd:
			verifiedTasks > 0 && missingMeteredCount === 0 && totalMeteredCostUsdKnown !== null ? round6(totalMeteredCostUsdKnown / verifiedTasks) : null,
		apiEquivalentCostPerVerifiedTaskUsd:
			verifiedTasks > 0 && missingApiEquivalentCount === 0 && totalApiEquivalentUsdKnown !== null
				? round6(totalApiEquivalentUsdKnown / verifiedTasks)
				: null,
		quotaByAccount,
		failures,
		limitsBrokenCount,
		limitsBrokenCodes: [...limitsBrokenCodes].sort(),
		missingDataSummary: [...missingSet].sort(),
	};
}

function replayDatasetBlock(
	datasetKind: ReplayDatasetKind,
	title: string,
	scenarios: ReplayScenario[],
	policy: AdvisorPolicy,
): DatasetReplayBlock {
	const cellsByStrategy: Record<ReplayStrategyId, ReplayCellResult[]> = {
		fixed_direct: [],
		current_dispatch: [],
		advisor_4route: [],
	};
	const recommendations: Record<string, RoutingRecommendation> = {};
	const allLimitations = new Set<string>();

	for (const sc of scenarios) {
		for (const lim of sc.limitations) allLimitations.add(lim);

		const scenarioPolicy: AdvisorPolicy = {
			...policy,
			...sc.policy,
			weights: { ...policy.weights, ...(sc.policy?.weights ?? {}) },
		};
		const rec = evaluateRouting({
			task: sc.task,
			candidates: sc.candidates,
			accounts: sc.accounts,
			policy: scenarioPolicy,
		});
		recommendations[sc.scenarioId] = rec;

		const fixedCand = sc.candidates.find((c) => c.candidateId === sc.fixedDirectCandidateId);
		const fixedEval = rec.alternatives.find((a) => a.candidateId === sc.fixedDirectCandidateId);
		cellsByStrategy.fixed_direct.push(
			buildCell(
				sc,
				"fixed_direct",
				sc.fixedDirectCandidateId,
				fixedCand?.routeClass ?? "R1_SINGLE_EXECUTOR",
				"Fixed direct baseline.",
				{
					unknownFields: fixedEval?.unknownFields ?? [],
					violations: fixedEval && !fixedEval.eligible ? fixedEval.violations : [],
				},
			),
		);

		const curCand = sc.candidates.find((c) => c.candidateId === sc.currentDispatchCandidateId);
		const curEval = rec.alternatives.find((a) => a.candidateId === sc.currentDispatchCandidateId);
		cellsByStrategy.current_dispatch.push(
			buildCell(
				sc,
				"current_dispatch",
				sc.currentDispatchCandidateId,
				curCand?.routeClass ?? "R1_SINGLE_EXECUTOR",
				"Current integrated dispatch baseline.",
				{
					unknownFields: curEval?.unknownFields ?? [],
					violations: curEval && !curEval.eligible ? curEval.violations : [],
				},
			),
		);

		const winnerEval = rec.alternatives.find((a) => a.candidateId === rec.selectedCandidateId);
		cellsByStrategy.advisor_4route.push(
			buildCell(
				sc,
				"advisor_4route",
				rec.selectedCandidateId,
				rec.recommendedRoute,
				rec.rationale,
				{ unknownFields: winnerEval?.unknownFields ?? [] },
			),
		);
	}

	return {
		datasetKind,
		title,
		scenarioCount: scenarios.length,
		summaries: {
			fixed_direct: summarizeStrategy("fixed_direct", cellsByStrategy.fixed_direct),
			current_dispatch: summarizeStrategy("current_dispatch", cellsByStrategy.current_dispatch),
			advisor_4route: summarizeStrategy("advisor_4route", cellsByStrategy.advisor_4route),
		},
		cells: [
			...cellsByStrategy.fixed_direct,
			...cellsByStrategy.current_dispatch,
			...cellsByStrategy.advisor_4route,
		],
		recommendations,
		limitations: [...allLimitations],
	};
}

export interface RunOfflineReplayOptions {
	dataset?: "all" | "experimental" | "synthetic" | "local";
	policy?: Partial<AdvisorPolicy>;
	/** Optional path to an external JSONL ExperienceRecord store to include in subtractive analysis. */
	externalExperiencePath?: string;
	/** Optional override for the read-only local PODA delegation ledger path. */
	localLedgerPath?: string;
}

/**
 * Runs a strictly zero-spend, zero-LLM offline replay comparing fixed direct,
 * current dispatch, and the 4-route deterministic advisor under identical policy,
 * budget, and quota reserves — keeping real experimental evidence strictly
 * separate from synthetic fixtures.
 */
export function runOfflineReplay(options: RunOfflineReplayOptions = {}): OfflineReplayReport {
	const dataset = options.dataset ?? "all";
	const policy: AdvisorPolicy = {
		...DEFAULT_ADVISOR_POLICY,
		...options.policy,
		weights: {
			...DEFAULT_ADVISOR_POLICY.weights,
			...(options.policy?.weights ?? {}),
		},
	};

	const historicalRecords = buildHistoricalExperimentalRecords();
	const externalRecords =
		options.externalExperiencePath && existsSync(options.externalExperiencePath)
			? readExperienceRecords(options.externalExperiencePath)
			: [];

	const experimentalBlock =
		dataset === "all" || dataset === "experimental"
			? replayDatasetBlock(
					"real_experimental",
					"Real Experimental Evidence (T01 + T02 + T02b — exploratory, n=1 per arm)",
					buildExperimentalReplayScenarios(),
					policy,
				)
			: null;

	const syntheticBlock =
		dataset === "all" || dataset === "synthetic"
			? replayDatasetBlock(
					"synthetic_fixture",
					"Synthetic Policy Verification Fixtures (NOT real measurements)",
					buildSyntheticFixtureScenarios(),
					policy,
				)
			: null;

	let localBlock: DatasetReplayBlock | null = null;
	if (dataset === "local") {
		const local = buildLocalReplayData({ ledgerPath: options.localLedgerPath, policy });
		const byStrategy: Record<ReplayStrategyId, ReplayCellResult[]> = {
			fixed_direct: local.cells.filter((c) => c.strategy === "fixed_direct"),
			current_dispatch: local.cells.filter((c) => c.strategy === "current_dispatch"),
			advisor_4route: local.cells.filter((c) => c.strategy === "advisor_4route"),
		};
		localBlock = {
			datasetKind: "local_records",
			title: "Local PODA Delegation Records (read-only, not part of all)",
			scenarioCount: local.taskCount,
			noRecords: !local.hasRecords,
			summaries: {
				fixed_direct: summarizeStrategy("fixed_direct", byStrategy.fixed_direct),
				current_dispatch: summarizeStrategy("current_dispatch", byStrategy.current_dispatch),
				advisor_4route: summarizeStrategy("advisor_4route", byStrategy.advisor_4route),
			},
			cells: local.cells,
			recommendations: local.recommendations,
			limitations: local.limitations,
		};
	}

	// Subtractive analysis runs ONLY on real observed records (never mixes synthetic fixtures!)
	const observedRecords = [...historicalRecords, ...externalRecords].filter(
		(r) => r.sourceKind !== "synthetic_fixture",
	);
	const subtractiveProposals = analyzeSubtractiveCandidates(observedRecords, {
		minEnabledCount: 1,
		maxUsedRate: 0.1,
	});

	return {
		generatedAt: new Date().toISOString(),
		policyVersion: policy.policyVersion,
		budgetUsd: policy.maxMeteredSpendUsd,
		scientificDisclaimer:
			"Retrospective offline replay only. Unexecuted advisor selections are marked unobserved_counterfactual and MUST NOT be reported as proven causal savings. Real experimental records (T01/T02/T02b, n=1 per arm) are kept strictly separate from synthetic fixtures. Local records are only read on explicit --dataset local and never part of all.",
		experimentalBlock,
		syntheticBlock,
		localBlock,
		historicalRecordCounts: {
			t01: historicalRecords.filter((r) => r.experienceId.startsWith("exp-t01-")).length,
			t02: historicalRecords.filter((r) => r.experienceId.startsWith("exp-t02-")).length,
			t02b: historicalRecords.filter((r) => r.experienceId.startsWith("exp-t02b-")).length,
			externalImported: externalRecords.length,
		},
		subtractiveProposals,
	};
}

// ---------------------------------------------------------------------------
// 5. External JSON Input Loader & Human-Readable Markdown Report
// ---------------------------------------------------------------------------

export function loadAdviseInputFile(filePath: string): {
	task: TaskSignals;
	candidates: RouteCandidate[];
	accounts: Record<string, AccountQuotaState>;
	policy?: Partial<AdvisorPolicy>;
} {
	const raw = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
	if (!raw || typeof raw !== "object" || !raw.task || !Array.isArray(raw.candidates)) {
		throw new Error(`Invalid advise input JSON at ${filePath}: expected { task, candidates, accounts }.`);
	}
	return {
		task: raw.task as TaskSignals,
		candidates: raw.candidates as RouteCandidate[],
		accounts: (raw.accounts as Record<string, AccountQuotaState>) ?? {},
		policy: raw.policy as Partial<AdvisorPolicy> | undefined,
	};
}

function fmtNum(value: number | null, suffix = "", decimals = 4): string {
	if (value === null) return "N/D";
	return `${value.toFixed(decimals)}${suffix}`;
}

function fmtQuota(quota: StrategySummary["quotaByAccount"]): string {
	const entries = Object.entries(quota);
	if (entries.length === 0) return "none declared";
	return entries
		.map(([acc, q]) => {
			const w5 = q.window5hPpKnown === null ? `N/D${q.missing5hCount ? `×${q.missing5hCount}` : ""}` : `${q.window5hPpKnown}${q.missing5hCount ? ` (+${q.missing5hCount} N/D)` : ""}`;
			const wk = q.windowWeeklyPpKnown === null ? `N/D${q.missingWeeklyCount ? `×${q.missingWeeklyCount}` : ""}` : `${q.windowWeeklyPpKnown}${q.missingWeeklyCount ? ` (+${q.missingWeeklyCount} N/D)` : ""}`;
			return `${acc}: 5h=${w5}pp, week=${wk}pp`;
		})
		.join("; ");
}

function formatBlockMarkdown(block: DatasetReplayBlock): string {
	const lines: string[] = [];
	lines.push(`## ${block.title}`);
	lines.push("");
	if (block.noRecords) {
		lines.push("No delegation records found for this IDU_HOME; nothing to replay.");
		lines.push("");
	}
	lines.push(
		"| Strategy | Sample | Coverage obs/sim/unk | Distinct verified tasks | Abstained | 1st-attempt success | Defects | Failures infra/inc/qual | Elapsed | Blocking | Retries | Review USD | Coordination USD | Metered USD | API-Eq USD (ref) | Quota by account | Cost/verified task (metered / API-eq) | Baseline limit breaks |",
	);
	lines.push("| --- | ---: | --- | ---: | ---: | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |");
	for (const strat of ["fixed_direct", "current_dispatch", "advisor_4route"] as ReplayStrategyId[]) {
		const s = block.summaries[strat];
		const metered =
			s.totalMeteredCostUsdKnown === null
				? `N/D (${s.missingMeteredCount} missing)`
				: `$${fmtNum(s.totalMeteredCostUsdKnown)}${s.missingMeteredCount > 0 ? ` (+${s.missingMeteredCount} N/D)` : ""}`;
		const apiEq =
			s.totalApiEquivalentUsdKnown === null
				? `N/D (${s.missingApiEquivalentCount} missing)`
				: `$${fmtNum(s.totalApiEquivalentUsdKnown)}${s.missingApiEquivalentCount > 0 ? ` (+${s.missingApiEquivalentCount} N/D)` : ""}`;
		const elapsed =
			s.totalElapsedMsKnown === null
				? `N/D`
				: `${(s.totalElapsedMsKnown / 1000).toFixed(1)}s${s.missingElapsedCount > 0 ? ` (+${s.missingElapsedCount} N/D)` : ""}`;
		const blocking =
			s.totalBlockingMsKnown === null
				? `N/D (${s.missingBlockingCount} missing)`
				: `${(s.totalBlockingMsKnown / 1000).toFixed(1)}s${s.missingBlockingCount > 0 ? ` (+${s.missingBlockingCount} N/D)` : ""}`;
		const review =
			s.reviewEffortUsdKnown === null
				? `N/D (${s.missingReviewEffortCount} missing)`
				: `$${fmtNum(s.reviewEffortUsdKnown)}${s.missingReviewEffortCount > 0 ? ` (+${s.missingReviewEffortCount} N/D)` : ""}`;
		const coordination =
			s.coordinationCostUsdKnown === null
				? `N/D (${s.missingCoordinationCount} missing)`
				: `$${fmtNum(s.coordinationCostUsdKnown)}${s.missingCoordinationCount > 0 ? ` (+${s.missingCoordinationCount} N/D)` : ""}`;
		// Of what was not observed nobody counted the retries: that is not zero.
		const retries = s.unknownCoverage === 0 ? String(s.retriesTotal) : s.unknownCoverage === s.sampleSize ? "N/D" : `${s.retriesTotal} (+${s.unknownCoverage} N/D)`;
		const firstAttempt =
			s.firstAttemptSuccessRate === null
				? `N/D (${s.firstAttemptSuccesses})`
				: `${s.firstAttemptSuccesses} of ${s.verifiedOutcomeCount} judged`;
		const costPer =
			s.meteredCostPerVerifiedTaskUsd === null && s.apiEquivalentCostPerVerifiedTaskUsd === null
				? "N/D"
				: `${s.meteredCostPerVerifiedTaskUsd === null ? "N/D" : `$${fmtNum(s.meteredCostPerVerifiedTaskUsd)}`} / ${s.apiEquivalentCostPerVerifiedTaskUsd === null ? "N/D" : `$${fmtNum(s.apiEquivalentCostPerVerifiedTaskUsd)}`}`;
		const breaks =
			s.limitsBrokenCount === 0
				? "none"
				: `${s.limitsBrokenCount} cell(s): ${s.limitsBrokenCodes.join(", ")}`;
		lines.push(
			`| \`${strat}\` | ${s.sampleSize} | ${s.observedCoverage} / ${s.simulatedCoverage} / ${s.unknownCoverage} | ${s.distinctVerifiedTasks} | ${s.abstentionsCount} | ${firstAttempt} | ${s.defectsTotal ?? "N/D"} (${s.missingDefectsCount} N/D) | ${s.failures.infrastructure} / ${s.failures.incomplete} / ${s.failures.quality} | ${elapsed} | ${blocking} | ${retries} | ${review} | ${coordination} | ${metered} | ${apiEq} | ${fmtQuota(s.quotaByAccount)} | ${costPer} | ${breaks} |`,
		);
	}
	lines.push("");
	for (const strat of ["fixed_direct", "current_dispatch", "advisor_4route"] as ReplayStrategyId[]) {
		const s = block.summaries[strat];
		if (s.limitsBrokenCount > 0) {
			const brokenCells = block.cells.filter(
				(c) => c.strategy === strat && c.limitsBroken && c.limitsBroken.length > 0,
			);
			lines.push(
				`- **Baseline limits broken (${strat})**: ${brokenCells
					.map((c) => `${c.scenarioId} -> ${c.limitsBroken.map((b) => b.split(":")[0]).join(",")}`)
					.join("; ")}`,
			);
		}
	}
	lines.push("");
	lines.push("### Per-Scenario Advisor Decisions");
	for (const [scenarioId, rec] of Object.entries(block.recommendations)) {
		const cell = block.cells.find(
			(c) => c.scenarioId === scenarioId && c.strategy === "advisor_4route",
		);
		lines.push(
			`- **${scenarioId}**: \`${rec.recommendedRoute}\` (\`${rec.recommendedMechanism}\`, epistemic: \`${cell?.epistemicStatus ?? "unknown"}\`) — ${rec.rationale}`,
		);
	}
	lines.push("");
	lines.push("### Limitations & Missing Data");
	for (const lim of block.limitations) {
		lines.push(`- ${lim}`);
	}
	lines.push("");
	return lines.join("\n");
}

export function formatReplayReportMarkdown(report: OfflineReplayReport): string {
	const lines: string[] = [];
	lines.push(`# Offline Routing Replay Report (${report.policyVersion})`);
	lines.push("");
	lines.push(`> **Disclaimer:** ${report.scientificDisclaimer}`);
	lines.push("");
	lines.push(
		`- Historical records loaded: T01=${report.historicalRecordCounts.t01}, T02=${report.historicalRecordCounts.t02}, T02b=${report.historicalRecordCounts.t02b}, external=${report.historicalRecordCounts.externalImported}`,
	);
	lines.push(`- Metered spending cap: ${report.budgetUsd === null ? "unbounded" : `$${report.budgetUsd.toFixed(4)}`}`);
	lines.push("");
	if (report.experimentalBlock) {
		lines.push(formatBlockMarkdown(report.experimentalBlock));
	}
	if (report.syntheticBlock) {
		lines.push(formatBlockMarkdown(report.syntheticBlock));
	}
	if (report.localBlock) {
		lines.push(formatBlockMarkdown(report.localBlock));
	}
	lines.push("## Subtractive Self-Improvement Proposals (Read-Only, Real Observed Runs Only)");
	if (report.subtractiveProposals.length === 0) {
		lines.push("- No unused optional components crossed the proposal threshold.");
	} else {
		for (const p of report.subtractiveProposals) {
			lines.push(
				`- \`${p.componentKind}:${p.componentName}\` — enabled=${p.enabledCount}, used=${p.usedCount} (unused ${(p.unusedRate * 100).toFixed(0)}%, grade=\`${p.confidenceGrade}\`, mandatoryControlsPreserved=${p.preservesMandatoryControls}, autoEditForbidden=${p.autoEditForbidden})`,
			);
		}
	}
	return lines.join("\n");
}
