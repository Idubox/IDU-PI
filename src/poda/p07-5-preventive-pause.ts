/**
 * PODA P07.5 - preventive broker pause: thresholds, outcome classes and the
 * controller decision taken when Pi returns because of a pause.
 *
 * A preventive pause is the broker refusing to send an economically
 * inconvenient request so the controller recovers control BEFORE the output is
 * clamped to a useless size or the budget admission rejects it. It is not a
 * budget rejection, a security violation, a provider error or a functional
 * failure. Thresholds only ever make admission stricter: the broker keeps its
 * budget, reserve and security checks as the final authority.
 *
 * There are no universal defaults here. Every threshold comes from the mission
 * spec with a declared provenance and justification, and can be overridden by
 * model, task profile or work unit.
 */
import type { PodaBrokerAccountingRecord } from "./p07-5-operational-broker.js";
import type { PodaPendingOperation } from "./p07-5-pending-operation.js";

export type PodaPreventiveThresholdScope = "mission" | "model" | "task" | "work_unit" | "operation";

/** Output floor of one kind of pending work, with the evidence it comes from. */
export interface PodaOperationOutputFloor {
	readonly minimumUsefulOutputTokens: number;
	readonly provenance: string;
	readonly justification: string;
}

/** Construction keeps the floor of its unit and verification needs no request, so neither is here. */
export type PodaFloorOperation = Extract<PodaPendingOperation, "localized_edit" | "correction">;

export interface PodaPreventiveThresholdValues {
	/** Serialized request body bytes above which the request is paused; `null` disables this trigger. */
	readonly bodyWatermarkBytes?: number | null;
	/** Smallest output worth paying a request for; `null` disables this trigger. */
	readonly minimumUsefulOutputTokens?: number | null;
	/**
	 * Body of the first request of a fresh session of this unit. It triggers no
	 * pause: it only tells a request over the budget that can be recovered from
	 * one that cannot.
	 */
	readonly freshSessionBodyBytes?: number | null;
	readonly provenance: string;
	readonly justification: string;
}

export interface PodaPreventivePauseLimits {
	/** Recoveries allowed for one work unit. */
	readonly maxPausesPerWorkUnit: number;
	/** Recoveries allowed in the whole mission. */
	readonly maxPausesPerMission: number;
	/** Fresh sessions the controller may start because of a pause. */
	readonly maxFreshSessionsPerMission: number;
}

export interface PodaPreventivePauseSpec {
	readonly enabled: boolean;
	readonly profileId: string;
	readonly mission: PodaPreventiveThresholdValues;
	readonly byModel?: Readonly<Record<string, PodaPreventiveThresholdValues>>;
	readonly byTask?: Readonly<Record<string, PodaPreventiveThresholdValues>>;
	readonly byWorkUnit?: Readonly<Record<string, PodaPreventiveThresholdValues>>;
	/**
	 * Output that a unit needs when its file exists and only an edit is missing.
	 * It can lower the floor of the unit and never raise it; the controller picks
	 * the operation from the unit check, among these authorized values.
	 */
	readonly byOperation?: Readonly<Partial<Record<PodaFloorOperation, PodaOperationOutputFloor>>>;
	readonly limits: PodaPreventivePauseLimits;
	/**
	 * Hard limit of every watermark, derived from the authorized budget. The
	 * watermarks are the preventive recommendation and may adapt below it.
	 */
	readonly authorizedMaxBodyBytes?: number;
}

export interface PodaResolvedThreshold {
	readonly value: number | null;
	readonly scope: PodaPreventiveThresholdScope | "not_configured";
	readonly provenance: string | null;
	readonly justification: string | null;
}

export interface PodaResolvedPreventivePolicy {
	readonly policyId: string;
	readonly profileId: string;
	readonly workUnitId: string | null;
	readonly taskProfile: string | null;
	readonly operation?: PodaFloorOperation;
	readonly model: string;
	readonly bodyWatermarkBytes: PodaResolvedThreshold;
	readonly minimumUsefulOutputTokens: PodaResolvedThreshold;
	readonly freshSessionBodyBytes: PodaResolvedThreshold;
}

/** Shape mounted read-only into the broker. The broker selects one policy by id. */
export interface PodaBrokerPreventivePauseConfig {
	readonly schemaVersion: 1;
	readonly profileId: string;
	readonly policies: Readonly<
		Record<
			string,
			{
				readonly bodyWatermarkBytes: number | null;
				readonly minimumUsefulOutputTokens: number | null;
				readonly freshSessionBodyBytes?: number | null;
			}
		>
	>;
}

export const PODA_CORRECTIVE_POLICY_ID = "corrective";

function isThreshold(value: unknown): boolean {
	return value === null || (Number.isInteger(value) && (value as number) > 0);
}

function validateThresholds(label: string, values: PodaPreventiveThresholdValues): string[] {
	const reasons: string[] = [];
	for (const field of ["bodyWatermarkBytes", "minimumUsefulOutputTokens", "freshSessionBodyBytes"] as const) {
		const value = values[field];
		if (value !== undefined && !isThreshold(value)) {
			reasons.push(`${label}.${field} must be a positive integer or null`);
		}
	}
	if (values.bodyWatermarkBytes === undefined && values.minimumUsefulOutputTokens === undefined) {
		reasons.push(`${label} sets no threshold`);
	}
	if (!values.provenance?.trim()) reasons.push(`${label}.provenance is required`);
	if (!values.justification?.trim()) reasons.push(`${label}.justification is required`);
	return reasons;
}

export function validatePodaPreventivePauseSpec(spec: PodaPreventivePauseSpec): string[] {
	const reasons: string[] = [];
	if (!spec.profileId?.trim()) reasons.push("preventivePause.profileId is required");
	reasons.push(...validateThresholds("preventivePause.mission", spec.mission));
	for (const scope of ["byModel", "byTask", "byWorkUnit"] as const) {
		for (const [key, values] of Object.entries(spec[scope] ?? {})) {
			reasons.push(...validateThresholds(`preventivePause.${scope}[${key}]`, values));
		}
	}
	for (const [operation, floor] of Object.entries(spec.byOperation ?? {})) {
		if (operation !== "localized_edit" && operation !== "correction") {
			reasons.push(`preventivePause.byOperation[${operation}] is not an operation with its own floor`);
		} else reasons.push(...validateThresholds(`preventivePause.byOperation[${operation}]`, floor));
	}
	const maximum = spec.authorizedMaxBodyBytes;
	if (maximum !== undefined) {
		if (!Number.isSafeInteger(maximum) || maximum <= 0) {
			reasons.push("preventivePause.authorizedMaxBodyBytes must be a positive integer");
		}
		const scopes = [spec.mission, ...[spec.byModel, spec.byTask, spec.byWorkUnit].flatMap((map) => Object.values(map ?? {}))];
		if (scopes.some((values) => (values.bodyWatermarkBytes ?? 0) > maximum || values.bodyWatermarkBytes === null)) {
			reasons.push(`preventivePause has a watermark over the authorized maximum of ${maximum} bytes`);
		}
	}
	for (const field of [
		"maxPausesPerWorkUnit",
		"maxPausesPerMission",
		"maxFreshSessionsPerMission",
	] as const) {
		const value = spec.limits?.[field];
		if (!Number.isInteger(value) || value < 0) {
			reasons.push(`preventivePause.limits.${field} must be a non-negative integer`);
		}
	}
	return reasons;
}

/**
 * The most specific scope that declares a field wins, field by field:
 * work unit, then task profile, then model, then mission.
 */
export function resolvePodaPreventivePolicy(params: {
	readonly spec: PodaPreventivePauseSpec;
	readonly policyId: string;
	readonly model: string;
	readonly workUnitId?: string | null;
	readonly taskProfile?: string | null;
	readonly operation?: PodaFloorOperation;
}): PodaResolvedPreventivePolicy {
	const own = (
		map: Readonly<Record<string, PodaPreventiveThresholdValues>> | undefined,
		key: string | null | undefined,
	): PodaPreventiveThresholdValues | null =>
		map && key && Object.prototype.hasOwnProperty.call(map, key) ? map[key]! : null;
	const candidates: readonly (readonly [
		PodaPreventiveThresholdScope,
		PodaPreventiveThresholdValues | null,
	])[] = [
		["work_unit", own(params.spec.byWorkUnit, params.workUnitId)],
		["task", own(params.spec.byTask, params.taskProfile)],
		["model", own(params.spec.byModel, params.model)],
		["mission", params.spec.mission],
	];
	const pick = (
		field: "bodyWatermarkBytes" | "minimumUsefulOutputTokens" | "freshSessionBodyBytes",
	): PodaResolvedThreshold => {
		for (const [scope, values] of candidates) {
			const value = values?.[field];
			if (values && value !== undefined) {
				return Object.freeze({
					value,
					scope,
					provenance: values.provenance,
					justification: values.justification,
				});
			}
		}
		return Object.freeze({
			value: null,
			scope: "not_configured" as const,
			provenance: null,
			justification: null,
		});
	};
	const unitFloor = pick("minimumUsefulOutputTokens");
	const forOperation = params.operation ? params.spec.byOperation?.[params.operation] : undefined;
	const floor: PodaResolvedThreshold =
		forOperation && unitFloor.value !== null && forOperation.minimumUsefulOutputTokens < unitFloor.value
			? Object.freeze({
					value: forOperation.minimumUsefulOutputTokens,
					scope: "operation",
					provenance: forOperation.provenance,
					justification: forOperation.justification,
				})
			: unitFloor;
	return Object.freeze({
		policyId: params.policyId,
		profileId: params.spec.profileId,
		workUnitId: params.workUnitId ?? null,
		taskProfile: params.taskProfile ?? null,
		...(params.operation ? { operation: params.operation } : {}),
		model: params.model,
		bodyWatermarkBytes: pick("bodyWatermarkBytes"),
		minimumUsefulOutputTokens: floor,
		freshSessionBodyBytes: pick("freshSessionBodyBytes"),
	});
}

export function podaWorkUnitPolicyId(index: number, operation?: PodaFloorOperation): string {
	return `unit-${index + 1}${operation ? `-${operation}` : ""}`;
}

/**
 * One policy per planned unit, one more for each operation with its own floor, and
 * the one used by corrective turns. All of them are mounted before the mission
 * starts: the controller selects one and cannot invent another.
 */
export function buildPodaPreventivePolicies(params: {
	readonly spec: PodaPreventivePauseSpec;
	readonly model: string;
	readonly units: readonly {
		readonly workUnitId?: string | null;
		readonly taskProfile?: string | null;
	}[];
}): ReadonlyMap<string, PodaResolvedPreventivePolicy> {
	const policies = new Map<string, PodaResolvedPreventivePolicy>();
	params.units.forEach((unit, index) => {
		for (const operation of [undefined, ...(Object.keys(params.spec.byOperation ?? {}) as PodaFloorOperation[])]) {
			const policyId = podaWorkUnitPolicyId(index, operation);
			policies.set(
				policyId,
				resolvePodaPreventivePolicy({
					spec: params.spec,
					policyId,
					model: params.model,
					workUnitId: unit.workUnitId ?? null,
					taskProfile: unit.taskProfile ?? null,
					operation,
				}),
			);
		}
	});
	policies.set(
		PODA_CORRECTIVE_POLICY_ID,
		resolvePodaPreventivePolicy({
			spec: params.spec,
			policyId: PODA_CORRECTIVE_POLICY_ID,
			model: params.model,
		}),
	);
	return policies;
}

export function toPodaBrokerPreventiveConfig(
	spec: PodaPreventivePauseSpec,
	policies: ReadonlyMap<string, PodaResolvedPreventivePolicy>,
): PodaBrokerPreventivePauseConfig {
	return Object.freeze({
		schemaVersion: 1 as const,
		profileId: spec.profileId,
		policies: Object.freeze(
			Object.fromEntries(
				[...policies].map(([id, policy]) => [
					id,
					Object.freeze({
						bodyWatermarkBytes: policy.bodyWatermarkBytes.value,
						minimumUsefulOutputTokens: policy.minimumUsefulOutputTokens.value,
						...(policy.freshSessionBodyBytes.value === null ? {} : { freshSessionBodyBytes: policy.freshSessionBodyBytes.value }),
					}),
				]),
			),
		),
	});
}

export type PodaBrokerOutcomeClass =
	| "admitted_request"
	| "preventive_pause"
	| "budget_rejection"
	| "security_violation"
	| "provider_error"
	| "operational_rejection"
	| "unknown";

const BUDGET_REASONS: ReadonlySet<string> = new Set([
	"budget_exceeded",
	"admission_input_bound_unknown",
	"input_admission_bound_unknown",
]);
const SECURITY_REASONS: ReadonlySet<string> = new Set([
	"route_or_method_mismatch",
	"capability_token_revoked",
	"capability_token_expired",
	"invalid_capability_token",
	"model_identity_mismatch",
]);

/**
 * Explicit class of one broker accounting record. `admitted_request` covers
 * every request sent upstream that did not end in a provider error, including
 * one whose stream was closed early; its settlement stays in the record.
 */
export function classifyPodaBrokerOutcome(
	record: Pick<PodaBrokerAccountingRecord, "status" | "reason">,
): PodaBrokerOutcomeClass {
	switch (record.status) {
		case "paused":
			return "preventive_pause";
		case "completed":
		case "cancelled":
			return "admitted_request";
		case "failed":
			return record.reason === "broker_internal_error" ? "operational_rejection" : "provider_error";
		case "rejected":
			if (BUDGET_REASONS.has(record.reason ?? "")) return "budget_rejection";
			if (SECURITY_REASONS.has(record.reason ?? "")) return "security_violation";
			return "operational_rejection";
		default:
			return "unknown";
	}
}

export interface PodaPauseRecoveryInput {
	readonly limits: PodaPreventivePauseLimits;
	/** Counts INCLUDE the pause being recovered. */
	readonly pausesForWorkUnit: number;
	readonly pausesForMission: number;
	readonly consecutivePausesWithoutProgress: number;
	readonly reconciliation: {
		readonly brokerSettled: boolean;
		readonly activeRequests: number;
		readonly reservedGrossTokens: number;
		readonly reservedNewTokens: number;
		/** Complete tool calls Pi received but neither executed nor rejected. */
		readonly unresolvedToolCalls: number;
	};
	/** `null` when the unit declares no criterion strong enough to decide. */
	readonly workUnitSatisfied: boolean | null;
	readonly remainingWorkUnits: number;
	readonly admittedRequestsInAttempt: number;
	readonly attemptUsedFreshSession: boolean;
	/** Non-empty when another dispatch would exceed the authorized turns, processes, tokens or time. */
	readonly nextDispatchBudgetReasons: readonly string[];
	/** Earlier error of this attempt that stops a mission on its own; a later pause does not excuse it. */
	readonly attemptErrorStop?: PodaAttemptErrorStop | null;
}

export type PodaAttemptErrorStop =
	| "budget_admission_rejected"
	| "truncated_tool_call"
	| "generation_limit_exhausted";

export type PodaPauseRecoveryStopReason =
	| PodaAttemptErrorStop
	| "preventive_pause_unreconciled"
	| "preventive_pause_limit_reached"
	| "preventive_pause_no_viable_alternative"
	| "preventive_pause_no_progress"
	| "preventive_pause_same_strategy"
	| "preventive_pause_requires_new_authorization";

export interface PodaPauseRecoveryDecision {
	/**
	 * `advance_work_unit` and `retry_work_unit` return to the dispatch boundary,
	 * where the context administration chooses the retained or a fresh session.
	 */
	readonly action: "advance_work_unit" | "retry_work_unit" | "stop";
	readonly forceFreshSession: boolean;
	readonly stopReason: PodaPauseRecoveryStopReason | null;
	readonly reasons: readonly string[];
	readonly functionalFailure: false;
}

const MAX_CONSECUTIVE_PAUSES_WITHOUT_PROGRESS = 1;

export function decidePodaPauseRecovery(input: PodaPauseRecoveryInput): PodaPauseRecoveryDecision {
	const decide = (
		action: PodaPauseRecoveryDecision["action"],
		reasons: readonly string[],
		stopReason: PodaPauseRecoveryStopReason | null = null,
		forceFreshSession = false,
	): PodaPauseRecoveryDecision =>
		Object.freeze({
			action,
			forceFreshSession,
			stopReason,
			reasons: Object.freeze([...reasons]),
			functionalFailure: false as const,
		});
	const { reconciliation, limits } = input;
	if (
		!reconciliation.brokerSettled ||
		reconciliation.activeRequests > 0 ||
		reconciliation.reservedGrossTokens > 0 ||
		reconciliation.reservedNewTokens > 0 ||
		reconciliation.unresolvedToolCalls > 0
	) {
		return decide(
			"stop",
			[
				`requests or tools could not be reconciled: settled=${reconciliation.brokerSettled} active=${reconciliation.activeRequests} reservedGross=${reconciliation.reservedGrossTokens} reservedNew=${reconciliation.reservedNewTokens} unresolvedToolCalls=${reconciliation.unresolvedToolCalls}`,
			],
			"preventive_pause_unreconciled",
		);
	}
	if (input.attemptErrorStop) {
		return decide(
			"stop",
			[`the attempt already had ${input.attemptErrorStop} before the pause, and that error is not retried`],
			input.attemptErrorStop,
		);
	}
	const satisfied = input.workUnitSatisfied === true;
	if (satisfied && input.remainingWorkUnits === 0) {
		return decide("advance_work_unit", [
			"the paused work unit already meets its criteria and no planned unit remains",
		]);
	}
	if (input.nextDispatchBudgetReasons.length > 0) {
		return decide(
			"stop",
			[
				"another dispatch would exceed the current authorization",
				...input.nextDispatchBudgetReasons,
			],
			"preventive_pause_requires_new_authorization",
		);
	}
	if (input.pausesForMission > limits.maxPausesPerMission) {
		return decide(
			"stop",
			[`mission pauses ${input.pausesForMission} exceed the limit ${limits.maxPausesPerMission}`],
			"preventive_pause_limit_reached",
		);
	}
	if (satisfied) {
		return decide("advance_work_unit", [
			"the paused work unit already meets its criteria; the next planned unit follows",
		]);
	}
	if (input.pausesForWorkUnit > limits.maxPausesPerWorkUnit) {
		return decide(
			"stop",
			[
				`work unit pauses ${input.pausesForWorkUnit} exceed the limit ${limits.maxPausesPerWorkUnit}`,
			],
			"preventive_pause_limit_reached",
		);
	}
	if (input.admittedRequestsInAttempt === 0 && input.attemptUsedFreshSession) {
		return decide(
			"stop",
			["a fresh session was paused on its first request; no smaller request is available"],
			"preventive_pause_no_viable_alternative",
		);
	}
	if (input.consecutivePausesWithoutProgress > MAX_CONSECUTIVE_PAUSES_WITHOUT_PROGRESS) {
		return decide(
			"stop",
			[
				`${input.consecutivePausesWithoutProgress} consecutive pauses of the same work unit without workspace progress`,
			],
			"preventive_pause_no_progress",
		);
	}
	return decide(
		"retry_work_unit",
		["the paused work unit is incomplete and a bounded continuation is authorized"],
		null,
		input.admittedRequestsInAttempt === 0,
	);
}
