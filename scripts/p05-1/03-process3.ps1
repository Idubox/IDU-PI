<#
.SYNOPSIS
PODA P05.1 Native Continuity Pilot - Process 3 (Controller Restart + Turn 3 Verified Additive Backpack Switch).

.DESCRIPTION
Runs inside OS Process 3 AFTER Process 2 exited cleanly. Verifies against `PI_V1_10_0_VERIFIED_CAPABILITIES`
whether Pi supports additive tool/skill/prompt expansion on resume (`--tools read,edit,write,bash,grep,find,ls` +
`--append-system-prompt`). Executes Turn 3 on the resumed native session only when supported; otherwise records
incompatibility deterministically without improvising another route.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$resolvedRunDir = (Resolve-Path $RunDir).Path

Push-Location $repoRoot
try {
    $env:P051_RUN_DIR = $resolvedRunDir
    @'
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "./dist/src/idu-do.js";
import { PodaController } from "./dist/src/poda/controller.js";
import { discoverEcosystemCatalog } from "./dist/src/poda/ecosystem-catalog.js";
import {
  buildP051PiCommandCodeCandidate,
  checkCommandCodeBillingGateForP051,
  createCommandCodeQuotaReaderForP051,
  getP051PiProviderConfig,
  P051_EXPECTED_PI_VERSION,
  P051_PI_FROZEN_BUDGET,
  P051_PROMPTS,
  P051_TARGET_ENDPOINT,
  P051_TARGET_MODEL,
  P051_TARGET_PROVIDER,
  PI_V1_10_0_VERIFIED_CAPABILITIES,
  resolveLocalCommandCodeKeyForCapsule,
  runP051ExternalVerifier,
} from "./dist/src/poda/p05-1-continuity-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, getDefaultBudgetLedgerPath, RealStockExecutorAdapter } from "./dist/src/poda/real-executor.js";
import { scanDirectoryForCredentialLeaks } from "./dist/src/poda/stores.js";
import { DEFAULT_ADVISOR_POLICY } from "./dist/src/routing-advisor.js";

const runDir = process.env.P051_RUN_DIR;
const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const wsDir = join(runDir, "workspace");
const cockpitDir = join(runDir, "pi-cockpit-agent");
const iduCapsulesHome = join(runDir, "idu-capsules");
const layout = JSON.parse(readFileSync(join(artifactsDir, "corpus-layout.json"), "utf8"));
const att = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const p1 = JSON.parse(readFileSync(join(artifactsDir, "process1-result.json"), "utf8"));
const p2 = JSON.parse(readFileSync(join(artifactsDir, "process2-result.json"), "utf8"));
if (!p2?.verifier2?.passed || !p2?.exactNativeResumed) {
  throw new Error("Process 2 did not complete cleanly; halting before Process 3.");
}

if (!PI_V1_10_0_VERIFIED_CAPABILITIES.mutableOnResume.toolsAllowlist || !PI_V1_10_0_VERIFIED_CAPABILITIES.mutableOnResume.appendSystemPrompt) {
  writeFileSync(join(artifactsDir, "process3-result.json"), JSON.stringify({ skippedByIncompatibility: true, reason: "Pi v1.10.0 resume capability unverified" }, null, 2) + "\n", "utf8");
  process.exit(0);
}

const billingBefore = await checkCommandCodeBillingGateForP051();
const p1Start5h = p1?.billingBefore?.remaining5hPct ?? null;
const p1StartWk = p1?.billingBefore?.remainingWeeklyPct ?? null;
const used5hBefore = (typeof p1Start5h === "number" && typeof billingBefore.remaining5hPct === "number")
  ? Math.round((p1Start5h - billingBefore.remaining5hPct) * 100) / 100
  : null;
const usedWkBefore = (typeof p1StartWk === "number" && typeof billingBefore.remainingWeeklyPct === "number")
  ? Math.round((p1StartWk - billingBefore.remainingWeeklyPct) * 100) / 100
  : null;
if (!billingBefore.safe || used5hBefore === null || usedWkBefore === null || used5hBefore < 0 || usedWkBefore < 0 || used5hBefore >= P051_PI_FROZEN_BUDGET.commandCodeMax5hPp || usedWkBefore >= P051_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
  throw new Error(`Process 3 pre-turn billing/quota check failed closed: safe=${billingBefore.safe}, reason=${billingBefore.reason ?? "none"}, used5h=${used5hBefore}, usedWk=${usedWkBefore}`);
}

const ccKey = resolveLocalCommandCodeKeyForCapsule();
if (!ccKey) throw new Error("CommandCode credential unavailable in local storage.");

const executor = new RealStockExecutorAdapter({
  harness: "pi",
  cliVersion: P051_EXPECTED_PI_VERSION,
  workspacePath: wsDir,
  budgetLedgerPath: getDefaultBudgetLedgerPath(stateDir, "p051-live"),
  sessionLockStateRootDir: stateDir,
  iduHome: iduCapsulesHome,
  dataClass: "D0",
  isolatePiAgentDir: true,
  cockpitPiAgentDir: cockpitDir,
  piTools: ["read", "edit", "write", "bash", "grep", "find", "ls"],
  piAppendSystemPrompt: "Verify exported describeGridRegion carefully across Node ESM modules.",
  piAgentProviderConfig: getP051PiProviderConfig("COMMANDCODE_API_KEY"),
  ephemeralEnvProvider: () => ({ COMMANDCODE_API_KEY: ccKey }),
  stripForeignProviderApiKeys: true,
  quotaReader: createCommandCodeQuotaReaderForP051(),
  modelAttestation: {
    harness: "pi",
    provider: P051_TARGET_PROVIDER,
    model: P051_TARGET_MODEL,
    endpoint: P051_TARGET_ENDPOINT,
    account: att.confirmedAccount,
    billingKind: "subscription",
    tariffVerifiedAt: att.confirmedTariffAtUtc,
    attestationSource: "operator_verified_preflight",
    preflightEvidenceRef: join(artifactsDir, "preflight-attestation.json"),
    noFallbackToUnapproved: true,
    disallowPaidFallback: true,
    internalDataTiersNotContractualProof: true,
  },
  preventiveLimits: {
    allowLiveExecution: true,
    liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
    allowedDataClasses: ["D0"],
    maxProcessesTotal: P051_PI_FROZEN_BUDGET.totalMaxProcesses,
    maxCumulativeTokensTotal: P051_PI_FROZEN_BUDGET.totalMaxGrossTokens,
    maxCumulativeNewTokensTotal: P051_PI_FROZEN_BUDGET.totalMaxNewTokens,
    maxCumulativeStreamStepEvents: P051_PI_FROZEN_BUDGET.totalMaxTurnEndEvents,
    maxCumulativeWallClockMs: P051_PI_FROZEN_BUDGET.totalMaxWallClockMs,
    reactiveMaxMeteredUsd: 0,
    providerBillingCapGuaranteed: false,
    requirePureStockS0: true,
    minAllowedIsolation: "stock_with_residuals",
    unknownQuotaException: null,
    quotaBudget: {
      reserve5hPct: P051_PI_FROZEN_BUDGET.reserve5hPct,
      reserveWeeklyPct: P051_PI_FROZEN_BUDGET.reserveWeeklyPct,
      maxExperiment5hPp: P051_PI_FROZEN_BUDGET.commandCodeMax5hPp,
      maxExperimentWeeklyPp: P051_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp,
      conservativeEstimated5hPpPerTurn: 1,
      conservativeEstimatedWeeklyPpPerTurn: 0.5,
    },
  },
  reactiveLimits: {
    maxStreamStepEventsPerTurn: P051_PI_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
    maxTotalTokensPerTurn: P051_PI_FROZEN_BUDGET.perTurnMaxGrossTokens,
    maxNewTokensPerTurn: P051_PI_FROZEN_BUDGET.perTurnMaxNewTokens,
    maxWallClockMs: P051_PI_FROZEN_BUDGET.perTurnMaxWallClockMs,
    maxObservedMeteredUsd: 0,
  },
  quotaKnown: true,
  expectedQuotaHarness: "commandcode",
});

const ctrl = new PodaController({
  conversationId: att.runId,
  projectId: "p051-pilot",
  workspacePath: wsDir,
  stateRootDir: stateDir,
  experimentRunId: att.runId,
  dryRun: false,
  authority: createDefaultControlPlaneAuthority({ projectId: "p051-pilot", floorDataClass: "D0", maxAllowedIntent: "write", policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: false } }),
  ecosystemCatalog: discoverEcosystemCatalog({ projectId: "p051-pilot", workspacePath: wsDir }),
  shadowLearning: { enabled: true, includeHistoricalT01ToT02b: true },
  executors: { pi: executor },
});

const cand = buildP051PiCommandCodeCandidate();
const turn3 = await ctrl.handleTurn({
  taskId: "p051-turn-3",
  prompt: P051_PROMPTS.turn3,
  taskClass: "multi_module",
  requiresWrite: true,
  divisible: false,
  canResolveWithDirectTool: false,
  allowHotBackpackSwitch: true,
  candidates: [cand],
});
const sess3 = ctrl.getOperationalState().sessions[ctrl.getOperationalState().activeSessionId];
const exactNativeResumed = sess3?.nativeSessionId === p1.sess.nativeSessionId && turn3.route.reusedSessionId === p1.sess.sessionId;
const leaks3 = sess3?.authorizedSessionDir ? scanDirectoryForCredentialLeaks(sess3.authorizedSessionDir).length : 0;
if (leaks3 > 0) throw new Error(`Credential leak detected inside authorizedSessionDir: ${leaks3}`);
const billingAfter = await checkCommandCodeBillingGateForP051();
const audit = executor.auditLog[0] ?? null;
const authorizedSessionFiles = sess3?.authorizedSessionDir && existsSync(sess3.authorizedSessionDir)
  ? readdirSync(sess3.authorizedSessionDir).filter((f) => f.endsWith(".jsonl"))
  : [];
const capsuleRuntimeDir = join(iduCapsulesHome, "runtime", "capsules");
const remainingCapsules = existsSync(capsuleRuntimeDir) ? readdirSync(capsuleRuntimeDir) : [];
const effectiveToolSurfaceBeforeSwitch = p2?.effectiveToolSurface ?? null;
const effectiveToolSurfaceAfterSwitch = {
  declaredPiTools: audit?.declaredPiTools ?? null,
  observedToolNames: audit?.observedToolNames ?? [],
  argsToolsFlag: audit?.args ? (audit.args.includes("--tools") ? audit.args[audit.args.indexOf("--tools") + 1] ?? null : null) : null,
  argsHasAppendSystemPrompt: audit?.args ? audit.args.includes("--append-system-prompt") : false,
};
const ver3 = runP051ExternalVerifier({ layout, stage: 3 });
writeFileSync(
  join(artifactsDir, "process3-result.json"),
  JSON.stringify(
    {
      turn3,
      sess3,
      audit,
      exactNativeResumed,
      billingBefore,
      billingAfter,
      effectiveToolSurfaceBeforeSwitch,
      effectiveToolSurfaceAfterSwitch,
      authorizedSessionFiles,
      capsuleCleanedUp: audit?.capsuleCleanedUp ?? null,
      remainingCapsules,
      verifier3: ver3,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
if (!exactNativeResumed || !ver3.passed || ctrl.getOperationalState().pendingUnknownOutcomes.length > 0 || !billingAfter.safe) {
  throw new Error(`Process 3 failed continuity/verifier/billing (resumed=${exactNativeResumed}, ver3=${ver3.passed}, detail=${ver3.detail}, billingSafe=${billingAfter.safe}).`);
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Process 3 failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
