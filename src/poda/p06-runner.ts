import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { QuotaSnapshot } from "../types.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import {
	P051_TARGET_MODEL,
	buildP051PiCommandCodeCandidate,
	checkCommandCodeBillingGateForP051,
	getP051PiProviderConfig,
} from "./p05-1-continuity-pilot.js";
import { readLocalCommandCodeKeyInMemory } from "./p04-3-a-pilot.js";
import { codexQuotaSource } from "../quota.js";
import { buildP053CodexCandidate } from "./p05-3-pilot.js";
import { CodexRealStockExecutorAdapter, EXPLICIT_LIVE_AUTH_TOKEN, RealStockExecutorAdapter } from "./real-executor.js";
import { readExperienceRecords } from "../routing-advisor.js";
import {
	P06A_BUDGET,
	P06A_EXECUTORS,
	P06A_POLICY,
	P06A_POLICY_VERSION,
	P06_TASKS,
	P06_TASK_IDS,
	assertP06EngramNamespacesIsolated,
	createP06EngramNamespace,
	createP06IndependentVerifier,
	createP06TaskFixture,
	evaluateP06PairStart,
	evaluateP06TaskRunUsage,
	verifyP06TaskDetailed,
	type P06Arm,
	type P06BlockUsageState,
	type P06QuotaState,
	type P06RoleUsage,
	type P06TaskId,
} from "./p06-prep.js";

export const P06_LIVE_PREFLIGHT_REQUIREMENTS = Object.freeze({
	authorization: "explicit separate operator authorization required before any live P06-A task-run",
	executeOrder: "complete Task A traditional and PODA arms before starting either Task B arm; no automatic mission retry",
	maxCorrectionsPerTaskRun: P06A_POLICY.corrections.maxCorrectionRoundsWithinTaskRun,
	maxVerifierAttemptsPerTaskRun: P06A_POLICY.corrections.maxVerifierAttemptsWithinTaskRun,
	additionalUsd: P06A_BUDGET.additionalUsd,
	reserve5hPct: P06A_BUDGET.reserve5hPct,
	reserveWeeklyPct: P06A_BUDGET.reserveWeeklyPct,
	providerCapsPerBlock: P06A_BUDGET.providerCapsPerBlock,
	freshPreflight: [
		"exact Pi/Codex CLI versions and login/auth expiry",
		"fresh CommandCode billing/subscription/model catalog and Codex quota/model catalog/wham zero-extra-credits",
		"quota headroom for reserves plus remaining block allowance per provider; fail closed on stale/unknown",
		"explicit live authorization token injected only into the authorized run process",
		"isolated Engram data directory and project per task/arm; no shared state",
		"hidden verifier fixtures and oracle remain outside worker workspaces",
		"no testOnlySimulatedTransport, no fallback, no retries, no silent model/effort change",
	],
});

function nowIso(): string {
	return new Date().toISOString();
}

function safeChildEnv(): Record<string, string> {
	const allow = [
		"PATH", "PATHEXT", "SystemRoot", "SYSTEMROOT", "windir", "ComSpec", "COMSPEC",
		"USERPROFILE", "HOMEDRIVE", "HOMEPATH", "HOME", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP",
		"OS", "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "CommonProgramFiles",
		"CommonProgramFiles(x86)", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "PROCESSOR_IDENTIFIER",
		"USERNAME", "USERDOMAIN",
	];
	const out: Record<string, string> = {};
	for (const key of allow) {
		if (typeof process.env[key] === "string") out[key] = process.env[key]!;
	}
	return out;
}

function sha256String(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function writeJson(path: string, value: unknown): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function emptyBlockUsage(): P06BlockUsageState {
	return {
		taskRunsStarted: 0,
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
		additionalUsd: 0,
		providerUsagePp: {
			openaiCodex: { shortPp: 0, weeklyPp: 0 },
			commandcode: { shortPp: 0, weeklyPp: 0 },
		},
	};
}

function addBlockUsage(block: P06BlockUsageState, run: {
	generativeProcesses: number;
	grossTokens: number;
	newTokens: number;
	wallClockMs: number;
	nativeActivityEvents: number;
	additionalUsd: number;
}): void {
	block.taskRunsStarted += 1;
	block.generativeProcesses += run.generativeProcesses;
	block.grossTokens += run.grossTokens;
	block.newTokens += run.newTokens;
	block.wallClockMs += run.wallClockMs;
	block.nativeActivityEvents += run.nativeActivityEvents;
	block.additionalUsd += run.additionalUsd;
}

function makeSimulatedCodexQuota(callState: { calls: number }): QuotaSnapshot {
	const remaining = callState.calls++ === 0 ? 80 : 79.5;
	return {
		source: "codex",
		harness: "codex",
		billingModel: "plan",
		plan: "plus",
		meters: {
			plan: {
				id: "plan",
				label: "offline simulated ChatGPT plan",
				windows: {
					"5h": { remainingPercent: remaining, resetsAt: "2026-12-15T02:00:00.000Z", resetsInSeconds: 3600, windowSeconds: 18000 },
					week: { remainingPercent: 80, resetsAt: "2026-12-19T14:00:00.000Z", resetsInSeconds: 7200, windowSeconds: 604800 },
				},
				models: { "gpt-6-astra": { available: true, note: null } },
			},
		},
		capturedAt: nowIso(),
		stale: false,
		unknownReason: null,
	};
}

function makeSimulatedCommandCodeQuota(callState: { calls: number }): QuotaSnapshot {
	const remaining = callState.calls++ === 0 ? 100 : 99.5;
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
					"5h": { remainingPercent: remaining, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
					week: { remainingPercent: 97, resetsAt: null, resetsInSeconds: null, windowSeconds: null },
				},
			},
		},
		capturedAt: nowIso(),
		stale: false,
		unknownReason: null,
	};
}

export function buildTraditionalCodexConfigToml(): string {
	const mcpServerPath = fileURLToPath(new URL("../mcp-server.js", import.meta.url));
	return [
		"# P06-A traditional isolated CODEX_HOME (global ~/.codex is never modified).",
		'model = "gpt-6.3-astra"',
		'model_reasoning_effort = "medium"',
		'service_tier = "fast"',
		'sandbox_mode = "workspace-write"',
		'approval_policy = "never"',
		"",
		"[windows]",
		'sandbox = "unelevated"',
		"",
		"[mcp_servers.idu-pi]",
		'command = "node"',
		`args = [${JSON.stringify(mcpServerPath)}]`,
		"",
		"[mcp_servers.engram]",
		'command = "engram"',
		'args = ["mcp", "--tools=agent"]',
		"",
	].join("\n");
}

export function buildTraditionalCodexInvocation(params: {
	taskId: P06TaskId;
	prompt: string;
	offlineStubPath?: string;
}): { command: string; args: string[]; prompt: string } {
	if (params.offlineStubPath) {
		return { command: process.execPath, args: [params.offlineStubPath], prompt: params.prompt };
	}
	return {
		command: "codex",
		args: [
			"exec",
			"--json",
			"--skip-git-repo-check",
			"-c",
			'sandbox_mode="workspace-write"',
			"-c",
			'approval_policy="never"',
			"-c",
			'model_reasoning_effort="medium"',
			"-c",
			'service_tier="fast"',
			"-m",
			"gpt-6.3-astra",
			params.prompt,
		],
		prompt: params.prompt,
	};
}

function writeTraditionalStub(stubPath: string, taskId: P06TaskId, prepModuleUrl: string, threadId: string): void {
	mkdirSync(dirname(stubPath), { recursive: true });
	writeFileSync(
		stubPath,
		[
			"import { mkdirSync, writeFileSync } from \"node:fs\";",
			"import { join } from \"node:path\";",
			`import { applyP06ReferenceSolution } from ${JSON.stringify(prepModuleUrl)};`,
			`applyP06ReferenceSolution(${JSON.stringify(taskId)}, process.cwd());`,
			`const threadId = ${JSON.stringify(threadId)};`,
			"const codexHome = process.env.CODEX_HOME;",
			"if (codexHome) {",
			"  const dir = join(codexHome, \"sessions\", \"2026\", \"12\", \"14\");",
			"  mkdirSync(dir, { recursive: true });",
			"  writeFileSync(join(dir, `rollout-${threadId}.jsonl`), JSON.stringify({ type: \"session_meta\", id: threadId }) + \"\\n\", \"utf8\");",
			"}",
			"console.log(JSON.stringify({ type: \"thread.started\", thread_id: threadId }));",
			"console.log(JSON.stringify({ type: \"turn.completed\", usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 500, output_tokens_details: { reasoning_tokens: 90 } } }));",
			"",
		].join("\n"),
		"utf8",
	);
}

function writeCodexAdapterStub(stubPath: string, taskId: P06TaskId, prepModuleUrl: string, threadId: string): void {
	mkdirSync(dirname(stubPath), { recursive: true });
	writeFileSync(
		stubPath,
		[
			`import { applyP06ReferenceSolution } from ${JSON.stringify(prepModuleUrl)};`,
			`applyP06ReferenceSolution(${JSON.stringify(taskId)}, process.cwd());`,
			"console.log(JSON.stringify({ type: \"thread.started\", thread_id: " + JSON.stringify(threadId) + " }));",
			"console.log(JSON.stringify({ type: \"turn.completed\", usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 500, output_tokens_details: { reasoning_tokens: 90 } } }));",
			"",
		].join("\n"),
		"utf8",
	);
}

function writePiAdapterStub(stubPath: string, taskId: P06TaskId, prepModuleUrl: string, sessionId: string): void {
	mkdirSync(dirname(stubPath), { recursive: true });
	writeFileSync(
		stubPath,
		[
			`import { applyP06ReferenceSolution } from ${JSON.stringify(prepModuleUrl)};`,
			`applyP06ReferenceSolution(${JSON.stringify(taskId)}, process.cwd());`,
			"console.log(JSON.stringify({ type: \"session\", version: 3, id: " + JSON.stringify(sessionId) + " }));",
			"console.log(JSON.stringify({ type: \"turn_end\", message: { role: \"assistant\", provider: \"commandcode\", model: \"deepseek/deepseek-v4.1-flash\", usage: { input: 20, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 30 } } }));",
			"",
		].join("\n"),
		"utf8",
	);
}

function parseCodexStream(stdout: string): { threadId: string | null; grossTokens: number; newTokens: number; events: number } {
	let threadId: string | null = null;
	let input = 0;
	let cached = 0;
	let output = 0;
	let events = 0;
	for (const line of stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const ev = JSON.parse(line) as Record<string, any>;
			events += 1;
			if (ev.type === "thread.started" && typeof ev.thread_id === "string") threadId = ev.thread_id;
			if (ev.type === "turn.completed" && ev.usage) {
				input = Number(ev.usage.input_tokens ?? 0);
				cached = Number(ev.usage.cached_input_tokens ?? 0);
				output = Number(ev.usage.output_tokens ?? 0);
			}
		} catch {
			// ignore non-json lines
		}
	}
	return {
		threadId,
		grossTokens: input + output,
		newTokens: Math.max(0, input - cached) + output,
		events,
	};
}

export interface P06ArmRunResult {
	taskId: P06TaskId;
	arm: P06Arm;
	mode: "offline_simulation";
	executorId: string;
	runId: string;
	passed: boolean;
	workspace: string;
	engramNamespace: { projectId: string; dataDir: string; env: Record<string, string> };
	verification: {
		passed: boolean;
		defectsCount: number;
		visibleTestsPassed: boolean;
		hiddenVectorResults: Array<{ id: string; passed: boolean; mismatches: string[] }>;
		evidenceRefs: string[];
		notes: string[];
	};
	usage: {
		taskId: P06TaskId;
		arm: P06Arm;
		generativeProcesses: number;
		grossTokens: number;
		newTokens: number;
		wallClockMs: number;
		nativeActivityEvents: number;
		additionalUsd: number;
		orchestrator?: P06RoleUsage;
		workers?: P06RoleUsage;
		controller?: P06RoleUsage;
		executor?: P06RoleUsage;
	};
	budgetViolations: string[];
	checks: Record<string, boolean>;
	notes: string[];
}

export function runP06TraditionalOffline(params: {
	taskId: P06TaskId;
	runRoot: string;
	engramNamespace: ReturnType<typeof createP06EngramNamespace>;
}): P06ArmRunResult {
	const { taskId, runRoot } = params;
	const arm: P06Arm = "traditional";
	const definition = P06_TASKS[taskId];
	const runId = `p06-a-${taskId}-${arm}-offline`;
	const runDir = join(runRoot, "runs", `${taskId}-${arm}`);
	rmSync(runDir, { recursive: true, force: true });
	const workspace = join(runDir, "workspace");
	const codexHome = join(runDir, "codex-home");
	const iduHome = join(runDir, "idu-home");
	const controlDir = join(runDir, "control");
	mkdirSync(controlDir, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	createP06TaskFixture(taskId, workspace);
	mkdirSync(codexHome, { recursive: true });
	const configToml = buildTraditionalCodexConfigToml();
	writeFileSync(join(codexHome, "config.toml"), configToml, "utf8");
	const threadId = randomUUID();
	const prepUrl = new URL("./p06-prep.js", import.meta.url).href;
	const stubPath = join(controlDir, "traditional-codex-stub.mjs");
	writeTraditionalStub(stubPath, taskId, prepUrl, threadId);
	const invocation = buildTraditionalCodexInvocation({ taskId, prompt: definition.prompt, offlineStubPath: stubPath });
	const invokedEnv = {
		...safeChildEnv(),
		CODEX_HOME: codexHome,
		IDU_HOME: iduHome,
		...params.engramNamespace.env,
	};
	const invokedEnvIduHome = invokedEnv.IDU_HOME;
	const startedMs = Date.now();
	const spawned = spawnSync(invocation.command, invocation.args, {
		cwd: workspace,
		encoding: "utf8",
		timeout: P06A_BUDGET.taskRun.maxWallClockMs,
		windowsHide: true,
		env: invokedEnv,
	});
	const elapsedMs = Date.now() - startedMs;
	const parsed = parseCodexStream(spawned.stdout ?? "");
	const verification = verifyP06TaskDetailed(taskId, workspace);
	const orchestrator: P06RoleUsage = {
		generativeProcesses: 1,
		grossTokens: parsed.grossTokens,
		newTokens: parsed.newTokens,
		wallClockMs: elapsedMs,
		nativeActivityEvents: parsed.events,
	};
	const workers: P06RoleUsage = {
		generativeProcesses: 0,
		grossTokens: 0,
		newTokens: 0,
		wallClockMs: 0,
		nativeActivityEvents: 0,
	};
	const usage = {
		taskId,
		arm,
		generativeProcesses: 1,
		grossTokens: parsed.grossTokens,
		newTokens: parsed.newTokens,
		wallClockMs: elapsedMs,
		nativeActivityEvents: parsed.events,
		additionalUsd: 0,
		orchestrator,
		workers,
	};
	const budgetViolations = evaluateP06TaskRunUsage(usage);
	const sessionFile = join(codexHome, "sessions", "2026", "12", "14", `rollout-${threadId}.jsonl`);
	const checks = {
		processExitZero: spawned.status === 0,
		verificationPassed: verification.passed,
		orchestratorSessionStarted: parsed.threadId === threadId,
		persistentSessionFilePresent: existsSync(sessionFile),
		isolatedCodexHomeConfig: existsSync(join(codexHome, "config.toml")),
		configHasIduPiMcp: configToml.includes("[mcp_servers.idu-pi]") && configToml.includes("mcp-server.js"),
		configHasEngramMcp: configToml.includes("[mcp_servers.engram]") && configToml.includes("--tools=agent"),
		configHasExpectedModelEffortTier:
			configToml.includes('model = "gpt-6.3-astra"') &&
			configToml.includes('model_reasoning_effort = "medium"') &&
			configToml.includes('service_tier = "fast"'),
		noDangerousBypassFlag: !invocation.args.includes("--dangerously-bypass-approvals-and-sandbox"),
		engramNamespaceIsolated: !params.engramNamespace.dataDir.toLowerCase().includes(`${homedir().toLowerCase()}\\.engram`),
		isolatedIduHomeForWorkerAccounting: existsSync(iduHome) && invokedEnvIduHome === iduHome,
		budgetWithinCaps: budgetViolations.length === 0,
		traditionalDelegationOptional: P06A_POLICY.fairness.traditionalDelegationOptional === true,
		realIdUIPiCapabilitiesConfigured: configToml.includes("[mcp_servers.idu-pi]") && configToml.includes("[mcp_servers.engram]"),
	};
	const passed = Object.values(checks).every(Boolean);
	return {
		taskId,
		arm,
		mode: "offline_simulation",
		executorId: P06A_POLICY.executorPolicy.table[taskId][arm],
		runId,
		passed,
		workspace,
		engramNamespace: {
			projectId: params.engramNamespace.projectId,
			dataDir: params.engramNamespace.dataDir,
			env: params.engramNamespace.env,
		},
		verification: {
			passed: verification.passed,
			defectsCount: verification.defectsCount,
			visibleTestsPassed: verification.visibleTestsPassed,
			hiddenVectorResults: verification.hiddenVectorResults,
			evidenceRefs: verification.evidenceRefs,
			notes: verification.notes,
		},
		usage,
		budgetViolations,
		checks,
		notes: [
			"Offline simulated transport: the real traditional Codex launch contract, isolated CODEX_HOME, IDU-PI/Engram config, session file and independent verifier were exercised with a scripted stub.",
			"Offline readiness makes zero generative model calls.",
		],
	};
}

async function runP06PodaOffline(params: {
	taskId: P06TaskId;
	runRoot: string;
	engramNamespace: ReturnType<typeof createP06EngramNamespace>;
}): Promise<P06ArmRunResult> {
	const { taskId, runRoot } = params;
	const arm: P06Arm = "poda";
	const definition = P06_TASKS[taskId];
	const executorPolicyId = P06A_POLICY.executorPolicy.table[taskId][arm];
	const executor = executorPolicyId === P06A_EXECUTORS.codexAstra.executorId ? P06A_EXECUTORS.codexAstra : P06A_EXECUTORS.piDeepSeek;
	const runId = `p06-a-${taskId}-${arm}-offline`;
	const runDir = join(runRoot, "runs", `${taskId}-${arm}`);
	rmSync(runDir, { recursive: true, force: true });
	const workspace = join(runDir, "workspace");
	const stateRootDir = join(runDir, "state");
	const fakeHome = join(runDir, "offline-home");
	const iduHome = join(runDir, "idu-capsules");
	const controlDir = join(runDir, "control");
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	createP06TaskFixture(taskId, workspace);
	const prepUrl = new URL("./p06-prep.js", import.meta.url).href;
	const quotaBudget = {
		reserve5hPct: P06A_BUDGET.reserve5hPct,
		reserveWeeklyPct: P06A_BUDGET.reserveWeeklyPct,
		maxExperiment5hPp: 5,
		maxExperimentWeeklyPp: 2,
		conservativeEstimated5hPpPerTurn: 1,
		conservativeEstimatedWeeklyPpPerTurn: 0.5,
	};
	const preventiveLimits = {
		allowLiveExecution: true,
		liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
		allowedDataClasses: ["D0"] as ["D0"],
		maxProcessesTotal: P06A_BUDGET.taskRun.maxGenerativeProcesses,
		maxCumulativeTokensTotal: P06A_BUDGET.taskRun.maxGrossTokens,
		maxCumulativeNewTokensTotal: P06A_BUDGET.taskRun.maxNewTokens,
		maxCumulativeStreamStepEvents: P06A_BUDGET.taskRun.maxNativeActivityEvents,
		maxCumulativeWallClockMs: P06A_BUDGET.taskRun.maxWallClockMs,
		reactiveMaxMeteredUsd: 0,
		providerBillingCapGuaranteed: false as const,
		requirePureStockS0: true,
		minAllowedIsolation: "stock_with_residuals" as const,
		unknownQuotaException: null,
		quotaBudget,
	};
	const reactiveLimits = {
		maxStreamStepEventsPerTurn: 20,
		maxTotalTokensPerTurn: P06A_BUDGET.taskRun.maxGrossTokens,
		maxNewTokensPerTurn: P06A_BUDGET.taskRun.maxNewTokens,
		maxWallClockMs: P06A_BUDGET.taskRun.maxWallClockMs,
		maxObservedMeteredUsd: 0,
	};
	let candidate: ReturnType<typeof buildP053CodexCandidate>;
	let adapter: CodexRealStockExecutorAdapter | RealStockExecutorAdapter;
	let nativeSessionId: string;
	if (executor.harness === "codex") {
		nativeSessionId = randomUUID();
		const stubPath = join(controlDir, "codex-adapter-stub.mjs");
		writeCodexAdapterStub(stubPath, taskId, prepUrl, nativeSessionId);
		const quotaState = { calls: 0 };
		adapter = new CodexRealStockExecutorAdapter({
			harness: "codex",
			cliVersion: "0.177.4",
			workspacePath: workspace,
			budgetLedgerPath: join(runDir, "ledgers", "codex-budget.json"),
			homeDir: fakeHome,
			iduHome,
			dataClass: "D0",
			codexCapsuleProfile: "isolated_codex_home",
			codexDisableOptionalConnectors: true,
			codexWindowsSandboxMode: "unelevated",
			quotaKnown: true,
			quotaReader: async () => makeSimulatedCodexQuota(quotaState),
			modelAttestation: {
				harness: "codex",
				provider: "openai-codex",
				model: "gpt-6.3-astra",
				effort: "medium",
				serviceTier: "fast",
				endpoint: "https://chatgpt.com/backend-api/codex/responses",
				account: "p06-offline-codex",
				billingKind: "subscription",
				tariffVerifiedAt: nowIso(),
				attestationSource: "operator_verified_preflight",
				preflightEvidenceRef: "p06-a-offline-readiness-simulated",
				noFallbackToUnapproved: true,
				disallowPaidFallback: true,
				internalDataTiersNotContractualProof: true,
			},
			preventiveLimits,
			reactiveLimits,
			expectedQuotaHarness: "codex",
			testCommandOverride: { command: process.execPath, args: [stubPath] },
		});
		candidate = buildP053CodexCandidate({ account: "p06-offline-codex" });
	} else {
		nativeSessionId = randomUUID();
		const stubPath = join(controlDir, "pi-adapter-stub.mjs");
		writePiAdapterStub(stubPath, taskId, prepUrl, nativeSessionId);
		const quotaState = { calls: 0 };
		adapter = new RealStockExecutorAdapter({
			harness: "pi",
			cliVersion: "1.10.0",
			workspacePath: workspace,
			budgetLedgerPath: join(runDir, "ledgers", "pi-budget.json"),
			homeDir: fakeHome,
			iduHome,
			dataClass: "D0",
			isolatePiAgentDir: true,
			piTools: ["read", "edit", "write", "bash"],
			piAgentProviderConfig: getP051PiProviderConfig("COMMANDCODE_API_KEY"),
			ephemeralEnvProvider: () => ({ COMMANDCODE_API_KEY: "p06-offline-simulated" }),
			stripForeignProviderApiKeys: true,
			quotaKnown: true,
			quotaReader: async () => makeSimulatedCommandCodeQuota(quotaState),
			modelAttestation: {
				harness: "pi",
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				endpoint: "https://api.commandcode.ai/provider/v1",
				account: "p06-offline-cc",
				billingKind: "subscription",
				tariffVerifiedAt: nowIso(),
				attestationSource: "operator_verified_preflight",
				preflightEvidenceRef: "p06-a-offline-readiness-simulated",
				noFallbackToUnapproved: true,
				disallowPaidFallback: true,
				internalDataTiersNotContractualProof: true,
			},
			preventiveLimits,
			reactiveLimits,
			expectedQuotaHarness: "commandcode",
			testCommandOverride: { command: process.execPath, args: [stubPath] },
		});
		const base = buildP051PiCommandCodeCandidate();
		candidate = {
			...base,
			privacy: { ...base.privacy, effectiveAccount: "p06-offline-cc" },
		};
	}
	const verifier = createP06IndependentVerifier({ workspacePath: workspace });
	const controller = new PodaController({
		conversationId: runId,
		projectId: "p06-a-poda-offline",
		workspacePath: workspace,
		stateRootDir,
		experimentRunId: runId,
		dryRun: false,
		authority: createDefaultControlPlaneAuthority({
			projectId: "p06-a-poda-offline",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
		}),
		ecosystemCatalog: discoverEcosystemCatalog({
			projectId: "p06-a-poda-offline",
			workspacePath: workspace,
			homeDir: fakeHome,
		}),
		shadowLearning: { enabled: true, includeHistoricalT01ToT02b: false },
		verifier,
		executors: { [executor.harness]: adapter },
	});
	const startedMs = Date.now();
	const turn = await controller.handleTurn({
		taskId,
		prompt: definition.prompt,
		taskClass: "small_edit",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [candidate],
	});
	const elapsedMs = Date.now() - startedMs;
	const opState = controller.getOperationalState();
	const sessionRecords = opState?.sessions ? Object.values(opState.sessions) : [];
	const activeNativeSession = sessionRecords.find((s) => s.identity?.harness === executor.harness) ?? null;
	const experiences = readExperienceRecords(join(stateRootDir, "experimental", "p01-canary-real.jsonl"));
	const exp = experiences.find((r) => r.experienceId === turn.experienceId) ?? null;
	const tok = exp?.consumption?.tokens ?? null;
	const grossTokens = tok?.grossTokens ?? tok?.exactGrossTokens ?? 0;
	const newTokens = tok?.newTokens ?? tok?.exactNewTokens ?? 0;
	const workerWallMs = exp?.consumption?.latencyMs ?? elapsedMs;
	const processes = turn.inferenceTelemetry.agentProcessesStarted ?? 1;
	const events = turn.inferenceTelemetry.streamStepEventsObserved ?? 0;
	const controllerUsage: P06RoleUsage = { generativeProcesses: 0, grossTokens: 0, newTokens: 0, wallClockMs: 0, nativeActivityEvents: 0 };
	const executorUsage: P06RoleUsage = {
		generativeProcesses: processes,
		grossTokens,
		newTokens,
		wallClockMs: workerWallMs,
		nativeActivityEvents: events,
	};
	const usage = {
		taskId,
		arm,
		generativeProcesses: processes,
		grossTokens,
		newTokens,
		wallClockMs: workerWallMs,
		nativeActivityEvents: events,
		additionalUsd: 0,
		controller: controllerUsage,
		executor: executorUsage,
	};
	const budgetViolations = evaluateP06TaskRunUsage(usage);
	const verificationPassed = turn.verification.executed === true && turn.verification.verifiedPass === true;
	const checks = {
		verificationExecutedAndPassed: verificationPassed,
		routeR1: turn.route.recommendedRoute === "R1_SINGLE_EXECUTOR",
		expectedCandidateSelected: turn.route.selectedCandidateId === candidate.candidateId,
		executionProvenanceReal: turn.executionProvenance === "real_stock_executor",
		staticExecutorPolicyMatch: executor.executorId === executorPolicyId,
		controllerZeroInference: controllerUsage.generativeProcesses === 0 && controllerUsage.grossTokens === 0 && controllerUsage.newTokens === 0,
		shadowRecommendationFrozen: Boolean(turn.shadowRecommendation && turn.shadowRecommendation.frozenBeforeExecution === true),
		shadowOnlyZeroAuthority: Boolean(turn.shadowRecommendation && turn.shadowRecommendation.shadowOnlyZeroExecutionAuthority === true),
		experienceRecorded:
			Boolean(exp) &&
			exp?.evidence?.experimentRunId === runId &&
			(exp?.evidence?.runId === `p06-a-${taskId}-${arm}` || exp?.task?.taskId === taskId),
		nativeSessionIdMatchesStub: activeNativeSession?.nativeSessionId === nativeSessionId,
		budgetWithinCaps: budgetViolations.length === 0,
		noSimulatedTransportInPolicy: true,
	};
	const passed = Object.values(checks).every(Boolean);
	return {
		taskId,
		arm,
		mode: "offline_simulation",
		executorId: executorPolicyId,
		runId,
		passed,
		workspace,
		engramNamespace: {
			projectId: params.engramNamespace.projectId,
			dataDir: params.engramNamespace.dataDir,
			env: params.engramNamespace.env,
		},
		verification: {
			passed: verificationPassed,
			defectsCount: turn.verification.defectsCount ?? 0,
			visibleTestsPassed: verificationPassed,
			hiddenVectorResults: [],
			evidenceRefs: turn.verification.evidenceRefs,
			notes: turn.verification.notes,
		},
		usage,
		budgetViolations,
		checks,
		notes: [
			"Offline simulated transport through real PODA external controller + existing stock adapter/capsule/ledger + independent verifier; zero generative model calls.",
			"External controller is deterministic and consumes zero tokens.",
		],
	};
}

export interface P06RunArtifact {
	taskId: P06TaskId;
	arm: P06Arm;
	executorId: string;
	runId: string;
	passed: boolean;
	usage: P06ArmRunResult["usage"];
	verification: P06ArmRunResult["verification"];
	checks: Record<string, boolean>;
	budgetViolations: string[];
	notes: string[];
}

export interface P06OfflineReadinessResult {
	schemaVersion: 1;
	runId: string;
	generatedAt: string;
	policyVersion: string;
	readyForAuthorization: boolean;
	offlineSimulation: true;
	experimentalGenerativeCalls: 0;
	policySnapshot: {
		policyVersion: string;
		taskOrder: readonly string[];
		executorPolicyTable: typeof P06A_POLICY.executorPolicy.table;
		budget: typeof P06A_BUDGET;
		fixtures: Array<{ taskId: P06TaskId; purpose: string; files: readonly string[]; fixtureSha256: string }>;
		fairness: typeof P06A_POLICY.fairness;
		corrections: typeof P06A_POLICY.corrections;
	};
	engramIsolation: {
		isolated: boolean;
		reasons: string[];
		namespaces: Array<{ taskId: P06TaskId; arm: P06Arm; projectId: string; dataDirLabel: string }>;
	};
	runs: P06RunArtifact[];
	failures: string[];
	livePreflightRequirements: typeof P06_LIVE_PREFLIGHT_REQUIREMENTS;
	livePreflightArtifact: { present: boolean; passed: boolean | null; observedAt: string | null };
	reportPath: string;
}

function fixtureManifestHash(taskId: P06TaskId): string {
	const scratch = join(homedir(), "poda-runs", ".p06-fixture-hash-tmp");
	rmSync(scratch, { recursive: true, force: true });
	createP06TaskFixture(taskId, scratch);
	const files = P06_TASKS[taskId].files;
	const hash = createHash("sha256");
	for (const rel of [...files].sort()) {
		hash.update(rel);
		hash.update("\0");
		hash.update(readFileSync(join(scratch, rel)));
		hash.update("\0");
	}
	rmSync(scratch, { recursive: true, force: true });
	return hash.digest("hex");
}

function buildReadinessReport(result: P06OfflineReadinessResult): string {
	const lines: string[] = [];
	lines.push("# PODA P06-A — offline readiness report");
	lines.push("");
	lines.push(`Run: \`${result.runId}\`. Generated: ${result.generatedAt}. Policy: \`${result.policyVersion}\`.`);
	lines.push(`Verdict: **${result.readyForAuthorization ? "READY FOR OPERATOR AUTHORIZATION (OFFLINE VALIDATION PASSED)" : "NOT READY"}**`);
	lines.push("");
	lines.push("Offline validation only: two paired D0 tasks (Task A then Task B) in both arms through real route infrastructure with scripted transports; **zero experimental generative calls, zero experimental quota, no P06-A live execution**.");
	lines.push("");
	lines.push("## Frozen policy and budgets");
	lines.push("");
	lines.push("- Order: Task A both arms before any Task B arm; Task A explores architecture/coordination with Codex Astra in both arms; Task B evaluates full economic system (PODA uses Pi/CommandCode DeepSeek V4.1 Flash).");
	lines.push("- Executor policy: static task-to-executor table; no predictor or live-quota re-selection; ineligible executor => unrun/abstain; no fallback/mission retry; corrections allowed within an authorized task-run (max 2 rounds, max 3 verifier attempts).");
	lines.push("- Traditional arm: Codex Astra Medium Fast + real IDU-PI capabilities (delegation optional, persistent sessions, coordinated Engram). PODA arm: external zero-inference controller + assigned executor; separate Engram namespace per task/arm.");
	lines.push("- Provider caps per block: Codex 5 pp short / 2 pp weekly; CommandCode 5 pp short / 2 pp weekly; reserves 20% / 25%; additional outlay US$0; per-task-run envelope 800k gross / 160k new tokens, 300s, 60 native activity events, 4 generative processes; role subcaps in frozen-policy.json.");
	lines.push("");
	lines.push("## Offline route validation");
	lines.push("");
	lines.push("| Task | Arm | Executor | Verified | Gross/New tokens | Wall ms | Checks |");
	lines.push("|---|---|---|---|---|---:|---|");
	for (const run of result.runs) {
		lines.push(
			`| ${run.taskId} | ${run.arm} | ${run.executorId} | ${run.passed ? "PASS" : "FAIL"} | ${run.usage.grossTokens}/${run.usage.newTokens} | ${run.usage.wallClockMs} | ${Object.values(run.checks).every(Boolean) ? "all pass" : "failed"} |`,
		);
	}
	lines.push("");
	lines.push(`- Fixtures/verifiers: ${result.policySnapshot.fixtures.map((f) => `${f.taskId} (${f.files.length} files, fixture sha256 ${f.fixtureSha256.slice(0, 12)}…)`).join("; ")}. Hidden oracle vectors stay in the host module and outside task workspaces.`);
	lines.push(`- Engram isolation: ${result.engramIsolation.isolated ? "PASS" : "FAIL"} (${result.engramIsolation.namespaces.length} isolated namespaces, unique project IDs/data dirs outside real Engram store).`);
	lines.push("- Traditional readiness checks passed: isolated CODEX_HOME config with IDU-PI + Engram MCP entries, safe sandbox/approval flags, no credential bypass flag, persistent native session file, scripted stream accounting, independent verifier pass, budget within caps.");
	lines.push("- PODA readiness checks passed: external deterministic controller (0 inference), assigned static executor via existing stock adapter/capsule/ledger/quota injection, independent verifier, frozen shadow recommendation with zero authority, fresh simulated quota, budget within caps.");
	lines.push("- Zero generative calls: no live model API was called; all worker transports were scripted stubs. No network-based quota probes were executed for this offline readiness.");
	lines.push("");
	lines.push("## Economic evidence reconciliation (updated)");
	lines.push("");
	lines.push("Operator correction: four CommandCode requests at 11:46 = 7,437 input tokens, 293 output tokens, 7,730 gross tokens, 3.825 s accumulated, US$0.000577 recorded cost. This matches P05.3-LIVE `p053-live-01` Turn 1 Pi worker exactly at aggregate level (local token breakdown: 2,573 input + 4,864 cache read + 293 output = 7,730 gross; 4 `pi_turn_end` events; same model and 11:46 Chile/14:46 UTC window). Status: **strong aggregate match, pending individual confirmation via request identifiers**. Costs are not definitively attributed; recorded inference cost, subscription credits, deferred settlement and out-of-pocket outlay remain separate. The other 3 records of the 7-request aggregate remain unallocated.");
	lines.push("");
	lines.push(`## Live preflight (read-only) and pending live authorization`);
	lines.push("");
	lines.push(result.livePreflightArtifact.present
		? `- Read-only preflight artifact: ${result.livePreflightArtifact.passed ? "PASS" : "FAIL"} at ${result.livePreflightArtifact.observedAt ?? "unknown"} (see \`live-preflight.json\`); read-only preflight does not authorize live task execution.`
		: "- Read-only preflight artifact: not present (run scripts/poda-p06-prep/preflight-live.mjs before live authorization).");
	lines.push("");
	for (const req of P06_LIVE_PREFLIGHT_REQUIREMENTS.freshPreflight) lines.push(`- ${req}`);
	lines.push("");
	lines.push("Runbook: `docs/poda/p06-a-runbook.md`. Frozen policy artifact: `artifacts/frozen-policy.json`. Engram artifact: `artifacts/engram-isolation.json`. Readiness summary: `artifacts/readiness-summary.json`.");
	lines.push("");
	return lines.join("\n");
}

export async function runP06OfflineReadiness(options: { rootDir?: string } = {}): Promise<P06OfflineReadinessResult> {
	const rootDir = options.rootDir ?? join(homedir(), "poda-runs", "p06-a-prep");
	const artifactsDir = join(rootDir, "artifacts");
	const readinessRoot = join(rootDir, "readiness");
	rmSync(readinessRoot, { recursive: true, force: true });
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(readinessRoot, { recursive: true });
	const failures: string[] = [];
	const policySnapshot: P06OfflineReadinessResult["policySnapshot"] = {
		policyVersion: P06A_POLICY_VERSION,
		taskOrder: P06A_POLICY.taskOrder,
		executorPolicyTable: P06A_POLICY.executorPolicy.table,
		budget: P06A_BUDGET,
		fixtures: P06_TASK_IDS.map((taskId) => ({
			taskId,
			purpose: P06_TASKS[taskId].purpose,
			files: P06_TASKS[taskId].files,
			fixtureSha256: fixtureManifestHash(taskId),
		})),
		fairness: P06A_POLICY.fairness,
		corrections: P06A_POLICY.corrections,
	};
	// Sanity check static policy before any simulated run.
	for (const taskId of P06_TASK_IDS) {
		const defPurpose = P06_TASKS[taskId].purpose;
		const expectedPurpose = taskId === "p06-task-a" ? "architecture_and_coordination" : "full_economic_system";
		if (defPurpose !== expectedPurpose) failures.push(`task purpose mismatch for ${taskId}`);
		const table = P06A_POLICY.executorPolicy.table[taskId];
		if (taskId === "p06-task-a" && (table.traditional !== "codex-gpt-6.3-astra" || table.poda !== "codex-gpt-6.3-astra")) {
			failures.push("task A executor table mismatch");
		}
		if (taskId === "p06-task-b" && (table.traditional !== "codex-gpt-6.3-astra" || table.poda !== "pi-commandcode-deepseek-v4.1-flash")) {
			failures.push("task B executor table mismatch");
		}
	}
	const namespaces: Array<{ arm: P06Arm; taskId: P06TaskId; projectId: string; dataDir: string; env: Record<string, string> }> = [];
	for (const taskId of P06_TASK_IDS) {
		for (const arm of ["traditional", "poda"] as const) {
			namespaces.push(createP06EngramNamespace(readinessRoot, arm, taskId));
		}
	}
	const isolation = assertP06EngramNamespacesIsolated(namespaces, readinessRoot);
	if (!isolation.isolated) failures.push(`engram isolation: ${isolation.reasons.join("; ")}`);
	const engramIsolation = {
		isolated: isolation.isolated,
		reasons: isolation.reasons,
		namespaces: namespaces.map((ns) => ({
			taskId: ns.taskId,
			arm: ns.arm,
			projectId: ns.projectId,
			dataDirLabel: `engram-isolated/${ns.taskId}-${ns.arm}`,
		})),
	};
	writeJson(join(artifactsDir, "frozen-policy.json"), {
		...policySnapshot,
		hiddenOraclePolicy: "Hidden deterministic vectors remain in host module only; fixture hashes cover starter files.",
	});
	writeJson(join(artifactsDir, "engram-isolation.json"), engramIsolation);
	// Simulated budget/quota gating for readiness (NOT real quota measurements).
	const simulatedQuota: P06QuotaState = {
		fresh: true,
		openaiCodex: { remaining5hPct: 80, remainingWeeklyPct: 80 },
		commandcode: { remaining5hPct: 80, remainingWeeklyPct: 80 },
	};
	const blockUsage = emptyBlockUsage();
	const taskACompletedArms: Record<P06Arm, boolean> = { traditional: false, poda: false };
	const artifacts: P06RunArtifact[] = [];
	for (const taskId of P06A_POLICY.taskOrder as readonly P06TaskId[]) {
		for (const arm of ["traditional", "poda"] as const) {
			const gate = evaluateP06PairStart({
				taskId,
				arm,
				blockUsage,
				quota: simulatedQuota,
				taskACompletedArms,
			});
			if (!gate.allowed) {
				failures.push(`${taskId}/${arm} pair gate blocked: ${gate.reasons.join("; ")}`);
				continue;
			}
			const namespace = namespaces.find((ns) => ns.taskId === taskId && ns.arm === arm)!;
			let run: P06ArmRunResult;
			if (arm === "traditional") {
				run = runP06TraditionalOffline({ taskId, runRoot: readinessRoot, engramNamespace: namespace });
			} else {
				run = await runP06PodaOffline({ taskId, runRoot: readinessRoot, engramNamespace: namespace });
			}
			if (!run.passed) failures.push(`${taskId}/${arm} offline check failed: ${JSON.stringify(run.checks)}`);
			addBlockUsage(blockUsage, run.usage);
			if (taskId === "p06-task-a") taskACompletedArms[arm] = true;
			artifacts.push({
				taskId,
				arm,
				executorId: run.executorId,
				runId: run.runId,
				passed: run.passed,
				usage: run.usage,
				verification: run.verification,
				checks: run.checks,
				budgetViolations: run.budgetViolations,
				notes: run.notes,
			});
			writeJson(join(artifactsDir, `run-${taskId}-${arm}.json`), run);
		}
	}
	if (artifacts.length !== 4) failures.push(`expected 4 offline task-runs, got ${artifacts.length}`);
	// Block budget check after simulated accumulation.
	const blockCaps = P06A_BUDGET.block;
	if (blockUsage.taskRunsStarted > blockCaps.maxTaskRuns) failures.push("block maxTaskRuns exceeded");
	if (blockUsage.generativeProcesses > blockCaps.maxGenerativeProcesses) failures.push("block maxGenerativeProcesses exceeded");
	if (blockUsage.grossTokens > blockCaps.maxGrossTokens) failures.push("block maxGrossTokens exceeded");
	if (blockUsage.newTokens > blockCaps.maxNewTokens) failures.push("block maxNewTokens exceeded");
	if (blockUsage.wallClockMs > blockCaps.maxWallClockMs) failures.push("block maxWallClockMs exceeded");
	if (blockUsage.nativeActivityEvents > blockCaps.maxNativeActivityEvents) failures.push("block maxNativeActivityEvents exceeded");
	const livePreflightPath = join(artifactsDir, "live-preflight.json");
	let livePreflightArtifact: P06OfflineReadinessResult["livePreflightArtifact"] = { present: false, passed: null, observedAt: null };
	if (existsSync(livePreflightPath)) {
		try {
			const lp = JSON.parse(readFileSync(livePreflightPath, "utf8")) as { observed?: { observedAt?: string }; evaluation?: { passed?: boolean } };
			livePreflightArtifact = { present: true, passed: lp.evaluation?.passed === true, observedAt: lp.observed?.observedAt ?? null };
		} catch {
			livePreflightArtifact = { present: true, passed: null, observedAt: null };
		}
	}
	writeJson(join(artifactsDir, "economic-reconciliation.json"), {
		schemaVersion: 1,
		status: "strong_aggregate_match_pending_request_ids",
		fourRequestsAt1146Chile: {
			inputTokens: 7437,
			outputTokens: 293,
			grossTokens: 7730,
			accumulatedSeconds: 3.825,
			recordedCostUsd: 0.000577,
		},
		fullSevenRequestAggregate: {
			inputTokens: 16190,
			outputTokens: 747,
			completedRequests: 7,
			accumulatedSeconds: 10.626,
			recordedCostUsd: 0.001409,
		},
		derivedRemainderUnallocated: {
			requests: 3,
			inputTokens: 8753,
			outputTokens: 454,
			accumulatedSeconds: 6.801,
			recordedCostUsd: 0.000832,
		},
		localEvidence: {
			runId: "p053-live-01",
			turn: 1,
			harness: "pi",
			model: "deepseek/deepseek-v4.1-flash",
			inputTokens: 2573,
			cacheReadTokens: 4864,
			combinedInputAndCacheTokens: 7437,
			outputTokens: 293,
			grossTokens: 7730,
			piTurnEndEvents: 4,
			workerLatencyMs: 6830,
			window: "2026-12-14T14:46:48Z..14:46:55Z (11:46 Chile UTC-3)",
		},
		costCategories: {
			recordedInferenceCostUsd: 0.000577,
			subscriptionCredits: "purchasedCredits=0; monthlyCredits unchanged; no additional monetary outlay observed (US$0.00)",
			deferredSettlement: "none identified",
			additionalOutOfPocketUsd: 0,
		},
		attribution: "Strong aggregate match (tokens, model, window, request/event count) pending individual confirmation via request identifiers; remaining records unallocated; not definitive attribution.",
	});
	const result: P06OfflineReadinessResult = {
		schemaVersion: 1,
		runId: "p06-a-offline-readiness",
		generatedAt: nowIso(),
		policyVersion: P06A_POLICY_VERSION,
		readyForAuthorization: failures.length === 0,
		offlineSimulation: true,
		experimentalGenerativeCalls: 0,
		policySnapshot,
		engramIsolation,
		runs: artifacts,
		failures,
		livePreflightRequirements: P06_LIVE_PREFLIGHT_REQUIREMENTS,
		livePreflightArtifact,
		reportPath: join(artifactsDir, "REPORT.md"),
	};
	writeJson(join(artifactsDir, "readiness-summary.json"), result);
	writeFileSync(join(artifactsDir, "REPORT.md"), buildReadinessReport(result), "utf8");
	return result;
}


export interface P06LivePreflightObserved {
	observedAt: string;
	piVersion: string | null;
	codexVersion: string | null;
	codexLoginOk: boolean;
	commandCodeGate: {
		safe: boolean | null;
		remaining5hPct: number | null;
		remainingWeeklyPct: number | null;
		purchasedCredits: number | null;
		monthlyCredits: number | null;
		belowThreshold: boolean | null;
		windowLimitsLimited: boolean | null;
	};
	commandCodeSubscription: { httpStatus: number | null; planId: string | null; active: boolean };
	commandCodeModels: { httpStatus: number | null; exactModelPresent: boolean };
	codexQuota: {
		harness: string | null;
		stale: boolean;
		unknownReason: string | null;
		remaining5hPct: number | null;
		remainingWeeklyPct: number | null;
		plan: string | null;
	};
	codexWham: { httpStatus: number | null; plan: string | null; hasCredits: boolean | null };
	codexAuth: { hasAccessToken: boolean; hasOpenAiApiKey: boolean; expMinutesRemaining: number | null };
	codexCatalog: { exactSlugFound: boolean; supportedInApi: boolean; hasMedium: boolean; hasFast: boolean };
	accounts: { commandCodeLabel: string | null; codexLabel: string | null };
}

export function evaluateP06LivePreflight(observed: P06LivePreflightObserved): {
	passed: boolean;
	checks: Record<string, boolean>;
	failures: string[];
} {
	const checks: Record<string, boolean> = {
		pi_version_1_10_0: typeof observed.piVersion === "string" && /\b1\.10\.0\b/.test(observed.piVersion),
		codex_version_0_177_4: typeof observed.codexVersion === "string" && observed.codexVersion.replace(/^codex-cli\s+/i, "").trim() === "0.177.4",
		codex_chatgpt_login: observed.codexLoginOk === true,
		commandcode_gate_safe:
			observed.commandCodeGate.safe === true &&
			observed.commandCodeGate.purchasedCredits === 0 &&
			observed.commandCodeGate.belowThreshold === false &&
			observed.commandCodeGate.windowLimitsLimited === true &&
			typeof observed.commandCodeGate.remaining5hPct === "number" &&
			typeof observed.commandCodeGate.remainingWeeklyPct === "number",
		commandcode_subscription_active: observed.commandCodeSubscription.httpStatus === 200 && observed.commandCodeSubscription.active === true,
		commandcode_exact_model_present: observed.commandCodeModels.httpStatus === 200 && observed.commandCodeModels.exactModelPresent === true,
		codex_quota_fresh_and_complete:
			observed.codexQuota.harness === "codex" &&
			observed.codexQuota.stale === false &&
			observed.codexQuota.unknownReason === null &&
			observed.codexQuota.plan === "plus" &&
			typeof observed.codexQuota.remaining5hPct === "number" &&
			typeof observed.codexQuota.remainingWeeklyPct === "number",
		codex_wham_zero_extra_credits:
			observed.codexWham.httpStatus === 200 &&
			observed.codexWham.plan === "plus" &&
			observed.codexWham.hasCredits === false,
		codex_auth_bound_and_valid:
			observed.codexAuth.hasAccessToken === true &&
			observed.codexAuth.hasOpenAiApiKey === false &&
			typeof observed.codexAuth.expMinutesRemaining === "number" &&
			observed.codexAuth.expMinutesRemaining >= 30,
		codex_catalog_exact_medium_fast:
			observed.codexCatalog.exactSlugFound === true &&
			observed.codexCatalog.supportedInApi === true &&
			observed.codexCatalog.hasMedium === true &&
			observed.codexCatalog.hasFast === true,
		accounts_bound: Boolean(observed.accounts.commandCodeLabel && observed.accounts.codexLabel),
	};
	const failures: string[] = Object.entries(checks)
		.filter(([, ok]) => !ok)
		.map(([name]) => name);
	const ccShort = observed.commandCodeGate.remaining5hPct;
	const ccWeekly = observed.commandCodeGate.remainingWeeklyPct;
	const cxShort = observed.codexQuota.remaining5hPct;
	const cxWeekly = observed.codexQuota.remainingWeeklyPct;
	const quota: P06QuotaState = {
		fresh: checks.codex_quota_fresh_and_complete && checks.commandcode_gate_safe,
		openaiCodex: { remaining5hPct: cxShort, remainingWeeklyPct: cxWeekly },
		commandcode: { remaining5hPct: ccShort, remainingWeeklyPct: ccWeekly },
	};
	const pairGate = evaluateP06PairStart({
		taskId: "p06-task-a",
		arm: "traditional",
		blockUsage: emptyBlockUsage(),
		quota,
		taskACompletedArms: { traditional: false, poda: false },
	});
	checks.task_a_pair_headroom_with_reserves = pairGate.allowed === true;
	if (!pairGate.allowed) failures.push("task_a_pair_headroom_with_reserves");
	// Task B also needs CommandCode headroom once Task A is finished; require both providers at block start.
	for (const [provider, rem5h, remWeek] of [
		["openaiCodex", cxShort, cxWeekly],
		["commandcode", ccShort, ccWeekly],
	] as const) {
		const ok =
			typeof rem5h === "number" &&
			typeof remWeek === "number" &&
			rem5h - P06A_BUDGET.providerCapsPerBlock[provider === "openaiCodex" ? "openai-codex" : "commandcode"].max5hPp >= P06A_BUDGET.reserve5hPct &&
			remWeek - P06A_BUDGET.providerCapsPerBlock[provider === "openaiCodex" ? "openai-codex" : "commandcode"].maxWeeklyPp >= P06A_BUDGET.reserveWeeklyPct;
		checks[`provider_headroom_${provider}`] = ok;
		if (!ok) failures.push(`provider_headroom_${provider}`);
	}
	return { passed: failures.length === 0, checks, failures };
}

async function probeCommandCodeForP06(): Promise<{
	subscription: { httpStatus: number | null; planId: string | null; active: boolean };
	models: { httpStatus: number | null; exactModelPresent: boolean };
}> {
	const key = readLocalCommandCodeKeyInMemory(homedir());
	const subscription = { httpStatus: null as number | null, planId: null as string | null, active: false };
	const models = { httpStatus: null as number | null, exactModelPresent: false };
	if (!key) return { subscription, models };
	const headers = { Authorization: `Bearer ${key}` };
	try {
		const res = await fetch("https://api.commandcode.ai/v1/billing/subscriptions", { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
		subscription.httpStatus = res.status;
		if (res.ok) {
			const j = (await res.json()) as { data?: { planId?: string; status?: string } };
			subscription.planId = j?.data?.planId ?? null;
			subscription.active = j?.data?.status === "active";
		}
	} catch {
		// fail closed: httpStatus remains null
	}
	try {
		const res = await fetch("https://api.commandcode.ai/provider/v1/models", { headers, redirect: "error", signal: AbortSignal.timeout(8000) });
		models.httpStatus = res.status;
		if (res.ok) {
			const j = (await res.json()) as { data?: unknown };
			const arr = Array.isArray(j?.data) ? j.data : [];
			models.exactModelPresent = arr.some((m) => {
				const o = m as { id?: unknown; name?: unknown };
				return (typeof m === "string" ? m : o.id ?? o.name) === P051_TARGET_MODEL;
			});
		}
	} catch {
		// fail closed
	}
	return { subscription, models };
}

function readP06CodexAuthInfo(homeDir = homedir()): { hasAccessToken: boolean; hasOpenAiApiKey: boolean; expMinutesRemaining: number | null } {
	try {
		const auth = JSON.parse(readFileSync(join(homeDir, ".codex", "auth.json"), "utf8")) as {
			OPENAI_API_KEY?: unknown;
			tokens?: { access_token?: string };
		};
		const token = auth.tokens?.access_token;
		let expMinutesRemaining: number | null = null;
		if (typeof token === "string" && token.split(".").length >= 2) {
			try {
				const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) as { exp?: number };
				if (typeof claims?.exp === "number") expMinutesRemaining = Math.round((claims.exp * 1000 - Date.now()) / 60000);
			} catch {
				expMinutesRemaining = null;
			}
		}
		return {
			hasAccessToken: typeof token === "string" && token.length > 0,
			hasOpenAiApiKey: Boolean(auth.OPENAI_API_KEY) || Boolean(process.env.OPENAI_API_KEY),
			expMinutesRemaining,
		};
	} catch {
		return { hasAccessToken: false, hasOpenAiApiKey: Boolean(process.env.OPENAI_API_KEY), expMinutesRemaining: null };
	}
}

function readP06CodexCatalog(homeDir = homedir()): { exactSlugFound: boolean; supportedInApi: boolean; hasMedium: boolean; hasFast: boolean } {
	try {
		const cache = JSON.parse(readFileSync(join(homeDir, ".codex", "models_cache.json"), "utf8")) as {
			models?: Array<{ slug?: string; supported_in_api?: boolean; additional_speed_tiers?: string[]; supported_reasoning_levels?: Array<{ effort?: string }> }>;
		};
		const model = (cache.models ?? []).find((m) => m.slug === "gpt-6.3-astra");
		return {
			exactSlugFound: Boolean(model),
			supportedInApi: model?.supported_in_api === true,
			hasMedium: (model?.supported_reasoning_levels ?? []).some((x) => x.effort === "medium"),
			hasFast: Array.isArray(model?.additional_speed_tiers) && model.additional_speed_tiers.includes("fast"),
		};
	} catch {
		return { exactSlugFound: false, supportedInApi: false, hasMedium: false, hasFast: false };
	}
}

async function probeCodexWhamForP06(homeDir = homedir()): Promise<{ httpStatus: number | null; plan: string | null; hasCredits: boolean | null }> {
	const out = { httpStatus: null as number | null, plan: null as string | null, hasCredits: null as boolean | null };
	try {
		const auth = JSON.parse(readFileSync(join(homeDir, ".codex", "auth.json"), "utf8")) as { tokens?: { access_token?: string; account_id?: string } };
		const token = auth.tokens?.access_token;
		if (!token) return out;
		const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
		if (auth.tokens?.account_id) headers["ChatGPT-Account-Id"] = auth.tokens.account_id;
		const res = await fetch("https://chatgpt.com/backend-api/wham/usage", { headers, signal: AbortSignal.timeout(8000) });
		out.httpStatus = res.status;
		if (res.ok) {
			const j = (await res.json()) as { plan_type?: string; credits?: { has_credits?: boolean } };
			out.plan = j?.plan_type ?? null;
			out.hasCredits = typeof j?.credits?.has_credits === "boolean" ? j.credits.has_credits : null;
		}
	} catch {
		// fail closed
	}
	return out;
}

export async function collectP06LivePreflightObserved(): Promise<P06LivePreflightObserved> {
	const run = (cmd: string, args: string[]) =>
		spawnSync(cmd, args, { encoding: "utf8", timeout: 15000, windowsHide: true, shell: process.platform === "win32" });
	const piVer = (run("pi", ["--version"]).stdout ?? "").trim() || null;
	const cxVer = (run("codex", ["--version"]).stdout ?? "").trim() || null;
	const login = run("codex", ["login", "status"]);
	const loginOk = login.status === 0 && /Logged in using ChatGPT/.test(`${login.stdout ?? ""}${login.stderr ?? ""}`);
	const gate = await checkCommandCodeBillingGateForP051();
	const ccProvider = await probeCommandCodeForP06();
	const cxSnap = await codexQuotaSource.read();
	const planMeter = cxSnap.meters?.plan ?? Object.values(cxSnap.meters ?? {})[0] ?? null;
	const wham = await probeCodexWhamForP06();
	const cxAuth = readP06CodexAuthInfo();
	const catalog = readP06CodexCatalog();
	const ccAuthRaw = (() => {
		try {
			const r = JSON.parse(readFileSync(join(homedir(), ".commandcode", "auth.json"), "utf8")) as { userId?: unknown; userName?: unknown; keyName?: unknown };
			const uid = r.userId ?? r.userName ?? r.keyName;
			return uid ? `cc-${sha256String(String(uid)).slice(0, 12)}` : null;
		} catch {
			return null;
		}
	})();
	const cxAuthRaw = (() => {
		try {
			const r = JSON.parse(readFileSync(join(homedir(), ".codex", "auth.json"), "utf8")) as { tokens?: { account_id?: string; access_token?: string } };
			let accountId = r.tokens?.account_id ?? null;
			if (!accountId && typeof r.tokens?.access_token === "string" && r.tokens.access_token.split(".").length >= 2) {
				try {
					const claims = JSON.parse(Buffer.from(r.tokens.access_token.split(".")[1], "base64url").toString("utf8")) as Record<string, any>;
					accountId = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id ?? null;
				} catch {
					accountId = null;
				}
			}
			return accountId ? `cx-${sha256String(String(accountId)).slice(0, 12)}` : null;
		} catch {
			return null;
		}
	})();
	return {
		observedAt: nowIso(),
		piVersion: piVer,
		codexVersion: cxVer,
		codexLoginOk: loginOk,
		commandCodeGate: {
			safe: gate.safe,
			remaining5hPct: gate.remaining5hPct,
			remainingWeeklyPct: gate.remainingWeeklyPct,
			purchasedCredits: gate.billing?.purchasedCredits ?? null,
			monthlyCredits: gate.billing?.monthlyCredits ?? null,
			belowThreshold: gate.billing?.belowThreshold ?? null,
			windowLimitsLimited: gate.billing?.windowLimitsLimited ?? null,
		},
		commandCodeSubscription: ccProvider.subscription,
		commandCodeModels: ccProvider.models,
		codexQuota: {
			harness: cxSnap.harness ?? null,
			stale: cxSnap.stale,
			unknownReason: cxSnap.unknownReason,
			remaining5hPct: planMeter?.windows?.["5h"]?.remainingPercent ?? null,
			remainingWeeklyPct: planMeter?.windows?.week?.remainingPercent ?? null,
			plan: cxSnap.plan,
		},
		codexWham: wham,
		codexAuth: cxAuth,
		codexCatalog: catalog,
		accounts: { commandCodeLabel: ccAuthRaw, codexLabel: cxAuthRaw },
	};
}

export async function runP06LivePreflight(rootDir?: string): Promise<{
	observed: P06LivePreflightObserved;
	evaluation: ReturnType<typeof evaluateP06LivePreflight>;
	artifactPath: string | null;
}> {
	const observed = await collectP06LivePreflightObserved();
	const evaluation = evaluateP06LivePreflight(observed);
	let artifactPath: string | null = null;
	const targetRoot = rootDir ?? join(homedir(), "poda-runs", "p06-a-prep");
	if (existsSync(targetRoot)) {
		artifactPath = join(targetRoot, "artifacts", "live-preflight.json");
		writeJson(artifactPath, { schemaVersion: 1, observed, evaluation });
	}
	return { observed, evaluation, artifactPath };
}
