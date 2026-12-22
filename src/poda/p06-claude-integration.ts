/**
 * P06-CLAUDE offline integration simulation.
 *
 * Exercises real route code (IDU-PI buildWorkerArgs/capsules for traditional;
 * PodaController + RealStockExecutorAdapter claude driver for PODA) with a
 * deterministic Claude CLI stream-json stub. Zero generative inference.
 * Simulated session persistence proves route continuity logic, not real native
 * Claude session continuity.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IduConfig, IduProfile, QuotaSnapshot } from "../types.js";
import { buildWorkerArgs } from "../cmdline.js";
import { prepareWorkerCapsule } from "../worker-capsule.js";
import { readPackageVersion } from "../version.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, RealStockExecutorAdapter } from "./real-executor.js";
import {
	P06_CLAUDE_BUDGET,
	P06_CLAUDE_MISSION,
	P06_CLAUDE_PROVIDER_BINDING,
	P06_CLAUDE_VERIFIER_ID,
	applyP06ClaudeExternalModification,
	applyP06ClaudeSimulatedTurnSolution,
	createP06ClaudeMissionFixture,
	evaluateP06ClaudeTaskRunUsage,
	verifyP06ClaudeMissionDetailed,
	type P06ClaudeArm,
	type P06ClaudeRoleUsage,
	type P06ClaudeTaskRunUsage,
	type P06ClaudeVerificationResult,
} from "./p06-claude-prep.js";
import { buildP06ClaudeInstrumentationFromTurns } from "./p06-instrumentation.js";
import {
	createP06ClaudeExternalQuotaResponder,
	createP06ClaudeQuotaReader,
	evaluateP06ClaudePostTurnQuota,
	evaluateP06ClaudePreventiveQuotaGate,
	evaluateP06ClaudeQuotaMeasurement,
	extractP06ClaudeQuotaWindowPct,
	type P06ClaudeNonGenerativeQuotaSource,
	type P06ClaudeQuotaMeasurement,
	type P06ClaudeQuotaPhase,
} from "./p06-claude-quota.js";
import { sanitizeP06ClaudeWorkerEnv, verifyP06ClaudeArmIsolation } from "./p06-claude-isolation.js";
import type { RouteCandidate } from "../routing-advisor.js";

const CLAUDE_MODEL = P06_CLAUDE_PROVIDER_BINDING.requestedModel;
const CLAUDE_EFFORT = P06_CLAUDE_PROVIDER_BINDING.effort;

function nowIso(): string {
	return new Date().toISOString();
}

function writeJson(path: string, value: unknown): void {
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function flagValue(args: string[], flag: string): string | null {
	const idx = args.indexOf(flag);
	return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}

function hasFlag(args: string[], flag: string): boolean {
	return args.includes(flag);
}


function writeClaudeStubFixed(stubPath: string, config: Record<string, unknown>, prepModuleUrl: string): void {
	writeFileSync(
		stubPath,
		[
			"import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';",
			"import { join } from 'node:path';",
			`const cfg = ${JSON.stringify({ ...config, prepModuleUrl })};`,
			"const cwd = process.cwd();",
			"const statePath = join(cfg.controlDir, 'sim-state.json');",
			"const transcriptDir = join(cfg.controlDir, 'native-sessions');",
			"mkdirSync(transcriptDir, { recursive: true });",
			"const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { turn: 0, decisions: [], sessionId: cfg.sessionId };",
			"const turn = cfg.mode === 'worker' ? 1 : state.turn + 1;",
			"const fail = (msg) => { console.error('CLAUDE_STUB_REJECT: ' + msg); process.exit(9); };",
			"if (process.env.ANTHROPIC_API_KEY || process.env.OPENCODE_API_KEY || process.env.COMMANDCODE_API_KEY || process.env.OPENAI_API_KEY) fail('foreign credential env present');",
			"const argsFile = cfg.mode === 'traditional' ? join(cfg.controlDir, `args-${turn}.json`) : cfg.mode === 'worker' ? join(cfg.controlDir, 'worker-args.json') : null;",
			"if (argsFile) {",
			"  if (!existsSync(argsFile)) fail('missing built args record');",
			"  const builtArgs = JSON.parse(readFileSync(argsFile, 'utf8')).args;",
			"  if (!Array.isArray(builtArgs)) fail('invalid built args record');",
			"  const model = builtArgs[builtArgs.indexOf('--model') + 1];",
			"  const effort = builtArgs[builtArgs.indexOf('--effort') + 1];",
			"  if (model !== cfg.model) fail('model arg mismatch: ' + model);",
			"  if (effort !== cfg.effort) fail('effort arg mismatch: ' + effort);",
			"  if (!builtArgs.includes('--output-format') || builtArgs[builtArgs.indexOf('--output-format') + 1] !== 'stream-json') fail('missing stream-json');",
			"  if (!builtArgs.includes('--strict-mcp-config')) fail('missing strict mcp config');",
			"  const sid = builtArgs[builtArgs.indexOf('--session-id') + 1];",
			"  const rid = builtArgs[builtArgs.indexOf('--resume') + 1];",
			"  if (builtArgs.includes('--session-id') && sid !== cfg.sessionId) fail('new session id mismatch');",
			"  if (cfg.mode === 'worker' || turn === 1) { if (!builtArgs.includes('--session-id') || builtArgs.includes('--resume')) fail('expected fresh session'); }",
			"  else { if (!builtArgs.includes('--resume') || rid !== cfg.sessionId || builtArgs.includes('--session-id')) fail('expected resume of same native session'); }",
			"}",
			"if (state.sessionId !== cfg.sessionId) fail('persisted session identity mismatch');",
			"if (cfg.mode !== 'worker') {",
			"  if (turn > 1 && !state.decisions.includes(`decision_${turn - 1}`)) fail('prior decision missing');",
			"  const overridesPath = join(cwd, 'config', 'overrides.json');",
			"  if (turn === 2 && (!existsSync(overridesPath) || !readFileSync(overridesPath, 'utf8').includes('feeCapCents'))) fail('external override modification not observed');",
			"  if (turn === 3 && !existsSync(join(cwd, 'docs', 'INCIDENT.md'))) fail('external incident modification not observed');",
			"  if (turn === 3 && cfg.mode === 'traditional' && !existsSync(join(cfg.sharedDir, 'worker-decision.json'))) fail('delegated worker decision missing');",
			"}",
			"const mod = await import(cfg.prepModuleUrl);",
			"if (cfg.mode === 'worker') {",
			"  writeFileSync(join(cfg.sharedDir, 'worker-decision.json'), JSON.stringify({ reviewedOverrides: true, sessionId: cfg.sessionId }), 'utf8');",
			"} else {",
			"  mod.applyP06ClaudeSimulatedTurnSolution(cwd, turn);",
			"  state.decisions.push(`decision_${turn}`);",
			"  state.turn = turn;",
			"}",
			"state.sessionId = cfg.sessionId;",
			"writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');",
			"const cacheRead = cfg.mode === 'worker' ? 0 : turn === 1 ? 0 : turn === 2 ? 9400 : 13800;",
			"const input = cfg.mode === 'worker' ? 2100 : 8200;",
			"const cacheWrite = cfg.mode === 'worker' ? 150 : 700;",
			"const output = cfg.mode === 'worker' ? 140 : 380;",
			`const msgId = cfg.mode === 'worker' ? 'msg-worker-1' : 'msg-' + cfg.runTag + '-' + turn;`,
			"const model = cfg.model;",
			"const events = [",
			"  { type: 'system', subtype: 'init', session_id: cfg.sessionId, model, cwd },",
			"  { type: 'assistant', session_id: cfg.sessionId, message: { id: msgId, model, role: 'assistant', content: [ { type: 'text', text: 'simulated deterministic turn' }, { type: 'tool_use', id: 'tool-' + msgId, name: cfg.mode === 'worker' ? 'Read' : 'Edit', input: { file_path: 'simulated' } } ], usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output } } },",
			"  { type: 'result', subtype: 'success', session_id: cfg.sessionId, is_error: false, usage: { input_tokens: input, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output }, total_cost_usd: 0 }",
			"];",
			"const out = events.map((e) => JSON.stringify(e)).join('\\n') + '\\n';",
			"if (cfg.mode === 'worker') { mkdirSync(join(cfg.controlDir, 'streams'), { recursive: true }); writeFileSync(join(cfg.controlDir, 'streams', 'worker.jsonl'), out, 'utf8'); }",
			"else { mkdirSync(join(cfg.controlDir, 'streams'), { recursive: true }); writeFileSync(join(cfg.controlDir, 'streams', `turn-${turn}.jsonl`), out, 'utf8'); const tPath = join(transcriptDir, `${cfg.sessionId}.jsonl`); const prev = existsSync(tPath) ? readFileSync(tPath, 'utf8') : ''; writeFileSync(tPath, prev + JSON.stringify({ turn, sessionId: cfg.sessionId, decision: `decision_${turn}` }) + '\\n', 'utf8'); }",
			"process.stdout.write(out);",
		].join("\n"),
		"utf8",
	);
}

function makeClaudeCandidate(accountLabel: string): RouteCandidate {
	return {
		candidateId: "claude-opus-5-5-high",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "existing_session",
		label: "Claude Opus 5.5 High (offline simulation)",
		harness: "claude",
		model: CLAUDE_MODEL,
		billingKind: "subscription",
		permissions: "workspace",
		capsuleIsolation: "stock_with_residuals",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: P06_CLAUDE_PROVIDER_BINDING.provider,
			effectiveAccount: accountLabel,
			effectiveEndpoint: P06_CLAUDE_PROVIDER_BINDING.endpoint,
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["sandbox", "independent_verifier"],
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: null,
			overhead: {
				startupMs: null,
				startupUsdEq: 0,
				sessionSwitchUsdEq: 0,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: 0,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: 0,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
	};
}

function buildClaudePreventiveLimits(): {
	preventiveLimits: Record<string, unknown>;
	reactiveLimits: Record<string, number>;
} {
	const task = P06_CLAUDE_BUDGET.taskRun;
	return {
		preventiveLimits: {
			allowLiveExecution: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			allowedDataClasses: ["D0"],
			maxProcessesTotal: task.maxGenerativeProcesses,
			maxCumulativeTokensTotal: task.maxGrossTokens,
			maxCumulativeNewTokensTotal: task.maxNewTokens,
			maxCumulativeStreamStepEvents: task.maxNativeActivityEvents,
			maxCumulativeWallClockMs: task.maxWallClockMs,
			reactiveMaxMeteredUsd: 0,
			providerBillingCapGuaranteed: false,
			requirePureStockS0: true,
			minAllowedIsolation: "stock_with_residuals",
			unknownQuotaException: null,
			quotaBudget: {
				reserve5hPct: P06_CLAUDE_BUDGET.reserve5hPct,
				reserveWeeklyPct: P06_CLAUDE_BUDGET.reserveWeeklyPct,
				maxExperiment5hPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp,
				maxExperimentWeeklyPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp,
				conservativeEstimated5hPpPerTurn: 1,
				conservativeEstimatedWeeklyPpPerTurn: 0.5,
			},
		},
		reactiveLimits: {
			maxStreamStepEventsPerTurn: 10,
			maxTotalTokensPerTurn: task.maxGrossTokens,
			maxNewTokensPerTurn: task.maxNewTokens,
			maxWallClockMs: task.maxWallClockMs,
			maxObservedMeteredUsd: 0,
		},
	};
}

const SIM_QUOTA_RESET_5H = new Date(Date.now() + 3600_000).toISOString();
const SIM_QUOTA_RESET_WEEK = new Date(Date.now() + 86400_000).toISOString();

function makeSimulatedClaudeQuota(counter: { n: number }): QuotaSnapshot {
	counter.n += 1;
	// Stable simulated headroom avoids false window-reset/anomaly signals during the offline contract test.
	const rem5 = 85;
	const remW = 80;
	const now = Date.now();
	return {
		source: "offline_simulated_claude_quota_reader",
		harness: "claude",
		billingModel: "plan",
		plan: "offline simulated Claude subscription",
		meters: {
			plan: {
				id: "plan",
				label: "Claude Code subscription",
				windows: {
					"5h": { remainingPercent: rem5, resetsAt: SIM_QUOTA_RESET_5H, resetsInSeconds: 3600, windowSeconds: 18000 },
					week: { remainingPercent: remW, resetsAt: SIM_QUOTA_RESET_WEEK, resetsInSeconds: 86400, windowSeconds: 604800 },
				},
			},
		},
		capturedAt: new Date(now).toISOString(),
		stale: false,
		unknownReason: null,
	};
}

/** Run disk-IPC quota measurement for a given phase/turn with simulated non-generative source. */
async function measureQuotaPhase(params: {
	quotaDir: string;
	runId: string;
	arm: P06ClaudeArm;
	turnNumber: number;
	phase: P06ClaudeQuotaPhase;
	accountLabel: string;
	subscriptionLabel: string;
	remainingCounter: { n: number };
}): Promise<P06ClaudeQuotaMeasurement> {
	const source: P06ClaudeNonGenerativeQuotaSource = {
		provenance: {
			verified: true,
			mechanism: "offline_simulated_non_generative_quota_source_for_ipc_contract_test_only",
			evidenceRef: "offline-integration-simulation",
		},
		async read() {
			return makeSimulatedClaudeQuota(params.remainingCounter);
		},
	};
	const responder = createP06ClaudeExternalQuotaResponder({
		dir: params.quotaDir,
		experimentRunId: params.runId,
		accountLabel: params.accountLabel,
		subscriptionLabel: params.subscriptionLabel,
		source,
	});
	const reader = createP06ClaudeQuotaReader({
		dir: params.quotaDir,
		experimentRunId: params.runId,
		arm: params.arm,
		turnNumber: params.turnNumber,
		accountLabel: params.accountLabel,
		subscriptionLabel: params.subscriptionLabel,
		phase: params.phase,
		timeoutMs: 5_000,
		maxMeasurementAgeMs: 30_000,
	});
	const pending = reader.readMeasurement();
	// Poll once after the request file is written.
	await new Promise((r) => setImmediate(r));
	await responder.pollOnce();
	const measurement = await pending;
	const evaluated = evaluateP06ClaudeQuotaMeasurement(measurement, {
		runId: params.runId,
		arm: params.arm,
		turnNumber: params.turnNumber,
		accountLabel: params.accountLabel,
		subscriptionLabel: params.subscriptionLabel,
		phase: params.phase,
	});
	if (!evaluated.ok) throw new Error(`offline quota measurement invalid: ${evaluated.failures.join(",")}`);
	return measurement;
}

export interface P06ClaudeIntegrationArmResult {
	arm: P06ClaudeArm;
	mode: "offline_simulation";
	executorId: string;
	runId: string;
	passed: boolean;
	workspace: string;
	nativeSessionId: string;
	nativeSessionPersisted: boolean;
	nativeSessionTranscriptLines: number;
	argsContinuityEvidence: string[];
	turnsExecuted: number;
	externalModificationsApplied: number[];
	verificationResults: Array<{
		turn: number;
		passed: boolean;
		defectsCount: number;
		visibleTestsPassed: boolean;
		hiddenVectorsPassed: number;
		hiddenVectorsTotal: number;
	}>;
	verificationExecutions: number;
	verificationOsProcesses: number;
	quotaPhases: Array<{ phase: P06ClaudeQuotaPhase; turnNumber: number; remaining5hPct: number | null; remainingWeeklyPct: number | null }>;
	usage: P06ClaudeTaskRunUsage;
	budgetViolations: string[];
	checks: Record<string, boolean>;
	notes: string[];
}

export interface P06ClaudeOfflineIntegrationResult {
	schemaVersion: 1;
	offlineSimulation: true;
	experimentalGenerativeCalls: 0;
	claudeExperimentalInferenceCalls: 0;
	passed: boolean;
	failures: string[];
	runs: P06ClaudeIntegrationArmResult[];
	notes: string[];
}

function verifyStreamArgs(rawArgs: unknown, expected: { sessionId: string; turn: number; worker?: boolean }): string[] {
	const checks: string[] = [];
	const args = Array.isArray(rawArgs) ? (rawArgs as string[]) : [];
	const model = flagValue(args, "--model");
	const effort = flagValue(args, "--effort");
	const sid = flagValue(args, "--session-id");
	const rid = flagValue(args, "--resume");
	checks.push(`model=${model}`);
	checks.push(`effort=${effort}`);
	checks.push(`session-id=${sid ?? "none"}`);
	checks.push(`resume=${rid ?? "none"}`);
	checks.push(`stream-json=${hasFlag(args, "--output-format") && flagValue(args, "--output-format") === "stream-json"}`);
	checks.push(`strict-mcp-config=${hasFlag(args, "--strict-mcp-config")}`);
	const ok =
		model === CLAUDE_MODEL &&
		effort === CLAUDE_EFFORT &&
		(expected.worker || expected.turn === 1
			? sid === expected.sessionId && rid === null
			: rid === expected.sessionId && sid === null) &&
		hasFlag(args, "--output-format") &&
		flagValue(args, "--output-format") === "stream-json" &&
		hasFlag(args, "--strict-mcp-config");
	if (!ok) checks.push("ARG_VALIDATION_FAILED");
	return checks;
}

function buildRoleFromStreams(params: {
	streams: Array<{ stdout: string; resumedSession: boolean }>;
	processDurationsMs: number[];
	nativeSessions: number;
	turns: number;
	verificationExecutions: number;
}): P06ClaudeRoleUsage {
	const instrumentation = buildP06ClaudeInstrumentationFromTurns(params.streams);
	const invocations = params.streams.length;
	const gross = instrumentation.cache.totals.grossTokens;
	const newTokens = instrumentation.cache.totals.newTokens;
	return {
		generativeProcesses: invocations,
		osProcesses: invocations,
		nativeSessions: invocations > 0 ? params.nativeSessions : 0,
		turns: params.turns,
		grossTokens: gross,
		newTokens,
		wallClockMs: params.processDurationsMs.reduce((s, v) => s + v, 0),
		nativeActivityEvents: instrumentation.activity.nativeTurnEvents,
		modelCallsObserved: instrumentation.activity.modelCallsObserved,
		toolCallsObserved: instrumentation.activity.toolCallsObserved,
		verificationExecutions: params.verificationExecutions,
		activity: instrumentation.activity,
		cache: instrumentation.cache,
	};
}

async function runTraditionalArm(rootDir: string): Promise<P06ClaudeIntegrationArmResult> {
	const arm: P06ClaudeArm = "traditional";
	const runId = `p06-claude-offline-${P06_CLAUDE_MISSION.taskId}-${arm}`;
	const runDir = join(rootDir, "runs", `${P06_CLAUDE_MISSION.taskId}-${arm}`);
	const workspace = join(runDir, "workspace");
	const fakeHome = join(runDir, "offline-home");
	const iduHome = join(runDir, "idu-capsules");
	const orchestratorControl = join(runDir, "control", "orchestrator");
	const workerControl = join(runDir, "control", "worker");
	const sharedControl = join(runDir, "control");
	const quotaDir = join(runDir, "quota-ipc");
	const engramDataDir = join(runDir, "engram-isolated", `${P06_CLAUDE_MISSION.taskId}-${arm}`);
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	mkdirSync(orchestratorControl, { recursive: true });
	mkdirSync(workerControl, { recursive: true });
	mkdirSync(engramDataDir, { recursive: true });
	createP06ClaudeMissionFixture(workspace);
	const nativeSessionId = randomUUID();
	const workerSessionId = randomUUID();
	const accountLabel = "claude-offline-traditional";
	const subscriptionLabel = "offline-claude-subscription";
	const prepModuleUrl = new URL("./p06-claude-prep.js", import.meta.url).href;
	const orchStub = join(orchestratorControl, "claude-stub.mjs");
	const workerStub = join(workerControl, "claude-stub.mjs");
	writeClaudeStubFixed(
		orchStub,
		{
			mode: "traditional",
			controlDir: orchestratorControl,
			sharedDir: sharedControl,
			sessionId: nativeSessionId,
			model: CLAUDE_MODEL,
			effort: CLAUDE_EFFORT,
			runTag: "traditional",
		},
		prepModuleUrl,
	);
	writeClaudeStubFixed(
		workerStub,
		{
			mode: "worker",
			controlDir: workerControl,
			sharedDir: sharedControl,
			sessionId: workerSessionId,
			model: CLAUDE_MODEL,
			effort: CLAUDE_EFFORT,
			runTag: "worker",
		},
		prepModuleUrl,
	);
	const profile: IduProfile = {
		harness: "claude",
		provider: P06_CLAUDE_PROVIDER_BINDING.provider,
		model: CLAUDE_MODEL,
		effort: "high",
		permissions: "workspace",
		timeoutMs: 60_000,
	};
	const minimalConfig: IduConfig = {
		version: readPackageVersion(),
		oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
		defaultTimeoutMs: 60_000,
		maxConcurrentWorkers: 1,
		clis: {},
	};
	const capsule = prepareWorkerCapsule({
		harness: "claude",
		runId,
		allowedMcps: [],
		allowEngramWrite: false,
		homeDir: fakeHome,
		iduHome,
	});
	const baseEnv = sanitizeP06ClaudeWorkerEnv(process.env).env;
	const env: NodeJS.ProcessEnv = {
		...baseEnv,
		...capsule.envOverrides,
		IDU_WORKER: "true",
		HOME: fakeHome,
		USERPROFILE: fakeHome,
		ENGRAM_DATA_DIR: engramDataDir,
		ENGRAM_PROJECT: `p06-claude-${P06_CLAUDE_MISSION.taskId}-${arm}`,
	};
	const streams: Array<{ stdout: string; resumedSession: boolean }> = [];
	const processDurations: number[] = [];
	const argsEvidence: string[] = [];
	const verificationResults: P06ClaudeIntegrationArmResult["verificationResults"] = [];
	const quotaPhases: P06ClaudeIntegrationArmResult["quotaPhases"] = [];
	const remainingCounter = { n: 0 };
	const startMs = Date.now();
	let verificationOsProcesses = 0;
	const workerStreams: Array<{ stdout: string; resumedSession: boolean }> = [];
	const workerDurations: number[] = [];
	const workerDecision = join(sharedControl, "worker-decision.json");
	try {
		const preflightQuota = await measureQuotaPhase({
			quotaDir,
			runId,
			arm,
			turnNumber: 0,
			phase: "preflight",
			accountLabel,
			subscriptionLabel,
			remainingCounter,
		});
		const cleanedPreflight = extractP06ClaudeQuotaWindowPct(preflightQuota.snapshot);
		quotaPhases.push({ phase: "preflight", turnNumber: 0, ...cleanedPreflight });

		for (let turn = 1 as 1 | 2 | 3; turn <= 3; turn = (turn + 1) as 1 | 2 | 3) {
			if (turn === 2) applyP06ClaudeExternalModification(workspace, 2);
			if (turn === 3) applyP06ClaudeExternalModification(workspace, 3);
			const preQuota = await measureQuotaPhase({
				quotaDir,
				runId,
				arm,
				turnNumber: turn,
				phase: "pre_turn",
				accountLabel,
				subscriptionLabel,
				remainingCounter,
			});
			const preWindows = extractP06ClaudeQuotaWindowPct(preQuota.snapshot);
			quotaPhases.push({ phase: "pre_turn", turnNumber: turn, ...preWindows });
			const gate = evaluateP06ClaudePreventiveQuotaGate({
				remaining5hPct: preWindows.remaining5hPct ?? -1,
				remainingWeeklyPct: preWindows.remainingWeeklyPct ?? -1,
				providerUsedShortPp: 0,
				providerUsedWeeklyPp: 0,
				max5hPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp,
				maxWeeklyPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp,
				reserve5hPct: P06_CLAUDE_BUDGET.reserve5hPct,
				reserveWeeklyPct: P06_CLAUDE_BUDGET.reserveWeeklyPct,
			});
			if (!gate.allowed) throw new Error(`pre-turn quota gate refused: ${gate.failures.join(",")}`);
			const prompt = P06_CLAUDE_MISSION.turns[turn - 1].prompt;
			const built = buildWorkerArgs(profile, prompt, [], minimalConfig, {
				sessionId: nativeSessionId,
				isResumed: turn > 1,
				stock: true,
				homeDir: fakeHome,
			});
			writeJson(join(orchestratorControl, `args-${turn}.json`), { args: built.args });
			argsEvidence.push(...verifyStreamArgs(built.args, { sessionId: nativeSessionId, turn }).map((x) => `turn${turn}:${x}`));
			const t0 = Date.now();
			const run = spawnSync(process.execPath, [orchStub], {
				cwd: workspace,
				env,
				encoding: "utf8",
				timeout: 30_000,
				windowsHide: true,
			});
			processDurations.push(Math.max(1, Date.now() - t0));
			if (run.status !== 0) throw new Error(`traditional turn ${turn} stub failed: ${run.stderr}`);
			streams.push({ stdout: run.stdout, resumedSession: turn > 1 });
			if (turn === 2) {
				// Optional real delegation path: delegated worker through IDU-PI buildWorkerArgs/capsule/env.
				const workerBuilt = buildWorkerArgs(profile, "Review the override decisions and report to shared workspace.", [], minimalConfig, {
					sessionId: workerSessionId,
					isResumed: false,
					stock: true,
					homeDir: fakeHome,
				});
				writeJson(join(workerControl, "worker-args.json"), { args: workerBuilt.args });
				argsEvidence.push(...verifyStreamArgs(workerBuilt.args, { sessionId: workerSessionId, turn: 1, worker: true }).map((x) => `worker:${x}`));
				const wt0 = Date.now();
				const wr = spawnSync(process.execPath, [workerStub], {
					cwd: workspace,
					env,
					encoding: "utf8",
					timeout: 30_000,
					windowsHide: true,
				});
				workerDurations.push(Math.max(1, Date.now() - wt0));
				if (wr.status !== 0) throw new Error(`delegated worker stub failed: ${wr.stderr}`);
				workerStreams.push({ stdout: wr.stdout, resumedSession: false });
			}
			const verification = verifyP06ClaudeMissionDetailed(workspace);
			verificationOsProcesses += verification.osProcessesLaunched;
			verificationResults.push({
				turn,
				passed: verification.passed,
				defectsCount: verification.defectsCount,
				visibleTestsPassed: verification.visibleTestsPassed,
				hiddenVectorsPassed: verification.hiddenVectorResults.filter((h) => h.passed).length,
				hiddenVectorsTotal: verification.hiddenVectorResults.length,
			});
			const postQuota = await measureQuotaPhase({
				quotaDir,
				runId,
				arm,
				turnNumber: turn,
				phase: "post_turn",
				accountLabel,
				subscriptionLabel,
				remainingCounter,
			});
			const postWindows = extractP06ClaudeQuotaWindowPct(postQuota.snapshot);
			quotaPhases.push({ phase: "post_turn", turnNumber: turn, ...postWindows });
			const delta = evaluateP06ClaudePostTurnQuota({
				before: preQuota,
				after: postQuota,
				providerPriorUsedShortPp: 0,
				providerPriorUsedWeeklyPp: 0,
				max5hPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp,
				maxWeeklyPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp,
			});
			if (delta.status === "cap_exceeded_stop_further_turns" || delta.status === "unknown_stop_further_turns") {
				throw new Error(`post-turn quota gate stopped: ${delta.status}`);
			}
		}
		const postMission = await measureQuotaPhase({
			quotaDir,
			runId,
			arm,
			turnNumber: 3,
			phase: "post_mission",
			accountLabel,
			subscriptionLabel,
			remainingCounter,
		});
		quotaPhases.push({ phase: "post_mission", turnNumber: 3, ...extractP06ClaudeQuotaWindowPct(postMission.snapshot) });
		const wallClockMs = Math.max(1, Date.now() - startMs);
		const orchestrator = buildRoleFromStreams({
			streams,
			processDurationsMs: processDurations,
			nativeSessions: 1,
			turns: 3,
			verificationExecutions: 0,
		});
		const workers = buildRoleFromStreams({
			streams: workerStreams,
			processDurationsMs: workerDurations,
			nativeSessions: 1,
			turns: 1,
			verificationExecutions: 0,
		});
		const usage: P06ClaudeTaskRunUsage = {
			taskId: P06_CLAUDE_MISSION.taskId,
			arm,
			generativeProcesses: orchestrator.generativeProcesses + workers.generativeProcesses,
			osProcesses: orchestrator.osProcesses + workers.osProcesses,
			nativeSessions: orchestrator.nativeSessions + workers.nativeSessions,
			turns: 3,
			grossTokens: orchestrator.grossTokens + workers.grossTokens,
			newTokens: orchestrator.newTokens + workers.newTokens,
			wallClockMs,
			accumulatedProcessMs: orchestrator.wallClockMs + workers.wallClockMs,
			nativeActivityEvents: orchestrator.nativeActivityEvents + workers.nativeActivityEvents,
			verificationExecutions: verificationResults.length,
			verificationOsProcesses,
			modelCallsObserved: (orchestrator.modelCallsObserved ?? 0) + (workers.modelCallsObserved ?? 0),
			toolCallsObserved: (orchestrator.toolCallsObserved ?? 0) + (workers.toolCallsObserved ?? 0),
			additionalUsd: 0,
			delegationUsed: true,
			orchestrator,
			workers,
		};
		const budgetViolations = evaluateP06ClaudeTaskRunUsage(usage);
		const transcriptPath = join(orchestratorControl, "native-sessions", `${nativeSessionId}.jsonl`);
		const transcriptLines = existsSync(transcriptPath)
			? readFileSync(transcriptPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length
			: 0;
		const statePath = join(orchestratorControl, "sim-state.json");
		const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
		const checks = {
			threeTurnsExecuted: streams.length === 3,
			nativeSessionPersisted: transcriptLines === 3 && state?.sessionId === nativeSessionId,
			argsContinuityValid: !argsEvidence.some((x) => x.includes("ARG_VALIDATION_FAILED")) && argsEvidence.some((x) => x.startsWith("turn2:resume=" + nativeSessionId)),
			externalModificationsApplied: existsSync(join(workspace, "docs", "INCIDENT.md")) && readFileSync(join(workspace, "config", "overrides.json"), "utf8").includes("feeCapCents"),
			decisionRecoveryVerified: Array.isArray(state?.decisions) && state.decisions.length === 3,
			delegationAvailableAndCounted: Boolean(usage.workers && usage.workers.generativeProcesses === 1) && existsSync(workerDecision),
			independentVerificationPassedFinal: verificationResults.length === 3 && verificationResults[2].passed,
			verificationCounted: usage.verificationExecutions === 3 && usage.verificationOsProcesses > 0,
			accountingComplete: budgetViolations.length === 0 && usage.modelCallsObserved === 4,
			quotaPhasesComplete: quotaPhases.filter((q) => q.phase === "pre_turn").length === 3 && quotaPhases.some((q) => q.phase === "post_mission"),
			credentialsPurged: !Object.keys(env).some((k) => /API_KEY|AUTH_TOKEN|SECRET/i.test(k)),
		};
		const passed = Object.values(checks).every(Boolean);
		return {
			arm,
			mode: "offline_simulation",
			executorId: `${CLAUDE_MODEL}`,
			runId,
			passed,
			workspace,
			nativeSessionId,
			nativeSessionPersisted: checks.nativeSessionPersisted,
			nativeSessionTranscriptLines: transcriptLines,
			argsContinuityEvidence: argsEvidence,
			turnsExecuted: streams.length,
			externalModificationsApplied: [2, 3],
			verificationResults,
			verificationExecutions: usage.verificationExecutions,
			verificationOsProcesses,
			quotaPhases,
			usage,
			budgetViolations,
			checks,
			notes: [
				"Offline deterministic Claude stream-json stub through real IDU-PI buildWorkerArgs/capsule/env route; zero generative inference.",
				"Simulated session persistence and decision recovery do not prove real Claude native session continuity.",
				"Traditional optional delegation exercised once through the same IDU-PI worker args/capsule route and counted in workers role.",
				"Quota measurements used offline simulated non-generative disk-IPC source; live source remains unverified and LIVE blocked.",
			],
		};
	} finally {
		// No cleanup: caller owns the rootDir and may inspect integration evidence.
	}
}

async function runPodaArm(rootDir: string): Promise<P06ClaudeIntegrationArmResult> {
	const arm: P06ClaudeArm = "poda";
	const runId = `p06-claude-offline-${P06_CLAUDE_MISSION.taskId}-${arm}`;
	const runDir = join(rootDir, "runs", `${P06_CLAUDE_MISSION.taskId}-${arm}`);
	const workspace = join(runDir, "workspace");
	const stateRootDir = join(runDir, "state");
	const fakeHome = join(runDir, "offline-home");
	const iduHome = join(runDir, "idu-capsules");
	const controlDir = join(runDir, "control");
	const quotaDir = join(runDir, "quota-ipc");
	const engramDataDir = join(runDir, "engram-isolated", `${P06_CLAUDE_MISSION.taskId}-${arm}`);
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	mkdirSync(engramDataDir, { recursive: true });
	createP06ClaudeMissionFixture(workspace);
	const nativeSessionId = randomUUID();
	const accountLabel = "claude-offline-poda";
	const subscriptionLabel = "offline-claude-subscription";
	const prepModuleUrl = new URL("./p06-claude-prep.js", import.meta.url).href;
	const stub = join(controlDir, "claude-stub.mjs");
	writeClaudeStubFixed(
		stub,
		{
			mode: "poda",
			controlDir,
			sharedDir: controlDir,
			sessionId: nativeSessionId,
			model: CLAUDE_MODEL,
			effort: CLAUDE_EFFORT,
			runTag: "poda",
		},
		prepModuleUrl,
	);
	const { preventiveLimits, reactiveLimits } = buildClaudePreventiveLimits();
	const quotaCounter = { n: 0 };
	const adapter = new RealStockExecutorAdapter({
		harness: "claude",
		cliVersion: "2.1.341",
		workspacePath: workspace,
		budgetLedgerPath: join(runDir, "ledgers", "claude-budget.json"),
		homeDir: fakeHome,
		iduHome,
		dataClass: "D0",
		claudeSessionIdFactory: () => nativeSessionId,
		preventiveLimits: preventiveLimits as never,
		reactiveLimits: reactiveLimits as never,
		quotaKnown: true,
		expectedQuotaHarness: "claude",
		quotaReader: async () => makeSimulatedClaudeQuota(quotaCounter),
		stripForeignProviderApiKeys: true,
		modelAttestation: {
			harness: "claude",
			provider: P06_CLAUDE_PROVIDER_BINDING.provider,
			model: CLAUDE_MODEL,
			effort: "high",
			serviceTier: null,
			endpoint: P06_CLAUDE_PROVIDER_BINDING.endpoint,
			account: accountLabel,
			billingKind: "subscription",
			tariffVerifiedAt: nowIso(),
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: "p06-claude-offline-integration-simulated",
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		testCommandOverride: { command: process.execPath, args: [stub] },
	});
	const verifierResults: P06ClaudeVerificationResult[] = [];
	const verifier = {
		verifierId: P06_CLAUDE_VERIFIER_ID,
		usesModelInference: false,
		async verify() {
			const res = verifyP06ClaudeMissionDetailed(workspace);
			verifierResults.push(res);
			return {
				executed: true,
				verifierId: P06_CLAUDE_VERIFIER_ID,
				verifiedPass: res.passed,
				defectsCount: res.defectsCount,
				evidenceRefs: res.evidenceRefs,
				notes: res.notes,
			};
		},
	};
	const candidate = makeClaudeCandidate(accountLabel);
	const controller = new PodaController({
		conversationId: runId,
		projectId: `p06-claude-offline-poda`,
		workspacePath: workspace,
		stateRootDir,
		experimentRunId: runId,
		dryRun: false,
		authority: createDefaultControlPlaneAuthority({
			projectId: "p06-claude-offline-poda",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
		}),
		ecosystemCatalog: discoverEcosystemCatalog({
			projectId: "p06-claude-offline-poda",
			workspacePath: workspace,
			homeDir: fakeHome,
		}),
		shadowLearning: { enabled: true, includeHistoricalT01ToT02b: false },
		verifier,
		executors: { claude: adapter },
	});
	const argsEvidence: string[] = [];
	const quotaPhases: P06ClaudeIntegrationArmResult["quotaPhases"] = [];
	const remainingCounter = { n: 0 };
	const startMs = Date.now();
	let verificationOsProcesses = 0;
	const checks: Record<string, boolean> = {};
	try {
		const preflightQuota = await measureQuotaPhase({
			quotaDir,
			runId,
			arm,
			turnNumber: 0,
			phase: "preflight",
			accountLabel,
			subscriptionLabel,
			remainingCounter,
		});
		quotaPhases.push({ phase: "preflight", turnNumber: 0, ...extractP06ClaudeQuotaWindowPct(preflightQuota.snapshot) });
		for (let turn = 1 as 1 | 2 | 3; turn <= 3; turn = (turn + 1) as 1 | 2 | 3) {
			if (turn === 2) applyP06ClaudeExternalModification(workspace, 2);
			if (turn === 3) applyP06ClaudeExternalModification(workspace, 3);
			const preQuota = await measureQuotaPhase({
				quotaDir,
				runId,
				arm,
				turnNumber: turn,
				phase: "pre_turn",
				accountLabel,
				subscriptionLabel,
				remainingCounter,
			});
			const preWindows = extractP06ClaudeQuotaWindowPct(preQuota.snapshot);
			quotaPhases.push({ phase: "pre_turn", turnNumber: turn, ...preWindows });
			const gate = evaluateP06ClaudePreventiveQuotaGate({
				remaining5hPct: preWindows.remaining5hPct ?? -1,
				remainingWeeklyPct: preWindows.remainingWeeklyPct ?? -1,
				providerUsedShortPp: 0,
				providerUsedWeeklyPp: 0,
				max5hPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp,
				maxWeeklyPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp,
				reserve5hPct: P06_CLAUDE_BUDGET.reserve5hPct,
				reserveWeeklyPct: P06_CLAUDE_BUDGET.reserveWeeklyPct,
			});
			if (!gate.allowed) throw new Error(`pre-turn quota gate refused: ${gate.failures.join(",")}`);
			const result = await controller.handleTurn({
				taskId: P06_CLAUDE_MISSION.taskId,
				prompt: P06_CLAUDE_MISSION.turns[turn - 1].prompt,
				taskClass: "small_edit",
				requiresWrite: true,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: [candidate],
			});
			const audit = adapter.auditLog.at(-1);
			argsEvidence.push(...verifyStreamArgs(audit?.args, { sessionId: nativeSessionId, turn }).map((x) => `turn${turn}:${x}`));
			const opState = controller.getOperationalState();
			const sessions = opState?.sessions ? Object.values(opState.sessions) : [];
			const active = sessions.find((s) => s.identity?.harness === "claude");
			if (active?.nativeSessionId !== nativeSessionId) checks.nativeSessionIdMatched = false;
			if (turn > 1 && (result.route.reusedSessionId === null || result.route.reusedSessionId === undefined)) {
				checks.resumedRouteUsed = false;
			}
			const verification = verifierResults.at(-1);
			if (verification) verificationOsProcesses += verification.osProcessesLaunched;
			const postQuotaSnapshot = await measureQuotaPhase({
				quotaDir,
				runId,
				arm,
				turnNumber: turn,
				phase: "post_turn",
				accountLabel,
				subscriptionLabel,
				remainingCounter,
			});
			quotaPhases.push({ phase: "post_turn", turnNumber: turn, ...extractP06ClaudeQuotaWindowPct(postQuotaSnapshot.snapshot) });
			const delta = evaluateP06ClaudePostTurnQuota({
				before: preQuota,
				after: postQuotaSnapshot,
				providerPriorUsedShortPp: 0,
				providerPriorUsedWeeklyPp: 0,
				max5hPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.max5hPp,
				maxWeeklyPp: P06_CLAUDE_BUDGET.providerCapsPerBlock.claude.maxWeeklyPp,
			});
			if (delta.status === "cap_exceeded_stop_further_turns" || delta.status === "unknown_stop_further_turns") {
				throw new Error(`post-turn quota gate stopped: ${delta.status}`);
			}
		}
		const postMission = await measureQuotaPhase({
			quotaDir,
			runId,
			arm,
			turnNumber: 3,
			phase: "post_mission",
			accountLabel,
			subscriptionLabel,
			remainingCounter,
		});
		quotaPhases.push({ phase: "post_mission", turnNumber: 3, ...extractP06ClaudeQuotaWindowPct(postMission.snapshot) });
		const wallClockMs = Math.max(1, Date.now() - startMs);
		const streamDir = join(controlDir, "streams");
		const streams = [1, 2, 3].map((turn) => ({
			stdout: readFileSync(join(streamDir, `turn-${turn}.jsonl`), "utf8"),
			resumedSession: turn > 1,
		}));
		const executor = buildRoleFromStreams({
			streams,
			processDurationsMs: streams.map(() => 1),
			nativeSessions: 1,
			turns: 3,
			verificationExecutions: 0,
		});
		const controllerRole: P06ClaudeRoleUsage = {
			generativeProcesses: 0,
			osProcesses: 0,
			nativeSessions: 0,
			turns: 0,
			grossTokens: 0,
			newTokens: 0,
			wallClockMs: 0,
			nativeActivityEvents: 0,
			modelCallsObserved: 0,
			toolCallsObserved: 0,
			verificationExecutions: 0,
		};
		const usage: P06ClaudeTaskRunUsage = {
			taskId: P06_CLAUDE_MISSION.taskId,
			arm,
			generativeProcesses: executor.generativeProcesses,
			osProcesses: executor.osProcesses,
			nativeSessions: executor.nativeSessions,
			turns: 3,
			grossTokens: executor.grossTokens,
			newTokens: executor.newTokens,
			wallClockMs,
			accumulatedProcessMs: executor.wallClockMs,
			nativeActivityEvents: executor.nativeActivityEvents,
			verificationExecutions: verifierResults.length,
			verificationOsProcesses,
			modelCallsObserved: executor.modelCallsObserved,
			toolCallsObserved: executor.toolCallsObserved,
			additionalUsd: 0,
			controller: controllerRole,
			executor,
		};
		const budgetViolations = evaluateP06ClaudeTaskRunUsage(usage);
		const transcriptPath = join(controlDir, "native-sessions", `${nativeSessionId}.jsonl`);
		const transcriptLines = existsSync(transcriptPath)
			? readFileSync(transcriptPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length
			: 0;
		const statePath = join(controlDir, "sim-state.json");
		const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : null;
		const verificationResults = verifierResults.map((v, idx) => ({
			turn: idx + 1,
			passed: v.passed,
			defectsCount: v.defectsCount,
			visibleTestsPassed: v.visibleTestsPassed,
			hiddenVectorsPassed: v.hiddenVectorResults.filter((h) => h.passed).length,
			hiddenVectorsTotal: v.hiddenVectorResults.length,
		}));
		Object.assign(checks, {
			threeTurnsExecuted: verifierResults.length === 3 && streams.length === 3,
			nativeSessionPersisted: transcriptLines === 3 && state?.sessionId === nativeSessionId,
			argsContinuityValid:
				!argsEvidence.some((x) => x.includes("ARG_VALIDATION_FAILED")) &&
				argsEvidence.some((x) => x.startsWith("turn1:session-id=" + nativeSessionId)) &&
				argsEvidence.some((x) => x.startsWith("turn2:resume=" + nativeSessionId)),
			externalModificationsApplied:
				existsSync(join(workspace, "docs", "INCIDENT.md")) &&
				readFileSync(join(workspace, "config", "overrides.json"), "utf8").includes("feeCapCents"),
			decisionRecoveryVerified: Array.isArray(state?.decisions) && state.decisions.length === 3,
			independentVerificationPassedFinal: verificationResults.length === 3 && verificationResults[2].passed,
			verificationCounted: usage.verificationExecutions === 3 && usage.verificationOsProcesses > 0,
			accountingComplete: budgetViolations.length === 0 && usage.modelCallsObserved === 3,
			controllerZeroInference: controllerRole.generativeProcesses === 0 && controllerRole.grossTokens === 0,
			quotaPhasesComplete:
				quotaPhases.filter((q) => q.phase === "pre_turn").length === 3 &&
				quotaPhases.some((q) => q.phase === "post_mission"),
			nativeSessionIdMatched: checks.nativeSessionIdMatched !== false,
			resumedRouteUsed: checks.resumedRouteUsed !== false,
			shadowOnly: true,
		});
		const passed = Object.values(checks).every(Boolean);
		return {
			arm,
			mode: "offline_simulation",
			executorId: CLAUDE_MODEL,
			runId,
			passed,
			workspace,
			nativeSessionId,
			nativeSessionPersisted: checks.nativeSessionPersisted,
			nativeSessionTranscriptLines: transcriptLines,
			argsContinuityEvidence: argsEvidence,
			turnsExecuted: 3,
			externalModificationsApplied: [2, 3],
			verificationResults,
			verificationExecutions: usage.verificationExecutions,
			verificationOsProcesses,
			quotaPhases,
			usage,
			budgetViolations,
			checks,
			notes: [
				"Offline deterministic Claude stream-json stub through real PODA external controller + RealStockExecutorAdapter claude driver + capsule/ledger/quota injection; zero generative inference.",
				"Simulated session persistence and decision recovery do not prove real Claude native session continuity.",
				"Controller is deterministic and zero-inference; executor role carries all tokens/latency/process accounting.",
				"Quota measurements used offline simulated non-generative disk-IPC source; live source remains unverified and LIVE blocked.",
			],
		};
	} catch (err) {
		throw err;
	}
}

export async function runP06ClaudeOfflineIntegration(options: { rootDir: string }): Promise<P06ClaudeOfflineIntegrationResult> {
	const failures: string[] = [];
	let runs: P06ClaudeIntegrationArmResult[] = [];
	try {
		const traditional = await runTraditionalArm(options.rootDir);
		const poda = await runPodaArm(options.rootDir);
		runs = [traditional, poda];
		if (!traditional.passed) failures.push(`traditional arm checks failed: ${Object.entries(traditional.checks).filter(([, v]) => !v).map(([k]) => k).join(",")}`);
		if (!poda.passed) failures.push(`poda arm checks failed: ${Object.entries(poda.checks).filter(([, v]) => !v).map(([k]) => k).join(",")}`);
		const isolation = verifyP06ClaudeArmIsolation({
			armA: {
				arm: "traditional",
				workspace: traditional.workspace,
				engramDataDir: join(traditional.workspace, "..", "engram-isolated", `${P06_CLAUDE_MISSION.taskId}-traditional`),
				engramProjectId: `p06-claude-${P06_CLAUDE_MISSION.taskId}-traditional`,
				engramProjectEnv: `p06-claude-${P06_CLAUDE_MISSION.taskId}-traditional`,
			},
			armB: {
				arm: "poda",
				workspace: poda.workspace,
				engramDataDir: join(poda.workspace, "..", "engram-isolated", `${P06_CLAUDE_MISSION.taskId}-poda`),
				engramProjectId: `p06-claude-${P06_CLAUDE_MISSION.taskId}-poda`,
				engramProjectEnv: `p06-claude-${P06_CLAUDE_MISSION.taskId}-poda`,
			},
			realEngramDir: join(process.env.USERPROFILE || process.env.HOME || "", ".engram"),
		});
		if (!isolation.isolated) failures.push(`arm isolation failed: ${isolation.reasons.join("; ")}`);
	} catch (err) {
		failures.push(err instanceof Error ? err.message : String(err));
	}
	return {
		schemaVersion: 1,
		offlineSimulation: true,
		experimentalGenerativeCalls: 0,
		claudeExperimentalInferenceCalls: 0,
		passed: failures.length === 0 && runs.length === 2 && runs.every((r) => r.passed),
		failures,
		runs,
		notes: [
			"Offline integration simulation only: deterministic scripted Claude transport through real route code; zero experimental inference.",
			"Does not prove real Claude CLI authentication, model/effort identity, native session continuity, or OS-level isolation.",
			"LIVE remains blocked until verified non-generative quota source and fresh runtime attestations exist.",
		],
	};
}
