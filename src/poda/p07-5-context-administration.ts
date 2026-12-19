/**
 * PODA P07.5 - operational Cerebelo context administration v1.
 *
 * Reuses the preserved context/compaction contract, the Pi native occupancy
 * observation, plan-economics pricing lookup and routing-advisor cache-switch
 * economics. It operates at the controller dispatch boundary: it evaluates
 * technical context availability and precautionary economic admission before a
 * dispatch, and either continues the session, selects a controller-owned
 * checkpoint transition to a fresh session, or stops in a controlled manner.
 *
 * Pi 1.10.0 exposes extension hooks (`context`, `context_with_system`,
 * `before_provider_request`, `session_before_compact`, ...), but PODA's
 * authorized P07.5 Docker executor does not register an adaptive extension and
 * any such change would alter the bound executor identity/authorization. No
 * in-process mutation is invented: the controller closes the dispatch boundary
 * and hands the decision back to the controller-owned continuity mechanism.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planPodaInputTokens, type PodaPlannedAnchor } from "./p07-5-input-estimate.js";
import { lookupModelPrice } from "../optimizer/plan-economics.js";
import {
	computeCacheSwitchEconomics,
	type CacheSwitchEconomicsResult,
	type ProviderCachePricing,
} from "../routing-advisor.js";
import type { CrossExecutorHandoffCategory } from "./types.js";
import {
	PODA_CEREBELO_CONTEXT_DECISION_CONTRACT,
	PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
	PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
	PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
	type PodaCerebeloContextAction,
	type PodaContextUsageObservation,
} from "./p07-5-context-compaction-contract.js";

export const PODA_INPUT_TEMPLATE_OVERHEAD_TOKENS = 64;
export const PODA_ADMISSION_SAFETY_MARGIN_TOKENS = 128;
export const PODA_INPUT_ADMISSION_POLICY =
	"no_verified_provider_tokenizer_bound; precautionary byte ceiling plus template overhead; not a guaranteed token upper bound";

/** Pi 1.10.0 native hooks inspected from the installed package documentation/types. */
export const PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED = Object.freeze([
	"context",
	"context_with_system",
	"before_provider_request",
	"before_agent_start",
	"turn_end",
	"session_before_compact",
	"session_compact",
	"session_compact_failed",
	"tool_call",
	"tool_result",
	"compaction_start",
	"compaction_end",
] as const);

export const PODA_PI_CONTEXT_ADMIN_LIMITATION =
	"Pi 1.10.0 supports in-process extension hooks, but the authorized P07.5 Docker executor runs Pi with a fixed mission-bound identity and no adaptive extension registered. Enabling or injecting such an extension would change the bound executor behaviour/identity and requires a new explicit authorization. Therefore no in-process selective reduction or compaction trigger is performed; the controller decides at the dispatch boundary and Pi native automatic compaction remains untouched and only observed.";

export const PODA_CONTEXT_ADMIN_ACTION_STATUS = Object.freeze({
	continue_session: "implemented_controller_dispatch",
	reduce_context: "implemented_controller_checkpoint_and_fresh_session_not_in_process_mutation",
	compact: "proposed_only_native_pi_auto_compaction_untouched",
	recover_from_engram: "proposed_only_local_checkpoint_fallback_used_when_engram_unavailable",
	adjust_effort_or_output: "proposed_only_no_silent_config_or_identity_change",
	stop: "implemented_controlled_stop",
} as const);

export function resolvePodaProviderCachePricing(params: {
	readonly modelProfile: string | null;
	readonly override?: ProviderCachePricing | null;
}): ProviderCachePricing {
	if (params.override) return { ...params.override };
	const model = params.modelProfile?.trim() || "unknown";
	const price = params.modelProfile ? lookupModelPrice(params.modelProfile, { allowStale: true }) : null;
	return {
		provider: model.includes("/") ? model.slice(0, model.indexOf("/")) : "unknown",
		model,
		inputUsdPerMTok: price?.inputPer1M ?? null,
		cacheReadUsdPerMTok: price?.cacheReadPer1M ?? null,
		cacheWriteUsdPerMTok: null,
		cacheWriteMode: "unknown",
		effortChangeInvalidatesCache: "unknown",
		pricingVerifiedAt: null,
	};
}

export interface PodaContextAdminBudgetState {
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
	readonly settledGrossTokens: number;
	readonly settledNewTokens: number;
	readonly pendingReservedGrossTokens?: number;
	readonly pendingReservedNewTokens?: number;
	readonly maxTurns?: number | null;
	readonly turnsUsed?: number | null;
	readonly maxProcesses?: number | null;
	readonly processesUsed?: number | null;
}

export interface PodaContextAdminWorkUnit {
	readonly id: string;
	readonly criterionRef?: string | null;
	readonly description?: string | null;
	readonly minimumOutputTokens: number;
	readonly mandatoryInstructions: readonly string[];
}

export interface PodaContinuityFileState {
	readonly path: string;
	readonly status: "added" | "modified" | "deleted" | "unchanged" | "unknown";
	readonly sha256: string | null;
	readonly sizeBytes: number | null;
}

export interface PodaContinuityCheckpoint {
	readonly schemaVersion: 1;
	readonly checkpointId: string;
	readonly createdAt: string;
	readonly missionId: string;
	readonly workUnitId: string;
	readonly objective: string;
	readonly completedWork: readonly string[];
	readonly pendingWork: readonly string[];
	readonly fileStates: readonly PodaContinuityFileState[];
	readonly verifiedDecisions: readonly string[];
	readonly pendingDefects: readonly string[];
	readonly mandatoryInstructions: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly memoryProvenance: {
		readonly scope: "mission";
		readonly source: "engram" | "local_checkpoint";
		readonly available: boolean;
		readonly limitation: string | null;
		readonly controllerOwnedWrite: true;
	};
	readonly renderedContext: string;
	readonly artifactSha256: string;
}

export interface PodaContinuityCheckpointBuildInput {
	readonly missionId: string;
	readonly workUnitId: string;
	readonly objective: string;
	readonly completedWork?: readonly string[];
	readonly pendingWork?: readonly string[];
	readonly fileStates?: readonly PodaContinuityFileState[];
	readonly verifiedDecisions?: readonly string[];
	readonly pendingDefects?: readonly string[];
	readonly mandatoryInstructions?: readonly string[];
	readonly evidenceRefs?: readonly string[];
	readonly engramRecovery?: {
		readonly available: boolean;
		readonly limitation?: string | null;
		readonly notes?: readonly { readonly id?: string; readonly summary: string }[];
	} | null;
	readonly createdAt?: string;
	readonly checkpointId?: string;
}

function renderContinuityCheckpointBlock(params: {
	readonly objective: string;
	readonly completedWork: readonly string[];
	readonly pendingWork: readonly string[];
	readonly fileStates: readonly PodaContinuityFileState[];
	readonly verifiedDecisions: readonly string[];
	readonly pendingDefects: readonly string[];
	readonly mandatoryInstructions: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly memoryProvenance: PodaContinuityCheckpoint["memoryProvenance"];
}): string {
	const list = (items: readonly string[]): string =>
		items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : "- none recorded";
	const files =
		params.fileStates.length > 0
			? params.fileStates
					.map(
						(file) =>
							`- ${file.path} | status=${file.status} | sha256=${file.sha256 ?? "unknown"} | size=${file.sizeBytes ?? "unknown"}`,
					)
					.join("\n")
			: "- none recorded";
	return [
		"## OBJECTIVE",
		`- ${params.objective}`,
		"## COMPLETED_WORK",
		list(params.completedWork),
		"## PENDING_WORK",
		list(params.pendingWork),
		"## FILE_STATES",
		files,
		"## VERIFIED_DECISIONS",
		list(params.verifiedDecisions),
		"## PENDING_DEFECTS",
		list(params.pendingDefects),
		"## MANDATORY_INSTRUCTIONS",
		list(params.mandatoryInstructions),
		"## EVIDENCE_REFS",
		list(params.evidenceRefs),
		"## MEMORY_PROVENANCE",
		`- scope=${params.memoryProvenance.scope} source=${params.memoryProvenance.source} available=${params.memoryProvenance.available} controllerOwnedWrite=true limitation=${params.memoryProvenance.limitation ?? "none"}`,
	].join("\n");
}

export function buildPodaContinuityCheckpoint(
	input: PodaContinuityCheckpointBuildInput,
): PodaContinuityCheckpoint {
	const createdAt = input.createdAt ?? new Date().toISOString();
	const checkpointId = input.checkpointId ?? `checkpoint-${randomUUID().slice(0, 8)}`;
	const completedWork = Object.freeze([...(input.completedWork ?? [])]);
	const pendingWork = Object.freeze([...(input.pendingWork ?? [])]);
	const fileStates = Object.freeze(
		(input.fileStates ?? []).map((file) => Object.freeze({ ...file })),
	);
	const verifiedDecisions = Object.freeze([...(input.verifiedDecisions ?? [])]);
	const pendingDefects = Object.freeze([...(input.pendingDefects ?? [])]);
	const mandatoryInstructions = Object.freeze([...(input.mandatoryInstructions ?? [])]);
	const evidenceRefs = Object.freeze([...(input.evidenceRefs ?? [])]);
	const engramAvailable = input.engramRecovery?.available === true;
	const memoryProvenance = Object.freeze({
		scope: "mission" as const,
		source: engramAvailable ? ("engram" as const) : ("local_checkpoint" as const),
		available: engramAvailable,
		limitation: engramAvailable
			? input.engramRecovery?.limitation ?? null
			: input.engramRecovery?.limitation ??
				"Engram recovery is not mounted under P07.5 mission conditions; the controller uses the authorized local mission checkpoint and declares this limitation.",
		controllerOwnedWrite: true as const,
	});
	const renderedContext = renderContinuityCheckpointBlock({
		objective: input.objective,
		completedWork,
		pendingWork,
		fileStates,
		verifiedDecisions,
		pendingDefects,
		mandatoryInstructions,
		evidenceRefs,
		memoryProvenance,
	});
	const payload = {
		schemaVersion: 1 as const,
		checkpointId,
		createdAt,
		missionId: input.missionId,
		workUnitId: input.workUnitId,
		objective: input.objective,
		completedWork,
		pendingWork,
		fileStates,
		verifiedDecisions,
		pendingDefects,
		mandatoryInstructions,
		evidenceRefs,
		memoryProvenance,
		renderedContext,
	};
	return Object.freeze({
		...payload,
		artifactSha256: sha256Text(JSON.stringify(payload)),
	});
}

function sha256Text(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export function validatePodaContinuityCheckpoint(params: {
	readonly checkpoint: PodaContinuityCheckpoint;
	readonly mandatoryInstructions: readonly string[];
}): {
	readonly valid: boolean;
	readonly missingMandatoryInstructions: readonly string[];
	readonly reasons: readonly string[];
} {
	const reasons: string[] = [];
	const missingMandatoryInstructions = params.mandatoryInstructions.filter(
		(instruction) => !params.checkpoint.renderedContext.includes(instruction),
	);
	if (missingMandatoryInstructions.length > 0) {
		reasons.push("mandatory instructions lost from reduced context");
	}
	if (!params.checkpoint.objective.trim()) reasons.push("checkpoint objective missing");
	if (params.checkpoint.memoryProvenance.controllerOwnedWrite !== true) {
		reasons.push("checkpoint must be controller-owned");
	}
	return {
		valid: reasons.length === 0,
		missingMandatoryInstructions,
		reasons,
	};
}

export function savePodaContinuityCheckpoint(params: {
	readonly missionDir: string;
	readonly checkpoint: PodaContinuityCheckpoint;
}): string {
	const dir = join(params.missionDir, "memory", "checkpoints");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${params.checkpoint.checkpointId}.json`);
	writeFileSync(file, `${JSON.stringify(params.checkpoint, null, 2)}\n`, "utf8");
	return file;
}

export function continuityCheckpointToControllerHandoffInputs(
	checkpoint: PodaContinuityCheckpoint,
): {
	readonly acceptedDecisions: string[];
	readonly taskRestrictions: string[];
	readonly relevantFacts: string[];
	readonly pendingTasks: string[];
	readonly handoffPolicy: {
		readonly allowTransferOnSwitch: true;
		readonly maxChars: null;
		readonly requiredCategories: CrossExecutorHandoffCategory[];
	};
} {
	return {
		acceptedDecisions: [
			`Objective: ${checkpoint.objective}`,
			...checkpoint.verifiedDecisions,
		],
		taskRestrictions: [...checkpoint.mandatoryInstructions],
		relevantFacts: [
			...checkpoint.fileStates.map(
				(file) => `${file.path} sha256=${file.sha256 ?? "unknown"} status=${file.status}`,
			),
			...checkpoint.evidenceRefs.map((ref) => `evidence ${ref}`),
			`memory provenance: ${checkpoint.memoryProvenance.source} scope=${checkpoint.memoryProvenance.scope} available=${checkpoint.memoryProvenance.available}`,
		],
		pendingTasks: [...checkpoint.pendingWork, ...checkpoint.pendingDefects],
		handoffPolicy: {
			allowTransferOnSwitch: true,
			maxChars: null,
			requiredCategories: [
				"original_requirements",
				"accepted_decisions",
				"restrictions_and_policies",
				"changes_made",
				"verifications_run",
				"pending_tasks",
				"relevant_facts",
			],
		},
	};
}

export interface PodaContextAdminReducedContextCandidate {
	readonly kind: "selective_checkpoint_transition";
	readonly plannedRequestBytes: number;
	readonly renderedContext: string;
	readonly checkpoint: PodaContinuityCheckpoint;
	readonly minimumOutputTokens?: number;
}

export interface PodaContextAdministrationInput {
	readonly decisionPoint: "before_dispatch" | "before_request";
	readonly workUnit: PodaContextAdminWorkUnit;
	readonly contextObservation: PodaContextUsageObservation;
	readonly configuredContextWindowTokens?: number;
	readonly plannedRequestBytes: number;
	readonly plannedRequestBytesSource?: string | null;
	readonly budget: PodaContextAdminBudgetState;
	readonly mandatoryInstructions?: readonly string[];
	readonly reducedContextCandidate?: PodaContextAdminReducedContextCandidate | null;
	readonly engramRecovery?: {
		readonly available: boolean;
		readonly limitation?: string | null;
		readonly notes?: readonly { readonly id?: string; readonly summary: string }[];
	} | null;
	/** Mission thresholds of the preventive broker pause; they only make admission stricter. */
	readonly preventive?: {
		readonly bodyWatermarkBytes: number | null;
		readonly minimumUsefulOutputTokens: number | null;
		/** The retained session was paused before sending anything: do not resume it. */
		readonly requireFreshSession?: boolean;
	} | null;
	/** Last request of the retained session that can anchor the estimate of the broker. Absent: one token per byte. */
	readonly retainedAnchor?: PodaPlannedAnchor | null;
	readonly cache?: {
		readonly observedCachedTokens?: number | null;
		readonly modelProfile?: string | null;
		readonly currentPricing?: ProviderCachePricing | null;
		readonly targetPricing?: ProviderCachePricing | null;
	} | null;
	readonly piIntegration?: {
		readonly nativeHooksInspected?: readonly string[];
		readonly safeInProcessInterventionAvailable?: boolean;
		readonly limitation?: string | null;
	} | null;
}

export interface PodaContextAdmissionEvaluation {
	readonly inputCeilingTokens: number;
	readonly minimumOutputTokens: number;
	readonly remainingGrossTokens: number;
	readonly remainingNewTokens: number;
	readonly admissibleOutputGross: number;
	readonly admissibleOutputNew: number;
	readonly admissibleOutputTokens: number;
	readonly requiredGrossTokens: number;
	readonly requiredNewTokens: number;
	readonly admissible: boolean;
	readonly reason: string;
	readonly request7Formula?: {
		readonly maxNewTokens: number;
		readonly settledNewTokens: number;
		readonly reservedNewTokens: number;
		readonly inputCeilingTokens: number;
		readonly safetyMarginTokens: number;
		readonly result: number;
	} | null;
}

function evaluateEconomicAdmission(params: {
	readonly plannedRequestBytes: number;
	readonly minimumOutputTokens: number;
	readonly budget: PodaContextAdminBudgetState;
	readonly bodyWatermarkBytes?: number | null;
	readonly includeRequest7Formula?: boolean;
	readonly anchor?: PodaPlannedAnchor | null;
}): PodaContextAdmissionEvaluation {
	const inputCeilingTokens = planPodaInputTokens(params.plannedRequestBytes, params.anchor ?? null) + PODA_INPUT_TEMPLATE_OVERHEAD_TOKENS;
	const minimumOutputTokens = Math.max(1, Math.floor(params.minimumOutputTokens || 1));
	const reservedGross = params.budget.pendingReservedGrossTokens ?? 0;
	const reservedNew = params.budget.pendingReservedNewTokens ?? 0;
	const remainingGrossTokens =
		params.budget.maxGrossTokens - params.budget.settledGrossTokens - reservedGross;
	const remainingNewTokens =
		params.budget.maxNewTokens - params.budget.settledNewTokens - reservedNew;
	const admissibleOutputGross = Math.floor(
		remainingGrossTokens - inputCeilingTokens - PODA_ADMISSION_SAFETY_MARGIN_TOKENS,
	);
	const admissibleOutputNew = Math.floor(
		remainingNewTokens - inputCeilingTokens - PODA_ADMISSION_SAFETY_MARGIN_TOKENS,
	);
	const admissibleOutputTokens = Math.min(admissibleOutputGross, admissibleOutputNew);
	const overWatermark =
		typeof params.bodyWatermarkBytes === "number" &&
		params.plannedRequestBytes > params.bodyWatermarkBytes;
	const admissible = admissibleOutputTokens >= minimumOutputTokens && !overWatermark;
	const reason = admissible
		? "admissible"
		: overWatermark && admissibleOutputTokens >= minimumOutputTokens
			? "planned_request_above_preventive_body_watermark"
			: admissibleOutputTokens < 1
			? "insufficient_admission_margin_after_precautionary_input_ceiling_and_safety_reserve"
			: "admissible_output_below_minimum_needed_for_next_work_unit";
	return Object.freeze({
		inputCeilingTokens,
		minimumOutputTokens,
		remainingGrossTokens,
		remainingNewTokens,
		admissibleOutputGross,
		admissibleOutputNew,
		admissibleOutputTokens,
		requiredGrossTokens: inputCeilingTokens + minimumOutputTokens,
		requiredNewTokens: inputCeilingTokens + minimumOutputTokens,
		admissible,
		reason,
		request7Formula: params.includeRequest7Formula
			? Object.freeze({
					maxNewTokens: params.budget.maxNewTokens,
					settledNewTokens: params.budget.settledNewTokens,
					reservedNewTokens: reservedNew,
					inputCeilingTokens,
					safetyMarginTokens: PODA_ADMISSION_SAFETY_MARGIN_TOKENS,
					result: admissibleOutputNew,
				})
			: null,
	});
}

export interface PodaContextAdministrationDecision {
	readonly schemaVersion: 1;
	readonly decisionPoint: "before_dispatch" | "before_request";
	readonly contractAction: PodaCerebeloContextAction;
	readonly action: PodaCerebeloContextAction;
	readonly executableNow: boolean;
	readonly contractActionImplemented: boolean;
	readonly actionStatus: string;
	readonly technical: {
		readonly observedContextTokens: number | null;
		readonly configuredContextWindowTokens: number;
		readonly verifiedContextWindowTokens: null;
		readonly nearCompactionThreshold: boolean | null;
		readonly inputCeilingTokens: number;
		readonly technicalContextAvailable: boolean;
		readonly technicalVersusEconomic:
			| "technically_available_economically_admissible"
			| "technically_available_economically_inadmissible"
			| "technically_unavailable";
		readonly nativeCompactionEventsCount: number;
		readonly piNativeAutoCompactionThresholdTokens: number;
		readonly piNativeCompactionReserveTokens: number;
	};
	readonly economic: PodaContextAdmissionEvaluation;
	readonly cacheEconomics: CacheSwitchEconomicsResult | null;
	readonly cacheLossPotentialTokens: number | null;
	readonly reducedContext: {
		readonly provided: boolean;
		readonly accepted: boolean;
		readonly missingMandatoryInstructions: readonly string[];
		readonly admission: PodaContextAdmissionEvaluation | null;
		readonly technicalContextAvailable: boolean | null;
		readonly reasons: readonly string[];
	} | null;
	readonly piIntegration: {
		readonly nativeHooksInspected: readonly string[];
		readonly safeInProcessInterventionAvailable: boolean;
		readonly controllerDispatchBoundaryRequired: boolean;
		readonly limitation: string;
	};
	readonly engramRecovery: {
		readonly available: boolean;
		readonly usedLocalCheckpointFallback: boolean;
		readonly limitation: string | null;
	};
	readonly reasons: readonly string[];
	readonly noRepeatUnchanged: true;
}

export function evaluatePodaContextAdministration(
	input: PodaContextAdministrationInput,
): PodaContextAdministrationDecision {
	const configuredWindow =
		input.configuredContextWindowTokens ?? PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS;
	const observedContextTokens = input.contextObservation.observedContextTokens;
	const mandatoryInstructions =
		input.mandatoryInstructions && input.mandatoryInstructions.length > 0
			? input.mandatoryInstructions
			: input.workUnit.mandatoryInstructions;
	const bodyWatermarkBytes = input.preventive?.bodyWatermarkBytes ?? null;
	const withUsefulMinimum = (minimumOutputTokens: number): number =>
		Math.max(minimumOutputTokens, input.preventive?.minimumUsefulOutputTokens ?? 0);
	const freshSessionRequired = input.preventive?.requireFreshSession === true;
	const currentEconomic = evaluateEconomicAdmission({
		plannedRequestBytes: input.plannedRequestBytes,
		minimumOutputTokens: withUsefulMinimum(input.workUnit.minimumOutputTokens),
		bodyWatermarkBytes,
		anchor: input.retainedAnchor,
		budget: input.budget,
		includeRequest7Formula: true,
	});
	const technicallyAvailable =
		Number.isFinite(input.plannedRequestBytes) &&
		input.plannedRequestBytes > 0 &&
		currentEconomic.inputCeilingTokens <= configuredWindow &&
		(observedContextTokens === null || observedContextTokens <= configuredWindow);
	const technicalVersusEconomic: PodaContextAdministrationDecision["technical"]["technicalVersusEconomic"] =
		!technicallyAvailable
			? "technically_unavailable"
			: currentEconomic.admissible
				? "technically_available_economically_admissible"
				: "technically_available_economically_inadmissible";
	const prefixTokens =
		typeof input.cache?.observedCachedTokens === "number" &&
		Number.isFinite(input.cache.observedCachedTokens) &&
		input.cache.observedCachedTokens > 0
			? input.cache.observedCachedTokens
			: observedContextTokens;
	const currentPricing = resolvePodaProviderCachePricing({
		modelProfile: input.cache?.modelProfile ?? null,
		override: input.cache?.currentPricing ?? null,
	});
	const targetPricing = resolvePodaProviderCachePricing({
		modelProfile: input.cache?.modelProfile ?? null,
		override: input.cache?.targetPricing ?? input.cache?.currentPricing ?? null,
	});
	const cacheEconomics = computeCacheSwitchEconomics({
		prefixTokens,
		currentPricing,
		targetPricing,
		startupUsdEq: 0,
		sessionSwitchUsdEq: 0,
		contextRebuildUsdEq: null,
	});
	const engramAvailable = input.engramRecovery?.available === true;
	const engramLimitation = engramAvailable
		? input.engramRecovery?.limitation ?? null
		: `${
				input.engramRecovery?.limitation ??
				"Engram recovery is not mounted under P07.5 mission conditions"
			}; using authorized local checkpoint fallback with limitation declared.`;
	const nativeHooksInspected =
		input.piIntegration?.nativeHooksInspected ?? PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED;
	const safeInProcessInterventionAvailable =
		input.piIntegration?.safeInProcessInterventionAvailable === true;
	const piLimitation = input.piIntegration?.limitation ?? PODA_PI_CONTEXT_ADMIN_LIMITATION;
	const base = {
		schemaVersion: 1 as const,
		decisionPoint: input.decisionPoint,
		technical: Object.freeze({
			observedContextTokens,
			configuredContextWindowTokens: configuredWindow,
			verifiedContextWindowTokens: null,
			nearCompactionThreshold: input.contextObservation.nearCompactionThreshold,
			inputCeilingTokens: currentEconomic.inputCeilingTokens,
			technicalContextAvailable: technicallyAvailable,
			technicalVersusEconomic,
			nativeCompactionEventsCount: input.contextObservation.nativeCompactionEvents.length,
			piNativeAutoCompactionThresholdTokens: PODA_PI_AUTO_COMPACTION_THRESHOLD_TOKENS,
			piNativeCompactionReserveTokens: PODA_PI_DEFAULT_COMPACTION_RESERVE_TOKENS,
		}),
		economic: currentEconomic,
		cacheEconomics,
		cacheLossPotentialTokens: prefixTokens,
		piIntegration: Object.freeze({
			nativeHooksInspected: Object.freeze([...nativeHooksInspected]),
			safeInProcessInterventionAvailable,
			controllerDispatchBoundaryRequired: !safeInProcessInterventionAvailable,
			limitation: piLimitation,
		}),
		engramRecovery: Object.freeze({
			available: engramAvailable,
			usedLocalCheckpointFallback: !engramAvailable,
			limitation: engramLimitation,
		}),
		noRepeatUnchanged: true as const,
	};
	const makeDecision = (
		action: PodaCerebeloContextAction,
		executableNow: boolean,
		reasons: readonly string[],
		reducedContext: PodaContextAdministrationDecision["reducedContext"] = null,
	): PodaContextAdministrationDecision =>
		Object.freeze({
			...base,
			contractAction: action,
			action,
			executableNow,
			contractActionImplemented:
				action === "continue_session" || action === "reduce_context" || action === "stop",
			actionStatus: PODA_CONTEXT_ADMIN_ACTION_STATUS[action],
			reducedContext,
			reasons: Object.freeze([...reasons]),
		});

	if (technicallyAvailable && currentEconomic.admissible && !freshSessionRequired) {
		const reasons = [
			"precautionary admission margin is sufficient for the next work unit",
		];
		if (input.contextObservation.nearCompactionThreshold === true) {
			reasons.push(
				"observed context is past Pi native auto-compaction threshold; Pi native compaction remains untouched and only observed",
			);
		}
		return makeDecision("continue_session", true, reasons);
	}

	const combinedReasons: string[] = [];
	if (!technicallyAvailable) {
		combinedReasons.push("configured/observed context window cannot fit the estimated request");
	} else if (currentEconomic.admissible) {
		combinedReasons.push("the retained session was paused before sending any request; it is not resumed");
	} else if (currentEconomic.reason === "planned_request_above_preventive_body_watermark") {
		combinedReasons.push(
			`the next request of the retained session (${input.plannedRequestBytes} bytes) would exceed the preventive body watermark (${bodyWatermarkBytes} bytes)`,
		);
	} else {
		combinedReasons.push(
			"context may be technically available but the next request is economically inadmissible under precautionary admission",
		);
	}
	combinedReasons.push(
		`precautionary admission: remainingNew=${currentEconomic.remainingNewTokens}, inputCeiling=${currentEconomic.inputCeilingTokens}, safetyMargin=${PODA_ADMISSION_SAFETY_MARGIN_TOKENS}, admissibleOutputNew=${currentEconomic.admissibleOutputNew}, minimumOutput=${currentEconomic.minimumOutputTokens}`,
	);

	if (input.reducedContextCandidate) {
		const candidate = input.reducedContextCandidate;
		const mandatoryValidation = mandatoryInstructions.filter(
			(instruction) => !candidate.renderedContext.includes(instruction),
		);
		if (mandatoryValidation.length > 0) {
			combinedReasons.push(
				"selective reduction rejected: mandatory instructions would be lost",
			);
			return makeDecision("stop", true, combinedReasons, {
				provided: true,
				accepted: false,
				missingMandatoryInstructions: Object.freeze([...mandatoryValidation]),
				admission: null,
				technicalContextAvailable: null,
				reasons: Object.freeze([
					"mandatory_instructions_lost",
					`missing=${mandatoryValidation.join(" | ")}`,
				]),
			});
		}
		const candidateAdmission = evaluateEconomicAdmission({
			plannedRequestBytes: candidate.plannedRequestBytes,
			minimumOutputTokens: withUsefulMinimum(
				candidate.minimumOutputTokens ?? input.workUnit.minimumOutputTokens,
			),
			bodyWatermarkBytes,
			budget: input.budget,
		});
		const candidateTechnicallyAvailable =
			candidate.plannedRequestBytes > 0 &&
			candidateAdmission.inputCeilingTokens <= configuredWindow;
		if (candidateAdmission.admissible && candidateTechnicallyAvailable) {
			combinedReasons.push(
				"controller-selected selective checkpoint transition to a fresh session restores per-request admission",
			);
			if (!engramAvailable) {
				combinedReasons.push(
					"Engram recovery unavailable under mission conditions; declared local checkpoint fallback used",
				);
			}
			return makeDecision("reduce_context", true, combinedReasons, {
				provided: true,
				accepted: true,
				missingMandatoryInstructions: [],
				admission: candidateAdmission,
				technicalContextAvailable: true,
				reasons: Object.freeze([
					"selective_continuity_checkpoint_preserves_mandatory_instructions",
					engramAvailable
						? "engram_recovery_available"
						: "local_checkpoint_fallback_engram_unavailable_declared",
				]),
			});
		}
		combinedReasons.push(
			"selective reduction remains inadmissible or technically insufficient; controlled stop",
		);
		return makeDecision("stop", true, combinedReasons, {
			provided: true,
			accepted: false,
			missingMandatoryInstructions: [],
			admission: candidateAdmission,
			technicalContextAvailable: candidateTechnicallyAvailable,
			reasons: Object.freeze([candidateAdmission.reason, "reduced_context_still_inadmissible"]),
		});
	}

	if (!safeInProcessInterventionAvailable) {
		combinedReasons.push(
			"no safe authorized in-process Pi hook intervention is available; controller dispatch boundary closes instead of repeating the unchanged inadmissible request",
		);
	}
	return makeDecision("stop", true, combinedReasons);
}

export function describePodaCerebeloContractStatus(): {
	readonly actions: readonly {
		readonly action: PodaCerebeloContextAction;
		readonly status: string;
	}[];
	readonly piNativeHooksInspected: readonly string[];
	readonly piLimitation: string;
	readonly contractActions: readonly PodaCerebeloContextAction[];
} {
	return {
		actions: PODA_CEREBELO_CONTEXT_DECISION_CONTRACT.actions.map((entry) => ({
			action: entry.action,
			status: PODA_CONTEXT_ADMIN_ACTION_STATUS[entry.action],
		})),
		piNativeHooksInspected: PODA_PI_NATIVE_CONTEXT_HOOKS_INSPECTED,
		piLimitation: PODA_PI_CONTEXT_ADMIN_LIMITATION,
		contractActions: PODA_CEREBELO_CONTEXT_DECISION_CONTRACT.actions.map((entry) => entry.action),
	};
}
