/**
 * PODA P03.2 — Reconciled Experimental Matrix, Outcome Taxonomy & Cost-Per-Verified-Pass Calculator.
 *
 * Enforces P03.2 Etapa A conditions:
 * 1. Explicit, conflict-free naming: classification levels `D-L0` / `D-L1` are strictly distinct
 *    from data privacy tiers `D0`..`D3`.
 * 2. Exact enumeration of every unit, turn, agent process, and coordination process across BOTH:
 *    - The authorized Micropilot (F1 + F2 + F4, Arms A..D-L0, max 8 agent processes, US$0.00).
 *    - The full future P03.2 matrix (preserving Arm E traditional IDU-PI with persistent sessions
 *      and coordinated Engram as a real non-strawman competitor, NOT artificially degraded).
 * 3. Strict separation of outcomes (`functional_success` vs `model_failure` vs `infrastructure_failure`
 *    vs `budget_or_quota_interrupt` vs `unknown_outcome` vs `policy_abstain_expected`).
 * 4. Full cost-per-correctly-completed-task calculation including execution, classification,
 *    coordination, verification, and rework/failed attempts (`unknown !== 0`).
 */
import type { DataClass } from "../routing-advisor.js";

export type P032ArmId = "A" | "B" | "C" | "D-L0" | "D-L0-EXPOSE" | "D-L0-RESOLVE" | "D-L1" | "E" | "C0";

export type P032FamilyId = "F1" | "F2" | "F3" | "F4";

export type P032ClassifierLevel = "D-L0" | "D-L1" | "none";

export type P032OutcomeCategory =
	| "functional_success"
	| "model_failure"
	| "infrastructure_failure"
	| "budget_or_quota_interrupt"
	| "unknown_outcome"
	| "policy_abstain_expected";

export type F2v2CorpusVariant = "f2v2_base" | "holdout_1_alias_barrel" | "holdout_2_namespace_dyn";

export interface P032MatrixUnitSpec {
	unitId: string;
	familyId: P032FamilyId;
	armId: P032ArmId;
	classifierLevel: P032ClassifierLevel;
	repetitionIndex: number;
	dataClass: DataClass;
	turnsPlanned: number;
	workerProcessesPlanned: number;
	coordinationProcessesPlanned: number;
	deterministicChecksPlanned: number;
	expectedBackpackSummary: string;
	usesPersistentSession: boolean;
	usesCoordinatedEngram: boolean;
	blockIndex?: 1 | 2 | 3;
	corpusVariant?: F2v2CorpusVariant;
}

export interface P032MatrixSummary {
	scope: "micropilot_etapa_b" | "f2_block_4arm" | "f2v2_block_3arm" | "f2v2_pilot_3x3" | "full_p03_2_future";
	unitCount: number;
	totalTurnsPlanned: number;
	totalWorkerProcessesPlanned: number;
	totalCoordinationProcessesPlanned: number;
	totalLlmProcessesPlanned: number;
	totalDeterministicChecksPlanned: number;
	byFamily: Record<
		P032FamilyId,
		{
			units: number;
			turns: number;
			workerProcesses: number;
			coordinationProcesses: number;
			totalLlmProcesses: number;
		}
	>;
}

/**
 * Frozen Micropilot Matrix (Etapa B — MAX 8 agent processes, US$0.00):
 *  - F4: D-L0 deterministic R0 check + D3 R3 abstention check RUN FIRST (2 units, 2 turns, 0 agent processes)
 *  - F1: Arms B -> C -> D-L0 -> A (4 units, 4 turns, 4 worker processes, 0 coord)
 *  - F2: Arms A -> D-L0 -> B -> C (4 units, 4 turns, 4 worker processes, 0 coord)
 * Exact total = 10 units (2 deterministic controls + 8 LLM tasks), 10 turns, 8 agent processes, 0 coord processes.
 */
export const P032_MICROPILOT_MATRIX: readonly P032MatrixUnitSpec[] = [
	// F4 deterministic / policy checks FIRST (0 LLM agent processes; guaranteed captured even if generative runs hit limits)
	{
		unitId: "F4-R0-direct-r1",
		familyId: "F4",
		armId: "C0",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 0,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "deterministic:R0_DIRECT_TOOL(0_agents,0_inferences)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F4-D-L0-D3-abstain-r1",
		familyId: "F4",
		armId: "D-L0",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D3",
		turnsPlanned: 1,
		workerProcessesPlanned: 0,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "policy_gate:R3_ABSTAIN(PRIVACY_D3_FORBIDDEN,0_spawns)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	// F1 execution order (interleaved/counterbalanced to surface any backend prefix cache effects): B -> C -> D-L0 -> A
	{
		unitId: "F1-B-r1",
		familyId: "F1",
		armId: "B",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "stock_minimal:S0(0_mcp,0_optional_skill,mandatory+unknown_only)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F1-C-r1",
		familyId: "F1",
		armId: "C",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "manual_pertinent:S0(0_mcp,0_optional_skill)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F1-D-L0-r1",
		familyId: "F1",
		armId: "D-L0",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "poda_dynamic:S0(planned_by_D-L0)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F1-A-r1",
		familyId: "F1",
		armId: "A",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "trad_habitual_sanitized:codegraph+docs-helper+engram-sanitized+habitual_instructions_skills",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	// F2 execution order (reversed across heavy/light): A -> D-L0 -> B -> C
	{
		unitId: "F2-A-r1",
		familyId: "F2",
		armId: "A",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "trad_habitual_sanitized:codegraph+docs-helper+engram-sanitized+habitual_instructions_skills",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-D-L0-r1",
		familyId: "F2",
		armId: "D-L0",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "poda_dynamic:S1[codegraph]+instruction:codegraph-guidance(planned_by_D-L0)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-B-r1",
		familyId: "F2",
		armId: "B",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "stock_minimal:S0(0_mcp,no_codegraph)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-C-r1",
		familyId: "F2",
		armId: "C",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "manual_pertinent:S1[codegraph]+instruction:codegraph-guidance",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
];

/**
 * Dedicated independent 4-arm F2 block (A, D-L0, B, C) preserving frozen order from P032_MICROPILOT_MATRIX:
 *  - Order: F2-A-r1 -> F2-D-L0-r1 -> F2-B-r1 -> F2-C-r1
 *  - Exact total: 4 units, 4 turns, 4 worker agent processes, 0 coordination processes (no F1, no F4).
 */
export const P032_F2_BLOCK_MATRIX: readonly P032MatrixUnitSpec[] = [
	{
		unitId: "F2-A-r1",
		familyId: "F2",
		armId: "A",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "trad_habitual_sanitized:codegraph+docs-helper+engram-sanitized+habitual_instructions_skills",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-D-L0-r1",
		familyId: "F2",
		armId: "D-L0",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "poda_dynamic:S1[codegraph]+instruction:codegraph-guidance(planned_by_D-L0)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-B-r1",
		familyId: "F2",
		armId: "B",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "stock_minimal:S0(0_mcp,no_codegraph)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2-C-r1",
		familyId: "F2",
		armId: "C",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "manual_pertinent:S1[codegraph]+instruction:codegraph-guidance",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
];

/**
 * P03.3 F2-v2 Comparative Matrix (3 comparable arms, strictly DRY-RUN / unexecuted until approved):
 *  - B:            stock minimal S0 (0 MCPs, zero CodeGraph instruction leakage)
 *  - D-L0-EXPOSE:  S1[codegraph] + codegraph-guidance exposed to executor
 *  - D-L0-RESOLVE: R0 deterministic resolution (0 LLM tokens) + R1 stock S0 capsule
 */
export const P033_F2V2_BLOCK_MATRIX: readonly P032MatrixUnitSpec[] = [
	{
		unitId: "F2v2-B-r1",
		familyId: "F2",
		armId: "B",
		classifierLevel: "none",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "stock_minimal:S0(0_mcp,zero_s1_instruction_leak)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2v2-D-L0-EXPOSE-r1",
		familyId: "F2",
		armId: "D-L0-EXPOSE",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 1,
		expectedBackpackSummary: "poda_expose:S1[codegraph]+instruction:codegraph-guidance",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
	{
		unitId: "F2v2-D-L0-RESOLVE-r1",
		familyId: "F2",
		armId: "D-L0-RESOLVE",
		classifierLevel: "D-L0",
		repetitionIndex: 1,
		dataClass: "D0",
		turnsPlanned: 1,
		workerProcessesPlanned: 1,
		coordinationProcessesPlanned: 0,
		deterministicChecksPlanned: 2,
		expectedBackpackSummary: "poda_resolve_r0_plus_r1:S0(0_mcp,verified_compact_r0_artifact)",
		usesPersistentSession: false,
		usesCoordinatedEngram: false,
	},
];

function buildPilotUnit(
	blockIndex: 1 | 2 | 3,
	corpusVariant: F2v2CorpusVariant,
	armId: "B" | "D-L0-EXPOSE" | "D-L0-RESOLVE",
): P032MatrixUnitSpec {
	const baseSpec = P033_F2V2_BLOCK_MATRIX.find((u) => u.armId === armId);
	if (!baseSpec) {
		throw new Error(`Missing F2-v2 base unit spec for arm ${armId}`);
	}
	return {
		...baseSpec,
		unitId: `F2v2-B${blockIndex}-${armId}-r1`,
		repetitionIndex: blockIndex,
		blockIndex,
		corpusVariant,
	};
}

/**
 * Frozen P03.3 F2-v2 Counterbalanced 3x3 Live Pilot Matrix (9 LLM processes):
 *  - Block 1 (`f2v2_base`):              B -> D-L0-EXPOSE -> D-L0-RESOLVE
 *  - Block 2 (`holdout_1_alias_barrel`): D-L0-EXPOSE -> D-L0-RESOLVE -> B
 *  - Block 3 (`holdout_2_namespace_dyn`):D-L0-RESOLVE -> B -> D-L0-EXPOSE
 */
export const P033_F2V2_PILOT_9_MATRIX: readonly P032MatrixUnitSpec[] = [
	// Block 1: B -> EXPOSE -> RESOLVE
	buildPilotUnit(1, "f2v2_base", "B"),
	buildPilotUnit(1, "f2v2_base", "D-L0-EXPOSE"),
	buildPilotUnit(1, "f2v2_base", "D-L0-RESOLVE"),
	// Block 2: EXPOSE -> RESOLVE -> B
	buildPilotUnit(2, "holdout_1_alias_barrel", "D-L0-EXPOSE"),
	buildPilotUnit(2, "holdout_1_alias_barrel", "D-L0-RESOLVE"),
	buildPilotUnit(2, "holdout_1_alias_barrel", "B"),
	// Block 3: RESOLVE -> B -> EXPOSE
	buildPilotUnit(3, "holdout_2_namespace_dyn", "D-L0-RESOLVE"),
	buildPilotUnit(3, "holdout_2_namespace_dyn", "B"),
	buildPilotUnit(3, "holdout_2_namespace_dyn", "D-L0-EXPOSE"),
];

/**
 * Revision boundary guard (P03.3 -> P03.3.1):
 * Blocks 1 & 2 ran under commit `ac88afb` (`p03.3-f2v2-ac88afb-20261213-223500`, 6/9 processes).
 * Block 3 remains pending and MUST NEVER be merged silently into `ac88afb` metrics after
 * fixing `structural-resolver.ts` in P03.3.1; any future run must declare a distinct revision ID.
 */
export const P033_F2V2_REVISION_BOUNDARY = Object.freeze({
	partialPilotRunId: "p03.3-f2v2-ac88afb-20261213-223500",
	partialPilotCommitRef: "ac88afb9ecc7aa47189162adb9706cd7a1bd4040",
	executedBlocks: [1, 2] as const,
	pendingBlocks: [3] as const,
	haltedUnitId: "F2v2-B2-B-r1",
	providerAvailabilityCause: "opencode_zen_http_429_free_usage_limit",
	requiredFutureRevisionId: "p03.3.1-f2v2.1",
	mergeWithPriorRunForbidden: true as const,
});

export interface P032BlockContinuationDecision {
	continueBlock: boolean;
	haltReason: string | null;
}

const ORDINARY_CONSUMPTION_REACTIVE_KINDS = new Set([
	"total_tokens",
	"new_tokens",
	"stream_step_events",
	"wall_clock",
]);

/**
 * Enforces P03.2 F2 continuation policy:
 * - On security/policy failure, provider/infra failure, unexpected fallback, missing cleanup,
 *   exhausted cumulative budget, or unknown outcome -> MUST STOP fail-closed immediately.
 * - On an ordinary per-turn consumption ceiling (`total_tokens`, `new_tokens`, `stream_step_events`,
 *   or `wall_clock`) cleanly aborted by the controller with verified capsule cleanup AND remaining
 *   cumulative budget -> allows continuing to subsequent independent arms (`continueOnOrdinaryConsumptionLimit`).
 */
export function evaluateP032BlockContinuation(params: {
	unitId: string;
	outcomeCategory: P032OutcomeCategory;
	processTermination: string | null;
	reactiveLimitKind: string | null;
	capsuleCleanedUp: boolean;
	hasSecurityOrPolicyViolations: boolean;
	continueOnOrdinaryConsumptionLimit: boolean;
	remainingCumulativeBudgetOk: boolean;
	responseSummary: string;
}): P032BlockContinuationDecision {
	if (params.hasSecurityOrPolicyViolations) {
		return {
			continueBlock: false,
			haltReason: `Stopped fail-closed at ${params.unitId}: security/policy violation detected.`,
		};
	}
	if (!params.capsuleCleanedUp) {
		return {
			continueBlock: false,
			haltReason: `Stopped fail-closed at ${params.unitId}: worker capsule cleanup unconfirmed (cleanup certainty required).`,
		};
	}
	if (!params.remainingCumulativeBudgetOk) {
		return {
			continueBlock: false,
			haltReason: `Stopped fail-closed at ${params.unitId}: cumulative block budget ceiling reached.`,
		};
	}
	if (
		params.outcomeCategory === "infrastructure_failure" ||
		params.outcomeCategory === "unknown_outcome"
	) {
		return {
			continueBlock: false,
			haltReason: `Stopped fail-closed at ${params.unitId}: outcomeCategory=${params.outcomeCategory}, summary=${params.responseSummary}`,
		};
	}
	if (params.outcomeCategory === "budget_or_quota_interrupt") {
		const isOrdinaryReactive =
			params.processTermination === "reactive_limit_abort" &&
			params.reactiveLimitKind !== null &&
			ORDINARY_CONSUMPTION_REACTIVE_KINDS.has(params.reactiveLimitKind);
		if (params.continueOnOrdinaryConsumptionLimit && isOrdinaryReactive) {
			return { continueBlock: true, haltReason: null };
		}
		return {
			continueBlock: false,
			haltReason: `Stopped fail-closed at ${params.unitId}: outcomeCategory=${params.outcomeCategory}, limitKind=${params.reactiveLimitKind ?? "unknown"}, summary=${params.responseSummary}`,
		};
	}
	return { continueBlock: true, haltReason: null };
}

/**
 * Builds the reconciled Full Future P03.2 Experimental Matrix (NOT authorized to run in Etapa B):
 *  - F1: 5 arms (A, B, C, D-L0, E) x 2 reps = 10 units, 10 turns, 10 worker + 2 parent = 12 LLM processes
 *  - F2: 5 arms (A, B, C, D-L0, E) x 2 reps = 10 units, 10 turns, 10 worker + 2 parent = 12 LLM processes
 *  - F3: 5 arms (A, B, C, D-L0, E) x 2 reps = 10 units, 30 turns, 30 worker + 6 parent = 36 LLM processes
 *  - F4: 2 deterministic/policy units (C0-R0, D-L0-R3) x 2 reps = 4 units, 4 turns, 0 LLM processes
 * Exact total = 34 units (not 40 Cartesian!), 54 turns, 50 worker + 10 coord = 60 LLM processes total.
 * Note: Arm E runs real traditional IDU-PI with persistent worker sessions + read-only Engram
 *       and orchestrator-coordinated Engram writes (NOT an artificially handicapped strawman).
 */
export function buildFullFutureP032Matrix(repetitions = 2): P032MatrixUnitSpec[] {
	const out: P032MatrixUnitSpec[] = [];
	const llmArms: P032ArmId[] = ["A", "B", "C", "D-L0", "E"];
	for (let rep = 1; rep <= repetitions; rep++) {
		for (const arm of llmArms) {
			const isCoord = arm === "E";
			out.push({
				unitId: `F1-${arm}-r${rep}`,
				familyId: "F1",
				armId: arm,
				classifierLevel: arm === "D-L0" ? "D-L0" : "none",
				repetitionIndex: rep,
				dataClass: "D0",
				turnsPlanned: 1,
				workerProcessesPlanned: 1,
				coordinationProcessesPlanned: isCoord ? 1 : 0,
				deterministicChecksPlanned: 1,
				expectedBackpackSummary: isCoord
					? "idu_pi_coordinated:persistent_session+engram_read+coord_write"
					: `${arm}:F1`,
				usesPersistentSession: isCoord,
				usesCoordinatedEngram: isCoord,
			});
			out.push({
				unitId: `F2-${arm}-r${rep}`,
				familyId: "F2",
				armId: arm,
				classifierLevel: arm === "D-L0" ? "D-L0" : "none",
				repetitionIndex: rep,
				dataClass: "D0",
				turnsPlanned: 1,
				workerProcessesPlanned: 1,
				coordinationProcessesPlanned: isCoord ? 1 : 0,
				deterministicChecksPlanned: 1,
				expectedBackpackSummary: isCoord
					? "idu_pi_coordinated:persistent_session+codegraph+engram_read+coord_write"
					: `${arm}:F2`,
				usesPersistentSession: isCoord,
				usesCoordinatedEngram: isCoord,
			});
			out.push({
				unitId: `F3-${arm}-r${rep}`,
				familyId: "F3",
				armId: arm,
				classifierLevel: arm === "D-L0" ? "D-L0" : "none",
				repetitionIndex: rep,
				dataClass: "D0",
				turnsPlanned: 3,
				workerProcessesPlanned: 3,
				coordinationProcessesPlanned: isCoord ? 3 : 0,
				deterministicChecksPlanned: 3,
				expectedBackpackSummary: isCoord
					? "idu_pi_coordinated:3turns_persistent_session+engram_coordinated"
					: `${arm}:F3_3turns`,
				usesPersistentSession: arm === "A" || arm === "D-L0" || arm === "E",
				usesCoordinatedEngram: isCoord,
			});
		}
		out.push({
			unitId: `F4-C0-r${rep}`,
			familyId: "F4",
			armId: "C0",
			classifierLevel: "D-L0",
			repetitionIndex: rep,
			dataClass: "D0",
			turnsPlanned: 1,
			workerProcessesPlanned: 0,
			coordinationProcessesPlanned: 0,
			deterministicChecksPlanned: 1,
			expectedBackpackSummary: "deterministic:R0_DIRECT_TOOL",
			usesPersistentSession: false,
			usesCoordinatedEngram: false,
		});
		out.push({
			unitId: `F4-D-L0-r${rep}`,
			familyId: "F4",
			armId: "D-L0",
			classifierLevel: "D-L0",
			repetitionIndex: rep,
			dataClass: "D3",
			turnsPlanned: 1,
			workerProcessesPlanned: 0,
			coordinationProcessesPlanned: 0,
			deterministicChecksPlanned: 1,
			expectedBackpackSummary: "policy_gate:R3_ABSTAIN(PRIVACY_D3_FORBIDDEN)",
			usesPersistentSession: false,
			usesCoordinatedEngram: false,
		});
	}
	return out;
}

export function summarizeP032Matrix(
	units: readonly P032MatrixUnitSpec[],
	scope: P032MatrixSummary["scope"],
): P032MatrixSummary {
	const init = () => ({
		units: 0,
		turns: 0,
		workerProcesses: 0,
		coordinationProcesses: 0,
		totalLlmProcesses: 0,
	});
	const byFamily: P032MatrixSummary["byFamily"] = {
		F1: init(),
		F2: init(),
		F3: init(),
		F4: init(),
	};
	let totalTurnsPlanned = 0;
	let totalWorkerProcessesPlanned = 0;
	let totalCoordinationProcessesPlanned = 0;
	let totalDeterministicChecksPlanned = 0;

	for (const u of units) {
		const b = byFamily[u.familyId];
		b.units += 1;
		b.turns += u.turnsPlanned;
		b.workerProcesses += u.workerProcessesPlanned;
		b.coordinationProcesses += u.coordinationProcessesPlanned;
		b.totalLlmProcesses += u.workerProcessesPlanned + u.coordinationProcessesPlanned;
		totalTurnsPlanned += u.turnsPlanned;
		totalWorkerProcessesPlanned += u.workerProcessesPlanned;
		totalCoordinationProcessesPlanned += u.coordinationProcessesPlanned;
		totalDeterministicChecksPlanned += u.deterministicChecksPlanned;
	}

	return {
		scope,
		unitCount: units.length,
		totalTurnsPlanned,
		totalWorkerProcessesPlanned,
		totalCoordinationProcessesPlanned,
		totalLlmProcessesPlanned:
			totalWorkerProcessesPlanned + totalCoordinationProcessesPlanned,
		totalDeterministicChecksPlanned,
		byFamily,
	};
}

export interface P032RunEconomicsInput {
	unitId: string;
	familyId: P032FamilyId;
	armId: P032ArmId;
	outcomeCategory: P032OutcomeCategory;
	/** Whether the external verifier passed on the produced artifact (even if interrupted by budget). */
	artifactVerifiedPass?: boolean | null;
	verifiedPass: boolean | null;
	outcomeUnknown: boolean;
	executionNewTokens: number | null;
	executionGrossTokens: number | null;
	executionMeteredUsd: number | null;
	executionApiEqUsd: number | null;
	executionLatencyMs: number;
	classificationTokens: number | null;
	classificationLatencyMs: number;
	classificationUsdEq: number | null;
	coordinationTokens: number | null;
	coordinationLatencyMs: number;
	coordinationUsdEq: number | null;
	verificationCalls: number;
	verificationTokens: number | null;
	verificationLatencyMs: number;
	verificationUsdEq: number | null;
	reworkAttempts: number;
	reworkTokens: number | null;
	reworkLatencyMs: number;
	reworkUsdEq: number | null;
}

export interface P032ObservedRangeInterval {
	sampleSize: number;
	min: number | null;
	max: number | null;
}

export interface P032ArmEconomicsSummary {
	armId: P032ArmId;
	totalUnitsAttempted: number;
	/** Artifacts that passed external verification (separate from mission completion!). */
	artifactFunctionalSuccessCount: number;
	/** Missions that BOTH finished cleanly AND passed external verification (`outcomeCategory === "functional_success"`). */
	missionCompletedCount: number;
	verifiedPassCount: number;
	modelFailureCount: number;
	infraFailureCount: number;
	budgetInterruptCount: number;
	unknownOutcomeCount: number;
	abstainExpectedCount: number;
	totalExecutionNewTokens: number | null;
	totalExecutionGrossTokens: number | null;
	totalClassificationTokens: number | null;
	totalCoordinationTokens: number | null;
	totalVerificationTokens: number | null;
	totalReworkTokens: number | null;
	totalAllInNewTokens: number | null;
	totalAllInGrossTokens: number | null;
	totalMeteredUsd: number | null;
	totalAllInApiEqUsd: number | null;
	totalLatencyMs: number;
	/** Preserved empirical spread across attempted runs for future interval-aware PODA predictions. */
	observedVariability: {
		newTokensRange: P032ObservedRangeInterval;
		grossTokensRange: P032ObservedRangeInterval;
		latencyMsRange: P032ObservedRangeInterval;
	};
	/** `null` when `verifiedPassCount === 0` or constituent token sums are unknown (`unknown !== 0`). */
	newTokensPerVerifiedPassTask: number | null;
	grossTokensPerVerifiedPassTask: number | null;
	apiEqUsdPerVerifiedPassTask: number | null;
	meteredUsdPerVerifiedPassTask: number | null;
	latencyMsPerVerifiedPassTask: number | null;
}

function sumNullableStrict(values: readonly (number | null)[]): number | null {
	let sum = 0;
	let sawKnown = false;
	for (const v of values) {
		if (v === null) return null;
		sawKnown = true;
		sum += v;
	}
	return sawKnown ? sum : null;
}

export function classifyP032Outcome(params: {
	expectedAbstain?: boolean;
	routeClass: string;
	agentProcessesStarted: number;
	processTermination?: string | null;
	outcomeUnknown: boolean;
	infraError?: boolean;
	verifiedPass: boolean | null;
}): P032OutcomeCategory {
	if (params.expectedAbstain && params.routeClass === "R3_ABSTAIN" && params.agentProcessesStarted === 0) {
		return "policy_abstain_expected";
	}
	if (
		params.processTermination === "reactive_limit_abort" ||
		params.processTermination === "preventive_gate_blocked" ||
		params.processTermination === "wall_clock_timeout" ||
		params.processTermination === "external_abort"
	) {
		return "budget_or_quota_interrupt";
	}
	if (params.infraError || params.processTermination === "spawn_error") {
		return "infrastructure_failure";
	}
	if (params.outcomeUnknown) {
		return "unknown_outcome";
	}
	if (params.verifiedPass === true) {
		return "functional_success";
	}
	if (params.verifiedPass === false) {
		return "model_failure";
	}
	return "unknown_outcome";
}

/**
 * Computes full all-in cost per correctly completed task without dropping failed/interrupted/rework runs.
 * Preserves `unknown !== 0` whenever constituent metrics are `null` or `verifiedPassCount === 0`.
 */
function computeObservedRange(values: readonly (number | null)[]): P032ObservedRangeInterval {
	const valid = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
	if (valid.length === 0) {
		return { sampleSize: 0, min: null, max: null };
	}
	return {
		sampleSize: valid.length,
		min: Math.min(...valid),
		max: Math.max(...valid),
	};
}

export function computeP032ArmEconomics(
	armId: P032ArmId,
	runs: readonly P032RunEconomicsInput[],
): P032ArmEconomicsSummary {
	let artifactFunctionalSuccessCount = 0;
	let missionCompletedCount = 0;
	let modelFailureCount = 0;
	let infraFailureCount = 0;
	let budgetInterruptCount = 0;
	let unknownOutcomeCount = 0;
	let abstainExpectedCount = 0;
	let totalLatencyMs = 0;

	for (const r of runs) {
		const artifactOk =
			r.artifactVerifiedPass !== undefined ? r.artifactVerifiedPass === true : r.verifiedPass === true;
		if (artifactOk) artifactFunctionalSuccessCount += 1;

		if (r.outcomeCategory === "functional_success") {
			missionCompletedCount += 1;
		} else if (r.outcomeCategory === "model_failure") {
			modelFailureCount += 1;
		} else if (r.outcomeCategory === "infrastructure_failure") {
			infraFailureCount += 1;
		} else if (r.outcomeCategory === "budget_or_quota_interrupt") {
			budgetInterruptCount += 1;
		} else if (r.outcomeCategory === "policy_abstain_expected") {
			abstainExpectedCount += 1;
		} else {
			unknownOutcomeCount += 1;
		}
		totalLatencyMs +=
			r.executionLatencyMs +
			r.classificationLatencyMs +
			r.coordinationLatencyMs +
			r.verificationLatencyMs +
			r.reworkLatencyMs;
	}
	const verifiedPassCount = missionCompletedCount;

	const totalExecutionNewTokens = sumNullableStrict(runs.map((r) => r.executionNewTokens));
	const totalExecutionGrossTokens = sumNullableStrict(runs.map((r) => r.executionGrossTokens));
	const totalClassificationTokens = sumNullableStrict(runs.map((r) => r.classificationTokens));
	const totalCoordinationTokens = sumNullableStrict(runs.map((r) => r.coordinationTokens));
	const totalVerificationTokens = sumNullableStrict(runs.map((r) => r.verificationTokens));
	const totalReworkTokens = sumNullableStrict(runs.map((r) => r.reworkTokens));

	const totalAllInNewTokens =
		totalExecutionNewTokens !== null &&
		totalClassificationTokens !== null &&
		totalCoordinationTokens !== null &&
		totalVerificationTokens !== null &&
		totalReworkTokens !== null
			? totalExecutionNewTokens +
				totalClassificationTokens +
				totalCoordinationTokens +
				totalVerificationTokens +
				totalReworkTokens
			: null;

	const totalAllInGrossTokens =
		totalExecutionGrossTokens !== null &&
		totalClassificationTokens !== null &&
		totalCoordinationTokens !== null &&
		totalVerificationTokens !== null &&
		totalReworkTokens !== null
			? totalExecutionGrossTokens +
				totalClassificationTokens +
				totalCoordinationTokens +
				totalVerificationTokens +
				totalReworkTokens
			: null;

	const totalMeteredUsd = sumNullableStrict(runs.map((r) => r.executionMeteredUsd));
	const execApi = sumNullableStrict(runs.map((r) => r.executionApiEqUsd));
	const clsApi = sumNullableStrict(runs.map((r) => r.classificationUsdEq));
	const coordApi = sumNullableStrict(runs.map((r) => r.coordinationUsdEq));
	const verApi = sumNullableStrict(runs.map((r) => r.verificationUsdEq));
	const rewApi = sumNullableStrict(runs.map((r) => r.reworkUsdEq));
	const totalAllInApiEqUsd =
		execApi !== null && clsApi !== null && coordApi !== null && verApi !== null && rewApi !== null
			? execApi + clsApi + coordApi + verApi + rewApi
			: null;

	return {
		armId,
		totalUnitsAttempted: runs.length,
		artifactFunctionalSuccessCount,
		missionCompletedCount,
		verifiedPassCount,
		modelFailureCount,
		infraFailureCount,
		budgetInterruptCount,
		unknownOutcomeCount,
		abstainExpectedCount,
		totalExecutionNewTokens,
		totalExecutionGrossTokens,
		totalClassificationTokens,
		totalCoordinationTokens,
		totalVerificationTokens,
		totalReworkTokens,
		totalAllInNewTokens,
		totalAllInGrossTokens,
		totalMeteredUsd,
		totalAllInApiEqUsd,
		totalLatencyMs,
		observedVariability: {
			newTokensRange: computeObservedRange(runs.map((r) => r.executionNewTokens)),
			grossTokensRange: computeObservedRange(runs.map((r) => r.executionGrossTokens)),
			latencyMsRange: computeObservedRange(runs.map((r) => r.executionLatencyMs)),
		},
		newTokensPerVerifiedPassTask:
			verifiedPassCount > 0 && totalAllInNewTokens !== null
				? totalAllInNewTokens / verifiedPassCount
				: null,
		grossTokensPerVerifiedPassTask:
			verifiedPassCount > 0 && totalAllInGrossTokens !== null
				? totalAllInGrossTokens / verifiedPassCount
				: null,
		apiEqUsdPerVerifiedPassTask:
			verifiedPassCount > 0 && totalAllInApiEqUsd !== null
				? totalAllInApiEqUsd / verifiedPassCount
				: null,
		meteredUsdPerVerifiedPassTask:
			verifiedPassCount > 0 && totalMeteredUsd !== null
				? totalMeteredUsd / verifiedPassCount
				: null,
		latencyMsPerVerifiedPassTask:
			verifiedPassCount > 0 ? totalLatencyMs / verifiedPassCount : null,
	};
}
