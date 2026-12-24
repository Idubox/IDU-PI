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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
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
import { resolvePilotsPiPackageDir } from "./pi-pilots.js";

export {
	P051_CONTINUITY_EVIDENCE,
	P06_OPERATOR_BASELINE_REFERENCE,
	auditHistoricalStockS0Mismatch,
	classifyObservedToolSurface,
	describeBillingVariationObservation,
};

export type PiCockpitExecutorMode = "dry_run" | "simulated_stub" | "live_pi_commandcode";

export interface PiCockpitSessionConfigSpec {
	schemaVersion: 1;
	conversationId: string;
	projectId: string;
	workspacePath: string;
	stateRootDir: string;
	cockpitPiAgentDir: string;
	cockpitUiSessionDir: string;
	cockpitNetAuditLogPath?: string;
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
	/** Non-secret metadata for explicitly authorized live Pi+CommandCode worker execution (P05.2-LIVE). */
	liveWorkerConfig?: {
		experimentRunId: string;
		iduHome: string;
		budgetLedgerPath: string;
		billingAuditLogPath: string;
		confirmedAccount: string;
		confirmedTariffAtUtc: string;
		confirmedTariffEvidence: string;
		baselineRemaining5hPct: number;
		baselineRemainingWeeklyPct: number;
		perTurnMaxGrossTokens: number;
		perTurnMaxNewTokens: number;
		perTurnMaxTurnEndEvents: number;
		perTurnMaxWallClockMs: number;
		totalMaxProcesses: number;
		totalMaxGrossTokens: number;
		totalMaxNewTokens: number;
		totalMaxTurnEndEvents: number;
		totalMaxWallClockMs: number;
		commandCodeMax5hPp: number;
		commandCodeMaxWeeklyPp: number;
		reserve5hPct: number;
		reserveWeeklyPct: number;
		/** P05.3 predefined executor schedule per turn. Absent = legacy Pi-only on every turn. */
		executorPlan?: Array<"pi" | "codex">;
		/** Private run directory for non-secret quota requests/responses to the external control plane. */
		controlPlaneQuotaDir?: string;
		quotaRequestTimeoutMs?: number;
		quotaMaxMeasurementAgeMs?: number;
		/** Deterministic verifier for the P05.3 synthetic D0 dispatch fixture. */
		verifierMode?: "p05.3-dispatch-d0";
		handoffMaxChars?: number | null;
		/** Test-only scripted CLI process (replaces the worker CLI; real adapters/gates still run, 0 inferences). */
		testOnlySimulatedTransport?: {
			pi?: { command: string; args: string[] };
			codex?: { command: string; args: string[] };
		};
		/** P05.3 second arm: existing isolated_codex_home adapter with GPT-6.3-Astra Medium Fast. */
		codex?: {
			cliVersion: string;
			confirmedAccount: string;
			confirmedTariffAtUtc: string;
			confirmedTariffEvidence: string;
			provider: string;
			endpoint: string;
			model: "gpt-6.3-astra";
			effort: "medium";
			serviceTier: "fast";
			budgetLedgerPath: string;
			billingAuditLogPath?: string;
			max5hPp: number;
			maxWeeklyPp: number;
			reserve5hPct: number;
			reserveWeeklyPct: number;
		};
	};
}

export interface PiCockpitLaunchDescriptor {
	spec: PiCockpitSessionConfigSpec;
	configPath: string;
	extensionEntryPath: string;
	networkAuditPreloadPath: string | null;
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
	networkAuditPreloadActive: boolean;
	fetchRebindPreservedCount?: number;
	blockedOutboundNetworkRequests: number;
	controllerBillingProbeCount: number;
	auditCoverageScope: "node_process_http_fetch_tls_net_not_os_firewall";
	auditDistinction: {
		cockpitRequestsBlocked: number;
		authorizedControllerBillingProbes: number;
		workerGenerativeRequestsTrackedSeparately: true;
	};
	auditLimitationNote: string;
	reasons: string[];
}

function resolveDistModuleUrl(relFromRepoRoot: string): string {
	const rootDir = packageRoot() ?? process.cwd();
	return pathToFileURL(join(rootDir, "dist", relFromRepoRoot)).href;
}

/**
 * Generates an independent Node `--import` network-audit preload injected ONLY into the
 * Pi cockpit host process (explicitly stripped from child workers by `real-executor.ts`).
 * Blocks and logs every outbound HTTP/HTTPS/fetch request from the cockpit host, permitting
 * only read-only `GET /v1/billing/*` control probes when `PODA_COCKPIT_NET_AUDIT_MODE === "live_allow_billing_get"`.
 */
export function writePiCockpitNetworkAuditPreload(outPath: string): string {
	const code = `// Auto-generated PODA P05.2/P05.2-R Cockpit Network Audit Preload (cockpit host process ONLY)
import { appendFileSync } from "node:fs";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const logPath = process.env.PODA_COCKPIT_NET_AUDIT_LOG;
const mode = process.env.PODA_COCKPIT_NET_AUDIT_MODE || "block_all";
const testLocalBillingRaw = process.env.PODA_COCKPIT_TEST_ALLOWED_LOCAL_BILLING_URL || "";

let testLocalBillingUrl = null;
if (mode === "live_allow_billing_get" && testLocalBillingRaw) {
  try {
    const parsed = new URL(testLocalBillingRaw);
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") &&
      parsed.pathname.startsWith("/v1/billing/")
    ) {
      testLocalBillingUrl = parsed;
    }
  } catch {
    testLocalBillingUrl = null;
  }
}

function record(entry) {
  if (!logPath) return;
  try {
    appendFileSync(logPath, JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, ...entry }) + "\\n", "utf8");
  } catch {
    // Best-effort audit write
  }
}

function isAllowedControlPlaneBillingGet(urlStr, method) {
  if (mode !== "live_allow_billing_get") return false;
  if ((method || "GET").toUpperCase() !== "GET") return false;
  try {
    const u = new URL(urlStr);
    if (
      u.protocol === "https:" &&
      u.hostname === "api.commandcode.ai" &&
      (u.pathname === "/v1/billing/credits" || u.pathname === "/v1/billing/subscriptions")
    ) {
      return true;
    }
    if (
      testLocalBillingUrl &&
      u.protocol === testLocalBillingUrl.protocol &&
      u.hostname === testLocalBillingUrl.hostname &&
      u.port === testLocalBillingUrl.port &&
      u.pathname === testLocalBillingUrl.pathname
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedRemoteSocketHost(host, port) {
  if (mode !== "live_allow_billing_get") return false;
  if (host === "api.commandcode.ai") return true;
  if (
    testLocalBillingUrl &&
    (host === "127.0.0.1" || host === "localhost") &&
    String(port || "") === String(testLocalBillingUrl.port)
  ) {
    return true;
  }
  return false;
}

function extractUrl(input, options) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  const opt = (input && typeof input === "object" ? input : options) || {};
  const proto = opt.protocol || "https:";
  const host = opt.hostname || opt.host || "unknown";
  const port = opt.port ? \`:\${opt.port}\` : "";
  const path = opt.path || "/";
  const hostHasPort = typeof host === "string" && host.includes(":");
  return \`\${proto}//\${host}\${hostHasPort ? "" : port}\${path}\`;
}

record({ type: "preload_initialized", mode });

// Preserve wrapper across post-preload globalThis.fetch assignments (e.g. Pi's undici.install() or wrapping interceptors)
const initialNodeFetch = typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null;
let underlyingFetch = initialNodeFetch;
let auditedFetchDepth = 0;
const auditedFetch = async (input, init) => {
  if (auditedFetchDepth > 0) {
    if (!initialNodeFetch) {
      throw new Error("COCKPIT_NETWORK_ERROR: no initial fetch available.");
    }
    return initialNodeFetch(input, init);
  }
  const target = typeof input === "string" ? input : (input instanceof URL ? input.href : String(input?.url ?? input));
  const method = (init?.method || (typeof input === "object" && input && "method" in input ? input.method : "GET") || "GET").toUpperCase();
  if (isAllowedControlPlaneBillingGet(target, method)) {
    record({ type: "controller_billing_quota_probe", via: "fetch", method, target });
    if (!underlyingFetch) {
      throw new Error("COCKPIT_NETWORK_ERROR: no underlying fetch available.");
    }
    auditedFetchDepth += 1;
    try {
      return await underlyingFetch(input, init);
    } finally {
      auditedFetchDepth -= 1;
    }
  }
  record({ type: "blocked_cockpit_request", via: "fetch", method, target });
  throw new Error(\`COCKPIT_NETWORK_FORBIDDEN: blocked \${method} \${target} inside PODA Pi cockpit host\`);
};

try {
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    enumerable: true,
    get() {
      return auditedFetch;
    },
    set(next) {
      if (typeof next === "function" && next !== auditedFetch) {
        underlyingFetch = next;
        record({ type: "fetch_rebind_preserved" });
      }
    },
  });
} catch {
  globalThis.fetch = auditedFetch;
}

// Track resolved IP -> hostname so raw net.Socket connects can attribute DNS targets honestly
const ipToHost = new Map();
const origDnsLookup = dns.lookup.bind(dns);
dns.lookup = function wrappedLookup(hostname, options, callback) {
  const cb = typeof options === "function" ? options : callback;
  const opts = typeof options === "function" ? undefined : options;
  const wrappedCb = (err, address, family) => {
    if (!err) {
      if (Array.isArray(address)) {
        for (const a of address) {
          if (a && typeof a.address === "string") ipToHost.set(a.address, String(hostname));
        }
      } else if (typeof address === "string") {
        ipToHost.set(address, String(hostname));
      }
    }
    return cb(err, address, family);
  };
  return opts !== undefined ? origDnsLookup(hostname, opts, wrappedCb) : origDnsLookup(hostname, wrappedCb);
};

for (const [modName, mod] of [["http", http], ["https", https]]) {
  const origReq = mod.request.bind(mod);
  const origGet = mod.get.bind(mod);
  mod.request = function wrappedRequest(input, options, cb) {
    const target = extractUrl(input, options);
    const method = ((typeof options === "object" && options?.method) || (typeof input === "object" && !(input instanceof URL) && input?.method) || "GET").toUpperCase();
    if (isAllowedControlPlaneBillingGet(target, method)) {
      record({ type: "controller_billing_quota_probe", via: modName, method, target });
      return origReq(input, options, cb);
    }
    record({ type: "blocked_cockpit_request", via: modName, method, target });
    throw new Error(\`COCKPIT_NETWORK_FORBIDDEN: blocked \${modName}.request \${method} \${target} inside PODA Pi cockpit host\`);
  };
  mod.get = function wrappedGet(input, options, cb) {
    const target = extractUrl(input, options);
    if (isAllowedControlPlaneBillingGet(target, "GET")) {
      record({ type: "controller_billing_quota_probe", via: modName, method: "GET", target });
      return origGet(input, options, cb);
    }
    record({ type: "blocked_cockpit_request", via: modName, method: "GET", target });
    throw new Error(\`COCKPIT_NETWORK_FORBIDDEN: blocked \${modName}.get \${target} inside PODA Pi cockpit host\`);
  };
}

const origTlsConnect = tls.connect.bind(tls);
tls.connect = function wrappedTlsConnect(...args) {
  const first = args[0];
  const second = args[1];
  const opt = (typeof first === "object" && first !== null ? first : typeof second === "object" && second !== null ? second : {}) || {};
  const host = String(opt.servername || opt.host || (typeof first === "number" && typeof second === "string" ? second : "") || "unknown");
  const port = Number(opt.port || (typeof first === "number" ? first : 443));
  if (isAllowedRemoteSocketHost(host, port)) {
    record({ type: "controller_billing_tls_allowed", host, port });
    return origTlsConnect(...args);
  }
  record({ type: "blocked_cockpit_request", via: "tls", method: "CONNECT", target: \`tls://\${host}:\${port}\` });
  throw new Error(\`COCKPIT_NETWORK_FORBIDDEN: blocked tls.connect to \${host}:\${port} inside PODA Pi cockpit host\`);
};

const origSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function wrappedSocketConnect(...args) {
  const rawArg0 = args[0];
  const rawArg1 = args[1];
  const first = Array.isArray(rawArg0) ? rawArg0[0] : rawArg0;
  const second = Array.isArray(rawArg0) ? rawArg0[1] : rawArg1;
  if (typeof first === "string" || (typeof first === "object" && first !== null && typeof first.path === "string")) {
    return origSocketConnect.apply(this, args);
  }
  const opt = (typeof first === "object" && first !== null ? first : {}) || {};
  const rawHost = String(opt.host || (typeof first === "number" && typeof second === "string" ? second : "") || "127.0.0.1");
  const mappedHost = ipToHost.get(rawHost) || rawHost;
  const port = Number(opt.port || (typeof first === "number" ? first : 0));
  if (isAllowedRemoteSocketHost(mappedHost, port) || isAllowedRemoteSocketHost(rawHost, port)) {
    return origSocketConnect.apply(this, args);
  }
  record({ type: "blocked_cockpit_request", via: "net", method: "CONNECT", target: \`tcp://\${mappedHost}:\${port}\` });
  throw new Error(\`COCKPIT_NETWORK_FORBIDDEN: blocked net.connect to \${mappedHost}:\${port} inside PODA Pi cockpit host\`);
};
`;
	mkdirSync(join(outPath, ".."), { recursive: true });
	writeFileSync(outPath, code, "utf8");
	return outPath;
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
	const realExecUrl = resolveDistModuleUrl("src/poda/real-executor.js");
	const p051Url = resolveDistModuleUrl("src/poda/p05-1-continuity-pilot.js");
	const iduDoUrl = resolveDistModuleUrl("src/idu-do.js");
	const ecoUrl = resolveDistModuleUrl("src/poda/ecosystem-catalog.js");
	const advisorUrl = resolveDistModuleUrl("src/routing-advisor.js");
	const extUrl = resolveDistModuleUrl("src/poda/pi-cockpit-extension.js");
	const p053ControlUrl = resolveDistModuleUrl("src/poda/p05-3-control-plane.js");
	const p053PilotUrl = resolveDistModuleUrl("src/poda/p05-3-pilot.js");

	const code = `// Auto-generated PODA P05.2/P05.3 Pi v1.10.0 Extension Bridge (0 cockpit LLM calls, no secrets)
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PodaController } from ${JSON.stringify(controllerUrl)};
import { DryRunPlanningExecutorAdapter } from ${JSON.stringify(adaptersUrl)};
import { buildDefaultDryRunCandidates } from ${JSON.stringify(cliCockpitUrl)};
import { CodexRealStockExecutorAdapter, EXPLICIT_LIVE_AUTH_TOKEN, RealStockExecutorAdapter } from ${JSON.stringify(realExecUrl)};
import {
  buildP053CodexCandidate,
  diffWorkspaceChangedFiles,
  P053_SEMANTIC_HANDOFF_CATEGORIES,
  P053DispatchVerifierAdapter,
  snapshotWorkspaceFiles,
} from ${JSON.stringify(p053PilotUrl)};
import { createControlPlaneQuotaSnapshotReader } from ${JSON.stringify(p053ControlUrl)};
import {
  buildP051PiCommandCodeCandidate,
  checkCommandCodeBillingGateForP051,
  createCommandCodeQuotaReaderForP051,
  getP051PiProviderConfig,
  P051_EXPECTED_PI_VERSION,
  P051_TARGET_ENDPOINT,
  P051_TARGET_MODEL,
  P051_TARGET_PROVIDER,
  resolveLocalCommandCodeKeyForCapsule,
} from ${JSON.stringify(p051Url)};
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
  if (spec.executorMode === "live_pi_commandcode") {
    const lw = spec.liveWorkerConfig;
    const base = buildP051PiCommandCodeCandidate();
    const out = [{
      ...base,
      privacy: {
        ...base.privacy,
        effectiveAccount: lw?.confirmedAccount || base.privacy.effectiveAccount,
      },
    }];
    if (Array.isArray(lw?.executorPlan) && lw.executorPlan.includes("codex")) {
      if (!lw.codex || !lw.codex.confirmedAccount) {
        throw new Error("P05.3 executorPlan requires liveWorkerConfig.codex with authorized account binding.");
      }
      out.push(buildP053CodexCandidate({
        account: lw.codex.confirmedAccount,
        provider: lw.codex.provider,
        endpoint: lw.codex.endpoint,
        model: lw.codex.model,
      }));
    }
    return out;
  }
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

function createExecutorsBundleForSpec(spec) {
  if (spec.executorMode === "live_pi_commandcode") {
    const lw = spec.liveWorkerConfig;
    const liveAuth = process.env.PODA_LIVE_AUTH_TOKEN || "";
    if (!lw || spec.dryRun !== false || liveAuth !== EXPLICIT_LIVE_AUTH_TOKEN) {
      throw new Error("Refusing live worker execution without explicit liveWorkerConfig & valid PODA_LIVE_AUTH_TOKEN.");
    }
    const simulated = lw.testOnlySimulatedTransport || null;
    if (simulated && !simulated.pi) {
      throw new Error("testOnlySimulatedTransport requires an explicit Pi transport stub.");
    }
    if (simulated && !lw.controlPlaneQuotaDir) {
      throw new Error("testOnlySimulatedTransport requires controlPlaneQuotaDir for its offline quota fixture.");
    }
    const ccKey = simulated ? "poda-test-only-not-a-credential" : resolveLocalCommandCodeKeyForCapsule(spec.homeDir);
    if (!ccKey) {
      throw new Error("CommandCode credential unavailable for authorized worker execution.");
    }
    const pilotExecutorPlan = Array.isArray(lw.executorPlan) ? lw.executorPlan : null;
    const needsCodex = Boolean(pilotExecutorPlan && pilotExecutorPlan.includes("codex"));
    if (needsCodex) {
      if (!lw.codex) throw new Error("P05.3 executorPlan includes codex without liveWorkerConfig.codex.");
      if (!lw.controlPlaneQuotaDir) throw new Error("P05.3 Codex execution requires an external control-plane quota directory.");
      if (simulated && !simulated.codex) throw new Error("testOnlySimulatedTransport requires an explicit Codex transport stub.");
    }
    const quotaBase = lw.controlPlaneQuotaDir ? {
      dir: lw.controlPlaneQuotaDir,
      experimentRunId: lw.experimentRunId,
      timeoutMs: lw.quotaRequestTimeoutMs ?? 15000,
      maxMeasurementAgeMs: lw.quotaMaxMeasurementAgeMs ?? 30000,
    } : null;
    const piQuotaReader = quotaBase
      ? createControlPlaneQuotaSnapshotReader({ ...quotaBase, executorHarness: "pi", quotaHarness: "commandcode", account: lw.confirmedAccount })
      : createCommandCodeQuotaReaderForP051(spec.homeDir);
    const realPi = new RealStockExecutorAdapter({
      harness: "pi",
      cliVersion: P051_EXPECTED_PI_VERSION,
      workspacePath: spec.workspacePath,
      budgetLedgerPath: lw.budgetLedgerPath,
      homeDir: spec.homeDir,
      iduHome: lw.iduHome,
      dataClass: "D0",
      isolatePiAgentDir: true,
      cockpitPiAgentDir: spec.cockpitPiAgentDir,
      piTools: ["read", "edit", "write", "bash"],
      piAgentProviderConfig: getP051PiProviderConfig("COMMANDCODE_API_KEY"),
      ephemeralEnvProvider: () => ({ COMMANDCODE_API_KEY: ccKey }),
      stripForeignProviderApiKeys: true,
      quotaReader: piQuotaReader,
      modelAttestation: {
        harness: "pi",
        provider: P051_TARGET_PROVIDER,
        model: P051_TARGET_MODEL,
        endpoint: P051_TARGET_ENDPOINT,
        account: lw.confirmedAccount,
        billingKind: "subscription",
        tariffVerifiedAt: lw.confirmedTariffAtUtc,
        attestationSource: "operator_verified_preflight",
        preflightEvidenceRef: lw.confirmedTariffEvidence,
        noFallbackToUnapproved: true,
        disallowPaidFallback: true,
        internalDataTiersNotContractualProof: true,
      },
      preventiveLimits: {
        allowLiveExecution: true,
        liveAuthorizationToken: liveAuth,
        allowedDataClasses: ["D0"],
        maxProcessesTotal: lw.totalMaxProcesses,
        maxCumulativeTokensTotal: lw.totalMaxGrossTokens,
        maxCumulativeNewTokensTotal: lw.totalMaxNewTokens,
        maxCumulativeStreamStepEvents: lw.totalMaxTurnEndEvents,
        maxCumulativeWallClockMs: lw.totalMaxWallClockMs,
        reactiveMaxMeteredUsd: 0,
        providerBillingCapGuaranteed: false,
        requirePureStockS0: true,
        minAllowedIsolation: "stock_with_residuals",
        unknownQuotaException: null,
        quotaBudget: {
          reserve5hPct: lw.reserve5hPct,
          reserveWeeklyPct: lw.reserveWeeklyPct,
          maxExperiment5hPp: lw.commandCodeMax5hPp,
          maxExperimentWeeklyPp: lw.commandCodeMaxWeeklyPp,
          conservativeEstimated5hPpPerTurn: 1,
          conservativeEstimatedWeeklyPpPerTurn: 0.5,
        },
      },
      reactiveLimits: {
        maxStreamStepEventsPerTurn: lw.perTurnMaxTurnEndEvents,
        maxTotalTokensPerTurn: lw.perTurnMaxGrossTokens,
        maxNewTokensPerTurn: lw.perTurnMaxNewTokens,
        maxWallClockMs: lw.perTurnMaxWallClockMs,
        maxObservedMeteredUsd: 0,
      },
      quotaKnown: true,
      expectedQuotaHarness: "commandcode",
      ...(simulated ? { testCommandOverride: simulated.pi } : {}),
    });

    let lastExecutorHarness = "pi";
    const trackWorkspaceChanges = lw.verifierMode === "p05.3-dispatch-d0";
    const executeTracked = async (adapter, plan) => {
      const before = trackWorkspaceChanges ? snapshotWorkspaceFiles(spec.workspacePath) : null;
      const res = await adapter.execute(plan);
      if (before && res && res.ok) {
        res.changedFiles = diffWorkspaceChangedFiles(before, snapshotWorkspaceFiles(spec.workspacePath));
      }
      return res;
    };
    const billingGuardedPi = {
      adapterId: realPi.adapterId,
      harness: realPi.harness,
      cliVersion: realPi.cliVersion,
      dryRunSafe: false,
      canApproveSecurity: false,
      async execute(plan) {
        lastExecutorHarness = "pi";
        if (simulated) {
          return executeTracked(realPi, plan);
        }
        const before = await checkCommandCodeBillingGateForP051(spec.homeDir);
        const used5h = (typeof lw.baselineRemaining5hPct === "number" && typeof before.remaining5hPct === "number")
          ? Math.round((lw.baselineRemaining5hPct - before.remaining5hPct) * 100) / 100
          : null;
        const usedWk = (typeof lw.baselineRemainingWeeklyPct === "number" && typeof before.remainingWeeklyPct === "number")
          ? Math.round((lw.baselineRemainingWeeklyPct - before.remainingWeeklyPct) * 100) / 100
          : null;
        if (!before.safe || used5h === null || usedWk === null || used5h < 0 || usedWk < 0 || used5h >= lw.commandCodeMax5hPp || usedWk >= lw.commandCodeMaxWeeklyPp) {
          throw new Error(\`Pre-turn billing/quota gate refused worker spawn: safe=\${before.safe}, reason=\${before.reason ?? "quota_cap"}, used5h=\${used5h}, usedWk=\${usedWk}\`);
        }
        const res = await executeTracked(realPi, plan);
        const after = await checkCommandCodeBillingGateForP051(spec.homeDir);
        if (lw.billingAuditLogPath) {
          appendFileSync(
            lw.billingAuditLogPath,
            JSON.stringify({
              ts: new Date().toISOString(),
              sessionId: plan.sessionId,
              resumed: plan.resumed,
              before,
              after,
              audit: realPi.auditLog.at(-1) ?? null,
              resOk: res.ok,
              nativeSessionId: res.nativeSessionId ?? null,
            }) + "\\n",
            "utf8",
          );
        }
        if (!after.safe) {
          throw new Error(\`Post-turn billing gate detected unsafe state: \${after.reason}\`);
        }
        return res;
      },
    };
    let realCodex = null;
    let codexExecutor = null;
    if (needsCodex) {
      const cx = lw.codex;
      const codexQuotaReader = createControlPlaneQuotaSnapshotReader({
        ...quotaBase,
        executorHarness: "codex",
        quotaHarness: "codex",
        account: cx.confirmedAccount,
      });
      const codexConfig = {
        harness: "codex",
        cliVersion: cx.cliVersion,
        workspacePath: spec.workspacePath,
        budgetLedgerPath: cx.budgetLedgerPath,
        homeDir: spec.homeDir,
        iduHome: lw.iduHome,
        dataClass: "D0",
        codexCapsuleProfile: "isolated_codex_home",
        codexDisableOptionalConnectors: true,
        codexWindowsSandboxMode: "unelevated",
        quotaReader: codexQuotaReader,
        modelAttestation: {
          harness: "codex",
          provider: cx.provider,
          model: cx.model,
          effort: cx.effort,
          serviceTier: cx.serviceTier,
          endpoint: cx.endpoint,
          account: cx.confirmedAccount,
          billingKind: "subscription",
          tariffVerifiedAt: cx.confirmedTariffAtUtc,
          attestationSource: "operator_verified_preflight",
          preflightEvidenceRef: cx.confirmedTariffEvidence,
          noFallbackToUnapproved: true,
          disallowPaidFallback: true,
          internalDataTiersNotContractualProof: true,
        },
        preventiveLimits: {
          allowLiveExecution: true,
          liveAuthorizationToken: liveAuth,
          allowedDataClasses: ["D0"],
          maxProcessesTotal: 1,
          maxCumulativeTokensTotal: lw.perTurnMaxGrossTokens,
          maxCumulativeNewTokensTotal: lw.perTurnMaxNewTokens,
          maxCumulativeStreamStepEvents: lw.perTurnMaxTurnEndEvents,
          maxCumulativeWallClockMs: lw.perTurnMaxWallClockMs,
          reactiveMaxMeteredUsd: 0,
          providerBillingCapGuaranteed: false,
          requirePureStockS0: true,
          minAllowedIsolation: "stock_with_residuals",
          unknownQuotaException: null,
          quotaBudget: {
            reserve5hPct: cx.reserve5hPct,
            reserveWeeklyPct: cx.reserveWeeklyPct,
            maxExperiment5hPp: cx.max5hPp,
            maxExperimentWeeklyPp: cx.maxWeeklyPp,
            conservativeEstimated5hPpPerTurn: 1,
            conservativeEstimatedWeeklyPpPerTurn: 0.5,
          },
        },
        reactiveLimits: {
          maxStreamStepEventsPerTurn: lw.perTurnMaxTurnEndEvents,
          maxTotalTokensPerTurn: lw.perTurnMaxGrossTokens,
          maxNewTokensPerTurn: lw.perTurnMaxNewTokens,
          maxWallClockMs: lw.perTurnMaxWallClockMs,
          maxObservedMeteredUsd: 0,
        },
        quotaKnown: true,
        expectedQuotaHarness: "codex",
        ...(simulated ? { testCommandOverride: simulated.codex } : {}),
      };
      realCodex = new CodexRealStockExecutorAdapter(codexConfig);
      codexExecutor = {
        adapterId: realCodex.adapterId,
        harness: realCodex.harness,
        cliVersion: realCodex.cliVersion,
        dryRunSafe: false,
        canApproveSecurity: false,
        async execute(plan) {
          lastExecutorHarness = "codex";
          const res = await executeTracked(realCodex, plan);
          if (cx.billingAuditLogPath) {
            appendFileSync(
              cx.billingAuditLogPath,
              JSON.stringify({
                ts: new Date().toISOString(),
                sessionId: plan.sessionId,
                resumed: plan.resumed,
                audit: realCodex.auditLog.at(-1) ?? null,
                resOk: res.ok,
                nativeSessionId: res.nativeSessionId ?? null,
              }) + "\\n",
              "utf8",
            );
          }
          return res;
        },
      };
    }
    const executors = { pi: billingGuardedPi };
    if (codexExecutor) executors.codex = codexExecutor;
    return {
      executors,
      getLastExecutorAudit: () => {
        const adapter = lastExecutorHarness === "codex" && realCodex ? realCodex : realPi;
        return adapter.auditLog.at(-1) ?? null;
      },
      getDynamicBudgetSummary: () => {
        const u = realPi.getCumulativeUsage();
        const piLine = "pi processes=" + u.processesStarted + "/" + lw.totalMaxProcesses + ", gross=" + u.totalTokensObserved + "/" + lw.totalMaxGrossTokens + ", new=" + u.newTokensObserved + "/" + lw.totalMaxNewTokens + ", events=" + u.streamStepEventsObserved + "/" + lw.totalMaxTurnEndEvents + ", wallMs=" + u.cumulativeWallClockMs + "/" + lw.totalMaxWallClockMs + ", meteredUsd=$" + u.observedMeteredUsd;
        if (!realCodex) return "live " + piLine;
        const c = realCodex.getCumulativeUsage();
        const codexLine = "codex processes=" + c.processesStarted + "/1, gross=" + c.totalTokensObserved + "/" + lw.perTurnMaxGrossTokens + ", new=" + c.newTokensObserved + "/" + lw.perTurnMaxNewTokens + ", events=" + c.streamStepEventsObserved + "/" + lw.perTurnMaxTurnEndEvents + ", wallMs=" + c.cumulativeWallClockMs + "/" + lw.perTurnMaxWallClockMs + ", meteredUsd=$" + c.observedMeteredUsd;
        return "live " + piLine + "; " + codexLine;
      },
    };
  }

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
    return {
      executors: { pi: simExec("pi"), codex: simExec("codex") },
      getLastExecutorAudit: () => null,
      getDynamicBudgetSummary: () => null,
    };
  }
  return {
    executors: {
      pi: new DryRunPlanningExecutorAdapter({ harness: "pi", cliVersion: "1.10.0" }),
      codex: new DryRunPlanningExecutorAdapter({ harness: "codex", cliVersion: "0.177.3" }),
    },
    getLastExecutorAudit: () => null,
    getDynamicBudgetSummary: () => null,
  };
}

function buildControllerForSpec(spec, bundle, overrideConvId) {
  if (spec.simulateControllerFailure) {
    return null;
  }
  const convId = overrideConvId || spec.conversationId;
  const effectiveDryRun = spec.executorMode === "dry_run" ? spec.dryRun : false;
  const policy = {
    ...DEFAULT_ADVISOR_POLICY,
    requireZdrForPrivate: Boolean(spec.requireZdrForPrivate),
  };
  return new PodaController({
    conversationId: convId,
    projectId: spec.projectId,
    workspacePath: spec.workspacePath,
    stateRootDir: spec.stateRootDir,
    experimentRunId: spec.liveWorkerConfig?.experimentRunId,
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
    shadowLearning: spec.executorMode === "live_pi_commandcode"
      ? { enabled: true, includeHistoricalT01ToT02b: true }
      : undefined,
    ...(spec.executorMode === "live_pi_commandcode" && spec.liveWorkerConfig?.verifierMode === "p05.3-dispatch-d0"
      ? { verifier: new P053DispatchVerifierAdapter({ workspacePath: spec.workspacePath }) }
      : {}),
    executors: bundle.executors,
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
  const bundle = createExecutorsBundleForSpec(spec);
  const controller = buildControllerForSpec(spec, bundle);

  const adapter = new PiExtensionCockpitAdapter({
    cockpitPiAgentDir: spec.cockpitPiAgentDir,
    homeDir: spec.homeDir,
    controller,
    candidatesById,
    budgetSummary: spec.budgetSummary,
    getLastExecutorAudit: bundle.getLastExecutorAudit,
    getDynamicBudgetSummary: bundle.getDynamicBudgetSummary,
    onResumeConversation: (targetConvId) => {
      try {
        return buildControllerForSpec(spec, bundle, targetConvId);
      } catch {
        return null;
      }
    },
    buildTurnInput: (prompt, turnNumber) => {
      const lower = prompt.toLowerCase();
      const canDirect = lower.includes("/direct") || lower.includes("status check");
      const reqPrivate = lower.includes("token=") || lower.includes("secret") || lower.includes("private");
      const requestedDataClass = lower.includes("d3") ? "D3" : reqPrivate ? "D2" : undefined;
      const baseInput = {
        requestedDataClass,
        taskClass: canDirect ? "lookup" : "small_edit",
        requiresWrite: !canDirect,
        divisible: false,
        canResolveWithDirectTool: canDirect,
      };
      const lw = spec.liveWorkerConfig;
      if (spec.executorMode === "live_pi_commandcode" && Array.isArray(lw?.executorPlan)) {
        const wantedHarness = lw.executorPlan[turnNumber - 1];
        const chosen = wantedHarness
          ? cands.find((c) => c.harness === wantedHarness && c.routeClass === "R1_SINGLE_EXECUTOR")
          : null;
        if (!chosen) {
          throw new Error("P05.3 predefined executor plan has no authorized executor for turn " + turnNumber + " (fail-closed; no automatic retry or extension).");
        }
        return {
          ...baseInput,
          taskId: "p053-turn-" + turnNumber,
          candidates: [chosen],
          handoffPolicy: {
            allowTransferOnSwitch: true,
            requiredCategories: P053_SEMANTIC_HANDOFF_CATEGORIES.slice(),
            maxChars: lw.handoffMaxChars ?? null,
          },
        };
      }
      return {
        ...baseInput,
        taskId: "cockpit-turn-" + turnNumber,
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
	enableCockpitNetworkAudit?: boolean;
	liveWorkerConfig?: PiCockpitSessionConfigSpec["liveWorkerConfig"];
	liveAuthorizationToken?: string;
}): PiCockpitLaunchDescriptor {
	const conversationId = params.conversationId?.trim() || "poda-pi-cockpit";
	const stateRootDir = resolve(params.stateRootDir);
	const cockpitBase = params.cockpitRootDir
		? resolve(params.cockpitRootDir)
		: join(stateRootDir, "cockpit", conversationId);
	const cockpitPiAgentDir = join(cockpitBase, "pi-agent-dir");
	const cockpitUiSessionDir = join(cockpitBase, "pi-ui-sessions");
	const netAuditLogPath = join(cockpitBase, "cockpit-net-audit.jsonl");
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
		cockpitNetAuditLogPath: params.enableCockpitNetworkAudit !== false ? netAuditLogPath : undefined,
		homeDir: params.homeDir,
		dryRun: params.dryRun ?? true,
		dataClassFloor: params.dataClassFloor ?? "D0",
		requireZdrForPrivate: params.requireZdrForPrivate ?? true,
		executorMode: params.executorMode ?? "dry_run",
		budgetSummary:
			params.budgetSummary ??
			(params.executorMode === "live_pi_commandcode"
				? "Live D0 conditioned cockpit pilot (Pi+CommandCode, $0.00 additional)"
				: params.dryRun === false && params.executorMode === "simulated_stub"
					? "Simulated offline transport ($0.00, 0 real LLM calls)"
					: "Dry-run planning mode ($0.00, 0 real model calls)"),
		simulateControllerFailure: params.simulateControllerFailure,
		privateProviderZdrVerified: params.privateProviderZdrVerified,
		simulatedResponseText: params.simulatedResponseText,
		liveWorkerConfig: params.liveWorkerConfig,
	};

	const configPath = join(cockpitBase, "cockpit-session-config.json");
	writeFileSync(configPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
	const extensionEntryPath = writePiCockpitExtensionEntryModule(
		join(cockpitBase, "poda-cockpit-extension.mjs"),
	);
	const networkAuditPreloadPath =
		params.enableCockpitNetworkAudit !== false
			? writePiCockpitNetworkAuditPreload(join(cockpitBase, "poda-cockpit-net-audit.mjs"))
			: null;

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
	if (networkAuditPreloadPath) {
		const preloadImport = `--import ${pathToFileURL(networkAuditPreloadPath).href}`;
		env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${preloadImport}` : preloadImport;
		env.PODA_COCKPIT_NET_AUDIT_LOG = netAuditLogPath;
		env.PODA_COCKPIT_NET_AUDIT_MODE =
			params.executorMode === "live_pi_commandcode" ? "live_allow_billing_get" : "block_all";
	}
	if (params.executorMode === "live_pi_commandcode" && params.liveAuthorizationToken) {
		env.PODA_LIVE_AUTH_TOKEN = params.liveAuthorizationToken;
	}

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

	let command = params.piCommand;
	let launchArgs = args;
	if (!command) {
		const piPackageDir = resolvePilotsPiPackageDir();
		const pkg = JSON.parse(readFileSync(join(piPackageDir, "package.json"), "utf8")) as {
			bin?: { pi?: string };
		};
		command = process.execPath;
		launchArgs = [join(piPackageDir, pkg.bin?.pi ?? "dist/bundle/cli.js"), ...args];
	}
	const reproducibleCommandLine = [
		command,
		...launchArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)),
	].join(" ");

	return {
		spec,
		configPath,
		extensionEntryPath,
		networkAuditPreloadPath,
		command,
		args: launchArgs,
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
	cockpitNetAuditLogPath?: string,
): CockpitZeroInferenceVerification {
	const reasons: string[] = [];
	let inspectedSessionFiles = 0;
	let nativeAssistantMessages = 0;
	let providerUsageEvents = 0;
	let networkAuditPreloadActive = false;
	let fetchRebindPreservedCount = 0;
	let blockedOutboundNetworkRequests = 0;
	let controllerBillingProbeCount = 0;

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

	if (cockpitNetAuditLogPath && existsSync(cockpitNetAuditLogPath)) {
		const netLines = readFileSync(cockpitNetAuditLogPath, "utf8").split(/\r?\n/);
		for (const raw of netLines) {
			const trimmed = raw.trim();
			if (!trimmed) continue;
			try {
				const ev = JSON.parse(trimmed) as { type?: string };
				if (ev.type === "preload_initialized") networkAuditPreloadActive = true;
				if (ev.type === "fetch_rebind_preserved") fetchRebindPreservedCount += 1;
				if (ev.type === "blocked_cockpit_request") blockedOutboundNetworkRequests += 1;
				if (ev.type === "controller_billing_quota_probe") controllerBillingProbeCount += 1;
			} catch {
				// Ignore partial line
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
	if (blockedOutboundNetworkRequests > 0) {
		reasons.push(`Blocked ${blockedOutboundNetworkRequests} unauthorized outbound HTTP/fetch request(s) from cockpit host.`);
	}

	return {
		verifiedZeroCockpitInferences:
			nativeAssistantMessages === 0 &&
			providerUsageEvents === 0 &&
			cockpitCredentialLeaks === 0 &&
			blockedOutboundNetworkRequests === 0,
		inspectedSessionFiles,
		nativeAssistantMessages,
		providerUsageEvents,
		cockpitCredentialLeaks,
		networkAuditPreloadActive,
		fetchRebindPreservedCount,
		blockedOutboundNetworkRequests,
		controllerBillingProbeCount,
		auditCoverageScope: "node_process_http_fetch_tls_net_not_os_firewall",
		auditDistinction: {
			cockpitRequestsBlocked: blockedOutboundNetworkRequests,
			authorizedControllerBillingProbes: controllerBillingProbeCount,
			workerGenerativeRequestsTrackedSeparately: true,
		},
		auditLimitationNote:
			"Covers Node HTTP/HTTPS, globalThis.fetch (including post-preload rebinds such as undici.install), tls.connect, and net.Socket.connect inside the cockpit process; does NOT prove OS-level firewall/netns isolation against non-Node child binaries or native addons.",
		reasons,
	};
}

/**
 * Runs an isolated offline local positive+negative control suite (`0` real inferences,
 * loopback HTTP server only) proving that the cockpit network auditor:
 *  - survives post-preload `globalThis.fetch` overwrites (`fetch_rebind_preserved`)
 *  - permits authorized `GET /v1/billing/credits` controller probes (`controller_billing_quota_probe`)
 *  - blocks unauthorized cockpit `fetch` (including `POST` to billing), `http.request`, `tls.connect`, and raw `net.connect`.
 */
export async function runCockpitNetworkAuditSelfTest(): Promise<{
	passed: boolean;
	positiveBillingGetStatus: number;
	blockedFetchRebound: boolean;
	blockedBillingPost: boolean;
	blockedHttpRequest: boolean;
	blockedTlsConnect: boolean;
	blockedNetConnect: boolean;
	fetchRebindPreservedCount: number;
	controllerBillingProbeCount: number;
	blockedOutboundNetworkRequests: number;
	preloadActive: boolean;
}> {
	const dir = mkdtempSync(join(tmpdir(), "poda-net-audit-selftest-"));
	const preloadPath = writePiCockpitNetworkAuditPreload(join(dir, "preload.mjs"));
	const auditLogPath = join(dir, "net-audit.jsonl");
	const driverPath = join(dir, "driver.mjs");

	const server = createServer((req, res) => {
		if (req.method === "GET" && req.url === "/v1/billing/credits") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, localTest: true }));
			return;
		}
		res.writeHead(403, { "content-type": "application/json" });
		res.end(JSON.stringify({ error: "should_not_reach" }));
	});

	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
	try {
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const localBillingUrl = `http://127.0.0.1:${port}/v1/billing/credits`;
		const localModelUrl = `http://127.0.0.1:${port}/v1/chat/completions`;

		const driverCode = `
import http from "node:http";
import net from "node:net";
import tls from "node:tls";

const out = {};
// Simulate post-preload globalThis.fetch overwrite like Pi's undici.install()
const priorFetch = globalThis.fetch;
globalThis.fetch = async (u, init) => priorFetch(u, init);

// Positive control: allowed GET billing probe
const pos = await globalThis.fetch(${JSON.stringify(localBillingUrl)});
out.positiveBillingGetStatus = pos.status;

// Negative control 1: rebound fetch calling generative endpoint must stay blocked
try {
  await globalThis.fetch(${JSON.stringify(localModelUrl)}, { method: "POST" });
  out.blockedFetchRebound = false;
} catch (err) {
  out.blockedFetchRebound = String(err).includes("COCKPIT_NETWORK_FORBIDDEN");
}

// Negative control 2: non-GET on billing endpoint must be blocked
try {
  await globalThis.fetch(${JSON.stringify(localBillingUrl)}, { method: "POST" });
  out.blockedBillingPost = false;
} catch (err) {
  out.blockedBillingPost = String(err).includes("COCKPIT_NETWORK_FORBIDDEN");
}

// Negative control 3: http.request to local non-billing port/path
try {
  http.request(${JSON.stringify(localModelUrl)}, { method: "POST" });
  out.blockedHttpRequest = false;
} catch (err) {
  out.blockedHttpRequest = String(err).includes("COCKPIT_NETWORK_FORBIDDEN");
}

// Negative control 4: raw tls.connect to generative host
try {
  tls.connect({ host: "api.openai.com", port: 443 });
  out.blockedTlsConnect = false;
} catch (err) {
  out.blockedTlsConnect = String(err).includes("COCKPIT_NETWORK_FORBIDDEN");
}

// Negative control 5: raw net.connect to disallowed loopback port (port + 1)
try {
  const sock = new net.Socket();
  sock.connect({ host: "127.0.0.1", port: ${port + 1} });
  sock.destroy();
  out.blockedNetConnect = false;
} catch (err) {
  out.blockedNetConnect = String(err).includes("COCKPIT_NETWORK_FORBIDDEN");
}

console.log(JSON.stringify(out));
`;
		writeFileSync(driverPath, driverCode, "utf8");
		const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
			const child = spawn(
				process.execPath,
				["--import", pathToFileURL(preloadPath).href, driverPath],
				{
					stdio: ["ignore", "pipe", "pipe"],
					env: {
						...process.env,
						PODA_COCKPIT_NET_AUDIT_LOG: auditLogPath,
						PODA_COCKPIT_NET_AUDIT_MODE: "live_allow_billing_get",
						PODA_COCKPIT_TEST_ALLOWED_LOCAL_BILLING_URL: localBillingUrl,
					},
				},
			);
			let stdout = "";
			let stderr = "";
			const timer = setTimeout(() => {
				try { child.kill(); } catch {}
				rejectRun(new Error("Network audit self-test child timed out after 8000ms."));
			}, 8000);
			child.stdout?.on("data", (c) => { stdout += c.toString("utf8"); });
			child.stderr?.on("data", (c) => { stderr += c.toString("utf8"); });
			child.on("close", (code) => {
				clearTimeout(timer);
				resolveRun({ status: code, stdout, stderr });
			});
			child.on("error", (err) => {
				clearTimeout(timer);
				rejectRun(err);
			});
		});
		if (res.status !== 0) {
			throw new Error(`Network audit self-test failed: exit=${res.status}, stderr=${res.stderr}`);
		}
		const parsed = JSON.parse(res.stdout.trim()) as {
			positiveBillingGetStatus: number;
			blockedFetchRebound: boolean;
			blockedBillingPost: boolean;
			blockedHttpRequest: boolean;
			blockedTlsConnect: boolean;
			blockedNetConnect: boolean;
		};
		const auditVer = verifyCockpitZeroGenerativeRequests(join(dir, "no-ui"), undefined, auditLogPath);
		const passed =
			parsed.positiveBillingGetStatus === 200 &&
			parsed.blockedFetchRebound &&
			parsed.blockedBillingPost &&
			parsed.blockedHttpRequest &&
			parsed.blockedTlsConnect &&
			parsed.blockedNetConnect &&
			auditVer.networkAuditPreloadActive &&
			(auditVer.fetchRebindPreservedCount ?? 0) >= 1 &&
			auditVer.controllerBillingProbeCount === 1 &&
			auditVer.blockedOutboundNetworkRequests === 5;
		return {
			passed,
			...parsed,
			fetchRebindPreservedCount: auditVer.fetchRebindPreservedCount ?? 0,
			controllerBillingProbeCount: auditVer.controllerBillingProbeCount,
			blockedOutboundNetworkRequests: auditVer.blockedOutboundNetworkRequests,
			preloadActive: auditVer.networkAuditPreloadActive,
		};
	} finally {
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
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
