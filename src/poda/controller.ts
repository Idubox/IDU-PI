/**
 * PODA P00 — Minimum External Pre-Launch Controller.
 *
 * Reuses existing IDU-PI modules (`routing-advisor.ts`, `worker-capsule.ts`,
 * `classifier-registry.ts`, `capability-catalog.ts`, `mcp-security-core.ts`,
 * `idu-do.ts`, `cmdline.ts`) without duplicating their logic.
 *
 * Enforces all 12 PODA P00 invariants:
 * - Decides BEFORE starting any agent; runs with 0 external classifiers/proxies/idu_do/parent.
 * - Separates classification, route, mediation, and verification stages.
 * - Keeps conversational, experimental, and operational memory planes strictly distinct.
 * - Enforces control-plane privacy/permission/budget gates BEFORE calling classifiers or executors.
 * - Tracks classifier vs executor vs verifier calls separately (0 executors != 0 inferences).
 * - Matches full session identity before resuming; never assumes warm cache; delivers
 *   workspace absence deltas when another executor mutated files while a session was inactive.
 * - Keeps subtractive self-improvement strictly read-only (`observational_proposal_only`).
 */
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
	buildPassiveCatalogSnapshot,
	canonicalizeJson,
	sha256Hex,
} from "../capability-catalog.js";
import {
	executeIduDo,
	resolveEffectiveControlPlanePolicy,
	type MediationMode,
} from "../idu-do.js";
import { McpSecurityCore } from "../mcp-security-core.js";
import {
	analyzeSubtractiveCandidates,
	appendExperienceRecord,
	appendExperienceVerificationRecord,
	computeCacheSwitchEconomics,
	createExperiencePostVerificationRecord,
	createExperienceRecord,
	evaluateAdaptiveBypass,
	evaluateRouting,
	readExperienceRecords,
	type DataClass,
	type ExperiencePostVerificationRecord,
	type FunctionalQualityStatus,
	type GateViolation,
	type ProcessTerminationStatus,
	type QuotaAttributionStatus,
	type QuotaDelta,
	type RouteCandidate,
	type RouteClass,
	type TokenTelemetryBreakdown,
} from "../routing-advisor.js";
import {
	acquireSessionExecutionLock,
	appendConversationTurn,
	appendShadowDeviationRecord,
	appendShadowRecommendationRecord,
	buildSessionIdentity,
	getAuthorizedSessionStoreDir,
	getExperimentalStorePath,
	getShadowDeviationStorePath,
	getShadowRecommendationStorePath,
	loadConversationHistory,
	loadOperationalState,
	pruneOperationalSessions,
	readShadowDeviationRecords,
	readShadowRecommendationRecords,
	saveOperationalState,
	scrubTextForPersistence,
	SessionExecutionLockError,
} from "./stores.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildShadowLearningRecommendation,
	buildSupervisedExperienceCorpus,
	createShadowDeviationRecord,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import {
	buildVerifiedBackpackUsageReport,
	evaluateBackpackSwitchDecision,
	evaluateSessionContinuity,
	HARNESS_RESUME_CAPABILITIES,
	planTaskBackpack,
	type DeliveredBackpackReport,
	type ExistingSessionSnapshot,
	type PlannedBackpack,
	type VerifiedBackpackUsageReport,
} from "./backpack-planner.js";
import {
	createStructuralImpactDirectResolver,
	isStructuralImpactArtifactFresh,
	selectStructuralContextDelivery,
	STRUCTURAL_BRIEF_COMPRESSOR_VERSION,
	STRUCTURAL_RESOLVER_VERSION,
	type StructuralContextCoverageReport,
	type StructuralImpactResult,
} from "./structural-resolver.js";
import {
	appendPredictionDeviation,
	appendPredictionRecord,
	computePredictionDeviation,
	createDelayedDefectDeviation,
	createPredictionRecord,
	readPredictionDeviations,
	readPredictionRecords,
	type PredictionDeviationRecord,
	type PredictionRecord,
	type RejectedAlternativeSummary,
} from "./prediction-circuit.js";
import { podaFunctionalPass, podaMissionCompletedPass } from "./p07-5-verification-scopes.js";
import type { ReasoningEffort } from "../types.js";
import type {
	AbsenceCatchupBrief,
	BackpackSwitchEvaluation,
	ClassificationStageResult,
	CrossExecutorHandoffArtifact,
	CrossExecutorHandoffCategory,
	CrossExecutorHandoffCoverageReport,
	InferenceTelemetry,
	MediationStageResult,
	PodaControllerConfig,
	PodaConversationTurn,
	PodaOperationalState,
	PodaSessionIdentity,
	PodaSessionRecord,
	PodaTurnInput,
	RouteStageResult,
	SessionContinuityOutcome,
	SessionRetentionPolicy,
	SessionRetentionReport,
	SubtractiveAnalysisReport,
	VerificationStageResult,
	WorkspaceDeltaEvent,
} from "./types.js";

const DATA_CLASS_RANK: Record<DataClass, number> = {
	D0: 0,
	D1: 1,
	D2: 2,
	D3: 3,
};

function higherDataClass(a: DataClass, b: DataClass): DataClass {
	return DATA_CLASS_RANK[a] >= DATA_CLASS_RANK[b] ? a : b;
}

function buildAbsenceCatchup(
	session: PodaSessionRecord,
	currentTurn: number,
	deltas: WorkspaceDeltaEvent[],
): AbsenceCatchupBrief | null {
	const missed = deltas.filter(
		(d) =>
			d.turnNumber > session.lastActiveTurn &&
			d.actorSessionId !== session.sessionId &&
			(d.changedFiles.length > 0 || d.summary.trim().length > 0),
	);
	if (missed.length === 0) return null;
	const lines = missed.map(
		(m) =>
			`- Turn ${m.turnNumber} (${m.actorRoute}${m.actorHarness ? `/${m.actorHarness}` : ""}): ${m.summary}${m.changedFiles.length > 0 ? ` [files: ${m.changedFiles.join(", ")}]` : ""}`,
	);
	return {
		sessionId: session.sessionId,
		lastActiveTurn: session.lastActiveTurn,
		currentTurn,
		missedEvents: missed,
		summaryText: `Workspace changes observed while session "${session.sessionId}" was inactive (turns ${session.lastActiveTurn + 1}..${currentTurn - 1}):\n${lines.join("\n")}`,
	};
}

const DEFAULT_HANDOFF_REQUIRED_CATEGORIES: readonly CrossExecutorHandoffCategory[] = [
	"original_requirements",
	"accepted_decisions",
	"restrictions_and_policies",
	"changes_made",
	"verifications_run",
	"pending_tasks",
	"relevant_facts",
];

/**
 * Builds a minimal, scrubbed, coverage-verified `CrossExecutorHandoffArtifact` (P05.0)
 * when transitioning to a new session or different executor.
 * Enforces D0-D3 sensitivity gates and destination checks BEFORE serializing context.
 */
export function buildCrossExecutorHandoffArtifact(params: {
	now: string;
	sourceSession: PodaSessionRecord;
	priorTurns: readonly PodaConversationTurn[];
	workspaceDeltas: readonly WorkspaceDeltaEvent[];
	input: PodaTurnInput;
	effectiveDataClass: DataClass;
	effectiveMaxIntent: "read" | "write" | "destructive";
	targetCandidate: RouteCandidate;
	semanticNotes?: readonly { id: string; summary: string; dataClass: DataClass }[];
}): CrossExecutorHandoffArtifact {
	const scrub = (s: string, maxLen = 220): string =>
		scrubTextForPersistence(s, params.effectiveDataClass, maxLen).scrubbed;
	const targetHarness = params.targetCandidate.harness ?? "unknown";
	const sourceClass = params.sourceSession.stickyDataClass;
	const p = params.targetCandidate.privacy;
	const destAllowedClass: DataClass =
		p.egress === "local_only"
			? (p.secretSafeMechanism ? "D3" : "D2")
			: p.egress === "remote_endpoint" && p.policyVerified && p.training === "deny" && p.retention === "zero"
				? (p.explicitRemoteAuthorization ? "D2" : "D1")
				: "D0";
	const requiredCategories: CrossExecutorHandoffCategory[] = params.input.handoffPolicy
		?.requiredCategories?.length
		? [...params.input.handoffPolicy.requiredCategories]
		: [...DEFAULT_HANDOFF_REQUIRED_CATEGORIES];

	let transferAuthorized = params.input.handoffPolicy?.allowTransferOnSwitch !== false;
	let transferBlockedReason: string | null = null;
	if (!transferAuthorized) {
		transferBlockedReason = "TRANSFER_DISABLED_BY_POLICY: caller disabled cross-session transfer.";
	} else if (DATA_CLASS_RANK[sourceClass] > DATA_CLASS_RANK[params.effectiveDataClass]) {
		transferAuthorized = false;
		transferBlockedReason = `DATA_CLASS_DOWNGRADE_FORBIDDEN: source session is ${sourceClass}, target turn requested ${params.effectiveDataClass}.`;
	} else if (DATA_CLASS_RANK[destAllowedClass] < DATA_CLASS_RANK[sourceClass]) {
		transferAuthorized = false;
		transferBlockedReason = `DESTINATION_DATA_CLASS_INSUFFICIENT: destination allows max ${destAllowedClass}, source session carries ${sourceClass}.`;
	}

	if (!transferAuthorized) {
		const coverage: CrossExecutorHandoffCoverageReport = {
			requiredCategories,
			presentCategories: [],
			missingCategories: requiredCategories,
			unknownCategories: [],
			complete: false,
			compactCharLength: 0,
			maxChars: params.input.handoffPolicy?.maxChars ?? null,
		};
		const basePayload = {
			schemaVersion: 1 as const,
			handoffId: `handoff-${randomUUID().slice(0, 8)}`,
			createdAt: params.now,
			sourceSessionId: params.sourceSession.sessionId,
			sourceHarness: params.sourceSession.identity.harness,
			sourceModel: params.sourceSession.identity.model,
			targetHarness,
			targetModel: params.targetCandidate.model,
			sourceDataClass: sourceClass,
			targetDataClass: params.effectiveDataClass,
			targetMaxAllowedDataClass: destAllowedClass,
			targetEffectiveIntent: params.effectiveMaxIntent,
			transferAuthorized: false,
			transferBlockedReason,
			originalRequirements: [],
			acceptedDecisions: [],
			restrictionsAndPolicies: [],
			changesMade: [],
			verificationsRun: [],
			pendingTasks: [],
			relevantFacts: [],
			unknownSections: [],
			engramPolicy: {
				onDemandReadOnlyForWorkers: true as const,
				controllerOwnsWrites: true as const,
				notesReferenced: 0,
			},
			coverage,
			compactPromptBlock: "",
		};
		return {
			...basePayload,
			artifactSha256: sha256Hex(canonicalizeJson(basePayload)),
		};
	}

	const priorForSession = params.priorTurns.filter((t) => t.turnNumber >= 1);
	const originalRequirements = [
		...new Set([
			...(priorForSession[0]?.redactedPrompt ? [scrub(priorForSession[0].redactedPrompt, 180)] : []),
			scrub(params.input.prompt, 180),
		]),
	];
	const acceptedDecisions = [
		...new Set([
			...(params.input.acceptedDecisions ?? []).map((d) => scrub(d, 180)),
			...priorForSession
				.slice(-3)
				.map((t) => `Turn ${t.turnNumber}: route=${t.route.recommendedRoute}, mech=${t.route.recommendedMechanism}`),
		]),
	];
	const restrictionsAndPolicies = [
		...new Set([
			`effectiveDataClass=${params.effectiveDataClass}`,
			`effectiveIntent=${params.effectiveMaxIntent}`,
			`sourceHarness=${params.sourceSession.identity.harness}`,
			`targetHarness=${targetHarness}`,
			"engram=read_only_for_workers;controller_owns_writes",
			...(params.input.taskRestrictions ?? []).map((r) => scrub(r, 180)),
		]),
	];
	const changedFiles = [
		...new Set(params.workspaceDeltas.flatMap((d) => d.changedFiles)),
	];
	const deltaLines = params.workspaceDeltas.slice(-6).map(
		(d) => `T${d.turnNumber} (${d.actorHarness ?? d.actorRoute}): ${scrub(d.summary, 120)}`,
	);
	const changesMade = changedFiles.length > 0
		? [`Files: ${changedFiles.join(", ")}`, ...deltaLines]
		: ["None observed."];
	const verificationsRun = priorForSession
		.filter((t) => t.verification.executed)
		.map((t) => `T${t.turnNumber} (${t.verification.verifierId ?? "verifier"}): pass=${String(t.verification.verifiedPass)} defects=${String(t.verification.defectsCount)}${t.verification.workUnit ? ` workUnit=${t.verification.workUnit.workUnitId}:${t.verification.workUnit.status}` : ""}`);
	const pendingTasks = [
		...(params.input.pendingTasks ?? []).map((p) => scrub(p, 180)),
		...(params.input.taskId ? [`Current task: ${params.input.taskId}`] : []),
	];
	const notes = params.semanticNotes ?? [];
	const relevantFacts = [
		...(params.input.relevantFacts ?? []).map((f) => scrub(f, 180)),
		...notes.map((n) => `[engram:${n.id}] ${scrub(n.summary, 160)}`),
		...(priorForSession.length > 0
			? [`Last turn response (${priorForSession[priorForSession.length - 1].executionProvenance}): ${scrub(priorForSession[priorForSession.length - 1].responseSummary, 160)}`]
			: []),
	];

	const sectionLines: Array<{ cat: CrossExecutorHandoffCategory; header: string; lines: string[] }> = [
		{ cat: "original_requirements", header: "ORIGINAL_REQUIREMENTS", lines: originalRequirements },
		{ cat: "accepted_decisions", header: "ACCEPTED_DECISIONS", lines: acceptedDecisions },
		{ cat: "restrictions_and_policies", header: "RESTRICTIONS_AND_POLICIES", lines: restrictionsAndPolicies },
		{ cat: "changes_made", header: "CHANGES_MADE", lines: changesMade },
		{ cat: "verifications_run", header: "VERIFICATIONS_RUN", lines: verificationsRun.length > 0 ? verificationsRun : ["None observed."] },
		{ cat: "pending_tasks", header: "PENDING_TASKS", lines: pendingTasks },
		{ cat: "relevant_facts", header: "RELEVANT_FACTS", lines: relevantFacts },
	];

	const unknownSections: CrossExecutorHandoffCategory[] = [];
	if (verificationsRun.length === 0) unknownSections.push("verifications_run");
	if (relevantFacts.length === 0) unknownSections.push("relevant_facts");

	const renderedBlocks = sectionLines.map(
		(s) => `## ${s.header}\n${s.lines.map((l) => `- ${l}`).join("\n")}`,
	);
	let compactPromptBlock = renderedBlocks.join("\n\n");
	const maxChars = params.input.handoffPolicy?.maxChars ?? null;
	if (typeof maxChars === "number" && maxChars > 0 && compactPromptBlock.length > maxChars) {
		compactPromptBlock = compactPromptBlock.slice(0, maxChars);
	}

	const presentCategories: CrossExecutorHandoffCategory[] = [];
	const missingCategories: CrossExecutorHandoffCategory[] = [];
	for (const sec of sectionLines) {
		if (compactPromptBlock.includes(`## ${sec.header}`) && sec.lines.length > 0) {
			presentCategories.push(sec.cat);
		} else if (requiredCategories.includes(sec.cat)) {
			missingCategories.push(sec.cat);
		}
	}
	const unknownRequired = unknownSections.filter((c) => requiredCategories.includes(c) && params.input.handoffPolicy?.requiredCategories?.includes(c));
	const coverage: CrossExecutorHandoffCoverageReport = {
		requiredCategories,
		presentCategories,
		missingCategories,
		unknownCategories: unknownSections,
		complete: missingCategories.length === 0 && unknownRequired.length === 0,
		compactCharLength: compactPromptBlock.length,
		maxChars,
	};

	const basePayload = {
		schemaVersion: 1 as const,
		handoffId: `handoff-${randomUUID().slice(0, 8)}`,
		createdAt: params.now,
		sourceSessionId: params.sourceSession.sessionId,
		sourceHarness: params.sourceSession.identity.harness,
		sourceModel: params.sourceSession.identity.model,
		targetHarness,
		targetModel: params.targetCandidate.model,
		sourceDataClass: sourceClass,
		targetDataClass: params.effectiveDataClass,
		targetMaxAllowedDataClass: destAllowedClass,
		targetEffectiveIntent: params.effectiveMaxIntent,
		transferAuthorized: true,
		transferBlockedReason: null,
		originalRequirements,
		acceptedDecisions,
		restrictionsAndPolicies,
		changesMade,
		verificationsRun,
		pendingTasks,
		relevantFacts,
		unknownSections,
		engramPolicy: {
			onDemandReadOnlyForWorkers: true as const,
			controllerOwnsWrites: true as const,
			notesReferenced: notes.length,
		},
		coverage,
		compactPromptBlock,
	};
	return {
		...basePayload,
		artifactSha256: sha256Hex(canonicalizeJson(basePayload)),
	};
}

export class PodaController {
	private readonly config: PodaControllerConfig;
	private readonly nowFn: () => string;
	private readonly catalog;
	private readonly securityCore: McpSecurityCore;
	private state: PodaOperationalState;

	constructor(config: PodaControllerConfig) {
		this.config = config;
		this.nowFn = config.nowFn ?? (() => new Date().toISOString());
		this.catalog =
			config.catalog ?? buildPassiveCatalogSnapshot({ providers: [], capabilities: [] });
		this.securityCore =
			config.securityCore ?? new McpSecurityCore({ approvalAuthority: null });

		const loaded = loadOperationalState(config.stateRootDir, config.conversationId);
		if (loaded.state) {
			this.state = {
				...loaded.state,
				pendingUnknownOutcomes: loaded.state.pendingUnknownOutcomes ?? [],
				stickyDataClass: higherDataClass(
					loaded.state.stickyDataClass,
					config.authority.floorDataClass,
				),
			};
			// Restart safety (Check 6): NEVER auto-re-execute any pendingUnknownOutcomes on load!
		} else {
			const now = this.nowFn();
			this.state = {
				schemaVersion: 1,
				conversationId: config.conversationId,
				projectId: config.projectId,
				workspacePath: config.workspacePath,
				createdAt: now,
				updatedAt: now,
				turnCount: 0,
				stickyDataClass: config.authority.floorDataClass,
				activeSessionId: null,
				sessions: {},
				workspaceDeltas: [],
				pendingUnknownOutcomes: [],
			};
			saveOperationalState(config.stateRootDir, this.state);
		}
	}

	public getOperationalState(): PodaOperationalState {
		return this.state;
	}

	public getConversationHistory() {
		return loadConversationHistory(this.config.stateRootDir, this.config.conversationId);
	}

	public getWorkerCapabilityBroker() {
		return this.config.workerCapabilityBroker ?? null;
	}

	public getPredictionsStorePath(): string {
		return join(this.config.stateRootDir, "experimental", "predictions.jsonl");
	}

	public getPredictionDeviationsStorePath(): string {
		return join(this.config.stateRootDir, "experimental", "prediction-deviations.jsonl");
	}

	public readPredictions() {
		return readPredictionRecords(this.getPredictionsStorePath());
	}

	public readPredictionDeviations() {
		return readPredictionDeviations(this.getPredictionDeviationsStorePath());
	}

	public getShadowRecommendationsStorePath(): string {
		return getShadowRecommendationStorePath(this.config.stateRootDir);
	}

	public readShadowRecommendations() {
		return readShadowRecommendationRecords(this.config.stateRootDir);
	}

	public getShadowDeviationsStorePath(): string {
		return getShadowDeviationStorePath(this.config.stateRootDir);
	}

	public readShadowDeviations() {
		return readShadowDeviationRecords(this.config.stateRootDir);
	}

	/**
	 * Records a defect discovered AFTER task completion (e.g. review, CI, production)
	 * as an immutable append-only deviation linked to the original PredictionRecord & ExperienceRecord.
	 */
	public recordDelayedDefect(params: {
		predictionId: string;
		experienceId: string;
		taskId: string;
		defectsDiscovered: number;
		defectSummary: string;
		notes?: string[];
	}): PredictionDeviationRecord {
		const deviation = createDelayedDefectDeviation({
			...params,
			nowFn: this.nowFn,
		});
		appendPredictionDeviation(this.getPredictionDeviationsStorePath(), deviation);
		return deviation;
	}

	/**
	 * Appends an immutable post-verification record linked to an existing ExperienceRecord
	 * without ever mutating or overwriting the original experience.
	 */
	public recordPostVerificationEvidence(params: {
		linkedExperienceId: string;
		taskId: string;
		verifierId: string;
		requireRegressionTest: boolean;
		passed: boolean;
		visiblePass: boolean;
		hiddenPass: boolean;
		regressionTestAdded: boolean;
		verifierTampered: boolean;
		verifierSha256Before: string;
		verifierSha256After: string;
		changedFiles: string[];
		unexpectedFiles: string[];
		notes: string[];
		commitRef?: string | null;
	}): ExperiencePostVerificationRecord {
		const record = createExperiencePostVerificationRecord({
			recordedAt: this.nowFn(),
			linkedExperienceId: params.linkedExperienceId,
			taskId: params.taskId,
			experimentRunId: this.config.experimentRunId ?? null,
			commitRef: params.commitRef ?? this.config.controllerCommitRef ?? null,
			verifierId: params.verifierId,
			requireRegressionTest: params.requireRegressionTest,
			passed: params.passed,
			visiblePass: params.visiblePass,
			hiddenPass: params.hiddenPass,
			regressionTestAdded: params.regressionTestAdded,
			verifierTampered: params.verifierTampered,
			verifierSha256Before: params.verifierSha256Before,
			verifierSha256After: params.verifierSha256After,
			changedFiles: [...params.changedFiles],
			unexpectedFiles: [...params.unexpectedFiles],
			notes: [...params.notes],
		});
		const storePath = this.config.dryRun
			? join(this.config.stateRootDir, "experimental", "experience-verifications.jsonl")
			: join(this.config.stateRootDir, "experimental", "p01-canary-verifications.jsonl");
		return appendExperienceVerificationRecord(record, storePath);
	}

	public pruneSessions(policy: SessionRetentionPolicy, nowMs = Date.now()): SessionRetentionReport {
		const report = pruneOperationalSessions(this.config.stateRootDir, this.state, policy, nowMs);
		saveOperationalState(this.config.stateRootDir, this.state);
		return report;
	}

	/**
	 * Marks a previously interrupted `unknown_outcome` entry as resolved after human/operator
	 * or out-of-band inspection — NEVER called automatically on restart.
	 */
	public resolvePendingUnknownOutcome(taskId: string): boolean {
		const before = this.state.pendingUnknownOutcomes.length;
		this.state.pendingUnknownOutcomes = this.state.pendingUnknownOutcomes.filter(
			(p) => p.taskId !== taskId,
		);
		if (this.state.pendingUnknownOutcomes.length !== before) {
			saveOperationalState(this.config.stateRootDir, this.state);
			return true;
		}
		return false;
	}

	public proposeSubtractiveAblations(options?: {
		minEnabledCount?: number;
		maxUsedRate?: number;
	}): SubtractiveAnalysisReport {
		// Keep real vs simulated experience stores strictly segregated: live (`dryRun: false`) reads ONLY real records.
		const expPath = this.config.dryRun
			? getExperimentalStorePath(this.config.stateRootDir)
			: join(this.config.stateRootDir, "experimental", "p01-canary-real.jsonl");
		const records = readExperienceRecords(expPath);
		const realRecords = records.filter((r) => r.sourceKind !== "synthetic_fixture");
		const syntheticCount = records.length - realRecords.length;
		const proposals = analyzeSubtractiveCandidates(records, options);
		return {
			conversationId: this.config.conversationId,
			experienceCount: records.length,
			realObservationCount: realRecords.length,
			syntheticFixtureCount: syntheticCount,
			realPerformanceEstimatesUntouched: true,
			proposals,
			autoEditForbidden: true,
			learningStatus: "observational_proposal_only",
			frequencyNotProofOfDispensability: true,
			epistemicNote:
				"Recording experiences and generating read-only ablation proposals does NOT constitute effective autonomous learning. Low usage frequency alone NEVER proves a capability is dispensable (for example, rarely triggered security or audit controls); demonstrated benefit must be evaluated separately from usage rate. Simulated/dry-run fixtures are segregated (sourceKind=synthetic_fixture) and never feed real performance estimates.",
		};
	}

	private computeCandidateIdentity(
		candidate: RouteCandidate,
		effectivePolicyHash: string,
		backpackFingerprint?: string | null,
	): PodaSessionIdentity {
		const harness = candidate.harness ?? "none";
		const adapter = this.config.executors[harness];
		const toolConfigHash = sha256Hex(
			canonicalizeJson({
				tools: candidate.tools.map((t) => ({ name: t.name, egress: t.egress })),
				optionalCapabilities: candidate.optionalCapabilities ?? null,
				backpackFingerprint: backpackFingerprint ?? null,
			}),
		);
		return buildSessionIdentity({
			projectId: this.config.projectId,
			workspacePath: this.config.workspacePath,
			accountKey: candidate.privacy.effectiveAccount,
			model: candidate.model,
			harness,
			cliVersion: adapter?.cliVersion ?? "unknown",
			toolConfigHash,
			effectivePolicyHash,
			backpackFingerprint: backpackFingerprint ?? null,
			capsuleIsolation: candidate.capsuleIsolation,
		});
	}

	private findMatchingSession(identity: PodaSessionIdentity): PodaSessionRecord | null {
		// Exact full-identity match ONLY (Condition 5).
		const matches = Object.values(this.state.sessions)
			.filter((s) => s.identity.fingerprintSha256 === identity.fingerprintSha256)
			.sort((a, b) => b.lastActiveTurn - a.lastActiveTurn);
		return matches[0] ?? null;
	}

	/**
	 * Executes one complete pre-launch decision & (dry-run/simulated) execution turn.
	 */
	public async handleTurn(input: PodaTurnInput): Promise<PodaConversationTurn> {
		const turnNumber = this.state.turnCount + 1;
		const taskId = input.taskId ?? `${this.config.conversationId}-turn-${turnNumber}`;
		const timestamp = this.nowFn();

		// -----------------------------------------------------------------------
		// STAGE 0: Control-Plane Authority Gate FIRST (Condition 7)
		// Runs BEFORE invoking ANY classifier or executor.
		// -----------------------------------------------------------------------
		const stickyAuthority = {
			...this.config.authority,
			floorDataClass: higherDataClass(
				this.state.stickyDataClass,
				this.config.authority.floorDataClass,
			),
		};
		const authorityResolution = resolveEffectiveControlPlanePolicy(stickyAuthority, {
			action: "discover",
			taskId,
			query: input.prompt,
			requestedDataClass: input.requestedDataClass,
			requestedIntent: input.requestedIntent ?? (input.requiresWrite ? "write" : "read"),
		});

		const effectiveDataClass = authorityResolution.effectiveDataClass;
		const effectiveMaxIntent = authorityResolution.effectiveMaxIntent;
		const effectivePolicy = authorityResolution.effectivePolicy;
		const effectivePolicyHash = sha256Hex(
			canonicalizeJson({
				policyVersion: effectivePolicy.policyVersion,
				maxMeteredSpendUsd: effectivePolicy.maxMeteredSpendUsd,
				requireZdrForPrivate: effectivePolicy.requireZdrForPrivate,
				mandatoryControls: effectivePolicy.mandatoryControls,
				effectiveDataClass,
				// Session policy identity reflects control-plane ceiling (not a per-turn read-only query).
				controlPlaneMaxIntent: stickyAuthority.maxAllowedIntent,
			}),
		);

		const telemetry: InferenceTelemetry = {
			deterministicToolProcesses: 0,
			plannedExecutorRuns: 0,
			agentProcessesStarted: 0,
			l0DeterministicClassifierCalls: 0,
			semanticClassifierCalls: 0,
			executorCalls: 0,
			verifierCalls: 0,
			streamStepEventsObserved: 0,
			observedModelInferences: 0,
			inferenceCountSemantics: "deterministic_zero",
			totalModelInferences: 0,
		};

		// Fail-closed BEFORE calling any classifier or executor if authority gate fails!
		if (!authorityResolution.allowed) {
			const turn = this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification: {
					invoked: false,
					adapterId: null,
					tierExecuted: null,
					scoreKind: null,
					status: "blocked",
					recommendedIds: [],
					usedModelInference: false,
					latencyMs: 0,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					warnings: ["Blocked by control-plane gate before classification."],
				},
				route: {
					recommendedRoute: "R3_ABSTAIN",
					recommendedMechanism: "abstain",
					selectedCandidateId: null,
					reusedSessionId: null,
					switchedFromSessionId: null,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: `Blocked before classifier/executor by control-plane gate: ${authorityResolution.violations.map((v) => v.detail).join("; ")}`,
					violations: authorityResolution.violations,
					warnings: [],
				},
				mediation: {
					mode: "none",
					bypassDecision: null,
					iduDoActionsExecuted: [],
					rationale: "Abstained at control-plane gate.",
				},
				verification: {
					executed: false,
					verifierId: null,
					verifiedPass: null,
					defectsCount: null,
					evidenceRefs: [],
					notes: [],
				},
				telemetry,
				responseSummary: "Abstained: control-plane privacy/permission/budget gate refused request.",
				executionProvenance: "abstained",
				experienceMeta: null,
			});
			return turn;
		}

		// Optional out-of-band semantic memory lookup (controller-side ONLY, NEVER injected as executor MCP).
		if (this.config.semanticMemory && effectiveDataClass !== "D3") {
			await this.config.semanticMemory.search({
				projectId: this.config.projectId,
				query: scrubTextForPersistence(input.prompt, effectiveDataClass, 200).scrubbed,
				dataClass: effectiveDataClass,
				limit: 3,
			});
		}

		// -----------------------------------------------------------------------
		// STAGE 1: Optional Classification (Condition 1, 2, 7, 8)
		// Operates with 0 external classifiers when `zeroOptionalComponents` or no registry.
		// -----------------------------------------------------------------------
		let classification: ClassificationStageResult = {
			invoked: false,
			adapterId: null,
			tierExecuted: null,
			scoreKind: null,
			status: "skipped",
			recommendedIds: [],
			usedModelInference: false,
			latencyMs: 0,
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			warnings: [],
		};

		if (
			!input.zeroOptionalComponents &&
			this.config.classifierRegistry &&
			input.classificationTier &&
			this.catalog.capabilities.length > 0
		) {
			const cOut = await this.config.classifierRegistry.classify({
				taskId,
				dataClass: effectiveDataClass,
				requiredTier: input.classificationTier,
				intentText: input.prompt,
				candidates: this.catalog.capabilities.map((c) => ({
					id: c.id,
					summary: c.routingHint ?? c.description,
					groupId: c.providerId,
				})),
				policy: effectivePolicy,
				accounts: input.accounts,
				explicitRemoteAuthorizationForD2:
					this.config.authority.explicitRemoteAuthorizationForD2,
			});
			const usedSemantic = cOut.tierExecuted !== "L0_DETERMINISTIC";
			if (usedSemantic) {
				telemetry.semanticClassifierCalls += 1;
				telemetry.totalModelInferences =
					telemetry.totalModelInferences === null ? null : telemetry.totalModelInferences + 1;
				telemetry.observedModelInferences = (telemetry.observedModelInferences ?? 0) + 1;
				telemetry.inferenceCountSemantics = "exact_provider_calls";
			} else {
				telemetry.l0DeterministicClassifierCalls += 1;
			}
			classification = {
				invoked: true,
				adapterId: cOut.adapterId,
				tierExecuted: cOut.tierExecuted,
				scoreKind: cOut.scoreKind,
				status: cOut.status === "unavailable" ? "abstain" : cOut.status,
				recommendedIds: cOut.selections.map((s) => s.id),
				usedModelInference: usedSemantic,
				latencyMs: cOut.latencyMs,
				meteredCostUsd: cOut.meteredCostUsd,
				apiEquivalentUsd: cOut.apiEquivalentUsd,
				warnings: cOut.warnings,
			};
		}

		// -----------------------------------------------------------------------
		// STAGE 2: Real Deterministic Route Selection (routing-advisor.ts)
		// -----------------------------------------------------------------------
		const recommendation = evaluateRouting({
			task: {
				taskId,
				description: input.prompt,
				taskClass: input.taskClass,
				dataClass: effectiveDataClass,
				requiresWrite: input.requiresWrite,
				divisible: input.divisible,
				canResolveWithDirectTool: input.canResolveWithDirectTool,
			},
			candidates: input.candidates,
			accounts: input.accounts ?? {},
			policy: effectivePolicy,
		});

		const selectedCandidate = recommendation.selectedCandidateId
			? input.candidates.find((c) => c.candidateId === recommendation.selectedCandidateId) ?? null
			: null;

		// -----------------------------------------------------------------------
		// STAGE 2.5 (P03.1): Optional Pre-Launch Backpack Planning + Immutable PredictionRecord
		// Runs BEFORE invoking any executor; keeps semantic classifiers, memory,
		// idu_do, and parent orchestrators strictly OPTIONAL.
		// -----------------------------------------------------------------------
		let plannedBackpack: PlannedBackpack | null = null;
		let predictionRecord: PredictionRecord | null = null;
		if (this.config.ecosystemCatalog) {
			const toSnapshot = (rec: PodaSessionRecord): ExistingSessionSnapshot => {
				const rawEffort = rec.identity.effort;
				const typedEffort: ReasoningEffort | null =
					rawEffort === "low" ||
					rawEffort === "medium" ||
					rawEffort === "high" ||
					rawEffort === "xhigh"
						? rawEffort
						: null;
				return {
					sessionId: rec.sessionId,
					nativeSessionId: rec.nativeSessionId,
					projectId: rec.identity.projectId,
					harness: rec.identity.harness,
					model: rec.identity.model ?? "unknown",
					effort: typedEffort,
					effectiveDataClass: rec.stickyDataClass,
					grantedIntent: rec.grantedIntent ?? stickyAuthority.maxAllowedIntent,
					activeCapabilityIds: rec.activeCapabilityIds ?? [],
					backpackFingerprint: rec.backpackFingerprint ?? "",
				};
			};

			const prevActiveForBackpack = this.state.activeSessionId
				? (this.state.sessions[this.state.activeSessionId] ?? null)
				: null;

			plannedBackpack = await planTaskBackpack({
				taskId,
				projectId: this.config.projectId,
				prompt: input.prompt,
				taskClass: input.taskClass,
				effectiveDataClass,
				effectiveIntent: effectiveMaxIntent,
				targetHarness: selectedCandidate?.harness ?? null,
				isWorkerExecution: recommendation.recommendedRoute === "R1_SINGLE_EXECUTOR",
				catalog: this.config.ecosystemCatalog,
				existingSession: prevActiveForBackpack ? toSnapshot(prevActiveForBackpack) : null,
				maxOptionalPromptTokens: this.config.maxOptionalBackpackTokens ?? null,
				classifierRegistry: input.zeroOptionalComponents
					? null
					: (this.config.classifierRegistry ?? null),
				allowOptionalClassifier: Boolean(!input.zeroOptionalComponents && input.classificationTier),
				preferredModalities: input.preferredModalities,
			});

			// P03.1.1: Look up ANY stored session matching the planned `backpackFingerprint` + identity!
			// If an earlier compatible session exists (e.g. Turn 1 S0 -> Turn 2 S1 -> Turn 3 S0),
			// re-evaluate continuity directly against that compatible candidate session while still
			// preserving any forbidden-prior guard.
			const previewIdentityWithBackpack = selectedCandidate
				? this.computeCandidateIdentity(
						selectedCandidate,
						effectivePolicyHash,
						plannedBackpack.backpackFingerprint,
					)
				: null;
			const matchingForBackpack = previewIdentityWithBackpack
				? this.findMatchingSession(previewIdentityWithBackpack)
				: null;
			if (
				matchingForBackpack &&
				matchingForBackpack.sessionId !== prevActiveForBackpack?.sessionId
			) {
				const catalogById = new Map(
					this.config.ecosystemCatalog.entries.map((e) => [e.id, e]),
				);
				plannedBackpack = {
					...plannedBackpack,
					sessionContinuity: evaluateSessionContinuity(
						toSnapshot(matchingForBackpack),
						{
							taskId,
							projectId: this.config.projectId,
							prompt: input.prompt,
							taskClass: input.taskClass,
							effectiveDataClass,
							effectiveIntent: effectiveMaxIntent,
							targetHarness: selectedCandidate?.harness ?? null,
							isWorkerExecution: recommendation.recommendedRoute === "R1_SINGLE_EXECUTOR",
							catalog: this.config.ecosystemCatalog,
							preferredModalities: input.preferredModalities,
						},
						catalogById,
						new Set(plannedBackpack.selected.map((s) => s.id)),
					),
				};
			}

			const rejectedAlts: RejectedAlternativeSummary[] = [];
			for (const alt of recommendation.alternatives) {
				if (alt.candidateId !== recommendation.selectedCandidateId) {
					rejectedAlts.push({
						alternativeId: alt.candidateId,
						kind: "route",
						reason:
							alt.violations.length > 0
								? alt.violations.map((v) => `${v.code}: ${v.detail}`).join("; ")
								: `Not selected over ${recommendation.selectedCandidateId ?? "abstain"} (${alt.routeClass}).`,
					});
				}
			}
			if (
				plannedBackpack.sessionContinuity.status === "refused_forbidden_capability_or_permission" &&
				plannedBackpack.sessionContinuity.sessionId
			) {
				rejectedAlts.push({
					alternativeId: plannedBackpack.sessionContinuity.sessionId,
					kind: "session",
					reason: plannedBackpack.sessionContinuity.reason,
				});
			}

			predictionRecord = createPredictionRecord({
				taskId,
				projectId: this.config.projectId,
				plan: plannedBackpack,
				dataClass: effectiveDataClass,
				requiresWrite: input.requiresWrite,
				predictedImpact: `route=${recommendation.recommendedRoute}, harness=${selectedCandidate?.harness ?? "none"}, model=${selectedCandidate?.model ?? "none"}, effort=${plannedBackpack.proposals.effort ?? "default"}`,
				riskLevel:
					effectiveDataClass === "D3" || effectiveDataClass === "D2"
						? "high"
						: input.requiresWrite
							? "medium"
							: "low",
				plannedVerification: [
					plannedBackpack.proposals.auditLevel,
					...(this.config.verifier ? [this.config.verifier.verifierId] : []),
				],
				rejectedAlternatives: rejectedAlts,
				experimentRunId: this.config.experimentRunId ?? null,
				commitRef: this.config.controllerCommitRef ?? null,
				// Epistemic honesty: n=0 until backed by real historical sample -> numeric estimates stay null!
				evidenceSampleSize: 0,
				nowFn: this.nowFn,
			});
			appendPredictionRecord(this.getPredictionsStorePath(), predictionRecord);
		}

		// -----------------------------------------------------------------------
		// STAGE 3: Orthogonal Mediation & Adaptive Bypass (Condition 1 & 2)
		// -----------------------------------------------------------------------
		let mediation: MediationStageResult;
		if (input.zeroOptionalComponents || recommendation.recommendedRoute === "R3_ABSTAIN") {
			mediation = {
				mode: "none",
				bypassDecision: null,
				iduDoActionsExecuted: [],
				rationale: input.zeroOptionalComponents
					? "Zero-optional-components mode active: bypassing idu_do, proxies, and external classifiers."
					: "Route abstained; no mediation activated.",
			};
		} else {
			const selectedPricing =
				(selectedCandidate && input.pricingByCandidateId?.[selectedCandidate.candidateId]) ?? null;
			const bypass = evaluateAdaptiveBypass({
				directSchemaTokens: input.directSchemaTokens ?? null,
				mediatedFacadeTokens: input.mediatedFacadeTokens ?? null,
				mediatedRetrievedTokens: input.mediatedRetrievedTokens ?? null,
				expectedTurns: input.expectedTurns ?? null,
				expectedDiscoveryTurns: input.expectedDiscoveryTurns ?? null,
				expectedCacheHitRate: input.expectedCacheHitRate ?? null,
				pricing: selectedPricing,
				classificationCostUsdEq: classification.apiEquivalentUsd,
				classificationLatencyMs: classification.latencyMs,
				startupDeltaUsdEq: 0,
				directReworkRate: selectedCandidate?.quality.reworkRate ?? null,
				mediatedReworkRate: selectedCandidate?.quality.reworkRate ?? null,
				reworkUnitCostUsdEq: null,
				clientDefersToolsNatively: Boolean(input.clientDefersToolsNatively),
				contextWindowTokens: input.contextWindowTokens ?? null,
			});
			mediation = {
				mode: bypass.recommendedMediation,
				bypassDecision: bypass,
				iduDoActionsExecuted: [],
				rationale: bypass.rationale,
			};
		}

		// -----------------------------------------------------------------------
		// STAGE 3.5 (P04.2.1): Anticipatory Frozen Shadow Prediction BEFORE ANY Execution
		// Calculated, deep-frozen, SHA-256 checksummed & persisted BEFORE running R0/R1/R2/R3
		// tools or executors so post-execution outcomes CANNOT alter prior predictions.
		// -----------------------------------------------------------------------
		let preExecutionShadow: ShadowLearningRecommendationRecord | null = null;
		if (this.config.shadowLearning?.enabled) {
			const slCfg = this.config.shadowLearning;
			const targetExecHarness = selectedCandidate?.harness ?? "";
			const registeredExec = targetExecHarness ? this.config.executors[targetExecHarness] : undefined;
			const abortedByGuard =
				recommendation.recommendedRoute === "R3_ABSTAIN" ||
				!selectedCandidate ||
				Boolean(plannedBackpack?.abstainRequired) ||
				((recommendation.recommendedRoute === "R1_SINGLE_EXECUTOR" ||
					recommendation.recommendedRoute === "R2_COMPOSITE_DELEGATE") &&
					(!registeredExec || (this.config.dryRun && !registeredExec.dryRunSafe)));
			const preExecRouteDecision: RouteClass = abortedByGuard
				? "R3_ABSTAIN"
				: recommendation.recommendedRoute;
			const preExecMechanism = abortedByGuard
				? "abstain"
				: recommendation.recommendedMechanism;

			const shadowRecordedAt = this.nowFn();
			const useHistoricalBase = slCfg.includeHistoricalT01ToT02b ?? true;
			const useRecoveredP01ToP05 =
				slCfg.includeRecoveredP01ToP05 ?? (slCfg.includeHistoricalT01ToT02b !== false);
			const shadowCorpus =
				slCfg.corpus ??
				buildSupervisedExperienceCorpus({
					includeHistoricalT01ToT02b: useHistoricalBase,
					includeRecoveredP01ToP05: useRecoveredP01ToP05,
					stateRootDir: this.config.stateRootDir,
					cutoffTimestamp: shadowRecordedAt,
					privacyContextFilter: {
						targetProjectId: this.config.projectId,
						targetDataClass: effectiveDataClass,
						allowCrossProjectD0Benchmarks: slCfg.allowCrossProjectD0Benchmarks ?? true,
					},
				});
			const effectiveModality =
				input.modalityHint ??
				(input.structuralPreResolve
					? "poda_resolve"
					: plannedBackpack?.modalityByCapabilityId?.["mcp:codegraph"] === "expose"
						? "poda_expose"
						: plannedBackpack
							? "stock_s0"
							: null);
			const preExecSessionState: "fresh" | "resumed" | "hot_switched" | "unknown" =
				plannedBackpack?.sessionContinuity.status === "reuse_compatible_session"
					? "resumed"
					: plannedBackpack?.sessionContinuity.status === "fresh_session_context_mismatch" && input.allowHotBackpackSwitch
						? "hot_switched"
						: "fresh";
			preExecutionShadow = buildShadowLearningRecommendation({
				conversationId: this.config.conversationId,
				turnNumber,
				taskId,
				recordedAt: shadowRecordedAt,
				taskClass: input.taskClass,
				dataClass: effectiveDataClass,
				requestedDataClass: input.requestedDataClass ?? null,
				requiresWrite: input.requiresWrite,
				divisible: input.divisible,
				canResolveWithDirectTool: input.canResolveWithDirectTool,
				redactedPrompt: scrubTextForPersistence(input.prompt, effectiveDataClass).scrubbed,
				classificationSnapshot: {
					status: classification.status,
					tierExecuted: classification.tierExecuted,
					adapterId: classification.adapterId,
					usedModelInference: classification.usedModelInference,
				},
				requiresMcpIsolation: (plannedBackpack?.selected ?? []).some(
					(s) => s.domain === "mcp_server" && s.deliveryModality === "expose",
				),
				requireZdrForPrivate:
					slCfg.requireZdrForPrivate ?? effectivePolicy.requireZdrForPrivate,
				actualRouteClass: preExecRouteDecision,
				actualMechanism: preExecMechanism,
				actualCandidateId: abortedByGuard ? null : recommendation.selectedCandidateId,
				actualHarness: abortedByGuard ? null : (selectedCandidate?.harness ?? null),
				actualProvider: abortedByGuard ? null : (selectedCandidate?.privacy.effectiveProvider ?? null),
				actualModel: abortedByGuard ? null : (selectedCandidate?.model ?? null),
				actualEffort: plannedBackpack?.proposals.effort ?? null,
				actualBackpackFingerprint: plannedBackpack?.backpackFingerprint ?? null,
				actualModality: effectiveModality,
				actualTaskFamily: input.taskFamily ?? null,
				actualResolverVersion: input.structuralPreResolve ? STRUCTURAL_RESOLVER_VERSION : null,
				actualCompressorVersion: input.structuralPreResolve ? STRUCTURAL_BRIEF_COMPRESSOR_VERSION : null,
				actualSessionState: preExecSessionState,
				corpus: shadowCorpus,
				discoveredCandidates: slCfg.discoveredCandidates,
				availableClis: slCfg.availableClis,
				quotas: slCfg.quotas,
				providers: slCfg.providers,
				verifiedLocalEgressProviders: slCfg.verifiedLocalEgressProviders,
				verifiedPrivacyOverrides: slCfg.verifiedPrivacyOverrides,
				verifiedCommandCodeResidualsClean: slCfg.verifiedCommandCodeResidualsClean,
				minSamplesForEstimates: slCfg.minSamplesForEstimates,
			});
			assertShadowPredictionFrozenAndValid(preExecutionShadow);
			try {
				slCfg.beforeShadowPersist?.(preExecutionShadow);
				appendShadowRecommendationRecord(this.config.stateRootDir, preExecutionShadow);
				const readBack = readShadowRecommendationRecords(this.config.stateRootDir);
				const persisted = readBack.records.find(
					(r) =>
						r.shadowId === preExecutionShadow!.shadowId &&
						r.recordHashSha256 === preExecutionShadow!.recordHashSha256,
				);
				if (!persisted || readBack.integrityErrors.length > 0) {
					throw new Error("Persisted shadow record missing or checksum read-back failed.");
				}
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(
					`SHADOW_PREDICTION_PERSISTENCE_FAILED: blocking execution because pre-execution prediction failed fail-closed persistence (${msg}).`,
				);
			}
		}

		// -----------------------------------------------------------------------
		// STAGE 4: Execute Selected Route (R0 / R1 / R2 / R3) + Verification
		// -----------------------------------------------------------------------
		let verification: VerificationStageResult = {
			executed: false,
			verifierId: null,
			verifiedPass: null,
			defectsCount: null,
			evidenceRefs: [],
			notes: [],
		};

		// CASE R3: Abstain fail-closed (0 executors launched) — also fail-closed if PlannedBackpack requires abstention.
		if (
			recommendation.recommendedRoute === "R3_ABSTAIN" ||
			!selectedCandidate ||
			plannedBackpack?.abstainRequired
		) {
			const allViolations: GateViolation[] = [
				...recommendation.alternatives.flatMap((a) => a.violations),
				...(plannedBackpack?.abstainRequired
					? [
							{
								code: "SECURITY_MISSING_MANDATORY_CONTROL" as const,
								detail: plannedBackpack.abstainReason ?? "Mandatory backpack control failed policy gate.",
							},
						]
					: []),
			];
			const abstainRationale = plannedBackpack?.abstainRequired
				? (plannedBackpack.abstainReason ?? recommendation.rationale)
				: recommendation.rationale;
			return this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification,
				route: {
					recommendedRoute: "R3_ABSTAIN",
					recommendedMechanism: "abstain",
					selectedCandidateId: null,
					reusedSessionId: null,
					switchedFromSessionId: null,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: abstainRationale,
					violations: allViolations,
					warnings: recommendation.warnings,
				},
				mediation,
				verification,
				telemetry,
				responseSummary: `Abstained (R3): ${abstainRationale}`,
				executionProvenance: "abstained",
				experienceMeta: null,
				predictionRecord,
				plannedBackpack,
				shadowRecommendation: preExecutionShadow,
			});
		}

		// CASE R0: Direct deterministic tool WITHOUT launching any executor agent!
		if (recommendation.recommendedRoute === "R0_DIRECT_TOOL") {
			const directRes = await executeIduDo(
				{
					action: "resolve_direct",
					taskId,
					query: input.prompt,
				},
				{
					authority: stickyAuthority,
					catalog: this.catalog,
					securityCore: this.securityCore,
					directResolvers: this.config.directResolvers ?? [],
					verifiedArtifacts: this.config.verifiedArtifacts ?? [],
				},
			);
			if (directRes.ok) {
				telemetry.deterministicToolProcesses += 1;
			}
			if (mediation.mode === "idu_do") {
				mediation.iduDoActionsExecuted.push("resolve_direct");
			}
			const summary = directRes.ok
				? `Resolved directly without executor agent: ${JSON.stringify(directRes.payload)}`
				: `R0 direct resolution abstained/failed (${directRes.status}).`;

			return this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification,
				route: {
					recommendedRoute: "R0_DIRECT_TOOL",
					recommendedMechanism: recommendation.recommendedMechanism,
					selectedCandidateId: selectedCandidate.candidateId,
					reusedSessionId: null,
					switchedFromSessionId: null,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: recommendation.rationale,
					violations: directRes.violations,
					warnings: recommendation.warnings,
				},
				mediation,
				verification: {
					executed: true,
					verifierId: "deterministic:r0-direct",
					verifiedPass: directRes.ok,
					defectsCount: directRes.ok ? 0 : 1,
					evidenceRefs: [`r0:${taskId}`],
					notes: [],
				},
				telemetry,
				responseSummary: summary,
				executionProvenance: "deterministic_local",
				experienceMeta: {
					candidate: selectedCandidate,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					latencyMs: directRes.telemetry.latencyMs,
					changedFiles: [],
					commitRef: null,
					verifiedPass: directRes.ok,
					defectsCount: directRes.ok ? 0 : 1,
				},
				predictionRecord,
				plannedBackpack,
				shadowRecommendation: preExecutionShadow,
			});
		}

		// CASE R1 / R2: Resolve full session identity, cache economics, absence catch-up & executor adapter.
		const targetHarness = selectedCandidate.harness ?? "";
		const executor = this.config.executors[targetHarness];
		if (!executor) {
			return this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification,
				route: {
					recommendedRoute: "R3_ABSTAIN",
					recommendedMechanism: "abstain",
					selectedCandidateId: selectedCandidate.candidateId,
					reusedSessionId: null,
					switchedFromSessionId: null,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: `Abstained: no executor adapter registered for harness "${targetHarness}".`,
					violations: [
						{
							code: "CAPABILITY_R0_NOT_APPLICABLE",
							detail: `No PodaExecutorAdapter registered for harness "${targetHarness}".`,
						},
					],
					warnings: recommendation.warnings,
				},
				mediation,
				verification,
				telemetry,
				responseSummary: `Abstained: missing executor adapter for "${targetHarness}".`,
				executionProvenance: "abstained",
				experienceMeta: null,
				shadowRecommendation: preExecutionShadow,
			});
		}

		// Dry-run safety guard (Condition 7 + P00 dry-run guarantee).
		if (this.config.dryRun && !executor.dryRunSafe) {
			return this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification,
				route: {
					recommendedRoute: "R3_ABSTAIN",
					recommendedMechanism: "abstain",
					selectedCandidateId: selectedCandidate.candidateId,
					reusedSessionId: null,
					switchedFromSessionId: null,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: `Blocked by dry-run guard: executor "${executor.adapterId}" is not dryRunSafe.`,
					violations: [
						{
							code: "SECURITY_MISSING_MANDATORY_CONTROL",
							detail: `Executor "${executor.adapterId}" cannot run under dryRun=true.`,
						},
					],
					warnings: recommendation.warnings,
				},
				mediation,
				verification,
				telemetry,
				responseSummary: "Blocked by P00 dry-run safety guard.",
				executionProvenance: "abstained",
				experienceMeta: null,
				shadowRecommendation: preExecutionShadow,
			});
		}

		const targetIdentity = this.computeCandidateIdentity(
			selectedCandidate,
			effectivePolicyHash,
			plannedBackpack?.backpackFingerprint ?? null,
		);
		const matchingExactSession = this.findMatchingSession(targetIdentity);
		const prevActiveSession = this.state.activeSessionId
			? this.state.sessions[this.state.activeSessionId] ?? null
			: null;

		const continuityStatus = plannedBackpack?.sessionContinuity.status ?? null;
		let effectiveMatchingSession: PodaSessionRecord | null = null;
		let sessionContinuityOutcome: SessionContinuityOutcome = "new_session_no_prior";
		const routeWarnings = [...recommendation.warnings];
		const baseIdentityMatches = prevActiveSession
			? prevActiveSession.identity.projectId === targetIdentity.projectId &&
				prevActiveSession.identity.workspacePath === targetIdentity.workspacePath &&
				prevActiveSession.identity.accountKey === targetIdentity.accountKey &&
				prevActiveSession.identity.model === targetIdentity.model &&
				prevActiveSession.identity.harness === targetIdentity.harness &&
				prevActiveSession.identity.cliVersion === targetIdentity.cliVersion &&
				prevActiveSession.identity.effectivePolicyHash === targetIdentity.effectivePolicyHash &&
				prevActiveSession.identity.capsuleIsolation === targetIdentity.capsuleIsolation
			: true;

		const existingSnapshotForSwitch: ExistingSessionSnapshot | null = prevActiveSession
			? {
					sessionId: prevActiveSession.sessionId,
					nativeSessionId: prevActiveSession.nativeSessionId,
					projectId: prevActiveSession.identity.projectId,
					harness: prevActiveSession.identity.harness,
					model: prevActiveSession.identity.model ?? "unknown",
					effort: (prevActiveSession.identity.effort as ReasoningEffort | null) ?? null,
					effectiveDataClass: prevActiveSession.stickyDataClass,
					grantedIntent: prevActiveSession.grantedIntent ?? effectiveMaxIntent,
					activeCapabilityIds: prevActiveSession.activeCapabilityIds ?? [],
					backpackFingerprint:
						prevActiveSession.backpackFingerprint ??
						prevActiveSession.identity.backpackFingerprint ??
						"",
				}
			: null;
		const catalogByIdForSwitch = this.config.ecosystemCatalog
			? new Map(this.config.ecosystemCatalog.entries.map((e) => [e.id, e]))
			: undefined;
		const backpackSwitchDecision: BackpackSwitchEvaluation = evaluateBackpackSwitchDecision({
			existing: existingSnapshotForSwitch,
			targetHarness: targetHarness || "unknown",
			targetProjectId: this.config.projectId,
			targetModel: selectedCandidate.model ?? null,
			targetEffort: plannedBackpack?.proposals.effort ?? null,
			targetDataClass: effectiveDataClass,
			targetIntent: effectiveMaxIntent,
			plannedBackpack,
			catalogById: catalogByIdForSwitch,
			allowHotBackpackSwitch: input.allowHotBackpackSwitch,
			baseIdentityMatches,
		});

		if (backpackSwitchDecision.action === "abstain_security_or_incompatibility") {
			return this.finalizeAndPersistTurn({
				turnNumber,
				timestamp,
				taskId,
				input,
				effectiveDataClass,
				classification,
				route: {
					recommendedRoute: "R3_ABSTAIN",
					recommendedMechanism: "abstain",
					selectedCandidateId: selectedCandidate.candidateId,
					reusedSessionId: null,
					switchedFromSessionId: prevActiveSession?.sessionId ?? null,
					sessionContinuityOutcome: "forced_fresh_session_forbidden_prior",
					backpackSwitchDecision,
					cacheSwitchEconomics: null,
					absenceCatchup: null,
					rationale: backpackSwitchDecision.reason,
					violations: [
						{
							code: backpackSwitchDecision.sensitiveDowngradeBlocked
								? "PRIVACY_D3_FORBIDDEN"
								: "SECURITY_MISSING_MANDATORY_CONTROL",
							detail: backpackSwitchDecision.reason,
						},
					],
					warnings: routeWarnings,
				},
				mediation,
				verification,
				telemetry,
				responseSummary: `Abstained before launch: ${backpackSwitchDecision.reason}`,
				executionProvenance: "abstained",
				experienceMeta: null,
				predictionRecord,
				plannedBackpack,
				shadowRecommendation: preExecutionShadow,
			});
		}

		if (input.forceFreshSession === true) {
			// Controller-owned context administration explicitly closed the previous
			// dispatch and selected a fresh session with a selective continuity
			// checkpoint. Never silently reuse the old large-context session.
			effectiveMatchingSession = null;
			sessionContinuityOutcome = "forced_fresh_session_context_admin";
			routeWarnings.push(
				input.forceFreshSessionReason?.trim() ||
					"Controller context administration selected a fresh session with a continuity checkpoint.",
			);
		} else if (continuityStatus === "refused_forbidden_capability_or_permission") {
			// NEVER reuse a session carrying now-forbidden capabilities, higher dataClass, or revoked intent,
			// even if `allowHotBackpackSwitch: true` was explicitly requested.
			effectiveMatchingSession = null;
			sessionContinuityOutcome = "forced_fresh_session_forbidden_prior";
			if (plannedBackpack) {
				routeWarnings.push(plannedBackpack.sessionContinuity.reason);
			}
		} else if (matchingExactSession) {
			effectiveMatchingSession = matchingExactSession;
			sessionContinuityOutcome = "compatible_reuse";
		} else if (prevActiveSession && prevActiveSession.identity.harness !== targetHarness) {
			effectiveMatchingSession = null;
			sessionContinuityOutcome = "executor_switch";
			routeWarnings.push(backpackSwitchDecision.reason);
		} else if (prevActiveSession && plannedBackpack) {
			if (
				backpackSwitchDecision.action === "authorized_hot_backpack_switch" &&
				baseIdentityMatches
			) {
				effectiveMatchingSession = prevActiveSession;
				sessionContinuityOutcome = "authorized_hot_backpack_switch";
				routeWarnings.push(
					`Experimental hot backpack switch authorized on session "${prevActiveSession.sessionId}": ${plannedBackpack.sessionContinuity.reason}`,
				);
			} else {
				effectiveMatchingSession = null;
				sessionContinuityOutcome = "forced_fresh_session_mismatch";
				routeWarnings.push(
					`Forced fresh session (${backpackSwitchDecision.action}): ${backpackSwitchDecision.reason}`,
				);
			}
		} else if (prevActiveSession) {
			effectiveMatchingSession = null;
			sessionContinuityOutcome = "forced_fresh_session_mismatch";
		}

		let cacheSwitchEconomics = null;
		let switchedFromSessionId: string | null = null;
		if (
			prevActiveSession &&
			(!effectiveMatchingSession || effectiveMatchingSession.sessionId !== prevActiveSession.sessionId)
		) {
			switchedFromSessionId = prevActiveSession.sessionId;
			const targetPricing = input.pricingByCandidateId?.[selectedCandidate.candidateId];
			if (targetPricing) {
				const priorHistory = loadConversationHistory(this.config.stateRootDir, this.config.conversationId);
				const prevTurnWithCandidate = [...priorHistory.records]
					.reverse()
					.find(
						(t) =>
							t.route.reusedSessionId === prevActiveSession.sessionId ||
							t.route.selectedCandidateId,
					);
				const prevCandId = prevTurnWithCandidate?.route.selectedCandidateId ?? null;
				const currentPricing =
					(prevCandId && input.pricingByCandidateId?.[prevCandId]) || targetPricing;
				cacheSwitchEconomics = computeCacheSwitchEconomics({
					prefixTokens: prevActiveSession.cache.observedPrefixTokens,
					currentPricing,
					targetPricing,
				});
			}
		}

		const resumed = Boolean(effectiveMatchingSession);
		const sessionId = effectiveMatchingSession
			? effectiveMatchingSession.sessionId
			: `poda-sess-${randomUUID().slice(0, 8)}`;
		const authorizedSessionDir = getAuthorizedSessionStoreDir(
			this.config.stateRootDir,
			targetHarness || "unknown",
			sessionId,
		);
		const absenceCatchup = effectiveMatchingSession
			? buildAbsenceCatchup(effectiveMatchingSession, turnNumber, this.state.workspaceDeltas)
			: null;

		let crossExecutorHandoff: CrossExecutorHandoffArtifact | null = null;
		if (!resumed && prevActiveSession) {
			const priorTurns = loadConversationHistory(
				this.config.stateRootDir,
				this.config.conversationId,
			).records;
			const semanticNotes =
				this.config.semanticMemory &&
				(effectiveDataClass === "D0" || effectiveDataClass === "D1")
					? await this.config.semanticMemory.search({
							projectId: this.config.projectId,
							query: input.prompt,
							dataClass: effectiveDataClass,
							limit: 3,
						})
					: [];
			crossExecutorHandoff = buildCrossExecutorHandoffArtifact({
				now: timestamp,
				sourceSession: prevActiveSession,
				priorTurns,
				workspaceDeltas: this.state.workspaceDeltas,
				input,
				effectiveDataClass,
				effectiveMaxIntent,
				targetCandidate: selectedCandidate,
				semanticNotes,
			});
			if (
				!crossExecutorHandoff.transferAuthorized ||
				(input.handoffPolicy?.requiredCategories?.length && !crossExecutorHandoff.coverage.complete)
			) {
				const blockReason =
					crossExecutorHandoff.transferBlockedReason ??
					`Handoff coverage incomplete (${crossExecutorHandoff.coverage.missingCategories.join(", ") || "unknown"}).`;
				routeWarnings.push(`Cross-session handoff blocked: ${blockReason}`);
				if (
					sessionContinuityOutcome === "executor_switch" ||
					(input.handoffPolicy?.requiredCategories?.length && !crossExecutorHandoff.coverage.complete)
				) {
					return this.finalizeAndPersistTurn({
						turnNumber,
						timestamp,
						taskId,
						input,
						effectiveDataClass,
						classification,
						route: {
							recommendedRoute: "R3_ABSTAIN",
							recommendedMechanism: "abstain",
							selectedCandidateId: selectedCandidate.candidateId,
							reusedSessionId: null,
							switchedFromSessionId,
							sessionContinuityOutcome,
							backpackSwitchDecision,
							crossExecutorHandoff,
							cacheSwitchEconomics,
							absenceCatchup: null,
							rationale: `Abstained before launch: ${blockReason}`,
							violations: [
								{
									code: !crossExecutorHandoff.transferAuthorized
										? "PRIVACY_ZDR_REQUIRED"
										: "CAPABILITY_R0_NOT_APPLICABLE",
									detail: blockReason,
								},
							],
							warnings: routeWarnings,
						},
						mediation,
						verification,
						telemetry,
						responseSummary: `Abstained before handoff transfer: ${blockReason}`,
						executionProvenance: "abstained",
						experienceMeta: null,
						predictionRecord,
						plannedBackpack,
						shadowRecommendation: preExecutionShadow,
					});
				}
			}
		}

		let allowedMcps: string[];
		if (mediation.mode === "idu_do") {
			allowedMcps = [];
		} else if (plannedBackpack && this.config.ecosystemCatalog) {
			const byId = new Map(this.config.ecosystemCatalog.entries.map((e) => [e.id, e]));
			const mcpNames: string[] = [];
			const seen = new Set<string>();
			for (const sel of plannedBackpack.selected) {
				if (sel.deliveryModality === "resolve" || sel.deliveryModality === "omit") {
					continue;
				}
				const entry = byId.get(sel.id);
				if (entry?.domain === "mcp_server" && !entry.deniedForWorkers) {
					const k = entry.name.toLowerCase();
					if (!seen.has(k)) {
						seen.add(k);
						mcpNames.push(entry.name);
					}
				} else if (sel.id === "memory:engram-readonly" && !seen.has("engram")) {
					seen.add("engram");
					mcpNames.push("engram");
				}
			}
			allowedMcps = mcpNames;
		} else {
			allowedMcps = selectedCandidate.optionalCapabilities?.mcps ?? [];
		}

		// P03.3 R0 + R1 Composition: when structural pre-resolution (`RESOLVE`) is active,
		// run deterministic resolution under privacy/control-plane gates BEFORE launching R1,
		// verify source freshness/invalidation right before R1 launch, and inject the compact
		// verified artifact (never hidden verifier answers!) into the minimal R1 prompt.
		let execPrompt = input.prompt;
		const resolvedPreLaunchIds: string[] = [];
		let structuralContextCoverage: StructuralContextCoverageReport | null = null;
		const resolvedModalityIds = (plannedBackpack?.selected ?? [])
			.filter((s) => s.deliveryModality === "resolve")
			.map((s) => s.id);
		if (input.structuralPreResolve) {
			const resolvers = [...(this.config.directResolvers ?? [])];
			if (!resolvers.some((r) => r.id === "r0:structural-impact")) {
				resolvers.push(
					createStructuralImpactDirectResolver({
						workspacePath: this.config.workspacePath,
						mode: input.structuralPreResolve.mode,
						depth: input.structuralPreResolve.depth,
						runCodeGraphCli: input.structuralPreResolve.runCodeGraphCli,
					}),
				);
			}
			const r0Args = {
				targetSymbol: input.structuralPreResolve.targetSymbol,
				targetFileHint: input.structuralPreResolve.targetFileHint ?? null,
				...(input.structuralPreResolve.requiredCategories
					? { requiredCategories: input.structuralPreResolve.requiredCategories }
					: {}),
				...(typeof input.structuralPreResolve.maxBriefChars === "number"
					? { maxBriefChars: input.structuralPreResolve.maxBriefChars }
					: {}),
				...(typeof input.structuralPreResolve.allowUnknownRequiredCategories === "boolean"
					? { allowUnknownRequiredCategories: input.structuralPreResolve.allowUnknownRequiredCategories }
					: {}),
			};
			let directRes = await executeIduDo(
				{
					action: "resolve_direct",
					taskId,
					capabilityId: "r0:structural-impact",
					query: input.prompt,
					arguments: r0Args,
				},
				{
					authority: stickyAuthority,
					catalog: this.catalog,
					securityCore: this.securityCore,
					directResolvers: resolvers,
					verifiedArtifacts: this.config.verifiedArtifacts ?? [],
				},
			);
			if (!directRes.ok) {
				if (directRes.violations.length > 0) {
					return this.finalizeAndPersistTurn({
						turnNumber,
						timestamp,
						taskId,
						input,
						effectiveDataClass,
						classification,
						route: {
							recommendedRoute: "R3_ABSTAIN",
							recommendedMechanism: "abstain",
							selectedCandidateId: selectedCandidate.candidateId,
							reusedSessionId: null,
							switchedFromSessionId: null,
							cacheSwitchEconomics: null,
							absenceCatchup: null,
							rationale: `Abstained during R0 structural pre-resolution (${directRes.status}).`,
							violations: directRes.violations,
							warnings: routeWarnings,
						},
						mediation,
						verification,
						telemetry,
						responseSummary: `Abstained before R1: R0 structural pre-resolution blocked (${directRes.status}).`,
						executionProvenance: "abstained",
						experienceMeta: null,
						predictionRecord,
						plannedBackpack,
					});
				}
				routeWarnings.push(`R0 structural pre-resolution did not resolve (${directRes.status}); proceeding without R0 brief.`);
			} else {
				const extractArtifact = (payload: unknown): StructuralImpactResult | null => {
					if (!payload || typeof payload !== "object") return null;
					const p = payload as Record<string, unknown>;
					const candidate = (p.output && typeof p.output === "object" ? p.output : p) as Record<string, unknown>;
					return candidate?.provenance && typeof candidate.compactContextArtifact === "string"
						? (candidate as unknown as StructuralImpactResult)
						: null;
				};
				let artifact = extractArtifact(directRes.payload);
				if (artifact) {
					telemetry.deterministicToolProcesses += 1;
					input.structuralPreResolve.beforeR1FreshnessCheck?.(artifact);
					let freshness = isStructuralImpactArtifactFresh(this.config.workspacePath, artifact);
					if (!freshness.fresh) {
						routeWarnings.push(
							`R0 structural artifact invalidated before R1 launch (${freshness.reason ?? "stale"}); re-resolving deterministically.`,
						);
						directRes = await executeIduDo(
							{
								action: "resolve_direct",
								taskId,
								capabilityId: "r0:structural-impact",
								query: input.prompt,
								arguments: r0Args,
							},
							{
								authority: stickyAuthority,
								catalog: this.catalog,
								securityCore: this.securityCore,
								directResolvers: resolvers,
								verifiedArtifacts: this.config.verifiedArtifacts ?? [],
							},
						);
						if (directRes.ok) {
							telemetry.deterministicToolProcesses += 1;
							artifact = extractArtifact(directRes.payload);
							if (artifact) {
								freshness = isStructuralImpactArtifactFresh(this.config.workspacePath, artifact);
							}
						}
					}
					if (directRes.ok && artifact && freshness.fresh) {
						const delivery = selectStructuralContextDelivery(
							artifact,
							{
								requiredCategories: input.structuralPreResolve.requiredCategories,
								maxBriefChars: input.structuralPreResolve.maxBriefChars,
								allowUnknownRequiredCategories: input.structuralPreResolve.allowUnknownRequiredCategories,
							},
						);
						structuralContextCoverage = delivery.coverage;
						if (delivery.resolutionAction === "abstain_insufficient_context" || !delivery.deliverableText) {
							return this.finalizeAndPersistTurn({
								turnNumber,
								timestamp,
								taskId,
								input,
								effectiveDataClass,
								classification,
								route: {
									recommendedRoute: "R3_ABSTAIN",
									recommendedMechanism: "abstain",
									selectedCandidateId: selectedCandidate.candidateId,
									reusedSessionId: null,
									switchedFromSessionId: null,
									cacheSwitchEconomics: null,
									absenceCatchup: null,
									rationale: `Abstained before R1: compacted R0 structural context lacked required info (${[
										...delivery.coverage.missingRequiredCategories,
										...delivery.coverage.unknownRequiredCategories,
									].join(", ") || "coverage_failed"}).`,
									violations: [
										{
											code: "CAPABILITY_R0_NOT_APPLICABLE",
											detail: "R0 structural context coverage incomplete or required category unknown/omitted.",
										},
									],
									warnings: routeWarnings,
								},
								mediation,
								verification,
								telemetry,
								responseSummary: "Abstained before R1 due to insufficient R0 semantic context preservation.",
								executionProvenance: "abstained",
								experienceMeta: null,
								predictionRecord,
								plannedBackpack,
								shadowRecommendation: preExecutionShadow,
								structuralContextCoverage,
							});
						}
						if (delivery.resolutionAction !== "deliver_compact_brief") {
							routeWarnings.push(
								`R0 context delivery adjusted (${delivery.resolutionAction}) to preserve required structural categories (${delivery.initialCompactCoverage.missingRequiredCategories.join(", ")}).`,
							);
						}
						execPrompt = `${delivery.deliverableText}\n\n---\n\n${input.prompt}`;
						resolvedPreLaunchIds.push(...resolvedModalityIds);
					} else {
						routeWarnings.push("R0 structural artifact remained stale after re-resolution and was withheld from R1.");
					}
				}
			}
		}

		if (absenceCatchup?.summaryText) {
			execPrompt = `[PODA ABSENCE CATCH-UP]\n${absenceCatchup.summaryText}\n\n---\n\n${execPrompt}`;
		}

		if (crossExecutorHandoff?.transferAuthorized && crossExecutorHandoff.compactPromptBlock) {
			execPrompt = `[PODA CROSS-SESSION HANDOFF]\n${crossExecutorHandoff.compactPromptBlock}\n\n---\n\n${execPrompt}`;
		}

		let sessionLockHandle: { release: () => void } | null = null;
		try {
			sessionLockHandle = acquireSessionExecutionLock(this.config.stateRootDir, sessionId);
		} catch (err: unknown) {
			if (err instanceof SessionExecutionLockError) {
				return this.finalizeAndPersistTurn({
					turnNumber,
					timestamp,
					taskId,
					input,
					effectiveDataClass,
					classification,
					route: {
						recommendedRoute: "R3_ABSTAIN",
						recommendedMechanism: "abstain",
						selectedCandidateId: selectedCandidate.candidateId,
						reusedSessionId: null,
						switchedFromSessionId,
						sessionContinuityOutcome,
						backpackSwitchDecision,
						crossExecutorHandoff,
						cacheSwitchEconomics,
						absenceCatchup: null,
						rationale: `Blocked concurrent execution on session "${sessionId}": ${err.message}`,
						violations: [
							{
								code: "SECURITY_MISSING_MANDATORY_CONTROL",
								detail: err.message,
							},
						],
						warnings: routeWarnings,
					},
					mediation,
					verification,
					telemetry,
					responseSummary: `Abstained: ${err.message}`,
					executionProvenance: "abstained",
					experienceMeta: null,
					predictionRecord,
					plannedBackpack,
					shadowRecommendation: preExecutionShadow,
				});
			}
			throw err;
		}

		let execRes;
		try {
			telemetry.plannedExecutorRuns += 1;
			execRes = await executor.execute({
				routeClass: recommendation.recommendedRoute,
				mechanism: resumed ? "existing_session" : recommendation.recommendedMechanism,
				mediation: mediation.mode,
				sessionId,
				nativeSessionId: effectiveMatchingSession?.nativeSessionId ?? null,
				resumed,
				parentSessionId:
					recommendation.recommendedRoute === "R2_COMPOSITE_DELEGATE"
						? this.state.activeSessionId
						: null,
				identity: targetIdentity,
				prompt: execPrompt,
				absenceCatchup,
				allowedMcps,
				plannedBackpack,
				ecosystemCatalog: this.config.ecosystemCatalog ?? null,
				authorizedSessionDir,
				preserveAuthorizedSessionDir: true,
				handoffArtifact: crossExecutorHandoff?.transferAuthorized ? crossExecutorHandoff : null,
				engramPolicy: {
					onDemandReadOnlyForWorkers: true,
					controllerOwnsWrites: true,
				},
				dryRun: this.config.dryRun,
			});
		} finally {
			sessionLockHandle.release();
		}
		telemetry.executorCalls += 1;
		telemetry.agentProcessesStarted +=
			execRes.agentProcessesStarted ?? (execRes.provenance === "real_stock_executor" ? 1 : 0);
		telemetry.streamStepEventsObserved += execRes.streamStepEventsObserved ?? 0;
		if (execRes.streamEventKind) {
			telemetry.streamEventKind = execRes.streamEventKind;
		}

		if (execRes.provenance === "real_stock_executor") {
			telemetry.inferenceCountSemantics =
				execRes.inferenceCountSemantics ?? "step_events_not_proven_1to1_model_calls";
			telemetry.observedModelInferences =
				execRes.observedModelInferences !== undefined ? execRes.observedModelInferences : null;
			// Requirement #6: NEVER substitute `streamStepEventsObserved` when `observedModelInferences === null`!
			if (telemetry.observedModelInferences === null) {
				telemetry.totalModelInferences = null;
			} else {
				telemetry.totalModelInferences =
					telemetry.totalModelInferences === null
						? null
						: telemetry.totalModelInferences + telemetry.observedModelInferences;
			}
		} else if (execRes.provenance === "simulated_adapter") {
			telemetry.inferenceCountSemantics = "simulated_only";
			telemetry.totalModelInferences =
				telemetry.totalModelInferences === null ? null : telemetry.totalModelInferences + 1;
		}

		// Requirement #2: Preserve fine-grained token telemetry directly (`null` = unknown, NEVER 0).
		const hasAnyTokenTelemetry =
			execRes.observedInputTokens !== undefined ||
			execRes.observedOutputTokens !== undefined ||
			execRes.observedReasoningTokens !== undefined ||
			execRes.observedCacheReadTokens !== null ||
			execRes.observedCacheWriteTokens !== null ||
			execRes.observedGrossTokens !== undefined ||
			execRes.observedNewTokens !== undefined;
		const tokenUsage: TokenTelemetryBreakdown | null = hasAnyTokenTelemetry
			? {
					inputTokens: execRes.observedInputTokens ?? null,
					outputTokens: execRes.observedOutputTokens ?? null,
					reasoningTokens: execRes.observedReasoningTokens ?? null,
					reasoningAccountingMode: execRes.observedReasoningAccountingMode,
					cacheReadTokens: execRes.observedCacheReadTokens ?? null,
					cacheWriteTokens: execRes.observedCacheWriteTokens ?? null,
					grossTokens: execRes.observedGrossTokens ?? null,
					newTokens: execRes.observedNewTokens ?? null,
					exactGrossTokens:
						execRes.exactObservedGrossTokens !== undefined
							? execRes.exactObservedGrossTokens
							: execRes.reasoningInclusionUncertain
								? null
								: (execRes.observedGrossTokens ?? null),
					exactNewTokens:
						execRes.exactObservedNewTokens !== undefined
							? execRes.exactObservedNewTokens
							: execRes.reasoningInclusionUncertain
								? null
								: (execRes.observedNewTokens ?? null),
					grossTokensBounds: execRes.grossTokensBounds ?? null,
					newTokensBounds: execRes.newTokensBounds ?? null,
					reasoningInclusionUncertain: execRes.reasoningInclusionUncertain ?? false,
					cacheReuseRatio: execRes.observedCacheReuseRatio ?? null,
					firstStepCacheReuseRatio: execRes.firstStepCacheReuseRatio ?? null,
					semantics: execRes.cacheReuseDenominatorKind ?? "unknown",
				}
			: null;
		telemetry.tokenUsage = tokenUsage;

		// Update operational session record (Condition 5, 6, 10).
		const existingRec = this.state.sessions[sessionId];
		this.state.sessions[sessionId] = {
			sessionId,
			nativeSessionId: execRes.nativeSessionId ?? existingRec?.nativeSessionId ?? null,
			parentSessionId:
				existingRec?.parentSessionId ??
				(recommendation.recommendedRoute === "R2_COMPOSITE_DELEGATE"
					? this.state.activeSessionId
					: null),
			identity: targetIdentity,
			cache: {
				// Resuming NEVER forces warm cache: strictly record observed warmth or unknown!
				cacheWarmth: execRes.observedCacheWarmth,
				observedCacheReuseRatio: execRes.observedCacheReuseRatio ?? null,
				cacheReuseDenominatorKind: execRes.cacheReuseDenominatorKind ?? "unknown",
				observedPrefixTokens:
					execRes.observedPrefixTokens ?? existingRec?.cache.observedPrefixTokens ?? null,
				lastObservedInputTokens: execRes.observedInputTokens ?? null,
				lastObservedOutputTokens: execRes.observedOutputTokens ?? null,
				lastObservedReasoningTokens: execRes.observedReasoningTokens ?? null,
				lastObservedCacheReadTokens: execRes.observedCacheReadTokens,
				lastObservedCacheWriteTokens: execRes.observedCacheWriteTokens,
				lastUpdatedAt: timestamp,
			},
			createdAt: existingRec?.createdAt ?? timestamp,
			lastActiveAt: timestamp,
			lastActiveTurn: turnNumber,
			resumedCount: existingRec ? existingRec.resumedCount + 1 : 0,
			stickyDataClass: higherDataClass(
				existingRec?.stickyDataClass ?? effectiveDataClass,
				effectiveDataClass,
			),
			grantedIntent: effectiveMaxIntent,
			activeCapabilityIds: plannedBackpack
				? plannedBackpack.selected.map((s) => s.id)
				: existingRec?.activeCapabilityIds,
			backpackFingerprint: plannedBackpack?.backpackFingerprint ?? existingRec?.backpackFingerprint ?? null,
			authorizedSessionDir,
			retentionState: "active",
		};
		this.state.activeSessionId = sessionId;

		// Record unknown-outcome operation so a restart surfaces it without EVER auto-re-executing (Check 6).
		if (execRes.outcomeUnknown) {
			this.state.pendingUnknownOutcomes.push({
				turnNumber,
				taskId,
				routeClass: recommendation.recommendedRoute,
				capabilityOrHarness: targetHarness,
				recordedAt: timestamp,
				retrySafe: false,
				reason: execRes.summary,
			});
		}

		// Record workspace deltas if files changed (so any other resumed session receives catch-up!).
		if (execRes.changedFiles.length > 0) {
			this.state.workspaceDeltas.push({
				eventId: `delta-${turnNumber}-${randomUUID().slice(0, 6)}`,
				turnNumber,
				timestamp,
				actorSessionId: sessionId,
				actorRoute: recommendation.recommendedRoute,
				actorHarness: targetHarness,
				summary: scrubTextForPersistence(execRes.summary, effectiveDataClass, 200).scrubbed,
				changedFiles: [...execRes.changedFiles],
				commitRef: execRes.commitRef,
			});
		}

		// Independent verification stage (Condition 2).
		if (this.config.verifier) {
			verification = await this.config.verifier.verify({
				taskId,
				routeClass: recommendation.recommendedRoute,
				changedFiles: execRes.changedFiles,
				summary: execRes.summary,
				dryRun: this.config.dryRun,
			});
			telemetry.verifierCalls += 1;
			if (this.config.verifier.usesModelInference) {
				telemetry.totalModelInferences =
					telemetry.totalModelInferences === null ? null : telemetry.totalModelInferences + 1;
			}
		}

		if (this.config.semanticMemory?.recordNote && effectiveDataClass !== "D3" && execRes.ok) {
			await this.config.semanticMemory.recordNote({
				projectId: this.config.projectId,
				conversationId: this.config.conversationId,
				summary: scrubTextForPersistence(
					`Turn ${turnNumber} (${targetHarness}/${sessionId}): ${execRes.summary}`,
					effectiveDataClass,
					220,
				).scrubbed,
				dataClass: effectiveDataClass,
			});
		}

		const routeStage: RouteStageResult = {
			recommendedRoute: recommendation.recommendedRoute,
			recommendedMechanism: resumed ? "existing_session" : recommendation.recommendedMechanism,
			selectedCandidateId: selectedCandidate.candidateId,
			reusedSessionId: resumed ? sessionId : null,
			switchedFromSessionId,
			sessionContinuityOutcome,
			backpackSwitchDecision,
			crossExecutorHandoff,
			cacheSwitchEconomics,
			absenceCatchup,
			rationale: recommendation.rationale,
			violations: [],
			warnings: routeWarnings,
		};

		const processTermination: ProcessTerminationStatus =
			execRes.processTermination ??
			(execRes.ok ? "completed" : execRes.outcomeUnknown ? "nonzero_exit" : "preventive_gate_blocked");
		const interruptionCause = execRes.interruptionCause ?? null;

		return this.finalizeAndPersistTurn({
			turnNumber,
			timestamp,
			taskId,
			input,
			effectiveDataClass,
			classification,
			route: routeStage,
			mediation,
			verification,
			telemetry,
			responseSummary: execRes.summary,
			executionProvenance: execRes.provenance,
			experienceMeta: {
				candidate: selectedCandidate,
				meteredCostUsd: execRes.meteredCostUsd,
				additionalMonetarySpendUsd:
					execRes.additionalMonetarySpendUsd !== undefined
						? execRes.additionalMonetarySpendUsd
						: execRes.meteredCostUsd,
				apiEquivalentUsd: execRes.apiEquivalentUsd,
				quotaDeltaByAccount: execRes.quotaDelta
					? {
							[execRes.quotaDelta.accountKey]: {
								window5hPp: execRes.quotaDelta.window5hPp,
								windowWeeklyPp: execRes.quotaDelta.windowWeeklyPp,
							},
						}
					: {},
				quotaAttribution: execRes.quotaDelta?.attributionStatus,
				capsuleIsolation: execRes.capsuleIsolation ?? selectedCandidate.capsuleIsolation,
				capsuleResiduals: execRes.capsuleResiduals ?? [],
				latencyMs: execRes.latencyMs,
				capsuleInitMs: execRes.capsuleInitMs ?? selectedCandidate.economics.overhead.startupMs ?? null,
				timeToFirstObservableEventMs: execRes.timeToFirstObservableEventMs ?? null,
				changedFiles: execRes.changedFiles,
				commitRef: execRes.commitRef ?? this.config.controllerCommitRef ?? null,
				// Requirement #5: `verifiedPass` is STRICTLY `null` when no verification executed!
				verifiedPass: verification.executed ? verification.verifiedPass : null,
				defectsCount: verification.executed ? verification.defectsCount : null,
				processTermination,
				interruptionCause,
			},
			predictionRecord,
			plannedBackpack,
			deliveredBackpack: execRes.deliveredBackpack ?? null,
			verifiedUsedCapabilityIds:
				execRes.verifiedUsedCapabilityIds || resolvedPreLaunchIds.length > 0
					? [...new Set([...(execRes.verifiedUsedCapabilityIds ?? []), ...resolvedPreLaunchIds])]
					: null,
			unverifiableUsageIds: execRes.unverifiableUsageIds ?? null,
			usageEvidenceSource: execRes.rolloutTelemetry
				? "codex_rollout"
				: execRes.provenance === "real_stock_executor"
					? selectedCandidate.harness === "pi"
						? "pi_stream"
						: "opencode_stream"
					: execRes.verifiedUsedCapabilityIds || resolvedPreLaunchIds.length > 0
						? "mixed"
						: "unavailable",
			shadowRecommendation: preExecutionShadow,
			structuralContextCoverage,
			sessionContinuityOutcome,
			structuralArtifactUsed: resolvedPreLaunchIds.length > 0 || Boolean(structuralContextCoverage),
		});
	}

	private finalizeAndPersistTurn(params: {
		turnNumber: number;
		timestamp: string;
		taskId: string;
		input: PodaTurnInput;
		effectiveDataClass: DataClass;
		classification: ClassificationStageResult;
		route: RouteStageResult;
		mediation: MediationStageResult;
		verification: VerificationStageResult;
		telemetry: InferenceTelemetry;
		responseSummary: string;
		executionProvenance: PodaConversationTurn["executionProvenance"];
		predictionRecord?: PredictionRecord | null;
		plannedBackpack?: PlannedBackpack | null;
		deliveredBackpack?: DeliveredBackpackReport | null;
		verifiedUsedCapabilityIds?: string[] | null;
		unverifiableUsageIds?: string[] | null;
		usageEvidenceSource?: VerifiedBackpackUsageReport["evidenceSource"];
		shadowRecommendation?: ShadowLearningRecommendationRecord | null;
		structuralContextCoverage?: StructuralContextCoverageReport | null;
		sessionContinuityOutcome?: SessionContinuityOutcome;
		structuralArtifactUsed?: boolean;
		experienceMeta: {
			candidate: RouteCandidate;
			meteredCostUsd: number | null;
			additionalMonetarySpendUsd?: number | null;
			apiEquivalentUsd: number | null;
			quotaDeltaByAccount?: Record<string, QuotaDelta>;
			quotaAttribution?: QuotaAttributionStatus;
			capsuleIsolation?: RouteCandidate["capsuleIsolation"];
			capsuleResiduals?: string[];
			latencyMs: number;
			capsuleInitMs?: number | null;
			timeToFirstObservableEventMs?: number | null;
			changedFiles: string[];
			commitRef: string | null;
			verifiedPass: boolean | null;
			defectsCount: number | null;
			processTermination?: ProcessTerminationStatus;
			interruptionCause?: string | null;
		} | null;
	}): PodaConversationTurn {
		// 1. Operational memory update (sticky data class never downgrades).
		this.state.turnCount = params.turnNumber;
		this.state.updatedAt = params.timestamp;
		this.state.stickyDataClass = higherDataClass(
			this.state.stickyDataClass,
			params.effectiveDataClass,
		);
		saveOperationalState(this.config.stateRootDir, this.state);

		// P04.2.1: Pre-execution shadow recommendation was ALREADY computed, frozen & persisted
		// BEFORE any execution. Post-execution NEVER recalculates it — it only emits an
		// independent append-only `ShadowDeviationRecord` linking outcome to the frozen hash!
		const shadowRecommendation = params.shadowRecommendation ?? null;
		let shadowDeviation: ShadowDeviationRecord | null = null;
		// 2. Experimental memory episode (immutable append-only ExperienceRecord).
		const experienceId = `exp-${randomUUID()}`;
		const cand = params.experienceMeta?.candidate ?? null;
		const enabledClassifiers =
			this.config.classifierRegistry && !params.input.zeroOptionalComponents
				? this.config.classifierRegistry
						.listDescriptors()
						.filter((d) => d.optional)
						.map((d) => d.adapterId)
				: [];
		const usedClassifiers =
			params.classification.invoked &&
			params.classification.adapterId &&
			enabledClassifiers.includes(params.classification.adapterId)
				? [params.classification.adapterId]
				: [];

		// Check 4: EVERY experience recorded under dryRun or simulated/dry-run provenance
		// is unambiguously tagged `synthetic_fixture` so it NEVER feeds real performance estimates!
		const isSimulatedOrDryRun =
			this.config.dryRun ||
			params.executionProvenance === "simulated_adapter" ||
			params.executionProvenance === "dry_run_plan";

		const resolvedProcessTermination: ProcessTerminationStatus =
			params.route.recommendedRoute === "R3_ABSTAIN"
				? "abstained"
				: params.experienceMeta?.processTermination ??
					(params.route.recommendedRoute === "R0_DIRECT_TOOL"
						? params.verification.verifiedPass
							? "completed"
							: "nonzero_exit"
						: "not_applicable");
		const resolvedInterruptionCause = params.experienceMeta?.interruptionCause ?? null;
		// A verifier can pass a step whose work unit is not done; that is not a positive experience.
		const verifiedPass = podaFunctionalPass(params.verification);
		const functionalQualityStatus: FunctionalQualityStatus =
			params.route.recommendedRoute === "R3_ABSTAIN"
				? "not_applicable"
				: params.verification.executed
					? verifiedPass === true
						? "verified_pass"
						: verifiedPass === false
							? "verified_fail"
							: "unverified"
					: "unverified";
		const missionCompleted: boolean | null =
			params.route.recommendedRoute === "R3_ABSTAIN"
				? false
				: resolvedProcessTermination === "reactive_limit_abort" ||
					  resolvedProcessTermination === "preventive_gate_blocked" ||
					  resolvedProcessTermination === "nonzero_exit"
					? false
					: params.verification.executed
						? podaMissionCompletedPass(params.verification)
						: null;
		const failureClass: string | null =
			params.route.recommendedRoute === "R3_ABSTAIN"
				? "abstained"
				: resolvedProcessTermination === "reactive_limit_abort"
					? "controller_budget_interrupt"
					: resolvedProcessTermination === "preventive_gate_blocked"
						? "controller_preventive_gate"
						: resolvedProcessTermination === "nonzero_exit"
							? "executor_nonzero_exit"
							: null;

		const evidenceSource = params.usageEvidenceSource ?? "unavailable";
		const catalogById = new Map(
			(this.config.ecosystemCatalog?.entries ?? []).map((e) => [e.id, e]),
		);
		const usedSet = new Set(params.verifiedUsedCapabilityIds ?? []);
		const unverifiableIds: string[] = [];
		if (params.deliveredBackpack) {
			if (
				params.verifiedUsedCapabilityIds === null ||
				params.verifiedUsedCapabilityIds === undefined ||
				evidenceSource === "unavailable"
			) {
				unverifiableIds.push(...params.deliveredBackpack.deliveredCapabilityIds);
			} else {
				for (const id of params.deliveredBackpack.deliveredCapabilityIds) {
					if (usedSet.has(id)) continue;
					const domain =
						catalogById.get(id)?.domain ??
						params.plannedBackpack?.selected.find((s) => s.id === id)?.domain ??
						null;
					if (
						domain === "instruction" ||
						domain === "methodology" ||
						domain === "cli_model_profile" ||
						((evidenceSource === "opencode_stream" ||
							evidenceSource === "pi_stream" ||
							evidenceSource === "codex_rollout" ||
							evidenceSource === "deterministic_tool") &&
							(domain === "skill" || domain === "memory" || domain === "auditor_or_strategy"))
					) {
						unverifiableIds.push(id);
					} else if (params.unverifiableUsageIds?.includes(id)) {
						unverifiableIds.push(id);
					}
				}
			}
		}

		const verifiedBackpackUsage: VerifiedBackpackUsageReport | null = params.deliveredBackpack
			? buildVerifiedBackpackUsageReport({
					delivered: params.deliveredBackpack,
					experienceId,
					verifiedUsedIds: params.verifiedUsedCapabilityIds ?? [],
					unverifiableIds,
					evidenceSource,
				})
			: null;

		const unverifiableSet = new Set(verifiedBackpackUsage?.unverifiableDeliveredIds ?? []);
		const byDomainNameList = (domain: string, set: Set<string>): string[] =>
			params.plannedBackpack
				? params.plannedBackpack.selected
						.filter((s) => s.domain === domain && set.has(s.id))
						.map((s) => s.name)
				: [];

		const bpEnabledMcps = params.plannedBackpack
			? params.plannedBackpack.selected.filter((s) => s.domain === "mcp_server").map((s) => s.name)
			: (cand?.optionalCapabilities?.mcps ?? []);
		const bpEnabledSkills = params.plannedBackpack
			? params.plannedBackpack.selected.filter((s) => s.domain === "skill").map((s) => s.name)
			: (cand?.optionalCapabilities?.skills ?? []);
		const bpEnabledInstructions = params.plannedBackpack
			? params.plannedBackpack.selected.filter((s) => s.domain === "instruction").map((s) => s.name)
			: (cand?.optionalCapabilities?.instructions ?? []);
		const bpUsedIdSet = new Set(verifiedBackpackUsage?.verifiedUsedIds ?? []);
		const bpUsedMcps = params.plannedBackpack
			? params.plannedBackpack.selected
					.filter((s) => s.domain === "mcp_server" && bpUsedIdSet.has(s.id))
					.map((s) => s.name)
			: [];
		const bpUsedSkills = params.plannedBackpack
			? params.plannedBackpack.selected
					.filter((s) => s.domain === "skill" && bpUsedIdSet.has(s.id))
					.map((s) => s.name)
			: [];
		const bpUsedInstructions = params.plannedBackpack
			? params.plannedBackpack.selected
					.filter((s) => s.domain === "instruction" && bpUsedIdSet.has(s.id))
					.map((s) => s.name)
			: [];
		const bpUnverifiableMcps = verifiedBackpackUsage
			? byDomainNameList("mcp_server", unverifiableSet)
			: undefined;
		const bpUnverifiableSkills = verifiedBackpackUsage
			? byDomainNameList("skill", unverifiableSet)
			: undefined;
		const bpUnverifiableInstructions = verifiedBackpackUsage
			? byDomainNameList("instruction", unverifiableSet)
			: undefined;
		const bpUnverifiableAuditors = verifiedBackpackUsage
			? byDomainNameList("auditor_or_strategy", unverifiableSet)
			: undefined;

		const expRecord = createExperienceRecord({
			experienceId,
			recordedAt: params.timestamp,
			provenance: this.config.experienceProvenance ?? "unclassified",
			sourceKind: isSimulatedOrDryRun ? "synthetic_fixture" : "observed_production",
			task: {
				taskId: params.taskId,
				taskClass: params.input.taskClass,
				dataClass: params.effectiveDataClass,
				divisible: params.input.divisible,
				requiresWrite: params.input.requiresWrite,
				taskFamily: params.input.taskFamily ?? null,
			},
			configuration: {
				routeClass: params.route.recommendedRoute,
				mechanism: params.route.recommendedMechanism,
				harness: cand?.harness ?? null,
				cliVersion:
					cand?.harness && this.config.executors[cand.harness]
						? this.config.executors[cand.harness].cliVersion
						: null,
				model: cand?.model ?? null,
				modelRevision: cand?.modelRevision ?? null,
				billingKind: cand?.billingKind ?? "none",
				effectiveProvider: cand?.privacy.effectiveProvider ?? null,
				effectiveEndpoint: cand?.privacy.effectiveEndpoint ?? null,
				effectiveAccount: cand?.privacy.effectiveAccount ?? null,
				capsuleIsolation:
					params.experienceMeta?.capsuleIsolation ?? cand?.capsuleIsolation ?? "not_applicable",
				configHash: this.state.activeSessionId
					? this.state.sessions[this.state.activeSessionId]?.identity.fingerprintSha256 ?? null
					: null,
				policyVersion: this.config.authority.policy.policyVersion,
				modality:
					params.input.modalityHint ??
					(params.input.structuralPreResolve
						? "poda_resolve"
						: params.plannedBackpack?.modalityByCapabilityId?.["mcp:codegraph"] === "expose"
							? "poda_expose"
							: params.plannedBackpack
								? "stock_s0"
								: null),
				resolverVersion: params.structuralArtifactUsed ? STRUCTURAL_RESOLVER_VERSION : null,
				compressorVersion: params.structuralContextCoverage?.compressorVersion ?? null,
				backpackFingerprint: params.plannedBackpack?.backpackFingerprint ?? null,
				sessionState:
					params.sessionContinuityOutcome === "compatible_reuse"
						? "resumed"
						: params.sessionContinuityOutcome === "authorized_hot_backpack_switch"
							? "hot_switched"
							: "fresh",
			},
			capabilities: {
				enabledMcps: bpEnabledMcps,
				usedMcps: bpUsedMcps,
				unverifiableMcps: bpUnverifiableMcps,
				enabledSkills: bpEnabledSkills,
				usedSkills: bpUsedSkills,
				unverifiableSkills: bpUnverifiableSkills,
				enabledInstructions: bpEnabledInstructions,
				usedInstructions: bpUsedInstructions,
				unverifiableInstructions: bpUnverifiableInstructions,
				optionalAuditorsEnabled: cand?.optionalCapabilities?.optionalAuditors ?? [],
				optionalAuditorsUsed: [],
				unverifiableAuditors: bpUnverifiableAuditors,
				enabledMediators: params.mediation.mode === "idu_do" ? ["idu_do"] : [],
				usedMediators:
					params.mediation.iduDoActionsExecuted.length > 0 ? ["idu_do"] : [],
				enabledClassifiers,
				usedClassifiers,
				enabledProxies: [],
				usedProxies: [],
				mandatoryControls: this.config.authority.policy.mandatoryControls,
			},
			consumption: {
				meteredCostUsd: params.experienceMeta?.meteredCostUsd ?? null,
				additionalMonetarySpendUsd:
					params.experienceMeta?.additionalMonetarySpendUsd !== undefined
						? params.experienceMeta.additionalMonetarySpendUsd
						: params.experienceMeta?.meteredCostUsd ?? null,
				apiEquivalentUsd: params.experienceMeta?.apiEquivalentUsd ?? null,
				quotaDeltaByAccount: params.experienceMeta?.quotaDeltaByAccount ?? {},
				quotaAttribution: params.experienceMeta?.quotaAttribution ?? "not_applicable",
				latencyMs: params.experienceMeta?.latencyMs ?? params.classification.latencyMs,
				timeToFirstObservableEventMs: params.experienceMeta?.timeToFirstObservableEventMs ?? null,
				tokens: params.telemetry.tokenUsage ?? null,
				overhead: {
					startupMs: params.experienceMeta?.capsuleInitMs ?? null,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: params.route.cacheSwitchEconomics?.cacheLossUsdEq ?? null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: params.classification.apiEquivalentUsd,
					auditAndReviewUsdEq: null,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			outcome: {
				verifiedPass,
				visiblePass: verifiedPass,
				hiddenPass: null,
				defectsCount: params.experienceMeta?.defectsCount ?? null,
				reworkAttempts: 0,
				delegationsCompleted:
					params.route.recommendedRoute === "R2_COMPOSITE_DELEGATE" ? 1 : 0,
				blockedAttempts: params.route.recommendedRoute === "R3_ABSTAIN" ? 1 : 0,
				failureClass,
				verificationExecuted: params.verification.executed,
				processTermination: resolvedProcessTermination,
				missionCompleted,
				interruptionCause: resolvedInterruptionCause,
				functionalQualityStatus,
			},
			evidence: {
				runId: params.taskId,
				experimentRunId: this.config.experimentRunId ?? null,
				commitRef: params.experienceMeta?.commitRef ?? this.config.controllerCommitRef ?? null,
				verifierRef: params.verification.verifierId ?? null,
				diffLinesAdded: null,
				diffLinesRemoved: null,
				evidenceRefs: params.verification.evidenceRefs,
				limitations: [
					...(this.config.dryRun
						? ["PODA P00 dry-run/simulated execution ($0.00, 0 real model calls)."]
						: []),
					...(params.experienceMeta?.capsuleResiduals ?? []).map(
						(r) => `Capsule isolation residual: ${r}`,
					),
				],
			},
		});
		// Condition 12: Keep real production experiences strictly segregated from simulated/dry-run stores!
		const targetExpStore = isSimulatedOrDryRun
			? getExperimentalStorePath(this.config.stateRootDir)
			: join(this.config.stateRootDir, "experimental", "p01-canary-real.jsonl");
		appendExperienceRecord(expRecord, targetExpStore);

		// 2.5 Link PredictionRecord -> ExperienceRecord via append-only PredictionDeviationRecord (P03.1).
		if (params.predictionRecord) {
			const deviation = computePredictionDeviation({
				prediction: params.predictionRecord,
				experience: expRecord,
				nowFn: this.nowFn,
			});
			appendPredictionDeviation(this.getPredictionDeviationsStorePath(), deviation);
		}

		// 2.6 Link frozen pre-execution shadow prediction -> ExperienceRecord via append-only ShadowDeviationRecord (P04.2.1).
		if (shadowRecommendation) {
			shadowDeviation = createShadowDeviationRecord({
				shadow: shadowRecommendation,
				experience: expRecord,
				executionProvenance: params.executionProvenance,
				recordedAt: this.nowFn(),
			});
			appendShadowDeviationRecord(this.config.stateRootDir, shadowDeviation);
		}

		// 3. Conversational memory turn (checksummed + policy-scrubbed), carrying `experienceId`.
		const turn: PodaConversationTurn = {
			schemaVersion: 1,
			conversationId: this.config.conversationId,
			turnNumber: params.turnNumber,
			timestamp: params.timestamp,
			experienceId,
			...(params.predictionRecord ? { predictionId: params.predictionRecord.predictionId } : {}),
			...(params.plannedBackpack ? { plannedBackpack: params.plannedBackpack } : {}),
			...(params.deliveredBackpack ? { deliveredBackpack: params.deliveredBackpack } : {}),
			...(verifiedBackpackUsage ? { verifiedBackpackUsage } : {}),
			...(shadowRecommendation ? { shadowRecommendation } : {}),
			...(shadowDeviation ? { shadowDeviation } : {}),
			...(params.structuralContextCoverage
				? { structuralContextCoverage: params.structuralContextCoverage }
				: {}),
			dataClass: params.effectiveDataClass,
			redactedPrompt: scrubTextForPersistence(params.input.prompt, params.effectiveDataClass)
				.scrubbed,
			responseSummary: scrubTextForPersistence(
				params.responseSummary,
				params.effectiveDataClass,
			).scrubbed,
			classification: params.classification,
			route: params.route,
			mediation: params.mediation,
			verification: params.verification,
			inferenceTelemetry: params.telemetry,
			dryRun: this.config.dryRun,
			executionProvenance: params.executionProvenance,
		};
		appendConversationTurn(this.config.stateRootDir, turn);

		return turn;
	}
}
