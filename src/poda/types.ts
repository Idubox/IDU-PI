/**
 * PODA P00 — Shared contracts for the external pre-launch meta-harness controller.
 *
 * Architectural invariants:
 * - Core is 100% independent of Pi, TUI, browser/web, and any single model/provider.
 * - Strictly separates classification, execution route, capability mediation, and verification.
 * - Separates conversational, experimental, and operational memory planes.
 * - Preserves `unknown !== 0` (`null` is never coerced to `0`).
 */
import type {
	CapabilityCatalogSnapshot,
	CapabilityDescriptor,
	OperationIntent,
} from "../capability-catalog.js";
import type { ClassificationTier, ClassifierRegistry } from "../classifier-registry.js";
import type {
	ControlPlaneAuthority,
	DirectResolverSpec,
	IduDoAction,
	IduDoResult,
	MediationMode,
	ScoreKind,
	VerifiedArtifactEntry,
} from "../idu-do.js";
import type { DeliveryModality } from "./backpack-planner.js";
import type {
	StructuralContextCategory,
	StructuralContextCoverageReport,
	StructuralImpactResult,
	StructuralResolutionMode,
} from "./structural-resolver.js";
import type { McpSecurityCore } from "../mcp-security-core.js";
import type { PodaReasoningProfileEvidence } from "./p07-5-reasoning-profile.js";
import type { PodaPiRequestObservation } from "./p07-5-request-telemetry.js";
import type {
	PodaContextUsageObservation,
	PodaNativeCompactionEvent,
} from "./p07-5-context-compaction-contract.js";
import type {
	AccountQuotaState,
	AdaptiveBypassDecision,
	AdvisorPolicy,
	BillingKind,
	CacheSwitchEconomicsResult,
	DataClass,
	ExecutionMechanism,
	GateViolation,
	ProcessTerminationStatus,
	ProviderCachePricing,
	QuotaAttributionStatus,
	RouteCandidate,
	RouteClass,
	SubtractiveProposal,
	TaskClass,
	TokenTelemetryBreakdown,
} from "../routing-advisor.js";
import type { CapsuleIsolationLevel, CapsuleMode, ReasoningAccountingMode } from "../types.js";
import type { CodexCapsuleProfile } from "../worker-capsule.js";
import type {
	DeliveredBackpackReport,
	PlannedBackpack,
	VerifiedBackpackUsageReport,
} from "./backpack-planner.js";
import type { CodexRolloutTelemetrySummary } from "./codex-rollout.js";
import type { EcosystemCatalogSnapshot } from "./ecosystem-catalog.js";
import type { DiscoveredModelCandidate, ProviderAuthSummary } from "../optimizer/types.js";
import type { QuotaSnapshot } from "../types.js";
import type {
	CommandCodeResidualInspection,
	PrivacyAttestationOverride,
	ShadowDeviationRecord,
	ShadowLearningRecommendationRecord,
	SupervisedExperienceCorpus,
} from "./supervised-learning.js";

// ---------------------------------------------------------------------------
// 1. Session Identity, Cache State & Absence Catch-Up (Conditions 5 & 6)
// ---------------------------------------------------------------------------

/**
 * Complete session identity: a session is ONLY resumable when every field
 * matches (`fingerprintSha256` identical). Never conflates sessions across
 * workspace, account, model, harness, CLI version, tool config, or policy.
 */
export interface PodaSessionIdentity {
	projectId: string;
	workspacePath: string;
	accountKey: string | null;
	model: string | null;
	/** Optional reasoning effort (distinct from model and speed/service tier). */
	effort?: string | null;
	/** Optional provider speed/service tier (e.g. Codex `service_tier = "fast"`). */
	serviceTier?: string | null;
	harness: string;
	cliVersion: string;
	toolConfigHash: string;
	/** Pre-launch backpack fingerprint bound into effective session identity (P03.1.1). */
	backpackFingerprint?: string | null;
	effectivePolicyHash: string;
	capsuleIsolation: CapsuleIsolationLevel | "not_applicable";
	fingerprintSha256: string;
}

/**
 * Resuming a session NEVER guarantees a warm prompt cache.
 * Observed warmth and unknown state are tracked separately.
 */
export type CacheWarmthState = "observed_warm" | "observed_cold" | "unknown";

export type CacheReuseDenominatorKind =
	| "opencode_additive"
	| "pi_additive"
	| "claude_additive"
	| "codex_inclusive"
	| "unknown";

export interface SessionCacheState {
	cacheWarmth: CacheWarmthState;
	/** Observed fraction of prompt tokens served from cache in [0, 1], or `null` when unknown. */
	observedCacheReuseRatio: number | null;
	cacheReuseDenominatorKind: CacheReuseDenominatorKind;
	observedPrefixTokens: number | null;
	lastObservedInputTokens?: number | null;
	lastObservedOutputTokens?: number | null;
	lastObservedReasoningTokens?: number | null;
	lastObservedCacheReadTokens: number | null;
	lastObservedCacheWriteTokens: number | null;
	lastUpdatedAt: string | null;
}

export interface WorkspaceDeltaEvent {
	eventId: string;
	turnNumber: number;
	timestamp: string;
	actorSessionId: string | null;
	actorRoute: RouteClass;
	actorHarness: string | null;
	summary: string;
	changedFiles: string[];
	commitRef: string | null;
}

export interface AbsenceCatchupBrief {
	sessionId: string;
	lastActiveTurn: number;
	currentTurn: number;
	missedEvents: WorkspaceDeltaEvent[];
	summaryText: string;
}

export interface PodaSessionRecord {
	sessionId: string;
	nativeSessionId: string | null;
	parentSessionId: string | null;
	identity: PodaSessionIdentity;
	cache: SessionCacheState;
	createdAt: string;
	lastActiveAt: string;
	lastActiveTurn: number;
	resumedCount: number;
	stickyDataClass: DataClass;
	/** Optional granted intent recorded when session was opened (used to refuse reusing escalated sessions). */
	grantedIntent?: OperationIntent;
	/** Optional active capability IDs materialized into this session (used to refuse reusing revoked capabilities). */
	activeCapabilityIds?: string[];
	/** Optional planned backpack fingerprint materialized into this session. */
	backpackFingerprint?: string | null;
	/** Native harness session storage directory (kept separate from temp credentials/capsules). */
	authorizedSessionDir?: string | null;
	/** Whether this session is marked closed/expired/revoked under retention or security rules. */
	retentionState?: "active" | "closed" | "revoked" | "pruned";
}

// ---------------------------------------------------------------------------
// 1b. P05.0 Native Continuity, Dynamic Switching & Cross-Executor Handoffs
// ---------------------------------------------------------------------------

export type HarnessResumeMutationAction =
	| "reuse_compatible_session"
	| "authorized_hot_backpack_switch"
	| "mandatory_fresh_session"
	| "executor_switch"
	| "abstain_security_or_incompatibility";

export interface HarnessResumeCapabilitySpec {
	readonly harness: string;
	readonly nativeSessionIdFormat:
		| "ses_prefix"
		| "uuid_v4_or_v7"
		| "pi_session_id_or_path"
		| "uuid_v4_or_alias";
	readonly sessionStorageKind:
		| "opencode_db_dir"
		| "codex_home_sessions"
		| "pi_session_dir_jsonl"
		| "claude_project_dir";
	readonly supportsResumeWithHotMcpMutation: boolean;
	readonly supportsResumeWithHotSkillMutation: boolean;
	readonly supportsResumeWithHotInstructionMutation: boolean;
	readonly requiresDedicatedSessionDirForIsolation: boolean;
	readonly verifiedFrom: string;
	readonly caveats: string;
}

export interface BackpackSwitchEvaluation {
	action: HarnessResumeMutationAction;
	sourceSessionId: string | null;
	targetHarness: string;
	hotSwitchRequested: boolean;
	hotSwitchSupportedByHarness: boolean;
	mutationsDetected: string[];
	revokedCapabilitiesOrPermissions: string[];
	sensitiveDowngradeBlocked: boolean;
	reason: string;
}

export type CrossExecutorHandoffCategory =
	| "original_requirements"
	| "accepted_decisions"
	| "restrictions_and_policies"
	| "changes_made"
	| "verifications_run"
	| "pending_tasks"
	| "relevant_facts";

export interface CrossExecutorHandoffCoverageReport {
	requiredCategories: CrossExecutorHandoffCategory[];
	presentCategories: CrossExecutorHandoffCategory[];
	missingCategories: CrossExecutorHandoffCategory[];
	unknownCategories: CrossExecutorHandoffCategory[];
	complete: boolean;
	compactCharLength: number;
	maxChars: number | null;
}

export interface CrossExecutorHandoffArtifact {
	schemaVersion: 1;
	handoffId: string;
	createdAt: string;
	sourceSessionId: string | null;
	sourceHarness: string | null;
	sourceModel: string | null;
	targetHarness: string;
	targetModel: string | null;
	sourceDataClass: DataClass;
	targetDataClass: DataClass;
	targetMaxAllowedDataClass: DataClass;
	targetEffectiveIntent: OperationIntent;
	transferAuthorized: boolean;
	transferBlockedReason: string | null;
	originalRequirements: string[];
	acceptedDecisions: string[];
	restrictionsAndPolicies: string[];
	changesMade: string[];
	verificationsRun: string[];
	pendingTasks: string[];
	relevantFacts: string[];
	unknownSections: CrossExecutorHandoffCategory[];
	engramPolicy: {
		onDemandReadOnlyForWorkers: true;
		controllerOwnsWrites: true;
		notesReferenced: number;
	};
	coverage: CrossExecutorHandoffCoverageReport;
	compactPromptBlock: string;
	artifactSha256: string;
}

export interface SessionRetentionPolicy {
	maxSessionsPerConversation: number;
	maxIdleAgeMs: number;
	preserveActiveSession: boolean;
	deleteAuthorizedSessionDirsOnPrune: boolean;
}

export interface SessionRetentionReport {
	evaluatedAt: string;
	keptSessionIds: string[];
	prunedSessionIds: string[];
	removedSessionDirs: string[];
	keptReasonBySessionId: Record<string, string>;
}

export interface SessionLockStatus {
	sessionId: string;
	lockPath: string;
	acquired: boolean;
	ownerPid: number | null;
	blockedByActivePid: number | null;
}

// ---------------------------------------------------------------------------
// 2. Separated Four-Stage Decisions & Inference Telemetry (Conditions 2 & 8)
// ---------------------------------------------------------------------------

export interface ClassificationStageResult {
	invoked: boolean;
	adapterId: string | null;
	tierExecuted: ClassificationTier | null;
	scoreKind: ScoreKind | null;
	status: "selected" | "ambiguous" | "abstain" | "skipped" | "blocked";
	recommendedIds: string[];
	usedModelInference: boolean;
	/** Exact gross/new totals when accounting mode is proven, or `null` when reasoning inclusion is unknown. */
	exactObservedGrossTokens?: number | null;
	exactObservedNewTokens?: number | null;
	/** Conservative [inclusiveLowerBound, disjointUpperBound] interval when reasoning inclusion is unknown. */
	grossTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	newTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	reasoningInclusionUncertain?: boolean;
	latencyMs: number;
	meteredCostUsd: number | null;
	apiEquivalentUsd: number | null;
	warnings: string[];
}

export type SessionContinuityOutcome =
	| "compatible_reuse"
	| "authorized_hot_backpack_switch"
	| "forced_fresh_session_mismatch"
	| "forced_fresh_session_forbidden_prior"
	| "forced_fresh_session_context_admin"
	| "executor_switch"
	| "new_session_no_prior";

export interface RouteStageResult {
	recommendedRoute: RouteClass;
	recommendedMechanism: ExecutionMechanism;
	selectedCandidateId: string | null;
	reusedSessionId: string | null;
	switchedFromSessionId: string | null;
	/** Explicit P03.1.1 continuity classification (distinguishes compatible reuse, authorized hot-switch, and mandatory fresh sessions). */
	sessionContinuityOutcome?: SessionContinuityOutcome;
	/** Explicit P05.0 5-state switch decision including executor switches and security/incompatibility abstention. */
	backpackSwitchDecision?: BackpackSwitchEvaluation | null;
	/** Verified minimal sufficient handoff when transitioning across sessions or executors. */
	crossExecutorHandoff?: CrossExecutorHandoffArtifact | null;
	cacheSwitchEconomics: CacheSwitchEconomicsResult | null;
	absenceCatchup: AbsenceCatchupBrief | null;
	rationale: string;
	violations: GateViolation[];
	warnings: string[];
}

export interface MediationStageResult {
	mode: MediationMode;
	bypassDecision: AdaptiveBypassDecision | null;
	iduDoActionsExecuted: IduDoAction[];
	rationale: string;
}

export interface VerificationStageResult {
	executed: boolean;
	verifierId: string | null;
	verifiedPass: boolean | null;
	defectsCount: number | null;
	evidenceRefs: string[];
	notes: string[];
	/**
	 * Behaviour of the dispatched work unit, when the mission checks it. `verifiedPass`
	 * stays the verdict of the verifier; success of the work needs both.
	 */
	workUnit?: {
		workUnitId: string;
		/** `not_checked`: this unit has no behaviour check, so only the verifier speaks for it. */
		status: "satisfied" | "unsatisfied" | "unknown" | "not_checked";
		failures: string[];
		/** Other planned units that are not done yet. */
		pendingWorkUnits: number;
	};
}

export type InferenceCountSemantics =
	| "step_events_not_proven_1to1_model_calls"
	| "aggregated_turn_event_not_model_calls"
	| "claude_result_not_model_calls"
	| "exact_provider_calls"
	| "deterministic_zero"
	| "simulated_only"
	| "unknown";

export type StreamEventKind =
	| "opencode_step_finish"
	| "codex_turn_completed"
	| "pi_turn_end"
	| "claude_result"
	| "deterministic_none"
	| "simulated"
	| "unknown";

/**
 * Strictly separates deterministic local tool processes, planned executors,
 * actual OS agent processes started, classifier calls, and observed stream
 * step events vs. model inferences (Conditions 4 & 9).
 */
export interface InferenceTelemetry {
	/** Local deterministic non-LLM tool processes invoked (e.g. `git status` in R0). */
	deterministicToolProcesses: number;
	/** Executor runs planned by the controller. */
	plannedExecutorRuns: number;
	/** Actual OS agent CLI processes started (`spawn` succeeded). */
	agentProcessesStarted: number;
	l0DeterministicClassifierCalls: number;
	semanticClassifierCalls: number;
	executorCalls: number;
	verifierCalls: number;
	/** Count of provider stream events (`step_finish` for OpenCode, `turn.completed` for Codex); NOT assumed 1:1 with model calls. */
	streamStepEventsObserved: number;
	/** Provider-specific stream event kind so `turn.completed` is never equated with `step_finish`. */
	streamEventKind?: StreamEventKind;
	/** Exact observed model inferences when proven, or `null` when provider only emits aggregated step events. */
	observedModelInferences: number | null;
	inferenceCountSemantics: InferenceCountSemantics;
	/**
	 * Total exact model inferences across classifier + executor + verifier, or `null` whenever
	 * any component has `observedModelInferences === null` (NEVER substituted with `streamStepEventsObserved`).
	 */
	totalModelInferences: number | null;
	/** Fine-grained token usage telemetry (`null` fields = unknown, never coerced to 0). */
	tokenUsage?: TokenTelemetryBreakdown | null;
}

// ---------------------------------------------------------------------------
// 3. Three Distinct Memory Planes + Optional Semantic Memory (Condition 3)
// ---------------------------------------------------------------------------

/** Conversational memory turn (stored checksummed & scrubbed in conversations/<id>.jsonl). */
export interface PodaConversationTurn {
	schemaVersion: 1;
	conversationId: string;
	turnNumber: number;
	timestamp: string;
	/** Unique immutable ExperienceRecord ID emitted for this turn (used to link append-only post-verifications). */
	experienceId?: string;
	/** Optional immutable PredictionRecord ID recorded BEFORE execution (P03.1). */
	predictionId?: string | null;
	/** Optional pre-launch PlannedBackpack summary (P03.1). */
	plannedBackpack?: PlannedBackpack | null;
	/** Optional verified delivered backpack report (P03.1). */
	deliveredBackpack?: DeliveredBackpackReport | null;
	/** Optional post-execution verified backpack usage report (P03.1). */
	verifiedBackpackUsage?: VerifiedBackpackUsageReport | null;
	/** P04.2/P04.2.1 read-only pre-execution frozen shadow recommendation (ZERO execution authority). */
	shadowRecommendation?: ShadowLearningRecommendationRecord | null;
	/** P04.3-A.5 semantic preservation audit of any R0 structural brief delivered to the executor. */
	structuralContextCoverage?: StructuralContextCoverageReport | null;
	/** P04.2.1 append-only independent post-execution deviation linked to frozen shadow prediction. */
	shadowDeviation?: ShadowDeviationRecord | null;
	dataClass: DataClass;
	/** Redacted/policy-scrubbed prompt summary (D3 content NEVER stored verbatim). */
	redactedPrompt: string;
	/** Redacted/policy-scrubbed outcome summary. */
	responseSummary: string;
	classification: ClassificationStageResult;
	route: RouteStageResult;
	mediation: MediationStageResult;
	verification: VerificationStageResult;
	inferenceTelemetry: InferenceTelemetry;
	dryRun: boolean;
	/** Explicit provenance separating real deterministic decisions from simulated or real stock executor output. */
	executionProvenance:
		| "deterministic_local"
		| "simulated_adapter"
		| "dry_run_plan"
		| "real_stock_executor"
		| "abstained";
}

export interface PendingUnknownOutcome {
	turnNumber: number;
	taskId: string;
	routeClass: RouteClass;
	capabilityOrHarness: string;
	recordedAt: string;
	/** Guaranteed false: restarts MUST NEVER auto-re-execute unknown-outcome operations. */
	retrySafe: false;
	reason: string;
}

/** Operational memory state persisted atomically per conversation. */
export interface PodaOperationalState {
	schemaVersion: 1;
	conversationId: string;
	projectId: string;
	workspacePath: string;
	createdAt: string;
	updatedAt: string;
	turnCount: number;
	stickyDataClass: DataClass;
	activeSessionId: string | null;
	sessions: Record<string, PodaSessionRecord>;
	workspaceDeltas: WorkspaceDeltaEvent[];
	/** Operations that terminated with unknown outcome; never auto-re-executed on restart. */
	pendingUnknownOutcomes: PendingUnknownOutcome[];
}

/**
 * Optional out-of-band semantic memory provider (e.g. Engram on the controller side).
 * NEVER injected into stock executor MCP schemas unless explicitly authorized.
 */
export interface OptionalSemanticMemoryProvider {
	readonly providerId: string;
	readonly injectedIntoExecutors: false;
	search(params: {
		projectId: string;
		query: string;
		dataClass: DataClass;
		limit: number;
	}): Promise<Array<{ id: string; summary: string; dataClass: DataClass }>>;
	recordNote?(params: {
		projectId: string;
		conversationId: string;
		summary: string;
		dataClass: DataClass;
	}): Promise<void>;
}

// ---------------------------------------------------------------------------
// 4. Pluggable Executors, Verifiers, Broker & Cockpits (Conditions 2, 7, 9, 11)
// ---------------------------------------------------------------------------

export interface PodaExecutorPlan {
	routeClass: Exclude<RouteClass, "R0_DIRECT_TOOL" | "R3_ABSTAIN">;
	mechanism: ExecutionMechanism;
	mediation: MediationMode;
	sessionId: string;
	/** Provider-native session ID (e.g. OpenCode `ses...`) required when `resumed === true`. */
	nativeSessionId?: string | null;
	resumed: boolean;
	parentSessionId: string | null;
	identity: PodaSessionIdentity;
	prompt: string;
	absenceCatchup: AbsenceCatchupBrief | null;
	allowedMcps: string[];
	/** Optional pre-launch backpack + passive catalog for capsule compilation (P03.1). */
	plannedBackpack?: PlannedBackpack | null;
	ecosystemCatalog?: EcosystemCatalogSnapshot | null;
	/** Dedicated persisted session dir kept separate from disposable credentials/capsule files (P05.0). */
	authorizedSessionDir?: string | null;
	/** Preserve authorized native session directory on capsule cleanup (only temp credentials/configs removed). */
	preserveAuthorizedSessionDir?: boolean;
	/** Minimal verified handoff artifact when switching sessions/executors under D0-D3 gates. */
	handoffArtifact?: CrossExecutorHandoffArtifact | null;
	/** Coordinated memory invariant enforced across all PODA workers. */
	engramPolicy?: {
		onDemandReadOnlyForWorkers: true;
		controllerOwnsWrites: true;
	};
	dryRun: boolean;
}

export interface PodaExecutorResponse {
	ok: boolean;
	/** Explicitly marks whether output came from a dry-run plan, simulated adapter, or real stock executor. */
	provenance: "dry_run_plan" | "simulated_adapter" | "real_stock_executor";
	/** True when post-dispatch failure left external side-effect state unknown (forbids auto-retry/re-exec). */
	outcomeUnknown?: boolean;
	nativeSessionId: string | null;
	summary: string;
	changedFiles: string[];
	commitRef: string | null;
	observedCacheWarmth: CacheWarmthState;
	/** Observed fraction of prompt tokens served from cache in [0, 1], or `null` when unknown. */
	observedCacheReuseRatio?: number | null;
	/** Prior-prefix cache reuse indicator on the first step event (NOT exclusive proof of inter-turn cache). */
	firstStepCacheReuseRatio?: number | null;
	cacheReuseDenominatorKind?: CacheReuseDenominatorKind;
	observedPrefixTokens: number | null;
	observedCacheReadTokens: number | null;
	observedCacheWriteTokens: number | null;
	observedInputTokens?: number | null;
	observedOutputTokens?: number | null;
	observedReasoningTokens?: number | null;
	observedGrossTokens?: number | null;
	observedNewTokens?: number | null;
	processTermination?: ProcessTerminationStatus;
	interruptionCause?: string | null;
	/** Config-level capsule isolation actually achieved (kept distinct from OS kernel sandboxing). */
	capsuleIsolation?: CapsuleIsolationLevel;
	/** Active Codex capsule profile (`"stock_with_residuals"` vs `"isolated_codex_home"`). */
	codexCapsuleProfile?: CodexCapsuleProfile;
	/** Explicit config/prompt residuals (e.g. Codex `~/.codex/AGENTS.md` under `--ignore-user-config`). */
	capsuleResiduals?: string[];
	/** Requested provider service/speed tier (e.g. `"fast"`), strictly separate from `observedServiceTier`. */
	requestedServiceTier?: string | null;
	/** Effectively observed service/speed tier echoed by provider stream or rollout, or `null` when unknown. */
	observedServiceTier?: string | null;
	/** Resolved `reasoningAccountingMode` observed in stream/provider telemetry (`unknown` !== inclusive). */
	observedReasoningAccountingMode?: ReasoningAccountingMode;
	/** Effective runtime policies observed from rollout `turn_context`, when available. */
	effectivePolicies?: {
		sandboxPolicy: string | null;
		approvalPolicy: string | null;
		observedServiceTier: string | null;
		source: string;
	} | null;
	/** Optional sanitized read-only rollout telemetry summary (never stores raw prompts or credentials). */
	rolloutTelemetry?: CodexRolloutTelemetrySummary | null;
	/** Optional on-disk verified delivery report when a PlannedBackpack was compiled into the capsule (P03.1). */
	deliveredBackpack?: DeliveredBackpackReport | null;
	/** Optional list of capability IDs proven used during execution (from rollout/stream/simulator). */
	verifiedUsedCapabilityIds?: string[];
	/** Capability IDs whose execution was attempted/failed/uncorroborated inside nested sandbox execution (P03.3). */
	unverifiableUsageIds?: string[];
	/** Number of actual OS agent processes spawned (0 for dry-run/simulated, 1 for real spawn). */
	agentProcessesStarted?: number;
	/** Raw provider stream events (`step_finish` for OpenCode, `turn.completed` for Codex). */
	streamStepEventsObserved?: number;
	streamEventKind?: StreamEventKind;
	/** Budget-native activity events: unique assistant responses + unique tool calls (start/end deduplicated). */
	nativeActivityEventsObserved?: number;
	nativeActivityEventSemantics?: string;
	/** Effective Pi retry configuration verified through Pi's SettingsManager, not only requested args. */
	piRetryEffectiveConfig?: {
		enabled: boolean;
		maxRetries: number;
		providerMaxRetries: number | null;
		source: string;
	} | null;
	/** Per-request output ceiling configured for this mission (not a claim of verified model capability). */
	maxOutputTokensPerRequest?: number | null;
	/** Last assistant message termination signals as reported by Pi; never private reasoning text. */
	lastAssistantStopReason?: string | null;
	lastAssistantRawStopReason?: string | null;
	lastAssistantFinishReason?: string | null;
	/** Visible assistant text bytes observed in the turn (thinking/private reasoning excluded). */
	assistantVisibleTextBytes?: number | null;
	/** Tool call events observed in the turn (start/end deduplicated). */
	toolCallEventsObserved?: number | null;
	/** Modular reasoning capabilities/requested/effective/observed evidence (never private reasoning text). */
	reasoningProfile?: PodaReasoningProfileEvidence | null;
	/** Per-request Pi observations for the turn (one assistant message per provider request). */
	requestTelemetry?: readonly PodaPiRequestObservation[];
	/** Native Pi compaction events observed in the turn (metadata only, no summary text). */
	nativeCompactionEvents?: readonly PodaNativeCompactionEvent[];
	/** Read-only observed context occupancy estimate and native compaction events. */
	contextObservation?: PodaContextUsageObservation | null;
	/** Proven model call count, or `null` when step/turn events are not proven 1:1 with model calls. */
	observedModelInferences?: number | null;
	inferenceCountSemantics?: InferenceCountSemantics;
	/** Pay-per-use metered cost (`null` for flat subscriptions without per-use billing). */
	meteredCostUsd: number | null;
	/** Incremental monetary spend on top of any flat subscription (`0` when no overage, `null` if unknown). */
	additionalMonetarySpendUsd?: number | null;
	apiEquivalentUsd: number | null;
	/** Observed account quota delta + honest attribution (never claims exclusive attribution under concurrency). */
	quotaDelta?: {
		accountKey: string;
		window5hPp: number | null;
		windowWeeklyPp: number | null;
		attributionStatus: QuotaAttributionStatus;
		resetsAt5h: string | null;
		resetsAtWeekly: string | null;
	} | null;
	/** Exact gross/new totals when accounting mode is proven, or `null` when reasoning inclusion is unknown. */
	exactObservedGrossTokens?: number | null;
	exactObservedNewTokens?: number | null;
	/** Conservative [inclusiveLowerBound, disjointUpperBound] interval when reasoning inclusion is unknown. */
	grossTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	newTokensBounds?: { lowerInclusive: number; conservativeUpperDisjoint: number } | null;
	reasoningInclusionUncertain?: boolean;
	latencyMs: number;
	/** Time spent initializing capsule config before child process launch (`null` when not measured). */
	capsuleInitMs?: number | null;
	/** Time from child launch to first observable JSON stream event (`null` when 0 events or unknown). */
	timeToFirstObservableEventMs?: number | null;
	/** Planned CLI command/capsule info when running in dry-run mode (0 processes spawned). */
	dryRunArtifact?: {
		capsuleMode: CapsuleMode;
		capsuleIsolation: CapsuleIsolationLevel;
		plannedArgs: string[];
		globalConfigTouched: false;
	};
}

export interface PodaExecutorAdapter {
	readonly adapterId: string;
	readonly harness: string;
	readonly cliVersion: string;
	readonly dryRunSafe: boolean;
	/** Adapters can NEVER claim administrative security approval authority (Condition 7). */
	readonly canApproveSecurity: false;
	execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse>;
}

export interface PodaVerifierAdapter {
	readonly verifierId: string;
	readonly usesModelInference: boolean;
	verify(params: {
		taskId: string;
		routeClass: RouteClass;
		changedFiles: string[];
		summary: string;
		dryRun: boolean;
	}): Promise<VerificationStageResult>;
}

/**
 * Condition 9: Minimal contract for a future external broker allowing delegated
 * workers (`IDU_WORKER=true`) to request authorized capabilities WITHOUT acquiring
 * recursive delegation (`prepare_specialist`) or administrative approval rights.
 * Simulation-only in PODA P00.
 */
export interface WorkerBrokerCapabilityRequest {
	workerRunId: string;
	taskId: string;
	action: Exclude<IduDoAction, "prepare_specialist"> | "prepare_specialist";
	query?: string;
	capabilityId?: string;
	capabilityIds?: string[];
	arguments?: Record<string, unknown>;
	requestedDataClass?: DataClass;
	requestedIntent?: OperationIntent;
}

export interface WorkerCapabilityBroker {
	readonly brokerId: string;
	readonly simulatedOnly: boolean;
	requestCapability(req: WorkerBrokerCapabilityRequest): Promise<IduDoResult>;
}

/**
 * Decoupled cockpit contract so P00 runs in minimal REPL/CLI today while
 * preserving clean hooks for Pi, existing ANSI TUI (`src/tui.ts`), and
 * secure ephemeral loopback Web UI (`src/ecosystem/disk/map.ts`).
 */
export interface PodaCockpitAdapter {
	readonly cockpitId: string;
	readonly kind: "cli_repl" | "ansi_tui" | "web_loopback" | "pi_extension";
	renderTurnResult(turn: PodaConversationTurn): string;
	renderAblationReport(report: SubtractiveAnalysisReport): string;
}

export interface SubtractiveAnalysisReport {
	conversationId: string;
	experienceCount: number;
	realObservationCount: number;
	syntheticFixtureCount: number;
	/** Confirms simulated/dry-run episodes never feed real performance estimates. */
	realPerformanceEstimatesUntouched: true;
	proposals: SubtractiveProposal[];
	/** Condition 12: analysis and proposal only; NEVER auto-edits or claims effective learning. */
	autoEditForbidden: true;
	learningStatus: "observational_proposal_only";
	/** P03.1 epistemic invariant: low usage frequency alone NEVER proves a capability is dispensable (e.g. rare security/audit controls). */
	frequencyNotProofOfDispensability: true;
	epistemicNote: string;
}

// ---------------------------------------------------------------------------
// 5. Controller Turn Input & Configuration
// ---------------------------------------------------------------------------

export interface PodaTurnInput {
	taskId?: string;
	/** Optional task/benchmark family identifier (e.g. `"v2-ledger-cycle"`) for predictor stratification. */
	taskFamily?: string | null;
	/** Optional explicit delivery/arm modality label (`"stock_s0"`, `"poda_resolve"`, `"poda_expose"`, etc.). */
	modalityHint?: string | null;
	prompt: string;
	taskClass: TaskClass;
	requiresWrite: boolean;
	divisible: boolean;
	canResolveWithDirectTool: boolean;
	/** Optional caller hint ONLY; control plane owns effective authority (Condition 7). */
	requestedDataClass?: DataClass;
	requestedIntent?: OperationIntent;
	/** Explicit candidate set supplied by caller/configuration (evaluated by real routing-advisor.ts). */
	candidates: RouteCandidate[];
	/** Optional pricing table by candidateId for cache-switch economics & adaptive bypass. */
	pricingByCandidateId?: Record<string, ProviderCachePricing>;
	/** Optional schema footprint for adaptive bypass evaluation (`null` = unknown, NEVER 0). */
	directSchemaTokens?: number | null;
	mediatedFacadeTokens?: number | null;
	mediatedRetrievedTokens?: number | null;
	expectedTurns?: number | null;
	expectedDiscoveryTurns?: number | null;
	expectedCacheHitRate?: number | null;
	clientDefersToolsNatively?: boolean;
	contextWindowTokens?: number | null;
	/** Optional classification need (if omitted, L0 deterministic or skipped). */
	classificationTier?: ClassificationTier | null;
	/** Force bypassing all optional classifiers, proxies, and idu_do. */
	zeroOptionalComponents?: boolean;
	/**
	 * Explicit opt-in for experimental hot backpack switching on an existing session
	 * when only capabilities differ and ZERO forbidden permissions/capabilities exist.
	 * Default: `false` (forces a clean fresh session on `fresh_session_context_mismatch`).
	 */
	allowHotBackpackSwitch?: boolean;
	/** Simulated or real account quota snapshots. */
	accounts?: Record<string, AccountQuotaState>;
	/** P03.3: Optional explicit delivery modality overrides per capability ID (`omit | expose | resolve | specialize`). */
	preferredModalities?: Record<string, DeliveryModality>;
	/** P03.3: Optional deterministic structural pre-resolution config (`R0 + R1` composition). */
	structuralPreResolve?: {
		targetSymbol: string;
		targetFileHint?: string | null;
		mode?: StructuralResolutionMode;
		depth?: number;
		runCodeGraphCli?: (args: string[], cwd: string) => string;
		/** P04.3-A.5: Mission-required structural categories checked against compacted brief before R1. */
		requiredCategories?: readonly StructuralContextCategory[];
		/** P04.3-A.5: Optional brief character budget enforced with selective expansion / full-artifact fallback / abstention. */
		maxBriefChars?: number | null;
		allowUnknownRequiredCategories?: boolean;
		/** Optional test/simulation callback fired after R0 resolves, before R1 freshness check. */
		beforeR1FreshnessCheck?: (artifact: StructuralImpactResult) => void;
	};
	/** Controller context administration: force a fresh session with an authorized continuity checkpoint. */
	forceFreshSession?: boolean;
	/** Optional human/controller reason recorded when forceFreshSession is used. */
	forceFreshSessionReason?: string | null;
	/** P05.0: Optional structured mission context + handoff controls when switching sessions/executors. */
	acceptedDecisions?: string[];
	taskRestrictions?: string[];
	relevantFacts?: string[];
	pendingTasks?: string[];
	handoffPolicy?: {
		allowTransferOnSwitch?: boolean;
		maxChars?: number | null;
		requiredCategories?: CrossExecutorHandoffCategory[];
	};
}

export interface PodaControllerConfig {
	conversationId: string;
	projectId: string;
	workspacePath: string;
	stateRootDir: string;
	/** Optional experimental RunId persisted on every ExperienceRecord and post-verification record. */
	experimentRunId?: string | null;
	/** Optional git commit SHA of the controller/harness build running this experiment. */
	controllerCommitRef?: string | null;
	/** Provenance written onto every produced ExperienceRecord (e.g. service_window_unpinned). */
	experienceProvenance?: "service_window_unpinned" | "revision_pinned" | "unclassified" | null;
	/** Dry-run MUST stay `true` in P00 to guarantee $0.00 and zero real model calls. */
	dryRun: boolean;
	authority: ControlPlaneAuthority;
	catalog?: CapabilityCatalogSnapshot;
	securityCore?: McpSecurityCore;
	classifierRegistry?: ClassifierRegistry | null;
	directResolvers?: DirectResolverSpec[];
	verifiedArtifacts?: VerifiedArtifactEntry[];
	executors: Record<string, PodaExecutorAdapter>;
	verifier?: PodaVerifierAdapter | null;
	semanticMemory?: OptionalSemanticMemoryProvider | null;
	/** Optional passive ecosystem catalog for P03.1 pre-launch backpack planning & predictive circuit. */
	ecosystemCatalog?: EcosystemCatalogSnapshot | null;
	/** Optional controlled on-demand worker capability broker (NEVER mandatory). */
	workerCapabilityBroker?: WorkerCapabilityBroker | null;
	/** Optional prompt token budget for optional backpack capabilities. */
	maxOptionalBackpackTokens?: number | null;
	/**
	 * P04.2: Optional read-only shadow learning configuration.
	 * Records counterfactual supervised predictions & multi-provider recommendations per turn
	 * WITHOUT granting execution authority, changing policy, or launching executors.
	 */
	shadowLearning?: {
		readonly enabled: boolean;
		readonly includeHistoricalT01ToT02b?: boolean;
		readonly includeRecoveredP01ToP05?: boolean;
		readonly allowCrossProjectD0Benchmarks?: boolean;
		readonly corpus?: SupervisedExperienceCorpus;
		readonly discoveredCandidates?: readonly DiscoveredModelCandidate[];
		readonly availableClis?: ReadonlySet<string>;
		readonly quotas?: readonly QuotaSnapshot[];
		readonly providers?: readonly ProviderAuthSummary[];
		readonly verifiedLocalEgressProviders?: ReadonlySet<string>;
		readonly verifiedPrivacyOverrides?: Record<string, PrivacyAttestationOverride>;
		readonly verifiedCommandCodeResidualsClean?: boolean;
		readonly commandCodeResiduals?: CommandCodeResidualInspection;
		readonly requireZdrForPrivate?: boolean;
		readonly minSamplesForEstimates?: number;
		/** Optional test/guard hook executed BEFORE persisting frozen pre-execution shadow record. */
		readonly beforeShadowPersist?: (record: ShadowLearningRecommendationRecord) => void;
	} | null;
	nowFn?: () => string;
}
