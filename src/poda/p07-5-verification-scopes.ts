/**
 * PODA P07.5 - what each verification of a mission actually covers.
 *
 * El Pellizco can legitimately pass a partial step whose work unit is not done:
 * it checks types, files, authorized paths and isolation, not the behaviour of
 * the unit. Reading that verdict as "it works" recorded two failed attempts as
 * positive experience. Each scope is reported on its own, and only a unit that
 * behaves as required counts as functional success.
 */
import type { VerificationStageResult } from "./types.js";

export type PodaScopeStatus = "passed" | "failed" | "not_evaluated";

export interface PodaVerificationScopes {
	/** The executor processes ended without an error. Says nothing about the result. */
	readonly process: { readonly status: PodaScopeStatus };
	/** Read-only mounts, no real credential in the worker, no host fallback, nothing left running. */
	readonly isolation: { readonly status: PodaScopeStatus };
	/** El Pellizco: the protected criteria of THIS mission, which may be a partial step. */
	readonly technicalVerification: {
		readonly status: PodaScopeStatus;
		readonly scope: "final" | "partial_step";
		readonly checked: readonly string[];
	};
	/** Behaviour of the planned work units, checked by the controller in its own container. */
	readonly workUnits: {
		readonly status: PodaScopeStatus;
		readonly satisfied: readonly string[];
		readonly unmet: readonly string[];
	};
	readonly mission: { readonly status: PodaScopeStatus };
	/** The whole product. A partial step never evaluates it. */
	readonly fullAcceptance: { readonly status: PodaScopeStatus };
}

/**
 * Success of the work that was asked for. A technical pass is not enough when
 * the unit is known to be unfinished, and an unknown unit is not a success.
 */
export function podaFunctionalPass(verification: VerificationStageResult | null | undefined): boolean | null {
	if (!verification?.executed) return null;
	if (verification.verifiedPass !== true || !verification.workUnit) return verification.verifiedPass;
	if (verification.workUnit.status === "not_checked") return verification.verifiedPass;
	if (verification.workUnit.status === "unsatisfied") return false;
	return verification.workUnit.status === "satisfied" ? true : null;
}

/** A finished unit of an unfinished mission does not complete the mission. */
export function podaMissionCompletedPass(verification: VerificationStageResult | null | undefined): boolean | null {
	const pass = podaFunctionalPass(verification);
	return pass === true && (verification?.workUnit?.pendingWorkUnits ?? 0) > 0 ? false : pass;
}

/**
 * State of the dispatched unit (`null` for a corrective turn) and how many others
 * are not done. `undefined` only when no unit of the mission has a behaviour
 * check: then the verifier is the only judge, as in any mission without units.
 */
export function podaDispatchedUnitState(
	units: readonly { readonly workUnitId: string; readonly status: string; readonly failures: readonly string[] }[],
	current: number | null,
): VerificationStageResult["workUnit"] {
	const checked = units.filter((unit) => unit.status !== "no_behaviour_criteria");
	if (checked.length === 0) return undefined;
	const own = current === null ? checked : [units[current]!];
	const state = own.every((unit) => unit.status === "no_behaviour_criteria")
		? "not_checked"
		: own.every((unit) => unit.status === "satisfied")
			? "satisfied"
			: own.some((unit) => unit.status === "unsatisfied")
				? "unsatisfied"
				: "unknown";
	return {
		workUnitId: current === null ? "corrective" : own[0]!.workUnitId,
		status: state,
		failures: own.flatMap((unit) => unit.failures),
		pendingWorkUnits: checked.filter((unit) => !own.includes(unit) && unit.status !== "satisfied").length,
	};
}

export function buildPodaVerificationScopes(params: {
	readonly processOk: readonly boolean[];
	readonly isolation: {
		readonly piPackageMountedReadOnly: boolean;
		readonly hostFallbackUsed: boolean;
		readonly realCredentialsInWorker: boolean;
		readonly leftoversFound: boolean;
	};
	readonly acceptanceScope: "final" | "partial_step";
	/** Passed only when the two-phase verification and El Pellizco agree. */
	readonly technicalPass: boolean | null;
	readonly checked: readonly string[];
	readonly workUnits: readonly { readonly workUnitId: string; readonly status: string }[] | null;
	readonly missionStatus: string;
}): PodaVerificationScopes {
	const of = (value: boolean | null): PodaScopeStatus =>
		value === null ? "not_evaluated" : value ? "passed" : "failed";
	const units = (params.workUnits ?? []).filter((unit) => unit.status !== "no_behaviour_criteria");
	const satisfied = units.filter((unit) => unit.status === "satisfied").map((unit) => unit.workUnitId);
	const unmet = units.filter((unit) => unit.status !== "satisfied").map((unit) => unit.workUnitId);
	const dispatched = params.processOk.length > 0;
	const completed = params.missionStatus === "completed";
	return {
		process: { status: of(dispatched ? params.processOk.every(Boolean) : null) },
		isolation: {
			status: of(
				dispatched
					? params.isolation.piPackageMountedReadOnly &&
							!params.isolation.hostFallbackUsed &&
							!params.isolation.realCredentialsInWorker &&
							!params.isolation.leftoversFound
					: null,
			),
		},
		technicalVerification: {
			status: of(params.technicalPass),
			scope: params.acceptanceScope,
			checked: params.checked,
		},
		workUnits: { status: of(units.length > 0 ? unmet.length === 0 : null), satisfied, unmet },
		mission: { status: completed ? "passed" : "failed" },
		fullAcceptance: {
			status: params.acceptanceScope === "partial_step" ? "not_evaluated" : of(params.technicalPass === null ? null : completed),
		},
	};
}
