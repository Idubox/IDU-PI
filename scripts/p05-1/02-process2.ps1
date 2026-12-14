<#
.SYNOPSIS
PODA P05.1 Native Continuity Pilot - Process 2 (Controller Restart + External Mutation + Turn 2 Resume).

.DESCRIPTION
Runs inside a brand-new OS process AFTER Process 1 exited. Applies external workspace modification
(`src/pricing/types.ts`), records delta, verifies `buildAbsenceCatchup`, and resumes the EXACT
Pi `nativeSessionId` created in Process 1 via `--session <nativeId> --session-dir <authorizedSessionDir>`.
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
  applyP051ExternalWorkspaceMutation,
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
if (!p1?.verifier1?.passed || !p1?.sess?.nativeSessionId) {
  throw new Error("Process 1 did not complete cleanly with valid nativeSessionId; halting before Process 2.");
}

const billingBefore = await checkCommandCodeBillingGateForP051();
if (!billingBefore.safe) {
  throw new Error(`Process 2 pre-turn billing/quota check failed closed: ${billingBefore.reason}`);
}
const p1Start5h = p1?.billingBefore?.remaining5hPct ?? null;
const p1StartWk = p1?.billingBefore?.remainingWeeklyPct ?? null;
const used5hBefore = (typeof p1Start5h === "number" && typeof billingBefore.remaining5hPct === "number")
  ? Math.round((p1Start5h - billingBefore.remaining5hPct) * 100) / 100
  : null;
const usedWkBefore = (typeof p1StartWk === "number" && typeof billingBefore.remainingWeeklyPct === "number")
  ? Math.round((p1StartWk - billingBefore.remainingWeeklyPct) * 100) / 100
  : null;
if (used5hBefore === null || usedWkBefore === null || used5hBefore < 0 || usedWkBefore < 0 || used5hBefore >= P051_PI_FROZEN_BUDGET.commandCodeMax5hPp || usedWkBefore >= P051_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
  throw new Error(`Process 2 quota attribution fail-closed: used5hBefore=${used5hBefore}, usedWkBefore=${usedWkBefore}`);
}

const ccKey = resolveLocalCommandCodeKeyForCapsule();
if (!ccKey) throw new Error("CommandCode credential unavailable in local storage.");

// Apply external modification between controller runs & record delta cleanly
const mutated = applyP051ExternalWorkspaceMutation(wsDir);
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
ctrl.getOperationalState().workspaceDeltas.push({
  eventId: "ext-mutation-between-p1-p2",
  turnNumber: 1.5,
  timestamp: new Date().toISOString(),
  actorSessionId: "external-operator",
  actorRoute: "R0_DIRECT_TOOL",
  actorHarness: "git-patch",
  summary: "External update added paddingRatioPermille?: number to src/grid/types.ts",
  changedFiles: mutated,
  commitRef: null,
});

const cand = buildP051PiCommandCodeCandidate();
const turn2 = await ctrl.handleTurn({
  taskId: "p051-turn-2",
  prompt: P051_PROMPTS.turn2,
  taskClass: "small_edit",
  requiresWrite: true,
  divisible: false,
  canResolveWithDirectTool: false,
  candidates: [cand],
});
const sess2 = ctrl.getOperationalState().sessions[ctrl.getOperationalState().activeSessionId];
const exactNativeResumed = sess2?.nativeSessionId === p1.sess.nativeSessionId && turn2.route.reusedSessionId === p1.sess.sessionId;
const leaks2 = sess2?.authorizedSessionDir ? scanDirectoryForCredentialLeaks(sess2.authorizedSessionDir).length : 0;
if (leaks2 > 0) throw new Error(`Credential leak detected inside authorizedSessionDir: ${leaks2}`);
const billingAfter = await checkCommandCodeBillingGateForP051();
const audit = executor.auditLog[0] ?? null;
const authorizedSessionFiles = sess2?.authorizedSessionDir && existsSync(sess2.authorizedSessionDir)
  ? readdirSync(sess2.authorizedSessionDir).filter((f) => f.endsWith(".jsonl"))
  : [];
const capsuleRuntimeDir = join(iduCapsulesHome, "runtime", "capsules");
const remainingCapsules = existsSync(capsuleRuntimeDir) ? readdirSync(capsuleRuntimeDir) : [];
const effectiveToolSurface = {
  declaredPiTools: audit?.declaredPiTools ?? null,
  observedToolNames: audit?.observedToolNames ?? [],
  argsToolsFlag: audit?.args ? (audit.args.includes("--tools") ? audit.args[audit.args.indexOf("--tools") + 1] ?? null : null) : null,
};
const absenceCatchupDelivered = Boolean(turn2.route.absenceCatchup && turn2.route.absenceCatchup.missedEvents.length >= 1 && turn2.route.absenceCatchup.summaryText.includes("paddingRatioPermille"));
const ver2 = runP051ExternalVerifier({ layout, stage: 2 });
writeFileSync(
  join(artifactsDir, "process2-result.json"),
  JSON.stringify(
    {
      turn2,
      sess2,
      audit,
      exactNativeResumed,
      absenceCatchupDelivered,
      billingBefore,
      billingAfter,
      effectiveToolSurface,
      authorizedSessionFiles,
      capsuleCleanedUp: audit?.capsuleCleanedUp ?? null,
      remainingCapsules,
      verifier2: ver2,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);
if (!exactNativeResumed || !ver2.passed || ctrl.getOperationalState().pendingUnknownOutcomes.length > 0 || authorizedSessionFiles.length === 0 || !billingAfter.safe) {
  throw new Error(`Process 2 failed continuity/verifier/billing (resumed=${exactNativeResumed}, ver2=${ver2.passed}, sessFiles=${authorizedSessionFiles.length}, billingSafe=${billingAfter.safe}).`);
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Process 2 failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
