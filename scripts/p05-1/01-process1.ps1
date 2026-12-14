<#
.SYNOPSIS
PODA P05.1 Native Continuity Pilot - Process 1 (Turn 1: Create Native Pi Session).

.DESCRIPTION
Runs inside OS Process 1 and exits cleanly before Process 2 restarts the controller and executor.
Creates a NEW Pi native session inside `PI_CODING_AGENT_SESSION_DIR` (`--session-dir`), keeps PODA internal
`sessionId` strictly distinct from Pi's `nativeSessionId`, solves Turn 1 (`applyDiscountTier`), verifies
Stage 1 out-of-band, and refuses further steps on failure or `outcomeUnknown`.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunDir,
    [switch]$Live
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$resolvedRunDir = (Resolve-Path $RunDir).Path
$attPath = Join-Path $resolvedRunDir "artifacts\preflight-attestation.json"
if (-not (Test-Path $attPath -PathType Leaf)) { throw "Missing preflight-attestation.json at $attPath" }
$att = Get-Content -LiteralPath $attPath -Raw | ConvertFrom-Json
if ($Live -and (-not $att.operatorConfirmed -or -not $att.cliVersionMatched)) {
    throw "Operator confirmation or CLI version check missing for live Process 1."
}

Push-Location $repoRoot
try {
    $env:P051_RUN_DIR = $resolvedRunDir
    $env:P051_LIVE = if ($Live) { "1" } else { "0" }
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
  resolveLocalCommandCodeKeyForCapsule,
  runP051ExternalVerifier,
} from "./dist/src/poda/p05-1-continuity-pilot.js";
import { auditCockpitIsolationEnvironment } from "./dist/src/poda/pi-cockpit-extension.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, getDefaultBudgetLedgerPath, RealStockExecutorAdapter } from "./dist/src/poda/real-executor.js";
import { scanDirectoryForCredentialLeaks } from "./dist/src/poda/stores.js";
import { DEFAULT_ADVISOR_POLICY } from "./dist/src/routing-advisor.js";

const runDir = process.env.P051_RUN_DIR;
const isLive = process.env.P051_LIVE === "1";
if (!isLive) {
  throw new Error("Process 1 script is prepared for authorized live continuity execution; use 00-preflight.ps1 -DryRun for offline $0.00 checks.");
}

const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const wsDir = join(runDir, "workspace");
const cockpitDir = join(runDir, "pi-cockpit-agent");
const iduCapsulesHome = join(runDir, "idu-capsules");
const layout = JSON.parse(readFileSync(join(artifactsDir, "corpus-layout.json"), "utf8"));
const att = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));

const cockpitAudit = auditCockpitIsolationEnvironment(cockpitDir, process.env);
if (!cockpitAudit.isolated || cockpitAudit.remainingProviderEnvKeys.length > 0) {
  throw new Error(`Cockpit env isolation check failed before Process 1: ${cockpitAudit.reasons.join("; ")}`);
}
const billingBefore = await checkCommandCodeBillingGateForP051();
if (!billingBefore.safe) {
  throw new Error(`Process 1 pre-turn billing/quota check failed closed: ${billingBefore.reason}`);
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
  piTools: ["read", "edit", "write", "bash"],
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
    preflightEvidenceRef: attPathLabel(artifactsDir),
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

function attPathLabel(d) { return join(d, "preflight-attestation.json"); }

const eco = discoverEcosystemCatalog({ projectId: "p051-pilot", workspacePath: wsDir });
const ctrl = new PodaController({
  conversationId: att.runId,
  projectId: "p051-pilot",
  workspacePath: wsDir,
  stateRootDir: stateDir,
  experimentRunId: att.runId,
  dryRun: false,
  authority: createDefaultControlPlaneAuthority({ projectId: "p051-pilot", floorDataClass: "D0", maxAllowedIntent: "write", policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: false } }),
  ecosystemCatalog: eco,
  shadowLearning: { enabled: true, includeHistoricalT01ToT02b: true },
  executors: { pi: executor },
});

const cand = buildP051PiCommandCodeCandidate();
const turn1 = await ctrl.handleTurn({
  taskId: "p051-turn-1",
  prompt: P051_PROMPTS.turn1,
  taskClass: "small_edit",
  requiresWrite: true,
  divisible: false,
  canResolveWithDirectTool: false,
  candidates: [cand],
});

const op = ctrl.getOperationalState();
const sess = op.activeSessionId ? op.sessions[op.activeSessionId] : null;
const leaks = sess?.authorizedSessionDir ? scanDirectoryForCredentialLeaks(sess.authorizedSessionDir).length : 0;
if (leaks > 0) throw new Error(`Credential leak detected inside authorizedSessionDir: ${leaks}`);
const billingAfter = await checkCommandCodeBillingGateForP051();
const audit = executor.auditLog[0] ?? null;
const authorizedSessionFiles = sess?.authorizedSessionDir && existsSync(sess.authorizedSessionDir)
  ? readdirSync(sess.authorizedSessionDir).filter((f) => f.endsWith(".jsonl"))
  : [];
const capsuleRuntimeDir = join(iduCapsulesHome, "runtime", "capsules");
const remainingCapsules = existsSync(capsuleRuntimeDir) ? readdirSync(capsuleRuntimeDir) : [];
const effectiveToolSurface = {
  declaredPiTools: audit?.declaredPiTools ?? null,
  observedToolNames: audit?.observedToolNames ?? [],
  argsToolsFlag: audit?.args ? (audit.args.includes("--tools") ? audit.args[audit.args.indexOf("--tools") + 1] ?? null : null) : null,
};
const ver1 = runP051ExternalVerifier({ layout, stage: 1 });
writeFileSync(
  join(artifactsDir, "process1-result.json"),
  JSON.stringify(
    {
      turn1,
      sess,
      audit,
      cockpitIsolationAudit: { isolated: cockpitAudit.isolated, remainingProviderEnvKeys: cockpitAudit.remainingProviderEnvKeys, piOffline: cockpitAudit.sanitizedEnv.PI_OFFLINE === "1" },
      billingBefore,
      billingAfter,
      effectiveToolSurface,
      authorizedSessionFiles,
      capsuleCleanedUp: audit?.capsuleCleanedUp ?? null,
      remainingCapsules,
      verifier1: ver1,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
if (!ver1.passed || op.pendingUnknownOutcomes.length > 0 || !sess?.nativeSessionId || authorizedSessionFiles.length === 0 || !billingAfter.safe) {
  throw new Error(`Process 1 gate stopped cleanly (ver1=${ver1.passed}, nativeId=${sess?.nativeSessionId ?? "null"}, sessFiles=${authorizedSessionFiles.length}, unknown=${op.pendingUnknownOutcomes.length}, billingSafe=${billingAfter.safe}). Do NOT proceed to Process 2.`);
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Process 1 failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
