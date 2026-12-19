/**
 * PODA P07-A — frozen policy, intervention profiles and budget for the
 * supervised subtractive self-improvement offline preparation.
 *
 * This module is intentionally offline-only:
 * - no generative execution,
 * - no active predictor behavior change,
 * - no autonomous self-editing/self-repair,
 * - no Claude or Astra usage.
 */
import { createHash } from "node:crypto";
import type { DeliveryModality } from "./backpack-planner.js";
import type { QuotaSnapshot } from "../types.js";
import { P06_MODEL_REVISION_OBSERVATIONS } from "./p06-model-revisions.js";

export const P07_POLICY_VERSION = "p07a-policy/v1" as const;
export const P07_BLOCK_ID = "P07-A" as const;
export const P07_RUN_ID = "p07-a-live-01" as const;
export const P07_VERIFIER_ID = "p07-independent-deterministic-verifier" as const;
export const P07_SERVICE_WINDOW_PROVENANCE = "service_window_unpinned" as const;

export type P07ExperienceProvenance =
	| typeof P07_SERVICE_WINDOW_PROVENANCE
	| "revision_pinned";

/**
 * C8 provenance boundary: service-window observations with an unpinned/unknown
 * effective revision are descriptive only. They are never eligible for active
 * policy promotion or revision-specific learning/predictor behavior.
 */
export function isP07ProvenanceEligibleForPolicyPromotion(
	provenance: P07ExperienceProvenance,
): boolean {
	return provenance === "revision_pinned";
}

export function isP07ProvenanceEligibleForRevisionSpecificLearning(
	provenance: P07ExperienceProvenance,
): boolean {
	return provenance === "revision_pinned";
}

export type P07TaskId = "p07-task-a" | "p07-task-b";
export const P07_TASK_IDS: readonly P07TaskId[] = Object.freeze(["p07-task-a", "p07-task-b"]);

export type P07ProfileId = "I0" | "I1";
export const P07_PROFILE_IDS: readonly P07ProfileId[] = Object.freeze(["I0", "I1"]);

export type P07ConceptualLevelId = "I0" | "I1" | "I2" | "I3" | "I4";
export const P07_CONCEPTUAL_LEVEL_IDS: readonly P07ConceptualLevelId[] = Object.freeze([
	"I0",
	"I1",
	"I2",
	"I3",
	"I4",
]);

export const P07_MANDATORY_CAPABILITY_ID = "auditor:independent-verifier" as const;
export const P07_OPTIONAL_SKILL_ID = "skill:p07-checked-workflow" as const;
export const P07_OPTIONAL_SKILL_NAME = "p07-checked-workflow" as const;

/**
 * Mandatory controls are independent from optional intervention profiles.
 * They are never eligible for subtractive ablation or profile removal.
 */
export const P07_MANDATORY_CONTROLS: readonly string[] = Object.freeze([
	"independent_verifier",
	"capsule_isolation",
	"privacy_security_gates",
	"quota_budget_gates",
	"session_isolation",
	"frozen_shadow_only",
]);

export const P07_EXECUTOR = Object.freeze({
	executorId: "pi-commandcode-deepseek-v4.1-flash",
	harness: "pi",
	provider: "commandcode",
	endpoint: "https://api.commandcode.ai/provider/v1",
	requestedModel: "deepseek/deepseek-v4.1-flash",
	effort: null,
	serviceTier: null,
	cliVersion: "1.10.0",
	billingKind: "subscription",
	accountLabelPrefix: "cc-",
	revisionObservationSource: "P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental",
	effectiveModelRevision: null as string | null,
	revisionStatus: "unknown" as const,
	revisionPinningDeclaration: "not_pinned_unknown" as const,
	modelRevisionNote:
		"CommandCode effective revision remains unknown from non-generative catalog evidence; never assume parity with OpenCode Go 1214.",
});

export const P07_DEVELOPMENT_PROVIDER_IDENTITY = Object.freeze({
	label: "DeepSeek V4.1 Flash 1214 — OpenCode Go",
	provider: "opencode-go",
	requestedModel: "deepseek-v4.1-flash",
	runtimeReportedLabel: "DeepSeek V4.1 Flash 1214",
	scope: "development_only",
	subscriptionAccounting: "separate_from_experimental_commandcode",
	excludedFromExperimentalAccounting: true,
});

export const P07_MODEL_REVISION_OBSERVATION = Object.freeze({
	observedAt: P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.observedAt,
	requestedModelAlias: P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.requestedModelAlias,
	announcedName: P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.announcedName,
	effectiveRevision: null as string | null,
	revisionStatus: "unknown" as const,
	source: "P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental (non-generative catalog evidence)",
	classification: P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.effectiveRevisionClassification,
	evidence: Object.freeze([...P06_MODEL_REVISION_OBSERVATIONS.commandCodeExperimental.evidence]),
	liveInferenceUsed: false,
});

export interface P07InterventionAxes {
	readonly context: {
		readonly mode: "stock_minimal" | "single_selective_skill";
		readonly capabilityIds: readonly string[];
		readonly description: string;
	};
	readonly tools: {
		readonly mode: "builtin_workspace_tools";
		readonly tools: readonly string[];
		readonly description: string;
	};
	readonly resolution: {
		readonly mode: "none";
		readonly capabilityIds: readonly string[];
		readonly description: string;
	};
	readonly specialization: {
		readonly mode: "none";
		readonly capabilityIds: readonly string[];
		readonly description: string;
	};
	readonly coordination: {
		readonly mode: "single_executor";
		readonly capabilityIds: readonly string[];
		readonly description: string;
	};
	readonly continuity: {
		readonly mode: "persistent_session_per_run";
		readonly reuseBetweenTurns: true;
		readonly isolateAcrossArmsAndTasks: true;
		readonly description: string;
	};
}

export interface P07InterventionProfile {
	readonly id: P07ProfileId;
	readonly conceptualLevel: P07ProfileId;
	readonly label: string;
	readonly status: "active_pilot";
	readonly mandatoryControls: readonly string[];
	readonly mandatoryCapabilityIds: readonly string[];
	readonly optionalCapabilityIds: readonly string[];
	readonly preferredModalities: Readonly<Record<string, DeliveryModality>>;
	readonly axes: P07InterventionAxes;
}

const SHARED_AXES = {
	tools: Object.freeze({
		mode: "builtin_workspace_tools" as const,
		tools: Object.freeze(["read", "edit", "write", "bash"]),
		description: "Pi built-in workspace tools only; no additional MCP/tool surface in either P07-A profile.",
	}),
	resolution: Object.freeze({
		mode: "none" as const,
		capabilityIds: Object.freeze([]),
		description: "No deterministic pre-resolution in P07-A; I2 is prepared conceptually for later authorization.",
	}),
	specialization: Object.freeze({
		mode: "none" as const,
		capabilityIds: Object.freeze([]),
		description: "No optional specialist assistance in P07-A; I3 is prepared conceptually for later authorization.",
	}),
	coordination: Object.freeze({
		mode: "single_executor" as const,
		capabilityIds: Object.freeze([]),
		description: "Single executor per task-run; I4 orchestration is prepared conceptually for later authorization.",
	}),
	continuity: Object.freeze({
		mode: "persistent_session_per_run" as const,
		reuseBetweenTurns: true as const,
		isolateAcrossArmsAndTasks: true as const,
		description:
			"One fresh persistent session per task+profile task-run reused across its two turns; never shared across profiles or tasks.",
	}),
};

export const P07_PROFILES: Readonly<Record<P07ProfileId, P07InterventionProfile>> = Object.freeze({
	I0: Object.freeze({
		id: "I0",
		conceptualLevel: "I0",
		label: "Stock executor with mandatory controls",
		status: "active_pilot",
		mandatoryControls: P07_MANDATORY_CONTROLS,
		mandatoryCapabilityIds: Object.freeze([P07_MANDATORY_CAPABILITY_ID]),
		optionalCapabilityIds: Object.freeze([]),
		preferredModalities: Object.freeze({
			[P07_OPTIONAL_SKILL_ID]: "omit" as const,
		}),
		axes: Object.freeze({
			context: Object.freeze({
				mode: "stock_minimal" as const,
				capabilityIds: Object.freeze([]),
				description: "Stock minimal task context: task prompt, workspace tools and mandatory controls only.",
			}),
			tools: SHARED_AXES.tools,
			resolution: SHARED_AXES.resolution,
			specialization: SHARED_AXES.specialization,
			coordination: SHARED_AXES.coordination,
			continuity: SHARED_AXES.continuity,
		}),
	}),
	I1: Object.freeze({
		id: "I1",
		conceptualLevel: "I1",
		label: "Frozen selective backpack",
		status: "active_pilot",
		mandatoryControls: P07_MANDATORY_CONTROLS,
		mandatoryCapabilityIds: Object.freeze([P07_MANDATORY_CAPABILITY_ID]),
		optionalCapabilityIds: Object.freeze([P07_OPTIONAL_SKILL_ID]),
		preferredModalities: Object.freeze({
			[P07_OPTIONAL_SKILL_ID]: "expose" as const,
		}),
		axes: Object.freeze({
			context: Object.freeze({
				mode: "single_selective_skill" as const,
				capabilityIds: Object.freeze([P07_OPTIONAL_SKILL_ID]),
				description: "Adds exactly one frozen optional checked-workflow skill to the same executor and base prompt.",
			}),
			tools: SHARED_AXES.tools,
			resolution: SHARED_AXES.resolution,
			specialization: SHARED_AXES.specialization,
			coordination: SHARED_AXES.coordination,
			continuity: SHARED_AXES.continuity,
		}),
	}),
});

export interface P07ConceptualLevel {
	readonly id: P07ConceptualLevelId;
	readonly label: string;
	readonly status: "active_pilot" | "prepared_not_in_pilot";
	readonly effectiveAxesSummary: {
		readonly context: string;
		readonly tools: string;
		readonly resolution: string;
		readonly specialization: string;
		readonly coordination: string;
		readonly continuity: string;
	};
	readonly requiresSeparateAuthorization: boolean;
	readonly note: string;
}

/**
 * I0–I4 are conceptual identifiers, not a universal linear scale.
 * They describe effective interventions over six axes; later levels are
 * prepared only conceptually and require separate authorization.
 */
export const P07_CONCEPTUAL_LEVELS: Readonly<Record<P07ConceptualLevelId, P07ConceptualLevel>> = Object.freeze({
	I0: Object.freeze({
		id: "I0",
		label: P07_PROFILES.I0.label,
		status: "active_pilot",
		effectiveAxesSummary: {
			context: "stock_minimal",
			tools: "builtin_workspace_tools",
			resolution: "none",
			specialization: "none",
			coordination: "single_executor",
			continuity: "persistent_session_per_run",
		},
		requiresSeparateAuthorization: false,
		note: "Stock executor baseline with all mandatory controls independent of optional intervention.",
	}),
	I1: Object.freeze({
		id: "I1",
		label: P07_PROFILES.I1.label,
		status: "active_pilot",
		effectiveAxesSummary: {
			context: `selective_skill:${P07_OPTIONAL_SKILL_ID}`,
			tools: "builtin_workspace_tools",
			resolution: "none",
			specialization: "none",
			coordination: "single_executor",
			continuity: "persistent_session_per_run",
		},
		requiresSeparateAuthorization: false,
		note: "Adds one frozen optional skill via existing backpack planner/compiler; mandatory controls unchanged.",
	}),
	I2: Object.freeze({
		id: "I2",
		label: "Deterministic resolve (R0/R1)",
		status: "prepared_not_in_pilot",
		effectiveAxesSummary: {
			context: "deterministic_compact_brief_with_coverage_guard",
			tools: "builtin_workspace_tools_plus_deterministic_resolver",
			resolution: "structural_r0_before_r1",
			specialization: "none",
			coordination: "single_executor",
			continuity: "persistent_session_per_run",
		},
		requiresSeparateAuthorization: true,
		note: "Prepared conceptually only; depends on task resolver eligibility and separate budget/authorization.",
	}),
	I3: Object.freeze({
		id: "I3",
		label: "Specialized assistance",
		status: "prepared_not_in_pilot",
		effectiveAxesSummary: {
			context: "selective_context",
			tools: "builtin_workspace_tools",
			resolution: "none",
			specialization: "existing_catalog_specialist_only",
			coordination: "single_executor",
			continuity: "persistent_session_per_run",
		},
		requiresSeparateAuthorization: true,
		note: "Prepared conceptually only; no new specialist profile is created and no I3 run is authorized.",
	}),
	I4: Object.freeze({
		id: "I4",
		label: "Full orchestration reference",
		status: "prepared_not_in_pilot",
		effectiveAxesSummary: {
			context: "task_conditioned",
			tools: "parent_plus_worker_surfaces",
			resolution: "optional_task_conditioned",
			specialization: "optional_task_conditioned",
			coordination: "multi_agent_delegation_existing_idu_pi_poda",
			continuity: "parent_child_sessions",
		},
		requiresSeparateAuthorization: true,
		note: "Prepared conceptually only as an upper-bound reference using existing delegation mechanics; not a new orchestrator.",
	}),
});

export const P07_A_BUDGET = Object.freeze({
	activationStatus: "frozen_inactive_until_separate_live_authorization",
	additionalUsd: 0,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	providerCapsPerBlock: Object.freeze({
		commandcode: Object.freeze({ max5hPp: 5, maxWeeklyPp: 2 }),
	}),
	block: Object.freeze({
		maxTaskRuns: 4,
		maxTurns: 8,
		maxGenerativeProcesses: 12,
		maxGrossTokens: 1_200_000,
		maxNewTokens: 240_000,
		maxWallClockMs: 720_000,
		maxNativeActivityEvents: 80,
	}),
	taskRun: Object.freeze({
		maxTurns: 2,
		maxGenerativeProcesses: 3,
		maxGrossTokens: 300_000,
		maxNewTokens: 60_000,
		maxWallClockMs: 180_000,
		maxNativeActivityEvents: 20,
		additionalUsd: 0,
	}),
});

export interface P07PlannedRun {
	readonly order: number;
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
}

export const P07_A_RUN_ORDER: readonly P07PlannedRun[] = Object.freeze([
	Object.freeze({ order: 1, taskId: "p07-task-a", profileId: "I0" }),
	Object.freeze({ order: 2, taskId: "p07-task-a", profileId: "I1" }),
	Object.freeze({ order: 3, taskId: "p07-task-b", profileId: "I1" }),
	Object.freeze({ order: 4, taskId: "p07-task-b", profileId: "I0" }),
]);

export const P07_A_POLICY = Object.freeze({
	policyVersion: P07_POLICY_VERSION,
	block: P07_BLOCK_ID,
	runId: P07_RUN_ID,
	status: "offline_preparation_only",
	liveExecutionAuthorized: false as const,
	liveAuthorizationStatus: "separate_explicit_authorization_required",
	tasks: Object.freeze({
		taskOrder: P07_TASK_IDS,
		orders: Object.freeze({
			"p07-task-a": Object.freeze(["I0", "I1"] as const),
			"p07-task-b": Object.freeze(["I1", "I0"] as const),
		}),
		turnsPerTaskRun: 2 as const,
		externalModification: Object.freeze({
			timing: "between_turn_1_and_turn_2",
			equivalentAcrossProfilesWithinTask: true as const,
			description: "Runner applies the same frozen task-local fixture update to both profiles after turn 1.",
		}),
	}),
	executor: P07_EXECUTOR,
	profiles: P07_PROFILES,
	conceptualLevels: P07_CONCEPTUAL_LEVELS,
	mandatoryControls: P07_MANDATORY_CONTROLS,
	mandatoryCapabilityIds: Object.freeze([P07_MANDATORY_CAPABILITY_ID]),
	sessionPolicy: Object.freeze({
		freshSessionPerTaskRun: true as const,
		reuseBetweenTurnsWithinTaskRun: true as const,
		independentBetweenProfiles: true as const,
		independentBetweenTasks: true as const,
		sharedSessionAcrossArmsForbidden: true as const,
	}),
	shadowPolicy: Object.freeze({
		reuseExistingRecords: Object.freeze([
			"ShadowLearningRecommendationRecord",
			"PredictionRecord",
			"ShadowDeviationRecord",
			"SupervisedRecommendationProposal",
		]),
		frozenBeforeExecution: true as const,
		shadowOnlyZeroExecutionAuthority: true as const,
		autoApplyForbidden: true as const,
		activePredictorBehaviorModified: false as const,
		counterfactualsNeverMarkedObserved: true as const,
		noScalarCrossProviderCostFunction: true as const,
		proposalActions: Object.freeze([
			"keep_stock",
			"keep_assistance",
			"withdraw_optional_capability",
			"expand_assistance",
			"abstain_insufficient_evidence",
		] as const),
	}),
	ablationPolicy: Object.freeze({
		onlyOptionalCapabilitiesMayChange: true as const,
		mandatoryControlsProtected: true as const,
		previousManifestRestorationRequired: true as const,
		unauthorizedModificationsRejected: true as const,
		lowUsageDoesNotImplyDispensable: true as const,
		autonomousApplicationForbidden: true as const,
	}),
	revisionPolicy: Object.freeze({
		requestedModelAlias: P07_EXECUTOR.requestedModel,
		effectiveRevision: P07_EXECUTOR.effectiveModelRevision,
		revisionStatus: P07_EXECUTOR.revisionStatus,
		pinningDeclaration: P07_EXECUTOR.revisionPinningDeclaration,
		livePilotBlockedUntilReviewed: true as const,
		revisionMismatchNeverAutomaticallyEquivalent: true as const,
		blockingReason:
			"CommandCode effective model revision remains unknown (non-generative catalog evidence has no revision marker); P07-A live pilot is blocked until that limitation is reviewed and resolved.",
	}),
	budget: P07_A_BUDGET,
});

export interface P07TaskRunUsage {
	taskId: P07TaskId;
	profileId: P07ProfileId;
	turns: number;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	/** Observed provider quota delta for this task-run (cumulative across block, never copied unchanged). */
	providerUsagePp?: {
		commandcode: { shortPp: number | null; weeklyPp: number | null };
	};
}

export interface P07BlockUsageState {
	taskRunsStarted: number;
	turnsStarted: number;
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
	providerUsagePp: {
		commandcode: { shortPp: number | null; weeklyPp: number | null };
	};
}

export function createEmptyP07BlockUsage(): P07BlockUsageState {
	return {
		taskRunsStarted: 0,
		turnsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: { commandcode: { shortPp: 0, weeklyPp: 0 } },
	};
}

export function evaluateP07TaskRunUsage(
	usage: P07TaskRunUsage,
	budget: typeof P07_A_BUDGET = P07_A_BUDGET,
): string[] {
	const violations: string[] = [];
	const t = budget.taskRun;
	if (usage.turns > t.maxTurns) violations.push(`taskRun.turns ${usage.turns}>${t.maxTurns}`);
	if (usage.generativeProcesses > t.maxGenerativeProcesses) {
		violations.push(`taskRun.generativeProcesses ${usage.generativeProcesses}>${t.maxGenerativeProcesses}`);
	}
	if (usage.grossTokens > t.maxGrossTokens) {
		violations.push(`taskRun.grossTokens ${usage.grossTokens}>${t.maxGrossTokens}`);
	}
	if (usage.newTokens > t.maxNewTokens) {
		violations.push(`taskRun.newTokens ${usage.newTokens}>${t.maxNewTokens}`);
	}
	if (usage.wallClockMs > t.maxWallClockMs) {
		violations.push(`taskRun.wallClockMs ${usage.wallClockMs}>${t.maxWallClockMs}`);
	}
	if (usage.nativeActivityEvents > t.maxNativeActivityEvents) {
		violations.push(
			`taskRun.nativeActivityEvents ${usage.nativeActivityEvents}>${t.maxNativeActivityEvents}`,
		);
	}
	if (usage.additionalUsd !== budget.additionalUsd) {
		violations.push(`taskRun.additionalUsd ${usage.additionalUsd} must be ${budget.additionalUsd}`);
	}
	return violations;
}

export function addP07TaskRunUsage(
	block: P07BlockUsageState,
	usage: P07TaskRunUsage,
): P07BlockUsageState {
	const prev = block.providerUsagePp.commandcode;
	const delta = usage.providerUsagePp?.commandcode;
	const addPp = (
		base: number | null,
		inc: number | null | undefined,
	): number | null => {
		if (base === null || inc === null || inc === undefined) return inc === undefined ? base : null;
		return Math.round((base + inc) * 100) / 100;
	};
	return {
		...block,
		taskRunsStarted: block.taskRunsStarted + 1,
		turnsStarted: block.turnsStarted + usage.turns,
		generativeProcesses: block.generativeProcesses + usage.generativeProcesses,
		grossTokens: block.grossTokens + usage.grossTokens,
		newTokens: block.newTokens + usage.newTokens,
		wallClockMs: block.wallClockMs + usage.wallClockMs,
		nativeActivityEvents: block.nativeActivityEvents + usage.nativeActivityEvents,
		additionalUsd: block.additionalUsd + usage.additionalUsd,
		providerUsagePp: {
			commandcode: {
				shortPp: addPp(prev.shortPp, delta?.shortPp),
				weeklyPp: addPp(prev.weeklyPp, delta?.weeklyPp),
			},
		},
	};
}

export function evaluateP07BlockUsageCaps(
	block: P07BlockUsageState,
	budget: typeof P07_A_BUDGET = P07_A_BUDGET,
): string[] {
	const violations: string[] = [];
	const b = budget.block;
	if (block.taskRunsStarted > b.maxTaskRuns) violations.push(`block.maxTaskRuns ${block.taskRunsStarted}>${b.maxTaskRuns}`);
	if (block.turnsStarted > b.maxTurns) violations.push(`block.maxTurns ${block.turnsStarted}>${b.maxTurns}`);
	if (block.generativeProcesses > b.maxGenerativeProcesses) {
		violations.push(`block.maxGenerativeProcesses ${block.generativeProcesses}>${b.maxGenerativeProcesses}`);
	}
	if (block.grossTokens > b.maxGrossTokens) violations.push(`block.maxGrossTokens ${block.grossTokens}>${b.maxGrossTokens}`);
	if (block.newTokens > b.maxNewTokens) violations.push(`block.maxNewTokens ${block.newTokens}>${b.maxNewTokens}`);
	if (block.wallClockMs > b.maxWallClockMs) violations.push(`block.maxWallClockMs ${block.wallClockMs}>${b.maxWallClockMs}`);
	if (block.nativeActivityEvents > b.maxNativeActivityEvents) {
		violations.push(`block.maxNativeActivityEvents ${block.nativeActivityEvents}>${b.maxNativeActivityEvents}`);
	}
	if (block.additionalUsd !== budget.additionalUsd) {
		violations.push(`block.additionalUsd ${block.additionalUsd} must be ${budget.additionalUsd}`);
	}
	return violations;
}

export function readP07CommandCodeQuota(
	quota: QuotaSnapshot,
): { fresh: boolean; remaining5hPct: number | null; remainingWeeklyPct: number | null; reasons: string[] } {
	const reasons: string[] = [];
	if (quota.harness !== "commandcode") reasons.push(`expected commandcode quota harness, got ${quota.harness}`);
	if (quota.stale) reasons.push("quota snapshot is stale (fail closed)");
	if (quota.unknownReason !== null) reasons.push(`quota snapshot unknown: ${quota.unknownReason}`);
	let remaining5hPct: number | null = null;
	let remainingWeeklyPct: number | null = null;
	for (const meter of Object.values(quota.meters)) {
		const w5 = meter.windows["5h"];
		if (typeof w5?.remainingPercent === "number") {
			remaining5hPct =
				remaining5hPct === null ? w5.remainingPercent : Math.min(remaining5hPct, w5.remainingPercent);
		}
		const wk = meter.windows.week;
		if (typeof wk?.remainingPercent === "number") {
			remainingWeeklyPct =
				remainingWeeklyPct === null ? wk.remainingPercent : Math.min(remainingWeeklyPct, wk.remainingPercent);
		}
	}
	if (remaining5hPct === null) reasons.push("short-window remaining percent unknown (fail closed)");
	if (remainingWeeklyPct === null) reasons.push("weekly remaining percent unknown (fail closed)");
	return {
		fresh: !quota.stale && quota.unknownReason === null && quota.harness === "commandcode",
		remaining5hPct,
		remainingWeeklyPct,
		reasons,
	};
}

export interface P07BlockStartInput {
	taskId: P07TaskId;
	profileId: P07ProfileId;
	blockUsage: P07BlockUsageState;
	quota: QuotaSnapshot;
	completedRunKeys: readonly string[];
	priorControlFailure: boolean;
	newAuthorizationReference: string | null;
	priorAuthorizationReference?: string | null;
	priorRunId?: string | null;
	newRunId?: string | null;
}

export function p07RunKey(taskId: P07TaskId, profileId: P07ProfileId): string {
	return `${taskId}:${profileId}`;
}

export function evaluateP07GenerativeContinuationGate(input: {
	priorControlFailure: boolean;
	newAuthorizationReference: string | null;
	priorAuthorizationReference?: string | null;
	priorRunId?: string | null;
	newRunId?: string | null;
}): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!input.priorControlFailure) return { allowed: true, reasons };
	const nextAuth = (input.newAuthorizationReference ?? "").trim();
	if (!nextAuth) {
		reasons.push(
			"control_failure requires a new explicit operator authorization before any subsequent generative execution",
		);
	}
	if (input.priorAuthorizationReference && nextAuth && nextAuth === input.priorAuthorizationReference.trim()) {
		reasons.push("authorization after control_failure must be new and must not reuse the prior authorization reference");
	}
	if (input.priorRunId && input.newRunId && input.priorRunId.trim() === input.newRunId.trim()) {
		reasons.push("run after control_failure must use a new RunId");
	}
	return { allowed: reasons.length === 0, reasons };
}

export function evaluateP07BlockStart(
	input: P07BlockStartInput,
	budget: typeof P07_A_BUDGET = P07_A_BUDGET,
): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const key = p07RunKey(input.taskId, input.profileId);
	const plannedIndex = P07_A_RUN_ORDER.findIndex(
		(r) => r.taskId === input.taskId && r.profileId === input.profileId,
	);
	if (plannedIndex < 0) {
		reasons.push(`run ${key} is not part of the frozen P07-A four-run order`);
	}
	const completed = new Set(input.completedRunKeys);
	if (completed.has(key)) {
		reasons.push(`${key} already completed in this block; no automatic/duplicate retry`);
	}
	if (plannedIndex >= 0) {
		const preceding = P07_A_RUN_ORDER.slice(0, plannedIndex).map((r) => p07RunKey(r.taskId, r.profileId));
		for (const prev of preceding) {
			if (!completed.has(prev)) {
				reasons.push(`frozen order requires ${prev} before ${key}`);
			}
		}
		const later = P07_A_RUN_ORDER.slice(plannedIndex + 1).map((r) => p07RunKey(r.taskId, r.profileId));
		for (const laterKey of later) {
			if (completed.has(laterKey)) {
				reasons.push(`frozen order invalid: later run ${laterKey} already marked completed`);
			}
		}
	}
	const u = input.blockUsage;
	const b = budget.block;
	if (u.taskRunsStarted >= b.maxTaskRuns) reasons.push(`block.maxTaskRuns reached (${u.taskRunsStarted}/${b.maxTaskRuns})`);
	if (u.turnsStarted >= b.maxTurns) reasons.push(`block.maxTurns reached (${u.turnsStarted}/${b.maxTurns})`);
	if (u.generativeProcesses >= b.maxGenerativeProcesses) reasons.push("block.maxGenerativeProcesses reached");
	if (u.grossTokens >= b.maxGrossTokens) reasons.push("block.maxGrossTokens reached");
	if (u.newTokens >= b.maxNewTokens) reasons.push("block.maxNewTokens reached");
	if (u.wallClockMs >= b.maxWallClockMs) reasons.push("block.maxWallClockMs reached");
	if (u.nativeActivityEvents >= b.maxNativeActivityEvents) reasons.push("block.maxNativeActivityEvents reached");
	if (u.additionalUsd !== budget.additionalUsd) reasons.push("additional USD outlay must remain 0");
	const quota = readP07CommandCodeQuota(input.quota);
	if (!quota.fresh) reasons.push(...quota.reasons);
	const cap = budget.providerCapsPerBlock.commandcode;
	const used = u.providerUsagePp.commandcode;
	if (used.shortPp === null || used.weeklyPp === null) {
		reasons.push("commandcode quota usage unknown (fail closed)");
	} else {
		if (used.shortPp < 0 || used.weeklyPp < 0) reasons.push("commandcode quota usage negative/ambiguous");
		if (used.shortPp >= cap.max5hPp) reasons.push("commandcode block short-window cap already reached");
		if (used.weeklyPp >= cap.maxWeeklyPp) reasons.push("commandcode block weekly cap already reached");
		if (quota.remaining5hPct !== null && quota.remainingWeeklyPct !== null) {
			const remainingAllowanceShort = Math.max(0, cap.max5hPp - used.shortPp);
			const remainingAllowanceWeekly = Math.max(0, cap.maxWeeklyPp - used.weeklyPp);
			if (quota.remaining5hPct - remainingAllowanceShort < budget.reserve5hPct) {
				reasons.push("commandcode short-window reserve margin insufficient for remaining block allowance");
			}
			if (quota.remainingWeeklyPct - remainingAllowanceWeekly < budget.reserveWeeklyPct) {
				reasons.push("commandcode weekly reserve margin insufficient for remaining block allowance");
			}
		}
	}
	const continuation = evaluateP07GenerativeContinuationGate({
		priorControlFailure: input.priorControlFailure,
		newAuthorizationReference: input.newAuthorizationReference,
		priorAuthorizationReference: input.priorAuthorizationReference,
		priorRunId: input.priorRunId,
		newRunId: input.newRunId,
	});
	reasons.push(...continuation.reasons);
	return { allowed: reasons.length === 0, reasons };
}

export interface P07RevisionObservation {
	readonly requestedModelAlias: string;
	readonly effectiveRevision: string | null;
	readonly revisionStatus: "known" | "unknown";
	readonly source: string;
	readonly observedAt: string;
	readonly liveInferenceUsed: boolean;
}

export interface P07RevisionPolicyObservation {
	readonly requestedModelAlias: string;
	readonly effectiveRevision: string | null;
	readonly revisionStatus: "known" | "unknown";
	readonly pinningDeclaration: "pinned" | "not_pinned_unknown";
}

function normalizeRevisionValue(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null;
	const t = value.trim().toLowerCase();
	return t.length > 0 && t !== "unknown" ? t : null;
}

export function evaluateP07RevisionGate(
	policyRevision: P07RevisionPolicyObservation,
	observed: P07RevisionObservation,
): { allowed: boolean; reasons: string[]; checks: Record<string, boolean> } {
	const reasons: string[] = [];
	const policyRev = normalizeRevisionValue(policyRevision.effectiveRevision);
	const observedRev = normalizeRevisionValue(observed.effectiveRevision);
	if (observed.liveInferenceUsed) {
		reasons.push("revision observation used generative inference; non-generative preflight evidence is required");
	}
	if (policyRevision.revisionStatus !== "known" || policyRev === null) {
		reasons.push(
			"policy effective model revision is unknown and must not be declared pinned; live P07-A remains blocked until reviewed",
		);
	}
	if (observed.revisionStatus !== "known" || observedRev === null) {
		reasons.push("observed effective model revision is unknown; live execution fails closed");
	}
	if (policyRev !== null && observedRev !== null && policyRev !== observedRev) {
		reasons.push(
			`effective model revision changed/mismatched (policy=${policyRev}, observed=${observedRev}); revisions are never treated as automatically equivalent`,
		);
	}
	if (
		policyRevision.pinningDeclaration === "pinned" &&
		(policyRev === null || observedRev === null)
	) {
		reasons.push("cannot declare revision pinned without a known effective revision");
	}
	const checks = {
		observation_non_generative: !observed.liveInferenceUsed,
		policy_revision_known: policyRevision.revisionStatus === "known" && policyRev !== null,
		observed_revision_known: observed.revisionStatus === "known" && observedRev !== null,
		effective_revision_matches_policy:
			policyRev !== null && observedRev !== null && policyRev === observedRev,
		requested_alias_matches: observed.requestedModelAlias === policyRevision.requestedModelAlias,
	};
	if (!checks.requested_alias_matches) {
		reasons.push(
			`requested model alias mismatch (policy=${policyRevision.requestedModelAlias}, observed=${observed.requestedModelAlias})`,
		);
	}
	return { allowed: reasons.length === 0, reasons, checks };
}

export function evaluateP07RevisionContinuity(
	expectedRevision: string | null,
	observedTurnRevisions: readonly (string | null | undefined)[],
): { allowed: boolean; reasons: string[] } {
	const expected = normalizeRevisionValue(expectedRevision);
	const reasons: string[] = [];
	if (expected === null) {
		reasons.push("expected effective model revision is unknown; fail closed");
	}
	if (observedTurnRevisions.length === 0) reasons.push("no observed turn revisions recorded");
	for (let i = 0; i < observedTurnRevisions.length; i++) {
		const actual = normalizeRevisionValue(observedTurnRevisions[i] ?? null);
		if (actual === null) {
			reasons.push(`turn ${i + 1} effective model revision unknown; fail closed`);
		} else if (expected !== null && actual !== expected) {
			reasons.push(
				`turn ${i + 1} effective model revision changed from ${expected} to ${actual}; stop block and require review`,
			);
		}
	}
	return { allowed: reasons.length === 0, reasons };
}

export function canonicalizeP07Json(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalizeP07Json(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeP07Json(obj[k])}`).join(",")}}`;
}

export function sha256P07Canonical(value: unknown): string {
	return createHash("sha256").update(canonicalizeP07Json(value)).digest("hex");
}

export function sha256P07Text(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function deepFreezeP07<T>(value: T): T {
	if (value === null || typeof value !== "object") return value;
	Object.freeze(value);
	for (const nested of Object.values(value as Record<string, unknown>)) {
		if (nested !== null && typeof nested === "object" && !Object.isFrozen(nested)) {
			deepFreezeP07(nested);
		}
	}
	return value;
}

export function assertP07RunIsolation(
	runs: ReadonlyArray<{
		taskId: P07TaskId;
		profileId: P07ProfileId;
		workspaceDir: string;
		stateRootDir: string;
		homeDir: string;
		iduHome: string;
		engramDataDir: string;
	}>,
	rootDir: string,
): { isolated: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const fields = ["workspaceDir", "stateRootDir", "homeDir", "iduHome", "engramDataDir"] as const;
	for (const field of fields) {
		const seen = new Set<string>();
		for (const run of runs) {
			const val = run[field].trim().toLowerCase();
			if (seen.has(val)) {
				reasons.push(`duplicate ${field} for ${run.taskId}/${run.profileId}: ${run[field]}`);
			}
			seen.add(val);
			if (!val.startsWith(rootDir.trim().toLowerCase())) {
				reasons.push(`${field} outside P07 readiness root for ${run.taskId}/${run.profileId}`);
			}
		}
	}
	const keys = new Set<string>();
	for (const run of runs) {
		const k = `${run.taskId}:${run.profileId}`;
		if (keys.has(k)) reasons.push(`duplicate task/profile run ${k}`);
		keys.add(k);
	}
	return { isolated: reasons.length === 0, reasons };
}
