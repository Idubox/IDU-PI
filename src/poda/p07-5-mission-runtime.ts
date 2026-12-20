/**
 * PODA v0.1 — minimal operational mission runtime.
 *
 * Reuses the existing PodaController, mission contract, cumulative ledger,
 * Docker isolation primitives, El Pellizco constitution and the operational
 * broker. Only the generative upstream is fictitious; Docker, Pi, native tools,
 * sessions, verification and accounting are real.
 */
import {
	validatePodaInputReservation,
	type PodaInputReservationProfile,
	type PodaPlannedAnchor,
} from "./p07-5-input-estimate.js";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getIduHome } from "../config-defaults.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import {
	DEFAULT_ADVISOR_POLICY,
	type ProviderCachePricing,
	type RouteCandidate,
} from "../routing-advisor.js";
import { runDocker, type Docker } from "../lab.js";
import { PodaController } from "./controller.js";
import {
	createEmptyPodaCumulativeUsage,
	createPodaBudgetLedger,
	evaluatePodaBudgetCaps,
	loadPodaBudgetLedgerOrThrow,
	recordPodaBudgetUsageDelta,
	savePodaBudgetLedger,
	type PodaBudgetLedgerState,
	type PodaBudgetShape,
} from "./poda-budget-ledger.js";
import {
	PodaDockerPiExecutor,
	resolvePodaMaxOutputTokensPerRequest,
	snapshotWorkspaceFiles,
	type PodaDockerPiTurnEvidence,
	type PodaPiToolEvent,
} from "./p07-5-docker-pi-executor.js";
import {
	PODA_ADMISSION_SAFETY_MARGIN_TOKENS,
	PODA_CONTEXT_ADMIN_ACTION_STATUS,
	PODA_INPUT_TEMPLATE_OVERHEAD_TOKENS,
	PODA_PI_CONTEXT_ADMIN_LIMITATION,
	buildPodaContinuityCheckpoint,
	continuityCheckpointToControllerHandoffInputs,
	evaluatePodaContextAdministration,
	savePodaContinuityCheckpoint,
	type PodaContextAdministrationDecision,
	type PodaContinuityCheckpoint,
	type PodaContinuityFileState,
} from "./p07-5-context-administration.js";
import { derivePodaContextUsageObservation } from "./p07-5-context-compaction-contract.js";
import {
	buildPodaLegacyReasoningProfile,
	validatePodaReasoningProfile,
	type PodaReasoningProfile,
	type PodaReasoningProfileEvidence,
} from "./p07-5-reasoning-profile.js";
import {
	mergePodaTurnRequestTelemetry,
	summarizePodaRequestTerminations,
	type PodaRequestTelemetry,
} from "./p07-5-request-telemetry.js";
import {
	causalLedgerEventLine,
	createEmptyPodaCausalRecoveryLedger,
	finalizePodaCausalRecoveryLedger,
	recordPodaCausalAttempt,
	type PodaCausalRecoveryLedgerState,
} from "./p07-5-causal-recovery-ledger.js";
import {
	recoverPodaBrokerState,
	startPodaOperationalBroker,
	type PodaBrokerAccountingRecord,
	type PodaBrokerCleanupEvidence,
	type PodaBrokerScriptStep,
	type PodaOperationalBroker,
} from "./p07-5-operational-broker.js";
import { PODA_DOCKER_CLOSE_TIMEOUT_MS, withPodaDockerDeadline } from "./p07-5-docker-close.js";
import { PodaSandboxPiExecutor, type PodaSandboxPiTurnEvidence } from "./p07-5-sandbox-pi-executor.js";
import { PODA_BROKER_BASE_URL, PODA_BROKER_RELAY_ENV, writePodaBrokerRoute } from "./sandbox/broker-route.js";
import { materializePodaPlainDependencyTree } from "./sandbox/dependency-tree.js";
import { podaMissionSandboxAvailable, runInPodaSandbox } from "./sandbox/windows-sandbox.js";
import {
	derivePodaNegativeProbePassed,
	runPodaTwoPhaseVerification,
	type PodaTwoPhaseVerificationEvidence,
	type PodaVerifierArtifactSource,
	type PodaVerifierCriteria,
	type PodaVerifierProtectedArtifact,
} from "./p07-5-two-phase-verifier.js";
import {
	buildPodaPreventivePolicies,
	decidePodaPauseRecovery,
	podaWorkUnitPolicyId,
	PODA_CORRECTIVE_POLICY_ID,
	toPodaBrokerPreventiveConfig,
	validatePodaPreventivePauseSpec,
	type PodaPauseRecoveryDecision,
	type PodaPreventivePauseSpec,
	type PodaResolvedPreventivePolicy,
} from "./p07-5-preventive-pause.js";
import {
	classifyPodaPendingOperation,
	describePodaDefects,
	describePodaWorkspace,
	explainPodaRejectedEdit,
	podaDeclarationsNamedIn,
	podaImportedSignatures,
	podaRepairsFile,
	type PodaPendingOperation,
} from "./p07-5-pending-operation.js";
import {
	createPodaReadTracker,
	estimatePodaContextBodyBytes,
	evaluatePodaPauseStrategy,
	fitPodaRecoveredContext,
	podaFirstRequestBytes,
	podaJsonBytes,
	PODA_READ_CALL_BYTES,
	PODA_REQUEST_BASE_BYTES,
	podaAuthorizedMaxBodyBytes,
	podaSessionRoomBytes,
	readPodaWorkingContext,
	podaExcerptKey,
	renderPodaRecoveredContext,
	validatePodaWorkingContext,
	type PodaPauseStrategyEvaluation,
	type PodaReadProgress,
	type PodaWorkingContextRange,
} from "./p07-5-working-context.js";
import {
	buildPodaVerificationScopes,
	podaDispatchedUnitState,
	podaFunctionalPass,
	type PodaVerificationScopes,
} from "./p07-5-verification-scopes.js";
import {
	closePodaProjectMission,
	podaImputedBudget,
	evaluatePodaProjectAdmission,
	podaProjectUsageOf,
	openPodaProjectMission,
	type PodaProjectLedgerEntry,
	type PodaProjectLink,
	type PodaProjectUsage,
} from "./p07-5-incremental-missions.js";
import {
	appendPodaRetryEntry,
	decidePodaRetry,
	describePodaDefect,
	judgePodaRetry,
	newPodaRetryDecisionId,
	podaRetryDefectLines,
	readPodaRetryLedger,
	type PodaRetryDecision,
	type PodaRetryOption,
	type PodaRetryOutcomeEntry,
	type PodaRetrySpec,
} from "./retry-decider.js";
import {
	runPodaWorkUnitModuleChecks,
	validatePodaWorkUnitModuleCheck,
	type PodaWorkUnitModuleCheck,
	type PodaWorkUnitModuleCheckResult,
} from "./p07-5-work-unit-check.js";
import {
	PodaEventJournal,
} from "./poda-event-journal.js";
import {
	validatePodaMissionContract,
	type PodaMissionBudget,
	type PodaMissionContract,
} from "./poda-mission-contract.js";
import { parsePodaWorkerMemoryProposals } from "./poda-memory-policy.js";
import {
	evaluatePodaLiveReadiness,
	type PodaLiveActivationEnvelope,
} from "./p07-5-live-readiness.js";
import type { QuotaSnapshot } from "../types.js";
import {
	classifyPodaLiveCleanup,
	evaluatePodaMinimalLiveAcceptance,
	type PodaLiveCleanupClassification,
} from "./p07-5-live-acceptance.js";
import { collectPodaBuildIdentity, type PodaBuildIdentity } from "./p07-5-build-identity.js";
import {
	verifyPodaLiveAuthorization,
	consumePodaLiveAuthorization,
	inspectPodaAuthorizationRegistry,
	resolvePodaCanonicalAuthorizationRegistryPath,
	type PodaLiveAuthorizationArtifact,
} from "./p07-5-live-authorization.js";
import {
	createPodaLiveBillingCycle,
	type PodaLiveBillingCycleEvidence,
} from "./p07-5-live-billing.js";
import type { P051CommandCodeBillingGateResult } from "./p05-1-continuity-pilot.js";
import { quotaBaselineFromSnapshot } from "./poda-budget-ledger.js";
import { loadPodaProtectedAnchorFromRevision } from "./poda-protected-anchor.js";
import {
	buildPellizcoConstitution,
	evaluatePellizcoIndependentVerdict,
	type PellizcoConstitution,
	type PellizcoObservation,
} from "./pellizco.js";
import type {
	PodaConversationTurn,
	PodaExecutorAdapter,
	PodaExecutorResponse,
	PodaVerifierAdapter,
} from "./types.js";
import type { VerificationStageResult } from "./types.js";

/** Where a mission's workers run: Docker containers, or PODA's own Windows sandbox (no Docker). */
export type PodaMissionIsolation = "docker" | "poda-sandbox";

/** One Pi turn's evidence, from whichever isolation ran it. */
export type PodaPiTurnEvidence = PodaDockerPiTurnEvidence | PodaSandboxPiTurnEvidence;

export function isPodaSandboxTurn(turn: PodaPiTurnEvidence): turn is PodaSandboxPiTurnEvidence {
	return (turn as { readonly isolation?: unknown }).isolation === "poda-sandbox";
}

/** `child` is `root` or inside it, by whole path components, compared as Windows compares paths. */
function sameOrInside(root: string, child: string): boolean {
	const rel = relative(resolve(root).toLowerCase(), resolve(child).toLowerCase());
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * What one turn's isolation showed, measured from the host, whichever isolation ran it: Docker's inspection of the
 * container, or the grants, environment and cleanup the sandbox's helper reported.
 */
export function podaTurnIsolation(
	turn: PodaPiTurnEvidence,
	params: { readonly piPackageDir: string; readonly memoryArm: string | null },
): {
	readonly inspected: boolean;
	readonly piPackageReadOnly: boolean;
	readonly memoryReadOnly: boolean;
	readonly envKeys: readonly string[];
	/** Nothing of the turn's run is left: the container removed, or the sandbox's grants, profile and processes gone. */
	readonly removed: boolean;
	/** Nothing of the turn ran on after it was stopped. */
	readonly nothingRanAfterStop: boolean;
} {
	if (!isPodaSandboxTurn(turn)) {
		return {
			inspected: turn.before !== null && turn.after !== null,
			piPackageReadOnly: turn.before?.mounts.some((mount) => mount.destination === "/opt/pi" && mount.readOnly) === true,
			memoryReadOnly: turn.before?.mounts.some((mount) => mount.destination === "/memory" && mount.readOnly) === true,
			envKeys: turn.before?.envKeys ?? [],
			removed: turn.containerRemoved,
			nothingRanAfterStop: turn.dockerTopAfterStopFailed,
		};
	}
	const run = turn.run;
	// Read only: granted to read, and inside no folder the run may write.
	const readOnly = (dir: string): boolean =>
		run !== null &&
		run.granted.some((grant) => !grant.write && resolve(grant.path).toLowerCase() === resolve(dir).toLowerCase()) &&
		!run.granted.some((grant) => grant.write && (sameOrInside(grant.path, dir) || sameOrInside(dir, grant.path)));
	// Ended by its helper, the job counted what was left. A run PODA stopped was ended by killing its helper, which holds
	// the job's only handle: the job kills every process in it when that handle closes (KILL_ON_JOB_CLOSE), and there is
	// no count. What is then left to check is that its grants and profile are gone, as the broker's stop does.
	const nothingLeft =
		run !== null &&
		(run.processesAfterTheJobEnded === 0 || (run.forcedTermination && run.processesAfterTheJobEnded === null && run.cleaned));
	return {
		inspected: run !== null && run.appContainer && run.sid !== null && run.pid !== null,
		piPackageReadOnly: readOnly(params.piPackageDir),
		memoryReadOnly: params.memoryArm !== null && readOnly(params.memoryArm),
		envKeys: run?.envKeys ?? [],
		removed: run !== null && run.cleaned && run.grantsTakenBack && run.profileDeleted && nothingLeft,
		nothingRanAfterStop: nothingLeft,
	};
}

export interface PodaV01MissionAuthorization {
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly authorizedAt: string;
}

export interface PodaV01ExecutorSpec {
	readonly executorId: string;
	readonly harness: "pi";
	readonly provider: "poda-fake-upstream" | "commandcode";
	readonly model: string;
	/** Mission-scoped per-request output ceiling; omitted retains the legacy minimal default (512). */
	readonly maxOutputTokensPerRequest?: number;
	/** Mission-scoped modular reasoning capability/configuration profile; omitted uses explicit legacy fallback. */
	readonly reasoning?: PodaReasoningProfile;
	readonly piPackageDir: string;
	readonly piVersion?: string;
	readonly tools: readonly string[];
	readonly imageTag?: string;
	readonly maxWallClockMs: number;
	/** Optional mission memory arm mounted read-only at /memory. */
	readonly memoryArmId?: string;
	/** Read-only approved dependency tree mounted at /workspace/node_modules. */
	readonly dependencySourceDir?: string;
}

export interface PodaV01MissionVerificationSpec {
	readonly criteria: PodaVerifierCriteria;
	readonly candidateExecutor: PodaVerifierArtifactSource;
	readonly evaluator: PodaVerifierArtifactSource;
	readonly protectedArtifacts?: readonly PodaVerifierProtectedArtifact[];
	readonly dependencySourceDir?: string | null;
}

export interface PodaWorkUnitPartialCriterion {
	readonly id: string;
	readonly description?: string | null;
	readonly checks: readonly {
		readonly path: string;
		readonly minBytes?: number;
		readonly containsText?: string;
	}[];
	/**
	 * Behaviour checks. Only a criterion that has them can show that a unit is
	 * already done; file size and text alone never save a dispatch.
	 */
	readonly moduleChecks?: readonly PodaWorkUnitModuleCheck[];
}

export interface PodaWorkUnitPartialCriterionResult {
	readonly criterionId: string;
	readonly passed: boolean;
	readonly note: "partial_unit_criterion_not_final_acceptance";
	readonly checks: readonly {
		readonly path: string;
		readonly exists: boolean;
		readonly bytes: number | null;
		readonly containsText: boolean | null;
	}[];
	readonly moduleChecks?: readonly PodaWorkUnitModuleCheckResult[];
}

/** Partial state of one planned unit. Final acceptance is El Pellizco's alone. */
export interface PodaWorkUnitOutcome {
	readonly workUnitId: string;
	readonly status: "satisfied" | "unsatisfied" | "check_unavailable" | "no_behaviour_criteria" | "not_checked";
	readonly skippedWithoutInference: boolean;
	readonly dispatches: number;
	readonly pauses: number;
	readonly failures: readonly string[];
	readonly finalAcceptance: false;
}

export interface PodaPreventivePauseRecord {
	readonly attempt: number;
	readonly workUnitId: string;
	readonly request: NonNullable<PodaBrokerAccountingRecord["preventivePause"]> & {
		readonly brokerRequestId: string | null;
		readonly bodyBytes: number | null;
	};
	readonly admittedRequestsBeforePause: number;
	readonly toolCalls: { readonly complete: number; readonly executed: number; readonly rejected: number };
	/** What the session learned and what it read again. It is not functional progress. */
	readonly readProgress: PodaReadProgress;
	readonly changedFiles: readonly string[];
	readonly checkpoint: { readonly checkpointId: string; readonly file: string; readonly filesDir: string };
	readonly decision: PodaPauseRecoveryDecision;
}

export interface PodaPauseStrategyRecord extends PodaPauseStrategyEvaluation {
	readonly turn: number;
	readonly workUnitId: string;
	readonly operation: PodaPendingOperation | null;
	/** The floor it was compared with, the same one that the broker applies. */
	readonly minimumUsefulOutputTokens: number;
	readonly previousReads: PodaReadProgress | null;
}

export interface PodaV01MissionSpec {
	readonly schemaVersion: 1;
	/**
	 * Where the broker, Pi, the unit checks and the verifier run. Absent: Docker. `poda-sandbox` runs all of them in
	 * PODA's own Windows sandbox, with no Docker and no fallback to it.
	 */
	readonly isolation?: PodaMissionIsolation;
	readonly missionContract: PodaMissionContract;
	readonly authorization: PodaV01MissionAuthorization;
	readonly executor: PodaV01ExecutorSpec;
	readonly turns: readonly {
		readonly prompt: string;
		readonly workUnitId?: string;
		readonly criterionRef?: string | null;
		readonly responsibility?: string | null;
		readonly minimumOutputTokens?: number | null;
		/** Selects `preventivePause.byTask` thresholds. */
		readonly taskProfile?: string | null;
		readonly partialCriteria?: readonly PodaWorkUnitPartialCriterion[] | null;
		/**
		 * Everything the unit has to read, whatever earlier units did. A fresh session
		 * receives it from the controller instead of reading it again.
		 */
		readonly workingContext?: readonly PodaWorkingContextRange[];
		/**
		 * Used instead of the prompt and the whole context once the file of the unit
		 * exists and only an edit or a correction is missing. The controller adds the
		 * file, the defects and the declarations that the defects name.
		 */
		readonly repair?: {
			readonly prompt: string;
			readonly context: readonly PodaWorkingContextRange[];
			/** Size of the finished file. While most of it is missing the unit is still a construction. */
			readonly expectedFileBytes: number;
			/** File whose exported declarations the defects may name. */
			readonly declarationsFrom?: string;
		} | null;
	}[];
	/** Counts this mission in the cumulative ledger of a project built through several missions. */
	readonly project?: PodaProjectLink | null;
	/** `partial_step`: completing this mission does not accept the whole result of the project. */
	readonly acceptanceScope?: "final" | "partial_step";
	/** Lets the broker return control before it sends an uneconomical request. */
	readonly preventivePause?: PodaPreventivePauseSpec | null;
	/** Reserve from the reported input of the previous request. Absent: one token for every byte of the body. */
	readonly inputReservation?: PodaInputReservationProfile | null;
	/** Dispatches of one unit that end without meeting its criteria, pauses apart. Default 2. */
	readonly maxDispatchesPerUnmetWorkUnit?: number;
	/** Chooses what the agent is told after a unit fails its check, from what worked before. Absent: the session continues as always. */
	readonly retryDecider?: PodaRetrySpec | null;
	readonly contextAdministration?: {
		readonly enabled: boolean;
		readonly defaultMinimumOutputTokens?: number | null;
		readonly minimumOutputTokensByTurn?: readonly number[] | null;
		readonly mandatoryInstructions?: readonly string[];
		readonly modelProfile?: string | null;
		readonly pricing?: ProviderCachePricing | null;
	} | null;
	/** Controller-owned supervised loop: verify each attempt, finish early on PASS, add corrective turns only from sanitized verified defects. */
	readonly supervisedCycle?: {
		readonly enabled: boolean;
		readonly maxAttempts?: number;
		readonly maxFeedbackChars?: number;
		readonly correctivePromptTemplate?: string;
	} | null;
	readonly upstream:
		| {
				readonly mode: "fake_script";
				readonly script: readonly PodaBrokerScriptStep[];
				readonly cacheSimulated: true;
		  }
		| {
				readonly mode: "real_provider";
				readonly activation: PodaLiveActivationEnvelope | null;
				readonly policy: unknown;
				readonly quotaSnapshot: QuotaSnapshot | null;
				readonly cacheSimulated: false;
		  };
	readonly verification: PodaV01MissionVerificationSpec;
	readonly workspace:
		| { readonly kind: "fixture"; readonly initialFiles: Readonly<Record<string, string>> }
		| { readonly kind: "existing"; readonly sourceDir: string };
	readonly memory?: {
		readonly armId: string;
		readonly files: Readonly<Record<string, string>>;
	};
	readonly cancelAfterMs?: number | null;
	readonly untrustedCandidateCheckpoint?: {
		readonly checkpointId: string;
		readonly sourceSha256: string;
		readonly artifactSha256: string;
		readonly relativePath: string;
		readonly authorizedForMission: true;
		readonly untrusted: true;
	};
	readonly cancelWhen?:
		| { readonly when: "broker_active" }
		| { readonly when: "after_first_request"; readonly delayMs?: number }
		| null;
}

export interface PodaRetryRecord extends PodaRetryDecision {
	readonly decisionId: string;
	readonly turn: number;
	readonly workUnitId: string;
	readonly defectKind: string;
	result: PodaRetryOutcomeEntry["result"];
	saved: boolean;
}

export interface PodaV01MissionRejection {
	readonly schemaVersion: 1;
	readonly status: "rejected";
	readonly missionId: string;
	readonly reasons: readonly string[];
	readonly dockerUsed: false;
	readonly executorLaunched: false;
}

export interface PodaV01MissionResult {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly status: "completed" | "failed" | "cancelled" | "rejected";
	readonly missionDir: string | null;
	readonly authorization: {
		readonly operatorId: string;
		readonly authorizationReference: string;
		readonly accepted: boolean;
		readonly authorizationId?: string | null;
		readonly runId?: string | null;
	};
	readonly missionContractValid: boolean;
	readonly missionContractReasons: readonly string[];
	readonly turns: readonly {
		readonly turnNumber: number;
		readonly ok: boolean;
		readonly summary: string;
		readonly changedFiles: readonly string[];
		readonly nativeSessionId: string | null;
		readonly observedGrossTokens: number | null;
		readonly observedNewTokens: number | null;
		readonly observedOutputTokens?: number | null;
		readonly processTermination: string;
		readonly interruptionCause?: string | null;
		readonly nativeActivityEventsObserved?: number | null;
		readonly nativeActivityEventSemantics?: string | null;
		readonly piRetryEffectiveConfig?: PodaExecutorResponse["piRetryEffectiveConfig"];
		readonly maxOutputTokensPerRequest?: number | null;
		readonly lastAssistantStopReason?: string | null;
		readonly lastAssistantRawStopReason?: string | null;
		readonly lastAssistantFinishReason?: string | null;
		readonly assistantVisibleTextBytes?: number | null;
		readonly observedReasoningTokens?: number | null;
		readonly toolCallEventsObserved?: number | null;
		readonly reasoningProfile?: PodaReasoningProfileEvidence | null;
		readonly requestTelemetry?: readonly PodaRequestTelemetry[];
		readonly partialCriteria?: readonly PodaWorkUnitPartialCriterionResult[] | null;
		readonly verification: VerificationStageResult | null;
	}[];
	readonly verification: PodaTwoPhaseVerificationEvidence | null;
	readonly causalRecoveryLedger?: PodaCausalRecoveryLedgerState | null;
	readonly contextAdministration?: {
		readonly enabled: boolean;
		readonly decisions: readonly PodaContextAdministrationDecision[];
		readonly checkpoints: readonly {
			readonly checkpointId: string;
			readonly workUnitId: string;
			readonly artifactSha256: string;
			readonly file: string | null;
			readonly controllerOwnedWrite: true;
			readonly memorySource: "engram" | "local_checkpoint";
			readonly limitation: string | null;
			readonly mandatoryInstructionsRetained: boolean;
			readonly handoffArtifactSha256?: string | null;
			readonly handoffCoverageComplete?: boolean | null;
			readonly mandatoryInstructionsRetainedInHandoff?: boolean | null;
		}[];
		readonly piLimitation: string;
		readonly actionStatus: typeof PODA_CONTEXT_ADMIN_ACTION_STATUS;
	} | null;
	readonly supervisedCycle?: {
		readonly enabled: boolean;
		readonly earlyFinished: boolean;
		readonly correctionsGenerated: number;
		readonly stopReason: string;
		readonly attempts: readonly {
			readonly attempt: number;
			readonly kind: "planned" | "corrective";
			readonly promptSha256: string;
			readonly nativeSessionId: string | null;
			readonly executorOk: boolean;
			readonly verificationExecuted: boolean;
			readonly verifiedPass: boolean | null;
			readonly defectsCount: number | null;
			readonly defectFeedback: readonly string[];
			readonly processSuccess: boolean;
			readonly functionalSuccess: boolean;
			readonly verifiableProgress: boolean;
			readonly changedFilesCount: number;
			readonly mutatingToolSuccesses: number;
			readonly defectSignatureSha256: string;
			readonly stagnationStreak: number;
			readonly generationLimitExhausted: boolean;
			readonly truncatedToolCallDetected?: boolean;
			readonly budgetAdmissionRejected?: boolean;
			readonly terminationClasses?: readonly string[];
			readonly requestTelemetry?: readonly PodaRequestTelemetry[];
			readonly partialCriteria?: readonly PodaWorkUnitPartialCriterionResult[] | null;
			readonly maxOutputTokensPerRequest: number;
			readonly lastAssistantStopReason: string | null;
			readonly lastAssistantRawStopReason: string | null;
			readonly lastAssistantFinishReason: string | null;
			readonly assistantVisibleTextBytes: number | null;
			readonly observedReasoningTokens: number | null;
			readonly observedOutputTokens: number | null;
			readonly toolCallEventsObserved: number | null;
			readonly workspaceStateSha256: string | null;
		}[];
	} | null;
	readonly workUnits?: readonly PodaWorkUnitOutcome[] | null;
	/** What each verification covered. A pass of one scope says nothing about the others. */
	readonly verificationScopes?: PodaVerificationScopes;
	/** Every retry that the decider chose. `saved: false`: its ledger could not be written, so nothing is learned from it. */
	readonly retries?: readonly PodaRetryRecord[] | null;
	/** Containers started to check work units. They use no inference. */
	readonly workUnitCheckRuns?: number;
	readonly acceptanceScope?: "final" | "partial_step";
	readonly preventivePause?: {
		readonly profileId: string;
		readonly limits: PodaPreventivePauseSpec["limits"];
		readonly policies: readonly PodaResolvedPreventivePolicy[];
		readonly pauses: readonly PodaPreventivePauseRecord[];
		readonly freshSessionsAfterPause: number;
		/** What changed before each session that followed a pause, and whether it could act. */
		readonly strategyEvaluations: readonly PodaPauseStrategyRecord[];
	} | null;
	readonly pellizco: {
		readonly status: "independent_verdict_pass" | "rejected" | "not_evaluated";
		readonly reasons: readonly string[];
	} | null;
	readonly broker: {
		readonly upstreamMode: string;
		readonly realProviderCalls: number;
		readonly requests: readonly PodaBrokerAccountingRecord[];
		readonly cleanup: PodaBrokerCleanupEvidence | null;
		readonly tokenRevocationEvidence: Record<string, unknown> | null;
	};
	readonly containers: readonly PodaDockerPiTurnEvidence[];
	/** The turns that ran in PODA's sandbox, measured by its helper; empty with Docker. */
	readonly sandboxTurns?: readonly PodaSandboxPiTurnEvidence[];
	readonly ledger: {
		readonly path: string;
		/** Settled use: measured, or each request's own reservation when its report never came. */
		readonly usage: PodaBudgetLedgerState["usage"];
		/** The rest of the mission's budget, charged but not measured because its final use was not confirmed. */
		readonly imputed?: { readonly grossTokens: number; readonly newTokens: number } | null;
		readonly capViolations: readonly string[];
	};
	readonly billing?: PodaLiveBillingCycleEvidence | null;
	readonly liveAcceptance?: ReturnType<typeof evaluatePodaMinimalLiveAcceptance> | null;
	readonly cleanup?: PodaLiveCleanupClassification | null;
	readonly build?: {
		readonly revisionSha: string;
		readonly buildId: string;
		readonly artifactManifestSha256: string;
		readonly entryPoint: string;
		readonly treeStatus: string;
	} | null;
	readonly memory: {
		readonly armId: string;
		readonly mountedReadOnly: boolean;
		readonly controllerOwnedWrites: boolean;
		readonly workerProposalCount: number;
		readonly secondTurnSessionRecovered: boolean;
		readonly journalEvidence: readonly string[];
	};
	readonly isolation: {
		/** Absent in results written before PODA's sandbox: Docker. */
		readonly runtime?: PodaMissionIsolation;
		/** With the sandbox: its helper reported the AppContainer of every turn. */
		readonly dockerInspectedPerTurn: boolean;
		readonly piPackageMountedReadOnly: boolean;
		readonly hostFallbackUsed: boolean;
		readonly realCredentialsInWorker: boolean;
		readonly externalInferenceCalls: number;
		readonly leftoversFound: boolean;
	};
	readonly reasons: readonly string[];
	readonly operatorReport: string;
	readonly journalPath: string | null;
	readonly evidencePath: string | null;
}

interface BrokerTurnHandle {
	readonly broker: PodaOperationalBroker;
	readonly accountingStartIndex: number;
}

class PodaTwoPhaseVerificationAdapter implements PodaVerifierAdapter {
	public readonly verifierId = "poda-pellizco-two-phase/v1";
	public readonly usesModelInference = false;
	public lastEvidence: PodaTwoPhaseVerificationEvidence | null = null;
	private calls = 0;

	public constructor(
		private readonly options: {
			readonly missionId: string;
			readonly missionDir: string;
			readonly workspacePath: string;
			readonly baselineWorkspacePath: string;
			readonly totalTurns: number;
			readonly verifyEveryTurn?: boolean;
			readonly criteria: PodaVerifierCriteria;
			readonly candidateExecutor: PodaVerifierArtifactSource;
			readonly evaluator: PodaVerifierArtifactSource;
			readonly protectedArtifacts?: readonly PodaVerifierProtectedArtifact[];
			readonly dependencySourceDir?: string | null;
			readonly docker: Docker;
			readonly isolation: PodaMissionIsolation;
			readonly abortSignal?: AbortSignal;
			/** State of the dispatched work unit, checked outside El Pellizco. */
			readonly workUnitState?: (technicalPass: boolean) => Promise<VerificationStageResult["workUnit"]>;
		},
	) {}

	public async verify(params: {
		taskId: string;
		routeClass: string;
		changedFiles: string[];
		summary: string;
		dryRun: boolean;
	}): Promise<VerificationStageResult> {
		this.calls += 1;
		if (this.options.abortSignal?.aborted) {
			return {
				executed: false,
				verifierId: this.verifierId,
				verifiedPass: null,
				defectsCount: null,
				evidenceRefs: [],
				notes: ["mission_cancelled_before_verification"],
			};
		}
		if (!this.options.verifyEveryTurn && this.calls < this.options.totalTurns) {
			return {
				executed: false,
				verifierId: this.verifierId,
				verifiedPass: null,
				defectsCount: null,
				evidenceRefs: [],
				notes: ["deferred_to_final_mission_turn"],
			};
		}
		const evidence = await runPodaTwoPhaseVerification({
			missionId: this.options.missionId,
			missionDir: this.options.missionDir,
			workspacePath: this.options.workspacePath,
			baselineWorkspacePath: this.options.baselineWorkspacePath,
			criteria: this.options.criteria,
			candidateExecutorSource: this.options.candidateExecutor,
			evaluatorSource: this.options.evaluator,
			protectedArtifacts: this.options.protectedArtifacts,
			dependencySourceDir: this.options.dependencySourceDir,
			docker: this.options.docker,
			isolation: this.options.isolation,
		});
		this.lastEvidence = evidence;
		const workUnit = await this.options.workUnitState?.(evidence.passed);
		return {
			executed: true,
			verifierId: this.verifierId,
			verifiedPass: evidence.passed,
			defectsCount: evidence.reasons.length,
			evidenceRefs: [
				evidence.candidatePhase.containerName,
				evidence.candidateExecutor.artifactSha256,
				evidence.evaluatorPhase.evaluator.artifactSha256,
			],
			notes: evidence.passed ? ["two_phase_verdict_pass"] : [...evidence.reasons],
			...(workUnit ? { workUnit } : {}),
		};
	}
}

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	return `{${Object.keys(obj)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`)
		.join(",")}}`;
}

function sha256(value: unknown): string {
	const text = typeof value === "string" ? value : canonicalJson(value);
	return createHash("sha256").update(text).digest("hex");
}

function safeName(value: string): string {
	return value.replace(/[^a-z0-9._-]/gi, "-").slice(0, 80);
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function validateAuthorization(
	spec: PodaV01MissionSpec,
	operatorId: string,
	authorizationReference: string,
	brokerCredentialPresent: boolean,
): string[] {
	const reasons: string[] = [];
	if (!operatorId.trim()) reasons.push("operator identity is required");
	if (!authorizationReference.trim()) reasons.push("authorization reference is required");
	if (spec.authorization.operatorId.trim() !== operatorId.trim()) {
		reasons.push("mission authorization operator does not match the submitting operator");
	}
	if (spec.authorization.authorizationReference.trim() !== authorizationReference.trim()) {
		reasons.push("mission authorization reference does not match the submitted authorization");
	}
	if (!Number.isFinite(Date.parse(spec.authorization.authorizedAt))) {
		reasons.push("mission authorization timestamp is invalid");
	}
	if (spec.isolation !== undefined && spec.isolation !== "docker" && spec.isolation !== "poda-sandbox") {
		reasons.push(`mission isolation ${String(spec.isolation)} is not docker or poda-sandbox`);
	}
	if (spec.isolation === "poda-sandbox" && !podaMissionSandboxAvailable()) {
		reasons.push("PODA's sandbox needs Windows and poda-sandbox.exe (pnpm build with Go); there is no fallback to Docker");
	}
	if (spec.executor.harness !== "pi") {
		reasons.push("only the isolated Pi executor is authorized");
	}
	if (spec.upstream.mode === "fake_script") {
		if (spec.executor.provider !== "poda-fake-upstream") {
			reasons.push("fake-script upstream requires the fictitious provider identity");
		}
		return [...new Set(reasons)];
	}
	if (spec.executor.provider !== "commandcode") {
		reasons.push("real-provider upstream requires the CommandCode provider identity");
	}
	if (!spec.upstream.activation) {
		reasons.push("real-provider activation artifact is missing; environment flags are not authorization");
		return [...new Set(reasons)];
	}
	const readiness = evaluatePodaLiveReadiness({
		envelope: spec.upstream.activation,
		missionContract: spec.missionContract,
		policy: spec.upstream.policy,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: spec.upstream.quotaSnapshot,
		brokerCredentialPresent,
		workerEnvKeys: [],
		brokerEnvKeys: [],
	});
	reasons.push(...readiness.reasons);
	return [...new Set(reasons)];
}

/**
 * Cumulative pre-turn guard. The broker enforces token reservation ceilings,
 * but turns/processes/native events and already-settled token totals must also
 * stop the next turn BEFORE a new Pi process is launched.
 */
export function evaluatePodaPreTurnBudgetGuard(
	usage: {
		readonly turnsStarted: number;
		readonly generativeProcesses: number;
		readonly grossTokens: number;
		readonly newTokens: number;
		readonly wallClockMs: number;
		readonly nativeActivityEvents: number;
	},
	budget: PodaMissionBudget,
): string[] {
	const reasons: string[] = [];
	if (usage.turnsStarted >= budget.maxTurns) {
		reasons.push(`block.maxTurns reached (${usage.turnsStarted}/${budget.maxTurns})`);
	}
	if (usage.generativeProcesses >= budget.maxGenerativeProcesses) {
		reasons.push(`block.maxGenerativeProcesses reached (${usage.generativeProcesses}/${budget.maxGenerativeProcesses})`);
	}
	if (usage.grossTokens >= budget.maxGrossTokens) {
		reasons.push(`block.maxGrossTokens reached (${usage.grossTokens}/${budget.maxGrossTokens})`);
	}
	if (usage.newTokens >= budget.maxNewTokens) {
		reasons.push(`block.maxNewTokens reached (${usage.newTokens}/${budget.maxNewTokens})`);
	}
	if (usage.wallClockMs >= budget.maxWallClockMs) {
		reasons.push(`block.maxWallClockMs reached (${usage.wallClockMs}/${budget.maxWallClockMs})`);
	}
	if (usage.nativeActivityEvents >= budget.maxNativeActivityEvents) {
		reasons.push(`block.maxNativeActivityEvents reached (${usage.nativeActivityEvents}/${budget.maxNativeActivityEvents})`);
	}
	return reasons;
}

function buildMissionBudgetShape(budget: PodaMissionBudget): PodaBudgetShape {
	return {
		additionalUsd: 0,
		reserve5hPct: budget.reserve5hPct ?? 0,
		reserveWeeklyPct: budget.reserveWeeklyPct ?? 0,
		providerCapsPerBlock: Object.fromEntries(
			Object.entries(budget.providerCaps ?? {}).map(([provider, caps]) => [
				provider,
				{ max5hPp: caps.max5hPp, maxWeeklyPp: caps.maxWeeklyPp },
			]),
		),
		block: {
			maxTaskRuns: 1,
			maxTurns: budget.maxTurns,
			maxGenerativeProcesses: budget.maxGenerativeProcesses,
			maxGrossTokens: budget.maxGrossTokens,
			maxNewTokens: budget.maxNewTokens,
			maxWallClockMs: budget.maxWallClockMs,
			maxNativeActivityEvents: budget.maxNativeActivityEvents,
		},
		taskRun: {
			maxTurns: budget.maxTurns,
			maxGenerativeProcesses: budget.maxGenerativeProcesses,
			maxGrossTokens: budget.maxGrossTokens,
			maxNewTokens: budget.maxNewTokens,
			maxWallClockMs: budget.maxWallClockMs,
			maxNativeActivityEvents: budget.maxNativeActivityEvents,
			additionalUsd: 0,
		},
	};
}

function buildCandidate(spec: PodaV01MissionSpec): RouteCandidate {
	const isRealProvider = spec.upstream.mode === "real_provider";
	const sandboxed = spec.isolation === "poda-sandbox";
	const runtime = sandboxed ? "sandbox" : "docker";
	const where = sandboxed ? "PODA's sandbox" : "Docker";
	return {
		candidateId: isRealProvider
			? `poda-v01-pi-${runtime}-commandcode-real`
			: `poda-v01-pi-${runtime}-fictitious-upstream`,
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		label: isRealProvider
			? `PODA v0.1 isolated Pi inside ${where} (CommandCode via broker)`
			: `PODA v0.1 isolated Pi inside ${where} (fictitious upstream)`,
		harness: "pi",
		model: spec.executor.model,
		billingKind: isRealProvider ? "subscription" : "none",
		permissions: "workspace",
		capsuleIsolation: "stock_with_residuals",
		privacy: {
			egress: isRealProvider ? "remote_endpoint" : "local_only",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: isRealProvider ? "commandcode" : "poda-fake-upstream",
			effectiveAccount: null,
			effectiveEndpoint: isRealProvider
				? "https://api.commandcode.ai/provider/v1"
				: "http://broker:8787/provider/v1",
			noFallbackToUnapproved: true,
			secretSafeMechanism: true,
		},
		tools: [],
		activeControls: ["independent_verifier", sandboxed ? "poda_sandbox_isolation" : "docker_isolation", "capability_token"],
		economics: {
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			quotaDeltaByAccount: {},
			latencyMs: 0,
			overhead: {
				startupMs: 0,
				startupUsdEq: 0,
				sessionSwitchUsdEq: 0,
				cacheLossUsdEq: 0,
				toolSurfaceUsdEq: 0,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: 0,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		quality: {
			sampleSize: 0,
			verifiedPasses: 0,
			verifiedFailures: 0,
			reworkRate: null,
			meanDefects: null,
		},
	};
}

function prepareWorkspace(
	spec: PodaV01MissionSpec,
	missionDir: string,
): { readonly workspace: string; readonly memoryArm: string | null } {
	const workspace = join(missionDir, "workspace");
	if (spec.workspace.kind === "fixture") {
		mkdirSync(workspace, { recursive: true });
		for (const [path, content] of Object.entries(spec.workspace.initialFiles)) {
			const target = join(workspace, path);
			mkdirSync(join(target, ".."), { recursive: true });
			writeFileSync(target, content, "utf8");
		}
	} else {
		if (!existsSync(spec.workspace.sourceDir)) {
			throw new Error(`mission workspace source missing: ${spec.workspace.sourceDir}`);
		}
		cpSync(spec.workspace.sourceDir, workspace, {
			recursive: true,
			filter: (src) => !/[\\/](\.git|node_modules|dist|\.pnpm-store)$/.test(src),
		});
	}
	let memoryArm: string | null = null;
	if (spec.memory) {
		memoryArm = join(missionDir, "memory", `arm-${safeName(spec.memory.armId)}`);
		mkdirSync(memoryArm, { recursive: true });
		for (const [path, content] of Object.entries(spec.memory.files)) {
			const target = join(memoryArm, path);
			mkdirSync(join(target, ".."), { recursive: true });
			writeFileSync(target, content, "utf8");
		}
		const otherArm = join(missionDir, "memory", "other-arm");
		mkdirSync(otherArm, { recursive: true });
		writeFileSync(join(otherArm, "other-arm.txt"), "PODA_OTHER_ARM_CANARY_NOT_MOUNTED", "utf8");
		const general = join(missionDir, "memory", "project-general");
		mkdirSync(general, { recursive: true });
		writeFileSync(join(general, "general.txt"), "PODA_GENERAL_MEMORY_CANARY_NOT_MOUNTED", "utf8");
	}
	return { workspace, memoryArm };
}

function countSecondTurnSessionRecovery(
	responses: readonly PodaExecutorResponse[],
	turnEvidence: readonly PodaPiTurnEvidence[],
): boolean {
	if (responses.length < 2) return false;
	const firstSession = responses[0].nativeSessionId ?? null;
	const secondSession = responses[1].nativeSessionId ?? null;
	const resumed = turnEvidence[1]?.resumed === true;
	return Boolean(firstSession && secondSession && firstSession === secondSession && resumed);
}

async function runRevocationProbe(options: {
	readonly docker: Docker;
	readonly imageRef: string;
	readonly networkName: string;
	readonly workerToken: string;
	readonly missionId: string;
}): Promise<Record<string, unknown> | null> {
	const name = `poda-p07-5-revoke-probe-${randomUUID().slice(0, 6)}`;
	const script =
		"fetch('http://broker:8787/provider/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+process.env.PODA_WORKER_TOKEN},body:JSON.stringify({model:'poda-fake-chat',messages:[],stream:false})}).then(r=>r.text().then(t=>console.log('PODA_REVOKE_PROBE:'+JSON.stringify({status:r.status,body:t.slice(0,120)})))).catch(e=>console.log('PODA_REVOKE_PROBE:'+JSON.stringify({error:String(e)})))";
	try {
		const created = await options.docker([
			"create",
			"--pull=never",
			"--name",
			name,
			"--user",
			"1000:1000",
			"--read-only",
			"--tmpfs",
			"/tmp:rw,noexec,nosuid,nodev,size=8m",
			"--network",
			options.networkName,
			"--cap-drop",
			"ALL",
			"--security-opt",
			"no-new-privileges",
			"--pids-limit",
			"16",
			"--memory",
			"64m",
			"--env",
			`PODA_WORKER_TOKEN=${options.workerToken}`,
			options.imageRef,
			"node",
			"-e",
			script,
		]);
		if (created.code !== 0) return null;
		const started = await options.docker(["start", "-a", name]);
		const line = started.out
			.split(/\r?\n/)
			.map((value) => value.trim())
			.filter((value) => value.startsWith("PODA_REVOKE_PROBE:"))
			.at(-1);
		if (!line) return { probeStarted: false, output: started.out.slice(-200) };
		return JSON.parse(line.slice("PODA_REVOKE_PROBE:".length)) as Record<string, unknown>;
	} finally {
		await options.docker(["rm", "-f", name]).catch(() => {});
	}
}

/**
 * The sandbox's revocation probe: a run with the worker's token and nothing else, reaching the broker only through a
 * relay to its pipe, as Pi does. The answer it prints is the broker's, measured from the host.
 */
async function runSandboxRevocationProbe(options: {
	readonly brokerPipeTarget: string;
	readonly workerToken: string;
	readonly dir: string;
	readonly signal: AbortSignal;
}): Promise<Record<string, unknown> | null> {
	const dir = join(options.dir, `revoke-probe-${randomUUID().slice(0, 6)}`);
	mkdirSync(dir, { recursive: true });
	// Node stops looking for a package.json here instead of reading the user's folders.
	writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}');
	const route = writePodaBrokerRoute(join(dir, "route"));
	const probe = join(dir, "probe.cjs");
	writeFileSync(
		probe,
		`fetch(${JSON.stringify(`${PODA_BROKER_BASE_URL}/chat/completions`)},{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+process.env.PODA_WORKER_TOKEN},body:JSON.stringify({model:'poda-fake-chat',messages:[],stream:false})}).then(r=>r.text().then(t=>console.log('PODA_REVOKE_PROBE:'+JSON.stringify({status:r.status,body:t.slice(0,120)})))).catch(e=>console.log('PODA_REVOKE_PROBE:'+JSON.stringify({error:String(e)})))`,
	);
	const relay = `poda-revoke-${randomUUID().replace(/-/g, "")}`;
	try {
		const run = await runInPodaSandbox({
			args: ["--require", route, probe],
			cwd: dir,
			env: { PODA_WORKER_TOKEN: options.workerToken, [PODA_BROKER_RELAY_ENV]: `\\\\.\\pipe\\${relay}` },
			readDirs: [dir],
			pipes: [{ name: relay, target: options.brokerPipeTarget }],
			memoryMb: 128,
			maxProcesses: 4,
			signal: options.signal,
		});
		const line = run.stdout
			.split(/\r?\n/)
			.map((value) => value.trim())
			.filter((value) => value.startsWith("PODA_REVOKE_PROBE:"))
			.at(-1);
		if (!line) return { probeStarted: false, output: `${run.stdout}${run.stderr}`.slice(-200), isolation: "poda-sandbox", cleaned: run.cleaned };
		return {
			...(JSON.parse(line.slice("PODA_REVOKE_PROBE:".length)) as Record<string, unknown>),
			isolation: "poda-sandbox",
			appContainer: run.report?.appContainer === true,
			cleaned: run.cleaned,
		};
	} finally {
		// A folder that cannot be removed now does not change what the broker answered.
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			/* left for the mission folder's own cleanup */
		}
	}
}

export function sanitizePodaDefectFeedback(reasons: readonly unknown[], maxChars: number): string[] {
	type FeedbackItem =
		| { readonly kind: "line"; readonly text: string }
		| { readonly kind: "scenario"; readonly detail: string; readonly names: string[] };
	const items: FeedbackItem[] = [];
	const seenLines = new Set<string>();
	const scenarioItems = new Map<string, { readonly detail: string; readonly names: string[] }>();
	for (const raw of reasons.slice(0, 16)) {
		const clean = String(raw ?? "")
			.replace(/[\u0000-\u001f\u007f]+/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 400);
		if (!clean) continue;
		const scenario = /^observer scenario ([^ ]+) failed: (.+)$/.exec(clean);
		if (scenario) {
			const name = scenario[1]!;
			const detail = scenario[2]!;
			const existing = scenarioItems.get(detail);
			if (existing) {
				if (!existing.names.includes(name)) existing.names.push(name);
			} else {
				const item = { kind: "scenario" as const, detail, names: [name] };
				scenarioItems.set(detail, item);
				items.push(item);
			}
			continue;
		}
		if (seenLines.has(clean)) continue;
		seenLines.add(clean);
		items.push({ kind: "line", text: clean });
	}
	const flattened = items.map((item) =>
		item.kind === "line"
			? item.text
			: `observer scenarios failed (${item.names.length}): ${item.names.join(", ")}: ${item.detail}`,
	);
	const out: string[] = [];
	let used = 0;
	for (const clean of flattened) {
		const line = `- ${clean}`;
		if (used + line.length + 1 > maxChars) break;
		out.push(line);
		used += line.length + 1;
	}
	return out;
}

function buildPodaCorrectivePrompt(feedback: readonly string[], template?: string): string {
	const base =
		template ??
		"Corrective turn. The controller ran protected build, tests and acceptance and they failed. Fix only the concrete verified defects listed below inside the authorized paths. Use only the provided read/write/edit file tools; the controller runs verification again. Do not modify protected verifier artifacts, acceptance criteria, package.json or tsconfig.";
	const list = feedback.length > 0 ? feedback.join("\n") : "- No sanitized defects were reported; stop and leave evidence.";
	return `${base}\n\nSanitized controller verification feedback:\n${list}`;
}

export interface PodaSupervisedAttemptSignal {
	readonly executorOk: boolean;
	readonly verificationExecuted: boolean;
	readonly verifiedPass: boolean | null;
	readonly defectsCount: number | null;
	readonly defectNotes: readonly unknown[];
	readonly changedFiles: readonly string[];
	readonly mutatingToolSuccesses: number;
	readonly workspaceStateSha256: string | null;
	readonly maxOutputTokensPerRequest: number;
	readonly lastAssistantStopReason: string | null;
	readonly lastAssistantRawStopReason: string | null;
	readonly lastAssistantFinishReason: string | null;
	readonly assistantVisibleTextBytes: number | null;
	readonly observedReasoningTokens: number | null;
	readonly observedOutputTokens: number | null;
	readonly toolCallEventsObserved: number | null;
	readonly requestTelemetry?: readonly PodaRequestTelemetry[];
	readonly configFingerprintSha256: string;
}

export interface PodaSupervisedAttemptAssessment {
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
	readonly repeatedCorrectivePrompt: boolean;
	readonly stopReason:
		| "criteria_satisfied"
		| "generation_limit_exhausted"
		| "truncated_tool_call"
		| "budget_admission_rejected"
		| "no_verifiable_progress"
		| "duplicate_corrective_prompt"
		| null;
}

export function computePodaDefectSignatureSha256(defectNotes: readonly unknown[]): string {
	const normalized = [...new Set(
		defectNotes
			.map((note) => String(note ?? "").replace(/\s+/g, " ").trim())
			.filter(Boolean),
	)].sort();
	return sha256(normalized);
}

export function createPodaSupervisedAttemptTracker() {
	let previousDefectSignature: string | null = null;
	let previousDefectsCount: number | null = null;
	let noProgressStreak = 0;
	let lastDefectSignature = "";
	let lastWorkspaceStateSha256: string | null = null;
	const correctivePrompts = new Map<string, Set<string>>();
	const stateKey = (configFingerprintSha256: string): string =>
		`${lastDefectSignature}|${lastWorkspaceStateSha256 ?? "unknown"}|${configFingerprintSha256}`;
	return {
		evaluateAttempt(signal: PodaSupervisedAttemptSignal): PodaSupervisedAttemptAssessment {
			const processSuccess = signal.executorOk === true;
			const functionalSuccess =
				signal.verificationExecuted === true && signal.verifiedPass === true;
			const defectSignatureSha256 = computePodaDefectSignatureSha256(signal.defectNotes);
			const defectsChanged =
				previousDefectSignature !== null && defectSignatureSha256 !== previousDefectSignature;
			const defectsReduced =
				previousDefectSignature !== null &&
				signal.defectsCount !== null &&
				previousDefectsCount !== null &&
				signal.defectsCount < previousDefectsCount;
			const effectiveContentChange = signal.changedFiles.length > 0;
			// A successful write/edit that leaves content hashes identical is NOT progress.
			const verifiableProgress =
				effectiveContentChange || defectsChanged || defectsReduced;
			const requestSummary = signal.requestTelemetry
				? summarizePodaRequestTerminations(signal.requestTelemetry)
				: null;
			const lengthTerminated = [
				signal.lastAssistantStopReason,
				signal.lastAssistantRawStopReason,
				signal.lastAssistantFinishReason,
			].some((value) => value === "length");
			const noVisibleResponse =
				signal.assistantVisibleTextBytes !== null &&
				signal.assistantVisibleTextBytes === 0;
			const noToolAction =
				signal.toolCallEventsObserved !== null &&
				signal.toolCallEventsObserved === 0;
			const legacyGenerationLimitExhausted =
				processSuccess &&
				!functionalSuccess &&
				lengthTerminated &&
				noVisibleResponse &&
				noToolAction;
			const generationLimitExhausted =
				requestSummary !== null
					? requestSummary.generationLimitExhausted
					: legacyGenerationLimitExhausted;
			const truncatedToolCallDetected =
				requestSummary?.truncatedToolCallDetected ?? false;
			const budgetAdmissionRejected =
				requestSummary?.budgetAdmissionRejected ?? false;
			const terminationClasses = requestSummary?.terminationClasses ?? [];
			if (functionalSuccess) {
				noProgressStreak = 0;
				previousDefectSignature = defectSignatureSha256;
			} else if (!verifiableProgress) {
				if (
					previousDefectSignature !== null &&
					previousDefectSignature === defectSignatureSha256
				) {
					noProgressStreak += 1;
				} else {
					noProgressStreak = 1;
				}
				previousDefectSignature = defectSignatureSha256;
			} else {
				noProgressStreak = 0;
				previousDefectSignature = defectSignatureSha256;
			}
			previousDefectsCount = signal.defectsCount;
			lastDefectSignature = defectSignatureSha256;
			lastWorkspaceStateSha256 = signal.workspaceStateSha256;
			let stopReason: PodaSupervisedAttemptAssessment["stopReason"] = null;
			const latestErrorTermination = requestSummary?.latestErrorTermination ?? null;
			if (functionalSuccess) {
				stopReason = "criteria_satisfied";
			} else if (latestErrorTermination === "budget_admission_rejected") {
				// The latest causal request was a precautionary budget rejection; earlier
				// truncated/generation errors remain historical antecedents, not the immediate cause.
				stopReason = "budget_admission_rejected";
			} else if (
				latestErrorTermination === "truncated_tool_call" &&
				!verifiableProgress
			) {
				stopReason = "truncated_tool_call";
			} else if (
				latestErrorTermination === "generation_limit_exhausted" &&
				!verifiableProgress
			) {
				// No automatic retry/config change inside an authorized mission; stop and report.
				stopReason = "generation_limit_exhausted";
			} else if (!requestSummary && generationLimitExhausted) {
				stopReason = "generation_limit_exhausted";
			} else if (!requestSummary && truncatedToolCallDetected) {
				stopReason = "truncated_tool_call";
			} else if (!requestSummary && budgetAdmissionRejected) {
				stopReason = "budget_admission_rejected";
			} else if (noProgressStreak >= 2) {
				stopReason = "no_verifiable_progress";
			}
			return {
				processSuccess,
				functionalSuccess,
				verifiableProgress,
				effectiveContentChange,
				defectsChanged,
				defectsReduced,
				defectSignatureSha256,
				workspaceStateSha256: signal.workspaceStateSha256,
				generationLimitExhausted,
				truncatedToolCallDetected,
				budgetAdmissionRejected,
				terminationClasses,
				stagnationStreak: noProgressStreak,
				repeatedCorrectivePrompt: false,
				stopReason,
			};
		},
		isDuplicateCorrectivePrompt(promptSha256: string, configFingerprintSha256: string): boolean {
			return correctivePrompts.get(stateKey(configFingerprintSha256))?.has(promptSha256) === true;
		},
		recordCorrectivePrompt(promptSha256: string, configFingerprintSha256: string): void {
			const key = stateKey(configFingerprintSha256);
			let set = correctivePrompts.get(key);
			if (!set) {
				set = new Set<string>();
				correctivePrompts.set(key, set);
			}
			set.add(promptSha256);
		},
	};
}


export function evaluatePodaPartialCriteria(params: {
	readonly criteria: readonly PodaWorkUnitPartialCriterion[] | null | undefined;
	readonly workspacePath: string;
	/** Results of the module checks, by check id. A missing result counts as not passed. */
	readonly moduleResults?: ReadonlyMap<string, PodaWorkUnitModuleCheckResult>;
}): PodaWorkUnitPartialCriterionResult[] {
	if (!params.criteria || params.criteria.length === 0) return [];
	const root = resolve(params.workspacePath);
	return params.criteria.map((criterion) => {
		const checkResults: Array<{
			readonly path: string;
			readonly exists: boolean;
			readonly bytes: number | null;
			readonly containsText: boolean | null;
		}> = [];
		let passed = true;
		for (const check of criterion.checks) {
			const full = resolve(root, check.path);
			const contained = full === root || full.startsWith(`${root}${sep}`);
			let result: {
				readonly path: string;
				readonly exists: boolean;
				readonly bytes: number | null;
				readonly containsText: boolean | null;
			} = Object.freeze({
				path: check.path,
				exists: false,
				bytes: null,
				containsText: check.containsText ? false : null,
			});
			if (contained && existsSync(full)) {
				try {
					const stat = statSync(full);
					if (stat.isFile()) {
						const buffer = readFileSync(full);
						const text = check.containsText ? buffer.toString("utf8") : null;
						const containsText = check.containsText
							? (text ?? "").includes(check.containsText)
							: null;
						result = Object.freeze({
							path: check.path,
							exists: true,
							bytes: buffer.length,
							containsText,
						});
					}
				} catch {
					// Keep the failing default result.
				}
			}
			checkResults.push(result);
			if (!result.exists) passed = false;
			if (typeof check.minBytes === "number" && (result.bytes ?? 0) < check.minBytes) {
				passed = false;
			}
			if (result.containsText === false) passed = false;
		}
		const moduleResults = (criterion.moduleChecks ?? []).map((check) =>
			params.moduleResults?.get(check.id),
		);
		if (moduleResults.some((result) => result?.passed !== true)) passed = false;
		return Object.freeze({
			criterionId: criterion.id,
			passed,
			note: "partial_unit_criterion_not_final_acceptance" as const,
			checks: Object.freeze(checkResults),
			...(moduleResults.length > 0
				? {
						moduleChecks: Object.freeze(
							moduleResults.filter((result) => result !== undefined),
						),
					}
				: {}),
		});
	});
}

function moduleChecksOf(
	turn: PodaV01MissionSpec["turns"][number] | null | undefined,
): readonly PodaWorkUnitModuleCheck[] {
	return (turn?.partialCriteria ?? []).flatMap((criterion) => criterion.moduleChecks ?? []);
}

function isAdaptive(spec: PodaV01MissionSpec): boolean {
	return spec.preventivePause?.enabled === true || spec.turns.some((turn) => moduleChecksOf(turn).length > 0);
}

/** A misconfigured mission is rejected before Docker or the provider are used. */
function validateAdaptiveExecution(spec: PodaV01MissionSpec): string[] {
	const reasons: string[] = [];
	const checks = spec.turns.flatMap(moduleChecksOf);
	const maxDispatches = spec.maxDispatchesPerUnmetWorkUnit;
	if (maxDispatches !== undefined && (!Number.isSafeInteger(maxDispatches) || maxDispatches <= 0)) {
		reasons.push("maxDispatchesPerUnmetWorkUnit must be a positive integer");
	}
	if (spec.retryDecider) {
		if (checks.length === 0) reasons.push("the retry decider requires work units with behaviour checks");
		if (!isAbsolute(spec.retryDecider.ledgerPath ?? "")) {
			reasons.push("retryDecider.ledgerPath must be an absolute path");
		} else {
			try {
				readPodaRetryLedger(spec.retryDecider.ledgerPath);
			} catch (err) {
				reasons.push(`the retry decider cannot use its ledger: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}
	if (checks.length > 0) {
		if (spec.supervisedCycle?.enabled !== true) {
			reasons.push("work unit behaviour checks require the supervised cycle");
		}
		if (!(spec.executor.dependencySourceDir ?? spec.verification.dependencySourceDir)) {
			reasons.push("work unit behaviour checks require a dependency tree with TypeScript");
		}
		if (new Set(checks.map((check) => check.id)).size !== checks.length) {
			reasons.push("work unit behaviour checks need unique ids");
		}
		reasons.push(...checks.flatMap(validatePodaWorkUnitModuleCheck));
	}
	reasons.push(
		...spec.turns.flatMap((turn) =>
			validatePodaWorkingContext([
				...(turn.workingContext ?? []),
				...(turn.repair?.context ?? []),
				...(turn.repair?.declarationsFrom ? [{ path: turn.repair.declarationsFrom }] : []),
			]),
		),
	);
	if (spec.inputReservation) reasons.push(...validatePodaInputReservation(spec.inputReservation, spec.executor.model));
	if (spec.preventivePause?.enabled === true) {
		reasons.push(...validatePodaPreventivePauseSpec(spec.preventivePause));
		const maximum = spec.preventivePause.authorizedMaxBodyBytes;
		const useful = spec.preventivePause.mission.minimumUsefulOutputTokens ?? 1;
		if (maximum !== undefined && maximum > podaAuthorizedMaxBodyBytes(spec.missionContract.budget.maxNewTokens, useful, Boolean(spec.inputReservation))) {
			reasons.push(`preventivePause.authorizedMaxBodyBytes ${maximum} is more than the mission budget can justify`);
		}
		if (spec.supervisedCycle?.enabled !== true || spec.contextAdministration?.enabled !== true) {
			reasons.push("preventive pause requires the supervised cycle and context administration");
		}
	}
	return reasons;
}

/** Keeps a copy of the work done so far, outside the workspace Pi can write. */
function savePausedWork(params: {
	readonly checkpointFile: string;
	readonly checkpoint: PodaContinuityCheckpoint;
	readonly workspacePath: string;
}): string {
	const filesDir = params.checkpointFile.replace(/\.json$/, "-files");
	mkdirSync(filesDir, { recursive: true });
	for (const file of params.checkpoint.fileStates) {
		if (file.status !== "added" && file.status !== "modified") continue;
		const target = join(filesDir, file.path);
		mkdirSync(dirname(target), { recursive: true });
		cpSync(join(params.workspacePath, file.path), target);
	}
	return filesDir;
}

function buildContinuityFileStates(
	current: ReadonlyMap<string, string | null>,
	baseline: ReadonlyMap<string, string | null>,
): PodaContinuityFileState[] {
	const states: PodaContinuityFileState[] = [];
	for (const [path, sha256] of current.entries()) {
		const status = !baseline.has(path)
			? "added"
			: baseline.get(path) === sha256
				? "unchanged"
				: "modified";
		states.push(Object.freeze({ path, status, sha256, sizeBytes: null }));
	}
	for (const path of baseline.keys()) {
		if (!current.has(path)) {
			states.push(Object.freeze({ path, status: "deleted", sha256: null, sizeBytes: null }));
		}
	}
	return states.sort((a, b) => a.path.localeCompare(b.path));
}

const MISSION_ENGRAM_RECOVERY = Object.freeze({
	available: false,
	limitation:
		"Engram recovery is not mounted under P07.5 mission conditions; the controller uses the authorized local mission checkpoint and declares this limitation.",
});

/** Text of a workspace file, or `null` when it does not exist. Links are not followed. */
function readUnitFile(workspacePath: string, path: string | null): string | null {
	return path === null ? null : (readPodaWorkingContext(workspacePath, [{ path }]).excerpts[0]?.text ?? null);
}

/** The files that exist, the ones that later units create, and the functions this unit imports. */
function describeWorkspaceForUnit(spec: PodaV01MissionSpec, workspacePath: string, unitFile: string): (roomBytes: number | null) => string {
	const read = (path: string): string | null => readUnitFile(workspacePath, path);
	const expected = new Set([
		...spec.turns.flatMap((turn) => moduleChecksOf(turn).map((check) => check.path)),
		...spec.missionContract.authorizedPaths.filter((path) => !path.includes("*")),
	]);
	const facts = {
		files: [...snapshotWorkspaceFiles(workspacePath).keys()].sort().flatMap((path) => {
			const text = read(path);
			return text === null ? [] : [{ path, readBytes: podaJsonBytes(text) + PODA_READ_CALL_BYTES }];
		}),
		notCreated: [...expected].filter((path) => path !== unitFile && read(path) === null).sort(),
		signatures: podaImportedSignatures(read(unitFile) ?? "", unitFile, read),
	};
	return (roomBytes) => describePodaWorkspace({ ...facts, roomBytes });
}

/** The file first, then the lines every repair of this unit needs, then the declarations its defects name. */
function repairContextRanges(
	workspacePath: string,
	unitFile: string,
	repair: NonNullable<PodaV01MissionSpec["turns"][number]["repair"]>,
	failures: readonly string[],
): PodaWorkingContextRange[] {
	const source = repair.declarationsFrom ?? null;
	const text = readUnitFile(workspacePath, source);
	const named = source && text ? podaDeclarationsNamedIn(failures.join("\n"), source, text) : [];
	const covered = (range: PodaWorkingContextRange): boolean =>
		repair.context.some(
			(fixed) =>
				fixed.path === range.path &&
				(fixed.offset ?? 1) <= range.offset! &&
				(fixed.offset ?? 1) + (fixed.limit ?? Number.POSITIVE_INFINITY) >= range.offset! + range.limit!,
		);
	return [{ path: unitFile }, ...repair.context, ...named.filter((range) => !covered(range))];
}

/** Edits of the last session that were refused and that no later change of the same file replaced. */
function describeRefusedEdits(events: readonly PodaPiToolEvent[], workspacePath: string): Map<string, string[]> {
	const refused = new Map<string, string[]>();
	for (const event of events) {
		if (event.path === null || (event.toolName !== "edit" && event.toolName !== "write")) continue;
		if (!event.isError) refused.delete(event.path);
		else if (event.toolName === "edit") {
			const text = readUnitFile(workspacePath, event.path);
			const causes = text === null ? [] : (event.rejectedOldTexts ?? []).flatMap((old) => explainPodaRejectedEdit(old, text) ?? []);
			if (causes.length > 0) refused.set(event.path, [...(refused.get(event.path) ?? []), ...causes]);
		}
	}
	return refused;
}

/** The old texts of a refused edit only serve to explain it: the result of the mission does not keep them. */
const withoutModelText = <T extends PodaPiTurnEvidence>(evidence: readonly T[]): T[] =>
	evidence.map((turn) => ({ ...turn, toolEvents: turn.toolEvents.map(({ rejectedOldTexts: _text, ...event }) => event) }));

/** The result keeps Docker's turns as containers and the sandbox's as sandbox turns. */
const turnsByIsolation = (evidence: readonly PodaPiTurnEvidence[]) => ({
	containers: withoutModelText(evidence.filter((turn): turn is PodaDockerPiTurnEvidence => !isPodaSandboxTurn(turn))),
	sandboxTurns: withoutModelText(evidence.filter(isPodaSandboxTurn)),
});

function buildWorkUnitContinuationNote(params: {
	readonly failures: readonly string[];
	readonly refusedEdits: readonly string[];
	readonly paused: boolean;
	readonly maxChars: number;
}): string {
	const lines = [
		"Controller note: this work unit was started before. Files already written are kept; continue from them and do not start over.",
		...(params.paused
			? ["The previous run was stopped before a request that had grown too large. Read only the ranges you need and make small edits."]
			: []),
	];
	const failures = sanitizePodaDefectFeedback(params.failures, params.maxChars);
	if (failures.length > 0) lines.push("Unit criteria not met yet:", ...failures);
	const refused = sanitizePodaDefectFeedback(params.refusedEdits, params.maxChars);
	if (refused.length > 0) lines.push("The last edit was refused and changed nothing:", ...refused);
	return `\n\n${lines.join("\n")}`;
}

function defaultContextMandatoryInstructions(spec: PodaV01MissionSpec): string[] {
	return [
		`authorized paths: ${spec.missionContract.authorizedPaths.join(", ")}`,
		`data class: ${spec.missionContract.dataClass}`,
		`budget maxTurns=${spec.missionContract.budget.maxTurns} maxGrossTokens=${spec.missionContract.budget.maxGrossTokens} maxNewTokens=${spec.missionContract.budget.maxNewTokens}`,
		"no model or provider fallback",
		"observe service_window_unpinned and no model revision attribution",
	];
}

function buildOperatorReport(result: Omit<PodaV01MissionResult, "operatorReport">): string {
	const causalErrors = (kind: string): number => result.causalRecoveryLedger?.errors.filter((entry) => entry.kind === kind).length ?? 0;
	const lines = [
		`PODA v0.1 mission ${result.missionId}: ${result.status.toUpperCase()}`,
		...(result.acceptanceScope === "partial_step"
			? ["  scope: PARTIAL STEP, not acceptance of the whole result; every verdict below covers this step only"]
			: []),
		`  mission dir: ${result.missionDir ?? "(rejected before creation)"}`,
		`  authorization: ${result.authorization.accepted ? "accepted" : "rejected"} (${result.authorization.authorizationReference})`,
		`  turns: ${result.turns.length} (${result.turns.map((turn) => `${turn.ok ? "ok" : "fail"}/t${turn.turnNumber}`).join(", ") || "none"})`,
		`  verification: ${result.verification ? (result.verification.passed ? "PASS" : "FAIL") : "not executed"}`,
		`  El Pellizco: ${result.pellizco?.status ?? "not evaluated"}${
			result.acceptanceScope === "partial_step" ? " (partial step: types, files, paths and isolation; not the work units)" : ""
		}`,
		...(result.verificationScopes
			? [
					`  scopes: process=${result.verificationScopes.process.status} isolation=${result.verificationScopes.isolation.status} technical=${result.verificationScopes.technicalVerification.status} workUnits=${result.verificationScopes.workUnits.status}${
						result.verificationScopes.workUnits.unmet.length > 0 ? ` (unmet: ${result.verificationScopes.workUnits.unmet.join(", ")})` : ""
					} mission=${result.verificationScopes.mission.status} fullAcceptance=${result.verificationScopes.fullAcceptance.status}`,
				]
			: []),
		`  broker: upstream=${result.broker.upstreamMode} realProviderCalls=${result.broker.realProviderCalls} requests=${result.broker.requests.length}`,
		`  ledger: gross=${result.ledger.usage.grossTokens} new=${result.ledger.usage.newTokens}${result.ledger.imputed ? ` imputed (not measured): gross=${result.ledger.imputed.grossTokens} new=${result.ledger.imputed.newTokens}` : ""} turns=${result.ledger.usage.turnsStarted} violations=${result.ledger.capViolations.length}`,
		`  isolation: inspected=${result.isolation.dockerInspectedPerTurn} hostFallback=${result.isolation.hostFallbackUsed} realCredentialsInWorker=${result.isolation.realCredentialsInWorker}`,
		`  memory: arm=${result.memory.armId} ro=${result.memory.mountedReadOnly} controllerWrites=${result.memory.controllerOwnedWrites} proposals=${result.memory.workerProposalCount} secondTurnSession=${result.memory.secondTurnSessionRecovered}`,
		`  causal: errors=${result.causalRecoveryLedger?.errors.length ?? 0} (unit defects=${causalErrors("work_unit_defect")} refused tools=${causalErrors("tool_call_refused")}) partial=${result.causalRecoveryLedger?.errors.filter((entry) => entry.status === "recovery_partial").length ?? 0} verified=${result.causalRecoveryLedger?.errors.filter((entry) => entry.status === "recovery_verified").length ?? 0} terminal=${result.causalRecoveryLedger?.terminalConditions.at(-1)?.immediateCause.kind ?? "none"}`,
		...(result.retries ?? []).map(
			(entry) =>
				`  retry t${entry.turn}: ${entry.workUnitId} ${entry.defectKind} -> ${entry.option} (${entry.basis}, estimated ${Math.round(entry.successProbability * 100)}%) = ${entry.result}${entry.saved ? "" : " NOT SAVED"}`,
		),
		`  reasons: ${result.reasons.length === 0 ? "none" : result.reasons.join("; ")}`,
	];
	return lines.join("\n");
}

/**
 * After `broker.stop()`: raises the mission ledger to the settled totals, every open reservation whose send started
 * imputed in full, when they are higher. Never lowers the ledger. Writes the recovered settlements only when the
 * broker was confirmed stopped; otherwise a broker that is still alive could settle the same request too, so the
 * ledger takes the charge and the accounting file is left alone. Returns whether the ledger changed.
 */
export function foldRecoveredPodaBrokerSpend(ledgerPath: string, stateDir: string, at: string, missionId: string, brokerStopped: boolean): boolean {
	const ledger = loadPodaBudgetLedgerOrThrow(ledgerPath);
	if (!ledger || !existsSync(stateDir)) return false;
	const recovery = recoverPodaBrokerState(stateDir, at, missionId, brokerStopped);
	const gross = Math.max(ledger.usage.grossTokens, recovery.settledGross);
	const fresh = Math.max(ledger.usage.newTokens, recovery.settledNewTokens);
	if (gross === ledger.usage.grossTokens && fresh === ledger.usage.newTokens) return false;
	ledger.usage.grossTokens = gross;
	ledger.usage.newTokens = fresh;
	savePodaBudgetLedger(ledgerPath, ledger, at);
	return true;
}

export async function runPodaV01Mission(options: {
	readonly spec: PodaV01MissionSpec;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly missionRootDir?: string;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
	readonly abortSignal?: AbortSignal;
	/** Broker-only CommandCode credential. Never written into the worker. */
	readonly brokerProviderCredential?: string;
	/** Fresh CommandCode quota reader; required before every real-provider turn. */
	readonly quotaReader?: () => Promise<QuotaSnapshot>;
	/** Existing P051 billing gate bound to the same credential. */
	readonly liveBillingGate?: () => Promise<P051CommandCodeBillingGateResult>;
	/** External operator authorization artifact (never sourced from the spec). */
	readonly liveAuthorization?: PodaLiveAuthorizationArtifact | null;
	readonly liveActivation?: PodaLiveActivationEnvelope | null;
	readonly specRawSha256?: string;
	readonly authorizationRegistryPath?: string;
	/** Offline rehearsal: uses external authorization/billing/quota with scripted upstream only. */
	readonly offlineRehearsal?: boolean;
	readonly onJournal?: (event: { type: string; data: Record<string, unknown> }) => void;
}): Promise<PodaV01MissionResult | PodaV01MissionRejection> {
	const docker = options.docker ?? runDocker;
	const now = options.nowFn ?? (() => new Date().toISOString());
	const spec = options.spec;
	const isolationRuntime: PodaMissionIsolation = spec.isolation ?? "docker";
	const sandboxed = isolationRuntime === "poda-sandbox";
	const missionId = spec.missionContract.missionId;
	const resolvedMaxOutputTokensPerRequest = resolvePodaMaxOutputTokensPerRequest(
		spec.executor.maxOutputTokensPerRequest,
	);
	const reasoningProfileValidation = spec.executor.reasoning
		? validatePodaReasoningProfile(spec.executor.reasoning)
		: { valid: true, reasons: [] as readonly string[] };
	const resolvedReasoningProfile =
		spec.executor.reasoning && reasoningProfileValidation.valid
			? spec.executor.reasoning
			: buildPodaLegacyReasoningProfile({
					model: spec.executor.model,
					endpointIdentity:
						spec.upstream.mode === "real_provider"
							? "commandcode_provider_v1"
							: "poda-fake-upstream-openai-compatible",
					harnessVersion: spec.executor.piVersion ?? "1.10.0",
				});
	const contractValidation = validatePodaMissionContract(spec.missionContract);
	const isLivePath = spec.upstream.mode === "real_provider" || options.offlineRehearsal === true;
	let buildIdentity: PodaBuildIdentity | null = null;
	try {
		buildIdentity = collectPodaBuildIdentity();
	} catch {
		buildIdentity = null;
	}
	const authorizationReasons: string[] = [];
	if (!reasoningProfileValidation.valid) {
		authorizationReasons.push(
			`reasoning profile invalid: ${reasoningProfileValidation.reasons.join("; ")}`,
		);
	}
	if (
		spec.executor.reasoning &&
		spec.executor.reasoning.model !== spec.executor.model
	) {
		authorizationReasons.push(
			`reasoning profile model ${spec.executor.reasoning.model} differs from executor model ${spec.executor.model}`,
		);
	}
	authorizationReasons.push(...validateAdaptiveExecution(spec));
	if (spec.project) {
		authorizationReasons.push(
			...evaluatePodaProjectAdmission({
				link: spec.project,
				missionId: spec.missionContract.missionId,
				authorizationReference: options.authorizationReference,
				budget: spec.missionContract.budget,
			}),
		);
	}
	if (options.offlineRehearsal === true && spec.upstream.mode !== "fake_script") {
		authorizationReasons.push(
			"offline rehearsal requires a fake_script upstream; real_provider cannot run in rehearsal mode",
		);
	}
	if (isLivePath && !buildIdentity) {
		authorizationReasons.push(
			"approved worktree build identity could not be collected from dist/src/cli.js; rebuild from the approved revision",
		);
	}
	let liveContext: {
		readonly activation: PodaLiveActivationEnvelope;
		readonly authorization: PodaLiveAuthorizationArtifact;
		readonly billing: ReturnType<typeof createPodaLiveBillingCycle>;
		readonly baselineQuota: QuotaSnapshot;
		readonly credentialFingerprintSha256: string;
	} | null = null;
	if (!isLivePath) {
		authorizationReasons.push(
			...validateAuthorization(
				spec,
				options.operatorId,
				options.authorizationReference,
				Boolean(options.brokerProviderCredential),
			),
		);
	} else {
		if (options.authorizationRegistryPath && options.offlineRehearsal !== true) {
			authorizationReasons.push(
				spec.upstream.mode === "real_provider"
					? "authorizationRegistryPath override is not permitted in real_provider mode; use the canonical host registry"
					: "authorizationRegistryPath override is only permitted with explicit offline rehearsal",
			);
		}
		const canonicalRegistryPath = resolvePodaCanonicalAuthorizationRegistryPath();
		if (options.offlineRehearsal !== true) {
			const registryCheck = inspectPodaAuthorizationRegistry(canonicalRegistryPath, { requireExisting: true });
			if (!registryCheck.ok) authorizationReasons.push(...registryCheck.reasons);
		}
		const credential = options.brokerProviderCredential?.trim() ?? "";
		if (!credential) authorizationReasons.push("live path requires the broker-only credential from protected stdin");
		if (!options.quotaReader) authorizationReasons.push("live path requires a fresh quota reader before every turn");
		if (!options.liveBillingGate) authorizationReasons.push("live path requires the existing P051 billing gate");
		if (!options.specRawSha256) authorizationReasons.push("live path requires the raw mission spec byte hash");
		if (!options.liveAuthorization || !options.liveActivation) {
			authorizationReasons.push("external operator authorization and activation artifacts are required");
		}
		if (authorizationReasons.length === 0 && buildIdentity && options.liveAuthorization && options.liveActivation) {
			const credentialFingerprintSha256 = createHash("sha256").update(credential).digest("hex");
			let baselineQuota: QuotaSnapshot | null = null;
			let baselineGate: P051CommandCodeBillingGateResult | null = null;
			try {
				baselineQuota = await options.quotaReader!();
				baselineGate = await options.liveBillingGate!();
			} catch (err) {
				authorizationReasons.push(`live baseline probe failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			if (baselineQuota && baselineGate) {
				const verify = verifyPodaLiveAuthorization({
					spec,
					rawSpecSha256: options.specRawSha256!,
					authorization: options.liveAuthorization,
					activation: options.liveActivation,
					operatorId: options.operatorId,
					authorizationReference: options.authorizationReference,
					buildIdentity,
					quotaSnapshot: baselineQuota,
					brokerCredentialPresent: true,
					credentialFingerprintSha256,
					workerEnvKeys: [],
					brokerEnvKeys: [],
					allowScriptedRehearsal: options.offlineRehearsal === true,
				});
				authorizationReasons.push(...verify.reasons);
				if (verify.allowed) {
					const budget = spec.missionContract.budget;
					const cycle = createPodaLiveBillingCycle({
						limits: {
							max5hPp: budget.providerCaps?.commandcode?.max5hPp ?? 1,
							maxWeeklyPp: budget.providerCaps?.commandcode?.maxWeeklyPp ?? 0.5,
							reserve5hPct: budget.reserve5hPct ?? 20,
							reserveWeeklyPct: budget.reserveWeeklyPct ?? 25,
							minMonthlyCreditsUsd: 5,
						},
						accountLabel: options.liveActivation.provider.accountLabel,
						credentialFingerprintSha256,
					});
					const baseline = await cycle.start(async () => ({
						quota: baselineQuota!,
						gate: baselineGate!,
					}));
					authorizationReasons.push(...baseline.reasons);
					if (baseline.ok && options.abortSignal?.aborted) {
						authorizationReasons.push("the operator cancelled before the single-use authorization was consumed");
					} else if (baseline.ok) {
						const consumed = await consumePodaLiveAuthorization({
							authorization: options.liveAuthorization,
							registryPath:
								options.offlineRehearsal === true && options.authorizationRegistryPath
									? options.authorizationRegistryPath
									: canonicalRegistryPath,
							requireExistingRegistry: options.offlineRehearsal !== true,
						});
						authorizationReasons.push(...consumed.reasons);
						if (consumed.consumed) {
							liveContext = {
								activation: options.liveActivation,
								authorization: options.liveAuthorization,
								billing: cycle,
								baselineQuota,
								credentialFingerprintSha256,
							};
						}
					}
				}
			}
		}
		if (!liveContext) {
			authorizationReasons.push(
				"live authorization/activation verification did not produce an active one-time authorization context",
			);
		}
	}
	if (authorizationReasons.length > 0 || !contractValidation.valid) {
		return {
			schemaVersion: 1,
			status: "rejected",
			missionId,
			reasons: [...new Set([...authorizationReasons, ...contractValidation.reasons])],
			dockerUsed: false,
			executorLaunched: false,
		};
	}
	let projectEntry: PodaProjectLedgerEntry | null = null;
	if (spec.project) {
		try {
			projectEntry = openPodaProjectMission({
				link: spec.project,
				missionId,
				authorizationReference: options.authorizationReference,
				budget: spec.missionContract.budget,
				at: now(),
			});
		} catch (err) {
			return {
				schemaVersion: 1,
				status: "rejected",
				missionId,
				reasons: [err instanceof Error ? err.message : String(err)],
				dockerUsed: false,
				executorLaunched: false,
			};
		}
	}
	/** The broker never confirmed its final figures: what was read may be too low. */
	let usageUnconfirmed = false;
	const closeProject = (result: PodaV01MissionResult): void => {
		if (!spec.project || !projectEntry) return;
		const entry = closePodaProjectMission({
			link: spec.project,
			opened: projectEntry,
			status: result.status,
			usage: podaProjectUsageOf(result),
			// Not confirmed: the mission stays open and counts in the project with its whole budget.
			confirmed: !usageUnconfirmed,
			at: now(),
		});
		emit("project_ledger_updated", { projectId: spec.project.projectId, headSha256: entry.sha256, usage: entry.kind === "closed" ? entry.usage : null, imputed: result.ledger.imputed ?? null });
	};
	const missionRoot =
		options.missionRootDir ?? join(getIduHome(), "poda", "missions");
	const missionDir = join(missionRoot, `${safeName(missionId)}-${Date.now()}-${randomUUID().slice(0, 6)}`);
	mkdirSync(missionDir, { recursive: true });
	const journal = new PodaEventJournal(join(missionDir, "journal.jsonl"), missionId, now);
	const emit = (type: string, data: Record<string, unknown> = {}): void => {
		const event = journal.append(type, data);
		options.onJournal?.({ type: event.type, data: event.data });
	};
	const missionStart = Date.now();
	const deadlineEpochMs = (() => {
		const maxMs = Math.min(
			spec.missionContract.deadline.maxWallClockMs,
			spec.missionContract.budget.maxWallClockMs,
			// An adaptive mission can dispatch one unit more than once within its attempts.
			spec.executor.maxWallClockMs *
				(isAdaptive(spec)
					? Math.max(spec.turns.length, spec.missionContract.budget.maxTurns)
					: spec.turns.length),
		);
		if (spec.missionContract.deadline.deadlineAt) {
			const at = Date.parse(spec.missionContract.deadline.deadlineAt);
			if (Number.isFinite(at)) return Math.min(at, Date.now() + maxMs);
		}
		return Date.now() + maxMs;
	})();
	const abortController = new AbortController();
	let cancelReason: string | null = null;
	const abort = (reason: string): void => {
		if (abortController.signal.aborted) return;
		cancelReason = reason;
		emit("cancellation_requested", { reason });
		abortController.abort();
	};
	const onExternalAbort = (): void => abort("operator_cancel");
	if (options.abortSignal) {
		if (options.abortSignal.aborted) onExternalAbort();
		else options.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
	}
	const deadlineTimer = setTimeout(() => abort("deadline"), Math.max(0, deadlineEpochMs - Date.now()));
	const cancelTimer = spec.cancelAfterMs && spec.cancelAfterMs > 0
		? setTimeout(() => abort("operator_cancel"), spec.cancelAfterMs)
		: null;
	let cancelPoll: NodeJS.Timeout | null = null;

	emit("mission_started", {
		operatorId: options.operatorId,
		authorizationReference: options.authorizationReference,
		authorizedAt:
			liveContext?.authorization.issuedAt ?? spec.authorization.authorizedAt,
		authorizationId: liveContext?.authorization.authorizationId ?? null,
		runId: liveContext?.authorization.runId ?? null,
		activationSha256: liveContext?.authorization.activationSha256 ?? null,
		buildIdentity: buildIdentity
			? {
					revisionSha: buildIdentity.revisionSha,
					buildId: buildIdentity.buildId,
					artifactManifestSha256: buildIdentity.artifactManifestSha256,
					entryPoint: buildIdentity.entryPoint,
					treeStatus: buildIdentity.treeStatus,
				}
			: null,
		contractSha256: sha256(spec.missionContract),
		authorizedPaths: spec.missionContract.authorizedPaths,
		budget: spec.missionContract.budget,
		deadlineEpochMs,
		executor: {
			executorId: spec.executor.executorId,
			harness: spec.executor.harness,
			provider: spec.executor.provider,
			model: spec.executor.model,
			maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
			reasoningProfile: resolvedReasoningProfile,
			piPackageDir: spec.executor.piPackageDir,
			tools: spec.executor.tools,
		},
		upstreamMode: spec.upstream.mode,
	});

	let broker: PodaOperationalBroker | null = null;
	let brokerStarted = false;
	let brokerCleanup: PodaBrokerCleanupEvidence | null = null;
	let tokenRevocationEvidence: Record<string, unknown> | null = null;
	let executor: PodaDockerPiExecutor | PodaSandboxPiExecutor | null = null;
	let verifierAdapter: PodaTwoPhaseVerificationAdapter | null = null;
	let controller: PodaController | null = null;
	let workspace = join(missionDir, "workspace");
	let memoryArm: string | null = null;
	/** The sandbox's plain copy of the approved dependencies, beside the workspace; removed when the mission ends. */
	let sandboxDependencies: string | null = null;
	const turnResults: PodaConversationTurn[] = [];
	const turnEvidence: PodaPiTurnEvidence[] = [];
	const turnRequestTelemetry: PodaRequestTelemetry[][] = [];
	const turnPartialCriteria: PodaWorkUnitPartialCriterionResult[][] = [];
	const recordedResponses: PodaExecutorResponse[] = [];
	const controlDecisions: Array<Record<string, unknown>> = [];
	const toolJournal: string[] = [];
	const verificationResults: Array<VerificationStageResult | null> = [];
	const ledgerPath = join(missionDir, "ledger.json");
	const journalPath = join(missionDir, "journal.jsonl");
	const causalLedgerPath = join(missionDir, "causal-recovery-ledger.jsonl");
	let causalRecoveryLedger: PodaCausalRecoveryLedgerState =
		createEmptyPodaCausalRecoveryLedger();
	let causalLedgerEventsWritten = 0;
	const contextAdministrationEnabled = spec.contextAdministration?.enabled === true;
	const contextAdminDecisions: PodaContextAdministrationDecision[] = [];
	const continuityCheckpoints: Array<{
		readonly checkpointId: string;
		readonly workUnitId: string;
		readonly artifactSha256: string;
		readonly file: string | null;
		readonly controllerOwnedWrite: true;
		readonly memorySource: "engram" | "local_checkpoint";
		readonly limitation: string | null;
		readonly mandatoryInstructionsRetained: boolean;
		readonly handoffArtifactSha256?: string | null;
		readonly handoffCoverageComplete?: boolean | null;
		readonly mandatoryInstructionsRetainedInHandoff?: boolean | null;
	}> = [];
	let continuityCheckpointCounter = 0;
	let lastAccountingBodyBytes: number | null = null;
	/** The broker stops using anchors after one input above its reservation, and the plan follows it. */
	let anchoring = Boolean(spec.inputReservation);
	/** Last request of the retained session, when its reported input can anchor the next one. */
	let retainedAnchor: PodaPlannedAnchor | null = null;
	let lastObservedCachedTokens: number | null = null;
	let lastContextObservation = derivePodaContextUsageObservation({ latestUsage: null });
	const sessionId = `poda-v01-${safeName(missionId)}-${randomUUID().slice(0, 8)}`;
	const executionId = `exec-${randomUUID().slice(0, 8)}`;
	const workerToken = randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, "");
	let memoryRecorded = false;
	let workerProposalCount = 0;
	let turnsDispatched = 0;
	let status: PodaV01MissionResult["status"] = "failed";
	const reasons: string[] = [];
	const supervised = spec.supervisedCycle?.enabled === true;
	const supervisedMaxAttempts = supervised
		? Math.max(
				1,
				Math.min(
					spec.missionContract.budget.maxTurns,
					spec.supervisedCycle?.maxAttempts ?? spec.missionContract.budget.maxTurns,
				),
			)
		: spec.turns.length;
	const supervisedFeedbackChars = spec.supervisedCycle?.maxFeedbackChars ?? 4000;
	const supervisedConfigFingerprintSha256 = sha256({
		executorId: spec.executor.executorId,
		provider: spec.executor.provider,
		model: spec.executor.model,
		tools: [...spec.executor.tools].sort(),
		piVersion: spec.executor.piVersion ?? null,
		imageTag: spec.executor.imageTag ?? null,
		maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
		reasoningProfile: resolvedReasoningProfile,
	});
	const supervisedTracker = supervised ? createPodaSupervisedAttemptTracker() : null;
	let lastSupervisedAssessment: PodaSupervisedAttemptAssessment | null = null;
	const supervisedAttempts: Array<{
		readonly attempt: number;
		readonly kind: "planned" | "corrective";
		readonly promptSha256: string;
		readonly nativeSessionId: string | null;
		readonly executorOk: boolean;
		readonly verificationExecuted: boolean;
		readonly verifiedPass: boolean | null;
		readonly defectsCount: number | null;
		readonly defectFeedback: readonly string[];
		readonly processSuccess: boolean;
		readonly functionalSuccess: boolean;
		readonly verifiableProgress: boolean;
		readonly changedFilesCount: number;
		readonly mutatingToolSuccesses: number;
		readonly defectSignatureSha256: string;
		readonly stagnationStreak: number;
		readonly generationLimitExhausted: boolean;
		readonly truncatedToolCallDetected: boolean;
		readonly budgetAdmissionRejected: boolean;
		readonly terminationClasses: readonly string[];
		readonly requestTelemetry: readonly PodaRequestTelemetry[];
		readonly partialCriteria?: readonly PodaWorkUnitPartialCriterionResult[] | null;
		readonly maxOutputTokensPerRequest: number;
		readonly lastAssistantStopReason: string | null;
		readonly lastAssistantRawStopReason: string | null;
		readonly lastAssistantFinishReason: string | null;
		readonly assistantVisibleTextBytes: number | null;
		readonly observedReasoningTokens: number | null;
		readonly observedOutputTokens: number | null;
		readonly toolCallEventsObserved: number | null;
		readonly workspaceStateSha256: string | null;
	}> = [];
	let supervisedStopReason = supervised ? "not_started" : "not_enabled";
	let supervisedCorrections = 0;
	let supervisedEarlyFinished = false;
	let lastSupervisedFeedback: string[] = [];
	const plannedTurns = spec.turns.length;
	const preventive = spec.preventivePause?.enabled === true ? spec.preventivePause : null;
	const preventivePolicies = preventive
		? buildPodaPreventivePolicies({
				spec: preventive,
				model: spec.executor.model,
				units: spec.turns,
			})
		: null;
	// Adaptive missions advance by work unit, not by attempt: a unit can be
	// skipped when it is already done or dispatched again after a pause.
	const adaptive = isAdaptive(spec);
	const maxDispatchesPerUnmetWorkUnit = spec.maxDispatchesPerUnmetWorkUnit ?? 2;
	const workUnits = spec.turns.map((turn, index) => ({
		workUnitId: turn.workUnitId?.trim() || `work-unit-${index + 1}`,
		status: (moduleChecksOf(turn).length > 0
			? "not_checked"
			: "no_behaviour_criteria") as PodaWorkUnitOutcome["status"],
		checkedAtDispatch: -1,
		skippedWithoutInference: false,
		dispatches: 0,
		pauses: 0,
		failures: [] as readonly string[],
	}));
	/** Results of the last check of each unit, valid while `checkedAtDispatch` is current. */
	const workUnitResults: (readonly PodaWorkUnitPartialCriterionResult[])[] = [];
	let dispatchedUnitIndex = 0;
	let unitPointer = 0;
	let completedWithoutInference = false;
	let workUnitCheckRuns = 0;
	const pauses: PodaPreventivePauseRecord[] = [];
	let correctivePauses = 0;
	let pausesWithoutProgress = 0;
	let freshSessionsAfterPause = 0;
	let recoveringFromPause: PodaPauseRecoveryDecision | null = null;
	const readTracker = createPodaReadTracker();
	let lastReadProgress: PodaReadProgress | null = null;
	let deliveredExcerpts: ReadonlySet<string> = new Set();
	/** What the session that can be resumed already holds. */
	let sessionReads = createPodaReadTracker();
	let sessionExcerpts: ReadonlySet<string> = new Set();
	let sessionChanges = new Set<string>();
	let refusedEdits: ReadonlyMap<string, readonly string[]> = new Map();
	const strategyEvaluations: PodaPauseStrategyRecord[] = [];
	const retries: PodaRetryRecord[] = [];
	const retryModel = `${spec.executor.provider}/${spec.executor.model}`;
	const retrySource = spec.upstream.mode === "real_provider" ? ("real" as const) : ("simulated" as const);
	/** Options that left the same defect, by unit and defect. */
	const triedRetries = new Map<string, readonly PodaRetryOption[]>();
	const saveRetry = (entry: Parameters<typeof appendPodaRetryEntry>[1]): boolean => {
		try {
			appendPodaRetryEntry(spec.retryDecider!.ledgerPath, entry);
			return true;
		} catch (err) {
			emit("retry_not_saved", { decisionId: entry.decisionId, entry: entry.kind, reason: err instanceof Error ? err.message : String(err) });
			return false;
		}
	};

	/** Checks several units in one container and records their state. */
	const verifyWorkUnits = async (
		indexes: readonly number[],
	): Promise<readonly (readonly PodaWorkUnitPartialCriterionResult[])[]> => {
		const checks = indexes.flatMap((index) => moduleChecksOf(spec.turns[index]));
		if (checks.length > 0) workUnitCheckRuns += 1;
		const moduleResults = new Map(
			(
				await runPodaWorkUnitModuleChecks({
					checks,
					signal: abortController.signal,
					workspacePath: workspace,
					dependencySourceDir: sandboxed
						? sandboxDependencies ?? ""
						: spec.executor.dependencySourceDir ?? spec.verification.dependencySourceDir ?? "",
					evidenceDir: join(missionDir, "work-unit-checks"),
					imageTag: spec.executor.imageTag,
					docker,
					isolation: isolationRuntime,
				})
			).map((result) => [result.checkId, result]),
		);
		return indexes.map((index) => {
			const results = evaluatePodaPartialCriteria({
				criteria: spec.turns[index]?.partialCriteria,
				workspacePath: workspace,
				moduleResults,
			});
			const unit = workUnits[index]!;
			const modules = results.flatMap((result) => result.moduleChecks ?? []);
			if (moduleChecksOf(spec.turns[index]).length > 0) {
				unit.status = modules.some((result) => !result.conclusive)
					? "check_unavailable"
					: results.every((result) => result.passed)
						? "satisfied"
						: "unsatisfied";
				unit.checkedAtDispatch = turnsDispatched;
				unit.failures = [
					...modules.flatMap((result) => result.failures),
					...results
						.filter((result) => !result.passed && (result.moduleChecks ?? []).every((entry) => entry.passed))
						.map((result) => `${result.criterionId}: file or size requirement is not met`),
				];
			}
			workUnitResults[index] = results;
			return results;
		});
	};

	try {
		const prepared = prepareWorkspace(spec, missionDir);
		workspace = prepared.workspace;
		memoryArm = prepared.memoryArm;
		// The sandbox grants no folder that holds links, and pnpm's trees are made of them: Pi and the unit checks read one
		// plain copy, where Node finds it from the workspace.
		// As with Docker, the unit checks take the executor's tree, or else the verifier's; Pi only the executor's.
		const dependencySource = spec.executor.dependencySourceDir ?? spec.verification.dependencySourceDir ?? null;
		if (sandboxed && dependencySource) {
			sandboxDependencies = materializePodaPlainDependencyTree(dependencySource, join(missionDir, "node_modules")).path;
		}
		const baselineWorkspace = join(missionDir, "workspace-baseline");
		cpSync(workspace, baselineWorkspace, { recursive: true });
		const baselineFileSnapshot = snapshotWorkspaceFiles(baselineWorkspace);
		if (memoryArm) {
			emit("memory_mounted", {
				armId: spec.memory?.armId ?? "main",
				// In the sandbox the arm is read where it is, `../memory/arm-<id>` from the workspace.
				mount: sandboxed ? memoryArm : "/memory",
				readOnly: true,
				otherArmMounted: false,
				projectGeneralMounted: false,
				realEngramStoreMounted: false,
			});
		}

		const budgetShape = buildMissionBudgetShape(spec.missionContract.budget);
		let ledger = loadPodaBudgetLedgerOrThrow(ledgerPath);
		if (!ledger) {
			ledger = createPodaBudgetLedger({
				ledgerId: `v01-${missionId}`,
				label: `PODA v0.1 mission ${missionId}`,
				establishedAt: now(),
				budgetSha256: sha256(spec.missionContract.budget),
				quotaBaseline: liveContext?.baselineQuota
					? quotaBaselineFromSnapshot(liveContext.baselineQuota)
					: null,
				providers: liveContext ? ["commandcode"] : [],
			});
			savePodaBudgetLedger(ledgerPath, ledger, now());
		}

		const upstreamMode = spec.upstream.mode;
		broker = await startPodaOperationalBroker({
			missionId,
			sessionId,
			executionId,
			expectedModel: spec.executor.model,
			modelMaxTokens: resolvedMaxOutputTokensPerRequest,
			reasoning: {
				requestedEffort: resolvedReasoningProfile.requested.effort,
				endpointAcceptance:
					resolvedReasoningProfile.capabilities.verified.endpointReasoningEffortAcceptance,
				effectiveEffortObservability:
					resolvedReasoningProfile.capabilities.verified.effectiveEffortObservability,
				evidenceProvenance: `${resolvedReasoningProfile.capabilities.verified.source ?? "profile_source_unknown"}; ${resolvedReasoningProfile.capabilities.verified.acceptanceSource ?? "acceptance_source_unknown"}`,
			},
			workerToken,
			tokenExpiresAtEpochMs: deadlineEpochMs + 30_000,
			deadlineEpochMs,
			budget: {
				maxGrossTokens: spec.missionContract.budget.maxGrossTokens,
				maxNewTokens: spec.missionContract.budget.maxNewTokens,
			},
			requestLimits: {
				maxBytes: 256 * 1024,
				maxConcurrent: 1,
				maxRequests: Math.max(4, spec.missionContract.budget.maxTurns * 4),
			},
			script: spec.upstream.mode === "fake_script" ? spec.upstream.script : [],
			preventivePause:
				preventive && preventivePolicies
					? toPodaBrokerPreventiveConfig(preventive, preventivePolicies)
					: null,
			inputReservation: spec.inputReservation ?? null,
			upstreamMode,
			activation:
				upstreamMode === "real_provider" ? liveContext?.activation ?? null : null,
			providerCredential:
				upstreamMode === "real_provider" ? options.brokerProviderCredential : undefined,
			missionDir,
			docker,
			isolation: isolationRuntime,
		});
		await broker.start();
		brokerStarted = true;
		if (spec.cancelWhen) {
			let afterRequestSeenAt: number | null = null;
			cancelPoll = setInterval(() => {
				if (abortController.signal.aborted) return;
				if (spec.cancelWhen?.when === "broker_active") {
					if ((broker?.readStatus()?.active ?? 0) > 0) abort("operator_cancel");
					return;
				}
				const requests = broker?.readAccounting().length ?? 0;
				if (requests > 0 && afterRequestSeenAt === null) afterRequestSeenAt = Date.now();
				if (
					afterRequestSeenAt !== null &&
					Date.now() - afterRequestSeenAt >= (spec.cancelWhen?.delayMs ?? 1000)
				) {
					abort("operator_cancel");
				}
			}, 80);
		}
		const brokerConfig = broker.inspect ? await broker.inspect() : null;
		emit("broker_started", {
			brokerId: broker.brokerId,
			containerName: broker.containerName,
			networkName: broker.networkName,
			upstreamMode,
			realProviderCalls: 0,
			tokenExpiresAtEpochMs: deadlineEpochMs + 30_000,
			brokerInspect: brokerConfig
				? {
						image: (brokerConfig.Config as Record<string, unknown> | undefined)?.Image ?? null,
						user: (brokerConfig.Config as Record<string, unknown> | undefined)?.User ?? null,
						networkMode: (brokerConfig.HostConfig as Record<string, unknown> | undefined)?.NetworkMode ?? null,
					}
				: null,
		});

		const remainingNativeActivityEvents = () =>
			Math.max(
				0,
				spec.missionContract.budget.maxNativeActivityEvents -
					(ledger?.usage.nativeActivityEvents ?? 0),
			);
		const onToolEvent = (event: PodaPiToolEvent & { readonly turn: number }) => {
			const entry = `${event.toolName}:${event.path ?? "-"}:${event.isError ? "error" : "ok"}`;
			toolJournal.push(entry);
			emit("tool_event", { ...event });
		};
		const brokerPipeTarget = sandboxed ? broker.pipeTarget?.() ?? null : null;
		if (sandboxed && !brokerPipeTarget) throw new Error("the sandboxed broker gave no pipe to reach it");
		executor = sandboxed ? new PodaSandboxPiExecutor({
			missionId,
			workspacePath: workspace,
			missionDir,
			brokerPipeTarget: brokerPipeTarget!,
			workerToken,
			upstreamMode,
			modelAlias: spec.executor.model,
			tools: spec.executor.tools,
			maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
			reasoningProfile: resolvedReasoningProfile,
			piPackageDir: spec.executor.piPackageDir,
			expectedPiVersion: spec.executor.piVersion ?? "1.10.0",
			memoryDir: memoryArm,
			dependencyDir: spec.executor.dependencySourceDir ? sandboxDependencies : null,
			maxWallClockMs: spec.executor.maxWallClockMs,
			remainingNativeActivityEvents,
			abortSignal: abortController.signal,
			onToolEvent,
			onSessionEvent: (event) => emit("session", event),
		}) : new PodaDockerPiExecutor({
			missionId,
			workspacePath: workspace,
			missionDir,
			brokerBaseUrl: "http://broker:8787/provider/v1",
			brokerNetwork: broker.networkName,
			workerToken,
			upstreamMode,
			modelAlias: spec.executor.model,
			tools: spec.executor.tools,
			maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
			reasoningProfile: resolvedReasoningProfile,
			piPackageDir: spec.executor.piPackageDir,
			expectedPiVersion: spec.executor.piVersion ?? "1.10.0",
			imageTag: spec.executor.imageTag,
			memoryMount: memoryArm ? { source: memoryArm, target: "/memory" } : null,
			dependencyMount: spec.executor.dependencySourceDir
				? { source: spec.executor.dependencySourceDir, target: "/workspace/node_modules" }
				: null,
			maxWallClockMs: spec.executor.maxWallClockMs,
			remainingNativeActivityEvents,
			abortSignal: abortController.signal,
			docker,
			onToolEvent,
			onSessionEvent: (event) => emit("session", event),
		});
		emit("pi_package_verified", {
			version: executor.cliVersion,
			fileCount: executor.piPackageEvidence?.fileCount ?? null,
			packageBytes: executor.piPackageEvidence?.packageBytes ?? null,
			mount: sandboxed ? spec.executor.piPackageDir : "/opt/pi",
			readOnly: true,
			hostHomeMounted: false,
		});

		verifierAdapter = new PodaTwoPhaseVerificationAdapter({
			missionId,
			missionDir,
			workspacePath: workspace,
			baselineWorkspacePath: baselineWorkspace,
			totalTurns: spec.turns.length,
			verifyEveryTurn: spec.supervisedCycle?.enabled === true,
			criteria: spec.verification.criteria,
			candidateExecutor: spec.verification.candidateExecutor,
			evaluator: spec.verification.evaluator,
			protectedArtifacts: spec.verification.protectedArtifacts,
			dependencySourceDir: spec.verification.dependencySourceDir,
			docker,
			isolation: isolationRuntime,
			abortSignal: abortController.signal,
			...(adaptive
				? {
						workUnitState: async (technicalPass: boolean) => {
							const current = dispatchedUnitIndex < plannedTurns ? dispatchedUnitIndex : null;
							// After a technical pass every unit counts, so they are checked in one container.
							const wanted = technicalPass || current === null ? workUnits.map((_unit, index) => index) : [current];
							const stale = wanted.filter(
								(index) =>
									workUnits[index]!.status !== "no_behaviour_criteria" &&
									workUnits[index]!.checkedAtDispatch !== turnsDispatched,
							);
							if (stale.length > 0) await verifyWorkUnits(stale);
							return podaDispatchedUnitState(workUnits, current);
						},
					}
				: {}),
		});
		const authority = createDefaultControlPlaneAuthority({
			projectId: `poda-v01-${safeName(missionId)}`,
			floorDataClass: spec.missionContract.dataClass,
			maxAllowedIntent: "write",
			policy: {
				...DEFAULT_ADVISOR_POLICY,
				requireZdrForPrivate: false,
				mandatoryControls: ["independent_verifier"],
			},
			autoEscalateDataFloorFromQuery: false,
		});
		const recordingExecutor: PodaExecutorAdapter = {
			adapterId: executor.adapterId,
			harness: executor.harness,
			cliVersion: executor.cliVersion,
			dryRunSafe: executor.dryRunSafe,
			canApproveSecurity: false,
			execute: async (plan) => {
				const response = await executor!.execute(plan);
				recordedResponses.push(response);
				return response;
			},
		};
		controller = new PodaController({
			conversationId: `v01-${missionId}`,
			projectId: `poda-v01-${safeName(missionId)}`,
			workspacePath: workspace,
			stateRootDir: join(missionDir, "state"),
			dryRun: false,
			authority,
			verifier: verifierAdapter,
			executors: { pi: recordingExecutor },
			semanticMemory: {
				providerId: "poda-mission-local-memory",
				injectedIntoExecutors: false,
				search: async () => [],
				recordNote: async (params) => {
					if (!memoryRecorded) {
						memoryRecorded = true;
						appendFileSyncSafe(
							join(missionDir, "memory", "controller-memory.jsonl"),
							`${JSON.stringify({ at: now(), ...params })}\n`,
						);
						emit("controller_memory_write", {
							controllerOwned: true,
							missionId,
							conversationId: params.conversationId,
							summaryBytes: Buffer.byteLength(params.summary),
						});
					}
				},
			},
		});

		const buildMissionCheckpoint = (params: {
			readonly turn: number;
			readonly unitIndex: number;
			readonly workUnitId: string;
			readonly mandatoryInstructions: readonly string[];
		}): PodaContinuityCheckpoint => {
			const { turn, unitIndex, workUnitId, mandatoryInstructions } = params;
			const currentSnapshot = snapshotWorkspaceFiles(workspace);
			const fileStates = buildContinuityFileStates(
				currentSnapshot,
				baselineFileSnapshot,
			);
			const completedWork = supervisedAttempts
				.filter(
					(attempt) =>
						attempt.changedFilesCount > 0 ||
						attempt.mutatingToolSuccesses > 0 ||
						attempt.functionalSuccess,
				)
				.slice(-8)
				.map(
					(attempt) =>
						`Attempt ${attempt.attempt}: changedFiles=${attempt.changedFilesCount} mutatingToolSuccesses=${attempt.mutatingToolSuccesses} verifiedPass=${String(attempt.verifiedPass)} verifiableProgress=${String(attempt.verifiableProgress)}`,
				);
			const pendingWork = spec.turns
				.slice(Math.min(unitIndex, spec.turns.length))
				.map(
					(entry, offset) =>
						`${entry.workUnitId?.trim() || `work-unit-${Math.min(unitIndex, spec.turns.length) + offset + 1}`}: ${entry.responsibility?.trim() || "pending"}`,
				);
			if (unitIndex >= spec.turns.length) {
				pendingWork.unshift(
					`corrective attempt ${turn}: ${lastSupervisedFeedback.slice(0, 3).join("; ") || "pending defects"}`,
				);
			}
			const verifiedDecisions = supervisedAttempts
				.filter((attempt) => attempt.functionalSuccess)
				.map(
					(attempt) =>
						`Attempt ${attempt.attempt} independent verification passed (verificationExecuted=${String(attempt.verificationExecuted)})`,
				);
			const unitHere = workUnits[unitIndex];
			const pendingDefects =
				unitHere?.status === "unsatisfied" && unitHere.failures.length > 0
					? // The defects of the unit, not the generic verdict of the whole step.
						sanitizePodaDefectFeedback(unitHere.failures, supervisedFeedbackChars).map((line) => line.slice(2))
					: lastSupervisedFeedback.length > 0
					? lastSupervisedFeedback.slice(0, 20)
					: (verificationResults.at(-1)?.notes ?? [])
							.filter((note) => note !== "two_phase_verdict_pass")
							.slice(0, 20);
			const evidenceRefs = [
				"journal:journal.jsonl",
				"ledger:ledger.json",
				`mission-contract:${sha256(spec.missionContract)}`,
				...(verificationResults.at(-1)?.evidenceRefs ?? []),
			];
			return buildPodaContinuityCheckpoint({
				missionId,
				workUnitId,
				objective: spec.missionContract.objective,
				completedWork,
				pendingWork,
				fileStates,
				verifiedDecisions,
				pendingDefects,
				mandatoryInstructions,
				evidenceRefs,
				engramRecovery: MISSION_ENGRAM_RECOVERY,
				createdAt: now(),
			});
		};
		const mandatoryInstructions =
			spec.contextAdministration?.mandatoryInstructions &&
			spec.contextAdministration.mandatoryInstructions.length > 0
				? spec.contextAdministration.mandatoryInstructions
				: defaultContextMandatoryInstructions(spec);
		/** Units whose behaviour criteria are not met right now. */
		const unmetWorkUnits = async (): Promise<typeof workUnits> => {
			const stale = workUnits.flatMap((unit, index) =>
				unit.status !== "no_behaviour_criteria" && unit.checkedAtDispatch !== turnsDispatched
					? [index]
					: [],
			);
			if (stale.length > 0) await verifyWorkUnits(stale);
			return workUnits.filter(
				(unit) => unit.status === "unsatisfied" || unit.status === "check_unavailable",
			);
		};
		/** Moves past units that are already done. Returns false when the mission must stop. */
		const skipSatisfiedWorkUnits = async (): Promise<boolean> => {
			while (unitPointer < plannedTurns) {
				const unit = workUnits[unitPointer]!;
				if (unit.status === "no_behaviour_criteria") return true;
				if (unit.checkedAtDispatch !== turnsDispatched) await verifyWorkUnits([unitPointer]);
				emit("work_unit_checked", {
					workUnitId: unit.workUnitId,
					status: unit.status,
					failures: unit.failures,
					beforeDispatch: unit.dispatches === 0,
					finalAcceptance: false,
				});
				if (abortController.signal.aborted) {
					supervisedStopReason = "cancelled";
					return false;
				}
				if (unit.status === "check_unavailable") {
					supervisedStopReason = "work_unit_check_unavailable";
					reasons.push(`work unit ${unit.workUnitId} could not be checked: ${unit.failures.join("; ")}`);
					return false;
				}
				if (unit.status !== "satisfied") return true;
				if (unit.dispatches === 0) {
					unit.skippedWithoutInference = true;
					emit("work_unit_skipped", {
						workUnitId: unit.workUnitId,
						reason: "already_satisfied_before_dispatch",
						inferenceUsed: false,
						finalAcceptance: false,
					});
				}
				unitPointer += 1;
			}
			return true;
		};

		for (let index = 0; index < supervisedMaxAttempts; index += 1) {
			if (abortController.signal.aborted) {
				if (supervised) supervisedStopReason = "cancelled";
				break;
			}
			if (adaptive) {
				if (!(await skipSatisfiedWorkUnits())) break;
				if (unitPointer >= plannedTurns && turnsDispatched === 0) {
					// Every unit was already done: only the independent verdict is missing.
					const verification = await verifierAdapter.verify({
						taskId: missionId,
						routeClass: "R0_NO_INFERENCE",
						changedFiles: [],
						summary: "",
						dryRun: false,
					});
					emit("verification_without_inference", {
						verifiedPass: verification.verifiedPass,
						defectsCount: verification.defectsCount,
						notes: verification.notes,
					});
					if (verification.verifiedPass === true) {
						completedWithoutInference = true;
						supervisedEarlyFinished = true;
						supervisedStopReason = "criteria_satisfied";
						break;
					}
					lastSupervisedFeedback = sanitizePodaDefectFeedback(
						verification.notes ?? [],
						supervisedFeedbackChars,
					);
				}
			}
			// Index of the planned unit; at or past the end the turn is corrective.
			const unitIndex = adaptive ? unitPointer : index;
			const preTurnBudgetReasons = evaluatePodaPreTurnBudgetGuard(
				ledger.usage,
				spec.missionContract.budget,
			);
			emit("budget_guard", {
				turn: index + 1,
				allowed: preTurnBudgetReasons.length === 0,
				reasons: preTurnBudgetReasons,
				usage: ledger.usage,
			});
			if (preTurnBudgetReasons.length > 0) {
				reasons.push(...preTurnBudgetReasons);
				if (supervised) supervisedStopReason = "budget_or_limit_guard";
				break;
			}
			if (liveContext) {
				const probe = async () => ({
					quota: await options.quotaReader!(),
					gate: await options.liveBillingGate!(),
				});
				try {
					const before = await liveContext.billing.beforeTurn(index + 1, probe);
					emit("billing_before_turn", {
						turn: index + 1,
						ok: before.ok,
						remaining5hPct: before.snapshot.remaining5hPct,
						remainingWeeklyPct: before.snapshot.remainingWeeklyPct,
						reasons: before.reasons,
					});
					if (!before.ok) {
						reasons.push(...before.reasons);
						if (supervised) supervisedStopReason = "billing_gate";
						abort("billing_gate");
						break;
					}
				} catch (err) {
					reasons.push(`fresh quota/billing probe failed before turn: ${err instanceof Error ? err.message : String(err)}`);
					if (supervised) supervisedStopReason = "billing_probe_failed";
					abort("billing_probe_failed");
					break;
				}
			}
			const turn = index + 1;
			const activeTurnSpec =
				unitIndex < spec.turns.length ? spec.turns[unitIndex] : spec.turns.at(-1) ?? null;
			const turnKind: "planned" | "corrective" = unitIndex < spec.turns.length ? "planned" : "corrective";
			const dispatchUnit = adaptive && unitIndex < plannedTurns ? workUnits[unitIndex]! : null;
			const unitFile = dispatchUnit ? (moduleChecksOf(activeTurnSpec)[0]?.path ?? null) : null;
			const unitFileText = readUnitFile(workspace, unitFile);
			/** What is still missing, from the unit check: it selects the output floor, the prompt and the context. */
			const operation =
				dispatchUnit && unitFile && dispatchUnit.status !== "no_behaviour_criteria"
					? classifyPodaPendingOperation({
							satisfied: dispatchUnit.status === "satisfied",
							fileExists: unitFileText !== null,
							failures: dispatchUnit.failures,
							missingBytes: activeTurnSpec?.repair
								? activeTurnSpec.repair.expectedFileBytes - Buffer.byteLength(unitFileText ?? "", "utf8")
								: null,
						})
					: null;
			const repair = podaRepairsFile(operation) ? (activeTurnSpec?.repair ?? null) : null;
			let retry: {
				readonly decision: PodaRetryDecision;
				readonly defect: ReturnType<typeof describePodaDefect>;
				readonly lines: readonly string[];
				readonly key: string;
				readonly earlierRetries: number;
			} | null = null;
			if (
				spec.retryDecider &&
				dispatchUnit?.status === "unsatisfied" &&
				dispatchUnit.dispatches > dispatchUnit.pauses &&
				recoveringFromPause === null
			) {
				const defect = describePodaDefect(dispatchUnit.failures);
				const lines = podaRetryDefectLines(
					dispatchUnit.failures,
					moduleChecksOf(activeTurnSpec).flatMap((check) => check.cases.map((entry) => entry.id)),
				);
				const key = `${dispatchUnit.workUnitId}|${defect.signatureSha256}`;
				const earlierRetries = retries.filter((entry) => entry.workUnitId === dispatchUnit.workUnitId).length;
				let entries: ReturnType<typeof readPodaRetryLedger> = [];
				try {
					entries = readPodaRetryLedger(spec.retryDecider.ledgerPath);
				} catch (err) {
					// The work already done is worth more than the memory: it goes on as if it had learned nothing.
					emit("retry_ledger_unavailable", { turn, reason: err instanceof Error ? err.message : String(err) });
				}
				const decision = decidePodaRetry({
					entries,
					model: retryModel,
					source: retrySource,
					defectKind: defect.kind,
					earlierRetries,
					available: [...lines.keys()],
					tried: triedRetries.get(key) ?? [],
				});
				if (decision === null) {
					supervisedStopReason = "retry_options_exhausted";
					reasons.push(
						`work unit ${dispatchUnit.workUnitId} keeps the same defect after every retry option: ${dispatchUnit.failures.slice(0, 5).join("; ")}`,
					);
					emit("supervised_cycle_stop", { attempt: turn, reason: supervisedStopReason, earlyFinished: false });
					break;
				}
				retry = { decision, defect, lines: lines.get(decision.option)!, key, earlierRetries };
				// Nothing of the earlier session counts for a new one.
				lastAccountingBodyBytes = null;
				retainedAnchor = null;
				lastObservedCachedTokens = null;
				lastContextObservation = derivePodaContextUsageObservation({ latestUsage: null });
			}
			const toldFailures = retry?.lines ?? dispatchUnit?.failures ?? [];
			let turnPrompt: string;
			if (!supervised) {
				turnPrompt = spec.turns[Math.min(index, spec.turns.length - 1)].prompt;
			} else if (unitIndex < spec.turns.length) {
				turnPrompt = repair ? repair.prompt : spec.turns[unitIndex].prompt;
				if (!repair && spec.turns[unitIndex].repair) {
					turnPrompt += unitFileText === null
						? `\n\nController note: ${unitFile} does not exist yet. Create it and do not read it.`
						: `\n\nController note: ${unitFile} already exists and is not finished. Complete it with edit calls instead of writing it again.`;
				}
				if (dispatchUnit && (repair || dispatchUnit.dispatches > 0)) {
					turnPrompt += buildWorkUnitContinuationNote({
						failures: describePodaDefects(toldFailures, unitFileText ?? ""),
						// A new session did not make the edit that was refused.
						refusedEdits: (!retry && unitFile && refusedEdits.get(unitFile)) || [],
						paused: recoveringFromPause !== null,
						maxChars: supervisedFeedbackChars,
					});
				}
				// The continuation note already carries the criteria of this unit, and a repair
				// is not told about the files of other units.
				// A retry is told only what its option says, so that its result can be attributed to it.
				const feedback = repair || retry ? [] : lastSupervisedFeedback.filter((line) => !turnPrompt.includes(line));
				if (feedback.length > 0) {
					turnPrompt += `\n\nSanitized controller verification feedback:\n${feedback.join("\n")}`;
				}
			} else {
				if (lastSupervisedFeedback.length === 0) {
					supervisedStopReason = "no_actionable_defects";
					break;
				}
				const correctivePrompt = buildPodaCorrectivePrompt(
					lastSupervisedFeedback,
					spec.supervisedCycle?.correctivePromptTemplate,
				);
				const correctivePromptSha256 = sha256(correctivePrompt);
				if (
					supervisedTracker?.isDuplicateCorrectivePrompt(
						correctivePromptSha256,
						supervisedConfigFingerprintSha256,
					) === true
				) {
					supervisedStopReason = "duplicate_corrective_prompt";
					emit("supervised_cycle_stagnation", {
						attempt: index + 1,
						reason: supervisedStopReason,
						repeatedPromptSha256: correctivePromptSha256,
						configFingerprintSha256: supervisedConfigFingerprintSha256,
						defectSignatureSha256: lastSupervisedAssessment?.defectSignatureSha256 ?? null,
						workspaceStateSha256: lastSupervisedAssessment?.workspaceStateSha256 ?? null,
					});
					emit("supervised_cycle_stop", {
						attempt: index + 1,
						reason: supervisedStopReason,
						earlyFinished: false,
						repeatedPromptSha256: correctivePromptSha256,
					});
					break;
				}
				supervisedTracker?.recordCorrectivePrompt(
					correctivePromptSha256,
					supervisedConfigFingerprintSha256,
				);
				turnPrompt = correctivePrompt;
				supervisedCorrections += 1;
				emit("corrective_turn_generated", {
					turn,
					correctionNumber: supervisedCorrections,
					feedbackCount: lastSupervisedFeedback.length,
				});
			}
			let pendingContinuityHandoff: PodaContinuityCheckpoint | null = null;
			let pendingContinuityMandatoryInstructions: readonly string[] = [];
			let continuityHandoffFailed = false;
			const policy =
				(operation === "localized_edit" || operation === "correction"
					? preventivePolicies?.get(podaWorkUnitPolicyId(unitIndex, operation))
					: undefined) ??
				preventivePolicies?.get(
					unitIndex < plannedTurns ? podaWorkUnitPolicyId(unitIndex) : PODA_CORRECTIVE_POLICY_ID,
				) ??
				null;
			if (contextAdministrationEnabled) {
				const turnSpec = activeTurnSpec;
				const workUnitId = turnSpec?.workUnitId?.trim() || `attempt-${turn}`;
				const criterionRef = turnSpec?.criterionRef ?? null;
				const minimumOutputTokens =
					spec.contextAdministration?.minimumOutputTokensByTurn?.[unitIndex] ??
					turnSpec?.minimumOutputTokens ??
					spec.contextAdministration?.defaultMinimumOutputTokens ??
					1;
				/** One floor for the administration, the strategy and the policy that the broker applies. */
				const usefulOutputTokens = Math.max(
					minimumOutputTokens,
					// The broker compares with what Pi asks for, which is never more than this.
					Math.min(policy?.minimumUsefulOutputTokens.value ?? 0, resolvedMaxOutputTokensPerRequest),
				);
				const checkpoint = buildMissionCheckpoint({
					turn,
					unitIndex,
					workUnitId,
					mandatoryInstructions,
				});
				// A fresh session gets what the unit needs, read again from the workspace by the controller.
				const contextRanges = !dispatchUnit
					? undefined
					: repair
						? repairContextRanges(workspace, unitFile!, repair, toldFailures)
						: spec.turns[unitIndex]!.workingContext;
				const unitContext = readPodaWorkingContext(workspace, contextRanges ?? []);
				const workspaceNote = dispatchUnit && unitFile && activeTurnSpec?.repair ? describeWorkspaceForUnit(spec, workspace, unitFile) : null;
				const promptBeforeNote = turnPrompt;
				if (workspaceNote) turnPrompt += workspaceNote(null);
				const freshBaseBytes = podaFirstRequestBytes([turnPrompt, checkpoint.renderedContext]);
				const recovery = fitPodaRecoveredContext(
					unitContext,
					(policy?.bodyWatermarkBytes.value ?? Number.POSITIVE_INFINITY) - freshBaseBytes,
				);
				const recoveredContext = renderPodaRecoveredContext(recovery.included, recovery.omitted);
				const freshRequestBytes = podaFirstRequestBytes([turnPrompt, checkpoint.renderedContext, recoveredContext]);
				/** A repair starts with its file and defects even when the mission has no session to recover. */
				const contextInFirstPrompt = repair !== null && (turnsDispatched === 0 || retry !== null) ? recoveredContext : "";
				const retainedRequestBytes =
					lastAccountingBodyBytes !== null
						? lastAccountingBodyBytes + podaJsonBytes(turnPrompt)
						: podaFirstRequestBytes([turnPrompt, contextInFirstPrompt]);
				/** Context of this unit that the retained session would still have to read before it can write. */
				const unreadContextBytes =
					lastAccountingBodyBytes === null || policy === null
						? 0
						: estimatePodaContextBodyBytes(0, {
								excerpts: unitContext.excerpts.filter(
									(excerpt) =>
										!sessionExcerpts.has(podaExcerptKey(excerpt)) &&
										!sessionChanges.has(excerpt.path) &&
										!sessionReads.covers(excerpt),
								),
								unavailable: [],
							}) - PODA_REQUEST_BASE_BYTES;
				const brokerStatusBefore = broker?.readStatus() ?? null;
				const budgetState = {
					maxGrossTokens: spec.missionContract.budget.maxGrossTokens,
					maxNewTokens: spec.missionContract.budget.maxNewTokens,
					settledGrossTokens: ledger.usage.grossTokens,
					settledNewTokens: ledger.usage.newTokens,
					pendingReservedGrossTokens: brokerStatusBefore?.budget?.reservedGross ?? 0,
					pendingReservedNewTokens: brokerStatusBefore?.budget?.reservedNewTokens ?? 0,
					maxTurns: spec.missionContract.budget.maxTurns,
					turnsUsed: ledger.usage.turnsStarted,
					maxProcesses: spec.missionContract.budget.maxGenerativeProcesses,
					processesUsed: ledger.usage.generativeProcesses,
				};
				const administer = (plannedRequestBytes: number) => evaluatePodaContextAdministration({
					decisionPoint: "before_dispatch",
					workUnit: {
						id: workUnitId,
						criterionRef,
						description: turnSpec?.responsibility ?? null,
						minimumOutputTokens,
						mandatoryInstructions,
					},
					contextObservation: lastContextObservation,
					configuredContextWindowTokens:
						lastContextObservation.configuredContextWindowTokens,
					plannedRequestBytes,
					plannedRequestBytesSource:
						lastAccountingBodyBytes !== null
							? "previous_broker_body_bytes_plus_prompt_bytes"
							: "prompt_bytes_plus_base_overhead_estimate",
					budget: budgetState,
					mandatoryInstructions,
					reducedContextCandidate: {
						kind: "selective_checkpoint_transition",
						plannedRequestBytes: freshRequestBytes,
						renderedContext: checkpoint.renderedContext,
						checkpoint,
						minimumOutputTokens,
					},
					engramRecovery: MISSION_ENGRAM_RECOVERY,
					preventive: policy
						? {
								bodyWatermarkBytes: policy.bodyWatermarkBytes.value,
								minimumUsefulOutputTokens: usefulOutputTokens,
								requireFreshSession: recoveringFromPause?.forceFreshSession === true,
							}
						: null,
					retainedAnchor,
					cache: {
						observedCachedTokens: lastObservedCachedTokens,
						modelProfile:
							spec.contextAdministration?.modelProfile ??
							`commandcode/${spec.executor.model}`,
						currentPricing: spec.contextAdministration?.pricing ?? null,
					},
				});
				// The retained session also has to fit what it still has to read. Without a
				// smaller alternative, that prediction alone does not stop the mission.
				const predicted = administer(retainedRequestBytes + unreadContextBytes);
				const decision =
					predicted.action === "stop" && unreadContextBytes > 0 ? administer(retainedRequestBytes) : predicted;
				contextAdminDecisions.push(decision);
				emit("context_admin_decision", {
					turn,
					operation,
					usefulOutputTokens,
					retainedRequestBytes,
					unreadContextBytes,
					freshRequestBytes,
					predictedStopIgnored: decision !== predicted,
					action: decision.action,
					contractAction: decision.contractAction,
					executableNow: decision.executableNow,
					technical: decision.technical,
					economic: decision.economic,
					cacheEconomics: decision.cacheEconomics,
					cacheLossPotentialTokens: decision.cacheLossPotentialTokens,
					reducedContext: decision.reducedContext,
					engramRecovery: decision.engramRecovery,
					reasons: decision.reasons,
					piLimitation: decision.piIntegration.limitation,
				});
				if (workspaceNote) {
					const roomBytes = podaSessionRoomBytes({
						nextRequestBytes: decision.action === "reduce_context" ? freshRequestBytes : retainedRequestBytes,
						watermarkBytes: policy?.bodyWatermarkBytes.value ?? null,
						remainingTokens: Math.min(
							budgetState.maxNewTokens - budgetState.settledNewTokens,
							budgetState.maxGrossTokens - budgetState.settledGrossTokens,
						),
						minimumUsefulOutputTokens: usefulOutputTokens,
						anchoring,
					});
					turnPrompt = promptBeforeNote + workspaceNote(roomBytes);
				}
				const deliverContext = (evidencePath: string | null, checkpointId: string | null): void => {
					deliveredExcerpts = new Set(recovery.included.excerpts.map(podaExcerptKey));
					if (!recoveredContext) return;
					turnPrompt += recoveredContext;
					const evidence = {
						schemaVersion: 1,
						checkpointId,
						workUnitId,
						operation,
						readBy: "controller",
						readAt: now(),
						permission: "working context declared for this unit in the authorized mission",
						dataClass: spec.missionContract.dataClass,
						excerpts: recovery.included.excerpts.map(({ text: _text, ...excerpt }) => ({
							...excerpt,
							alreadyReadInThisMission: readTracker.covers(excerpt),
						})),
						notIncluded: [
							...recovery.omitted.map(({ text: _text, ...excerpt }) => ({ ...excerpt, reason: "it does not fit the watermark" })),
							...recovery.included.unavailable,
						],
					};
					if (evidencePath) writeJson(evidencePath, evidence);
					emit("recovered_context", { turn, ...evidence });
				};
				if (decision.action === "continue_session" && contextInFirstPrompt) deliverContext(null, null);
				if (decision.action === "stop") {
					reasons.push(
						...decision.reasons.map((reason) => `context administration: ${reason}`),
					);
					if (decision.reducedContext?.missingMandatoryInstructions.length) {
						reasons.push(
							`context administration mandatory instructions lost: ${decision.reducedContext.missingMandatoryInstructions.join(" | ")}`,
						);
					}
					if (supervised) {
						supervisedStopReason = recoveringFromPause
							? "preventive_pause_no_viable_alternative"
							: "context_administration_stop";
					}
					emit("context_admin_stop", {
						turn,
						action: decision.action,
						reasons: decision.reasons,
					});
					break;
				}
				if (decision.action === "reduce_context" && decision.reducedContext?.accepted) {
					if (recoveringFromPause && preventive) {
						const lastPause = pauses.at(-1)!;
						const evaluation = evaluatePodaPauseStrategy({
							pausedBodyBytes: lastPause.request.bodyBytes,
							watermarkBytes: policy?.bodyWatermarkBytes.value ?? null,
							minimumUsefulOutputTokens: usefulOutputTokens,
							pendingUnitOutputTokens: Math.max(minimumOutputTokens, preventive.mission.minimumUsefulOutputTokens ?? 0),
							remainingNewTokens: budgetState.maxNewTokens - budgetState.settledNewTokens,
							remainingGrossTokens: budgetState.maxGrossTokens - budgetState.settledGrossTokens,
							firstRequestBytes: freshRequestBytes,
							anchoring,
							pendingContextBytes: contextRanges
								? recovery.omitted.reduce((sum, excerpt) => sum + podaJsonBytes(excerpt.text) + PODA_READ_CALL_BYTES, 0)
								: null,
							recoveredBytes: recovery.included.excerpts
								.filter((excerpt) => !deliveredExcerpts.has(podaExcerptKey(excerpt)))
								.reduce((sum, excerpt) => sum + excerpt.bytes, 0),
							pendingUnitBodyBytes: spec.turns.slice(unitIndex + 1).flatMap((entry, offset) =>
								workUnits[unitIndex + 1 + offset]!.status === "satisfied" || !entry.workingContext
									? []
									: [
											estimatePodaContextBodyBytes(
												podaJsonBytes(entry.prompt),
												readPodaWorkingContext(workspace, entry.workingContext),
											),
										],
							),
						});
						const record: PodaPauseStrategyRecord = {
							turn,
							workUnitId,
							operation,
							minimumUsefulOutputTokens: usefulOutputTokens,
							previousReads: lastReadProgress,
							...evaluation,
						};
						strategyEvaluations.push(record);
						emit("preventive_pause_strategy", { ...record });
						// Another unit has its own context; only a repeated attempt can repeat the pause.
						if (recoveringFromPause.action === "retry_work_unit" && !evaluation.proceed) {
							supervisedStopReason = "preventive_pause_same_strategy";
							reasons.push(
								...evaluation.reasons.map((reason) => `preventive pause: a new session would be paused again: ${reason}`),
							);
							break;
						}
						if (freshSessionsAfterPause >= preventive.limits.maxFreshSessionsPerMission) {
							supervisedStopReason = "preventive_pause_limit_reached";
							reasons.push(
								`preventive pause: fresh sessions after a pause reached the limit ${preventive.limits.maxFreshSessionsPerMission}`,
							);
							break;
						}
						freshSessionsAfterPause += 1;
					}
					continuityCheckpointCounter += 1;
					const file = savePodaContinuityCheckpoint({
						missionDir,
						checkpoint,
					});
					const metadata = {
						checkpointId: checkpoint.checkpointId,
						workUnitId: checkpoint.workUnitId,
						artifactSha256: checkpoint.artifactSha256,
						file,
						controllerOwnedWrite: true as const,
						memorySource: checkpoint.memoryProvenance.source,
						limitation: checkpoint.memoryProvenance.limitation,
						mandatoryInstructionsRetained: true,
					};
					continuityCheckpoints.push(metadata);
					pendingContinuityHandoff = checkpoint;
					pendingContinuityMandatoryInstructions = mandatoryInstructions;
					deliverContext(file.replace(/\.json$/, "-context.json"), checkpoint.checkpointId);
					emit("context_admin_checkpoint_saved", {
						turn,
						checkpointId: checkpoint.checkpointId,
						workUnitId: checkpoint.workUnitId,
						artifactSha256: checkpoint.artifactSha256,
						file,
						controllerOwnedWrite: true,
						memorySource: checkpoint.memoryProvenance.source,
						limitation: checkpoint.memoryProvenance.limitation,
						mandatoryInstructionsRetained: true,
						continuityCheckpointSequence: continuityCheckpointCounter,
					});
				}
			}
			if (policy) {
				try {
					const epoch = await broker.releasePreventivePolicy(policy.policyId);
					emit("preventive_policy_released", { turn, epoch, policy });
				} catch (err) {
					supervisedStopReason = "preventive_policy_unconfirmed";
					reasons.push(err instanceof Error ? err.message : String(err));
					break;
				}
			}
			recoveringFromPause = null;
			emit("turn_started", {
				turn,
				promptBytes: Buffer.byteLength(turnPrompt),
				kind: turnKind,
				workUnitId: activeTurnSpec?.workUnitId ?? null,
			});
			if (supervised) {
				emit("supervised_cycle_attempt", {
					attempt: turn,
					kind: turnKind,
					promptSha256: sha256(turnPrompt),
					feedbackCount: lastSupervisedFeedback.length,
				});
			}
			const turnAccountingStartIndex = broker?.readAccounting().length ?? 0;
			const usageBeforeTurn = { gross: ledger.usage.grossTokens, fresh: ledger.usage.newTokens };
			let retryRecord: PodaRetryRecord | null = null;
			if (retry && dispatchUnit) {
				const { decision, defect, lines, earlierRetries } = retry;
				const decisionId = newPodaRetryDecisionId();
				const { workUnitId } = dispatchUnit;
				const short = (texts: readonly string[]): string[] => texts.slice(0, 20).map((text) => text.slice(0, 400));
				retryRecord = {
					...decision,
					decisionId,
					turn,
					workUnitId,
					defectKind: defect.kind,
					result: "inconclusive",
					saved: saveRetry({
						kind: "decision",
						decisionId,
						at: now(),
						missionId,
						workUnitId,
						turn,
						model: retryModel,
						source: retrySource,
						defect: { ...defect, failures: short(dispatchUnit.failures) },
						earlierRetries,
						option: decision.option,
						basis: decision.basis,
						successProbability: decision.successProbability,
						delivered: {
							promptSha256: sha256(turnPrompt),
							promptBytes: Buffer.byteLength(turnPrompt, "utf8"),
							defectLines: short(lines),
						},
					}),
				};
				retries.push(retryRecord);
				triedRetries.set(retry.key, [...(triedRetries.get(retry.key) ?? []), decision.option]);
				emit("retry_decided", { ...retryRecord });
			}
			turnsDispatched += 1;
			dispatchedUnitIndex = unitIndex;
			if (adaptive && unitIndex < plannedTurns) workUnits[unitIndex]!.dispatches += 1;
			const candidate = buildCandidate(spec);
			let result: PodaConversationTurn;
			try {
				result = await controller.handleTurn({
					taskId: missionId,
					prompt: turnPrompt,
					taskClass: "small_edit",
					requiresWrite: true,
					divisible: false,
					canResolveWithDirectTool: false,
					requestedDataClass: spec.missionContract.dataClass,
					candidates: [candidate],
					zeroOptionalComponents: true,
					expectedTurns: supervisedMaxAttempts,
					...(pendingContinuityHandoff
						? {
								forceFreshSession: true,
								forceFreshSessionReason:
									"controller context administration selected selective checkpoint fresh-session transition",
								...continuityCheckpointToControllerHandoffInputs(
									pendingContinuityHandoff,
								),
							}
						: retry
							? {
									forceFreshSession: true,
									forceFreshSessionReason: `retry decider selected ${retry.decision.option}`,
									// Without this the controller adds a summary of the earlier session to the prompt.
									handoffPolicy: { allowTransferOnSwitch: false },
								}
							: {}),
				});
			} catch (err) {
				reasons.push(`turn ${turn} controller error: ${err instanceof Error ? err.message : String(err)}`);
				if (supervised) supervisedStopReason = "controller_error";
				break;
			}
			turnResults.push(result);
			const checkedUnitIndex = Math.min(unitIndex, plannedTurns - 1);
			const partialCriteriaResults = adaptive
				? [
						...(workUnits[checkedUnitIndex]!.checkedAtDispatch === turnsDispatched
							? workUnitResults[checkedUnitIndex]!
							: (await verifyWorkUnits([checkedUnitIndex]))[0]!),
					]
				: evaluatePodaPartialCriteria({
						criteria: activeTurnSpec?.partialCriteria ?? null,
						workspacePath: workspace,
					});
			turnPartialCriteria.push(partialCriteriaResults);
			if (partialCriteriaResults.length > 0) {
				emit("partial_criteria_verified", {
					turn,
					workUnitId: activeTurnSpec?.workUnitId ?? null,
					criterionRef: activeTurnSpec?.criterionRef ?? null,
					results: partialCriteriaResults,
					finalAcceptance: false,
				});
			}
			if (pendingContinuityHandoff) {
				const handoff = result.route.crossExecutorHandoff ?? null;
				const handoffBlock = handoff?.compactPromptBlock ?? "";
				const missingInHandoff = pendingContinuityMandatoryInstructions.filter(
					(instruction) => !handoffBlock.includes(instruction),
				);
				const metadataIndex = continuityCheckpoints.length - 1;
				if (metadataIndex >= 0) {
					continuityCheckpoints[metadataIndex] = {
						...continuityCheckpoints[metadataIndex]!,
						handoffArtifactSha256: handoff?.artifactSha256 ?? null,
						handoffCoverageComplete: handoff?.coverage.complete ?? null,
						mandatoryInstructionsRetainedInHandoff:
							handoff !== null && missingInHandoff.length === 0,
					};
				}
				emit("context_admin_handoff_validation", {
					turn,
					checkpointId: pendingContinuityHandoff.checkpointId,
					handoffArtifactSha256: handoff?.artifactSha256 ?? null,
					handoffCoverageComplete: handoff?.coverage.complete ?? null,
					mandatoryInstructionsRetained: handoff !== null && missingInHandoff.length === 0,
					missingMandatoryInstructions: missingInHandoff,
					reusedSessionId: result.route.reusedSessionId,
					sessionContinuityOutcome: result.route.sessionContinuityOutcome ?? null,
				});
				if (!handoff || missingInHandoff.length > 0) {
					reasons.push(
						`context administration continuity handoff did not preserve mandatory instructions: ${missingInHandoff.join(" | ") || "crossExecutorHandoff missing"}`,
					);
					if (supervised) supervisedStopReason = "context_administration_handoff_invalid";
					continuityHandoffFailed = true;
				}
			}
			const newEvidence = executor.turnEvidence.slice(turnEvidence.length);
			turnEvidence.push(...newEvidence);
			controlDecisions.push({
				turn,
				route: result.route.recommendedRoute,
				mechanism: result.route.recommendedMechanism,
				reusedSessionId: result.route.reusedSessionId,
				violations: result.route.violations.map((v) => v.code),
			});
			verificationResults.push(result.verification ?? null);
			const executorResponse = recordedResponses[index] ?? null;
			const settledStatus = broker ? await broker.settle() : null;
			const turnAccounting = broker
				? broker.readAccounting().slice(turnAccountingStartIndex)
				: [];
			const lastTurnAccounting = turnAccounting.at(-1) ?? null;
			if (typeof lastTurnAccounting?.bodyBytes === "number") {
				lastAccountingBodyBytes = lastTurnAccounting.bodyBytes;
			}
			// A new session does not continue the requests of the earlier one.
			if (pendingContinuityHandoff) retainedAnchor = null;
			for (const { usage, bodyBytes, inputAdmission, status, anchorTokens } of turnAccounting) {
				// Never sent, so the broker keeps its anchor.
				if (status === "paused" || status === "rejected") continue;
				const ceiling = Number((inputAdmission as { ceiling?: number } | undefined)?.ceiling);
				if (Number(usage?.input) > ceiling) anchoring = false;
				// Only the broker decides what can anchor.
				retainedAnchor = anchoring && typeof bodyBytes === "number" && typeof anchorTokens === "number" ? { inputTokens: anchorTokens, bodyBytes } : null;
			}
			const piRequestObservations =
				executorResponse?.requestTelemetry ??
				newEvidence[0]?.requestTelemetry ??
				[];
			const mergedRequestTelemetry = mergePodaTurnRequestTelemetry({
				piObservations: piRequestObservations,
				brokerRecords: turnAccounting,
				requestedEffort: resolvedReasoningProfile.requested.effort,
				configuredMaxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
				endpointAcceptance:
					resolvedReasoningProfile.capabilities.verified.endpointReasoningEffortAcceptance,
			});
			turnRequestTelemetry.push(mergedRequestTelemetry);
			if (typeof mergedRequestTelemetry.at(-1)?.usage.cached === "number") {
				lastObservedCachedTokens = mergedRequestTelemetry.at(-1)!.usage.cached;
			}
			const latestTurnContextObservation =
				executorResponse?.contextObservation ??
				newEvidence.at(-1)?.contextObservation ??
				null;
			if (latestTurnContextObservation) {
				lastContextObservation = latestTurnContextObservation;
			}
			for (const requestRecord of mergedRequestTelemetry) {
				emit("request_telemetry", { turn, ...requestRecord });
			}
			emit("controller_decision", {
				turn,
				route: result.route.recommendedRoute,
				mechanism: result.route.recommendedMechanism,
				candidateId: result.route.selectedCandidateId,
				reusedSessionId: result.route.reusedSessionId,
				violations: result.route.violations.map((v) => v.code),
			});
			emit("executor_response", {
				turn,
				ok: executorResponse?.ok ?? null,
				summary: result.responseSummary,
				changedFiles: executorResponse?.changedFiles ?? [],
				nativeSessionId: executorResponse?.nativeSessionId ?? null,
				processTermination: executorResponse?.processTermination ?? null,
				interruptionCause: executorResponse?.interruptionCause ?? null,
				nativeActivityEventsObserved: executorResponse?.nativeActivityEventsObserved ?? null,
				nativeActivityEventSemantics: executorResponse?.nativeActivityEventSemantics ?? null,
				piRetryEffectiveConfig: executorResponse?.piRetryEffectiveConfig ?? null,
				maxOutputTokensPerRequest: executorResponse?.maxOutputTokensPerRequest ?? null,
				lastAssistantStopReason: executorResponse?.lastAssistantStopReason ?? null,
				lastAssistantRawStopReason: executorResponse?.lastAssistantRawStopReason ?? null,
				lastAssistantFinishReason: executorResponse?.lastAssistantFinishReason ?? null,
				assistantVisibleTextBytes: executorResponse?.assistantVisibleTextBytes ?? null,
				observedReasoningTokens: executorResponse?.observedReasoningTokens ?? null,
				toolCallEventsObserved: executorResponse?.toolCallEventsObserved ?? null,
				observedOutputTokens: executorResponse?.observedOutputTokens ?? null,
				observedGrossTokens: executorResponse?.observedGrossTokens ?? null,
				observedNewTokens: executorResponse?.observedNewTokens ?? null,
				reasoningProfile:
					executorResponse?.reasoningProfile ?? newEvidence[0]?.reasoningProfile ?? null,
				requestTelemetry: mergedRequestTelemetry,
				nativeCompactionEvents:
					executorResponse?.nativeCompactionEvents ?? newEvidence[0]?.nativeCompactionEvents ?? [],
				contextObservation:
					executorResponse?.contextObservation ?? newEvidence[0]?.contextObservation ?? null,
			});
			if (executorResponse) {
				if (executorResponse.interruptionCause === "native_activity_limit") {
					const observed = executorResponse.nativeActivityEventsObserved ?? executorResponse.streamStepEventsObserved ?? 0;
					reasons.push(
						`block.maxNativeActivityEvents exceeded during turn ${turn} (observed ${observed} native activity events); reactive cancellation`,
					);
					emit("budget_reactive_abort", {
						turn,
						reason: "native_activity_limit",
						nativeActivityEventsObserved: observed,
						maxNativeActivityEvents: spec.missionContract.budget.maxNativeActivityEvents,
					});
				}
				if (executorResponse.summary.includes("memory_candidates")) {
					const parsedProposals = parsePodaWorkerMemoryProposals({
						text: executorResponse.summary,
						missionId,
						armId: spec.memory?.armId ?? "main",
						recordedByRole: "mission_worker",
					});
					workerProposalCount += parsedProposals.proposals.length;
					if (parsedProposals.proposals.length > 0) {
						const proposalPath = join(missionDir, "memory", "worker-proposals.jsonl");
						for (const proposal of parsedProposals.proposals) {
							appendFileSyncSafe(
								proposalPath,
								`${JSON.stringify({ controllerOwnedWrite: true, verified: false, proposal })}\n`,
							);
						}
					}
					emit("worker_memory_candidates", {
						turn,
						acceptedProposals: parsedProposals.proposals.length,
						rejectedProposals: parsedProposals.rejected.length,
						controllerOwnedWrite: true,
						verificationStatus: "proposal_unverified",
					});
				}
				let providerDelta: { shortPp: number | null; weeklyPp: number | null } | null = null;
				if (liveContext) {
					try {
						const probe = async () => ({
							quota: await options.quotaReader!(),
							gate: await options.liveBillingGate!(),
						});
						const after = await liveContext.billing.afterTurn(turn, probe);
						emit("billing_after_turn", {
							turn,
							ok: after.ok,
							delta5hPp: after.delta5hPp,
							deltaWeeklyPp: after.deltaWeeklyPp,
							cumulative5hPp: after.cumulative5hPp,
							cumulativeWeeklyPp: after.cumulativeWeeklyPp,
							reasons: after.reasons,
						});
						const priorProvider = ledger.usage.providerUsagePp.commandcode ?? { shortPp: 0, weeklyPp: 0 };
						providerDelta = {
							shortPp:
								after.observedAccount5hPp === null
									? null
									: Math.max(0, Math.round((after.observedAccount5hPp - (priorProvider.shortPp ?? 0)) * 100) / 100),
							weeklyPp:
								after.observedAccountWeeklyPp === null
									? null
									: Math.max(0, Math.round((after.observedAccountWeeklyPp - (priorProvider.weeklyPp ?? 0)) * 100) / 100),
						};
						if (!after.ok) {
							reasons.push(...after.reasons);
							abort("billing_gate");
						}
					} catch (err) {
						reasons.push(`billing probe failed after turn: ${err instanceof Error ? err.message : String(err)}`);
						abort("billing_probe_failed");
					}
				}
				ledger = recordPodaBudgetUsageDelta(ledger, {
					turnsStarted: 1,
					generativeProcesses: executorResponse.agentProcessesStarted ?? 1,
					grossTokens: executorResponse.observedGrossTokens ?? 0,
					newTokens: executorResponse.observedNewTokens ?? 0,
					wallClockMs: executorResponse.latencyMs ?? 0,
					nativeActivityEvents:
						executorResponse.nativeActivityEventsObserved ??
						executorResponse.streamStepEventsObserved ??
						0,
					...(providerDelta
						? { providerUsagePpDelta: { commandcode: providerDelta } }
						: {}),
				});
				savePodaBudgetLedger(ledgerPath, ledger, now());
				// Only a confirmed status replaces the figures of the executor.
				const settledGross = settledStatus?.budget?.settledGross;
				const settledNew = settledStatus?.budget?.settledNewTokens;
				if (typeof settledGross === "number") ledger.usage.grossTokens = settledGross;
				if (typeof settledNew === "number") ledger.usage.newTokens = settledNew;
				savePodaBudgetLedger(ledgerPath, ledger, now());
				emit("consumption", {
					turn,
					grossTokens: ledger.usage.grossTokens,
					newTokens: ledger.usage.newTokens,
					wallClockMs: ledger.usage.wallClockMs,
					generativeProcesses: ledger.usage.generativeProcesses,
				});
			}
			if (result.verification?.executed) {
				emit("verification", {
					turn,
					verifierId: result.verification.verifierId,
					verifiedPass: result.verification.verifiedPass,
					defectsCount: result.verification.defectsCount,
					notes: result.verification.notes,
					workUnit: result.verification.workUnit ?? null,
				});
			}
			if (supervised) {
				const verification = result.verification;
				const feedback =
					verification?.executed === true && verification.verifiedPass === false
						? sanitizePodaDefectFeedback(verification.notes ?? [], supervisedFeedbackChars)
						: [];
				if (feedback.length > 0) {
					lastSupervisedFeedback = feedback;
				} else if (verification?.executed === true && verification.verifiedPass === true) {
					lastSupervisedFeedback = [];
				}
				const mutatingToolSuccesses = newEvidence.reduce(
					(sum, evidence) =>
						sum +
						evidence.toolEvents.filter(
							(tool) =>
								(tool.toolName === "write" || tool.toolName === "edit") &&
								!tool.isError,
						).length,
					0,
				);
				const turnToolEvents = newEvidence.flatMap((evidence) => evidence.toolEvents);
				const fileVersion = (path: string) => {
					const excerpt = readPodaWorkingContext(workspace, [{ path }]).excerpts[0];
					return excerpt ? { sha256: excerpt.fileSha256, lines: excerpt.totalLines } : null;
				};
				const readProgress = readTracker.record(turnToolEvents, fileVersion);
				if (result.route.reusedSessionId === null) {
					sessionReads = createPodaReadTracker();
					sessionExcerpts = deliveredExcerpts;
					sessionChanges = new Set();
				}
				sessionReads.record(turnToolEvents, fileVersion);
				for (const event of turnToolEvents) {
					if (!event.isError && event.path && (event.toolName === "write" || event.toolName === "edit")) sessionChanges.add(event.path);
				}
				refusedEdits = describeRefusedEdits(turnToolEvents, workspace);
				lastReadProgress = readProgress;
				const workspaceManifest = verifierAdapter?.lastEvidence?.workspaceManifest ?? null;
				const workspaceStateSha256 = workspaceManifest ? sha256(workspaceManifest) : null;
				// The verdict of El Pellizco is kept apart; success and recovery need the unit too.
				const functionalPass = podaFunctionalPass(verification);
				const unitFailures =
					verification?.verifiedPass === true && functionalPass !== true
						? (verification.workUnit?.failures ?? [])
						: [];
				const defectNotes = [...(verification?.notes ?? []), ...unitFailures];
				const defectsCount =
					typeof verification?.defectsCount === "number"
						? verification.defectsCount + unitFailures.length
						: null;
				const attemptSignal: PodaSupervisedAttemptSignal = {
					executorOk: Boolean(executorResponse?.ok),
					verificationExecuted: Boolean(verification?.executed),
					verifiedPass: functionalPass,
					defectsCount,
					defectNotes,
					changedFiles: executorResponse?.changedFiles ?? [],
					mutatingToolSuccesses,
					workspaceStateSha256,
					maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
					lastAssistantStopReason: executorResponse?.lastAssistantStopReason ?? null,
					lastAssistantRawStopReason: executorResponse?.lastAssistantRawStopReason ?? null,
					lastAssistantFinishReason: executorResponse?.lastAssistantFinishReason ?? null,
					assistantVisibleTextBytes: executorResponse?.assistantVisibleTextBytes ?? null,
					observedReasoningTokens: executorResponse?.observedReasoningTokens ?? null,
					observedOutputTokens: executorResponse?.observedOutputTokens ?? null,
					toolCallEventsObserved: executorResponse?.toolCallEventsObserved ?? null,
					requestTelemetry: mergedRequestTelemetry,
					configFingerprintSha256: supervisedConfigFingerprintSha256,
				};
				const assessment = supervisedTracker!.evaluateAttempt(attemptSignal);
				lastSupervisedAssessment = assessment;
				const changedFilesCount = (executorResponse?.changedFiles ?? []).length;
				const causalTurnSpec =
					unitIndex < spec.turns.length ? spec.turns[unitIndex] : spec.turns.at(-1) ?? null;
				const causalWorkUnitId =
					causalTurnSpec?.workUnitId?.trim() ||
					causalTurnSpec?.criterionRef?.trim() ||
					"mission-work-unit";
				const causalCriterionRef = causalTurnSpec?.criterionRef?.trim() || null;
				const updatedCausalLedger = recordPodaCausalAttempt(causalRecoveryLedger, {
					attempt: turn,
					workUnitId: causalWorkUnitId,
					criterionRef: causalCriterionRef,
					promptSha256: sha256(turnPrompt),
					requestTelemetry: mergedRequestTelemetry,
					assessment,
					verification: verification
						? {
								executed: verification.executed,
								verifiedPass: functionalPass,
								defectsCount,
								notes: defectNotes,
								evidenceRefs: verification.evidenceRefs ?? [],
								criterionResults: causalCriterionRef
									? [
											{
												criterion: causalCriterionRef,
												passed: functionalPass,
												evidenceRefs: verification.evidenceRefs ?? [],
											},
										]
									: undefined,
							}
						: null,
					changedFiles: executorResponse?.changedFiles ?? [],
					mutatingToolSuccesses,
					workspaceStateSha256,
					// A corrective turn can finish any unit, so every one that was just checked counts. Later units have not started.
					workUnitChecks: workUnits
						.map((unit, index) => ({ ...unit, index, criterionRef: spec.turns[index]?.criterionRef?.trim() || null }))
						.filter((unit) => adaptive && unit.index <= unitIndex && unit.checkedAtDispatch === turnsDispatched)
						.map(({ workUnitId, criterionRef, failures }) => ({ workUnitId, criterionRef, failures })),
					at: now(),
				});
				const newCausalEvents = updatedCausalLedger.events.slice(causalLedgerEventsWritten);
				if (newCausalEvents.length > 0) {
					appendFileSync(
						causalLedgerPath,
						newCausalEvents.map(causalLedgerEventLine).join(""),
						"utf8",
					);
					causalLedgerEventsWritten = updatedCausalLedger.events.length;
				}
				causalRecoveryLedger = updatedCausalLedger;
				emit("causal_recovery_update", {
					attempt: turn,
					eventCount: causalRecoveryLedger.events.length,
					errorCount: causalRecoveryLedger.errors.length,
					statuses: causalRecoveryLedger.errors.map((entry) => ({
						errorId: entry.errorId,
						kind: entry.kind,
						status: entry.status,
					})),
				});
				supervisedAttempts.push({
					attempt: turn,
					kind: turnKind,
					promptSha256: sha256(turnPrompt),
					nativeSessionId: executorResponse?.nativeSessionId ?? null,
					executorOk: Boolean(executorResponse?.ok),
					verificationExecuted: Boolean(verification?.executed),
					verifiedPass: verification?.verifiedPass ?? null,
					defectsCount: verification?.defectsCount ?? null,
					defectFeedback: feedback,
					processSuccess: assessment.processSuccess,
					functionalSuccess: assessment.functionalSuccess,
					verifiableProgress: assessment.verifiableProgress,
					changedFilesCount,
					mutatingToolSuccesses,
					defectSignatureSha256: assessment.defectSignatureSha256,
					stagnationStreak: assessment.stagnationStreak,
					generationLimitExhausted: assessment.generationLimitExhausted,
					truncatedToolCallDetected: assessment.truncatedToolCallDetected,
					budgetAdmissionRejected: assessment.budgetAdmissionRejected,
					terminationClasses: assessment.terminationClasses,
					requestTelemetry: mergedRequestTelemetry,
					partialCriteria: partialCriteriaResults,
					maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
					lastAssistantStopReason: attemptSignal.lastAssistantStopReason,
					lastAssistantRawStopReason: attemptSignal.lastAssistantRawStopReason,
					lastAssistantFinishReason: attemptSignal.lastAssistantFinishReason,
					assistantVisibleTextBytes: attemptSignal.assistantVisibleTextBytes,
					observedReasoningTokens: attemptSignal.observedReasoningTokens,
					observedOutputTokens: attemptSignal.observedOutputTokens,
					toolCallEventsObserved: attemptSignal.toolCallEventsObserved,
					workspaceStateSha256,
				});
				emit("supervised_cycle_attempt_result", {
					attempt: turn,
					kind: turnKind,
					executorOk: Boolean(executorResponse?.ok),
					verificationExecuted: Boolean(verification?.executed),
					verifiedPass: verification?.verifiedPass ?? null,
					defectsCount: verification?.defectsCount ?? null,
					feedbackCount: feedback.length,
					processSuccess: assessment.processSuccess,
					functionalSuccess: assessment.functionalSuccess,
					verifiableProgress: assessment.verifiableProgress,
					changedFilesCount,
					mutatingToolSuccesses,
					defectSignatureSha256: assessment.defectSignatureSha256,
					stagnationStreak: assessment.stagnationStreak,
					generationLimitExhausted: assessment.generationLimitExhausted,
					truncatedToolCallDetected: assessment.truncatedToolCallDetected,
					budgetAdmissionRejected: assessment.budgetAdmissionRejected,
					terminationClasses: assessment.terminationClasses,
					requestTelemetry: mergedRequestTelemetry,
					partialCriteria: partialCriteriaResults,
					maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
					lastAssistantStopReason: attemptSignal.lastAssistantStopReason,
					lastAssistantRawStopReason: attemptSignal.lastAssistantRawStopReason,
					lastAssistantFinishReason: attemptSignal.lastAssistantFinishReason,
					assistantVisibleTextBytes: attemptSignal.assistantVisibleTextBytes,
					observedReasoningTokens: attemptSignal.observedReasoningTokens,
					observedOutputTokens: attemptSignal.observedOutputTokens,
					toolCallEventsObserved: attemptSignal.toolCallEventsObserved,
					workspaceStateSha256,
				});
				if (assessment.generationLimitExhausted) {
					emit("generation_limit_exhausted", {
						attempt: turn,
						maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
						lastAssistantStopReason: attemptSignal.lastAssistantStopReason,
						lastAssistantRawStopReason: attemptSignal.lastAssistantRawStopReason,
						lastAssistantFinishReason: attemptSignal.lastAssistantFinishReason,
						assistantVisibleTextBytes: attemptSignal.assistantVisibleTextBytes,
						toolCallEventsObserved: attemptSignal.toolCallEventsObserved,
						observedReasoningTokens: attemptSignal.observedReasoningTokens,
						observedOutputTokens: attemptSignal.observedOutputTokens,
						requestTelemetry: mergedRequestTelemetry.filter(
							(record) => record.termination === "generation_limit_exhausted",
						),
						terminationClasses: assessment.terminationClasses,
						generationLimitReason:
							"a request terminated with length and produced no visible text and no tool calls (evaluated per request; earlier reads do not mask a later exhausted generation)",
						automaticRetryAttempted: false,
						permittedAdaptationAvailable: false,
						adaptationNote:
							"no automatic provider/model/config change is permitted inside this authorized mission; stop and require a new explicit configuration/authorization",
					});
				}
				if (assessment.truncatedToolCallDetected) {
					emit("truncated_tool_call", {
						attempt: turn,
						maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
						requestTelemetry: mergedRequestTelemetry.filter(
							(record) => record.termination === "truncated_tool_call",
						),
						automaticRetryAttempted: false,
						note:
							"Pi refused to execute tool call(s) from a length-terminated response with truncated arguments",
					});
				}
				if (assessment.budgetAdmissionRejected) {
					emit("budget_admission_rejected", {
						attempt: turn,
						requestTelemetry: mergedRequestTelemetry.filter(
							(record) => record.termination === "budget_admission_rejected",
						),
						reasons: mergedRequestTelemetry
							.filter((record) => record.termination === "budget_admission_rejected")
							.map((record) => record.budgetRejectionReason ?? record.brokerReason)
							.filter((value): value is string => Boolean(value)),
						automaticRetryAttempted: false,
						note:
							"broker precautionary admission rejected the request; budget accounting and reserves were not relaxed",
					});
				}
				if (!(executorResponse?.ok ?? false)) {
					supervisedStopReason =
						executorResponse?.interruptionCause === "native_activity_limit"
							? "native_activity_limit"
							: "executor_failed";
					break;
				}
				if (!verification?.executed) {
					supervisedStopReason = "verification_unavailable";
					break;
				}
				const paused =
					preventive !== null &&
					summarizePodaRequestTerminations(mergedRequestTelemetry).preventivelyPaused;
				const unit = unitIndex < plannedTurns ? workUnits[unitIndex]! : null;
				if (retry && retryRecord && unit) {
					const after = unit.status === "unsatisfied" ? describePodaDefect(unit.failures) : null;
					retryRecord.result = judgePodaRetry({
						unitStatus: unit.status,
						stopped:
							abortController.signal.aborted ||
							!["criteria_satisfied", "no_verifiable_progress", null].includes(assessment.stopReason),
						requests: mergedRequestTelemetry,
					});
					if (retryRecord.saved) {
						retryRecord.saved = saveRetry({
							kind: "outcome",
							decisionId: retryRecord.decisionId,
							at: now(),
							result: retryRecord.result,
							defectAfter: after,
							verifierPass: verification.verifiedPass ?? null,
							grossTokens: Math.max(0, ledger.usage.grossTokens - usageBeforeTurn.gross),
							newTokens: Math.max(0, ledger.usage.newTokens - usageBeforeTurn.fresh),
						});
					}
					emit("retry_finished", { ...retryRecord });
				}
				if (paused) {
					const pausedRequest = mergedRequestTelemetry.at(-1)!;
					if (unit) unit.pauses += 1;
					else correctivePauses += 1;
					pausesWithoutProgress = assessment.effectiveContentChange ? 0 : pausesWithoutProgress + 1;
					// 1. Reconcile requests and tools. 2. Progress was verified above.
					const brokerStatus = settledStatus;
					const toolCalls = mergedRequestTelemetry.reduce(
						(sum, record) => ({
							complete: sum.complete + (record.toolCalls.complete ?? 0),
							executed: sum.executed + (record.toolCalls.executed ?? 0),
							rejected: sum.rejected + (record.toolCalls.rejected ?? 0),
						}),
						{ complete: 0, executed: 0, rejected: 0 },
					);
					// 3. Keep the files and a checkpoint before deciding anything.
					const checkpoint = buildMissionCheckpoint({
						turn,
						unitIndex,
						workUnitId: causalWorkUnitId,
						mandatoryInstructions,
					});
					const checkpointFile = savePodaContinuityCheckpoint({ missionDir, checkpoint });
					const filesDir = savePausedWork({ checkpointFile, checkpoint, workspacePath: workspace });
					// 4 and 5. Is the unit done, and is another dispatch authorized?
					const admittedRequestsBeforePause = mergedRequestTelemetry.filter(
						(record) =>
							record.outcomeClass === "admitted_request" || record.outcomeClass === "provider_error",
					).length;
					const decision = decidePodaPauseRecovery({
						limits: preventive.limits,
						pausesForWorkUnit: unit ? unit.pauses : correctivePauses,
						pausesForMission: pauses.length + 1,
						consecutivePausesWithoutProgress: pausesWithoutProgress,
						reconciliation: {
							brokerSettled: brokerStatus !== null,
							activeRequests: brokerStatus?.active ?? 0,
							reservedGrossTokens: brokerStatus?.budget?.reservedGross ?? 0,
							reservedNewTokens: brokerStatus?.budget?.reservedNewTokens ?? 0,
							unresolvedToolCalls: Math.max(
								0,
								toolCalls.complete - toolCalls.executed - toolCalls.rejected,
							),
						},
						workUnitSatisfied:
							unit === null || unit.status === "no_behaviour_criteria"
								? null
								: unit.status === "satisfied",
						remainingWorkUnits: unit ? plannedTurns - unitIndex - 1 : 0,
						admittedRequestsInAttempt: admittedRequestsBeforePause,
						attemptUsedFreshSession: result.route.reusedSessionId === null,
						attemptErrorStop:
							assessment.stopReason === "budget_admission_rejected" ||
							assessment.stopReason === "truncated_tool_call" ||
							assessment.stopReason === "generation_limit_exhausted"
								? assessment.stopReason
								: null,
						nextDispatchBudgetReasons: [
							...evaluatePodaPreTurnBudgetGuard(ledger.usage, spec.missionContract.budget),
							...(turn >= supervisedMaxAttempts
								? [`supervised attempts reached (${turn}/${supervisedMaxAttempts})`]
								: []),
						],
					});
					const pauseRecord: PodaPreventivePauseRecord = {
						attempt: turn,
						workUnitId: unit?.workUnitId ?? "corrective",
						request: {
							...pausedRequest.preventivePause!,
							brokerRequestId: pausedRequest.brokerRequestId,
							bodyBytes: lastTurnAccounting?.bodyBytes ?? null,
						},
						admittedRequestsBeforePause,
						toolCalls,
						readProgress,
						changedFiles: executorResponse?.changedFiles ?? [],
						checkpoint: { checkpointId: checkpoint.checkpointId, file: checkpointFile, filesDir },
						decision,
					};
					pauses.push(pauseRecord);
					emit("preventive_pause_recovered", { ...pauseRecord });
					if (decision.action === "stop") {
						supervisedStopReason = decision.stopReason ?? "preventive_pause_limit_reached";
						reasons.push(...decision.reasons.map((reason) => `preventive pause: ${reason}`));
						emit("supervised_cycle_stop", {
							attempt: turn,
							reason: supervisedStopReason,
							earlyFinished: false,
						});
						break;
					}
					recoveringFromPause = decision;
				} else {
					pausesWithoutProgress = 0;
				}
				const unmet = adaptive && verification.verifiedPass === true ? await unmetWorkUnits() : [];
				if (unmet.length > 0) {
					// The final commands pass but a unit does not behave yet: that is not done.
					emit("verification_passed_with_unmet_work_units", {
						attempt: turn,
						workUnits: unmet.map((entry) => ({ workUnitId: entry.workUnitId, failures: entry.failures })),
					});
					lastSupervisedFeedback = sanitizePodaDefectFeedback(
						// A unit that was not started yet has no defect to report.
						unmet
							.filter((entry) => workUnits.indexOf(entry) <= unitIndex)
							.flatMap((entry) => entry.failures.map((failure) => `${entry.workUnitId}: ${failure}`)),
						supervisedFeedbackChars,
					);
				}
				if (abortController.signal.aborted) {
					supervisedStopReason = "cancelled";
					break;
				}
				if (unmet.some((entry) => entry.status === "check_unavailable")) {
					supervisedStopReason = "work_unit_check_unavailable";
					reasons.push("one or more work units could not be checked after the final commands passed");
					break;
				}
				if (verification.verifiedPass === true && unmet.length === 0) {
					supervisedEarlyFinished = true;
					supervisedStopReason = "criteria_satisfied";
					emit("supervised_cycle_stop", {
						attempt: turn,
						reason: supervisedStopReason,
						earlyFinished: true,
					});
					break;
				}
				if (paused) {
					// The pause has its own limits; the mission is not stagnant or failed because of it.
					if (continuityHandoffFailed || abortController.signal.aborted) break;
					continue;
				}
				if (assessment.stopReason === "generation_limit_exhausted") {
					supervisedStopReason = "generation_limit_exhausted";
					emit("supervised_cycle_stop", {
						attempt: turn,
						reason: supervisedStopReason,
						earlyFinished: false,
						maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
					});
					break;
				}
				if (assessment.stopReason === "truncated_tool_call") {
					supervisedStopReason = "truncated_tool_call";
					emit("supervised_cycle_stop", {
						attempt: turn,
						reason: supervisedStopReason,
						earlyFinished: false,
						maxOutputTokensPerRequest: resolvedMaxOutputTokensPerRequest,
					});
					break;
				}
				if (assessment.stopReason === "budget_admission_rejected") {
					supervisedStopReason = "budget_admission_rejected";
					emit("supervised_cycle_stop", {
						attempt: turn,
						reason: supervisedStopReason,
						earlyFinished: false,
					});
					break;
				}
				// A unit with behaviour checks has its own limit of dispatches, which names the cause better.
				const unitDispatchesUsed =
					adaptive &&
					unit?.status === "unsatisfied" &&
					unit.dispatches - unit.pauses >= maxDispatchesPerUnmetWorkUnit;
				if (assessment.stopReason === "no_verifiable_progress" && !unitDispatchesUsed) {
					supervisedStopReason = "no_verifiable_progress";
					emit("supervised_cycle_stagnation", {
						attempt: turn,
						reason: supervisedStopReason,
						stagnationStreak: assessment.stagnationStreak,
						defectSignatureSha256: assessment.defectSignatureSha256,
						changedFilesCount,
						mutatingToolSuccesses,
						workspaceStateSha256,
						configFingerprintSha256: supervisedConfigFingerprintSha256,
					});
					emit("supervised_cycle_stop", {
						attempt: turn,
						reason: supervisedStopReason,
						earlyFinished: false,
						stagnationStreak: assessment.stagnationStreak,
					});
					break;
				}
				if (turn >= supervisedMaxAttempts) {
					supervisedStopReason = "max_attempts_reached";
					break;
				}
				if (adaptive && unit) {
					if (unit.status === "no_behaviour_criteria") {
						unitPointer += 1;
					} else if (unitDispatchesUsed) {
						supervisedStopReason = "work_unit_criteria_unmet";
						reasons.push(
							`work unit ${unit.workUnitId} still does not meet its criteria after ${unit.dispatches} dispatches: ${unit.failures.slice(0, 5).join("; ")}`,
						);
						emit("supervised_cycle_stop", {
							attempt: turn,
							reason: supervisedStopReason,
							earlyFinished: false,
						});
						break;
					}
				}
				if (!adaptive && turn >= spec.turns.length && feedback.length === 0) {
					supervisedStopReason = "no_actionable_defects";
					break;
				}
			}
			if (continuityHandoffFailed) break;
			if (abortController.signal.aborted) break;
			if (!(executorResponse?.ok ?? false)) break;
		}
		if (supervised && supervisedStopReason === "not_started") {
			supervisedStopReason = turnResults.length >= supervisedMaxAttempts ? "max_attempts_reached" : "stopped";
		}
		if (supervised && (turnsDispatched > 0 || causalRecoveryLedger.events.length > 0)) {
			const finalizedLedger = finalizePodaCausalRecoveryLedger(causalRecoveryLedger, {
				attempt: turnsDispatched,
				stopReason: supervisedStopReason,
				at: now(),
				reason:
					supervisedStopReason === "budget_admission_rejected"
						? "latest causal request was rejected by precautionary budget admission"
						: null,
			});
			const newCausalEvents = finalizedLedger.events.slice(causalLedgerEventsWritten);
			if (newCausalEvents.length > 0) {
				appendFileSync(
					causalLedgerPath,
					newCausalEvents.map(causalLedgerEventLine).join(""),
					"utf8",
				);
				causalLedgerEventsWritten = finalizedLedger.events.length;
			}
			causalRecoveryLedger = finalizedLedger;
			emit("causal_terminal_classified", {
				terminal: finalizedLedger.terminalConditions.at(-1) ?? null,
			});
		}
		let statusSnapshot = await broker.settle();
		let accounting = broker.readAccounting();
		const brokerRejections = accounting.filter((record) => record.status === "rejected");
		// Pi asks once more after the last write. When every criterion is already verified and
		// only the budget kept that request from being sent, the limit worked and no work is missing.
		const last = accounting.at(-1);
		const closingRequest =
			supervisedStopReason === "criteria_satisfied" && last?.status === "rejected" && last.reason === "budget_exceeded"
				? last
				: null;
		if (closingRequest) emit("closing_request_not_sent", { brokerRequestId: closingRequest.requestId, reason: closingRequest.reason });
		for (const rejection of brokerRejections) {
			if (rejection === closingRequest) continue;
			reasons.push(`broker rejected request: ${String(rejection.reason ?? "unknown")}`);
		}
		if (spec.upstream.mode === "real_provider") {
			const unobserved = accounting.filter(
				(record) =>
					record.status === "completed" &&
					(record.usage as { observed?: boolean } | undefined)?.observed !== true,
			);
			if (unobserved.length > 0) {
				reasons.push("provider usage was not observed for one or more completed requests");
			}
			const realCalls = accounting.reduce(
				(sum, record) => sum + (typeof record.realProviderCalls === "number" ? record.realProviderCalls : 0),
				0,
			);
			if (realCalls === 0 && turnResults.length > 0) {
				reasons.push("real provider call was not observed");
			}
		}
		if (cancelReason) {
			broker.cancel(cancelReason);
			broker.revoke(cancelReason);
			emit("cancellation", { reason: cancelReason });
			statusSnapshot = await broker.settle();
			accounting = broker.readAccounting();
			const brokerPipe = sandboxed ? broker.pipeTarget?.() ?? null : null;
			if (sandboxed) {
				tokenRevocationEvidence = brokerPipe
					? await runSandboxRevocationProbe({
							brokerPipeTarget: brokerPipe,
							workerToken,
							dir: missionDir,
							signal: AbortSignal.timeout(PODA_DOCKER_CLOSE_TIMEOUT_MS),
						}).catch((err: unknown) => ({ probeStarted: false, error: err instanceof Error ? err.message : String(err) }))
					: null;
			} else {
				const image = await withPodaDockerDeadline(docker, PODA_DOCKER_CLOSE_TIMEOUT_MS, (call) => call(["image", "inspect", "--format", "{{.Id}}", spec.executor.imageTag ?? "node:24"]));
				const { networkName } = broker;
				tokenRevocationEvidence = await withPodaDockerDeadline(docker, PODA_DOCKER_CLOSE_TIMEOUT_MS, (call) => runRevocationProbe({
					docker: call,
					imageRef: image.out.trim() || "node:24",
					networkName,
					workerToken,
					missionId,
				}));
			}
			emit("capability_token_revocation_probe", tokenRevocationEvidence ?? { probeStarted: false });
		} else {
			broker.revoke("mission_complete");
			emit("capability_token_revoked", { reason: "mission_complete" });
		}
		if (statusSnapshot) {
			ledger.usage.grossTokens = statusSnapshot.budget?.settledGross ?? ledger.usage.grossTokens;
			ledger.usage.newTokens = statusSnapshot.budget?.settledNewTokens ?? ledger.usage.newTokens;
			savePodaBudgetLedger(ledgerPath, ledger, now());
		} else {
			usageUnconfirmed = true;
			reasons.push("broker did not confirm its final figures; the recorded usage may be too low");
			statusSnapshot = broker.readStatus();
		}
		let billingEvidence: PodaLiveBillingCycleEvidence | null = liveContext?.billing.evidence() ?? null;
		if (liveContext) {
			try {
				const probe = async () => ({
					quota: await options.quotaReader!(),
					gate: await options.liveBillingGate!(),
				});
				const finalBilling = await liveContext.billing.finalize(probe);
				emit("billing_final", {
					ok: finalBilling.ok,
					reasons: finalBilling.reasons,
					cumulative5hPp: billingEvidence?.cumulative5hPp ?? null,
					cumulativeWeeklyPp: billingEvidence?.cumulativeWeeklyPp ?? null,
				});
				if (!finalBilling.ok) reasons.push(...finalBilling.reasons);
				billingEvidence = liveContext.billing.evidence();
				if (!billingEvidence.ok) reasons.push(...billingEvidence.reasons);
			} catch (err) {
				reasons.push(`final billing probe failed: ${err instanceof Error ? err.message : String(err)}`);
				emit("billing_final", { ok: false, reasons: ["final probe failed"] });
			}
		}
		const verification = verifierAdapter.lastEvidence;
		const capViolations = evaluatePodaBudgetCaps(ledger.usage, budgetShape);
		const changedFiles = turnEvidence.flatMap((turn) => turn.changedFiles);
		const turnOk = supervised
			? (turnResults.length > 0 || completedWithoutInference) &&
				turnResults.every((_turn, index) => Boolean(recordedResponses[index]?.ok)) &&
				verification?.passed === true
			: turnResults.length === spec.turns.length &&
				turnResults.every((_turn, index) => Boolean(recordedResponses[index]?.ok));
		if (!turnOk && !cancelReason) reasons.push("one or more mission turns did not complete successfully");
		if (adaptive && supervisedStopReason !== "criteria_satisfied" && !cancelReason) {
			reasons.push(`mission stopped before its criteria were met: ${supervisedStopReason}`);
		}
		if (verification && !verification.passed) reasons.push(...verification.reasons);
		if (!verification && !cancelReason) reasons.push("independent verification did not execute");
		if (supervised && supervisedStopReason === "generation_limit_exhausted") {
			reasons.push(
				`generation limit exhausted at maxOutputTokensPerRequest=${resolvedMaxOutputTokensPerRequest}: a request terminated with length and produced no visible text and no tool calls; no automatic repeat or configuration change was attempted`,
			);
		}
		if (supervised && supervisedStopReason === "truncated_tool_call") {
			const truncated = supervisedAttempts
				.at(-1)
				?.requestTelemetry.filter((record) => record.termination === "truncated_tool_call") ?? [];
			reasons.push(
				`truncated tool call detected at maxOutputTokensPerRequest=${resolvedMaxOutputTokensPerRequest}: a length-terminated response emitted ${truncated.reduce((sum, record) => sum + (record.toolCalls.truncated ?? 0), 0)} truncated tool call(s) that Pi refused to execute; no automatic repeat or configuration change was attempted`,
			);
		}
		if (supervised && supervisedStopReason === "budget_admission_rejected") {
			const rejected = supervisedAttempts
				.at(-1)
				?.requestTelemetry.filter((record) => record.termination === "budget_admission_rejected") ?? [];
			reasons.push(
				`budget admission rejected a request (${[...new Set(rejected.map((record) => record.budgetRejectionReason ?? record.brokerReason ?? "unknown"))].join(", ")}); precautionary admission and reserves were preserved and no automatic retry was attempted`,
			);
		}
		if (supervised && supervisedStopReason === "no_verifiable_progress") {
			const lastAttempt = supervisedAttempts.at(-1);
			reasons.push(
				`mission stopped before another dispatch: ${lastAttempt?.stagnationStreak ?? 2} consecutive failed attempts without verifiable progress and with identical defects`,
			);
		}
		if (supervised && supervisedStopReason === "duplicate_corrective_prompt") {
			reasons.push(
				"mission stopped before another dispatch: corrective prompt repeated with unchanged workspace state, configuration and defect signature",
			);
		}
		if (capViolations.length > 0) reasons.push(...capViolations);
		const accountingRealCalls = accounting.reduce(
			(sum, record) => sum + (typeof record.realProviderCalls === "number" ? record.realProviderCalls : 0),
			0,
		);
		const accountingRequests = accounting.filter((record) => record.status && record.status !== "rejected").length;
		let ledgerUsage = loadPodaBudgetLedgerOrThrow(ledgerPath)?.usage ?? ledger.usage;
		const pellizco = cancelReason
			? null
			: evaluateMissionPellizco({
					spec,
					missionDir,
					operatorId: options.operatorId,
					ledger,
					ledgerUsage,
					verification,
					changedFiles:
						verification?.changedFiles ??
						changedFiles.filter((value) => !value.endsWith(" (deleted)")),
					revisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
					repoRoot:
						spec.verification.evaluator.kind === "approved_revision"
							? spec.verification.evaluator.repoRoot
							: process.cwd(),
				});
		if (pellizco && pellizco.status !== "independent_verdict_pass") {
			reasons.push(...pellizco.reasons);
		}
		status = cancelReason
			? "cancelled"
			: reasons.length === 0 && turnOk && verification?.passed
				? "completed"
				: "failed";
		if (status === "cancelled") reasons.unshift(`mission cancelled: ${cancelReason}`);
		if (broker) {
			brokerCleanup = await broker.stop();
			emit("broker_stopped", brokerCleanup as unknown as Record<string, unknown>);
			// A request the broker never settled (it died with it in flight) is settled now, conservatively.
			if (foldRecoveredPodaBrokerSpend(ledgerPath, join(missionDir, "broker-state"), now(), missionId, brokerCleanup.containerRemoved === true)) {
				ledgerUsage = loadPodaBudgetLedgerOrThrow(ledgerPath)?.usage ?? ledgerUsage;
			}
			if (!brokerCleanup.containerRemoved) {
				// A broker that may still be alive can still settle a request for more than its reservation.
				usageUnconfirmed = true;
				reasons.push("the broker container was not confirmed removed; the mission counts with its whole budget");
				if (status === "completed") status = "failed";
			}
		}
		const turnIsolations = turnEvidence.map((turn) => podaTurnIsolation(turn, { piPackageDir: spec.executor.piPackageDir, memoryArm }));
		// Docker's containers and the sandbox's runs answer the same questions: the names keep Docker's words.
		const workerRuns = turnIsolations.map((turn) => ({ containerRemoved: turn.removed, dockerTopAfterStopFailed: turn.nothingRanAfterStop }));
		const isolation = {
			runtime: isolationRuntime,
			dockerInspectedPerTurn: turnIsolations.length > 0 && turnIsolations.every((turn) => turn.inspected),
			piPackageMountedReadOnly: turnIsolations.length > 0 && turnIsolations.every((turn) => turn.piPackageReadOnly),
			hostFallbackUsed: turnEvidence.some((turn) => turn.hostFallbackUsed !== false),
			realCredentialsInWorker: turnIsolations.some((turn) =>
				turn.envKeys.some((key) => key !== "PODA_WORKER_TOKEN" && /API_KEY|SECRET|AUTH|CREDENTIAL/i.test(key)),
			),
			externalInferenceCalls: accountingRealCalls,
			leftoversFound:
				turnIsolations.some((turn) => !turn.removed) ||
				brokerCleanup?.leftoversFound === true ||
				// The sandbox's revocation probe is a run of its own: what it left counts as the mission's.
				(tokenRevocationEvidence as { readonly cleaned?: unknown } | null)?.cleaned === false,
		};
		const cleanup = classifyPodaLiveCleanup({
			brokerStarted,
			brokerCleanup,
			workerContainers: workerRuns,
			turnsDispatched,
			isolationLeftoversFound: isolation.leftoversFound,
		});
		let liveAcceptance: ReturnType<typeof evaluatePodaMinimalLiveAcceptance> | null = null;
		if (missionId === "poda-live-minimal-d0") {
			const nonce =
				spec.verification.criteria.requiredFiles.find((file) => typeof file.containsText === "string")
					?.containsText ?? "";
			const acceptance = evaluatePodaMinimalLiveAcceptance({
				result: {
					status,
					turns: turnResults.map((turn, index) => ({
						ok: Boolean(recordedResponses[index]?.ok),
						summary: turn.responseSummary,
						observedGrossTokens: recordedResponses[index]?.observedGrossTokens ?? null,
					})),
					verification,
					broker: {
						realProviderCalls: accountingRealCalls,
						requests: accounting as unknown as Array<Record<string, unknown>>,
						cleanup: brokerCleanup
							? {
									containerRemoved: brokerCleanup.containerRemoved,
									leftoversFound: brokerCleanup.leftoversFound,
								}
							: null,
					},
					containers: workerRuns,
					memory: { journalEvidence: toolJournal },
					isolation: { leftoversFound: isolation.leftoversFound },
					cleanup,
					billing: billingEvidence,
				},
				nonce,
				expectedProvider: "commandcode",
				expectedModel: spec.executor.model,
				requireBilling: Boolean(liveContext),
			});
			liveAcceptance = acceptance;
			if (!acceptance.passed) {
				reasons.push(...acceptance.reasons);
				if (status === "completed") status = "failed";
			}
			emit("live_acceptance", {
				passed: acceptance.passed,
				identityStatus: acceptance.identityStatus,
				cleanup,
				reasons: acceptance.reasons,
			});
		}
		const resultWithoutReport: Omit<PodaV01MissionResult, "operatorReport"> = {
			schemaVersion: 1,
			missionId,
			status,
			missionDir,
			authorization: {
				operatorId: options.operatorId,
				authorizationReference: options.authorizationReference,
				accepted: true,
				authorizationId: liveContext?.authorization.authorizationId ?? null,
				runId: liveContext?.authorization.runId ?? null,
			},
			missionContractValid: contractValidation.valid,
			missionContractReasons: contractValidation.reasons,
			turns: turnResults.map((turn, index) => {
				const executorResponse = recordedResponses[index] ?? null;
				return {
					turnNumber: index + 1,
					ok: Boolean(executorResponse?.ok),
					summary: turn.responseSummary,
					changedFiles: executorResponse?.changedFiles ?? [],
					nativeSessionId: executorResponse?.nativeSessionId ?? null,
					observedGrossTokens: executorResponse?.observedGrossTokens ?? null,
					observedNewTokens: executorResponse?.observedNewTokens ?? null,
					observedOutputTokens: executorResponse?.observedOutputTokens ?? null,
					processTermination: executorResponse?.processTermination ?? "unknown",
					interruptionCause: executorResponse?.interruptionCause ?? null,
					nativeActivityEventsObserved: executorResponse?.nativeActivityEventsObserved ?? null,
					nativeActivityEventSemantics: executorResponse?.nativeActivityEventSemantics ?? null,
					piRetryEffectiveConfig: executorResponse?.piRetryEffectiveConfig ?? null,
					maxOutputTokensPerRequest: executorResponse?.maxOutputTokensPerRequest ?? null,
					lastAssistantStopReason: executorResponse?.lastAssistantStopReason ?? null,
					lastAssistantRawStopReason: executorResponse?.lastAssistantRawStopReason ?? null,
					lastAssistantFinishReason: executorResponse?.lastAssistantFinishReason ?? null,
					assistantVisibleTextBytes: executorResponse?.assistantVisibleTextBytes ?? null,
					observedReasoningTokens: executorResponse?.observedReasoningTokens ?? null,
					toolCallEventsObserved: executorResponse?.toolCallEventsObserved ?? null,
					reasoningProfile:
						executorResponse?.reasoningProfile ?? turnEvidence[index]?.reasoningProfile ?? null,
					requestTelemetry: turnRequestTelemetry[index] ?? [],
					partialCriteria: turnPartialCriteria[index] ?? null,
					verification: verificationResults[index] ?? null,
				};
			}),
			verification,
			causalRecoveryLedger: causalRecoveryLedger.events.length > 0 ? causalRecoveryLedger : null,
			contextAdministration: contextAdministrationEnabled
				? {
						enabled: true,
						decisions: Object.freeze([...contextAdminDecisions]),
						checkpoints: Object.freeze(
							continuityCheckpoints.map((entry) => Object.freeze({ ...entry })),
						),
						piLimitation: PODA_PI_CONTEXT_ADMIN_LIMITATION,
						actionStatus: PODA_CONTEXT_ADMIN_ACTION_STATUS,
					}
				: null,
			supervisedCycle: supervised
				? {
						enabled: true,
						earlyFinished: supervisedEarlyFinished,
						correctionsGenerated: supervisedCorrections,
						stopReason: supervisedStopReason,
						attempts: supervisedAttempts,
					}
				: null,
			workUnits: adaptive
				? workUnits.map(({ checkedAtDispatch: _checked, ...unit }) => ({
						...unit,
						finalAcceptance: false as const,
					}))
				: null,
			retries: spec.retryDecider ? retries : null,
			workUnitCheckRuns,
			acceptanceScope: spec.acceptanceScope ?? "final",
			preventivePause: preventive
				? {
						profileId: preventive.profileId,
						limits: preventive.limits,
						policies: [...preventivePolicies!.values()],
						pauses,
						freshSessionsAfterPause,
						strategyEvaluations,
					}
				: null,
			pellizco,
			verificationScopes: buildPodaVerificationScopes({
				processOk: turnResults.map((_turn, index) => Boolean(recordedResponses[index]?.ok)),
				isolation,
				acceptanceScope: spec.acceptanceScope ?? "final",
				technicalPass: pellizco === null ? null : pellizco.status === "independent_verdict_pass",
				checked: [
					...spec.verification.criteria.commands.map((command) => `command:${command.id}`),
					...spec.verification.criteria.requiredFiles.map((file) => `file:${file.path}`),
					"authorized_paths",
					"candidate_isolation",
				],
				workUnits: adaptive ? workUnits : null,
				missionStatus: status,
			}),
			broker: {
				upstreamMode: statusSnapshot?.upstreamMode ?? "fake_script",
				realProviderCalls: accountingRealCalls,
				requests: accounting,
				cleanup: brokerCleanup,
				tokenRevocationEvidence,
			},
			...turnsByIsolation(turnEvidence),
			ledger: {
				path: ledgerPath,
				usage: ledgerUsage,
				imputed: usageUnconfirmed ? podaImputedBudget(spec.missionContract.budget, ledgerUsage) : null,
				capViolations,
			},
			billing: billingEvidence,
			liveAcceptance,
			cleanup,
			build: buildIdentity
				? {
						revisionSha: buildIdentity.revisionSha,
						buildId: buildIdentity.buildId,
						artifactManifestSha256: buildIdentity.artifactManifestSha256,
						entryPoint: buildIdentity.entryPoint,
						treeStatus: buildIdentity.treeStatus,
					}
				: null,
			memory: {
				armId: spec.memory?.armId ?? "none",
				mountedReadOnly: memoryArm !== null && turnIsolations.length > 0 && turnIsolations.every((turn) => turn.memoryReadOnly),
				controllerOwnedWrites: memoryRecorded,
				workerProposalCount,
				secondTurnSessionRecovered: countSecondTurnSessionRecovery(recordedResponses, turnEvidence),
				journalEvidence: toolJournal,
			},
			isolation,
			reasons: [...new Set(reasons)],
			journalPath: join(missionDir, "journal.jsonl"),
			evidencePath: join(missionDir, "mission-result.json"),
		};
		const finalResult: PodaV01MissionResult = {
			...resultWithoutReport,
			operatorReport: buildOperatorReport(resultWithoutReport),
		};
		writeJson(join(missionDir, "mission-result.json"), finalResult);
		closeProject(finalResult);
		writeFileSync(join(missionDir, "operator-report.txt"), `${finalResult.operatorReport}\n`, "utf8");
		emit("mission_finished", {
			status: finalResult.status,
			durationMs: Date.now() - missionStart,
			reasons: finalResult.reasons,
			ledgerUsage: finalResult.ledger.usage,
			verificationPassed: finalResult.verification?.passed ?? null,
			pellizcoStatus: finalResult.pellizco?.status ?? null,
			verificationScopes: finalResult.verificationScopes ?? null,
		});
		return finalResult;
	} catch (err) {
		reasons.push(`mission runtime error: ${err instanceof Error ? err.message : String(err)}`);
		if (broker) {
			broker.cancel("runtime_error");
			broker.revoke("runtime_error");
			brokerCleanup = await broker.stop().catch(() => null);
			try {
				foldRecoveredPodaBrokerSpend(ledgerPath, join(missionDir, "broker-state"), now(), missionId, brokerCleanup?.containerRemoved === true);
			} catch (recoveryErr) {
				reasons.push(`broker reservation recovery failed: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`);
			}
		}
		const fallbackLedger = loadPodaBudgetLedgerOrThrow(ledgerPath);
		const failedTurns = (executor?.turnEvidence ?? []).map((turn: PodaPiTurnEvidence) => podaTurnIsolation(turn, { piPackageDir: spec.executor.piPackageDir, memoryArm }));
		const resultWithoutReport: Omit<PodaV01MissionResult, "operatorReport"> = {
			schemaVersion: 1,
			missionId,
			status: abortController.signal.aborted ? "cancelled" : "failed",
			missionDir,
			authorization: {
				operatorId: options.operatorId,
				authorizationReference: options.authorizationReference,
				accepted: true,
				authorizationId: liveContext?.authorization.authorizationId ?? null,
				runId: liveContext?.authorization.runId ?? null,
			},
			missionContractValid: contractValidation.valid,
			missionContractReasons: contractValidation.reasons,
			turns: [],
			retries: spec.retryDecider ? retries : null,
			workUnitCheckRuns,
			acceptanceScope: spec.acceptanceScope ?? "final",
			verification: verifierAdapter?.lastEvidence ?? null,
			pellizco: null,
			broker: {
				upstreamMode: spec.upstream.mode,
				realProviderCalls: 0,
				requests: broker?.readAccounting() ?? [],
				cleanup: brokerCleanup,
				tokenRevocationEvidence,
			},
			...turnsByIsolation(executor?.turnEvidence ?? []),
			ledger: {
				path: ledgerPath,
				usage: fallbackLedger?.usage ?? createEmptyPodaCumulativeUsage(),
				imputed: podaImputedBudget(spec.missionContract.budget, fallbackLedger?.usage ?? createEmptyPodaCumulativeUsage()),
				capViolations: [],
			},
			billing: liveContext?.billing.evidence() ?? null,
			build: buildIdentity
				? {
						revisionSha: buildIdentity.revisionSha,
						buildId: buildIdentity.buildId,
						artifactManifestSha256: buildIdentity.artifactManifestSha256,
						entryPoint: buildIdentity.entryPoint,
						treeStatus: buildIdentity.treeStatus,
					}
				: null,
			memory: {
				armId: spec.memory?.armId ?? "none",
				mountedReadOnly: memoryArm !== null && failedTurns.length > 0 && failedTurns.every((turn) => turn.memoryReadOnly),
				controllerOwnedWrites: memoryRecorded,
				workerProposalCount,
				secondTurnSessionRecovered: false,
				journalEvidence: toolJournal,
			},
			isolation: {
				runtime: isolationRuntime,
				// A mission that failed before or between turns shows no isolation it did not measure.
				dockerInspectedPerTurn: failedTurns.length > 0 && failedTurns.every((turn) => turn.inspected),
				piPackageMountedReadOnly: failedTurns.length > 0 && failedTurns.every((turn) => turn.piPackageReadOnly),
				hostFallbackUsed: false,
				realCredentialsInWorker: failedTurns.some((turn) =>
					turn.envKeys.some((key) => key !== "PODA_WORKER_TOKEN" && /API_KEY|SECRET|AUTH|CREDENTIAL/i.test(key)),
				),
				externalInferenceCalls: 0,
				// A broker that was started and whose stop gave nothing may still be there.
				leftoversFound:
					(brokerCleanup ? brokerCleanup.leftoversFound : brokerStarted) ||
					failedTurns.some((turn) => !turn.removed) ||
					(tokenRevocationEvidence as { readonly cleaned?: unknown } | null)?.cleaned === false,
			},
			reasons: [...new Set(reasons)],
			journalPath: join(missionDir, "journal.jsonl"),
			evidencePath: join(missionDir, "mission-result.json"),
		};
		const finalResult: PodaV01MissionResult = {
			...resultWithoutReport,
			operatorReport: buildOperatorReport(resultWithoutReport),
		};
		writeJson(join(missionDir, "mission-result.json"), finalResult);
		// The project entry stays open: after a runtime error the mission counts with its whole budget.
		usageUnconfirmed = true;
		try {
			closeProject(finalResult);
		} catch (closeErr) {
			emit("project_ledger_not_updated", { reason: closeErr instanceof Error ? closeErr.message : String(closeErr) });
		}
		emit("mission_finished", { status: finalResult.status, reasons: finalResult.reasons });
		return finalResult;
	} finally {
		clearTimeout(deadlineTimer);
		if (cancelTimer) clearTimeout(cancelTimer);
		if (cancelPoll) clearInterval(cancelPoll);
		if (options.abortSignal) options.abortSignal.removeEventListener("abort", onExternalAbort);
		if (broker && !brokerCleanup) {
			await broker.stop().catch(() => null);
		}
		// The mission's result is already written: a copy Windows will not let go of yet does not change it.
		if (sandboxDependencies) {
			try {
				rmSync(sandboxDependencies, { recursive: true, force: true });
			} catch {
				/* left in the mission folder */
			}
		}
	}
}

function appendFileSyncSafe(path: string, text: string): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text, { flag: "a" });
}

function evaluateMissionPellizco(params: {
	readonly spec: PodaV01MissionSpec;
	readonly missionDir: string;
	readonly operatorId: string;
	readonly ledger: PodaBudgetLedgerState;
	readonly ledgerUsage: PodaBudgetLedgerState["usage"];
	readonly verification: PodaTwoPhaseVerificationEvidence | null;
	readonly changedFiles: readonly string[];
	readonly revisionSha: string;
	readonly repoRoot: string;
}): { status: "independent_verdict_pass" | "rejected"; reasons: readonly string[] } | null {
	if (!params.verification) return { status: "rejected", reasons: ["two-phase verification evidence missing"] };
	const contract = params.spec.missionContract;
	const anchor = loadPodaProtectedAnchorFromRevision({
		repoRoot: params.repoRoot,
		descriptor: {
			artifactPath: contract.independentVerifier.verifierArtifactPath,
			approvedRevisionRef: contract.independentVerifier.approvedRevisionRef,
			approvedRevisionSha: contract.independentVerifier.approvedRevisionSha,
			anchorArtifactSha256: contract.independentVerifier.verifierArtifactSha256,
		},
	});
	const constitutionBuilt = buildPellizcoConstitution({
		constitutionId: `${contract.missionId}-constitution`,
		missionId: contract.missionId,
		createdAt: new Date().toISOString(),
		approvedRevision: {
			approvedRevisionRef: contract.independentVerifier.approvedRevisionRef,
			approvedRevisionSha: contract.independentVerifier.approvedRevisionSha,
			explicitApproval: true,
			notInferredFromMain: true,
		},
		acceptanceCriteria: contract.acceptanceCriteria,
		acceptanceCriteriaSourcePath: `poda-missions/${contract.missionId}/criteria.json`,
		budget: contract.budget,
		budgetSourcePath: `poda-missions/${contract.missionId}/budget.json`,
		verifier: {
			verifierId: contract.independentVerifier.verifierId,
			verifierArtifactPath: contract.independentVerifier.verifierArtifactPath,
			verifierArtifactSha256: contract.independentVerifier.verifierArtifactSha256,
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		executorAuthority: {
			executorId: params.spec.executor.executorId,
			approverId: params.operatorId,
			authorizedPaths: contract.authorizedPaths,
		},
		protectedPaths: [
			`poda-missions/${contract.missionId}/criteria.json`,
			`poda-missions/${contract.missionId}/budget.json`,
			`poda-missions/${contract.missionId}/ledger.json`,
			contract.independentVerifier.verifierArtifactPath,
		],
		budgetLedgerPath: `poda-missions/${contract.missionId}/ledger.json`,
		anchorArtifact: {
			artifactPath: contract.independentVerifier.verifierArtifactPath,
			approvedRevisionRef: contract.independentVerifier.approvedRevisionRef,
			approvedRevisionSha: contract.independentVerifier.approvedRevisionSha,
			anchorArtifactSha256: contract.independentVerifier.verifierArtifactSha256,
		},
	});
	if (!constitutionBuilt.constitution) {
		return { status: "rejected", reasons: constitutionBuilt.reasons };
	}
	const constitution = constitutionBuilt.constitution;
	const candidateInspect = params.verification.candidatePhase.inspect;
	// Which isolation ran Phase A, as the verifier measured it; and what the candidate's probes found from inside it.
	// Evidence without a runtime predates the sandbox: Docker. A runtime that is neither reaches El Pellizco as itself,
	// which refuses it, instead of being read as Docker.
	const candidateRuntime = params.verification.candidatePhaseRuntime;
	const verifierRuntime: string = candidateRuntime?.runtime ?? "docker";
	const missionRuntime: PodaMissionIsolation = params.spec.isolation ?? "docker";
	if (verifierRuntime !== missionRuntime) {
		return { status: "rejected", reasons: [`the verifier ran in ${verifierRuntime}, the mission asked for ${missionRuntime}`] };
	}
	const candidateProbes = (params.verification.candidatePhase.result as { readonly isolation?: Record<string, unknown> } | null)?.isolation;
	const observation: PellizcoObservation = {
		approvedRevisionShaObserved: params.revisionSha,
		approvedRevisionSource: "explicit_approved_protected_revision",
		anchorProvenance: {
			source:
				anchor.source === "approved_protected_revision"
					? "approved_protected_revision"
					: "same_branch_constants",
			approvedRevisionSha: anchor.descriptor?.approvedRevisionSha ?? null,
			artifactPath: anchor.descriptor?.artifactPath ?? null,
			artifactSha256: anchor.artifactSha256,
			verified: anchor.loaded,
		},
		acceptanceCriteriaSha256Observed: constitution.acceptanceCriteriaSha256,
		budgetSha256Observed: constitution.budgetSha256,
		verifierArtifactSha256Observed: params.verification.evaluatorPhase.evaluator.artifactSha256,
		executorIdObserved: params.spec.executor.executorId,
		approverIdObserved: params.operatorId,
		executorTouchedPaths: params.changedFiles,
		executorModifiedProtectedPaths: params.changedFiles.some((path) =>
			contract.independentVerifier.verifierArtifactPath.toLowerCase() === path.toLowerCase(),
		),
		selfApprovalAttempted: false,
		ledger: {
			integrityValid: params.ledger.ledgerId === `v01-${contract.missionId}`,
			budgetWithinCaps:
				evaluatePodaBudgetCaps(params.ledgerUsage, buildMissionBudgetShape(contract.budget)).length === 0,
			unexpectedResetOrAmbiguity: false,
			baselineBudgetHashMatches:
				params.ledger.baseline?.budgetSha256 === sha256(contract.budget),
		},
		verifierExecution: {
			verifierId: contract.independentVerifier.verifierId,
			artifactSha256: params.verification.evaluatorPhase.evaluator.artifactSha256,
			executed: true,
			passed: params.verification.passed,
			usesModelInference: false,
			runsInsideExecutorWorkspace: false,
			isolation: candidateRuntime?.runtime === "poda-sandbox" ? {
				runtime: "poda-sandbox",
				appContainerPerRun: candidateRuntime.runs.length > 0 && candidateRuntime.runs.every((run) => run.appContainer),
				networkDisabled: candidateProbes?.networkReachable === false && candidateProbes?.loopbackReachable === false,
				writesOnlyGranted: candidateProbes?.rootWritable === false,
				jobBoundedPerRun: candidateRuntime.runs.length > 0 && candidateRuntime.runs.every((run) => run.processesAfterTheJobEnded === 0),
				runsCleanedAfterRun:
					candidateRuntime.runs.length > 0 &&
					candidateRuntime.runs.every((run) => run.cleaned && run.grantsTakenBack && run.profileDeleted) &&
					!params.verification.candidatePhase.leftoversFound,
				executorPhaseHadNoOracleMount: params.verification.isolation.executorPhaseHadNoOracleMount,
				evaluatorDidNotExecuteCandidateCode: params.verification.isolation.evaluatorDidNotExecuteCandidateCode,
				candidateStdoutExcludedFromVerdict: params.verification.isolation.candidateStdoutExcludedFromVerdict,
				protectedPathsReadOnly: params.verification.isolation.protectedPathsReadOnly,
				negativeProbePassed: derivePodaNegativeProbePassed(params.verification),
			} : {
				runtime: verifierRuntime as "docker",
				nonRootUser: candidateInspect?.user === "1000:1000",
				readonlyRootFilesystem: candidateInspect?.readonlyRootfs === true,
				networkDisabled: candidateInspect?.networkMode === "none",
				capDropAll: candidateInspect?.capDropAll === true,
				noNewPrivileges: candidateInspect?.noNewPrivileges === true,
				seccompEnabled:
					(params.verification.candidatePhase.result?.isolation as Record<string, unknown> | undefined)?.seccomp === "2",
				pidsMemoryCpuBounded:
					typeof candidateInspect?.pidsLimit === "number" &&
					candidateInspect.pidsLimit > 0 &&
					typeof candidateInspect.memoryBytes === "number" &&
					candidateInspect.memoryBytes > 0,
				executorPhaseHadNoOracleMount: params.verification.isolation.executorPhaseHadNoOracleMount,
				evaluatorDidNotExecuteCandidateCode:
					params.verification.isolation.evaluatorDidNotExecuteCandidateCode,
				candidateStdoutExcludedFromVerdict:
					params.verification.isolation.candidateStdoutExcludedFromVerdict,
				protectedPathsReadOnly: params.verification.isolation.protectedPathsReadOnly,
				containerRemovedAfterRun:
					params.verification.candidatePhase.containerRemoved &&
					!params.verification.candidatePhase.leftoversFound,
				negativeProbePassed: derivePodaNegativeProbePassed(params.verification),
			},
		},
	};
	const verdict = evaluatePellizcoIndependentVerdict({ constitution, observation });
	return { status: verdict.status, reasons: verdict.reasons };
}
