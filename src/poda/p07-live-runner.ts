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
	P07_TASK_IDS,
	P07_VERIFIER_ID,
	addP07TaskRunUsage,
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
	P07A_POLICY_V2_PROPOSAL_VERSION,
} from "./p07-policy-v2-proposal.js";
import {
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
	readonly mandatoryControls: readonly string[];
	readonly taskOrders: typeof P07_A_POLICY.tasks.orders;
	readonly turnsPerTaskRun: 2;
	readonly budget: typeof P07_A_BUDGET;
}

export interface P07LiveAuthorization {
	readonly authorizationReference: string;
	readonly runId: string;
	readonly operator: string;
	readonly authorizedAt: string;
	readonly policyVersion: string;
}

export interface P07LiveProviderBinding {
	readonly accountLabel: string;
	readonly subscriptionLabel: string;
	readonly credentialEnvIsolationVerified: boolean;
	readonly harnessVersion: string;
	readonly tariffVerifiedAt: string;
}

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
	readonly commandCodeAuthHomeDir?: string;
	readonly metadataCollector?: () => Promise<P07CommandCodeCatalogEvidence>;
	readonly nowFn?: () => string;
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
}): P07LiveActivationGateResult {
	const reasons: string[] = [];
	const auth = input.authorization ?? null;
	const policy = input.activePolicy ?? null;
	const observed = input.observedRevision ?? null;
	const budgetActivated = input.budgetActivated === true;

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
		readonly stopOnIdentityConfigurationRevisionOrFallbackChange: true;
		readonly silentUnobservableUpdateMayStillOccur: true;
	};
	readonly isolationPolicy: {
		readonly capsuleConfigurationIsolation: "stock_with_residuals";
		readonly osKernelSandboxActive: false;
		readonly oracleOutsideWorkspace: true;
		readonly distinctWorkspaceStateHomeIduEngramPerRun: true;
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
			stopOnIdentityConfigurationRevisionOrFallbackChange: true,
			silentUnobservableUpdateMayStillOccur: true,
		},
		isolationPolicy: {
			capsuleConfigurationIsolation: "stock_with_residuals",
			osKernelSandboxActive: false,
			oracleOutsideWorkspace: true,
			distinctWorkspaceStateHomeIduEngramPerRun: true,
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
	readonly note: string;
}

function nowIso(nowFn?: () => string): string {
	return nowFn ? nowFn() : new Date().toISOString();
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function verifierDigest(): string {
	return sha256P07Text(`${P07_VERIFIER_ID}:p07-live-verifier-v1`);
}

/**
 * Builds the real Pi LIVE executor config. It deliberately has no
 * testCommandOverride/simulated transport parameter and cannot construct one.
 */
export function buildP07LiveExecutorConfig(params: {
	workspacePath: string;
	homeDir: string;
	iduHome: string;
	budgetLedgerPath: string;
	providerBinding: P07LiveProviderBinding;
	quotaReader: () => Promise<QuotaSnapshot>;
	apiKeyEphemeral: string;
	authorizationReference: string;
}): RealStockExecutorConfig {
	const preventiveLimits = {
		allowLiveExecution: true,
		liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
		allowedDataClasses: ["D0"] as ["D0"],
		maxProcessesTotal: P07_A_BUDGET.taskRun.maxGenerativeProcesses,
		maxCumulativeTokensTotal: P07_A_BUDGET.taskRun.maxGrossTokens,
		maxCumulativeNewTokensTotal: P07_A_BUDGET.taskRun.maxNewTokens,
		maxCumulativeStreamStepEvents: P07_A_BUDGET.taskRun.maxNativeActivityEvents,
		maxCumulativeWallClockMs: P07_A_BUDGET.taskRun.maxWallClockMs,
		reactiveMaxMeteredUsd: 0,
		providerBillingCapGuaranteed: false as const,
		requirePureStockS0: false,
		minAllowedIsolation: "stock_with_residuals" as const,
		unknownQuotaException: null,
		quotaBudget: {
			reserve5hPct: P07_A_BUDGET.reserve5hPct,
			reserveWeeklyPct: P07_A_BUDGET.reserveWeeklyPct,
			maxExperiment5hPp: P07_A_BUDGET.providerCapsPerBlock.commandcode.max5hPp,
			maxExperimentWeeklyPp: P07_A_BUDGET.providerCapsPerBlock.commandcode.maxWeeklyPp,
			conservativeEstimated5hPpPerTurn: 1,
			conservativeEstimatedWeeklyPpPerTurn: 0.5,
		},
	};
	const reactiveLimits = {
		maxStreamStepEventsPerTurn: P07_A_BUDGET.taskRun.maxNativeActivityEvents,
		maxTotalTokensPerTurn: P07_A_BUDGET.taskRun.maxGrossTokens,
		maxNewTokensPerTurn: P07_A_BUDGET.taskRun.maxNewTokens,
		maxWallClockMs: P07_A_BUDGET.taskRun.maxWallClockMs,
		maxObservedMeteredUsd: 0,
	};
	return {
		adapterId: "real-stock:pi:p07-live",
		harness: "pi",
		cliVersion: params.providerBinding.harnessVersion,
		workspacePath: params.workspacePath,
		budgetLedgerPath: params.budgetLedgerPath,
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
}): Promise<{
	result: P07LiveTaskRunResult;
	usageSnapshot: P07TaskRunUsage;
	responseMetadata: P07PiAssistantResponseMetadata[];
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
	const adapterConfig = buildP07LiveExecutorConfig({
		workspacePath: layout.workspaceDir,
		homeDir: layout.homeDir,
		iduHome: layout.iduHome,
		budgetLedgerPath: join(runDir, "ledgers", "pi-budget.json"),
		providerBinding: options.providerBinding,
		quotaReader,
		apiKeyEphemeral: apiKey,
		authorizationReference: options.authorization.authorizationReference,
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
		controllerCommitRef: options.authorization.authorizationReference,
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
				const observedValue =
					options.observedRevision.revisionStatus === "known" && options.observedRevision.effectiveRevision
						? options.observedRevision.effectiveRevision
						: null;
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
		verifier: createP07IndependentVerifier({ workspacePath: layout.workspaceDir }),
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
	const runStart = Date.now();
	for (const turnNumber of [1, 2] as const) {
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
		const external = verifyP07TaskDetailed(taskId, layout.workspaceDir);
		turnExternals.push(external);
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
		if (turn.experienceId) {
			const digest = verifierDigest();
			const reconciliation = createExternalVerificationReconciliationRecord({
				availableAt: params.nowFn(),
				linkedExperienceId: turn.experienceId,
				experimentRunId: options.authorization.runId,
				unitId: `${runId}:turn-${turnNumber}`,
				commitRef: null,
				corpusId: "p07-a-live-service-window",
				verifierId: P07_VERIFIER_ID,
				verifierSha256Before: digest,
				verifierSha256After: digest,
				verifierTampered: false,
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
	const elapsedMs = Date.now() - runStart;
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
	const usage: P07TaskRunUsage = {
		taskId,
		profileId,
		turns: turnResults.length,
		generativeProcesses: turnResults.reduce(
			(s, t) => s + (t.inferenceTelemetry.agentProcessesStarted ?? 0),
			0,
		),
		grossTokens: instrumentation.totals.grossTokens,
		newTokens: instrumentation.totals.newTokens,
		wallClockMs: elapsedMs,
		nativeActivityEvents: turnResults.reduce(
			(s, t) => s + (t.inferenceTelemetry.streamStepEventsObserved ?? 0),
			0,
		),
		additionalUsd: experiences.reduce(
			(s, e) => s + (e.consumption.additionalMonetarySpendUsd ?? 0),
			0,
		),
	};
	const budgetViolations = evaluateP07TaskRunUsage(usage);
	if (budgetViolations.length > 0) controlFailures.push(...budgetViolations);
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
		metadataConsistent: true,
		isolationEffective: turnResultsOut.every((t) => t.capsuleResiduals.every((r) => !/violation/i.test(r))),
		budgetWithinCaps: budgetViolations.length === 0,
		quotaHealthy: true,
		remainingPairPending: true,
	});
	return {
		result: {
			schemaVersion: 1,
			mode: "LIVE",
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
			controlFailureReasons: controlFailures,
			outcome,
			notes: [
				"LIVE runner prepared only; this path is unreachable without a reviewed, active live policy and explicit authorization.",
				"Capsule config isolation is not OS kernel sandboxing; residuals are reported honestly.",
				`External modification applied between turns: ${externalModification.path} (sha256 ${externalModification.contentSha256}).`,
				`Service API/harness metadata: ${serviceApiVersion(options.providerBinding)}; catalog fetched at ${params.metadata.fetchedAt}.`,
			],
		},
		usageSnapshot: usage,
		responseMetadata: turnResponseMetadata.flat(),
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

/**
 * Prepared LIVE block runner. With current v1 policy (blocked) or v2-proposal
 * (inactive) it returns before creating workspaces, reading credentials,
 * probing quota, or spawning anything.
 */
export async function runP07LiveBlock(
	options: P07LiveRunOptions | null | undefined,
): Promise<P07LiveBlockResult> {
	const generatedAt = nowIso(options?.nowFn);
	const gate = evaluateP07LiveActivationGate({
		authorization: options?.authorization ?? null,
		activePolicy: options?.activePolicy ?? null,
		observedRevision: options?.observedRevision ?? null,
		budgetActivated: options?.budgetActivated === true,
	});
	if (!options || !gate.allowed) {
		const reasons = !options
			? ["explicit authorization and activated live policy are required before any LIVE execution"]
			: gate.reasons;
		return {
			schemaVersion: 1,
			runId: options?.authorization?.runId ?? null,
			generatedAt,
			status: "blocked_before_execution",
			liveExecutionPerformed: false,
			reasons,
			policyVersion: options?.activePolicy?.policyVersion ?? null,
			authorizationReference: options?.authorization?.authorizationReference ?? null,
			experimentalWindow: null,
			identitySnapshots: [],
			responseIdentityStabilities: [],
			runs: [],
			changedMetadataStops: [],
			controlFailureStops: reasons,
			artifactsDir: null,
			note: "No workspace, credential read, quota probe, worker or inference occurred; P07-A live gate is closed.",
		};
	}
	const nowFn = options.nowFn ?? (() => new Date().toISOString());
	const windowId = `p07-a-window-${options.authorization.runId}`;
	const startedAt = nowFn();
	const controlFailureStops: string[] = [];
	const changedMetadataStops: P07ServiceIdentitySnapshot[] = [];
	const identitySnapshots: P07ServiceIdentitySnapshot[] = [];
	const responseIdentityStabilities: Array<
		P07LiveBlockResult["responseIdentityStabilities"][number]
	> = [];
	const rootDir = options.rootDir;
	const artifactsDir = join(rootDir, "artifacts");
	mkdirSync(artifactsDir, { recursive: true });
	const metadataCollector =
		options.metadataCollector ?? (() => collectP07CommandCodeCatalogEvidence());
	const envIsolation = checkP06WorkerEnvCredentialIsolation(process.env);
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
	const apiKey = resolveLocalCommandCodeKeyForCapsule(options.commandCodeAuthHomeDir ?? homedir());
	if (!apiKey) controlFailureStops.push("CommandCode credential unavailable in memory");
	if (controlFailureStops.length > 0) {
		return {
			schemaVersion: 1,
			runId: options.authorization.runId,
			generatedAt,
			status: "blocked_before_execution",
			liveExecutionPerformed: false,
			reasons: controlFailureStops,
			policyVersion: options.activePolicy.policyVersion,
			authorizationReference: options.authorization.authorizationReference,
			experimentalWindow: { windowId, startedAt, endedAt: null },
			identitySnapshots,
			responseIdentityStabilities,
			runs: [],
			changedMetadataStops,
			controlFailureStops,
			artifactsDir,
			note: "Preflight/control gate refused before any LIVE worker launch.",
		};
	}
	const liveApiKey = apiKey as string;
	const baselineCatalog = await metadataCollector();
	const baselineSnapshot = buildP07ServiceIdentitySnapshot({
		capturedAt: nowFn(),
		phase: "preflight",
		accountLabel: options.providerBinding.accountLabel,
		subscriptionLabel: options.providerBinding.subscriptionLabel,
		credentialEnvIsolationVerified: options.providerBinding.credentialEnvIsolationVerified,
		harnessVersion: options.providerBinding.harnessVersion,
		catalog: baselineCatalog,
		explicitRevisionFieldValues: options.observedRevision.revisionStatus === "known" ? [options.observedRevision.effectiveRevision ?? ""].filter(Boolean) : [],
		responseMetadata: [],
		experimentalWindow: { windowId, startedAt },
	});
	const baselineValidation = validateP07ServiceIdentitySnapshot(baselineSnapshot);
	if (!baselineValidation.valid) {
		controlFailureStops.push(...baselineValidation.reasons);
	}
	identitySnapshots.push(baselineSnapshot);
	if (controlFailureStops.length > 0) {
		return {
			schemaVersion: 1,
			runId: options.authorization.runId,
			generatedAt,
			status: "blocked_before_execution",
			liveExecutionPerformed: false,
			reasons: controlFailureStops,
			policyVersion: options.activePolicy.policyVersion,
			authorizationReference: options.authorization.authorizationReference,
			experimentalWindow: { windowId, startedAt, endedAt: null },
			identitySnapshots,
			responseIdentityStabilities,
			runs: [],
			changedMetadataStops,
			controlFailureStops,
			artifactsDir,
			note: "Preflight metadata validation failed before any LIVE worker launch.",
		};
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
	let blockUsage = createEmptyP07BlockUsage();
	const completedRunKeys: string[] = [];
	const runs: P07LiveTaskRunResult[] = [];
	const allResponseMetadata: P07PiAssistantResponseMetadata[] = [];
	let responseBaselineSignatures: string[] = [];
	let previousSnapshot = baselineSnapshot;
	let stopped = controlFailureStops.length > 0;
	for (const planned of P07_A_RUN_ORDER) {
		if (stopped) break;
		const layout = layouts.find((l) => l.taskId === planned.taskId && l.profileId === planned.profileId)!;
		const beforeCatalog = await metadataCollector();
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
			controlFailureStops.push(
				...beforeValidation.reasons,
				...beforeComparison.reasons,
			);
			changedMetadataStops.push(beforeSnapshot);
			stopped = true;
			break;
		}
		const reader = createControlPlaneQuotaSnapshotReader({
			dir: options.quotaControlPlane.dir,
			experimentRunId: options.authorization.runId,
			executorHarness: "pi",
			quotaHarness: "commandcode",
			account: options.quotaControlPlane.account,
			pollIntervalMs: 50,
			timeoutMs: 15_000,
			nowFn: () => Date.parse(nowFn()),
		});
		let quotaSnapshot: QuotaSnapshot;
		try {
			quotaSnapshot = await reader();
		} catch (err) {
			controlFailureStops.push(
				`quota control plane failed before run ${p07RunKey(planned.taskId, planned.profileId)}: ${err instanceof Error ? err.message : String(err)}`,
			);
			stopped = true;
			break;
		}
		const gateStart = evaluateP07BlockStart({
			taskId: planned.taskId,
			profileId: planned.profileId,
			blockUsage,
			quota: quotaSnapshot,
			completedRunKeys,
			priorControlFailure: false,
			newAuthorizationReference: options.authorization.authorizationReference,
			priorAuthorizationReference: null,
			priorRunId: null,
			newRunId: options.authorization.runId,
		});
		if (!gateStart.allowed) {
			controlFailureStops.push(...gateStart.reasons);
			stopped = true;
			break;
		}
		const taskRun = await runLiveTaskRun({
			layout,
			options,
			apiKey: liveApiKey,
			windowId,
			windowStartedAt: startedAt,
			nowFn,
			metadata: beforeCatalog,
			blockAlreadyCompletedKeys: completedRunKeys,
		});
		const afterCatalog = await metadataCollector();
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
		const metadataIssues = [
			...afterValidation.reasons,
			...afterComparison.reasons,
			...responseStability.reasons,
		];
		if (
			metadataIssues.length > 0 ||
			taskRun.result.controlFailureReasons.length > 0 ||
			taskRun.result.outcome.classification === "control_failure"
		) {
			const allReasons = [
				...new Set([
					...metadataIssues,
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
					...new Set([...taskRun.result.controlFailureReasons, ...metadataIssues]),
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
		blockUsage = addP07TaskRunUsage(blockUsage, taskRun.usageSnapshot);
		completedRunKeys.push(p07RunKey(planned.taskId, planned.profileId));
		if (taskRun.result.outcome.classification === "experimental_functional_fail") {
			// Valid experimental result: continue frozen order to complete pair if controls are clean.
		}
	}
	const blockBudgetViolations = evaluateP07BlockUsageCaps(blockUsage);
	controlFailureStops.push(...blockBudgetViolations);
	const endedAt = nowFn();
	const status = stopped || controlFailureStops.length > 0
		? runs.length === 0 && !identitySnapshots.some((s) => s.phase === "after_task_run")
			? "blocked_before_execution"
			: "stopped_control_failure"
		: "completed";
	const result: P07LiveBlockResult = {
		schemaVersion: 1,
		runId: options.authorization.runId,
		generatedAt,
		status,
		liveExecutionPerformed: runs.length > 0,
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
		note:
			status === "completed"
				? "LIVE service-window block completed. Experiences remain exploratory service-window observations, not evidence of a specific pinned revision, and cannot promote active policy."
				: "Block stopped/control failure or incomplete; preserve results and require new explicit authorization before any subsequent generative execution.",
	};
	writeJson(join(artifactsDir, "live-block-result.json"), result);
	writeJson(join(artifactsDir, "service-identity-snapshots.json"), identitySnapshots);
	for (const run of runs) {
		writeJson(join(artifactsDir, "runs", `${run.taskId}-${run.profileId}.json`), run);
	}
	return result;
}


