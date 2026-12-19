/**
 * PODA P07.5 - append-only causal error and recovery ledger.
 *
 * Reuses `summarizePodaRequestTerminations` and consumes the assessment
 * produced by `createPodaSupervisedAttemptTracker().evaluateAttempt(...)`.
 * Every lifecycle transition is appended as an immutable event; historical
 * errors are never erased. An error is not considered recovered merely because
 * a later request completed: partial recovery requires linked work-unit
 * progress (mutating tool success and/or changed workspace content), and
 * verified recovery requires independent criterion/verification evidence.
 *
 * Functional errors count too: observer step 03 reported `errors=0` with four
 * defects in its unit and a refused edit, because only terminations of provider
 * and broker requests became errors.
 */
import { createHash } from "node:crypto";
import {
	summarizePodaRequestTerminations,
	type PodaRequestTelemetry,
	type PodaRequestTermination,
} from "./p07-5-request-telemetry.js";

export type PodaCausalErrorStatus =
	| "observed"
	| "pending"
	| "recovery_partial"
	| "recovery_verified"
	| "terminal";

export type PodaCausalErrorKind =
	| "generation_limit_exhausted"
	| "truncated_tool_call"
	| "budget_admission_rejected"
	| "provider_error"
	| "cancelled"
	| "no_verifiable_progress"
	/** Pi ran the request and refused one of its tool calls, such as an edit that matches nothing. */
	| "tool_call_refused"
	/** A criterion of the unit that its deterministic check does not find met. */
	| "work_unit_defect";

export interface PodaCausalCriterionVerification {
	readonly criterion: string;
	readonly passed: boolean | null;
	readonly evidenceRefs?: readonly string[];
}

export interface PodaCausalAttemptAssessmentShape {
	readonly processSuccess: boolean;
	readonly functionalSuccess: boolean;
	readonly verifiableProgress: boolean;
	readonly effectiveContentChange: boolean;
	readonly defectsChanged: boolean;
	readonly defectsReduced: boolean;
	readonly defectSignatureSha256: string;
	readonly workspaceStateSha256: string | null;
	readonly generationLimitExhausted: boolean;
	readonly truncatedToolCallDetected: boolean;
	readonly budgetAdmissionRejected: boolean;
	readonly terminationClasses: readonly string[];
	readonly stagnationStreak: number;
	readonly stopReason: string | null;
}

export interface PodaCausalAttemptVerificationInput {
	readonly executed: boolean;
	readonly verifiedPass: boolean | null;
	readonly defectsCount: number | null;
	readonly notes: readonly string[];
	readonly evidenceRefs: readonly string[];
	readonly criterionResults?: readonly PodaCausalCriterionVerification[];
}

export interface PodaCausalRecoveryAttemptInput {
	readonly attempt: number;
	readonly workUnitId: string;
	readonly criterionRef: string | null;
	readonly promptSha256: string;
	readonly requestTelemetry: readonly PodaRequestTelemetry[];
	readonly assessment: PodaCausalAttemptAssessmentShape;
	readonly verification: PodaCausalAttemptVerificationInput | null;
	readonly changedFiles: readonly string[];
	readonly mutatingToolSuccesses: number;
	readonly workspaceStateSha256: string | null;
	/** Units that were checked after this attempt, with the failures of each one. */
	readonly workUnitChecks?: readonly {
		readonly workUnitId: string;
		readonly criterionRef: string | null;
		readonly failures: readonly string[];
	}[];
	readonly at: string;
}

export interface PodaCausalErrorRecord {
	readonly errorId: string;
	readonly attempt: number;
	readonly requestOrdinal: number | null;
	readonly brokerRequestId: string | null;
	readonly kind: PodaCausalErrorKind;
	readonly status: PodaCausalErrorStatus;
	readonly workUnitId: string;
	readonly criterionRef: string | null;
	readonly source: "request_telemetry" | "attempt_assessment" | "work_unit_check";
	readonly reason: string | null;
	readonly linkedEvidence: {
		readonly mutatingToolSuccesses: number;
		readonly changedFiles: readonly string[];
		readonly workspaceStateSha256: string | null;
		readonly independentEvidenceRefs: readonly string[];
		readonly criterionVerified: boolean | null;
	};
}

export interface PodaHistoricalDefectRecord {
	readonly attempt: number;
	readonly workUnitId: string;
	readonly defectSignatureSha256: string;
	readonly defectsCount: number | null;
	readonly verifiedPass: boolean | null;
	readonly notes: readonly string[];
}

export interface PodaCausalTerminalCondition {
	readonly terminalId: string;
	readonly attempt: number;
	readonly stopReason: string;
	readonly at: string;
	readonly immediateCause: {
		readonly kind: PodaCausalErrorKind | "criteria_satisfied" | "stopped" | "unknown";
		readonly errorId: string | null;
		readonly requestOrdinal: number | null;
		readonly brokerRequestId: string | null;
		readonly reason: string | null;
	};
	readonly contributingCauseErrorIds: readonly string[];
	readonly partialRecoveryErrorIds: readonly string[];
	readonly verifiedRecoveryErrorIds: readonly string[];
	readonly historicalDefects: readonly PodaHistoricalDefectRecord[];
}

export interface PodaCausalLedgerEvent {
	readonly seq: number;
	readonly at: string;
	readonly type:
		| "error_observed"
		| "error_status_changed"
		| "preventive_pause_observed"
		| "historical_defects_observed"
		| "terminal_classified";
	readonly payload: unknown;
}

export interface PodaCausalRecoveryLedgerState {
	readonly schemaVersion: 1;
	readonly events: readonly PodaCausalLedgerEvent[];
	readonly errors: readonly PodaCausalErrorRecord[];
	readonly historicalDefects: readonly PodaHistoricalDefectRecord[];
	readonly terminalConditions: readonly PodaCausalTerminalCondition[];
	readonly lastSeq: number;
}

export function createEmptyPodaCausalRecoveryLedger(): PodaCausalRecoveryLedgerState {
	return Object.freeze({
		schemaVersion: 1 as const,
		events: Object.freeze([]),
		errors: Object.freeze([]),
		historicalDefects: Object.freeze([]),
		terminalConditions: Object.freeze([]),
		lastSeq: 0,
	});
}

function errorKindForTermination(
	termination: PodaRequestTermination,
): PodaCausalErrorKind | null {
	switch (termination) {
		case "generation_limit_exhausted":
			return "generation_limit_exhausted";
		case "truncated_tool_call":
			return "truncated_tool_call";
		case "budget_admission_rejected":
			return "budget_admission_rejected";
		case "provider_error":
			return "provider_error";
		case "cancelled":
			return "cancelled";
		default:
			return null;
	}
}

function hasLaterLinkedToolProgress(
	records: readonly PodaRequestTelemetry[],
	afterRequestOrdinal: number,
): boolean {
	return records.some(
		(record) =>
			record.requestOrdinal > afterRequestOrdinal &&
			record.termination !== "truncated_tool_call" &&
			record.termination !== "generation_limit_exhausted" &&
			record.termination !== "budget_admission_rejected" &&
			record.termination !== "preventive_pause" &&
			record.termination !== "provider_error" &&
			((record.toolCalls.executed ?? 0) > 0 ||
				// A request whose calls were all refused changed nothing.
				(record.toolCalls.complete ?? 0) > (record.toolCalls.rejected ?? 0)),
	);
}

function cloneError(record: PodaCausalErrorRecord): PodaCausalErrorRecord {
	return Object.freeze({
		...record,
		linkedEvidence: Object.freeze({
			...record.linkedEvidence,
			changedFiles: Object.freeze([...record.linkedEvidence.changedFiles]),
			independentEvidenceRefs: Object.freeze([
				...record.linkedEvidence.independentEvidenceRefs,
			]),
		}),
	});
}

export function recordPodaCausalAttempt(
	state: PodaCausalRecoveryLedgerState,
	input: PodaCausalRecoveryAttemptInput,
): PodaCausalRecoveryLedgerState {
	const parsed = summarizePodaRequestTerminations(input.requestTelemetry);
	let events: PodaCausalLedgerEvent[] = [...state.events];
	let errors: PodaCausalErrorRecord[] = [...state.errors];
	let historicalDefects: PodaHistoricalDefectRecord[] = [...state.historicalDefects];
	let seq = state.lastSeq;
	const pushEvent = (type: PodaCausalLedgerEvent["type"], payload: unknown): void => {
		seq += 1;
		events.push(Object.freeze({ seq, at: input.at, type, payload }));
	};
	const replaceError = (next: PodaCausalErrorRecord): void => {
		const frozen = cloneError(next);
		const index = errors.findIndex((entry) => entry.errorId === frozen.errorId);
		if (index >= 0) errors[index] = frozen;
		else errors.push(frozen);
	};

	const observe = (error: Omit<PodaCausalErrorRecord, "linkedEvidence" | "attempt">): void => {
		const observed: PodaCausalErrorRecord = {
			...error,
			attempt: input.attempt,
			linkedEvidence: {
				mutatingToolSuccesses: 0,
				changedFiles: [],
				workspaceStateSha256: null,
				independentEvidenceRefs: [],
				criterionVerified: null,
			},
		};
		replaceError(observed);
		pushEvent("error_observed", {
			errorId: observed.errorId,
			attempt: observed.attempt,
			requestOrdinal: observed.requestOrdinal,
			brokerRequestId: observed.brokerRequestId,
			kind: observed.kind,
			workUnitId: observed.workUnitId,
			criterionRef: observed.criterionRef,
			reason: observed.reason,
		});
	};

	// 1. Record every newly observed request-level error, preserving request order.
	for (const record of input.requestTelemetry) {
		for (const [index, tool] of (record.toolCalls.refusals ?? []).entries()) {
			observe({
				errorId: `err-a${input.attempt}-r${record.requestOrdinal}-tool_call_refused-${index + 1}`,
				requestOrdinal: record.requestOrdinal,
				brokerRequestId: record.brokerRequestId,
				workUnitId: input.workUnitId,
				criterionRef: input.criterionRef,
				kind: "tool_call_refused",
				status: "observed",
				source: "request_telemetry",
				reason: `${tool.toolName} ${tool.path ?? "unknown path"}: ${tool.error}`,
			});
		}
		if (record.termination === "preventive_pause") {
			// A pause is history worth keeping, but it is not an error to recover from.
			pushEvent("preventive_pause_observed", {
				attempt: input.attempt,
				requestOrdinal: record.requestOrdinal,
				brokerRequestId: record.brokerRequestId,
				workUnitId: input.workUnitId,
				criterionRef: input.criterionRef,
				preventivePause: record.preventivePause,
			});
			continue;
		}
		const kind = errorKindForTermination(record.termination);
		if (!kind) continue;
		const existing = errors.find(
			(entry) =>
				entry.attempt === input.attempt &&
				entry.requestOrdinal === record.requestOrdinal &&
				entry.kind === kind,
		);
		if (existing) continue;
		const reason =
			kind === "budget_admission_rejected"
				? record.budgetRejectionReason ?? record.brokerReason ?? "budget_admission_rejected"
				: kind === "truncated_tool_call"
					? "truncated_tool_call"
					: kind === "generation_limit_exhausted"
						? "generation_limit_exhausted"
						: record.brokerReason ?? kind;
		const observed: PodaCausalErrorRecord = {
			errorId: `err-a${input.attempt}-r${record.requestOrdinal}-${kind}`,
			attempt: input.attempt,
			requestOrdinal: record.requestOrdinal,
			brokerRequestId: record.brokerRequestId,
			kind,
			status: "observed",
			workUnitId: input.workUnitId,
			criterionRef: input.criterionRef,
			source: "request_telemetry",
			reason,
			linkedEvidence: {
				mutatingToolSuccesses: 0,
				changedFiles: [],
				workspaceStateSha256: null,
				independentEvidenceRefs: [],
				criterionVerified: null,
			},
		};
		replaceError(observed);
		pushEvent("error_observed", {
			errorId: observed.errorId,
			attempt: observed.attempt,
			requestOrdinal: observed.requestOrdinal,
			brokerRequestId: observed.brokerRequestId,
			kind: observed.kind,
			workUnitId: observed.workUnitId,
			criterionRef: observed.criterionRef,
			reason: observed.reason,
		});
	}
	if (
		input.assessment.stopReason === "no_verifiable_progress" &&
		!errors.some(
			(entry) =>
				entry.attempt === input.attempt &&
				entry.kind === "no_verifiable_progress",
		)
	) {
		const observed: PodaCausalErrorRecord = {
			errorId: `err-a${input.attempt}-assessment-no_verifiable_progress`,
			attempt: input.attempt,
			requestOrdinal: null,
			brokerRequestId: null,
			kind: "no_verifiable_progress",
			status: "observed",
			workUnitId: input.workUnitId,
			criterionRef: input.criterionRef,
			source: "attempt_assessment",
			reason: `stagnationStreak=${input.assessment.stagnationStreak}`,
			linkedEvidence: {
				mutatingToolSuccesses: 0,
				changedFiles: [],
				workspaceStateSha256: null,
				independentEvidenceRefs: [],
				criterionVerified: null,
			},
		};
		replaceError(observed);
		pushEvent("error_observed", {
			errorId: observed.errorId,
			attempt: observed.attempt,
			kind: observed.kind,
			workUnitId: observed.workUnitId,
			reason: observed.reason,
		});
	}

	// 2. Preserve historical verification defects separately from terminal cause.
	const verification = input.verification;
	if (
		verification &&
		(verification.executed ||
			verification.verifiedPass === false ||
			(verification.defectsCount ?? 0) > 0 ||
			verification.notes.length > 0)
	) {
		const defectRecord: PodaHistoricalDefectRecord = Object.freeze({
			attempt: input.attempt,
			workUnitId: input.workUnitId,
			defectSignatureSha256: input.assessment.defectSignatureSha256,
			defectsCount: verification.defectsCount,
			verifiedPass: verification.verifiedPass,
			notes: Object.freeze([...verification.notes]),
		});
		historicalDefects = [...historicalDefects, defectRecord];
		pushEvent("historical_defects_observed", {
			attempt: defectRecord.attempt,
			workUnitId: defectRecord.workUnitId,
			defectSignatureSha256: defectRecord.defectSignatureSha256,
			defectsCount: defectRecord.defectsCount,
			verifiedPass: defectRecord.verifiedPass,
			noteCount: defectRecord.notes.length,
		});
	}

	// 2b. Defects of the units. Only the check of a unit closes its defects: later progress is not evidence.
	for (const check of input.workUnitChecks ?? []) {
		const defects = new Map(
			check.failures.map((failure) => [
				`err-unit-${check.workUnitId}-${createHash("sha256").update(failure).digest("hex").slice(0, 10)}`,
				failure,
			]),
		);
		for (const entry of errors.filter((error) => error.kind === "work_unit_defect" && error.workUnitId === check.workUnitId)) {
			const reappeared = entry.status === "recovery_verified" && defects.has(entry.errorId);
			const closed = entry.status === "pending" && !defects.has(entry.errorId);
			if (!reappeared && !closed) continue;
			const status = closed ? ("recovery_verified" as const) : ("pending" as const);
			const linkedEvidence = {
				...entry.linkedEvidence,
				mutatingToolSuccesses: input.mutatingToolSuccesses,
				changedFiles: [...input.changedFiles],
				workspaceStateSha256: input.workspaceStateSha256,
				independentEvidenceRefs: closed ? [`work-unit-check:attempt-${input.attempt}`] : [],
				criterionVerified: closed,
			};
			replaceError({ ...entry, status, linkedEvidence });
			pushEvent("error_status_changed", {
				errorId: entry.errorId,
				attempt: input.attempt,
				workUnitId: check.workUnitId,
				from: entry.status,
				to: status,
				linkedEvidence,
				criterionRef: entry.criterionRef,
			});
		}
		for (const [errorId, defect] of defects) {
			if (errors.some((entry) => entry.errorId === errorId)) continue;
			observe({
				errorId,
				requestOrdinal: null,
				brokerRequestId: null,
				workUnitId: check.workUnitId,
				criterionRef: check.criterionRef,
				kind: "work_unit_defect",
				status: "pending",
				source: "work_unit_check",
				reason: defect,
			});
		}
	}

	// 3. Re-evaluate open errors linked to this work unit/criterion.
	const openErrors = errors
		.filter((entry) => entry.kind !== "work_unit_defect")
		.filter((entry) => entry.status !== "terminal" && entry.status !== "recovery_verified")
		.filter(
			(entry) =>
				entry.workUnitId === input.workUnitId ||
				(entry.criterionRef !== null && entry.criterionRef === input.criterionRef),
		);
	const verificationEvidenceRefs = verification?.evidenceRefs ?? [];
	for (const previous of openErrors) {
		const isSameAttempt = previous.attempt === input.attempt;
		const progressAfterError =
			previous.requestOrdinal !== null
				? isSameAttempt
					? hasLaterLinkedToolProgress(input.requestTelemetry, previous.requestOrdinal)
					: input.mutatingToolSuccesses > 0 ||
						input.changedFiles.length > 0 ||
						input.assessment.verifiableProgress === true
				: input.mutatingToolSuccesses > 0 ||
					input.changedFiles.length > 0 ||
					input.assessment.verifiableProgress === true;
		let criterionVerified = false;
		let criterionRefs: readonly string[] = [];
		if (verification?.executed === true) {
			if (previous.criterionRef !== null && verification.criterionResults?.length) {
				const result = verification.criterionResults.find(
					(entry) => entry.criterion === previous.criterionRef,
				);
				if (result?.passed === true) {
					criterionVerified = true;
					criterionRefs =
						result.evidenceRefs && result.evidenceRefs.length > 0
							? result.evidenceRefs
							: verificationEvidenceRefs;
				}
			} else if (verification.verifiedPass === true) {
				criterionVerified = true;
				criterionRefs = verificationEvidenceRefs;
			}
		}
		let nextStatus: PodaCausalErrorStatus = previous.status;
		if (criterionVerified) {
			nextStatus = "recovery_verified";
		} else if (progressAfterError) {
			nextStatus = "recovery_partial";
		} else if (previous.status === "observed") {
			nextStatus = "pending";
		}
		const linkProgress = progressAfterError || criterionVerified;
		const linkedEvidence = Object.freeze({
			mutatingToolSuccesses: linkProgress
				? Math.max(previous.linkedEvidence.mutatingToolSuccesses, input.mutatingToolSuccesses)
				: previous.linkedEvidence.mutatingToolSuccesses,
			changedFiles: Object.freeze(
				linkProgress
					? [
							...new Set([
								...previous.linkedEvidence.changedFiles,
								...input.changedFiles,
							]),
						]
					: [...previous.linkedEvidence.changedFiles],
			),
			workspaceStateSha256:
				linkProgress && input.workspaceStateSha256 !== null
					? input.workspaceStateSha256
					: previous.linkedEvidence.workspaceStateSha256,
			independentEvidenceRefs: Object.freeze(
				criterionVerified
					? [
							...new Set([
								...previous.linkedEvidence.independentEvidenceRefs,
								...criterionRefs,
							]),
						]
					: [...previous.linkedEvidence.independentEvidenceRefs],
			),
			criterionVerified: criterionVerified
				? true
				: previous.linkedEvidence.criterionVerified,
		});
		const unchanged =
			nextStatus === previous.status &&
			JSON.stringify(linkedEvidence) === JSON.stringify(previous.linkedEvidence);
		if (unchanged) continue;
		const next: PodaCausalErrorRecord = {
			...previous,
			status: nextStatus,
			linkedEvidence,
		};
		replaceError(next);
		pushEvent("error_status_changed", {
			errorId: next.errorId,
			attempt: input.attempt,
			workUnitId: input.workUnitId,
			from: previous.status,
			to: nextStatus,
			linkedEvidence: next.linkedEvidence,
			criterionRef: next.criterionRef,
		});
	}

	return Object.freeze({
		schemaVersion: 1 as const,
		events: Object.freeze(events),
		errors: Object.freeze(errors),
		historicalDefects: Object.freeze(historicalDefects),
		terminalConditions: state.terminalConditions,
		lastSeq: seq,
	});
}

export function finalizePodaCausalRecoveryLedger(
	state: PodaCausalRecoveryLedgerState,
	params: {
		readonly attempt: number;
		readonly stopReason: string;
		readonly at: string;
		readonly reason?: string | null;
	},
): PodaCausalRecoveryLedgerState {
	let events = [...state.events];
	let errors = [...state.errors];
	let seq = state.lastSeq;
	const pushEvent = (type: PodaCausalLedgerEvent["type"], payload: unknown): void => {
		seq += 1;
		events.push(Object.freeze({ seq, at: params.at, type, payload }));
	};
	const severityForReason: Record<string, PodaCausalErrorKind> = {
		budget_admission_rejected: "budget_admission_rejected",
		truncated_tool_call: "truncated_tool_call",
		generation_limit_exhausted: "generation_limit_exhausted",
		no_verifiable_progress: "no_verifiable_progress",
	};
	const immediateKind = severityForReason[params.stopReason] ?? null;
	let immediate: PodaCausalErrorRecord | null = null;
	if (immediateKind !== null) {
		const candidates = errors.filter((entry) => entry.kind === immediateKind);
		const sameAttempt = candidates.filter((entry) => entry.attempt === params.attempt);
		const pool = sameAttempt.length > 0 ? sameAttempt : candidates;
		immediate =
			[...pool].sort((a, b) => {
				const aOrd = a.requestOrdinal ?? -1;
				const bOrd = b.requestOrdinal ?? -1;
				if (aOrd !== bOrd) return bOrd - aOrd;
				return errors.indexOf(b) - errors.indexOf(a);
			})[0] ?? null;
	}
	if (immediate && immediate.status !== "terminal") {
		const previousStatus = immediate.status;
		const updated: PodaCausalErrorRecord = { ...immediate, status: "terminal" };
		const index = errors.findIndex((entry) => entry.errorId === immediate!.errorId);
		if (index >= 0) errors[index] = updated;
		immediate = updated;
		pushEvent("error_status_changed", {
			errorId: updated.errorId,
			attempt: params.attempt,
			from: previousStatus,
			to: "terminal",
			reason: params.reason ?? updated.reason,
		});
	}
	const immediateId = immediate?.errorId ?? null;
	const partialRecoveryErrorIds = errors
		.filter((entry) => entry.status === "recovery_partial")
		.map((entry) => entry.errorId);
	const verifiedRecoveryErrorIds = errors
		.filter((entry) => entry.status === "recovery_verified")
		.map((entry) => entry.errorId);
	const contributingCauseErrorIds = errors
		.filter(
			(entry) =>
				entry.errorId !== immediateId &&
				entry.status !== "recovery_verified" &&
				entry.status !== "terminal",
		)
		.map((entry) => entry.errorId);
	const immediateCause: PodaCausalTerminalCondition["immediateCause"] = Object.freeze({
		kind:
			immediateKind ??
			(params.stopReason === "criteria_satisfied"
				? ("criteria_satisfied" as const)
				: params.stopReason
					? ("stopped" as const)
					: ("unknown" as const)),
		errorId: immediate?.errorId ?? null,
		requestOrdinal: immediate?.requestOrdinal ?? null,
		brokerRequestId: immediate?.brokerRequestId ?? null,
		reason: params.reason ?? immediate?.reason ?? params.stopReason,
	});
	const terminal: PodaCausalTerminalCondition = Object.freeze({
		terminalId: `terminal-a${params.attempt}-${params.stopReason}`,
		attempt: params.attempt,
		stopReason: params.stopReason,
		at: params.at,
		immediateCause,
		contributingCauseErrorIds: Object.freeze(contributingCauseErrorIds),
		partialRecoveryErrorIds: Object.freeze(partialRecoveryErrorIds),
		verifiedRecoveryErrorIds: Object.freeze(verifiedRecoveryErrorIds),
		historicalDefects: Object.freeze(
			state.historicalDefects.map((defect) =>
				Object.freeze({ ...defect, notes: Object.freeze([...defect.notes]) }),
			),
		),
	});
	const terminalConditions = [...state.terminalConditions, terminal];
	pushEvent("terminal_classified", {
		terminalId: terminal.terminalId,
		attempt: terminal.attempt,
		stopReason: terminal.stopReason,
		immediateCause: terminal.immediateCause,
		contributingCauseErrorIds: terminal.contributingCauseErrorIds,
		partialRecoveryErrorIds: terminal.partialRecoveryErrorIds,
		verifiedRecoveryErrorIds: terminal.verifiedRecoveryErrorIds,
		historicalDefectAttemptCount: terminal.historicalDefects.length,
	});
	return Object.freeze({
		schemaVersion: 1 as const,
		events: Object.freeze(events),
		errors: Object.freeze(errors),
		historicalDefects: state.historicalDefects,
		terminalConditions: Object.freeze(terminalConditions),
		lastSeq: seq,
	});
}

export function causalLedgerEventLine(event: PodaCausalLedgerEvent): string {
	return `${JSON.stringify(event)}\n`;
}
