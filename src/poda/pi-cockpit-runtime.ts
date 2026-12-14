/**
 * PODA P05.2 — Interactive Pi v1.10.0 Cockpit Runtime, Extension Entry Generator & Launcher.
 *
 * Strictly enforces:
 * - Zero global `~/.pi/agent` mutations (`createIsolatedCockpitAgentDir` + `--agent-dir` + `--no-extensions`).
 * - Zero generative credentials inside the cockpit process (`buildSanitizedCockpitEnv` + `PI_OFFLINE=1`).
 * - Reuses `PodaController`, existing executors, native session persistence, and backpack planning
 *   without inventing a second orchestrator or session store.
 * - Keeps P05.1 cache continuity evidence & P06 baseline reference non-binding and separated from predictors.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { unwrapCmdExecutable } from "../cmdline.js";
import { packageRoot } from "../version.js";
import type { DataClass, ProviderCachePricing } from "../routing-advisor.js";
import { computeCacheSwitchEconomics } from "../routing-advisor.js";
import {
	auditCockpitIsolationEnvironment,
	buildSanitizedCockpitEnv,
	createIsolatedCockpitAgentDir,
	P051_CONTINUITY_EVIDENCE,
	P06_OPERATOR_BASELINE_REFERENCE,
	auditHistoricalStockS0Mismatch,
	classifyObservedToolSurface,
	describeBillingVariationObservation,
} from "./pi-cockpit-extension.js";
import { scanDirectoryForCredentialLeaks } from "./stores.js";

export {
	P051_CONTINUITY_EVIDENCE,
	P06_OPERATOR_BASELINE_REFERENCE,
	auditHistoricalStockS0Mismatch,
	classifyObservedToolSurface,
	describeBillingVariationObservation,
};

export type PiCockpitExecutorMode = "dry_run" | "simulated_stub";

export interface PiCockpitSessionConfigSpec {
	schemaVersion: 1;
	conversationId: string;
	projectId: string;
	workspacePath: string;
	stateRootDir: string;
	cockpitPiAgentDir: string;
	cockpitUiSessionDir: string;
	homeDir?: string;
	dryRun: boolean;
	dataClassFloor: DataClass;
	requireZdrForPrivate: boolean;
	executorMode: PiCockpitExecutorMode;
	budgetSummary: string;
	simulateControllerFailure?: boolean;
	simulatedNativeSessionId?: string;
	simulatedResponseText?: string;
	/** Optional candidate billing/privacy policy mode for fail-closed D1-D3 checks. */
	privateProviderZdrVerified?: boolean;
}

export interface PiCockpitLaunchDescriptor {
	spec: PiCockpitSessionConfigSpec;
	configPath: string;
	extensionEntryPath: string;
	command: string;
	args: string[];
	env: Record<string, string>;
	isolationAudit: ReturnType<typeof auditCockpitIsolationEnvironment>;
	reproducibleCommandLine: string;
}

export interface CockpitZeroInferenceVerification {
	verifiedZeroCockpitInferences: boolean;
	inspectedSessionFiles: number;
	nativeAssistantMessages: number;
	providerUsageEvents: number;
	cockpitCredentialLeaks: number;
	reasons: string[];
}

function resolveDistModuleUrl(relFromRepoRoot: string): string {
	const rootDir = packageRoot() ?? process.cwd();
	return pathToFileURL(join(rootDir, "dist", relFromRepoRoot)).href;
}

/**
 * Emits a self-contained ESM Pi extension entrypoint (`export default function (pi)`)
 * backed strictly by existing `PodaController` + `PiExtensionCockpitAdapter`.
 * Zero credentials or API keys are ever written into this file.
 */
export function writePiCockpitExtensionEntryModule(outPath: string): string {
	const controllerUrl = resolveDistModuleUrl("src/poda/controller.js");
	const adaptersUrl = resolveDistModuleUrl("src/poda/adapters.js");
	const cliCockpitUrl = resolveDistModuleUrl("src/poda/cli-cockpit.js");
	const iduDoUrl = resolveDistModuleUrl("src/idu-do.js");
	const ecoUrl = resolveDistModuleUrl("src/poda/ecosystem-catalog.js");
	const advisorUrl = resolveDistModuleUrl("src/routing-advisor.js");
	const extUrl = resolveDistModuleUrl("src/poda/pi-cockpit-extension.js");

	const code = `// Auto-generated PODA P05.2 Pi v1.10.0 Extension Bridge (0 cockpit LLM calls, no secrets)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PodaController } from ${JSON.stringify(controllerUrl)};
import { DryRunPlanningExecutorAdapter } from ${JSON.stringify(adaptersUrl)};
import { buildDefaultDryRunCandidates } from ${JSON.stringify(cliCockpitUrl)};
import { createDefaultControlPlaneAuthority } from ${JSON.stringify(iduDoUrl)};
import { discoverEcosystemCatalog } from ${JSON.stringify(ecoUrl)};
import { DEFAULT_ADVISOR_POLICY } from ${JSON.stringify(advisorUrl)};
import { auditCockpitIsolationEnvironment, PiExtensionCockpitAdapter } from ${JSON.stringify(extUrl)};

function loadSpec() {
  const cfgPath = process.env.PODA_COCKPIT_SESSION_CONFIG;
  if (!cfgPath || !existsSync(cfgPath)) {
    throw new Error("Missing PODA_COCKPIT_SESSION_CONFIG path for PODA Pi cockpit.");
  }
  return JSON.parse(readFileSync(cfgPath, "utf8"));
}

function buildCandidatesForSpec(spec) {
  const cands = buildDefaultDryRunCandidates();
  if (spec.privateProviderZdrVerified === false) {
    return cands.map((c) => c.routeClass === "R1_SINGLE_EXECUTOR"
      ? {
          ...c,
          privacy: {
            ...c.privacy,
            training: "unknown",
            retention: "unknown",
            policyVerified: false,
          },
        }
      : c);
  }
  return cands;
}

function buildExecutorsForSpec(spec) {
  if (spec.executorMode === "simulated_stub") {
    const simExec = (harness) => ({
      adapterId: \`sim:\${harness}-cockpit\`,
      harness,
      cliVersion: "1.10.0",
      dryRunSafe: true,
      canApproveSecurity: false,
      async execute(plan) {
        const natId = plan.nativeSessionId || spec.simulatedNativeSessionId || \`nat-\${harness}-\${spec.conversationId}\`;
        if (plan.authorizedSessionDir) {
          mkdirSync(plan.authorizedSessionDir, { recursive: true });
          writeFileSync(
            join(plan.authorizedSessionDir, \`\${natId}.jsonl\`),
            JSON.stringify({ type: "session", id: natId, harness, dryRun: plan.dryRun }) + "\\n",
            "utf8",
          );
        }
        return {
          ok: true,
          provenance: "simulated_adapter",
          outcomeUnknown: false,
          nativeSessionId: natId,
          summary: spec.simulatedResponseText || \`[Simulated \${harness}] Handled: \${plan.prompt.slice(0, 80)}\`,
          changedFiles: [],
          commitRef: null,
          observedCacheWarmth: plan.resumed ? "observed_warm" : "observed_cold",
          observedCacheReuseRatio: plan.resumed ? 0.8959 : 0.0,
          firstStepCacheReuseRatio: plan.resumed ? 0.8959 : 0.0,
          cacheReuseDenominatorKind: "pi_additive",
          observedPrefixTokens: 1200,
          observedCacheReadTokens: plan.resumed ? 900 : 0,
          observedCacheWriteTokens: 0,
          observedInputTokens: 300,
          observedOutputTokens: 120,
          observedReasoningTokens: 0,
          observedGrossTokens: plan.resumed ? 1320 : 420,
          observedNewTokens: 420,
          processTermination: "completed",
          interruptionCause: null,
          capsuleIsolation: "stock_with_residuals",
          capsuleResiduals: ["simulated offline transport"],
          agentProcessesStarted: 1,
          streamStepEventsObserved: 2,
          streamEventKind: "pi_turn_end",
          observedModelInferences: null,
          inferenceCountSemantics: "simulated_only",
          meteredCostUsd: 0,
          additionalMonetarySpendUsd: 0,
          apiEquivalentUsd: 0,
          quotaDelta: null,
          latencyMs: 5,
        };
      },
    });
    return { pi: simExec("pi"), codex: simExec("codex") };
  }
  return {
    pi: new DryRunPlanningExecutorAdapter({ harness: "pi", cliVersion: "1.10.0" }),
    codex: new DryRunPlanningExecutorAdapter({ harness: "codex", cliVersion: "0.177.3" }),
  };
}

function buildControllerForSpec(spec, overrideConvId) {
  if (spec.simulateControllerFailure) {
    return null;
  }
  const convId = overrideConvId || spec.conversationId;
  const effectiveDryRun = spec.executorMode === "simulated_stub" ? false : spec.dryRun;
  const policy = {
    ...DEFAULT_ADVISOR_POLICY,
    requireZdrForPrivate: Boolean(spec.requireZdrForPrivate),
  };
  return new PodaController({
    conversationId: convId,
    projectId: spec.projectId,
    workspacePath: spec.workspacePath,
    stateRootDir: spec.stateRootDir,
    dryRun: effectiveDryRun,
    authority: createDefaultControlPlaneAuthority({
      projectId: spec.projectId,
      floorDataClass: spec.dataClassFloor,
      maxAllowedIntent: "write",
      policy,
    }),
    ecosystemCatalog: discoverEcosystemCatalog({
      projectId: spec.projectId,
      workspacePath: spec.workspacePath,
      homeDir: spec.homeDir,
    }),
    executors: buildExecutorsForSpec(spec),
  });
}

export default function podaCockpitExtension(pi) {
  const spec = loadSpec();
  const isolation = auditCockpitIsolationEnvironment(spec.cockpitPiAgentDir, process.env, spec.homeDir);
  if (!isolation.isolated || isolation.remainingProviderEnvKeys.length > 0) {
    throw new Error(\`Refusing cockpit start: unsafe cockpit isolation (\${isolation.reasons.join("; ")})\`);
  }

  const cands = buildCandidatesForSpec(spec);
  const candidatesById = new Map(cands.map((c) => [c.candidateId, c]));
  const controller = buildControllerForSpec(spec);

  const adapter = new PiExtensionCockpitAdapter({
    cockpitPiAgentDir: spec.cockpitPiAgentDir,
    homeDir: spec.homeDir,
    controller,
    candidatesById,
    budgetSummary: spec.budgetSummary,
    onResumeConversation: (targetConvId) => {
      try {
        return buildControllerForSpec(spec, targetConvId);
      } catch {
        return null;
      }
    },
    buildTurnInput: (prompt, turnNumber) => {
      const lower = prompt.toLowerCase();
      const canDirect = lower.includes("/direct") || lower.includes("status check");
      const reqPrivate = lower.includes("token=") || lower.includes("secret") || lower.includes("private");
      const requestedDataClass = lower.includes("d3") ? "D3" : reqPrivate ? "D2" : undefined;
      return {
        taskId: \`cockpit-turn-\${turnNumber}\`,
        requestedDataClass,
        taskClass: canDirect ? "lookup" : "small_edit",
        requiresWrite: !canDirect,
        divisible: false,
        canResolveWithDirectTool: canDirect,
        candidates: cands,
      };
    },
  });

  adapter.attach(pi);
}
`;
	mkdirSync(join(outPath, ".."), { recursive: true });
	writeFileSync(outPath, code, "utf8");
	return outPath;
}

export function preparePiCockpitLaunchDescriptor(params: {
	conversationId?: string;
	projectId?: string;
	workspacePath?: string;
	stateRootDir: string;
	cockpitRootDir?: string;
	homeDir?: string;
	dryRun?: boolean;
	dataClassFloor?: DataClass;
	requireZdrForPrivate?: boolean;
	executorMode?: PiCockpitExecutorMode;
	mode?: "interactive" | "rpc" | "print";
	initialMessage?: string;
	piCommand?: string;
	sourceEnv?: NodeJS.ProcessEnv | Record<string, string | undefined>;
	simulateControllerFailure?: boolean;
	privateProviderZdrVerified?: boolean;
	simulatedResponseText?: string;
	budgetSummary?: string;
}): PiCockpitLaunchDescriptor {
	const conversationId = params.conversationId?.trim() || "poda-pi-cockpit";
	const stateRootDir = resolve(params.stateRootDir);
	const cockpitBase = params.cockpitRootDir
		? resolve(params.cockpitRootDir)
		: join(stateRootDir, "cockpit", conversationId);
	const cockpitPiAgentDir = join(cockpitBase, "pi-agent-dir");
	const cockpitUiSessionDir = join(cockpitBase, "pi-ui-sessions");
	mkdirSync(cockpitBase, { recursive: true });
	mkdirSync(cockpitUiSessionDir, { recursive: true });

	const created = createIsolatedCockpitAgentDir(cockpitPiAgentDir, params.homeDir);
	if (created.credentialLeaks > 0) {
		throw new Error(`Cockpit agent dir leaked ${created.credentialLeaks} credential pattern(s).`);
	}

	const spec: PiCockpitSessionConfigSpec = {
		schemaVersion: 1,
		conversationId,
		projectId: params.projectId ?? "poda-cockpit",
		workspacePath: resolve(params.workspacePath ?? process.cwd()),
		stateRootDir,
		cockpitPiAgentDir,
		cockpitUiSessionDir,
		homeDir: params.homeDir,
		dryRun: params.dryRun ?? true,
		dataClassFloor: params.dataClassFloor ?? "D0",
		requireZdrForPrivate: params.requireZdrForPrivate ?? true,
		executorMode: params.executorMode ?? "dry_run",
		budgetSummary:
			params.budgetSummary ??
			(params.dryRun === false && params.executorMode === "simulated_stub"
				? "Simulated offline transport ($0.00, 0 real LLM calls)"
				: "Dry-run planning mode ($0.00, 0 real model calls)"),
		simulateControllerFailure: params.simulateControllerFailure,
		privateProviderZdrVerified: params.privateProviderZdrVerified,
		simulatedResponseText: params.simulatedResponseText,
	};

	const configPath = join(cockpitBase, "cockpit-session-config.json");
	writeFileSync(configPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
	const extensionEntryPath = writePiCockpitExtensionEntryModule(
		join(cockpitBase, "poda-cockpit-extension.mjs"),
	);

	const isolationAudit = auditCockpitIsolationEnvironment(
		cockpitPiAgentDir,
		params.sourceEnv ?? process.env,
		params.homeDir,
	);
	if (!isolationAudit.isolated || isolationAudit.remainingProviderEnvKeys.length > 0) {
		throw new Error(`Cockpit isolation check failed: ${isolationAudit.reasons.join("; ")}`);
	}

	const env: Record<string, string> = {
		...isolationAudit.sanitizedEnv,
		PODA_COCKPIT_SESSION_CONFIG: configPath,
	};

	const mode = params.mode ?? "interactive";
	const args: string[] = [
		"--agent-dir",
		cockpitPiAgentDir,
		"--session-dir",
		cockpitUiSessionDir,
		"--no-extensions",
		"-e",
		extensionEntryPath,
		"--no-skills",
		"--no-mcp",
		"--no-context-files",
		"--no-prompt-templates",
		"--no-themes",
		"--no-tools",
		"--no-approve",
	];
	if (mode === "rpc") {
		args.push("--mode", "rpc");
	} else if (mode === "print" && params.initialMessage) {
		args.push("-p", params.initialMessage);
	}

	const command = params.piCommand ?? "pi";
	const reproducibleCommandLine = [
		command,
		...args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)),
	].join(" ");

	return {
		spec,
		configPath,
		extensionEntryPath,
		command,
		args,
		env,
		isolationAudit,
		reproducibleCommandLine,
	};
}

/**
 * Spawns the isolated Pi v1.10.0 cockpit process cleanly (interactive stdio OR RPC pipes).
 * Strictly strips every provider credential before exec.
 */
export function spawnPiCockpitProcess(
	descriptor: PiCockpitLaunchDescriptor,
	options?: { stdio?: "inherit" | "pipe" },
): ChildProcess {
	if (!existsSync(descriptor.spec.workspacePath)) {
		throw new Error(`Cockpit workspacePath does not exist: "${descriptor.spec.workspacePath}"`);
	}
	const resolved = unwrapCmdExecutable(descriptor.command, descriptor.args);
	return spawn(resolved.command, resolved.args, {
		cwd: descriptor.spec.workspacePath,
		env: descriptor.env,
		stdio: options?.stdio ?? (descriptor.args.includes("rpc") ? "pipe" : "inherit"),
		shell: false,
	});
}

/**
 * Independently audits the Pi UI session directory after execution to prove
 * that the cockpit itself executed ZERO generative LLM calls or provider API turns.
 */
export function verifyCockpitZeroGenerativeRequests(
	cockpitUiSessionDir: string,
	cockpitPiAgentDir?: string,
): CockpitZeroInferenceVerification {
	const reasons: string[] = [];
	let inspectedSessionFiles = 0;
	let nativeAssistantMessages = 0;
	let providerUsageEvents = 0;

	if (existsSync(cockpitUiSessionDir)) {
		const files = readdirSync(cockpitUiSessionDir).filter((f) => f.endsWith(".jsonl"));
		inspectedSessionFiles = files.length;
		for (const f of files) {
			const lines = readFileSync(join(cockpitUiSessionDir, f), "utf8").split(/\r?\n/);
			for (const raw of lines) {
				const trimmed = raw.trim();
				if (!trimmed) continue;
				try {
					const parsed = JSON.parse(trimmed) as {
						type?: string;
						message?: { role?: string; provider?: string; api?: string; usage?: unknown };
					};
					if (parsed.type === "message" && parsed.message?.role === "assistant") {
						nativeAssistantMessages += 1;
						if (parsed.message.usage || parsed.message.provider || parsed.message.api) {
							providerUsageEvents += 1;
						}
					}
				} catch {
					// Ignore partial lines
				}
			}
		}
	}

	const cockpitCredentialLeaks = cockpitPiAgentDir
		? scanDirectoryForCredentialLeaks(cockpitPiAgentDir).length
		: 0;
	if (nativeAssistantMessages > 0) {
		reasons.push(`Observed ${nativeAssistantMessages} unauthorized native Pi assistant message(s) inside cockpit session.`);
	}
	if (providerUsageEvents > 0) {
		reasons.push(`Observed ${providerUsageEvents} provider usage event(s) inside cockpit UI session.`);
	}
	if (cockpitCredentialLeaks > 0) {
		reasons.push(`Detected ${cockpitCredentialLeaks} credential pattern(s) inside cockpit PI_CODING_AGENT_DIR.`);
	}

	return {
		verifiedZeroCockpitInferences:
			nativeAssistantMessages === 0 && providerUsageEvents === 0 && cockpitCredentialLeaks === 0,
		inspectedSessionFiles,
		nativeAssistantMessages,
		providerUsageEvents,
		cockpitCredentialLeaks,
		reasons,
	};
}

/**
 * Shadow advisory combining P05.1's continuity observations with deterministic `computeCacheSwitchEconomics`.
 * Never binds routing automatically and preserves `unknown !== 0`.
 */
export function evaluateCockpitContinuityEconomicsShadow(params: {
	prefixTokens: number | null;
	currentPricing?: ProviderCachePricing | null;
	targetPricing?: ProviderCachePricing | null;
	hotSwitchRequested: boolean;
}) {
	const switchEcon =
		params.currentPricing && params.targetPricing
			? computeCacheSwitchEconomics({
					prefixTokens: params.prefixTokens,
					currentPricing: params.currentPricing,
					targetPricing: params.targetPricing,
				})
			: null;
	return {
		shadowOnlyNonBinding: true as const,
		p051Evidence: P051_CONTINUITY_EVIDENCE,
		recommendation: params.hotSwitchRequested
			? "caution_prefix_cache_reset_expected"
			: "prefer_compatible_resume_when_capabilities_suffice",
		switchEconomics: switchEcon,
		rationale: params.hotSwitchRequested
			? "P05.1 observed Step-1 cache reset (89.59% -> 0.00%) on hot tool/system-prompt switch even when native session history remained intact; keep hot switches deliberate."
			: "P05.1 observed 89.59% Step-1 cache hit under compatible session resume (single exploratory sample, not universal pricing law).",
	};
}
