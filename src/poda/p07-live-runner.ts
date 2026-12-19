/**
 * PODA P07.2 — prepared LIVE runner for the future P07-A service-window block.
 *
 * NOT EXECUTED and NOT AUTHORIZED by P07.2. The default public policy is v1
 * (blocked by unknown CommandCode revision); v2-proposal is inactive. The live
 * gate refuses both until a reviewed, explicitly activated policy, active
 * budget and explicit operator authorization are supplied.
 *
 * No simulated transport override is accepted. The only permitted executor is
 * the real Pi adapter with a real spawn path (testCommandOverride forbidden).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { QuotaSnapshot } from "../types.js";
import type {
	PodaConversationTurn,
	PodaExecutorAdapter,
} from "./types.js";
import { PodaController } from "./controller.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import {
	DEFAULT_ADVISOR_POLICY,
	readExperienceRecords,
	type RouteCandidate,
} from "../routing-advisor.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	RealStockExecutorAdapter,
	type RealStockExecutorConfig,
} from "./real-executor.js";
import {
	getP051PiProviderConfig,
	resolveLocalCommandCodeKeyForCapsule,
} from "./p05-1-continuity-pilot.js";
import { createControlPlaneQuotaSnapshotReader } from "./p05-3-control-plane.js";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_A_RUN_ORDER,
	P07_EXECUTOR,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_POLICY_VERSION,
	P07_PROFILES,
	P07_SERVICE_WINDOW_PROVENANCE,
	P07_TASK_IDS,
	P07_VERIFIER_ID,
	assertP07RunIsolation,
	createEmptyP07BlockUsage,
	evaluateP07BlockStart,
	evaluateP07BlockUsageCaps,
	evaluateP07RevisionGate,
	evaluateP07TaskRunUsage,
	p07RunKey,
	sha256P07Text,
	type P07ProfileId,
	type P07RevisionObservation,
	type P07TaskId,
	type P07TaskRunUsage,
} from "./p07-policy.js";
import {
	P07_APPROVED_CONTROL_ANCHORS,
	evaluateP07AnchorBinding,
	verifyP07ApprovedAnchorsMatchCurrent,
	type P07AnchoredLiveAuthorization,
	type P07ApprovedControlAnchors,
} from "./p07-approved-controls.js";
import {
	captureP07FrozenControlIntegrity,
	compareP07FrozenControlIntegrity,
	computeP07BudgetSha256,
	computeP07VerifierArtifactSha256,
	evaluateP07PerTurnSkillArtifactIntegrity,
} from "./p07-control-integrity.js";
import {
	captureP07LiveHostTurnFingerprint,
	compareP07LiveHostTurnFingerprints,
	observeP07LiveHostContext,
	type P07LiveHostContext,
} from "./p07-host-controls.js";
import {
	evaluateP07EffectiveIsolation,
	type P07IsolationObservation,
} from "./p07-isolation.js";
import {
	computePodaConservativeTurnLimits,
	computePodaRemainingAllowance,
	evaluatePodaBudgetStart,
	initializePodaBudgetLedger,
	loadPodaBudgetLedgerOrThrow,
	quotaBaselineFromSnapshot,
	readPodaQuotaWindows,
	recordPodaBudgetUsageDelta,
	reconcilePodaQuotaWindowTransition,
	savePodaBudgetLedger,
	addPodaBudgetIssue,
	evaluatePodaBudgetCaps,
	evaluatePodaBudgetIssues,
	type PodaBudgetLedgerState,
} from "./poda-budget-ledger.js";
import {
	P07A_POLICY_V2_PROPOSAL_VERSION,
} from "./p07-policy-v2-proposal.js";
import {
	P07_ASSISTANCE_SKILL_SHA256,
	P07_FROZEN_PROFILE_MANIFESTS,
	buildP07CatalogForRun,
	buildP07EffectiveInterventionManifest,
	planP07ProfileForTask,
	verifyP07PlanAgainstProfileManifest,
	type P07EffectiveInterventionManifest,
} from "./p07-ablation.js";
import {
	P07_TASKS,
	applyP07ExternalModification,
	createP07IndependentVerifier,
	createP07TaskFixture,
	verifyP07TaskDetailed,
} from "./p07-tasks.js";
import {
	buildP07RouteCandidate,
	buildP07TurnInstrumentation,
} from "./p07-runner.js";
import {
	appendP07ShadowProposal,
	buildP07ShadowProposal,
	readP07ShadowProposals,
	verifyP07ShadowProposalIntegrity,
	type P07ShadowProposalRecord,
} from "./p07-shadow.js";
import {
	buildSupervisedExperienceCorpus,
	generateSupervisedProposals,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import {
	appendExternalVerificationReconciliation,
	createExternalVerificationReconciliationRecord,
	readExternalVerificationReconciliations,
} from "./prediction-circuit.js";
import { getVerificationReconciliationStorePath } from "./stores.js";
import {
	buildP06VerificationSummary,
	normalizeP06Verification,
	type P06ActivityAccounting,
	type P06CacheSummary,
	type P06VerificationSummary,
} from "./p06-instrumentation.js";
import { checkP06WorkerEnvCredentialIsolation } from "./p06-runner.js";
import {
	buildP07SkillLifecycleRecord,
	type P07SkillLifecycleRecord,
} from "./p07-skill-audit.js";
import {
	buildP07ServiceIdentitySnapshot,
	collectP07CommandCodeCatalogEvidence,
	compareP07ResponseIdentityStability,
	compareP07ServiceIdentitySnapshots,
	extractP07PiAssistantResponseMetadata,
	findP07LatestPiSessionFile,
	readP07PiSessionEntries,
	responseIdentitySignatureFromMetadata,
	validateP07ServiceIdentitySnapshot,
	type P07CommandCodeCatalogEvidence,
	type P07PiAssistantResponseMetadata,
	type P07ServiceIdentitySnapshot,
} from "./p07-service-identity.js";

export interface P07LiveActivePolicy {
	readonly policyVersion: string;
	readonly status: "active";
	readonly liveExecutionAuthorized: true;
	readonly unknownRevisionServiceWindowAllowed: true;
	readonly serviceWindowRulesAccepted: true;
	readonly acknowledgesUnobservableSilentUpdate: true;
	readonly noPromotionFromServiceWindowExperiences: true;
	readonly serviceWindowProvenance: typeof P07_SERVICE_WINDOW_PROVENANCE;
	readonly descriptiveAnalysisOnly: true;
	readonly mandatoryControls: readonly string[];
	readonly taskOrders: typeof P07_A_POLICY.tasks.orders;
	readonly turnsPerTaskRun: 2;
	readonly budget: typeof P07_A_BUDGET;
}

export type P07LiveAuthorization = P07AnchoredLiveAuthorization;

export interface P07LiveProviderBinding {
	readonly accountLabel: string;
	readonly subscriptionLabel: string;
	readonly credentialEnvIsolationVerified: boolean;
	readonly harnessVersion: string;
	readonly tariffVerifiedAt: string;
}

/**
 * Operational LIVE entry options. Deliberately contains no collector, clock,
 * transport or test-adapter injection points.
 */
export interface P07LiveRunOptions {
	readonly rootDir: string;
	readonly budgetActivated: boolean;
	readonly authorization: P07LiveAuthorization;
	readonly activePolicy: P07LiveActivePolicy;
	readonly observedRevision: P07RevisionObservation;
	readonly providerBinding: P07LiveProviderBinding;
	readonly quotaControlPlane: {
		readonly dir: string;
		readonly account: string;
	};
}

export interface P07LiveActivationGateResult {
	readonly allowed: boolean;
	readonly reasons: string[];
	readonly checks: Record<string, boolean>;
	readonly unknownRevisionServiceWindow: boolean;
	readonly silentUnobservableUpdateCaveat: string;
}

const P07_LIVE_SILENT_UPDATE_CAVEAT =
	"Unknown effective revision is not declared pinned; a bounded service window can only compare observable metadata, and a silent unobservable upstream update may still occur." as const;

export function evaluateP07LiveActivationGate(input: {
	authorization?: P07LiveAuthorization | null;
	activePolicy?: P07LiveActivePolicy | null;
	observedRevision?: P07RevisionObservation | null;
	budgetActivated?: boolean;
	providerBinding?: P07LiveProviderBinding | null;
	hostContext?: P07LiveHostContext | null;
	/** Pure-gate fixture override only; operational runP07LiveBlock never accepts this from callers. */
	approvedAnchors?: P07ApprovedControlAnchors;
	hostIsolation?: P07IsolationObservation | null;
}): P07LiveActivationGateResult {
	const reasons: string[] = [];
	const auth = input.authorization ?? null;
	const policy = input.activePolicy ?? null;
	const observed = input.observedRevision ?? null;
	const budgetActivated = input.budgetActivated === true;
	const host = input.hostContext ?? null;
	const binding = input.providerBinding ?? null;

	if (!auth) reasons.push("explicit operator authorization object is required");
	if (!policy) reasons.push("explicit reviewed and activated live policy object is required");
	if (!observed) reasons.push("non-generative observed revision observation is required");
	if (!budgetActivated) reasons.push("frozen P07 budget is not activated");

	const authRef = auth?.authorizationReference?.trim() ?? "";
	const runId = auth?.runId?.trim() ?? "";
	const operator = auth?.operator?.trim() ?? "";
	const authorizedAt = auth?.authorizedAt?.trim() ?? "";
	if (!authRef) reasons.push("authorizationReference missing");
	if (!runId) reasons.push("authorized RunId missing");
	if (!operator) reasons.push("operator missing");
	if (!authorizedAt || !Number.isFinite(Date.parse(authorizedAt))) {
		reasons.push("authorizedAt must be an ISO timestamp");
	}

	const isV1 = policy?.policyVersion === P07_POLICY_VERSION;
	const isProposal =
		policy?.policyVersion === P07A_POLICY_V2_PROPOSAL_VERSION ||
		(policy?.policyVersion ?? "").toLowerCase().includes("proposal");
	if (isV1) {
		reasons.push("p07a-policy/v1 remains blocked by unknown CommandCode effective model revision");
	}
	if (isProposal) {
		reasons.push("v2 proposal is inactive; independent review and activation are required first");
	}
	if (policy) {
		if (policy.status !== "active") reasons.push("active policy status is required");
		if (policy.liveExecutionAuthorized !== true) reasons.push("active policy must authorize live execution");
		if (policy.unknownRevisionServiceWindowAllowed !== true) {
			reasons.push("active policy must explicitly allow bounded unknown-revision service window");
		}
		if (policy.serviceWindowRulesAccepted !== true) reasons.push("service-window rules not accepted");
		if (policy.acknowledgesUnobservableSilentUpdate !== true) {
			reasons.push("active policy must acknowledge possible unobservable silent updates");
		}
		if (policy.noPromotionFromServiceWindowExperiences !== true) {
			reasons.push("active policy must forbid promotion from service-window experiences");
		}
		if (policy.serviceWindowProvenance !== P07_SERVICE_WINDOW_PROVENANCE) {
			reasons.push("active policy must record service_window_unpinned provenance");
		}
		if (policy.descriptiveAnalysisOnly !== true) {
			reasons.push("active policy must restrict service-window analysis to descriptive-only");
		}
		if (JSON.stringify(policy.budget) !== JSON.stringify(P07_A_BUDGET)) {
			reasons.push("active policy budget differs from frozen P07.1 budget");
		}
		if (
			JSON.stringify([...policy.mandatoryControls].sort()) !==
			JSON.stringify([...P07_MANDATORY_CONTROLS].sort())
		) {
			reasons.push("active policy mandatory controls differ from frozen P07 mandatory controls");
		}
		if (JSON.stringify(policy.taskOrders) !== JSON.stringify(P07_A_POLICY.tasks.orders)) {
			reasons.push("active policy changes frozen task/profile order");
		}
		if (policy.turnsPerTaskRun !== 2) reasons.push("active policy changes two-turn task-run rule");
		if (auth && policy.policyVersion !== auth.policyVersion) {
			reasons.push("authorization policyVersion does not match active policy");
		}
	}
	if (!host) {
		reasons.push("observable host control context is required (no injected clock/collector)");
	} else {
		if (!host.observedHeadCommitSha) {
			reasons.push(
				`real git HEAD commit SHA not observed: ${host.headCommitObservationError ?? "unknown error"}`,
			);
		}
		if (!host.piVersion.observed || host.piVersion.version !== P07_EXECUTOR.cliVersion) {
			reasons.push(
				`observed Pi package version must be ${P07_EXECUTOR.cliVersion}, got ${host.piVersion.version ?? "unobserved"} (read from package metadata without executing CLI)`,
			);
		}
		if (!host.commandCodeCliVersion.observed || !host.commandCodeCliVersion.version) {
			reasons.push("CommandCode CLI package version could not be observed read-only");
		}
		if (!host.commandCodeConfig.observed || !host.commandCodeConfig.sha256) {
			reasons.push("CommandCode config fingerprint was not observed");
		}
		if (!host.commandCodeCredential.available) {
			reasons.push("CommandCode credential was not observed available in memory");
		}
		if (host.commandCodeCredential.parentEnvHasCommandCodeApiKey) {
			reasons.push(
				"parent environment exposes COMMANDCODE_API_KEY; only ephemeral in-memory capsule injection is permitted",
			);
		}
		if (!host.credentialEnvIsolation.isolated) {
			reasons.push(
				`development credential env isolation failed: ${host.credentialEnvIsolation.forbiddenKeysDetected.join(",")}`,
			);
		}
	}
	if (!binding) {
		reasons.push("provider binding is required");
	} else {
		if (!binding.credentialEnvIsolationVerified) {
			reasons.push("providerBinding.credentialEnvIsolationVerified is false");
		}
		if (!binding.accountLabel.trim() || !binding.subscriptionLabel.trim()) {
			reasons.push("sanitized account/subscription labels required");
		}
		if (binding.harnessVersion !== P07_EXECUTOR.cliVersion) {
			reasons.push(`providerBinding harnessVersion must be ${P07_EXECUTOR.cliVersion}`);
		}
		if (host && host.piVersion.observed && host.piVersion.version !== binding.harnessVersion) {
			reasons.push("providerBinding harnessVersion differs from observed Pi package version");
		}
		if (!binding.tariffVerifiedAt.trim() || !Number.isFinite(Date.parse(binding.tariffVerifiedAt))) {
			reasons.push("providerBinding tariffVerifiedAt must be an ISO timestamp");
		}
	}
	const anchorBinding = evaluateP07AnchorBinding({
		authorization: auth,
		activePolicy: policy,
		hostContext: host,
		anchors: input.approvedAnchors ?? P07_APPROVED_CONTROL_ANCHORS,
	});
	if (!anchorBinding.allowed) reasons.push(...anchorBinding.reasons);

	const isolationObservation = input.hostIsolation ?? host?.isolation ?? null;
	const isolationCheck = evaluateP07EffectiveIsolation(isolationObservation);
	if (!isolationCheck.effective) {
		reasons.push(
			`effective process isolation required for LIVE (capsule config isolation is insufficient): ${isolationCheck.reasons.join("; ")}`,
		);
	}
	const unknownRevisionServiceWindow =
		observed?.revisionStatus === "unknown" || observed?.effectiveRevision === null;
	const revisionCheck = evaluateP07RevisionGate(
		{
			requestedModelAlias: observed?.requestedModelAlias ?? P07_EXECUTOR.requestedModel,
			effectiveRevision: observed?.effectiveRevision ?? null,
			revisionStatus: observed?.revisionStatus ?? "unknown",
			pinningDeclaration: unknownRevisionServiceWindow ? "not_pinned_unknown" : "pinned",
		},
		observed ?? {
			requestedModelAlias: P07_EXECUTOR.requestedModel,
			effectiveRevision: null,
			revisionStatus: "unknown",
			source: "missing",
			observedAt: new Date(0).toISOString(),
			liveInferenceUsed: false,
		},
	);
	if (observed?.liveInferenceUsed) {
		reasons.push("revision observation must not use generative inference");
	}
	if (!unknownRevisionServiceWindow && !revisionCheck.allowed) {
		reasons.push(...revisionCheck.reasons);
	}
	if (
		unknownRevisionServiceWindow &&
		policy &&
		(policy.status !== "active" || policy.unknownRevisionServiceWindowAllowed !== true)
	) {
		reasons.push("unknown revision requires bounded service-window activation and no pinned claim");
	}
	const checks = {
		explicit_authorization: Boolean(auth && authRef && runId && operator && authorizedAt),
		explicit_budget_activation: budgetActivated,
		active_reviewed_policy: Boolean(policy && policy.status === "active" && !isV1 && !isProposal && policy.liveExecutionAuthorized),
		unknown_revision_not_declared_pinned: unknownRevisionServiceWindow
			? policy?.unknownRevisionServiceWindowAllowed === true
			: true,
		budget_exact_preserved: Boolean(policy && JSON.stringify(policy.budget) === JSON.stringify(P07_A_BUDGET)),
		mandatory_controls_preserved: Boolean(
			policy &&
				JSON.stringify([...policy.mandatoryControls].sort()) ===
					JSON.stringify([...P07_MANDATORY_CONTROLS].sort()),
		),
		frozen_order_preserved: Boolean(policy && JSON.stringify(policy.taskOrders) === JSON.stringify(P07_A_POLICY.tasks.orders)),
		revision_observation_non_generative: observed ? observed.liveInferenceUsed === false : false,
		host_controls_observed: Boolean(host && host.piVersion.observed && host.commandCodeConfig.observed),
		anchored_authorization_binding: anchorBinding.allowed,
		effective_process_isolation: isolationCheck.effective,
		...anchorBinding.checks,
	};
	return {
		allowed: reasons.length === 0,
		reasons: [...new Set(reasons)],
		checks,
		unknownRevisionServiceWindow,
		silentUnobservableUpdateCaveat: P07_LIVE_SILENT_UPDATE_CAVEAT,
	};
}

export function evaluateP07LiveExecutorTransport(
	adapter: PodaExecutorAdapter | null | undefined,
): { allowed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!adapter) {
		reasons.push("executor adapter missing");
		return { allowed: false, reasons };
	}
	if (!(adapter instanceof RealStockExecutorAdapter)) {
		reasons.push("only RealStockExecutorAdapter is permitted in LIVE mode; simulated/wrapper adapters are forbidden");
		return { allowed: false, reasons };
	}
	if (adapter.harness !== "pi") {
		reasons.push(`LIVE P07 executor must be Pi, got ${adapter.harness}`);
	}
	if (adapter.usesTestCommandOverride()) {
		reasons.push("testCommandOverride/simulated transport is forbidden in LIVE mode");
	}
	return { allowed: reasons.length === 0, reasons };
}

export interface P07LiveBlockPlan {
	readonly schemaVersion: 1;
	readonly mode: "LIVE_PREPARED_NOT_AUTHORIZED";
	readonly currentPolicyState: {
		readonly v1PolicyVersion: string;
		readonly v1LiveExecutionAuthorized: false;
		readonly v2ProposalVersion: string;
		readonly v2ProposalActive: false;
	};
	readonly runs: ReadonlyArray<{
		readonly order: number;
		readonly taskId: P07TaskId;
		readonly profileId: P07ProfileId;
		readonly turns: 2;
		readonly externalModificationPath: string;
	}>;
	readonly budget: typeof P07_A_BUDGET;
	readonly cumulativeBudgetPolicy: {
		readonly oneBaselineAndLedgerPerBlock: true;
		readonly neverResetBetweenTaskRuns: true;
		readonly remainingBudgetPerTurn: true;
		readonly conservativeUpperBoundsWhenAmbiguous: true;
		readonly stopOnAmbiguousMeasurementOrUnreconciledWindowReset: true;
	};
	readonly deadlinePolicy: {
		readonly globalDeadlineMs: number;
		readonly includesPreparationQueriesCoordinationExecutionVerification: true;
		readonly networkTimeouts: true;
		readonly remainingTimePerTurn: true;
		readonly cancellationAndDescendantStopVerified: true;
	};
	readonly transportPolicy: {
		readonly realPiRequired: true;
		readonly simulatedTransportForbidden: true;
		readonly testCommandOverrideForbidden: true;
	};
	readonly sessionPolicy: {
		readonly independentSessionPerTaskRun: true;
		readonly persistentAcrossTwoTurns: true;
		readonly neverSharedAcrossProfilesOrTasks: true;
	};
	readonly metadataPolicy: {
		readonly checkBeforeAndAfterEveryTaskRun: true;
		readonly hostIdentityConfigCredentialObserved: true;
		readonly stopOnIdentityConfigurationRevisionOrFallbackChange: true;
		readonly silentUnobservableUpdateMayStillOccur: true;
	};
	readonly isolationPolicy: {
		readonly preferredMode: "effective_process_isolation";
		readonly capsuleConfigurationIsolation: "stock_with_residuals";
		readonly osKernelSandboxActive: false;
		readonly effectiveProcessIsolationRequired: true;
		readonly dockerDesktopReuseOperatorAuthorizationRequired: true;
		readonly oracleOutsideWorkspace: true;
		readonly distinctWorkspaceStateHomeIduEngramPerRun: true;
	};
	readonly provenancePolicy: {
		readonly provenanceClass: typeof P07_SERVICE_WINDOW_PROVENANCE;
		readonly descriptiveAnalysisOnly: true;
		readonly excludedFromPolicyPromotion: true;
		readonly excludedFromRevisionSpecificLearning: true;
	};
	readonly pairContinuationRule:
		"functional_failure_is_experimental_result_partner_may_complete_only_if_all_controls_clean";
	readonly skillLifecycle: {
		readonly recordMaterializedExposedConsultedAppliedBenefit: true;
		readonly consultationNeverForced: true;
		readonly appliedAndBenefitNotInferredFromSingleTurn: true;
	};
}

export function planP07LiveBlock(): P07LiveBlockPlan {
	return {
		schemaVersion: 1,
		mode: "LIVE_PREPARED_NOT_AUTHORIZED",
		currentPolicyState: {
			v1PolicyVersion: P07_POLICY_VERSION,
			v1LiveExecutionAuthorized: false,
			v2ProposalVersion: P07A_POLICY_V2_PROPOSAL_VERSION,
			v2ProposalActive: false,
		},
		runs: P07_A_RUN_ORDER.map((r) => ({
			order: r.order,
			taskId: r.taskId,
			profileId: r.profileId,
			turns: 2 as const,
			externalModificationPath: P07_TASKS[r.taskId].externalModificationPath,
		})),
		budget: P07_A_BUDGET,
		cumulativeBudgetPolicy: {
			oneBaselineAndLedgerPerBlock: true,
			neverResetBetweenTaskRuns: true,
			remainingBudgetPerTurn: true,
			conservativeUpperBoundsWhenAmbiguous: true,
			stopOnAmbiguousMeasurementOrUnreconciledWindowReset: true,
		},
		deadlinePolicy: {
			globalDeadlineMs: P07_A_BUDGET.block.maxWallClockMs,
			includesPreparationQueriesCoordinationExecutionVerification: true,
			networkTimeouts: true,
			remainingTimePerTurn: true,
			cancellationAndDescendantStopVerified: true,
		},
		transportPolicy: {
			realPiRequired: true,
			simulatedTransportForbidden: true,
			testCommandOverrideForbidden: true,
		},
		sessionPolicy: {
			independentSessionPerTaskRun: true,
			persistentAcrossTwoTurns: true,
			neverSharedAcrossProfilesOrTasks: true,
		},
		metadataPolicy: {
			checkBeforeAndAfterEveryTaskRun: true,
			hostIdentityConfigCredentialObserved: true,
			stopOnIdentityConfigurationRevisionOrFallbackChange: true,
			silentUnobservableUpdateMayStillOccur: true,
		},
		isolationPolicy: {
			preferredMode: "effective_process_isolation",
			capsuleConfigurationIsolation: "stock_with_residuals",
			osKernelSandboxActive: false,
			effectiveProcessIsolationRequired: true,
			dockerDesktopReuseOperatorAuthorizationRequired: true,
			oracleOutsideWorkspace: true,
			distinctWorkspaceStateHomeIduEngramPerRun: true,
		},
		provenancePolicy: {
			provenanceClass: P07_SERVICE_WINDOW_PROVENANCE,
			descriptiveAnalysisOnly: true,
			excludedFromPolicyPromotion: true,
			excludedFromRevisionSpecificLearning: true,
		},
		pairContinuationRule:
			"functional_failure_is_experimental_result_partner_may_complete_only_if_all_controls_clean",
		skillLifecycle: {
			recordMaterializedExposedConsultedAppliedBenefit: true,
			consultationNeverForced: true,
			appliedAndBenefitNotInferredFromSingleTurn: true,
		},
	};
}

export interface P07LiveRunOutcomeClassification {
	readonly classification: "experimental_functional_pass" | "experimental_functional_fail" | "control_failure";
	readonly mayCompletePairedComparison: boolean;
	readonly requiresNewAuthorization: boolean;
	readonly automaticRetryAllowed: false;
	readonly orderChangeAllowed: false;
	readonly reasons: string[];
}

export function evaluateP07LiveRunOutcome(input: {
	verifiedPass: boolean | null;
	processTermination: string | null;
	controlFailureReasons: readonly string[];
	accountingComplete: boolean;
	metadataConsistent: boolean;
	isolationEffective: boolean;
	budgetWithinCaps: boolean;
	quotaHealthy: boolean;
	remainingPairPending: boolean;
}): P07LiveRunOutcomeClassification {
	const controlReasons = [...input.controlFailureReasons];
	if (input.processTermination !== "completed") {
		controlReasons.push(`process termination is ${input.processTermination ?? "unknown"}, not completed`);
	}
	if (input.verifiedPass === null) {
		controlReasons.push("independent verification not executed/unknown");
	}
	if (!input.accountingComplete) controlReasons.push("accounting incomplete");
	if (!input.metadataConsistent) controlReasons.push("observable metadata consistency check failed");
	if (!input.isolationEffective) controlReasons.push("isolation not effective");
	if (!input.budgetWithinCaps) controlReasons.push("budget cap exceeded");
	if (!input.quotaHealthy) controlReasons.push("quota health/reserve check failed");
	if (controlReasons.length > 0) {
		return {
			classification: "control_failure",
			mayCompletePairedComparison: false,
			requiresNewAuthorization: true,
			automaticRetryAllowed: false,
			orderChangeAllowed: false,
			reasons: [...new Set(controlReasons)],
		};
	}
	const classification = input.verifiedPass
		? "experimental_functional_pass"
		: "experimental_functional_fail";
	return {
		classification,
		mayCompletePairedComparison: input.remainingPairPending === true,
		requiresNewAuthorization: false,
		automaticRetryAllowed: false,
		orderChangeAllowed: false,
		reasons: [
			"Functional task failure/pass is a valid experimental result; no automatic retry and frozen order unchanged.",
			"Paired comparison may complete only when every control/security/quota/identity/isolation/accounting invariant is clean.",
		],
	};
}

export interface P07LiveTurnResult {
	readonly turnNumber: 1 | 2;
	readonly controllerSessionId: string | null;
	readonly nativeSessionId: string | null;
	readonly nativeSessionFile: string | null;
	readonly resumed: boolean;
	readonly routeClass: string;
	readonly selectedCandidateId: string | null;
	readonly plannedBackpackFingerprint: string | null;
	readonly deliveredCapabilityIds: readonly string[];
	readonly shadowId: string | null;
	readonly shadowHashSha256: string | null;
	readonly p07ProposalIds: readonly string[];
	readonly experienceId: string | null;
	readonly predictionId: string | null;
	readonly verification: P06VerificationSummary;
	readonly externalReconciliationId: string | null;
	readonly tokens: {
		readonly grossTokens: number;
		readonly newTokens: number;
		readonly cachedInputTokens: number;
		readonly inputTokens: number;
		readonly outputTokens: number;
	};
	readonly skillLifecycle: P07SkillLifecycleRecord;
	readonly responseMetadata: readonly P07PiAssistantResponseMetadata[];
	readonly osIsolation: {
		readonly kernelSandboxActive: false;
		readonly note: string;
	} | null;
	readonly capsuleResiduals: readonly string[];
}

export interface P07LiveTaskRunResult {
	readonly schemaVersion: 1;
	readonly mode: "LIVE";
	readonly provenance: typeof P07_SERVICE_WINDOW_PROVENANCE;
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
	readonly runId: string;
	readonly orderIndex: number;
	readonly executorId: string;
	readonly effectiveManifest: P07EffectiveInterventionManifest;
	readonly turns: readonly P07LiveTurnResult[];
	readonly verification: P06VerificationSummary;
	readonly instrumentation: {
		readonly activity: P06ActivityAccounting;
		readonly cache: P06CacheSummary;
	};
	readonly shadowProposals: readonly P07ShadowProposalRecord[];
	readonly usage: P07TaskRunUsage;
	readonly budgetViolations: readonly string[];
	readonly controlFailureReasons: readonly string[];
	readonly outcome: P07LiveRunOutcomeClassification;
	readonly notes: readonly string[];
}

export interface P07LiveBlockResult {
	readonly schemaVersion: 1;
	readonly executionMode: "LIVE" | "OFFLINE_SIMULATION";
	readonly provenance: typeof P07_SERVICE_WINDOW_PROVENANCE;
	readonly runId: string | null;
	readonly generatedAt: string;
	readonly status: "blocked_before_execution" | "stopped_control_failure" | "completed";
	readonly liveExecutionPerformed: boolean;
	readonly reasons: readonly string[];
	readonly policyVersion: string | null;
	readonly authorizationReference: string | null;
	readonly experimentalWindow: {
		readonly windowId: string | null;
		readonly startedAt: string | null;
		readonly endedAt: string | null;
	} | null;
	readonly identitySnapshots: readonly P07ServiceIdentitySnapshot[];
	readonly responseIdentityStabilities: readonly {
		readonly afterTaskRun: string;
		readonly stable: boolean;
		readonly signatures: readonly string[];
		readonly reasons: readonly string[];
	}[];
	readonly runs: readonly P07LiveTaskRunResult[];
	readonly changedMetadataStops: readonly P07ServiceIdentitySnapshot[];
	readonly controlFailureStops: readonly string[];
	readonly artifactsDir: string | null;
	readonly budgetLedgerPath: string | null;
	readonly budgetLedgerUsage: PodaBudgetLedgerState["usage"] | null;
	readonly budgetLedgerIssues: PodaBudgetLedgerState["issues"] | null;
	readonly note: string;
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function verifierDigest(): string {
	return computeP07VerifierArtifactSha256().sha256 ?? "";
}

/**
 * Builds the real Pi LIVE executor config. It deliberately has no
 * testCommandOverride/simulated transport parameter and cannot construct one.
 * Remaining block/task-run caps and reactive limits are production controls
 * derived from the cumulative block ledger, never test injection hooks.
 */
export function buildP07LiveExecutorConfig(params: {
	workspacePath: string;
	homeDir: string;
	iduHome: string;
	budgetLedgerPath?: string;
	providerBinding: P07LiveProviderBinding;
	quotaReader: () => Promise<QuotaSnapshot>;
	apiKeyEphemeral: string;
	authorizationReference: string;
	remainingCaps?: {
		readonly maxProcessesTotal: number;
		readonly maxCumulativeTokensTotal: number;
		readonly maxCumulativeNewTokensTotal: number;
		readonly maxCumulativeStreamStepEvents: number;
		readonly maxCumulativeWallClockMs: number;
		readonly providerMax5hPp: number;
		readonly providerMaxWeeklyPp: number;
		readonly reactive: {
			readonly maxStreamStepEventsPerTurn: number;
			readonly maxTotalTokensPerTurn: number;
			readonly maxNewTokensPerTurn: number;
			readonly maxWallClockMs: number;
			readonly maxObservedMeteredUsd: number;
		};
	};
	abortSignal?: AbortSignal;
}): RealStockExecutorConfig {
	const caps = params.remainingCaps;
	const preventiveLimits = {
		allowLiveExecution: true,
		liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
		allowedDataClasses: ["D0"] as ["D0"],
		maxProcessesTotal: caps?.maxProcessesTotal ?? P07_A_BUDGET.taskRun.maxGenerativeProcesses,
		maxCumulativeTokensTotal: caps?.maxCumulativeTokensTotal ?? P07_A_BUDGET.taskRun.maxGrossTokens,
		maxCumulativeNewTokensTotal: caps?.maxCumulativeNewTokensTotal ?? P07_A_BUDGET.taskRun.maxNewTokens,
		maxCumulativeStreamStepEvents:
			caps?.maxCumulativeStreamStepEvents ?? P07_A_BUDGET.taskRun.maxNativeActivityEvents,
		maxCumulativeWallClockMs: caps?.maxCumulativeWallClockMs ?? P07_A_BUDGET.taskRun.maxWallClockMs,
		reactiveMaxMeteredUsd: 0,
		providerBillingCapGuaranteed: false as const,
		requirePureStockS0: false,
		minAllowedIsolation: "stock_with_residuals" as const,
		unknownQuotaException: null,
		quotaBudget: {
			reserve5hPct: P07_A_BUDGET.reserve5hPct,
			reserveWeeklyPct: P07_A_BUDGET.reserveWeeklyPct,
			maxExperiment5hPp:
				caps?.providerMax5hPp ?? P07_A_BUDGET.providerCapsPerBlock.commandcode.max5hPp,
			maxExperimentWeeklyPp:
				caps?.providerMaxWeeklyPp ?? P07_A_BUDGET.providerCapsPerBlock.commandcode.maxWeeklyPp,
			conservativeEstimated5hPpPerTurn: 1,
			conservativeEstimatedWeeklyPpPerTurn: 0.5,
		},
	};
	const reactiveLimits = {
		maxStreamStepEventsPerTurn:
			caps?.reactive.maxStreamStepEventsPerTurn ?? P07_A_BUDGET.taskRun.maxNativeActivityEvents,
		maxTotalTokensPerTurn: caps?.reactive.maxTotalTokensPerTurn ?? P07_A_BUDGET.taskRun.maxGrossTokens,
		maxNewTokensPerTurn: caps?.reactive.maxNewTokensPerTurn ?? P07_A_BUDGET.taskRun.maxNewTokens,
		maxWallClockMs: caps?.reactive.maxWallClockMs ?? P07_A_BUDGET.taskRun.maxWallClockMs,
		maxObservedMeteredUsd: caps?.reactive.maxObservedMeteredUsd ?? 0,
	};
	return {
		adapterId: "real-stock:pi:p07-live",
		harness: "pi",
		cliVersion: params.providerBinding.harnessVersion,
		workspacePath: params.workspacePath,
		...(params.budgetLedgerPath ? { budgetLedgerPath: params.budgetLedgerPath } : {}),
		homeDir: params.homeDir,
		iduHome: params.iduHome,
		dataClass: "D0",
		isolatePiAgentDir: true,
		piExposeCompiledBackpackSkills: true,
		piTools: ["read", "edit", "write", "bash"],
		piAgentProviderConfig: getP051PiProviderConfig("COMMANDCODE_API_KEY"),
		ephemeralEnvProvider: () => ({ COMMANDCODE_API_KEY: params.apiKeyEphemeral }),
		stripForeignProviderApiKeys: true,
		quotaKnown: true,
		quotaReader: params.quotaReader,
		...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
		modelAttestation: {
			harness: "pi",
			provider: P07_EXECUTOR.provider,
			model: P07_EXECUTOR.requestedModel,
			endpoint: P07_EXECUTOR.endpoint,
			account: params.providerBinding.accountLabel,
			billingKind: "subscription",
			tariffVerifiedAt: params.providerBinding.tariffVerifiedAt,
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: params.authorizationReference,
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		preventiveLimits,
		reactiveLimits,
		expectedQuotaHarness: "commandcode",
	};
}

function serviceApiVersion(providerBinding: P07LiveProviderBinding): string {
	return `pi-${providerBinding.harnessVersion}`;
}

type P07ExperienceTokens = NonNullable<
	ReturnType<typeof readExperienceRecords>[number]["consumption"]["tokens"]
>;

function conservativeP07TokensFromExperienceTokens(
	tokens: P07ExperienceTokens | null | undefined,
): { ok: boolean; grossTokens: number; newTokens: number; reasons: string[] } {
	if (!tokens) {
		return { ok: false, grossTokens: 0, newTokens: 0, reasons: ["experience token record missing"] };
	}
	const uncertain = tokens.reasoningInclusionUncertain === true;
	if (uncertain) {
		const gross = tokens.grossTokensBounds?.conservativeUpperDisjoint;
		const fresh = tokens.newTokensBounds?.conservativeUpperDisjoint;
		if (
			typeof gross === "number" &&
			Number.isFinite(gross) &&
			gross >= 0 &&
			typeof fresh === "number" &&
			Number.isFinite(fresh) &&
			fresh >= 0
		) {
			return { ok: true, grossTokens: gross, newTokens: fresh, reasons: [] };
		}
		return {
			ok: false,
			grossTokens: 0,
			newTokens: 0,
			reasons: ["reasoning inclusion uncertain but conservative token upper bounds are missing"],
		};
	}
	const gross = tokens.grossTokens;
	const fresh = tokens.newTokens;
	if (
		typeof gross === "number" &&
		Number.isFinite(gross) &&
		gross >= 0 &&
		typeof fresh === "number" &&
		Number.isFinite(fresh) &&
		fresh >= 0
	) {
		return { ok: true, grossTokens: gross, newTokens: fresh, reasons: [] };
	}
	return { ok: false, grossTokens: 0, newTokens: 0, reasons: ["experience token measurement incomplete"] };
}

function roundP07Pp(value: number): number {
	return Math.round(value * 100) / 100;
}

async function runLiveTaskRun(params: {
	layout: {
		taskId: P07TaskId;
		profileId: P07ProfileId;
		workspaceDir: string;
		stateRootDir: string;
		homeDir: string;
		iduHome: string;
		engramDataDir: string;
	};
	options: P07LiveRunOptions;
	apiKey: string;
	windowId: string;
	windowStartedAt: string;
	nowFn: () => string;
	metadata: P07CommandCodeCatalogEvidence;
	blockAlreadyCompletedKeys: readonly string[];
	ledgerPath: string;
	deadlineEpochMs: number;
	blockStartedAtMs: number;
	abortSignal: AbortSignal;
	isolationEffective: boolean;
	remainingPairPending: boolean;
}): Promise<{
	result: P07LiveTaskRunResult;
	usageSnapshot: P07TaskRunUsage;
	responseMetadata: P07PiAssistantResponseMetadata[];
	ledgerSnapshot: PodaBudgetLedgerState;
}> {
	const { layout, options, apiKey } = params;
	const taskId = layout.taskId;
	const profileId = layout.profileId;
	const definition = P07_TASKS[taskId];
	const manifest = P07_FROZEN_PROFILE_MANIFESTS[profileId];
	const runId = `p07-live-${taskId}-${profileId}`;
	const projectId = `p07-live-${taskId}-${profileId}`;
	const runDir = join(layout.stateRootDir, "run-control");
	mkdirSync(runDir, { recursive: true });
	mkdirSync(layout.workspaceDir, { recursive: true });
	mkdirSync(layout.homeDir, { recursive: true });
	mkdirSync(layout.iduHome, { recursive: true });
	mkdirSync(layout.engramDataDir, { recursive: true });
	createP07TaskFixture(taskId, layout.workspaceDir);
	const controlDir = join(runDir, "control");
	mkdirSync(controlDir, { recursive: true });
	const { catalog } = buildP07CatalogForRun({
		projectId,
		workspacePath: layout.workspaceDir,
		fakeHomeDir: layout.homeDir,
		controlDir,
	});
	const preliminaryPlan = await planP07ProfileForTask({
		profileId,
		taskId,
		projectId,
		prompt: definition.turnPrompts[0],
		taskClass: "small_edit",
		catalog,
	});
	const preliminaryPlanCheck = verifyP07PlanAgainstProfileManifest({
		plan: preliminaryPlan,
		manifest,
		catalog,
	});
	const controlFailures: string[] = [];
	if (!preliminaryPlanCheck.matches) {
		controlFailures.push(`preliminary plan mismatch: ${preliminaryPlanCheck.reasons.join("; ")}`);
	}
	let ledger = loadPodaBudgetLedgerOrThrow(params.ledgerPath);
	if (!ledger) {
		throw new Error("block budget ledger missing before task-run");
	}
	const taskRunStartUsage: PodaBudgetLedgerState["usage"] = JSON.parse(
		JSON.stringify(ledger.usage),
	) as PodaBudgetLedgerState["usage"];
	const initialRemaining = computePodaRemainingAllowance({
		ledger,
		budget: P07_A_BUDGET,
		provider: "commandcode",
		taskRunUsage: ledger.usage,
		taskRunStartUsage,
	});
	if (!initialRemaining.allowed) controlFailures.push(...initialRemaining.reasons);
	const deadlineRemaining = Math.max(1, Math.floor(params.deadlineEpochMs - Date.now()));
	const initialReactive = computePodaConservativeTurnLimits({
		ledger,
		budget: P07_A_BUDGET,
		provider: "commandcode",
		taskRunStartUsage,
		taskRunUsageSoFar: ledger.usage,
		deadlineEpochMs: params.deadlineEpochMs,
		nowMs: Date.now(),
	});
	if (!initialReactive.allowed) controlFailures.push(...initialReactive.reasons);
	const quotaReader = createControlPlaneQuotaSnapshotReader({
		dir: options.quotaControlPlane.dir,
		experimentRunId: options.authorization.runId,
		executorHarness: "pi",
		quotaHarness: "commandcode",
		account: options.quotaControlPlane.account,
		pollIntervalMs: 50,
		timeoutMs: 15_000,
		nowFn: () => Date.parse(params.nowFn()),
	});
	const remainingCaps = {
		maxProcessesTotal: Math.max(1, initialRemaining.effectivePerTaskRunCaps.maxProcessesTotal),
		maxCumulativeTokensTotal: Math.max(1, initialRemaining.effectivePerTaskRunCaps.maxCumulativeTokensTotal),
		maxCumulativeNewTokensTotal: Math.max(1, initialRemaining.effectivePerTaskRunCaps.maxCumulativeNewTokensTotal),
		maxCumulativeStreamStepEvents: Math.max(
			1,
			initialRemaining.effectivePerTaskRunCaps.maxCumulativeStreamStepEvents,
		),
		maxCumulativeWallClockMs: Math.max(
			1,
			Math.min(initialRemaining.effectivePerTaskRunCaps.maxCumulativeWallClockMs, deadlineRemaining),
		),
		providerMax5hPp: Math.max(0, initialRemaining.blockRemaining.providerPp?.shortPp ?? 0),
		providerMaxWeeklyPp: Math.max(0, initialRemaining.blockRemaining.providerPp?.weeklyPp ?? 0),
		reactive: {
			maxStreamStepEventsPerTurn: Math.max(1, initialReactive.limits.maxStreamStepEventsPerTurn),
			maxTotalTokensPerTurn: Math.max(1, initialReactive.limits.maxTotalTokensPerTurn),
			maxNewTokensPerTurn: Math.max(1, initialReactive.limits.maxNewTokensPerTurn),
			maxWallClockMs: Math.max(1, initialReactive.limits.maxWallClockMs),
			maxObservedMeteredUsd: Math.max(0, initialReactive.limits.maxObservedMeteredUsd),
		},
	};
	const adapterConfig = buildP07LiveExecutorConfig({
		workspacePath: layout.workspaceDir,
		homeDir: layout.homeDir,
		iduHome: layout.iduHome,
		providerBinding: options.providerBinding,
		quotaReader,
		apiKeyEphemeral: apiKey,
		authorizationReference: options.authorization.authorizationReference,
		remainingCaps,
		abortSignal: params.abortSignal,
	});
	const adapter = new RealStockExecutorAdapter(adapterConfig);
	const transportCheck = evaluateP07LiveExecutorTransport(adapter);
	if (!transportCheck.allowed) controlFailures.push(...transportCheck.reasons);
	const candidate = buildP07RouteCandidate({
		accountLabel: options.providerBinding.accountLabel,
		profileId,
	});
	const authority = createDefaultControlPlaneAuthority({
		projectId,
		floorDataClass: "D0",
		maxAllowedIntent: "write",
		policy: {
			...DEFAULT_ADVISOR_POLICY,
			policyVersion: options.activePolicy.policyVersion,
			requireZdrForPrivate: false,
			mandatoryControls: [...P07_MANDATORY_CONTROLS],
			allowUnobservedCandidates: true,
		},
		autoEscalateDataFloorFromQuery: false,
	});
	const proposalFilePath = join(layout.stateRootDir, "experimental", "p07-shadow-proposals.jsonl");
	let proposalHookCount = 0;
	const controller = new PodaController({
		conversationId: runId,
		projectId,
		workspacePath: layout.workspaceDir,
		stateRootDir: layout.stateRootDir,
		experimentRunId: options.authorization.runId,
		controllerCommitRef: options.authorization.commitSha,
		experienceProvenance: P07_SERVICE_WINDOW_PROVENANCE,
		dryRun: false,
		authority,
		ecosystemCatalog: catalog,
		maxOptionalBackpackTokens: 600,
		shadowLearning: {
			enabled: true,
			includeHistoricalT01ToT02b: false,
			includeRecoveredP01ToP05: false,
			allowCrossProjectD0Benchmarks: false,
			beforeShadowPersist: (record: ShadowLearningRecommendationRecord) => {
				const corpus = buildSupervisedExperienceCorpus({
					stateRootDir: layout.stateRootDir,
					includeHistoricalT01ToT02b: false,
					includeRecoveredP01ToP05: false,
					cutoffTimestamp: record.recordedAt,
				});
				const generated = generateSupervisedProposals({
					corpus,
					taskClass: "small_edit",
					minSamplesPerArm: 3,
				});
				// C8: service-window observations are provenance service_window_unpinned; never
				// attach a revision-specific learning label or promotion evidence to them.
				const observedValue = null;
				const proposal = buildP07ShadowProposal({
					taskId,
					taskFamily: taskId,
					profileId,
					profileManifestFingerprintSha256: manifest.manifestFingerprintSha256,
					modelRevision: observedValue,
					recordedAt: record.recordedAt,
					existingShadow: record,
					existingSupervisedProposals: generated.proposals,
					optionalCapabilityIds: P07_PROFILES[profileId].optionalCapabilityIds,
				});
				appendP07ShadowProposal(proposalFilePath, proposal);
				proposalHookCount += 1;
			},
		},
		verifier: createP07IndependentVerifier({
			workspacePath: layout.workspaceDir,
			deadlineEpochMs: params.deadlineEpochMs,
		}),
		executors: { pi: adapter },
	});
	const turnResults: PodaConversationTurn[] = [];
	const turnExternals: Array<ReturnType<typeof verifyP07TaskDetailed>> = [];
	const turnReconciliationIds: Array<string | null> = [];
	const turnSessionIds: Array<string | null> = [];
	const turnNativeSessionIds: Array<string | null> = [];
	const turnSessionFiles: Array<string | null> = [];
	const turnResponseMetadata: Array<P07PiAssistantResponseMetadata[]> = [];
	const turnSkillLifecycles: P07SkillLifecycleRecord[] = [];
	let externalModification = applyP07ExternalModificationPlaceholder(taskId);
	let metadataConsistent = true;
	let quotaHealthy = true;
	let previousAdapterCumulative = adapter.getCumulativeUsage();
	const canRunTurns =
		transportCheck.allowed &&
		initialRemaining.allowed &&
		initialReactive.allowed &&
		params.abortSignal.aborted === false;
	for (const turnNumber of [1, 2] as const) {
		if (!canRunTurns) break;
		const nowMs = Date.now();
		if (nowMs >= params.deadlineEpochMs) {
			controlFailures.push("global block deadline exceeded before next turn");
			break;
		}
		const frozenBefore = captureP07FrozenControlIntegrity();
		const frozenApprovedBefore = verifyP07ApprovedAnchorsMatchCurrent(
			P07_APPROVED_CONTROL_ANCHORS,
			frozenBefore,
		);
		if (!frozenApprovedBefore.valid) {
			controlFailures.push(
				`frozen control artifacts do not match approved anchors before turn ${turnNumber}: ${frozenApprovedBefore.reasons.join("; ")}`,
			);
			metadataConsistent = false;
			break;
		}
		const hostBefore = captureP07LiveHostTurnFingerprint(params.nowFn());
		const verifierBefore = computeP07VerifierArtifactSha256().sha256 ?? "";
		ledger = loadPodaBudgetLedgerOrThrow(params.ledgerPath)!;
		const ledgerForLimits: PodaBudgetLedgerState = {
			...ledger,
			usage: {
				...ledger.usage,
				wallClockMs: Math.max(ledger.usage.wallClockMs, nowMs - params.blockStartedAtMs),
			},
		};
		const turnLimits = computePodaConservativeTurnLimits({
			ledger: ledgerForLimits,
			budget: P07_A_BUDGET,
			provider: "commandcode",
			taskRunStartUsage,
			taskRunUsageSoFar: ledgerForLimits.usage,
			deadlineEpochMs: params.deadlineEpochMs,
			nowMs,
		});
		if (!turnLimits.allowed) {
			controlFailures.push(...turnLimits.reasons);
			break;
		}
		adapter.updateReactiveLimitsForNextTurn(turnLimits.limits);
		ledger = recordPodaBudgetUsageDelta(ledgerForLimits, { turnsStarted: 1 });
		savePodaBudgetLedger(params.ledgerPath, ledger, params.nowFn());

		const turn = await controller.handleTurn({
			taskId,
			taskFamily: taskId,
			modalityHint: profileId === "I0" ? "p07_I0_stock" : "p07_I1_selective_backpack",
			prompt: P07_TASKS[taskId].turnPrompts[turnNumber - 1],
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candidate],
			preferredModalities: P07_PROFILES[profileId].preferredModalities,
		});
		turnResults.push(turn);
		const external = verifyP07TaskDetailed(taskId, layout.workspaceDir, {
			deadlineEpochMs: params.deadlineEpochMs,
		});
		turnExternals.push(external);
		if (external.deadlineExceeded) {
			controlFailures.push(`external verifier deadline exceeded on turn ${turnNumber}`);
		}
		const verifierAfter = computeP07VerifierArtifactSha256().sha256 ?? "";
		const verifierTampered = !verifierBefore || verifierBefore !== verifierAfter;
		if (verifierTampered) {
			controlFailures.push(`verifier artifact hash changed during turn ${turnNumber}`);
		}
		const opState = controller.getOperationalState();
		const activeSessionId = opState?.activeSessionId ?? null;
		turnSessionIds.push(activeSessionId);
		const activeSession = activeSessionId ? opState.sessions[activeSessionId] ?? null : null;
		turnNativeSessionIds.push(activeSession?.nativeSessionId ?? null);
		const sessionDir = activeSession?.authorizedSessionDir ?? null;
		const sessionFile = sessionDir
			? findP07LatestPiSessionFile(sessionDir, activeSession?.nativeSessionId ?? null)
			: null;
		turnSessionFiles.push(sessionFile);
		const entries = sessionFile ? readP07PiSessionEntries(sessionFile) : null;
		const metadata = entries ? extractP07PiAssistantResponseMetadata(entries) : [];
		turnResponseMetadata.push(metadata);
		const audit = adapter.auditLog[adapter.auditLog.length - 1] ?? null;
		const skillLifecycle = buildP07SkillLifecycleRecord({
			profileId,
			turnNumber,
			launchExposure: audit?.piSkillExposure ?? null,
			sessionEntries: entries,
		});
		turnSkillLifecycles.push(skillLifecycle);
		const skillArtifactIntegrity = evaluateP07PerTurnSkillArtifactIntegrity(
			{
				profileId,
				expectedSkillSha256: profileId === "I1" ? P07_ASSISTANCE_SKILL_SHA256 : "none",
				launchExposure: audit?.piSkillExposure ?? null,
				postRunSkillIntegrity: audit?.materializedSkillIntegrity ?? null,
			},
			P07_ASSISTANCE_SKILL_SHA256,
		);
		if (!skillArtifactIntegrity.valid) {
			controlFailures.push(...skillArtifactIntegrity.reasons);
		}
		const frozenAfter = captureP07FrozenControlIntegrity();
		const frozenApprovedAfter = verifyP07ApprovedAnchorsMatchCurrent(
			P07_APPROVED_CONTROL_ANCHORS,
			frozenAfter,
		);
		if (!frozenApprovedAfter.valid) {
			controlFailures.push(
				`frozen control artifacts do not match approved anchors after turn ${turnNumber}: ${frozenApprovedAfter.reasons.join("; ")}`,
			);
			metadataConsistent = false;
		}
		const frozenComparison = compareP07FrozenControlIntegrity(frozenBefore, frozenAfter);
		if (!frozenComparison.consistent) {
			controlFailures.push(...frozenComparison.reasons);
			metadataConsistent = false;
		}
		const hostAfter = captureP07LiveHostTurnFingerprint(params.nowFn());
		const hostComparison = compareP07LiveHostTurnFingerprints(hostBefore, hostAfter);
		if (!hostComparison.consistent) {
			controlFailures.push(...hostComparison.reasons);
			metadataConsistent = false;
		}
		const cumulative = adapter.getCumulativeUsage();
		const cumulativeIssues: string[] = [];
		if (cumulative.quotaBudgetUncertainReason) {
			cumulativeIssues.push(cumulative.quotaBudgetUncertainReason);
		}
		const quotaAttribution = audit?.quotaAttribution ?? "unknown";
		if (
			quotaAttribution === "window_reset_unattributable" ||
			quotaAttribution === "anomalous_timestamp_shift_unattributable" ||
			quotaAttribution === "telemetry_insufficient"
		) {
			cumulativeIssues.push(`quota attribution ${quotaAttribution}`);
		}
		if (cumulativeIssues.length > 0) {
			quotaHealthy = false;
			metadataConsistent = false;
			for (const issue of cumulativeIssues) {
				ledger = addPodaBudgetIssue(
					ledger,
					issue.includes("window_reset") ? "unreconciledWindowResets" : "ambiguousMeasurements",
					`turn ${turnNumber}: ${issue}`,
				);
			}
			controlFailures.push(...cumulativeIssues);
		}
		if (audit?.reactiveAbort?.triggered) {
			controlFailures.push(
				`turn ${turnNumber} reactive abort: ${audit.reactiveAbort.reason ?? audit.reactiveAbort.limitKind ?? "unknown"}`,
			);
			quotaHealthy = false;
			if (audit.childProcessCloseObserved !== true) {
				controlFailures.push(
					`turn ${turnNumber} descendant/process-tree termination was not verified by child close observation`,
				);
			}
		}
		const experiencesNow = readExperienceRecords(
			join(layout.stateRootDir, "experimental", "p01-canary-real.jsonl"),
		);
		const exp = experiencesNow.find((e) => e.experienceId === turn.experienceId) ?? null;
		const tokenEval = conservativeP07TokensFromExperienceTokens(exp?.consumption.tokens);
		if (!tokenEval.ok) {
			metadataConsistent = false;
			for (const r of tokenEval.reasons) {
				ledger = addPodaBudgetIssue(ledger, "incompleteRecords", `turn ${turnNumber}: ${r}`);
				controlFailures.push(`turn ${turnNumber}: ${r}`);
			}
		}
		const additionalUsdRaw = exp?.consumption.additionalMonetarySpendUsd;
		if (typeof additionalUsdRaw !== "number" || !Number.isFinite(additionalUsdRaw) || additionalUsdRaw < 0) {
			ledger = addPodaBudgetIssue(
				ledger,
				"incompleteRecords",
				`turn ${turnNumber}: additional monetary spend measurement missing/invalid`,
			);
			controlFailures.push(`turn ${turnNumber}: additional monetary spend measurement missing/invalid`);
			metadataConsistent = false;
		}
		const grossAdapterDelta = cumulative.totalTokensObserved - previousAdapterCumulative.totalTokensObserved;
		const newAdapterDelta = cumulative.newTokensObserved - previousAdapterCumulative.newTokensObserved;
		const processDelta = cumulative.processesStarted - previousAdapterCumulative.processesStarted;
		const eventDelta =
			cumulative.streamStepEventsObserved - previousAdapterCumulative.streamStepEventsObserved;
		const shortDelta = roundP07Pp(
			cumulative.observed5hPpUsed - previousAdapterCumulative.observed5hPpUsed,
		);
		const weeklyDelta = roundP07Pp(
			cumulative.observedWeeklyPpUsed - previousAdapterCumulative.observedWeeklyPpUsed,
		);
		if (
			grossAdapterDelta < 0 ||
			newAdapterDelta < 0 ||
			processDelta < 0 ||
			eventDelta < 0 ||
			shortDelta < 0 ||
			weeklyDelta < 0 ||
			!Number.isFinite(shortDelta) ||
			!Number.isFinite(weeklyDelta)
		) {
			quotaHealthy = false;
			metadataConsistent = false;
			ledger = addPodaBudgetIssue(
				ledger,
				"ambiguousMeasurements",
				`turn ${turnNumber}: negative/non-finite adapter usage delta`,
			);
			controlFailures.push(`turn ${turnNumber}: negative/non-finite adapter usage delta`);
		}
		const turnGrossTokens = Math.max(grossAdapterDelta, tokenEval.ok ? tokenEval.grossTokens : 0);
		const turnNewTokens = Math.max(newAdapterDelta, tokenEval.ok ? tokenEval.newTokens : 0);
		ledger = recordPodaBudgetUsageDelta(ledger, {
			generativeProcesses: Math.max(0, processDelta),
			grossTokens: Math.max(0, turnGrossTokens),
			newTokens: Math.max(0, turnNewTokens),
			nativeActivityEvents: Math.max(0, eventDelta),
			additionalUsd: typeof additionalUsdRaw === "number" && Number.isFinite(additionalUsdRaw) ? additionalUsdRaw : 0,
			providerUsagePpDelta: {
				commandcode: {
					shortPp: Number.isFinite(shortDelta) ? Math.max(0, shortDelta) : null,
					weeklyPp: Number.isFinite(weeklyDelta) ? Math.max(0, weeklyDelta) : null,
				},
			},
		});
		ledger = {
			...ledger,
			usage: {
				...ledger.usage,
				wallClockMs: Math.max(ledger.usage.wallClockMs, Date.now() - params.blockStartedAtMs),
			},
		};
		savePodaBudgetLedger(params.ledgerPath, ledger, params.nowFn());
		previousAdapterCumulative = cumulative;
		if (turn.experienceId) {
			const digestBefore = verifierBefore || verifierDigest();
			const digestAfter = verifierAfter || verifierDigest();
			const reconciliation = createExternalVerificationReconciliationRecord({
				availableAt: params.nowFn(),
				linkedExperienceId: turn.experienceId,
				experimentRunId: options.authorization.runId,
				unitId: `${runId}:turn-${turnNumber}`,
				commitRef: options.authorization.commitSha,
				corpusId: "p07-a-live-service-window",
				verifierId: P07_VERIFIER_ID,
				verifierSha256Before: digestBefore,
				verifierSha256After: digestAfter,
				verifierTampered,
				provenance: "live_external_runner_verifier",
				internalOutcome: {
					verifiedPass: turn.verification.verifiedPass,
					visiblePass: turn.verification.verifiedPass,
					hiddenPass: null,
					processTermination: "completed",
					functionalQualityStatus: turn.verification.verifiedPass ? "verified_pass" : "verified_fail",
				},
				externalVerdict: {
					passed: external.passed,
					visiblePass: external.visibleTestsPassed,
					hiddenPass: external.passed,
					requireRegressionTest: false,
					regressionTestAdded: null,
					defectSummary: external.passed ? null : external.notes.join("; "),
				},
			});
			appendExternalVerificationReconciliation(
				getVerificationReconciliationStorePath(layout.stateRootDir),
				reconciliation,
			);
			turnReconciliationIds.push(reconciliation.reconciliationId);
		} else {
			turnReconciliationIds.push(null);
		}
		if (turnNumber === 1) {
			externalModification = applyP07ExternalModification(taskId, layout.workspaceDir);
		}
	}
	ledger = loadPodaBudgetLedgerOrThrow(params.ledgerPath)!;
	ledger = {
		...ledger,
		usage: {
			...ledger.usage,
			wallClockMs: Math.max(ledger.usage.wallClockMs, Date.now() - params.blockStartedAtMs),
		},
	};
	savePodaBudgetLedger(params.ledgerPath, ledger, params.nowFn());
	const elapsedMs = Math.max(0, ledger.usage.wallClockMs - taskRunStartUsage.wallClockMs);
	const experiences = readExperienceRecords(
		join(layout.stateRootDir, "experimental", "p01-canary-real.jsonl"),
	);
	const proposalsRead = readP07ShadowProposals(proposalFilePath);
	const turnTokens = turnResults.map((turn) => {
		const exp = experiences.find((e) => e.experienceId === turn.experienceId) ?? null;
		return exp?.consumption.tokens ?? null;
	});
	const instrumentation = buildP07TurnInstrumentation(turnTokens);
	const finalTurn = turnResults[turnResults.length - 1] ?? null;
	const effectiveManifestResult = finalTurn?.plannedBackpack
		? buildP07EffectiveInterventionManifest({
				taskId,
				manifest,
				plan: finalTurn.plannedBackpack,
				delivered: finalTurn.deliveredBackpack ?? null,
				catalog,
			})
		: null;
	if (!effectiveManifestResult?.valid) {
		controlFailures.push(...(effectiveManifestResult?.reasons ?? ["effective manifest unavailable"]));
	}
	if (!turnExternals.every((e) => typeof e.passed === "boolean")) {
		controlFailures.push("external hidden verification did not execute for every turn");
	}
	const finalVerification = buildP06VerificationSummary(
		[
			normalizeP06Verification(finalTurn?.verification ?? { executed: false }, {
				source: "controller_verifier",
				verifierId: P07_VERIFIER_ID,
				usesModelInference: false,
			}),
			normalizeP06Verification(turnExternals[1] ?? {}, {
				source: "external_runner_verifier",
				verifierId: P07_VERIFIER_ID,
				executed: Boolean(turnExternals[1]),
				usesModelInference: false,
			}),
		],
		{ verifierId: P07_VERIFIER_ID },
	);
	const reconciliationRead = readExternalVerificationReconciliations(
		getVerificationReconciliationStorePath(layout.stateRootDir),
	);
	if (
		turnResults.length !== 2 ||
		!turnResultsOutReconciliationComplete(turnReconciliationIds, reconciliationRead.records)
	) {
		controlFailures.push("verification reconciliation/accounting incomplete");
	}
	if (
		proposalHookCount !== 2 ||
		proposalsRead.records.length !== 2 ||
		!proposalsRead.records.every(
			(p) =>
				p.frozenBeforeExecution &&
				p.shadowOnlyZeroExecutionAuthority &&
				p.autoApplyForbidden &&
				verifyP07ShadowProposalIntegrity(p),
		)
	) {
		controlFailures.push("frozen shadow proposal hook/accounting incomplete");
	}
	const providerShortDelta = roundP07Pp(
		ledger.usage.providerUsagePp.commandcode?.shortPp === null ||
			taskRunStartUsage.providerUsagePp.commandcode?.shortPp === null
			? NaN
			: (ledger.usage.providerUsagePp.commandcode?.shortPp ?? 0) -
					(taskRunStartUsage.providerUsagePp.commandcode?.shortPp ?? 0),
	);
	const providerWeeklyDelta = roundP07Pp(
		ledger.usage.providerUsagePp.commandcode?.weeklyPp === null ||
			taskRunStartUsage.providerUsagePp.commandcode?.weeklyPp === null
			? NaN
			: (ledger.usage.providerUsagePp.commandcode?.weeklyPp ?? 0) -
					(taskRunStartUsage.providerUsagePp.commandcode?.weeklyPp ?? 0),
	);
	const usage: P07TaskRunUsage = {
		taskId,
		profileId,
		turns: turnResults.length,
		generativeProcesses: ledger.usage.generativeProcesses - taskRunStartUsage.generativeProcesses,
		grossTokens: ledger.usage.grossTokens - taskRunStartUsage.grossTokens,
		newTokens: ledger.usage.newTokens - taskRunStartUsage.newTokens,
		wallClockMs: elapsedMs,
		nativeActivityEvents:
			ledger.usage.nativeActivityEvents - taskRunStartUsage.nativeActivityEvents,
		additionalUsd: ledger.usage.additionalUsd - taskRunStartUsage.additionalUsd,
		providerUsagePp: {
			commandcode: {
				shortPp: Number.isFinite(providerShortDelta) ? providerShortDelta : null,
				weeklyPp: Number.isFinite(providerWeeklyDelta) ? providerWeeklyDelta : null,
			},
		},
	};
	const budgetViolations = evaluateP07TaskRunUsage(usage);
	if (budgetViolations.length > 0) controlFailures.push(...budgetViolations);
	const ledgerIssues = evaluatePodaBudgetIssues(ledger);
	if (ledgerIssues.length > 0) {
		controlFailures.push(...ledgerIssues);
		if (ledger.issues.ambiguousMeasurements.length > 0) quotaHealthy = false;
		if (ledger.issues.unreconciledWindowResets.length > 0) quotaHealthy = false;
	}
	const turnResultsOut: P07LiveTurnResult[] = turnResults.map((turn, idx) => {
		const exp = experiences.find((e) => e.experienceId === turn.experienceId) ?? null;
		const audit = adapter.auditLog[idx] ?? null;
		const controlExec = normalizeP06Verification(turn.verification, {
			source: "controller_verifier",
			verifierId: P07_VERIFIER_ID,
			usesModelInference: false,
		});
		const ext = turnExternals[idx];
		const extExec = normalizeP06Verification(ext, {
			source: "external_runner_verifier",
			verifierId: P07_VERIFIER_ID,
			executed: true,
			usesModelInference: false,
		});
		const shadowProposals = proposalsRead.records.filter(
			(p) => p.evidence.sourceShadowRecordId === turn.shadowRecommendation?.shadowId,
		);
		const tokens = exp?.consumption.tokens;
		return {
			turnNumber: (idx + 1) as 1 | 2,
			controllerSessionId: turnSessionIds[idx] ?? null,
			nativeSessionId: turnNativeSessionIds[idx] ?? null,
			nativeSessionFile: turnSessionFiles[idx] ?? null,
			resumed: idx === 1,
			routeClass: turn.route.recommendedRoute,
			selectedCandidateId: turn.route.selectedCandidateId ?? null,
			plannedBackpackFingerprint: turn.plannedBackpack?.backpackFingerprint ?? null,
			deliveredCapabilityIds: turn.deliveredBackpack?.deliveredCapabilityIds ?? [],
			shadowId: turn.shadowRecommendation?.shadowId ?? null,
			shadowHashSha256: turn.shadowRecommendation?.recordHashSha256 ?? null,
			p07ProposalIds: shadowProposals.map((p) => p.proposalId),
			experienceId: turn.experienceId ?? null,
			predictionId: turn.predictionId ?? null,
			verification: buildP06VerificationSummary([controlExec, extExec], { verifierId: P07_VERIFIER_ID }),
			externalReconciliationId: turnReconciliationIds[idx] ?? null,
			tokens: {
				grossTokens: tokens?.grossTokens ?? 0,
				newTokens: tokens?.newTokens ?? 0,
				cachedInputTokens: tokens?.cacheReadTokens ?? 0,
				inputTokens: tokens?.inputTokens ?? 0,
				outputTokens: tokens?.outputTokens ?? 0,
			},
			skillLifecycle: turnSkillLifecycles[idx],
			responseMetadata: turnResponseMetadata[idx] ?? [],
			osIsolation: audit?.osIsolation
				? { kernelSandboxActive: false as const, note: audit.osIsolation.note }
				: null,
			capsuleResiduals: audit?.capsuleResiduals ?? [],
		};
	});
	const finalVerified = finalVerification.executed ? finalVerification.passed : null;
	const finalExperience =
		experiences.find((e) => e.experienceId === finalTurn?.experienceId) ?? null;
	const finalProcessTermination = finalExperience?.outcome.processTermination ?? null;
	const outcome = evaluateP07LiveRunOutcome({
		verifiedPass: finalVerified,
		processTermination: finalProcessTermination,
		controlFailureReasons: controlFailures,
		accountingComplete:
			turnResultsOut.every(
				(t) =>
					Boolean(t.experienceId) &&
					Boolean(t.externalReconciliationId) &&
					Boolean(t.nativeSessionId) &&
					Boolean(t.skillLifecycle),
			) && experiences.length === 2,
		metadataConsistent,
		isolationEffective:
			params.isolationEffective &&
			turnResultsOut.every((t) => t.capsuleResiduals.every((r) => !/violation/i.test(r))),
		budgetWithinCaps: budgetViolations.length === 0 && ledgerIssues.length === 0,
		quotaHealthy,
		remainingPairPending: params.remainingPairPending,
	});
	return {
		result: {
			schemaVersion: 1,
			mode: "LIVE",
			provenance: P07_SERVICE_WINDOW_PROVENANCE,
			taskId,
			profileId,
			runId,
			orderIndex: P07_A_RUN_ORDER.find((r) => r.taskId === taskId && r.profileId === profileId)?.order ?? 0,
			executorId: P07_EXECUTOR.executorId,
			effectiveManifest:
				effectiveManifestResult?.manifest ??
				buildP07EffectiveInterventionManifest({
					taskId,
					manifest,
					plan: preliminaryPlan,
					delivered: null,
					catalog,
				}).manifest,
			turns: turnResultsOut,
			verification: finalVerification,
			instrumentation: {
				activity: instrumentation.activity,
				cache: instrumentation.cache,
			},
			shadowProposals: proposalsRead.records,
			usage,
			budgetViolations,
			controlFailureReasons: [...new Set(controlFailures)],
			outcome,
			notes: [
				"LIVE runner prepared only; this path is unreachable without a reviewed, active live policy, anchored authorization and effective process isolation.",
				"Service-window experiences are provenance service_window_unpinned; descriptive only, never promotion/revision-specific learning evidence.",
				"Capsule config isolation is not OS kernel sandboxing; effective process isolation is separately required and verified.",
				`External modification applied between turns: ${externalModification.path} (sha256 ${externalModification.contentSha256}).`,
				`Service API/harness metadata: ${serviceApiVersion(options.providerBinding)}; catalog fetched at ${params.metadata.fetchedAt}.`,
			],
		},
		usageSnapshot: usage,
		responseMetadata: turnResponseMetadata.flat(),
		ledgerSnapshot: ledger,
	};
}

function applyP07ExternalModificationPlaceholder(taskId: P07TaskId): {
	path: string;
	contentSha256: string;
	summary: string;
} {
	return {
		path: P07_TASKS[taskId].externalModificationPath,
		contentSha256: "",
		summary: P07_TASKS[taskId].externalModificationSummary,
	};
}

function turnResultsOutReconciliationComplete(
	ids: readonly (string | null)[],
	records: readonly { reconciliationId: string }[],
): boolean {
	return ids.every((id) => Boolean(id && records.some((r) => r.reconciliationId === id)));
}

export interface P07LiveTaskRunExecution {
	readonly result: P07LiveTaskRunResult;
	readonly usageSnapshot: P07TaskRunUsage;
	readonly responseMetadata: P07PiAssistantResponseMetadata[];
	readonly ledgerSnapshot: PodaBudgetLedgerState;
}

export interface P07LiveBlockRuntime {
	readonly mode: "LIVE" | "OFFLINE_SIMULATION";
	nowIso(): string;
	nowMs(): number;
	collectCatalog(timeoutMs: number): Promise<P07CommandCodeCatalogEvidence>;
	readQuota(params: {
		readonly dir: string;
		readonly account: string;
		readonly experimentRunId: string;
		readonly nowMs: number;
	}): Promise<QuotaSnapshot>;
	resolveApiKey(): string | null;
	executeTaskRun(
		params: Parameters<typeof runLiveTaskRun>[0],
	): Promise<P07LiveTaskRunExecution>;
}

function createProductionP07LiveRuntime(): P07LiveBlockRuntime {
	return {
		mode: "LIVE",
		nowIso: () => new Date().toISOString(),
		nowMs: () => Date.now(),
		collectCatalog: (timeoutMs) =>
			collectP07CommandCodeCatalogEvidence({ timeoutMs }),
		readQuota: async (p) => {
			const reader = createControlPlaneQuotaSnapshotReader({
				dir: p.dir,
				experimentRunId: p.experimentRunId,
				executorHarness: "pi",
				quotaHarness: "commandcode",
				account: p.account,
				pollIntervalMs: 50,
				timeoutMs: 15_000,
				nowFn: () => p.nowMs,
			});
			return reader();
		},
		resolveApiKey: () => resolveLocalCommandCodeKeyForCapsule(homedir()),
		executeTaskRun: (p) => runLiveTaskRun(p),
	};
}

function p07BlockUsageFromLedger(ledger: PodaBudgetLedgerState): ReturnType<typeof createEmptyP07BlockUsage> {
	return {
		taskRunsStarted: ledger.usage.taskRunsStarted,
		turnsStarted: ledger.usage.turnsStarted,
		generativeProcesses: ledger.usage.generativeProcesses,
		grossTokens: ledger.usage.grossTokens,
		newTokens: ledger.usage.newTokens,
		wallClockMs: ledger.usage.wallClockMs,
		nativeActivityEvents: ledger.usage.nativeActivityEvents,
		additionalUsd: ledger.usage.additionalUsd,
		providerUsagePp: {
			commandcode: ledger.usage.providerUsagePp.commandcode ?? { shortPp: 0, weeklyPp: 0 },
		},
	};
}

function blockedP07LiveBlockResult(params: {
	readonly runtimeMode: "LIVE" | "OFFLINE_SIMULATION";
	readonly generatedAt: string;
	readonly reasons: readonly string[];
	readonly runId: string | null;
	readonly policyVersion: string | null;
	readonly authorizationReference: string | null;
	readonly artifactsDir?: string | null;
	readonly experimentalWindow?: P07LiveBlockResult["experimentalWindow"];
	readonly identitySnapshots?: readonly P07ServiceIdentitySnapshot[];
	readonly responseIdentityStabilities?: P07LiveBlockResult["responseIdentityStabilities"];
	readonly changedMetadataStops?: readonly P07ServiceIdentitySnapshot[];
	readonly budgetLedgerPath?: string | null;
	readonly budgetLedger?: PodaBudgetLedgerState | null;
	readonly note: string;
}): P07LiveBlockResult {
	const reasons = [...new Set(params.reasons)];
	return {
		schemaVersion: 1,
		executionMode: params.runtimeMode,
		provenance: P07_SERVICE_WINDOW_PROVENANCE,
		runId: params.runId,
		generatedAt: params.generatedAt,
		status: "blocked_before_execution",
		liveExecutionPerformed: false,
		reasons,
		policyVersion: params.policyVersion,
		authorizationReference: params.authorizationReference,
		experimentalWindow: params.experimentalWindow ?? null,
		identitySnapshots: params.identitySnapshots ?? [],
		responseIdentityStabilities: params.responseIdentityStabilities ?? [],
		runs: [],
		changedMetadataStops: params.changedMetadataStops ?? [],
		controlFailureStops: reasons,
		artifactsDir: params.artifactsDir ?? null,
		budgetLedgerPath: params.budgetLedgerPath ?? null,
		budgetLedgerUsage: params.budgetLedger?.usage ?? null,
		budgetLedgerIssues: params.budgetLedger?.issues ?? null,
		note: params.note,
	};
}

/**
 * Internal runtime-parameterized engine used by the production wrapper and by
 * the separate offline simulation module. The operational `runP07LiveBlock`
 * entry never accepts runtime/collector/clock/transport arguments.
 */
export async function executeP07LiveBlockEngine(params: {
	readonly options: P07LiveRunOptions;
	readonly hostContext: P07LiveHostContext;
	readonly runtime: P07LiveBlockRuntime;
	/** Pure fixture anchors for offline simulation only; production omits it. */
	readonly approvedAnchors?: P07ApprovedControlAnchors;
}): Promise<P07LiveBlockResult> {
	const { options, hostContext, runtime } = params;
	const generatedAt = runtime.nowIso();
	const gate = evaluateP07LiveActivationGate({
		authorization: options.authorization,
		activePolicy: options.activePolicy,
		observedRevision: options.observedRevision,
		budgetActivated: options.budgetActivated,
		providerBinding: options.providerBinding,
		hostContext,
		approvedAnchors: params.approvedAnchors,
	});
	if (!gate.allowed) {
		return blockedP07LiveBlockResult({
			runtimeMode: runtime.mode,
			generatedAt,
			reasons: gate.reasons,
			runId: options.authorization?.runId ?? null,
			policyVersion: options.activePolicy?.policyVersion ?? null,
			authorizationReference: options.authorization?.authorizationReference ?? null,
			note: "No workspace, artifact directory or worker was created; P07-A live gate is closed.",
		});
	}
	const nowFn = () => runtime.nowIso();
	const startedAtMs = runtime.nowMs();
	const startedAt = runtime.nowIso();
	const deadlineEpochMs = startedAtMs + P07_A_BUDGET.block.maxWallClockMs;
	const abortController = new AbortController();
	const deadlineTimer = setTimeout(
		() => abortController.abort(),
		Math.max(0, deadlineEpochMs - runtime.nowMs()),
	);
	deadlineTimer.unref?.();
	const remainingNetworkTimeout = () =>
		Math.max(1, Math.min(15_000, deadlineEpochMs - runtime.nowMs()));
	const controlFailureStops: string[] = [];
	const changedMetadataStops: P07ServiceIdentitySnapshot[] = [];
	const identitySnapshots: P07ServiceIdentitySnapshot[] = [];
	const responseIdentityStabilities: Array<
		P07LiveBlockResult["responseIdentityStabilities"][number]
	> = [];
	const rootDir = options.rootDir;
	const artifactsDir = join(rootDir, "artifacts");
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(join(rootDir, "ledgers"), { recursive: true });
	const ledgerPath = join(rootDir, "ledgers", "p07-live-block-budget.json");
	const envIsolation = hostContext.credentialEnvIsolation;
	if (!envIsolation.isolated) {
		controlFailureStops.push(
			`experimental worker env leaks development credentials: ${envIsolation.forbiddenKeysDetected.join(",")}`,
		);
	}
	if (!options.providerBinding.credentialEnvIsolationVerified) {
		controlFailureStops.push("providerBinding.credentialEnvIsolationVerified is false");
	}
	if (!options.providerBinding.accountLabel.trim() || !options.providerBinding.subscriptionLabel.trim()) {
		controlFailureStops.push("sanitized account/subscription labels required");
	}
	if (options.quotaControlPlane.account !== options.providerBinding.accountLabel) {
		controlFailureStops.push("external quota control plane account does not match provider binding account label");
	}
	const effectiveIsolation = evaluateP07EffectiveIsolation(hostContext.isolation);
	if (!effectiveIsolation.effective) {
		controlFailureStops.push(...effectiveIsolation.reasons);
	}
	const apiKey = runtime.resolveApiKey();
	if (!apiKey) controlFailureStops.push("CommandCode credential unavailable in memory");
	if (controlFailureStops.length > 0) {
		clearTimeout(deadlineTimer);
		return blockedP07LiveBlockResult({
			runtimeMode: runtime.mode,
			generatedAt,
			reasons: controlFailureStops,
			runId: options.authorization.runId,
			policyVersion: options.activePolicy.policyVersion,
			authorizationReference: options.authorization.authorizationReference,
			artifactsDir,
			experimentalWindow: { windowId: `p07-a-window-${options.authorization.runId}`, startedAt, endedAt: null },
			budgetLedgerPath: ledgerPath,
			note: "Preflight/control gate refused before any LIVE worker launch.",
		});
	}
	const liveApiKey = apiKey as string;
	const windowId = `p07-a-window-${options.authorization.runId}`;
	let baselineCatalog: P07CommandCodeCatalogEvidence;
	try {
		baselineCatalog = await runtime.collectCatalog(remainingNetworkTimeout());
	} catch (err) {
		clearTimeout(deadlineTimer);
		return blockedP07LiveBlockResult({
			runtimeMode: runtime.mode,
			generatedAt,
			reasons: [
				`baseline catalog collection failed/timed out: ${err instanceof Error ? err.message : String(err)}`,
			],
			runId: options.authorization.runId,
			policyVersion: options.activePolicy.policyVersion,
			authorizationReference: options.authorization.authorizationReference,
			artifactsDir,
			experimentalWindow: { windowId, startedAt, endedAt: null },
			budgetLedgerPath: ledgerPath,
			note: "Preflight metadata collection failed before any LIVE worker launch.",
		});
	}
	const baselineSnapshot = buildP07ServiceIdentitySnapshot({
		capturedAt: nowFn(),
		phase: "preflight",
		accountLabel: options.providerBinding.accountLabel,
		subscriptionLabel: options.providerBinding.subscriptionLabel,
		credentialEnvIsolationVerified: options.providerBinding.credentialEnvIsolationVerified,
		harnessVersion: options.providerBinding.harnessVersion,
		catalog: baselineCatalog,
		explicitRevisionFieldValues:
			options.observedRevision.revisionStatus === "known"
				? [options.observedRevision.effectiveRevision ?? ""].filter(Boolean)
				: [],
		responseMetadata: [],
		experimentalWindow: { windowId, startedAt },
	});
	const baselineValidation = validateP07ServiceIdentitySnapshot(baselineSnapshot);
	if (!baselineValidation.valid) controlFailureStops.push(...baselineValidation.reasons);
	identitySnapshots.push(baselineSnapshot);
	if (controlFailureStops.length > 0) {
		clearTimeout(deadlineTimer);
		return blockedP07LiveBlockResult({
			runtimeMode: runtime.mode,
			generatedAt,
			reasons: controlFailureStops,
			runId: options.authorization.runId,
			policyVersion: options.activePolicy.policyVersion,
			authorizationReference: options.authorization.authorizationReference,
			artifactsDir,
			experimentalWindow: { windowId, startedAt, endedAt: null },
			identitySnapshots,
			budgetLedgerPath: ledgerPath,
			note: "Preflight metadata validation failed before any LIVE worker launch.",
		});
	}
	const layouts = P07_A_RUN_ORDER.map((planned) => {
		const base = join(rootDir, "runs", `${planned.taskId}-${planned.profileId}`);
		return {
			taskId: planned.taskId,
			profileId: planned.profileId,
			workspaceDir: join(base, "workspace"),
			stateRootDir: join(base, "state"),
			homeDir: join(base, "home"),
			iduHome: join(base, "idu-home"),
			engramDataDir: join(base, "engram-isolated"),
		};
	});
	const isolation = assertP07RunIsolation(layouts, rootDir);
	if (!isolation.isolated) controlFailureStops.push(...isolation.reasons);
	let ledger: PodaBudgetLedgerState | null = null;
	let ledgerInitialized = false;
	let previousQuotaSnapshot: QuotaSnapshot | null = null;
	const completedRunKeys: string[] = [];
	const runs: P07LiveTaskRunResult[] = [];
	const allResponseMetadata: P07PiAssistantResponseMetadata[] = [];
	let responseBaselineSignatures: string[] = [];
	let previousSnapshot = baselineSnapshot;
	let stopped = controlFailureStops.length > 0;
	for (const planned of P07_A_RUN_ORDER) {
		if (stopped) break;
		if (runtime.nowMs() >= deadlineEpochMs) {
			controlFailureStops.push("global block deadline exceeded before next task-run");
			stopped = true;
			break;
		}
		const layout = layouts.find((l) => l.taskId === planned.taskId && l.profileId === planned.profileId)!;
		let beforeCatalog: P07CommandCodeCatalogEvidence;
		try {
			beforeCatalog = await runtime.collectCatalog(remainingNetworkTimeout());
		} catch (err) {
			controlFailureStops.push(
				`before-run catalog collection failed/timed out: ${err instanceof Error ? err.message : String(err)}`,
			);
			stopped = true;
			break;
		}
		const beforeSnapshot = buildP07ServiceIdentitySnapshot({
			capturedAt: nowFn(),
			phase: "before_task_run",
			accountLabel: options.providerBinding.accountLabel,
			subscriptionLabel: options.providerBinding.subscriptionLabel,
			credentialEnvIsolationVerified: options.providerBinding.credentialEnvIsolationVerified,
			harnessVersion: options.providerBinding.harnessVersion,
			catalog: beforeCatalog,
			explicitRevisionFieldValues:
				options.observedRevision.revisionStatus === "known" && options.observedRevision.effectiveRevision
					? [options.observedRevision.effectiveRevision]
					: [],
			responseMetadata: allResponseMetadata,
			experimentalWindow: {
				windowId,
				startedAt,
				taskRunKey: p07RunKey(planned.taskId, planned.profileId),
			},
		});
		identitySnapshots.push(beforeSnapshot);
		const beforeValidation = validateP07ServiceIdentitySnapshot(beforeSnapshot);
		const beforeComparison = compareP07ServiceIdentitySnapshots(previousSnapshot, beforeSnapshot);
		if (!beforeValidation.valid || !beforeComparison.consistent) {
			controlFailureStops.push(...beforeValidation.reasons, ...beforeComparison.reasons);
			changedMetadataStops.push(beforeSnapshot);
			stopped = true;
			break;
		}
		let quotaSnapshot: QuotaSnapshot;
		try {
			quotaSnapshot = await runtime.readQuota({
				dir: options.quotaControlPlane.dir,
				account: options.quotaControlPlane.account,
				experimentRunId: options.authorization.runId,
				nowMs: runtime.nowMs(),
			});
		} catch (err) {
			controlFailureStops.push(
				`quota control plane failed before run ${p07RunKey(planned.taskId, planned.profileId)}: ${err instanceof Error ? err.message : String(err)}`,
			);
			stopped = true;
			break;
		}
		if (previousQuotaSnapshot) {
			const transition = reconcilePodaQuotaWindowTransition({
				before: previousQuotaSnapshot,
				after: quotaSnapshot,
				expectedHarness: "commandcode",
			});
			if (transition.reasons.length > 0 || transition.unreconciledReset || transition.ambiguous) {
				controlFailureStops.push(
					...transition.reasons.map(
						(r) =>
							`quota transition before run ${p07RunKey(planned.taskId, planned.profileId)}: ${r}`,
					),
				);
				stopped = true;
				break;
			}
		}
		previousQuotaSnapshot = quotaSnapshot;
		if (!ledgerInitialized) {
			const init = initializePodaBudgetLedger(ledgerPath, {
				ledgerId: `p07-live-block:${options.authorization.runId}`,
				label: `P07-A ${options.authorization.runId}`,
				establishedAt: startedAt,
				budgetSha256: computeP07BudgetSha256(),
				quotaBaseline: quotaBaselineFromSnapshot(quotaSnapshot),
				providers: ["commandcode"],
			});
			ledger = init.ledger;
			ledgerInitialized = true;
		} else {
			ledger = loadPodaBudgetLedgerOrThrow(ledgerPath);
		}
		if (!ledger) {
			controlFailureStops.push("cumulative block ledger unavailable");
			stopped = true;
			break;
		}
		ledger = {
			...ledger,
			usage: {
				...ledger.usage,
				wallClockMs: Math.max(ledger.usage.wallClockMs, runtime.nowMs() - startedAtMs),
			},
		};
		savePodaBudgetLedger(ledgerPath, ledger, nowFn());
		const budgetStart = evaluatePodaBudgetStart({
			ledger,
			budget: P07_A_BUDGET,
			quota: quotaSnapshot,
			quotaHarness: "commandcode",
			provider: "commandcode",
		});
		const gateStart = evaluateP07BlockStart({
			taskId: planned.taskId,
			profileId: planned.profileId,
			blockUsage: p07BlockUsageFromLedger(ledger),
			quota: quotaSnapshot,
			completedRunKeys,
			priorControlFailure: false,
			newAuthorizationReference: options.authorization.authorizationReference,
			priorAuthorizationReference: null,
			priorRunId: null,
			newRunId: options.authorization.runId,
		});
		if (!budgetStart.allowed || !gateStart.allowed) {
			controlFailureStops.push(
				...new Set([
					...budgetStart.reasons,
					...gateStart.reasons,
					...(quotaSnapshot.unknownReason ? [quotaSnapshot.unknownReason] : []),
				]),
			);
			stopped = true;
			break;
		}
		ledger = recordPodaBudgetUsageDelta(ledger, { taskRunsStarted: 1 });
		savePodaBudgetLedger(ledgerPath, ledger, nowFn());
		const pairPartner = P07_A_RUN_ORDER.find(
			(r) => r.taskId === planned.taskId && r.profileId !== planned.profileId,
		);
		const remainingPairPending = pairPartner
			? !completedRunKeys.includes(p07RunKey(pairPartner.taskId, pairPartner.profileId))
			: false;
		const taskRun = await runtime.executeTaskRun({
			layout,
			options,
			apiKey: liveApiKey,
			windowId,
			windowStartedAt: startedAt,
			nowFn,
			metadata: beforeCatalog,
			blockAlreadyCompletedKeys: completedRunKeys,
			ledgerPath,
			deadlineEpochMs,
			blockStartedAtMs: startedAtMs,
			abortSignal: abortController.signal,
			isolationEffective: effectiveIsolation.effective,
			remainingPairPending,
		});
		let afterCatalog: P07CommandCodeCatalogEvidence;
		let catalogAfterError: string | null = null;
		try {
			afterCatalog = await runtime.collectCatalog(remainingNetworkTimeout());
		} catch (err) {
			catalogAfterError = `after-run catalog collection failed/timed out: ${err instanceof Error ? err.message : String(err)}`;
			afterCatalog = {
				...beforeCatalog,
				fetchedAt: nowFn(),
				error: catalogAfterError,
			};
		}
		allResponseMetadata.push(...taskRun.responseMetadata);
		const afterSnapshot = buildP07ServiceIdentitySnapshot({
			capturedAt: nowFn(),
			phase: "after_task_run",
			accountLabel: options.providerBinding.accountLabel,
			subscriptionLabel: options.providerBinding.subscriptionLabel,
			credentialEnvIsolationVerified: options.providerBinding.credentialEnvIsolationVerified,
			harnessVersion: options.providerBinding.harnessVersion,
			catalog: afterCatalog,
			explicitRevisionFieldValues:
				options.observedRevision.revisionStatus === "known" && options.observedRevision.effectiveRevision
					? [options.observedRevision.effectiveRevision]
					: [],
			responseMetadata: allResponseMetadata,
			experimentalWindow: {
				windowId,
				startedAt,
				taskRunKey: p07RunKey(planned.taskId, planned.profileId),
			},
		});
		identitySnapshots.push(afterSnapshot);
		const afterValidation = validateP07ServiceIdentitySnapshot(afterSnapshot);
		const afterComparison = compareP07ServiceIdentitySnapshots(beforeSnapshot, afterSnapshot);
		const signatures = [
			...new Set(allResponseMetadata.map(responseIdentitySignatureFromMetadata)),
		].sort();
		if (responseBaselineSignatures.length === 0 && signatures.length > 0) {
			responseBaselineSignatures = signatures;
		}
		const responseStability = compareP07ResponseIdentityStability(
			responseBaselineSignatures,
			allResponseMetadata,
		);
		responseIdentityStabilities.push({
			afterTaskRun: p07RunKey(planned.taskId, planned.profileId),
			stable: responseStability.stable,
			signatures,
			reasons: responseStability.reasons,
		});
		ledger = loadPodaBudgetLedgerOrThrow(ledgerPath) ?? taskRun.ledgerSnapshot;
		ledger = {
			...ledger,
			usage: {
				...ledger.usage,
				wallClockMs: Math.max(ledger.usage.wallClockMs, runtime.nowMs() - startedAtMs),
			},
		};
		savePodaBudgetLedger(ledgerPath, ledger, nowFn());
		const deadlineIssue =
			runtime.nowMs() > deadlineEpochMs
				? [`global block deadline exceeded after ${p07RunKey(planned.taskId, planned.profileId)}`]
				: [];
		const ledgerCapViolations = evaluatePodaBudgetCaps(ledger.usage, P07_A_BUDGET, "commandcode");
		const ledgerIssueReasons = evaluatePodaBudgetIssues(ledger);
		const metadataIssues = [
			...afterValidation.reasons,
			...afterComparison.reasons,
			...responseStability.reasons,
			...(catalogAfterError ? [catalogAfterError] : []),
			...deadlineIssue,
		];
		if (
			metadataIssues.length > 0 ||
			ledgerCapViolations.length > 0 ||
			ledgerIssueReasons.length > 0 ||
			taskRun.result.controlFailureReasons.length > 0 ||
			taskRun.result.outcome.classification === "control_failure"
		) {
			const allReasons = [
				...new Set([
					...metadataIssues,
					...ledgerCapViolations,
					...ledgerIssueReasons,
					...taskRun.result.controlFailureReasons,
					...(taskRun.result.outcome.classification === "control_failure"
						? taskRun.result.outcome.reasons
						: []),
				]),
			];
			controlFailureStops.push(...allReasons);
			if (metadataIssues.length > 0) changedMetadataStops.push(afterSnapshot);
			runs.push({
				...taskRun.result,
				controlFailureReasons: [
					...new Set([
						...taskRun.result.controlFailureReasons,
						...metadataIssues,
						...ledgerCapViolations,
						...ledgerIssueReasons,
					]),
				],
				outcome: {
					classification: "control_failure",
					mayCompletePairedComparison: false,
					requiresNewAuthorization: true,
					automaticRetryAllowed: false,
					orderChangeAllowed: false,
					reasons: allReasons,
				},
			});
			stopped = true;
			break;
		}
		runs.push(taskRun.result);
		previousSnapshot = afterSnapshot;
		completedRunKeys.push(p07RunKey(planned.taskId, planned.profileId));
	}
	clearTimeout(deadlineTimer);
	if (ledger) {
		ledger = {
			...ledger,
			usage: {
				...ledger.usage,
				wallClockMs: Math.max(ledger.usage.wallClockMs, runtime.nowMs() - startedAtMs),
			},
		};
		savePodaBudgetLedger(ledgerPath, ledger, nowFn());
	}
	const blockBudgetViolations = ledger
		? [...evaluatePodaBudgetCaps(ledger.usage, P07_A_BUDGET, "commandcode"), ...evaluatePodaBudgetIssues(ledger)]
		: [];
	controlFailureStops.push(...blockBudgetViolations);
	const endedAt = nowFn();
	const status =
		stopped || controlFailureStops.length > 0
			? runs.length === 0 && !identitySnapshots.some((s) => s.phase === "after_task_run")
				? "blocked_before_execution"
				: "stopped_control_failure"
			: "completed";
	const result: P07LiveBlockResult = {
		schemaVersion: 1,
		executionMode: runtime.mode,
		provenance: P07_SERVICE_WINDOW_PROVENANCE,
		runId: options.authorization.runId,
		generatedAt,
		status,
		liveExecutionPerformed: runtime.mode === "LIVE" && runs.length > 0,
		reasons: [...new Set(controlFailureStops)],
		policyVersion: options.activePolicy.policyVersion,
		authorizationReference: options.authorization.authorizationReference,
		experimentalWindow: { windowId, startedAt, endedAt },
		identitySnapshots,
		responseIdentityStabilities,
		runs,
		changedMetadataStops,
		controlFailureStops: [...new Set(controlFailureStops)],
		artifactsDir,
		budgetLedgerPath: ledger ? ledgerPath : null,
		budgetLedgerUsage: ledger?.usage ?? null,
		budgetLedgerIssues: ledger?.issues ?? null,
		note:
			runtime.mode === "OFFLINE_SIMULATION"
				? "Offline simulation only: liveExecutionPerformed=false; no real worker/model inference occurred."
				: status === "completed"
					? "LIVE service-window block completed. Experiences remain provenance service_window_unpinned, descriptive only; they are not evidence of a specific pinned revision and cannot promote active policy or train revision-specific behavior."
					: "Block stopped/control failure or incomplete; preserve results and require new explicit authorization before any subsequent generative execution.",
	};
	writeJson(join(artifactsDir, "live-block-result.json"), result);
	writeJson(join(artifactsDir, "service-identity-snapshots.json"), identitySnapshots);
	for (const run of runs) {
		writeJson(join(artifactsDir, "runs", `${run.taskId}-${run.profileId}.json`), run);
	}
	return result;
}

/**
 * Prepared operational LIVE block entry. Contains no clock/collector/transport
 * injection: host observation and runtime are constructed internally. With
 * current v1 policy / inactive v2-proposal and without effective process
 * isolation + anchored active policy it returns before creating artifacts.
 */
export async function runP07LiveBlock(
	options: P07LiveRunOptions | null | undefined,
): Promise<P07LiveBlockResult> {
	const generatedAt = new Date().toISOString();
	if (!options) {
		return blockedP07LiveBlockResult({
			runtimeMode: "LIVE",
			generatedAt,
			reasons: ["explicit authorization and activated live policy are required before any LIVE execution"],
			runId: null,
			policyVersion: null,
			authorizationReference: null,
			note: "No workspace, artifact directory or worker was created; P07-A live gate is closed.",
		});
	}
	const hostContext = observeP07LiveHostContext(generatedAt);
	const runtime = createProductionP07LiveRuntime();
	return executeP07LiveBlockEngine({ options, hostContext, runtime });
}
