/**
 * PODA P05.0 — Experimental Continuity & Fair IDU-PI Comparison Prep (DRY-RUN ONLY).
 *
 * Strictly $0.00 spend, 0 generative inferences, 0 experimental quota consumed.
 * Prepares two independent experimental blocks for future authorized execution:
 *   Block A: Minimal live native continuity pilot on Pi v1.10.0 + CommandCode
 *            DeepSeek V4.1 Flash (comparing fresh vs resumed `PI_CODING_AGENT_SESSION_DIR`
 *            across controller restart + dynamic backpack change, isolating inter-turn
 *            cache vs intra-turn cache).
 *   Block B: Fair paired comparison against Traditional IDU-PI using REAL persistent
 *            worker sessions (`session-ids.ts` + `sessions.json`), real delegation,
 *            and real coordinated read-only Engram (NOT an artificially degraded baseline).
 */
import type { TaskClass } from "../routing-advisor.js";

export interface P05PilotPrepSpec {
	schemaVersion: 1;
	prepId: string;
	dryRunOnly: true;
	readyForLiveExecution: boolean;
	authorizedLiveSpendUsd: 0;
	executedInferences: 0;
	targetHarness: string;
	targetCliVersion: string;
	provider: string;
	model: string;
	dataClass: "D0";
	continuityGuarantees: {
		dedicatedSessionDir: true;
		separatedFromDisposableAgentDir: true;
		cockpitDirIsolatedFromWorkerCapsules: true;
		exclusiveSessionExecutionLock: true;
		fallbackAutoDisabled: true;
		autoRetryOnUnknownOutcomeDisabled: true;
	};
	turnsPlanned: Array<{
		turn: number;
		action: string;
		expectedContinuityOutcome: string;
		measuresInterTurnCache: boolean;
	}>;
	frozenBudgetLimits: {
		maxAgentProcessesTotal: number;
		maxGrossTokensPerTurn: number;
		maxNewTokensPerTurn: number;
		maxStreamEventsPerTurn: number;
		maxWallClockMsPerTurn: number;
		maxAdditionalMonetarySpendUsd: 0;
		commandCodeReserve5hPct: number;
		commandCodeReserveWeeklyPct: number;
	};
}

export interface P05FairComparisonArm {
	armId: "traditional_idupi" | "poda_dynamic_continuity";
	label: string;
	usesPersistentWorkerSessions: boolean;
	sessionStoreMechanism: string;
	usesCoordinatedEngram: boolean;
	engramWorkerMode: "read_only_workers_orchestrator_writes";
	usesRealDelegationWhenComposite: boolean;
	antiStrawmanGuarantees: string[];
}

export interface P05FairComparisonPrepSpec {
	schemaVersion: 1;
	prepId: string;
	dryRunOnly: true;
	authorizedLiveSpendUsd: 0;
	executedInferences: 0;
	pairedTaskFamilies: Array<{
		familyId: string;
		taskClass: TaskClass;
		requiresMultiTurnContinuity: boolean;
		description: string;
	}>;
	arms: P05FairComparisonArm[];
	requiredMetrics: string[];
	epistemicConstraints: string[];
}

export function buildP05PiCommandCodeContinuityPilotSpec(): P05PilotPrepSpec {
	return {
		schemaVersion: 1,
		prepId: "P05-PILOT-PI-CMDC-CONTINUITY-PREP",
		dryRunOnly: true,
		readyForLiveExecution: false,
		authorizedLiveSpendUsd: 0,
		executedInferences: 0,
		targetHarness: "pi",
		targetCliVersion: "1.10.0",
		provider: "commandcode",
		model: "deepseek-v4.1-flash",
		dataClass: "D0",
		continuityGuarantees: {
			dedicatedSessionDir: true,
			separatedFromDisposableAgentDir: true,
			cockpitDirIsolatedFromWorkerCapsules: true,
			exclusiveSessionExecutionLock: true,
			fallbackAutoDisabled: true,
			autoRetryOnUnknownOutcomeDisabled: true,
		},
		turnsPlanned: [
			{
				turn: 1,
				action: "Cold start S0 isolated session in PI_CODING_AGENT_SESSION_DIR on synthetic D0 fixture",
				expectedContinuityOutcome: "new_session_no_prior",
				measuresInterTurnCache: false,
			},
			{
				turn: 2,
				action: "Controller restart from persisted OperationalState -> resume exact native Pi session ID",
				expectedContinuityOutcome: "compatible_reuse",
				measuresInterTurnCache: true,
			},
			{
				turn: 3,
				action: "Authorized hot backpack switch adding read-only skill/tool check while preserving native session",
				expectedContinuityOutcome: "authorized_hot_backpack_switch",
				measuresInterTurnCache: true,
			},
		],
		frozenBudgetLimits: {
			maxAgentProcessesTotal: 3,
			maxGrossTokensPerTurn: 400_000,
			maxNewTokensPerTurn: 80_000,
			maxStreamEventsPerTurn: 22,
			maxWallClockMsPerTurn: 150_000,
			maxAdditionalMonetarySpendUsd: 0,
			commandCodeReserve5hPct: 20,
			commandCodeReserveWeeklyPct: 25,
		},
	};
}

export function buildP05TraditionalIduPiFairComparisonSpec(): P05FairComparisonPrepSpec {
	return {
		schemaVersion: 1,
		prepId: "P05-FAIR-COMPARISON-TRADITIONAL-IDUPI-PREP",
		dryRunOnly: true,
		authorizedLiveSpendUsd: 0,
		executedInferences: 0,
		pairedTaskFamilies: [
			{
				familyId: "multi-turn-edit-continuity",
				taskClass: "small_edit",
				requiresMultiTurnContinuity: true,
				description: "2-turn sequential edit + regression fix on synthetic D0 TS repository",
			},
			{
				familyId: "structural-r0-plus-impl",
				taskClass: "multi_module",
				requiresMultiTurnContinuity: true,
				description: "Structural dependency analysis followed by surgical cross-file update on synthetic D0 repo",
			},
		],
		arms: [
			{
				armId: "traditional_idupi",
				label: "Traditional IDU-PI (persistent sessions + delegation + coordinated RO Engram)",
				usesPersistentWorkerSessions: true,
				sessionStoreMechanism: "src/session-ids.ts (findOwnerSessionEntry + sessions.json native resume)",
				usesCoordinatedEngram: true,
				engramWorkerMode: "read_only_workers_orchestrator_writes",
				usesRealDelegationWhenComposite: true,
				antiStrawmanGuarantees: [
					"Uses real persistent worker sessions rather than cold one-shot invocations",
					"Uses real read-only Engram access for workers with orchestrator-owned writes",
					"Uses real role-scoped profiles from active configuration without artificial prompt bloat",
				],
			},
			{
				armId: "poda_dynamic_continuity",
				label: "PODA P05 (pre-launch backpack + native continuity + deterministic R0 + handoff)",
				usesPersistentWorkerSessions: true,
				sessionStoreMechanism: "PodaOperationalState + dedicated session dir + backpackFingerprint",
				usesCoordinatedEngram: true,
				engramWorkerMode: "read_only_workers_orchestrator_writes",
				usesRealDelegationWhenComposite: true,
				antiStrawmanGuarantees: [
					"Includes full classification, R0 resolution, verification, and handoff overhead in total cost",
					"Measures both firstStepCacheReuseRatio and full-turn cacheReuseRatio separately",
					"Preserves unknown telemetry and aborted/interrupted failures in comparisons",
				],
			},
		],
		requiredMetrics: [
			"verified_pass_rate",
			"rework_attempts",
			"end_to_end_latency_ms",
			"total_gross_tokens",
			"total_new_tokens",
			"first_step_cache_reuse_ratio",
			"full_turn_cache_reuse_ratio",
			"additional_monetary_spend_usd",
			"api_equivalent_usd",
			"quota_delta_pp",
		],
		epistemicConstraints: [
			"Dry-run preparation ONLY in P05.0 ($0.00 spend, 0 live inferences).",
			"Zero modification to main, traditional IDU-PI behavior, or historical experiment logs.",
			"Pending authorization before executing any live paired block.",
		],
	};
}
