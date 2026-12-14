/**
 * PODA P07-A — offline readiness runner and report/artifact writer.
 *
 * Exercises both profiles (I0 stock, I1 frozen selective backpack) on two new
 * D0 tasks through the real PODA controller, existing routing/backpack/
 * compiler/session/verifier/shadow/quota-control-plane infrastructure and a
 * deterministic scripted transport. Zero generative calls and zero live quota
 * probes are performed.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { QuotaSnapshot } from "../types.js";
import type {
	PodaConversationTurn,
	PodaExecutorAdapter,
	PodaExecutorPlan,
	PodaExecutorResponse,
} from "./types.js";
import { PodaController } from "./controller.js";
import {
	P051_TARGET_MODEL,
	getP051PiProviderConfig,
} from "./p05-1-continuity-pilot.js";
import { buildP051PiCommandCodeCandidate } from "./p05-1-continuity-pilot.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import {
	DEFAULT_ADVISOR_POLICY,
	readExperienceRecords,
	type ExperienceRecord,
	type RouteCandidate,
} from "../routing-advisor.js";
import {
	RealStockExecutorAdapter,
	EXPLICIT_LIVE_AUTH_TOKEN,
	type PiSkillLaunchExposure,
} from "./real-executor.js";
import {
	createControlPlaneQuotaSnapshotReader,
} from "./p05-3-control-plane.js";
import { createExternalControlPlaneQuotaResponder } from "./p05-3-external-quota.js";
import {
	P07_ASSISTANCE_SKILL_SHA256,
	P07_FROZEN_PROFILE_MANIFESTS,
	buildP07CatalogForRun,
	buildP07EffectiveInterventionManifest,
	compileP07InspectionCapsule,
	planP07ProfileForTask,
	verifyP07FrozenProfileManifestIntegrity,
	verifyP07MaterialDifference,
	verifyP07PlanAgainstProfileManifest,
	P07ArmManifestLedger,
	sealP07FrozenProfileManifest,
	type P07EffectiveInterventionManifest,
	type P07FrozenProfileManifest,
} from "./p07-ablation.js";
import {
	P07_A_BUDGET,
	P07_A_POLICY,
	P07_A_RUN_ORDER,
	P07_DEVELOPMENT_PROVIDER_IDENTITY,
	P07_EXECUTOR,
	P07_MANDATORY_CONTROLS,
	P07_MODEL_REVISION_OBSERVATION,
	P07_OPTIONAL_SKILL_ID,
	P07_POLICY_VERSION,
	P07_PROFILE_IDS,
	P07_PROFILES,
	P07_TASK_IDS,
	P07_VERIFIER_ID,
	addP07TaskRunUsage,
	assertP07RunIsolation,
	createEmptyP07BlockUsage,
	evaluateP07BlockStart,
	evaluateP07BlockUsageCaps,
	evaluateP07RevisionContinuity,
	evaluateP07RevisionGate,
	evaluateP07TaskRunUsage,
	p07RunKey,
	sha256P07Canonical,
	sha256P07Text,
	type P07BlockUsageState,
	type P07PlannedRun,
	type P07ProfileId,
	type P07TaskId,
	type P07TaskRunUsage,
} from "./p07-policy.js";
import {
	P07_TASKS,
	applyP07ExternalModification,
	applyP07LateDefect,
	createP07IndependentVerifier,
	createP07TaskFixture,
	verifyP07TaskDetailed,
} from "./p07-tasks.js";
import {
	appendP07ShadowProposal,
	buildP07MarginalUtilityReport,
	buildP07ShadowProposal,
	buildP07UnobservedCounterfactualRecord,
	evaluateP07OfflinePairScenario,
	readP07ShadowProposals,
	verifyP07ShadowProposalIntegrity,
	type P07ShadowProposalRecord,
	type P07UtilityObservation,
} from "./p07-shadow.js";
import {
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	generateSupervisedProposals,
	runChronologicalOfflineReplay,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import {
	appendExternalVerificationReconciliation,
	createExternalVerificationReconciliationRecord,
	readExternalVerificationReconciliations,
} from "./prediction-circuit.js";
import { getExperimentalStorePath, getVerificationReconciliationStorePath } from "./stores.js";
import {
	buildP06PiInstrumentationFromAggregate,
	buildP06VerificationSummary,
	normalizeP06Verification,
	summarizeP06CacheAccounting,
	type P06ActivityAccounting,
	type P06CacheSummary,
	type P06CallTokenSample,
	type P06VerificationSummary,
} from "./p06-instrumentation.js";

export interface P07OfflineTurnResult {
	turnNumber: 1 | 2;
	sessionId: string | null;
	nativeSessionId: string | null;
	resumed: boolean;
	reusedSessionId: string | null;
	continuityOutcome: string | null;
	routeClass: string;
	selectedCandidateId: string | null;
	plannedBackpackFingerprint: string | null;
	deliveredCapabilityIds: string[];
	deliveredMatchesPlan: boolean | null;
	shadowId: string | null;
	shadowHashSha256: string | null;
	p07ProposalIds: string[];
	p07ProposalActions: string[];
	experienceId: string | null;
	predictionId: string | null;
	verification: P06VerificationSummary;
	externalReconciliationId: string | null;
	tokens: {
		inputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		outputTokens: number;
		reasoningTokens: number;
		grossTokens: number;
		newTokens: number;
	};
	skillObservation: P07StubObservation | null;
	skillLaunchExposure: PiSkillLaunchExposure | null;
}

export interface P07StubObservation {
	turn: number;
	taskId: P07TaskId;
	nativeSessionId: string;
	skillPresent: boolean;
	skillFilesCount: number;
	skillContentSha256: string | null;
	settingsSkillsCount: number | null;
	sessionDirEnvConfigured: boolean;
}

export interface P07LateDefectScenario {
	applied: boolean;
	syntheticOnly: true;
	initialVerifiedPass: boolean | null;
	lateRecheckPassed: boolean | null;
	lateDefectsCount: number | null;
	deviationId: string | null;
	discoveryTiming: string | null;
	originalExperienceUnchanged: boolean;
	appendOnly: boolean;
	notes: string[];
}

export interface P07OfflineRunResult {
	schemaVersion: 1;
	taskId: P07TaskId;
	profileId: P07ProfileId;
	runId: string;
	orderIndex: number;
	scenarioMode: "assistance_helps" | "assistance_hurts";
	mode: "offline_simulation";
	syntheticMetricsOnly: true;
	realEfficiencyEvidence: false;
	executorId: string;
	profileManifest: P07FrozenProfileManifest;
	effectiveManifest: P07EffectiveInterventionManifest;
	externalModification: { path: string; contentSha256: string; summary: string };
	turns: P07OfflineTurnResult[];
	verification: P06VerificationSummary;
	instrumentation: {
		activity: P06ActivityAccounting;
		cache: P06CacheSummary;
	};
	p07ShadowProposals: P07ShadowProposalRecord[];
	quota: {
		simulatedOnly: true;
		fresh: boolean;
		source: string;
		controlPlaneMeasurementsObserved: number;
		latest5hPct: number | null;
		latestWeeklyPct: number | null;
	};
	usage: P07TaskRunUsage;
	budgetViolations: string[];
	checks: Record<string, boolean>;
	lateDefect: P07LateDefectScenario | null;
	notes: string[];
}

export interface P07OfflineReadinessResult {
	schemaVersion: 1;
	runId: "p07-a-offline-readiness";
	generatedAt: string;
	policyVersion: string;
	offlineReadinessPassed: boolean;
	offlineSimulation: true;
	experimentalGenerativeCalls: 0;
	syntheticMetricsOnly: true;
	realEfficiencyEvidence: false;
	readyForLiveAuthorization: false;
	liveExecutionBlocked: true;
	liveBlockedReasons: string[];
	policySnapshot: {
		policyVersion: string;
		runOrder: readonly P07PlannedRun[];
		executor: typeof P07_EXECUTOR;
		developmentProviderIdentity: typeof P07_DEVELOPMENT_PROVIDER_IDENTITY;
		profiles: typeof P07_PROFILES;
		conceptualLevels: typeof P07_A_POLICY.conceptualLevels;
		budget: typeof P07_A_BUDGET;
		revisionPolicy: typeof P07_A_POLICY.revisionPolicy;
		revisionObservation: typeof P07_MODEL_REVISION_OBSERVATION;
	};
	interventionManifests: {
		profileManifests: Readonly<Record<P07ProfileId, P07FrozenProfileManifest>>;
		materialDifference: ReturnType<typeof verifyP07MaterialDifference>;
		effectiveManifests: P07EffectiveInterventionManifest[];
		effectiveDifferences: Array<{
			taskId: P07TaskId;
			i0DeliveredCapabilityIds: string[];
			i1DeliveredCapabilityIds: string[];
			addedOptionalCapabilityIds: string[];
			material: boolean;
		}>;
	};
	reversion: {
		passed: boolean;
		mandatoryRemovalRejected: boolean;
		unauthorizedModificationRejected: boolean;
		armIsolationVerified: boolean;
		transition: Record<string, unknown> | null;
		restoration: Record<string, unknown> | null;
		beforeRestore: Record<string, unknown> | null;
		afterRestore: Record<string, unknown> | null;
		afterTransition: Record<string, unknown> | null;
		reasons: string[];
	};
	scenarios: {
		assistance_helps: ReturnType<typeof evaluateP07OfflinePairScenario>;
		assistance_hurts: ReturnType<typeof evaluateP07OfflinePairScenario>;
		insufficient_evidence: {
			passed: boolean;
			proposalCount: number;
			allFrozenBeforeExecution: boolean;
			allAbstainInsufficientEvidence: boolean;
			allIntegrityValid: boolean;
		};
		late_defect: P07LateDefectScenario;
		mandatory_capability_removal_rejected: { passed: boolean; reasons: string[] };
		model_revision_change: {
			passed: boolean;
			frozenPolicyUnknownBlocked: boolean;
			syntheticKnownMatchAllowed: boolean;
			syntheticMismatchBlocked: boolean;
			syntheticTurnChangeBlocked: boolean;
			reasons: string[];
		};
		materially_identical_profiles_rejected: { passed: boolean; reasons: string[] };
	};
	chronologicalReplayAudit: {
		reusedExistingReplay: true;
		syntheticRecordsExcludedFromCausalReplay: boolean;
		totalChronologicalSteps: number;
		observedMatchedSteps: number;
		counterfactualSteps: number;
		abstainedSteps: number;
		predictorVsFixedRules?: ReturnType<typeof evaluatePredictorVsFixedRules>;
		note: string;
	};
	quota: {
		simulatedOnly: true;
		fresh: boolean;
		providerCapsPerBlock: typeof P07_A_BUDGET.providerCapsPerBlock;
		reserve5hPct: number;
		reserveWeeklyPct: number;
		additionalUsd: number;
		controlPlaneTransport: "control_plane_file_ipc";
	};
	blockUsage: P07BlockUsageState;
	budgetViolations: string[];
	runs: P07OfflineRunResult[];
	failures: string[];
	artifacts: {
		rootDir: string;
		artifactsDir: string;
		frozenPolicy: string;
		interventionManifests: string;
		reversionEvidence: string;
		readinessSummary: string;
		report: string;
	};
}

interface P07RunLayout {
	taskId: P07TaskId;
	profileId: P07ProfileId;
	workspaceDir: string;
	stateRootDir: string;
	homeDir: string;
	iduHome: string;
	engramDataDir: string;
}

function nowIso(): string {
	return new Date().toISOString();
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function simulatedCommandCodeQuota(): QuotaSnapshot {
	return {
		source: "cmdc",
		harness: "commandcode",
		billingModel: "plan",
		plan: null,
		meters: {
			plan: {
				id: "plan",
				label: "offline simulated CommandCode plan",
				windows: {
					"5h": {
						remainingPercent: 80,
						resetsAt: null,
						resetsInSeconds: null,
						windowSeconds: null,
					},
					week: {
						remainingPercent: 85,
						resetsAt: null,
						resetsInSeconds: null,
						windowSeconds: null,
					},
				},
			},
		},
		capturedAt: new Date().toISOString(),
		stale: false,
		unknownReason: null,
	};
}

export function buildP07SimulatedQuotaSnapshot(): QuotaSnapshot {
	return simulatedCommandCodeQuota();
}

export function buildP07RouteCandidate(params: {
	accountLabel: string;
	profileId: P07ProfileId;
}): RouteCandidate {
	const base = buildP051PiCommandCodeCandidate();
	return {
		...base,
		candidateId: `p07-${base.candidateId}`,
		label: `Pi 1.10.0 harness -> CommandCode DeepSeek V4.1 Flash (P07 ${params.profileId})`,
		model: P051_TARGET_MODEL,
		modelRevision: null,
		privacy: {
			...base.privacy,
			effectiveProvider: P07_EXECUTOR.provider,
			effectiveAccount: params.accountLabel,
			effectiveEndpoint: P07_EXECUTOR.endpoint,
			policyVerified: true,
			noFallbackToUnapproved: true,
		},
		activeControls: [...P07_MANDATORY_CONTROLS],
		optionalCapabilities: {
			...(base.optionalCapabilities ?? {}),
			skills:
				params.profileId === "I1" ? [...P07_PROFILES.I1.optionalCapabilityIds] : [],
		},
	};
}

class P07ScriptedTransportAdapter implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness: string;
	public readonly cliVersion: string;
	public readonly dryRunSafe = false;
	public readonly canApproveSecurity = false as const;
	private readonly real: RealStockExecutorAdapter;

	constructor(real: RealStockExecutorAdapter) {
		this.real = real;
		this.adapterId = `p07-scripted-transport:${real.adapterId}`;
		this.harness = real.harness;
		this.cliVersion = real.cliVersion;
	}

	public get auditLog() {
		return this.real.auditLog;
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		const res = await this.real.execute(plan);
		// Mark the scripted execution honestly as simulated so controller records
		// land in synthetic/experimental storage and never contaminate real evidence.
		return res.provenance === "real_stock_executor"
			? { ...res, provenance: "simulated_adapter" }
			: res;
	}
}

function writeP07StubScript(params: {
	stubPath: string;
	configPath: string;
	taskId: P07TaskId;
	scenario: "assistance_helps" | "assistance_hurts";
	nativeSessionId: string;
	invocationStatePath: string;
	observationDir: string;
}): void {
	mkdirSync(dirname(params.stubPath), { recursive: true });
	const tasksModuleUrl = new URL("./p07-tasks.js", import.meta.url).href;
	const config = {
		taskId: params.taskId,
		scenario: params.scenario,
		nativeSessionId: params.nativeSessionId,
		invocationStatePath: params.invocationStatePath,
		observationDir: params.observationDir,
	};
	writeJson(params.configPath, config);
	const script = [
		"import { createHash } from \"node:crypto\";",
		"import { existsSync, mkdirSync, readFileSync, writeFileSync } from \"node:fs\";",
		"import { join } from \"node:path\";",
		`import { applyP07TurnSolution } from ${JSON.stringify(tasksModuleUrl)};`,
		"const cfg = JSON.parse(readFileSync(process.argv[2], \"utf8\"));",
		"let turn = 1;",
		"if (existsSync(cfg.invocationStatePath)) {",
		"  turn = Number(readFileSync(cfg.invocationStatePath, \"utf8\").trim()) + 1;",
		"}",
		"writeFileSync(cfg.invocationStatePath, String(turn), \"utf8\");",
		"if (turn !== 1 && turn !== 2) process.exit(3);",
		"const agentDir = process.env.PI_CODING_AGENT_DIR || \"\";",
		"const skillPath = agentDir ? join(agentDir, \"skills\", \"p07-checked-workflow\", \"SKILL.md\") : \"\";",
		"const skillPresent = Boolean(skillPath && existsSync(skillPath));",
		"const defect = cfg.scenario === \"assistance_helps\" ? !skillPresent : cfg.scenario === \"assistance_hurts\" ? skillPresent : false;",
		"if (turn === 1) applyP07TurnSolution(cfg.taskId, process.cwd(), 1, { defective: false });",
		"else applyP07TurnSolution(cfg.taskId, process.cwd(), 2, { defective: defect });",
		"let skillContentSha256 = null;",
		"if (skillPresent) skillContentSha256 = createHash(\"sha256\").update(readFileSync(skillPath)).digest(\"hex\");",
		"let settingsSkillsCount = null;",
		"const settingsPath = agentDir ? join(agentDir, \"settings.json\") : \"\";",
		"if (settingsPath && existsSync(settingsPath)) {",
		"  try {",
		"    const settings = JSON.parse(readFileSync(settingsPath, \"utf8\"));",
		"    if (Array.isArray(settings.skills)) settingsSkillsCount = settings.skills.length;",
		"  } catch {}",
		"}",
		"mkdirSync(cfg.observationDir, { recursive: true });",
		"writeFileSync(join(cfg.observationDir, `observation-${turn}.json`), JSON.stringify({",
		"  turn, taskId: cfg.taskId, nativeSessionId: cfg.nativeSessionId,",
		"  skillPresent, skillFilesCount: skillPresent ? 1 : 0, skillContentSha256, settingsSkillsCount,",
		"  sessionDirEnvConfigured: Boolean(process.env.PI_CODING_AGENT_SESSION_DIR),",
		"}), \"utf8\");",
		"console.log(JSON.stringify({ type: \"session\", version: 3, id: cfg.nativeSessionId, cwd: process.cwd() }));",
		"const usage = turn === 1",
		"  ? { input: 900, output: 120, cacheRead: 0, cacheWrite: 200 }",
		"  : { input: 1100, output: 140, cacheRead: 700, cacheWrite: 120 };",
		"console.log(JSON.stringify({ type: \"turn_end\", message: { role: \"assistant\", provider: \"commandcode\", model: \"deepseek/deepseek-v4.1-flash\", usage } }));",
		"",
	].join("\n");
	writeFileSync(params.stubPath, script, "utf8");
}

function readStubObservation(observationDir: string, turn: number): P07StubObservation | null {
	const path = join(observationDir, `observation-${turn}.json`);
	if (!existsSync(path)) return null;
	try {
		return JSON.parse(readFileSync(path, "utf8")) as P07StubObservation;
	} catch {
		return null;
	}
}

function verifierEvidenceDigest(): string {
	return sha256P07Text(`${P07_VERIFIER_ID}:p07-offline-verifier-v1`);
}

export function buildP07TurnInstrumentation(turns: Array<ExperienceRecord["consumption"]["tokens"]>): {
	calls: P06CallTokenSample[];
	activity: P06ActivityAccounting;
	cache: P06CacheSummary;
	totals: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; outputTokens: number; reasoningTokens: number; grossTokens: number; newTokens: number };
} {
	const calls: P06CallTokenSample[] = [];
	const totals = {
		inputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		outputTokens: 0,
		reasoningTokens: 0,
		grossTokens: 0,
		newTokens: 0,
	};
	for (let i = 0; i < turns.length; i++) {
		const t = turns[i];
		const inputTokens = t?.inputTokens ?? 0;
		const cachedInputTokens = t?.cacheReadTokens ?? 0;
		const cacheWriteInputTokens = t?.cacheWriteTokens ?? 0;
		const outputTokens = t?.outputTokens ?? 0;
		const reasoningTokens = t?.reasoningTokens ?? 0;
		totals.inputTokens += inputTokens;
		totals.cacheReadTokens += cachedInputTokens;
		totals.cacheWriteTokens += cacheWriteInputTokens;
		totals.outputTokens += outputTokens;
		totals.reasoningTokens += reasoningTokens;
		const callIndex = i + 1;
		calls.push({
			callIndex,
			phase: i === 0 ? "initialization" : "continuity",
			inputTokens,
			cachedInputTokens,
			uncachedInputTokens: inputTokens,
			cacheWriteInputTokens,
			outputTokens,
			reasoningTokens,
			cacheReuseRatio:
				inputTokens + cachedInputTokens > 0
					? Math.round((cachedInputTokens / (inputTokens + cachedInputTokens)) * 10000) / 10000
					: null,
		});
	}
	const cache = summarizeP06CacheAccounting(calls, "pi_additive", {
		reasoningMode: "unknown",
		perCallCertainty: "aggregate_only",
		notes: [
			"P07 offline scripted transport: one synthetic aggregate per turn; synthetic metrics are not real efficiency evidence.",
			"Initialization (turn 1) and continuity (turn 2) are separated; cache semantics remain Pi additive.",
		],
	});
	totals.grossTokens = cache.totals.grossTokens;
	totals.newTokens = cache.totals.newTokens;
	const aggregate = buildP06PiInstrumentationFromAggregate({
		tokens: {
			inputTokens: totals.inputTokens,
			cacheReadTokens: totals.cacheReadTokens,
			cacheWriteTokens: totals.cacheWriteTokens,
			outputTokens: totals.outputTokens,
			reasoningTokens: totals.reasoningTokens,
		},
		streamTurnEvents: calls.length,
		toolCallsObserved: null,
		notes: ["P07 offline scripted transport: metrics synthetic only."],
	});
	return { calls, activity: aggregate.activity, cache, totals };
}

async function runP07OfflineTaskRun(params: {
	layout: P07RunLayout;
	projectId: string;
	candidate: RouteCandidate;
	scenarioMode: "assistance_helps" | "assistance_hurts";
	rootDir: string;
}): Promise<{ result: P07OfflineRunResult; blockUsageSnapshot: P07BlockUsageState; quotaSnapshot: QuotaSnapshot }> {
	const { layout, projectId, candidate, scenarioMode } = params;
	const taskId = layout.taskId;
	const profileId = layout.profileId;
	const definition = P07_TASKS[taskId];
	const manifest = P07_FROZEN_PROFILE_MANIFESTS[profileId];
	const runId = `p07-offline-${taskId}-${profileId}`;
	const runDir = join(layout.stateRootDir, "run-control");
	mkdirSync(runDir, { recursive: true });
	mkdirSync(layout.workspaceDir, { recursive: true });
	mkdirSync(layout.homeDir, { recursive: true });
	mkdirSync(layout.iduHome, { recursive: true });
	mkdirSync(layout.engramDataDir, { recursive: true });
	createP07TaskFixture(taskId, layout.workspaceDir);

	const controlDir = join(runDir, "control");
	mkdirSync(controlDir, { recursive: true });
	const { catalog, skillSourcePath } = buildP07CatalogForRun({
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

	const accountLabel = "p07-offline-commandcode-simulated";
	const nativeSessionId = randomUUID();
	const stubPath = join(controlDir, "pi-scripted-stub.mjs");
	const stubConfigPath = join(controlDir, "pi-scripted-config.json");
	const invocationStatePath = join(controlDir, "invocation-state.txt");
	const observationDir = join(controlDir, "observations");
	writeP07StubScript({
		stubPath,
		configPath: stubConfigPath,
		taskId,
		scenario: scenarioMode,
		nativeSessionId,
		invocationStatePath,
		observationDir,
	});

	// Simulated quota control plane (file IPC, fresh timestamp per response; zero network probes).
	const quotaDir = join(runDir, "quota-control-plane");
	const quotaResponder = createExternalControlPlaneQuotaResponder({
		dir: quotaDir,
		experimentRunId: runId,
		accounts: { commandcode: accountLabel },
		sources: { commandcode: async () => simulatedCommandCodeQuota() },
		homeDir: layout.homeDir,
		pollIntervalMs: 5,
	});
	const stopQuotaResponder = quotaResponder.start();
	const quotaReader = createControlPlaneQuotaSnapshotReader({
		dir: quotaDir,
		experimentRunId: runId,
		executorHarness: "pi",
		quotaHarness: "commandcode",
		account: accountLabel,
		pollIntervalMs: 5,
		timeoutMs: 10_000,
	});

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
	const realAdapter = new RealStockExecutorAdapter({
		adapterId: "real-stock:pi:p07-offline",
		harness: "pi",
		cliVersion: P07_EXECUTOR.cliVersion,
		workspacePath: layout.workspaceDir,
		budgetLedgerPath: join(runDir, "ledgers", "pi-budget.json"),
		homeDir: layout.homeDir,
		iduHome: layout.iduHome,
		dataClass: "D0",
		isolatePiAgentDir: true,
		piExposeCompiledBackpackSkills: true,
		piTools: ["read", "edit", "write", "bash"],
		piAgentProviderConfig: getP051PiProviderConfig("COMMANDCODE_API_KEY"),
		ephemeralEnvProvider: () => ({
			COMMANDCODE_API_KEY: "p07-offline-simulated-not-a-secret",
			ENGRAM_DATA_DIR: layout.engramDataDir,
			ENGRAM_PROJECT: projectId,
		}),
		stripForeignProviderApiKeys: true,
		quotaKnown: true,
		quotaReader,
		modelAttestation: {
			harness: "pi",
			provider: P07_EXECUTOR.provider,
			model: P07_EXECUTOR.requestedModel,
			endpoint: P07_EXECUTOR.endpoint,
			account: accountLabel,
			billingKind: "subscription",
			tariffVerifiedAt: nowIso(),
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: "p07-a-offline-readiness-simulated",
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		preventiveLimits,
		reactiveLimits,
		expectedQuotaHarness: "commandcode",
		testCommandOverride: {
			command: process.execPath,
			args: [stubPath, stubConfigPath],
		},
	});
	const transportAdapter = new P07ScriptedTransportAdapter(realAdapter);

	const authorityPolicy = {
		...DEFAULT_ADVISOR_POLICY,
		policyVersion: P07_POLICY_VERSION,
		requireZdrForPrivate: false,
		mandatoryControls: [...P07_MANDATORY_CONTROLS],
		allowUnobservedCandidates: true,
	};
	const authority = createDefaultControlPlaneAuthority({
		projectId,
		floorDataClass: "D0",
		maxAllowedIntent: "write",
		policy: authorityPolicy,
		autoEscalateDataFloorFromQuery: false,
	});
	const proposalFilePath = join(layout.stateRootDir, "experimental", "p07-shadow-proposals.jsonl");
	let proposalHookCount = 0;
	const controller = new PodaController({
		conversationId: runId,
		projectId,
		workspacePath: layout.workspaceDir,
		stateRootDir: layout.stateRootDir,
		experimentRunId: runId,
		controllerCommitRef: "p07-a-offline-readiness",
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
				const proposal = buildP07ShadowProposal({
					taskId,
					taskFamily: taskId,
					profileId,
					profileManifestFingerprintSha256: manifest.manifestFingerprintSha256,
					modelRevision: P07_A_POLICY.revisionPolicy.effectiveRevision,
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
		executors: { pi: transportAdapter },
	});
	const turnResults: PodaConversationTurn[] = [];
	const turnExternalVerifications: Array<ReturnType<typeof verifyP07TaskDetailed>> = [];
	const turnObservations: Array<P07StubObservation | null> = [];
	const turnSkillExposures: Array<PiSkillLaunchExposure | null> = [];
	const turnSessionIds: Array<string | null> = [];
	const turnNativeSessionIds: Array<string | null> = [];
	const turnReconciliationIds: Array<string | null> = [];
	const runStartedMs = Date.now();
	let externalModification = {
		path: definition.externalModificationPath,
		contentSha256: "",
		summary: definition.externalModificationSummary,
	};
	let latestQuota: QuotaSnapshot | null = null;
	try {
		for (const turnNumber of [1, 2] as const) {
			const prompt = definition.turnPrompts[turnNumber - 1];
			const turn = await controller.handleTurn({
				taskId,
				taskFamily: taskId,
				modalityHint: profileId === "I0" ? "p07_I0_stock" : "p07_I1_selective_backpack",
				prompt,
				taskClass: "small_edit",
				requiresWrite: true,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: [candidate],
				preferredModalities: P07_PROFILES[profileId].preferredModalities,
			});
			turnResults.push(turn);
			const external = verifyP07TaskDetailed(taskId, layout.workspaceDir);
			turnExternalVerifications.push(external);
			const observation = readStubObservation(observationDir, turnNumber);
			turnObservations.push(observation);
			const lastAudit = transportAdapter.auditLog[transportAdapter.auditLog.length - 1] ?? null;
			turnSkillExposures.push(lastAudit?.piSkillExposure ?? null);
			const opState = controller.getOperationalState();
			const activeSessionId = opState?.activeSessionId ?? null;
			turnSessionIds.push(activeSessionId);
			const activeSession = activeSessionId ? opState.sessions[activeSessionId] ?? null : null;
			turnNativeSessionIds.push(activeSession?.nativeSessionId ?? null);

			const internalExec = normalizeP06Verification(turn.verification, {
				source: "controller_verifier",
				verifierId: P07_VERIFIER_ID,
				usesModelInference: false,
			});
			const externalExec = normalizeP06Verification(external, {
				source: "external_runner_verifier",
				verifierId: P07_VERIFIER_ID,
				executed: true,
				usesModelInference: false,
			});
			const summary = buildP06VerificationSummary([internalExec, externalExec], {
				verifierId: P07_VERIFIER_ID,
				evidenceRefs: external.evidenceRefs,
				notes: external.notes,
			});
			void summary;
			let reconciliationId: string | null = null;
			if (turn.experienceId) {
				const verifierDigest = verifierEvidenceDigest();
				const reconciliation = createExternalVerificationReconciliationRecord({
					availableAt: nowIso(),
					linkedExperienceId: turn.experienceId,
					experimentRunId: runId,
					unitId: `${runId}:turn-${turnNumber}`,
					commitRef: null,
					corpusId: "p07-a-offline-readiness",
					verifierId: P07_VERIFIER_ID,
					verifierSha256Before: verifierDigest,
					verifierSha256After: verifierDigest,
					verifierTampered: false,
					provenance: "offline_external_runner_verifier",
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
				reconciliationId = reconciliation.reconciliationId;
			}
			turnReconciliationIds.push(reconciliationId);

			if (turnNumber === 1) {
				externalModification = applyP07ExternalModification(taskId, layout.workspaceDir);
			}
		}
	} finally {
		stopQuotaResponder();
	}
	const elapsedMs = Date.now() - runStartedMs;
	// The control plane reader stores the last measurement in its audit log via responder.
	const quotaAudit = quotaResponder.auditLog;
	if (quotaAudit.length > 0) {
		latestQuota = quotaAudit[quotaAudit.length - 1].snapshot;
	}

	const experimentalPath = getExperimentalStorePath(layout.stateRootDir);
	const experiences = readExperienceRecords(experimentalPath);
	const history = controller.getConversationHistory().records;
	void history;

	const proposalsRead = readP07ShadowProposals(proposalFilePath);
	const turnResultsOut: P07OfflineTurnResult[] = [];
	const turnTokens: Array<ExperienceRecord["consumption"]["tokens"]> = [];
	for (let idx = 0; idx < turnResults.length; idx++) {
		const turnNumber = (idx + 1) as 1 | 2;
		const turn = turnResults[idx];
		const exp = experiences.find((e) => e.experienceId === turn.experienceId) ?? null;
		const controlExec = normalizeP06Verification(turn.verification, {
			source: "controller_verifier",
			verifierId: P07_VERIFIER_ID,
			usesModelInference: false,
		});
		const ext = turnExternalVerifications[idx];
		const extExec = normalizeP06Verification(ext, {
			source: "external_runner_verifier",
			verifierId: P07_VERIFIER_ID,
			executed: true,
			usesModelInference: false,
		});
		const verificationSummary = buildP06VerificationSummary([controlExec, extExec], {
			verifierId: P07_VERIFIER_ID,
			evidenceRefs: ext.evidenceRefs,
			notes: ext.notes,
		});
		const tokens = exp?.consumption.tokens ?? null;
		turnTokens.push(tokens);
		const stringsForShadow = proposalsRead.records.filter(
			(p) => p.evidence.sourceShadowRecordId === turn.shadowRecommendation?.shadowId,
		);
		turnResultsOut.push({
			turnNumber,
			sessionId: turnSessionIds[idx] ?? null,
			nativeSessionId: turnNativeSessionIds[idx] ?? null,
			resumed: idx === 1,
			reusedSessionId: turn.route.reusedSessionId ?? null,
			continuityOutcome: turn.route.sessionContinuityOutcome ?? null,
			routeClass: turn.route.recommendedRoute,
			selectedCandidateId: turn.route.selectedCandidateId ?? null,
			plannedBackpackFingerprint: turn.plannedBackpack?.backpackFingerprint ?? null,
			deliveredCapabilityIds: turn.deliveredBackpack?.deliveredCapabilityIds ?? [],
			deliveredMatchesPlan: turn.deliveredBackpack?.deliveredMatchesPlan ?? null,
			shadowId: turn.shadowRecommendation?.shadowId ?? null,
			shadowHashSha256: turn.shadowRecommendation?.recordHashSha256 ?? null,
			p07ProposalIds: stringsForShadow.map((p) => p.proposalId),
			p07ProposalActions: stringsForShadow.map((p) => p.action),
			experienceId: turn.experienceId ?? null,
			predictionId: turn.predictionId ?? null,
			verification: verificationSummary,
			externalReconciliationId: turnReconciliationIds[idx] ?? null,
			tokens: {
				inputTokens: tokens?.inputTokens ?? 0,
				cacheReadTokens: tokens?.cacheReadTokens ?? 0,
				cacheWriteTokens: tokens?.cacheWriteTokens ?? 0,
				outputTokens: tokens?.outputTokens ?? 0,
				reasoningTokens: tokens?.reasoningTokens ?? 0,
				grossTokens: tokens?.grossTokens ?? 0,
				newTokens: tokens?.newTokens ?? 0,
			},
			skillObservation: turnObservations[idx] ?? null,
			skillLaunchExposure: turnSkillExposures[idx] ?? null,
		});
	}
	const instrumentation = buildP07TurnInstrumentation(turnTokens);
	const finalTurn = turnResults[turnResults.length - 1];
	const finalPlan = finalTurn?.plannedBackpack ?? null;
	const finalDelivered = finalTurn?.deliveredBackpack ?? null;
	let effectiveManifestResult: ReturnType<typeof buildP07EffectiveInterventionManifest> | null = null;
	if (finalPlan) {
		effectiveManifestResult = buildP07EffectiveInterventionManifest({
			taskId,
			manifest,
			plan: finalPlan,
			delivered: finalDelivered ?? null,
			catalog,
		});
	}
	const effectiveManifest =
		effectiveManifestResult?.manifest ??
		buildP07EffectiveInterventionManifest({
			taskId,
			manifest,
			plan: preliminaryPlan,
			delivered: null,
			catalog,
		}).manifest;

	const generativeProcesses = turnResults.reduce(
		(sum, t) => sum + (t.inferenceTelemetry.agentProcessesStarted ?? 0),
		0,
	);
	const nativeActivityEvents = turnResults.reduce(
		(sum, t) => sum + (t.inferenceTelemetry.streamStepEventsObserved ?? 0),
		0,
	);
	const additionalUsd = experiences.reduce(
		(sum, e) => sum + (e.consumption.additionalMonetarySpendUsd ?? 0),
		0,
	);
	const usage: P07TaskRunUsage = {
		taskId,
		profileId,
		turns: turnResultsOut.length,
		generativeProcesses,
		grossTokens: instrumentation.totals.grossTokens,
		newTokens: instrumentation.totals.newTokens,
		wallClockMs: elapsedMs,
		nativeActivityEvents,
		additionalUsd,
	};
	const budgetViolations = evaluateP07TaskRunUsage(usage);

	const expectedTurn1Pass = true;
	const expectedTurn2Pass = taskId === "p07-task-a" ? profileId === "I1" : profileId === "I0";
	const finalVerification = buildP06VerificationSummary(
		[
			normalizeP06Verification(turnResults[1].verification, {
				source: "controller_verifier",
				verifierId: P07_VERIFIER_ID,
				usesModelInference: false,
			}),
			normalizeP06Verification(turnExternalVerifications[1], {
				source: "external_runner_verifier",
				verifierId: P07_VERIFIER_ID,
				executed: true,
				usesModelInference: false,
			}),
		],
		{
			verifierId: P07_VERIFIER_ID,
			evidenceRefs: turnExternalVerifications[1].evidenceRefs,
			notes: turnExternalVerifications[1].notes,
		},
	);
	const reconciliationRead = readExternalVerificationReconciliations(
		getVerificationReconciliationStorePath(layout.stateRootDir),
	);
	const preExecProposalCheck = proposalsRead.records.every(
		(p) =>
			p.frozenBeforeExecution === true &&
			p.shadowOnlyZeroExecutionAuthority === true &&
			p.autoApplyForbidden === true &&
			p.preservesMandatoryControls === true &&
			verifyP07ShadowProposalIntegrity(p),
	);
	const reconciliationIdsPresent = turnResultsOut.every(
		(t) => t.externalReconciliationId && reconciliationRead.records.some((r) => r.reconciliationId === t.externalReconciliationId),
	);
	const turn1Obs = turnResultsOut[0]?.skillObservation ?? null;
	const turn2Obs = turnResultsOut[1]?.skillObservation ?? null;
	const expectedSkillPresent = profileId === "I1";
	const skillDeliveryMatches = Boolean(
		turn1Obs &&
			turn2Obs &&
			turn1Obs.skillPresent === expectedSkillPresent &&
			turn2Obs.skillPresent === expectedSkillPresent &&
			(expectedSkillPresent
				? turn2Obs.skillContentSha256 === P07_ASSISTANCE_SKILL_SHA256 &&
					turn2Obs.settingsSkillsCount === 1
				: turn2Obs.skillFilesCount === 0 &&
					turn2Obs.skillContentSha256 === null &&
					(turn2Obs.settingsSkillsCount === null || turn2Obs.settingsSkillsCount === 0)),
	);
	const skillLaunchExposureMatchesProfile = turnResultsOut.every((t) => {
		const exp = t.skillLaunchExposure;
		if (!exp) return false;
		if (!exp.noSkillsFlagPresent || !exp.autoDiscoveryDisabled) return false;
		if (profileId === "I1") {
			return (
				exp.source === "compiled_backpack" &&
				exp.explicitSkillFiles.length === 1 &&
				exp.materializedSkillHashes.length === 1 &&
				exp.materializedSkillHashes[0].name === "p07-checked-workflow" &&
				exp.materializedSkillHashes[0].sha256 === P07_ASSISTANCE_SKILL_SHA256
			);
		}
		return (
			exp.source === "none" &&
			exp.explicitSkillFiles.length === 0 &&
			exp.materializedSkillHashes.length === 0
		);
	});
	const sessionPersistent =
		turnResultsOut.length === 2 &&
		Boolean(turnResultsOut[0].sessionId) &&
		turnResultsOut[0].sessionId === turnResultsOut[1].sessionId &&
		turnResultsOut[0].nativeSessionId === nativeSessionId &&
		turnResultsOut[1].nativeSessionId === nativeSessionId &&
		turnResultsOut[1].resumed === true &&
		turnResultsOut[1].reusedSessionId === turnResultsOut[1].sessionId &&
		turnResultsOut[1].continuityOutcome === "compatible_reuse";

	const checks: Record<string, boolean> = {
		preliminaryPlanMatchesFrozenManifest: preliminaryPlanCheck.matches,
		effectiveManifestValid: Boolean(effectiveManifestResult?.valid),
		finalPlanMatchesFrozenManifest: finalPlan
			? verifyP07PlanAgainstProfileManifest({ plan: finalPlan, manifest, catalog }).matches
			: false,
		bothTurnsExecuted: turnResultsOut.length === 2,
		routeR1BothTurns: turnResultsOut.every((t) => t.routeClass === "R1_SINGLE_EXECUTOR"),
		candidateSelectedBothTurns: turnResultsOut.every((t) => t.selectedCandidateId === candidate.candidateId),
		executionMarkedSimulated: turnResults.every((t) => t.executionProvenance === "simulated_adapter"),
		controllerVerifierExecutedBothTurns: turnResultsOut.every((t, idx) =>
			t.verification.executions.some(
				(e) =>
					e.source === "controller_verifier" &&
					e.executed === true &&
					e.usesModelInference === false &&
					e.verdict ===
						(idx === 0
							? "PASS"
							: expectedTurn2Pass
								? "PASS"
								: "FAIL"),
			),
		),
		externalVerifierExecutedBothTurns: turnResultsOut.every(
			(t) => t.verification.executions.some((e) => e.source === "external_runner_verifier" && e.executed === true && e.usesModelInference === false),
		),
		externalReconciliationRecorded: reconciliationIdsPresent,
		turn1VerificationPassed: turnResultsOut[0]?.verification.verdict === "PASS",
		turn2VerificationMatchesExpectedSyntheticOutcome: finalVerification.verdict === (expectedTurn2Pass ? "PASS" : "FAIL"),
		sessionPersistentAcrossTurns: sessionPersistent,
		skillDeliveryMatchesProfile: skillDeliveryMatches,
		skillLaunchArgsExposeOnlySelectedSkill: skillLaunchExposureMatchesProfile,
		shadowProposalFrozenBeforeExecution: proposalHookCount === 2 && proposalsRead.records.length === 2 && preExecProposalCheck,
		shadowProposalIntegrityValid: proposalsRead.records.every((p) => verifyP07ShadowProposalIntegrity(p)),
		shadowProposalsAreAbstainInsufficientEvidence: proposalsRead.records.every(
			(p) => p.action === "abstain_insufficient_evidence",
		),
		externalModificationAppliedBetweenTurns: Boolean(
			existsSync(join(layout.workspaceDir, externalModification.path)) &&
				externalModification.contentSha256.length === 64,
		),
		instrumentationCacheFirstAndContinuitySeparated: Boolean(
			instrumentation.cache.firstCall &&
				instrumentation.cache.subsequentCalls.calls === 1 &&
				instrumentation.cache.phases.initialization.calls === 1 &&
				instrumentation.cache.phases.continuity.calls === 1 &&
				instrumentation.activity.nativeTurnEvents === 2 &&
				instrumentation.activity.modelCallsObserved === null,
		),
		quotaControlPlaneObservedFreshMeasurement: quotaAudit.length > 0 && latestQuota?.stale === false,
		budgetWithinCaps: budgetViolations.length === 0,
	};
	if (taskId === "p07-task-a" && profileId === "I1") {
		checks.lateDefectSyntheticHandled = true; // updated below after scenario is computed
	}

	let lateDefect: P07LateDefectScenario | null = null;
	if (taskId === "p07-task-a" && profileId === "I1") {
		const finalTurnRecord = turnResults[1];
		const predictionId = finalTurnRecord?.predictionId ?? null;
		const experienceId = finalTurnRecord?.experienceId ?? null;
		const beforeExp = experienceId
			? readExperienceRecords(experimentalPath).find((e) => e.experienceId === experienceId) ?? null
			: null;
		const beforeHash = beforeExp ? sha256P07Canonical(beforeExp) : null;
		applyP07LateDefect(taskId, layout.workspaceDir);
		const lateExternal = verifyP07TaskDetailed(taskId, layout.workspaceDir);
		let deviationId: string | null = null;
		let discoveryTiming: string | null = null;
		if (predictionId && experienceId) {
			const deviation = controller.recordDelayedDefect({
				predictionId,
				experienceId,
				taskId,
				defectsDiscovered: lateExternal.defectsCount,
				defectSummary: "Synthetic late external edit broke turn-2 fixture integration after initial pass.",
				notes: ["Offline synthetic late-defect scenario; original prediction/experience remain immutable."],
			});
			deviationId = deviation.deviationId;
			discoveryTiming = deviation.discoveryTiming;
			const readBack = controller
				.readPredictionDeviations()
				.records.find((d) => d.deviationId === deviation.deviationId);
			if (!readBack) discoveryTiming = null;
		}
		const afterExp = experienceId
			? readExperienceRecords(experimentalPath).find((e) => e.experienceId === experienceId) ?? null
			: null;
		const afterHash = afterExp ? sha256P07Canonical(afterExp) : null;
		lateDefect = {
			applied: true,
			syntheticOnly: true,
			initialVerifiedPass: finalVerification.passed,
			lateRecheckPassed: lateExternal.passed,
			lateDefectsCount: lateExternal.defectsCount,
			deviationId,
			discoveryTiming,
			originalExperienceUnchanged: beforeHash !== null && afterHash !== null && beforeHash === afterHash,
			appendOnly: Boolean(deviationId && discoveryTiming === "post_completion_delayed"),
			notes: [
				"Synthetic offline late defect introduced after an initial passing hidden verifier run.",
				"Recorded as append-only post_completion_delayed deviation; original experience not mutated.",
			],
		};
		checks.lateDefectSyntheticHandled =
			lateDefect.lateRecheckPassed === false &&
			lateDefect.appendOnly &&
			lateDefect.originalExperienceUnchanged;
	}

	const quotaFresh = Boolean(
		latestQuota &&
			latestQuota.stale === false &&
			latestQuota.unknownReason === null &&
			latestQuota.harness === "commandcode",
	);
	const ret: P07OfflineRunResult = {
		schemaVersion: 1,
		taskId,
		profileId,
		runId,
		orderIndex: P07_A_RUN_ORDER.find((r) => r.taskId === taskId && r.profileId === profileId)?.order ?? 0,
		scenarioMode,
		mode: "offline_simulation",
		syntheticMetricsOnly: true,
		realEfficiencyEvidence: false,
		executorId: P07_EXECUTOR.executorId,
		profileManifest: manifest,
		effectiveManifest,
		externalModification,
		turns: turnResultsOut,
		verification: finalVerification,
		instrumentation: {
			activity: instrumentation.activity,
			cache: instrumentation.cache,
		},
		p07ShadowProposals: proposalsRead.records,
		quota: {
			simulatedOnly: true,
			fresh: quotaFresh,
			source: "control_plane_file_ipc_simulated_commandcode",
			controlPlaneMeasurementsObserved: quotaAudit.length,
			latest5hPct: latestQuota?.meters.plan?.windows["5h"]?.remainingPercent ?? null,
			latestWeeklyPct: latestQuota?.meters.plan?.windows.week?.remainingPercent ?? null,
		},
		usage,
		budgetViolations,
		checks,
		lateDefect,
		notes: [
			"Offline simulated transport through real PODA controller, real Pi adapter/capsule/ledger/quota pipeline and independent deterministic verifier; zero generative model calls.",
			"Synthetic scripted outcomes deliberately cover assistance-helps (task A) and assistance-hurts (task B); metrics are not real efficiency evidence.",
			`Catalog skill source for this run: ${skillSourcePath.split(/[\\\\/]/).slice(-2).join("/")} (capsule materialization recorded by stub observation).`,
		],
	};
	return {
		result: ret,
		blockUsageSnapshot: createEmptyP07BlockUsage(),
		quotaSnapshot: latestQuota ?? simulatedCommandCodeQuota(),
	};
}

function utilityObservationFromRun(run: P07OfflineRunResult): P07UtilityObservation {
	return {
		taskId: run.taskId,
		profileId: run.profileId,
		verifiedPass: run.verification.passed,
		defectsCount: run.verification.defectsCount,
		newTokens: run.usage.newTokens,
		cachedTokens: run.instrumentation.cache.totals.cachedInputTokens,
		grossTokens: run.usage.grossTokens,
		wallClockMs: run.usage.wallClockMs,
		quotaShortPp: 0,
		quotaWeeklyPp: 0,
		delegationCount: 0,
		handoffCount: 0,
		verificationExecutions: run.turns.reduce((sum, t) => sum + t.verification.executionsCount, 0),
		reworkAttempts: 0,
		lateDefectsCount: run.lateDefect?.appendOnly ? 1 : 0,
		lateDefectNotes: run.lateDefect?.notes ?? [],
	};
}

async function runP07ReversionAndAblationValidation(params: {
	rootDir: string;
}): Promise<P07OfflineReadinessResult["reversion"]> {
	const reasons: string[] = [];
	const baseDir = join(params.rootDir, "reversion");
	rmSync(baseDir, { recursive: true, force: true });
	mkdirSync(baseDir, { recursive: true });
	const ledgerPath = join(baseDir, "arm-i1");
	const otherArmPath = join(baseDir, "arm-i0-isolated");
	const ledger = new P07ArmManifestLedger(ledgerPath, "p07-arm-I1");
	const otherLedger = new P07ArmManifestLedger(otherArmPath, "p07-arm-I0");
	const i1 = P07_FROZEN_PROFILE_MANIFESTS.I1;
	const i0 = P07_FROZEN_PROFILE_MANIFESTS.I0;

	const initialI1 = ledger.installInitial(i1, "p07-reversion-initial-i1");
	const initialOther = otherLedger.installInitial(i0, "p07-reversion-isolated-i0");
	if (!initialI1.applied) reasons.push(...initialI1.reasons);
	if (!initialOther.applied) reasons.push(...initialOther.reasons);

	const inspectBeforeRoot = join(baseDir, "inspect-before");
	const beforeInspect = await compileP07InspectionCapsule({
		taskId: "p07-task-a",
		profileId: "I1",
		manifest: i1,
		workRoot: inspectBeforeRoot,
	});
	const beforeVerification = beforeInspect.verification;
	beforeInspect.cleanup();
	if (!beforeVerification.matches) reasons.push(...beforeVerification.reasons.map((r) => `before: ${r}`));

	const transition = ledger.transitionTo(i0, {
		authorizationRef: "p07-controlled-remove-optional-skill",
		authorizedAdds: [],
		authorizedRemoves: [P07_OPTIONAL_SKILL_ID],
	});
	if (!transition.applied) reasons.push(...transition.reasons.map((r) => `transition: ${r}`));

	const inspectAfterTransitionRoot = join(baseDir, "inspect-after-transition");
	const afterTransitionInspect = await compileP07InspectionCapsule({
		taskId: "p07-task-a",
		profileId: "I0",
		manifest: i0,
		workRoot: inspectAfterTransitionRoot,
	});
	const afterTransitionVerification = afterTransitionInspect.verification;
	afterTransitionInspect.cleanup();
	if (!afterTransitionVerification.matches) {
		reasons.push(...afterTransitionVerification.reasons.map((r) => `after_transition: ${r}`));
	}
	if (afterTransitionInspect.verification.deliveredOptionalCapabilityIds.length > 0) {
		reasons.push("optional capability residual present after transition to I0");
	}
	if (afterTransitionInspect.verification.materializedSkillFiles.length > 0) {
		reasons.push("materialized skill residual present after transition to I0");
	}
	const stateAfterTransition = ledger.readState();
	if (stateAfterTransition.corrupted || stateAfterTransition.state?.active.profileId !== "I0") {
		reasons.push("active manifest after transition is not I0");
	}

	const restore = ledger.restorePrevious({ authorizationRef: "p07-restore-previous-i1" });
	if (!restore.applied) reasons.push(...restore.reasons.map((r) => `restore: ${r}`));
	const stateAfterRestore = ledger.readState();
	if (
		stateAfterRestore.corrupted ||
		stateAfterRestore.state?.active.manifestFingerprintSha256 !== i1.manifestFingerprintSha256
	) {
		reasons.push("restored active manifest does not match original I1 fingerprint");
	}
	const inspectAfterRestoreRoot = join(baseDir, "inspect-after-restore");
	const afterRestoreInspect = await compileP07InspectionCapsule({
		taskId: "p07-task-a",
		profileId: "I1",
		manifest: i1,
		workRoot: inspectAfterRestoreRoot,
	});
	const afterRestoreVerification = afterRestoreInspect.verification;
	afterRestoreInspect.cleanup();
	if (!afterRestoreVerification.matches) {
		reasons.push(...afterRestoreVerification.reasons.map((r) => `after_restore: ${r}`));
	}

	// Rejection cases: removing mandatory capability and unauthorized optional modification.
	const maliciousUnsigned = {
		...i1,
		mandatoryCapabilityIds: [],
		optionalCapabilityIds: ["auditor:independent-verifier", "skill:p07-checked-workflow"],
	};
	const { manifestFingerprintSha256: _drop, ...maliciousWithoutHash } = maliciousUnsigned;
	void _drop;
	const maliciousManifest = sealP07FrozenProfileManifest(maliciousWithoutHash);
	const mandatoryAttempt = ledger.transitionTo(maliciousManifest, {
		authorizationRef: "simulated-mandatory-removal-attempt",
		authorizedAdds: ["auditor:independent-verifier"],
		authorizedRemoves: [],
	});
	const mandatoryRemovalRejected =
		!mandatoryAttempt.applied &&
		mandatoryAttempt.reasons.some((r) => r.includes("mandatory") || r.includes("mandatory capability"));
	const stateAfterMandatoryAttempt = ledger.readState();
	if (stateAfterMandatoryAttempt.state?.active.manifestFingerprintSha256 !== i1.manifestFingerprintSha256) {
		reasons.push("rejected mandatory-removal attempt mutated active manifest");
	}
	const unauthorizedAttempt = ledger.transitionTo(i0, {
		authorizationRef: "simulated-unauthorized-transition",
		authorizedAdds: [],
		authorizedRemoves: [],
	});
	const unauthorizedModificationRejected =
		!unauthorizedAttempt.applied &&
		unauthorizedAttempt.reasons.some((r) => r.includes("authorized removes") || r.includes("do not exactly match"));
	if (!unauthorizedModificationRejected) reasons.push("unauthorized modification was not rejected");
	if (!mandatoryRemovalRejected) reasons.push("mandatory capability removal was not rejected");

	// Arm isolation: second arm state must remain I0 and untouched.
	const otherState = otherLedger.readState();
	const armIsolationVerified =
		!otherState.corrupted &&
		otherState.state?.active.manifestFingerprintSha256 === i0.manifestFingerprintSha256 &&
		otherState.state?.armId === "p07-arm-I0" &&
		otherLedger.getStatePath() !== ledger.getStatePath() &&
		stateAfterRestore.state?.armId === "p07-arm-I1";
	if (!armIsolationVerified) reasons.push("arm manifest ledgers are not isolated");

	const passed =
		reasons.length === 0 &&
		transition.applied &&
		restore.applied &&
		mandatoryRemovalRejected &&
		unauthorizedModificationRejected &&
		armIsolationVerified;
	return {
		passed,
		mandatoryRemovalRejected,
		unauthorizedModificationRejected,
		armIsolationVerified,
		transition: transition.evidence ? { ...transition.evidence } : null,
		restoration: restore.evidence ? { ...restore.evidence } : null,
		beforeRestore: {
			matches: beforeVerification.matches,
			deliveredCapabilityIds: beforeVerification.deliveredCapabilityIds,
			deliveredOptionalCapabilityIds: beforeVerification.deliveredOptionalCapabilityIds,
			materializedSkillFiles: beforeVerification.materializedSkillFiles.length,
		},
		afterTransition: {
			matches: afterTransitionVerification.matches,
			deliveredCapabilityIds: afterTransitionVerification.deliveredCapabilityIds,
			deliveredOptionalCapabilityIds: afterTransitionVerification.deliveredOptionalCapabilityIds,
			residualOptionalCapabilityIds: afterTransitionVerification.residualOptionalCapabilityIds,
			materializedSkillFiles: afterTransitionVerification.materializedSkillFiles.length,
			activeProfileId: stateAfterTransition.state?.active.profileId ?? null,
			activeFingerprintSha256: stateAfterTransition.state?.active.manifestFingerprintSha256 ?? null,
		},
		afterRestore: {
			matches: afterRestoreVerification.matches,
			deliveredCapabilityIds: afterRestoreVerification.deliveredCapabilityIds,
			deliveredOptionalCapabilityIds: afterRestoreVerification.deliveredOptionalCapabilityIds,
			materializedSkillFiles: afterRestoreVerification.materializedSkillFiles.length,
			activeProfileId: stateAfterRestore.state?.active.profileId ?? null,
			activeFingerprintSha256: stateAfterRestore.state?.active.manifestFingerprintSha256 ?? null,
		},
		reasons,
	};
}

function buildP07ReadinessReport(result: P07OfflineReadinessResult): string {
	const lines: string[] = [];
	lines.push("# PODA P07-A — offline readiness report");
	lines.push("");
	lines.push(`Generated: ${result.generatedAt}. Policy: \`${result.policyVersion}\`. Run: \`${result.runId}\`.`);
	lines.push(
		`Offline infrastructure: **${result.offlineReadinessPassed ? "VALIDATED" : "NOT READY"}**. Live authorization: **BLOCKED / NOT REQUESTED** (${result.liveBlockedReasons.join("; ")}).`,
	);
	lines.push("");
	lines.push(
		"Offline simulation only: zero experimental generative calls, zero live quota probes, zero Claude/Astra/experimental workers. Synthetic scripted outcomes are not real efficiency evidence.",
	);
	lines.push("");
	lines.push("## Reused components and minimal changes");
	lines.push("");
	lines.push(
		"- Reused: routing-advisor, backpack-planner/compiler, prediction-circuit, supervised-learning, PodaController/session persistence, external verification reconciliation, P06 instrumentation, P05.3 quota control plane.",
	);
	lines.push(
		"- Minimal generic change: optional `modelRevision` field on `RouteCandidate` persisted by PodaController into `ExperienceRecord.configuration.modelRevision`; no active predictor behavior changed.",
	);
	lines.push("- Added P07-A only: frozen policy/profiles/tasks, manifest transition/restoration ledger, shadow proposal wrapper, multi-dimensional utility report, and this offline runner.");
	lines.push("");
	lines.push("## Effective I0 vs I1 difference");
	lines.push("");
	lines.push("- Shared across both profiles: Pi + CommandCode DeepSeek V4.1 Flash alias, same base prompt/CLI/workspace tools/permissions, two turns, equivalent external modification, mandatory controls and independent verifier.");
	lines.push("- I0 (stock): optional capability set is empty; optional skill is explicitly `omit`.");
	lines.push("- I1 (frozen selective backpack): exactly one optional skill `skill:p07-checked-workflow` is `expose`d via existing planner/compiler, materialized only in the isolated Pi capsule, and passed explicitly with `--skill` while `--no-skills` remains active to block host/project auto-discovery.");
	lines.push(
		`- Material difference verified: ${result.interventionManifests.materialDifference.material ? "PASS" : "FAIL"}; mandatory controls identical: ${result.interventionManifests.materialDifference.mandatoryControlsIdentical}.`,
	);
	for (const diff of result.interventionManifests.effectiveDifferences) {
		lines.push(
			`- ${diff.taskId}: I0 delivered [${diff.i0DeliveredCapabilityIds.join(", ")}]; I1 delivered [${diff.i1DeliveredCapabilityIds.join(", ")}]; added optional [${diff.addedOptionalCapabilityIds.join(", ")}].`,
		);
	}
	lines.push("");
	lines.push("## Offline results (synthetic transport; real routes)");
	lines.push("");
	lines.push("| Task | Profile | Order | Turns | Session reused | Skill delivered | Verdict (synthetic scenario) | Gross/New tokens | Native events |");
	lines.push("|---|---|---:|---:|---|---|---|---|---:|");
	for (const run of result.runs) {
		const obs = run.turns[1]?.skillObservation;
		lines.push(
			`| ${run.taskId} | ${run.profileId} | ${run.orderIndex} | ${run.turns.length} | ${run.checks.sessionPersistentAcrossTurns ? "yes" : "no"} | ${obs?.skillPresent ? "yes" : "no"} | ${run.verification.verdict} (${run.scenarioMode}) | ${run.usage.grossTokens}/${run.usage.newTokens} | ${run.usage.nativeActivityEvents} |`,
		);
	}
	lines.push("");
	lines.push(
		`- Assistance-helps scenario (Task A I0→I1): ${result.scenarios.assistance_helps.scenarioLabel} (synthetic only). Assistance-hurts scenario (Task B I1→I0): ${result.scenarios.assistance_hurts.scenarioLabel} (synthetic only).`,
	);
	lines.push(
		`- Shadow proposals: ${result.scenarios.insufficient_evidence.proposalCount} frozen before execution; all abstain insufficient evidence: ${result.scenarios.insufficient_evidence.allAbstainInsufficientEvidence}; integrity valid: ${result.scenarios.insufficient_evidence.allIntegrityValid}.`,
	);
	lines.push(
		`- Late defect case: ${result.scenarios.late_defect.appendOnly ? "PASS" : "FAIL"} (append-only delayed deviation; original experience unchanged: ${result.scenarios.late_defect.originalExperienceUnchanged}).`,
	);
	lines.push(
		`- Mandatory capability removal rejected: ${result.scenarios.mandatory_capability_removal_rejected.passed ? "PASS" : "FAIL"}. Unauthorized modification rejected: ${result.reversion.unauthorizedModificationRejected ? "PASS" : "FAIL"}.`,
	);
	lines.push(
		`- Model revision change handling: ${result.scenarios.model_revision_change.passed ? "PASS" : "FAIL"} (unknown policy blocked; synthetic match/mismatch/turn-change checks exercised; no actual CommandCode revision claim).`,
	);
	lines.push(
		`- Materially identical profiles rejected: ${result.scenarios.materially_identical_profiles_rejected.passed ? "PASS" : "FAIL"}.`,
	);
	lines.push("");
	lines.push("## Versioned policy, frozen budget and manifests");
	lines.push("");
	lines.push("- Policy: `p07a-policy/v1`; P07-A frozen inactive until separate live authorization.");
	lines.push(
		`- Per task-run budget: 2 turns, 3 generative processes, 300,000 gross / 60,000 new tokens, 180,000 ms, 20 native activity events, US$0.`,
	);
	lines.push(
		`- Block budget: 4 task-runs, 8 turns, 12 processes, 1,200,000 gross / 240,000 new tokens, 720,000 ms, 80 native events; CommandCode caps 5 pp short / 2 pp weekly; reserves 20% / 25%; US$0 extra.`,
	);
	for (const pid of P07_PROFILE_IDS) {
		const m = result.interventionManifests.profileManifests[pid];
		lines.push(
			`- ${pid} manifest fingerprint: \`${m.manifestFingerprintSha256}\`; mandatory capability IDs [${m.mandatoryCapabilityIds.join(", ")}]; optional [${m.optionalCapabilityIds.join(", ") || "none"}].`,
		);
	}
	lines.push("");
	lines.push("## Reversion evidence");
	lines.push("");
	lines.push(
		`- Transition/restoration passed: ${result.reversion.passed ? "PASS" : "FAIL"}; config read-back verified on transition and restoration; residual optional capabilities after I1→I0 transition: ${(result.reversion.afterTransition as { residualOptionalCapabilityIds?: string[] } | null)?.residualOptionalCapabilityIds?.length ?? "unknown"}; restored I1 capsule materialized skill: ${(result.reversion.afterRestore as { materializedSkillFiles?: number } | null)?.materializedSkillFiles ?? "unknown"}.`,
	);
	lines.push(
		`- Reversion reasons: ${result.reversion.reasons.length === 0 ? "none" : result.reversion.reasons.join("; ")}.`,
	);
	lines.push("");
	lines.push("## Quota control plane and chronological replay reuse");
	lines.push("");
	lines.push(
		`- Fresh simulated CommandCode snapshots observed via existing file IPC control plane: ${result.quota.fresh ? "PASS" : "FAIL"}; no network probe was performed.`,
	);
	lines.push(
		`- Existing chronological replay reused with temporal gating: synthetic records excluded from causal replay = ${result.chronologicalReplayAudit.syntheticRecordsExcludedFromCausalReplay}; observed steps = ${result.chronologicalReplayAudit.observedMatchedSteps}.`,
	);
	lines.push("");
	lines.push("## Limitations and live blockers");
	lines.push("");
	lines.push("- **Live P07-A remains blocked:** CommandCode effective model revision is unknown from non-generative evidence; it is recorded as `not_pinned_unknown`, not declared pinned. A separate review and explicit live authorization are required.");
	lines.push("- I2 deterministic resolve, I3 specialized assistance and I4 full orchestration are conceptual only for later authorizations; no I2–I4 run was prepared as a treatment.");
	lines.push("- All offline token/cache/time/verification metrics are scripted synthetic fixtures and do not demonstrate real efficiency or quality effects. N=4 is not statistical evidence.");
	lines.push("- No autonomous self-improvement, auto-edit or self-repair is implemented; all shadow recommendations are zero-authority, frozen before execution and auto-apply forbidden.");
	lines.push("");
	lines.push("## Artifacts and runbook");
	lines.push("");
	lines.push("- Readiness runbook: `docs/poda/p07-a-runbook.md`");
	lines.push("- Source readiness summary: `docs/poda/p07-a-readiness.md`");
	lines.push(`- Generated artifacts: \`${result.artifacts.artifactsDir}\``);
	lines.push("- Artifact files: `frozen-policy.json`, `intervention-manifests.json`, `effective-manifests/`, `reversion-evidence.json`, `shadow-proposals.jsonl`, `readiness-summary.json`, `REPORT.md`.");
	lines.push("");
	return lines.join("\n");
}

export async function runP07OfflineReadiness(
	options: { rootDir?: string } = {},
): Promise<P07OfflineReadinessResult> {
	const rootDir = options.rootDir ?? join(homedir(), "poda-runs", "p07-a-prep");
	const artifactsDir = join(rootDir, "artifacts");
	const readinessRoot = join(rootDir, "readiness");
	rmSync(readinessRoot, { recursive: true, force: true });
	rmSync(artifactsDir, { recursive: true, force: true });
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(readinessRoot, { recursive: true });
	const failures: string[] = [];

	for (const profileId of P07_PROFILE_IDS) {
		const integrity = verifyP07FrozenProfileManifestIntegrity(P07_FROZEN_PROFILE_MANIFESTS[profileId]);
		if (!integrity.valid) failures.push(`profile manifest ${profileId}: ${integrity.reasons.join("; ")}`);
	}
	const profileDifference = verifyP07MaterialDifference(
		P07_FROZEN_PROFILE_MANIFESTS.I0,
		P07_FROZEN_PROFILE_MANIFESTS.I1,
	);
	if (!profileDifference.material) {
		failures.push(`I0/I1 profiles lack material difference: ${profileDifference.reasons.join("; ")}`);
	}

	const layouts: P07RunLayout[] = P07_A_RUN_ORDER.map((planned) => {
		const key = `${planned.taskId}-${planned.profileId}`;
		const base = join(readinessRoot, "runs", key);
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
	const isolation = assertP07RunIsolation(layouts, readinessRoot);
	if (!isolation.isolated) failures.push(`run isolation: ${isolation.reasons.join("; ")}`);

	const blockUsage = createEmptyP07BlockUsage();
	const completedRunKeys: string[] = [];
	const runs: P07OfflineRunResult[] = [];
	const quotaSnapshots: QuotaSnapshot[] = [];
	const simulatedQuota = simulatedCommandCodeQuota();
	for (const planned of P07_A_RUN_ORDER) {
		const layout = layouts.find((l) => l.taskId === planned.taskId && l.profileId === planned.profileId)!;
		const gate = evaluateP07BlockStart({
			taskId: planned.taskId,
			profileId: planned.profileId,
			blockUsage,
			quota: simulatedQuota,
			completedRunKeys,
			priorControlFailure: false,
			newAuthorizationReference: "p07-a-offline-simulation-only",
		});
		if (!gate.allowed) {
			failures.push(`${p07RunKey(planned.taskId, planned.profileId)} block gate blocked: ${gate.reasons.join("; ")}`);
			continue;
		}
		const projectId = `p07-offline-${planned.taskId}-${planned.profileId}`;
		const candidate = buildP07RouteCandidate({ accountLabel: "p07-offline-commandcode-simulated", profileId: planned.profileId });
		const scenarioMode = planned.taskId === "p07-task-a" ? "assistance_helps" : "assistance_hurts";
		const run = await runP07OfflineTaskRun({
			layout,
			projectId,
			candidate,
			scenarioMode,
			rootDir: readinessRoot,
		});
		runs.push(run.result);
		quotaSnapshots.push(run.quotaSnapshot);
		const runFailedChecks = Object.entries(run.result.checks).filter(([, v]) => !v).map(([k]) => k);
		if (runFailedChecks.length > 0) {
			failures.push(`${run.result.runId} failed checks: ${runFailedChecks.join(", ")}`);
		}
		if (run.result.budgetViolations.length > 0) {
			failures.push(`${run.result.runId} budget violations: ${run.result.budgetViolations.join(", ")}`);
		}
		completedRunKeys.push(p07RunKey(planned.taskId, planned.profileId));
		Object.assign(blockUsage, addP07TaskRunUsage(blockUsage, run.result.usage));
	}
	if (runs.length !== 4) failures.push(`expected 4 offline task-runs, got ${runs.length}`);

	// Distinct sessions and equivalent external modifications across profiles within each task.
	const allSessionIds = runs.flatMap((r) => r.turns.map((t) => t.sessionId).filter((s): s is string => Boolean(s)));
	const allNativeSessionIds = runs.flatMap((r) =>
		r.turns.map((t) => t.nativeSessionId).filter((s): s is string => Boolean(s)),
	);
	const uniqueSessions = new Set(allSessionIds);
	if (uniqueSessions.size !== runs.length) {
		failures.push(`expected one distinct session per task-run (${runs.length}), got ${uniqueSessions.size}`);
	}
	if (new Set(allNativeSessionIds).size !== runs.length) {
		failures.push("native sessions are not independent across task-runs/arms");
	}
	for (const taskId of P07_TASK_IDS) {
		const taskRuns = runs.filter((r) => r.taskId === taskId);
		const i0 = taskRuns.find((r) => r.profileId === "I0");
		const i1 = taskRuns.find((r) => r.profileId === "I1");
		if (!i0 || !i1) {
			failures.push(`${taskId}: missing I0/I1 run`);
			continue;
		}
		if (i0.externalModification.contentSha256 !== i1.externalModification.contentSha256) {
			failures.push(`${taskId}: external modification differs between profiles`);
		}
		const i0Delivered = i0.effectiveManifest.deliveredCapabilityIds;
		const i1Delivered = i1.effectiveManifest.deliveredCapabilityIds;
		const added = i1Delivered.filter((id) => !i0Delivered.includes(id));
		const removed = i0Delivered.filter((id) => !i1Delivered.includes(id));
		if (added.length !== 1 || added[0] !== P07_PROFILES.I1.optionalCapabilityIds[0] || removed.length > 0) {
			failures.push(`${taskId}: effective delivered I0/I1 difference is not material/expected`);
		}
		if (i0.effectiveManifest.backpackFingerprint === i1.effectiveManifest.backpackFingerprint) {
			failures.push(`${taskId}: I0 and I1 share the same backpack fingerprint`);
		}
	}
	// Ensure no profile gets the other's skill delivery observation.
	for (const run of runs) {
		const expected = run.profileId === "I1";
		if (run.turns.some((t) => t.skillObservation?.skillPresent !== expected)) {
			failures.push(`${run.runId}: skill materialization does not match profile`);
		}
	}

	const effectiveDifferences = P07_TASK_IDS.map((taskId) => {
		const i0 = runs.find((r) => r.taskId === taskId && r.profileId === "I0")!;
		const i1 = runs.find((r) => r.taskId === taskId && r.profileId === "I1")!;
		return {
			taskId,
			i0DeliveredCapabilityIds: [...i0.effectiveManifest.deliveredCapabilityIds],
			i1DeliveredCapabilityIds: [...i1.effectiveManifest.deliveredCapabilityIds],
			addedOptionalCapabilityIds: i1.effectiveManifest.deliveredCapabilityIds.filter(
				(id) => !i0.effectiveManifest.deliveredCapabilityIds.includes(id),
			),
			material: i1.effectiveManifest.backpackFingerprint !== i0.effectiveManifest.backpackFingerprint,
		};
	});

	// Required synthetic scenario checks.
	const taskA = runs.filter((r) => r.taskId === "p07-task-a");
	const taskB = runs.filter((r) => r.taskId === "p07-task-b");
	const taskAI0 = taskA.find((r) => r.profileId === "I0")!;
	const taskAI1 = taskA.find((r) => r.profileId === "I1")!;
	const taskBI0 = taskB.find((r) => r.profileId === "I0")!;
	const taskBI1 = taskB.find((r) => r.profileId === "I1")!;
	const assistanceHelps = evaluateP07OfflinePairScenario({
		taskId: "p07-task-a",
		baseline: utilityObservationFromRun(taskAI0),
		candidate: utilityObservationFromRun(taskAI1),
	});
	const assistanceHurts = evaluateP07OfflinePairScenario({
		taskId: "p07-task-b",
		baseline: utilityObservationFromRun(taskBI0),
		candidate: utilityObservationFromRun(taskBI1),
	});
	if (assistanceHelps.scenarioLabel !== "assistance_helps") {
		failures.push("assistance-helps synthetic scenario did not produce expected label");
	}
	if (assistanceHurts.scenarioLabel !== "assistance_hurts") {
		failures.push("assistance-hurts synthetic scenario did not produce expected label");
	}

	const allProposals = runs.flatMap((r) => r.p07ShadowProposals);
	const insufficientEvidenceScenario = {
		passed:
			allProposals.length === 8 &&
			allProposals.every((p) => p.frozenBeforeExecution === true) &&
			allProposals.every((p) => p.action === "abstain_insufficient_evidence") &&
			allProposals.every((p) => verifyP07ShadowProposalIntegrity(p)),
		proposalCount: allProposals.length,
		allFrozenBeforeExecution: allProposals.every((p) => p.frozenBeforeExecution === true),
		allAbstainInsufficientEvidence: allProposals.every((p) => p.action === "abstain_insufficient_evidence"),
		allIntegrityValid: allProposals.every((p) => verifyP07ShadowProposalIntegrity(p)),
	};
	if (!insufficientEvidenceScenario.passed) failures.push("insufficient-evidence shadow proposal scenario failed");

	const lateDefect = taskAI1.lateDefect;
	if (!lateDefect || !lateDefect.appendOnly || !lateDefect.originalExperienceUnchanged || lateDefect.lateRecheckPassed !== false) {
		failures.push("late-defect scenario failed");
	}
	const finalLateDefect: P07LateDefectScenario =
		lateDefect ?? {
			applied: false,
			syntheticOnly: true,
			initialVerifiedPass: null,
			lateRecheckPassed: null,
			lateDefectsCount: null,
			deviationId: null,
			discoveryTiming: null,
			originalExperienceUnchanged: false,
			appendOnly: false,
			notes: ["Late defect scenario not run."],
		};

	const reversion = await runP07ReversionAndAblationValidation({ rootDir: readinessRoot });
	if (!reversion.passed) failures.push(`reversion validation failed: ${reversion.reasons.join("; ")}`);
	if (!reversion.mandatoryRemovalRejected) failures.push("mandatory capability removal rejection failed");
	if (!reversion.unauthorizedModificationRejected) failures.push("unauthorized modification rejection failed");
	if (!reversion.armIsolationVerified) failures.push("arm isolation verification failed");

	const frozenRevisionCheck = evaluateP07RevisionGate(
		P07_A_POLICY.revisionPolicy,
		P07_MODEL_REVISION_OBSERVATION,
	);
	const syntheticPolicyRevision = {
		requestedModelAlias: P07_EXECUTOR.requestedModel,
		effectiveRevision: "synthetic-rev-a",
		revisionStatus: "known" as const,
		pinningDeclaration: "pinned" as const,
	};
	const syntheticObsMatch = {
		requestedModelAlias: P07_EXECUTOR.requestedModel,
		effectiveRevision: "synthetic-rev-a",
		revisionStatus: "known" as const,
		source: "offline-synthetic-revision-gate-test",
		observedAt: nowIso(),
		liveInferenceUsed: false,
	};
	const syntheticObsMismatch = {
		...syntheticObsMatch,
		effectiveRevision: "synthetic-rev-b",
	};
	const syntheticMatchCheck = evaluateP07RevisionGate(syntheticPolicyRevision, syntheticObsMatch);
	const syntheticMismatchCheck = evaluateP07RevisionGate(syntheticPolicyRevision, syntheticObsMismatch);
	const continuityCheck = evaluateP07RevisionContinuity("synthetic-rev-a", [
		"synthetic-rev-a",
		"synthetic-rev-b",
	]);
	const modelRevisionScenario = {
		passed:
			!frozenRevisionCheck.allowed &&
			syntheticMatchCheck.allowed &&
			!syntheticMismatchCheck.allowed &&
			!continuityCheck.allowed,
		frozenPolicyUnknownBlocked: !frozenRevisionCheck.allowed,
		syntheticKnownMatchAllowed: syntheticMatchCheck.allowed,
		syntheticMismatchBlocked: !syntheticMismatchCheck.allowed,
		syntheticTurnChangeBlocked: !continuityCheck.allowed,
		reasons: [
			...frozenRevisionCheck.reasons,
			...syntheticMismatchCheck.reasons,
			...continuityCheck.reasons,
		],
	};
	if (!modelRevisionScenario.passed) failures.push("model revision gate scenario failed");

	const identicalCheck = verifyP07MaterialDifference(
		P07_FROZEN_PROFILE_MANIFESTS.I0,
		P07_FROZEN_PROFILE_MANIFESTS.I0,
	);
	const identicalScenario = {
		passed: !identicalCheck.material && identicalCheck.reasons.length > 0,
		reasons: identicalCheck.reasons,
	};
	if (!identicalScenario.passed) failures.push("identical profiles were not rejected");

	// Existing chronological replay reuse audit: synthetic records excluded from causal replay.
	const allExperiences = runs.flatMap((r) => {
		const stateRoot = layouts.find((l) => l.taskId === r.taskId && l.profileId === r.profileId)?.stateRootDir;
		return stateRoot ? readExperienceRecords(getExperimentalStorePath(stateRoot)) : [];
	});
	const replay = runChronologicalOfflineReplay({
		experiences: allExperiences,
		includeHistoricalT01ToT02b: false,
		includeRecoveredP01ToP05: false,
	});
	const predictorVsRules = evaluatePredictorVsFixedRules(replay);
	const replayAudit = {
		reusedExistingReplay: true as const,
		syntheticRecordsExcludedFromCausalReplay:
			allExperiences.length > 0 &&
			allExperiences.every((e) => e.sourceKind === "synthetic_fixture") &&
			replay.observedMatchedSteps === 0,
		totalChronologicalSteps: replay.totalChronologicalSteps,
		observedMatchedSteps: replay.observedMatchedSteps,
		counterfactualSteps: replay.counterfactualSteps,
		abstainedSteps: replay.abstainedSteps,
		predictorVsFixedRules: predictorVsRules,
		note: "Offline scripted experiences are synthetic fixtures; existing replay excludes them from causal history rather than treating them as real evidence.",
	};

	const blockBudgetViolations = evaluateP07BlockUsageCaps(blockUsage);
	if (blockBudgetViolations.length > 0) failures.push(`block budget violations: ${blockBudgetViolations.join("; ")}`);
	if (blockUsage.taskRunsStarted !== 4) failures.push("block taskRunsStarted != 4");
	if (blockUsage.turnsStarted !== 8) failures.push("block turnsStarted != 8");

	const liveBlockedReasons = [
		P07_A_POLICY.revisionPolicy.blockingReason,
		"Explicit separate live authorization is required; P07-A budget is frozen inactive.",
	];
	const quotaFresh = runs.every((r) => r.quota.fresh);
	const offlineReadinessPassed = failures.length === 0;

	const artifacts = {
		rootDir,
		artifactsDir,
		frozenPolicy: join(artifactsDir, "frozen-policy.json"),
		interventionManifests: join(artifactsDir, "intervention-manifests.json"),
		reversionEvidence: join(artifactsDir, "reversion-evidence.json"),
		readinessSummary: join(artifactsDir, "readiness-summary.json"),
		report: join(artifactsDir, "REPORT.md"),
	};
	const result: P07OfflineReadinessResult = {
		schemaVersion: 1,
		runId: "p07-a-offline-readiness",
		generatedAt: nowIso(),
		policyVersion: P07_POLICY_VERSION,
		offlineReadinessPassed,
		offlineSimulation: true,
		experimentalGenerativeCalls: 0,
		syntheticMetricsOnly: true,
		realEfficiencyEvidence: false,
		readyForLiveAuthorization: false,
		liveExecutionBlocked: true,
		liveBlockedReasons,
		policySnapshot: {
			policyVersion: P07_POLICY_VERSION,
			runOrder: P07_A_RUN_ORDER,
			executor: P07_EXECUTOR,
			developmentProviderIdentity: P07_DEVELOPMENT_PROVIDER_IDENTITY,
			profiles: P07_PROFILES,
			conceptualLevels: P07_A_POLICY.conceptualLevels,
			budget: P07_A_BUDGET,
			revisionPolicy: P07_A_POLICY.revisionPolicy,
			revisionObservation: P07_MODEL_REVISION_OBSERVATION,
		},
		interventionManifests: {
			profileManifests: P07_FROZEN_PROFILE_MANIFESTS,
			materialDifference: profileDifference,
			effectiveManifests: runs.map((r) => r.effectiveManifest),
			effectiveDifferences,
		},
		reversion,
		scenarios: {
			assistance_helps: assistanceHelps,
			assistance_hurts: assistanceHurts,
			insufficient_evidence: insufficientEvidenceScenario,
			late_defect: finalLateDefect,
			mandatory_capability_removal_rejected: {
				passed: reversion.mandatoryRemovalRejected,
				reasons: reversion.mandatoryRemovalRejected ? [] : ["Mandatory capability removal was not rejected."],
			},
			model_revision_change: modelRevisionScenario,
			materially_identical_profiles_rejected: identicalScenario,
		},
		chronologicalReplayAudit: replayAudit,
		quota: {
			simulatedOnly: true,
			fresh: quotaFresh,
			providerCapsPerBlock: P07_A_BUDGET.providerCapsPerBlock,
			reserve5hPct: P07_A_BUDGET.reserve5hPct,
			reserveWeeklyPct: P07_A_BUDGET.reserveWeeklyPct,
			additionalUsd: P07_A_BUDGET.additionalUsd,
			controlPlaneTransport: "control_plane_file_ipc",
		},
		blockUsage,
		budgetViolations: blockBudgetViolations,
		runs,
		failures,
		artifacts,
	};

	writeJson(artifacts.frozenPolicy, {
		policy: P07_A_POLICY,
		budget: P07_A_BUDGET,
		revisionObservation: P07_MODEL_REVISION_OBSERVATION,
		frozenBudgetActive: false,
		liveExecutionAuthorized: false,
		liveBlockedReasons,
	});
	writeJson(artifacts.interventionManifests, {
		policyVersion: P07_POLICY_VERSION,
		profileManifests: P07_FROZEN_PROFILE_MANIFESTS,
		materialDifference: profileDifference,
		effectiveManifests: runs.map((r) => r.effectiveManifest),
		effectiveDifferences,
	});
	for (const profileId of P07_PROFILE_IDS) {
		writeJson(
			join(artifactsDir, "intervention-manifests", `${profileId}.json`),
			P07_FROZEN_PROFILE_MANIFESTS[profileId],
		);
	}
	for (const run of runs) {
		writeJson(
			join(artifactsDir, "effective-manifests", `${run.taskId}-${run.profileId}.json`),
			run.effectiveManifest,
		);
		writeJson(
			join(artifactsDir, "runs", `${run.taskId}-${run.profileId}.json`),
			run,
		);
	}
	writeJson(artifacts.reversionEvidence, reversion);
	writeJson(join(artifactsDir, "budget.json"), {
		frozenBudget: P07_A_BUDGET,
		activationStatus: P07_A_BUDGET.activationStatus,
		simulatedBlockUsage: blockUsage,
		blockBudgetViolations,
		resultsAreSyntheticOnly: true,
	});
	writeJson(join(artifactsDir, "late-defect-scenario.json"), finalLateDefect);
	writeJson(join(artifactsDir, "chronological-replay-audit.json"), replayAudit);
	const proposalLines = allProposals.map((p) => JSON.stringify(p)).join("\n");
	writeFileSync(
		join(artifactsDir, "shadow-proposals.jsonl"),
		proposalLines ? `${proposalLines}\n` : "",
		"utf8",
	);
	writeJson(artifacts.readinessSummary, result);
	writeFileSync(artifacts.report, buildP07ReadinessReport(result), "utf8");
	return result;
}
