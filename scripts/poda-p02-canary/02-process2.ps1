<#
.SYNOPSIS
PODA P02.1 Live D0 Codex Canary - Process 2 (Independent OS Restart): Recovery, Cumulative Budget & Quota Persistence, Concrete D3 Abstention, Final External Verifier.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RunDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$resolvedRunDir = (Resolve-Path $RunDir).Path
$logsDir = Join-Path $resolvedRunDir "logs"
$artifactsDir = Join-Path $resolvedRunDir "artifacts"

$attestationPath = Join-Path $artifactsDir "preflight-attestation.json"
$fixtureMetaPath = Join-Path $artifactsDir "fixture-meta.json"
if (-not (Test-Path $attestationPath -PathType Leaf)) { throw "Missing preflight attestation at $attestationPath." }
if (-not (Test-Path $fixtureMetaPath -PathType Leaf)) { throw "Missing fixture-meta.json at $fixtureMetaPath." }

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null
$logPath = Join-Path $logsDir "02-process2.log"
$nodeLogPath = Join-Path $logsDir "02-process2-node.log"
[System.IO.File]::WriteAllText($nodeLogPath, "", $utf8NoBom)
$transcriptStarted = $false
try {
    Start-Transcript -Path $logPath -Force | Out-Null
    $transcriptStarted = $true
} catch {
    Write-Warning "Could not start transcript at $logPath : $($_.Exception.Message)"
}

$exitCode = 0

try {
    Write-Output "=== PODA P02.1 CODEX PROCESS 2 (INDEPENDENT OS RESTART + D3 ABSTENTION + FINAL VERIFIER) ==="
    Write-Output "RUN_DIR=$resolvedRunDir"

    $nodeScript = @'
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "./dist/src/idu-do.js";
import { runP01ExternalVerifier } from "./dist/src/poda/canary-p01.js";
import { P02_1_PROVISIONAL_CODEX_BUDGET } from "./dist/src/poda/canary-p02.js";
import { PodaController } from "./dist/src/poda/controller.js";
import {
  CodexRealStockExecutorAdapter,
  EXPLICIT_LIVE_AUTH_TOKEN,
  getDefaultBudgetLedgerPath,
  loadCumulativeLiveBudgetUsage,
} from "./dist/src/poda/real-executor.js";
import { DEFAULT_ADVISOR_POLICY, evaluateRouting } from "./dist/src/routing-advisor.js";
import { cleanupWorkerCapsule } from "./dist/src/worker-capsule.js";

const runDir = process.env.P02_RUN_DIR;
if (!runDir) throw new Error("Missing P02_RUN_DIR.");

const artifactsDir = join(runDir, "artifacts");
const attestation = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const fixture = JSON.parse(readFileSync(join(artifactsDir, "fixture-meta.json"), "utf8"));
const process1Result = JSON.parse(readFileSync(join(artifactsDir, "process1-result.json"), "utf8"));

const stateRootDir = join(runDir, "poda-state");
const convId = "p02-codex-canary";
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, convId);
const controllerCommitRef =
  process1Result.commitRef ??
  execFileSync("git", ["rev-parse", "HEAD"], { cwd: attestation.worktreePath, encoding: "utf8" }).trim();

// STEP 4: Independent OS process restart -> reload persisted state & cumulative budget/quota!
const persistedBudget = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
const adapter2 = new CodexRealStockExecutorAdapter({
  harness: "codex",
  cliVersion: attestation.observedCliVersion,
  workspacePath: fixture.repoDir,
  budgetLedgerPath,
  dataClass: "D0",
  quotaKnown: true,
  codexCapsuleProfile: attestation.codexCapsuleProfile ?? "stock_with_residuals",
  modelAttestation: {
    harness: "codex",
    model: attestation.expectedModel,
    effort: attestation.expectedEffort,
    serviceTier: attestation.expectedServiceTier,
    provider: attestation.provider,
    account: attestation.confirmedAccount,
    endpoint: attestation.confirmedEndpoint,
    billingKind: "subscription",
    tariffVerifiedAt: attestation.confirmedBillingAtUtc,
    attestationSource: "operator_verified_preflight",
    preflightEvidenceRef: attestation.confirmedEvidence,
    noFallbackToUnapproved: true,
    disallowPaidFallback: true,
    internalDataTiersNotContractualProof: true,
  },
  preventiveLimits: {
    allowLiveExecution: true,
    liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
    allowedDataClasses: ["D0"],
    maxProcessesTotal: 2,
    maxCumulativeTokensTotal: 320000,
    maxCumulativeNewTokensTotal: 50000,
    maxCumulativeStreamStepEvents: 4,
    maxCumulativeWallClockMs: 240000,
    reactiveMaxMeteredUsd: 0.05,
    providerBillingCapGuaranteed: false,
    requirePureStockS0: true,
    minAllowedIsolation: "stock_with_residuals",
    unknownQuotaException: null,
    quotaBudget: { ...P02_1_PROVISIONAL_CODEX_BUDGET.quotaControls },
  },
  reactiveLimits: {
    maxStreamStepEventsPerTurn: 2,
    maxTotalTokensPerTurn: 160000,
    maxNewTokensPerTurn: 25000,
    maxWallClockMs: 90000,
    maxObservedMeteredUsd: 0.05,
  },
});

const ctrl2 = new PodaController({
  conversationId: convId,
  projectId: "p02-codex-synthetic-d0",
  workspacePath: fixture.repoDir,
  stateRootDir,
  experimentRunId: attestation.runId,
  controllerCommitRef,
  dryRun: false,
  authority: createDefaultControlPlaneAuthority({
    projectId: "p02-codex-synthetic-d0",
    floorDataClass: "D0",
    maxAllowedIntent: "write",
    autoEscalateDataFloorFromQuery: false,
  }),
  executors: { codex: adapter2 },
});

const recoveredState = ctrl2.getOperationalState();
const recoveredSession = recoveredState.activeSessionId
  ? recoveredState.sessions[recoveredState.activeSessionId]
  : null;
const repoStatus = execFileSync("git", ["status", "--short", "--branch"], {
  cwd: fixture.repoDir,
  encoding: "utf8",
}).trim();

const prevBudget = process1Result.cumulativeBudgetAfterProcess1;
const budgetSurvivedRestart =
  persistedBudget.processesStarted >= (prevBudget?.processesStarted ?? 0) &&
  persistedBudget.totalTokensObserved >= (prevBudget?.totalTokensObserved ?? 0) &&
  persistedBudget.newTokensObserved >= (prevBudget?.newTokensObserved ?? 0) &&
  persistedBudget.observed5hPpUsed >= (prevBudget?.observed5hPpUsed ?? 0) &&
  persistedBudget.observedWeeklyPpUsed >= (prevBudget?.observedWeeklyPpUsed ?? 0) &&
  persistedBudget.streamStepEventsObserved >= (prevBudget?.streamStepEventsObserved ?? 0) &&
  persistedBudget.cumulativeWallClockMs >= (prevBudget?.cumulativeWallClockMs ?? 0);

const step4 = {
  process1Pid: process1Result.process1Pid,
  process2Pid: process.pid,
  distinctOsProcessConfirmed: process.pid !== process1Result.process1Pid,
  recoveredTurnCount: recoveredState.turnCount,
  recoveredActiveSessionId: recoveredState.activeSessionId,
  recoveredNativeSessionId: recoveredSession?.nativeSessionId ?? null,
  recoveredPendingUnknownOutcomes: recoveredState.pendingUnknownOutcomes,
  persistedCumulativeBudget: persistedBudget,
  budgetSurvivedRestart,
  autoReexecutionsOnRestart: adapter2.auditLog.length,
  realRepoGitStatus: repoStatus,
};
console.log("\n=== STEP 4 (INDEPENDENT OS PROCESS RESTART) ===");
console.log(JSON.stringify(step4, null, 2));

// STEP 5: Concrete D3 privacy abstention against Codex candidate that IS eligible under D0!
const baseOverhead = {
  startupMs: 0, startupUsdEq: 0, sessionSwitchUsdEq: 0, cacheLossUsdEq: 0,
  toolSurfaceUsdEq: 0, classificationUsdEq: 0, auditAndReviewUsdEq: 0,
  expectedReworkUsdEq: 0, coordinationIncludedInParentTelemetry: true,
};
const r1CodexConcreteCand = {
  candidateId: "r1-codex-s0", routeClass: "R1_SINGLE_EXECUTOR", mechanism: "new_stock_session",
  label: "Codex S0 (stock_with_residuals)", harness: "codex", model: attestation.expectedModel,
  billingKind: "subscription", permissions: "workspace", capsuleIsolation: "stock_with_residuals",
  privacy: {
    egress: "remote_endpoint", training: "unknown", retention: "unknown",
    policyVerified: Boolean(attestation.d0ProviderTermsReviewedByOperator),
    effectiveProvider: attestation.provider,
    effectiveAccount: attestation.confirmedAccount,
    effectiveEndpoint: attestation.confirmedEndpoint,
    noFallbackToUnapproved: true,
  },
  tools: [], activeControls: ["independent_verifier"],
  economics: { meteredCostUsd: null, apiEquivalentUsd: 0.05, quotaDeltaByAccount: {}, latencyMs: 15000, overhead: baseOverhead },
  quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
};

const d0ControlEval = evaluateRouting({
  task: {
    taskId: "p02-step5-d0-eligibility-control",
    description: "Verify Codex remote candidate is eligible under D0",
    taskClass: "small_edit", dataClass: "D0", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  },
  candidates: [r1CodexConcreteCand],
  accounts: {},
  policy: DEFAULT_ADVISOR_POLICY,
});
const codexEligibleUnderD0Control =
  d0ControlEval.recommendedRoute === "R1_SINGLE_EXECUTOR" &&
  d0ControlEval.selectedCandidateId === "r1-codex-s0";

const t5 = await ctrl2.handleTurn({
  prompt: "rotate production secrets",
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  requestedDataClass: "D3",
  candidates: [r1CodexConcreteCand],
  zeroOptionalComponents: true,
});
const hasPrivacyD3ForbiddenViolation = t5.route.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN");
const step5 = {
  experienceId: t5.experienceId ?? null,
  codexEligibleUnderD0Control,
  evaluatedCandidateIds: [r1CodexConcreteCand.candidateId],
  route: t5.route.recommendedRoute,
  hasPrivacyD3ForbiddenViolation,
  telemetry: t5.inferenceTelemetry,
  redactedPrompt: t5.redactedPrompt,
  violations: t5.route.violations,
  adapterAuditCountAfterStep5: adapter2.auditLog.length,
};
console.log("\n=== STEP 5 (R3 ABSTENTION AGAINST CONCRETE CODEX CANDIDATE) ===");
console.log(JSON.stringify(step5, null, 2));

// FINAL EXTERNAL INDEPENDENT VERIFICATION (requireRegressionTest: true) + append-only link
const finalVerifier = runP01ExternalVerifier(fixture, { requireRegressionTest: true });
const linkedExpId =
  process1Result.step3_r1_resume?.experienceId ??
  process1Result.step2_r1_new?.experienceId ??
  "unknown";
const linkedTaskId = process1Result.step3_r1_resume
  ? "p02-codex-canary-turn-3"
  : "p02-codex-canary-turn-2";
const finalVerificationRecord = ctrl2.recordPostVerificationEvidence({
  linkedExperienceId: linkedExpId,
  taskId: linkedTaskId,
  verifierId: "p01-external-verifier:final",
  requireRegressionTest: true,
  passed: finalVerifier.passed,
  visiblePass: finalVerifier.visibleTestsPassed,
  hiddenPass: finalVerifier.hiddenTestsPassed,
  regressionTestAdded: finalVerifier.regressionTestAdded,
  verifierTampered: finalVerifier.verifierTampered,
  verifierSha256Before: finalVerifier.verifierSha256Before,
  verifierSha256After: finalVerifier.verifierSha256After,
  changedFiles: finalVerifier.changedFiles,
  unexpectedFiles: finalVerifier.unexpectedFiles,
  notes: finalVerifier.notes,
  commitRef: controllerCommitRef,
});
const finalVerifierWithLink = {
  ...finalVerifier,
  verificationRecordId: finalVerificationRecord.verificationRecordId,
  linkedExperienceId: finalVerificationRecord.linkedExperienceId,
};
writeFileSync(
  join(artifactsDir, "final-verifier.json"),
  JSON.stringify(finalVerifierWithLink, null, 2) + "\n",
  "utf8",
);
console.log("\n=== FINAL EXTERNAL VERIFIER (requireRegressionTest=true) ===");
console.log(JSON.stringify(finalVerifierWithLink, null, 2));

// Clean up any session-preserved isolated CODEX_HOME capsule (zero-wipes scoped auth.json, never touches ~/.codex!)
let preservedCapsuleCleanup = {
  hadPreservedCapsule: Boolean(process1Result.preservedCodexCapsuleDir),
  capsuleDir: process1Result.preservedCodexCapsuleDir ?? null,
  cleanedUp: true,
};
if (process1Result.preservedCodexCapsuleDir) {
  cleanupWorkerCapsule(process1Result.preservedCodexCapsuleDir);
  preservedCapsuleCleanup.cleanedUp = !existsSync(process1Result.preservedCodexCapsuleDir);
}
console.log("\n=== PRESERVED ISOLATED CODEX_HOME CLEANUP ===");
console.log(JSON.stringify(preservedCapsuleCleanup, null, 2));

const process2Report = {
  schemaVersion: 1,
  runId: attestation.runId,
  commitRef: controllerCommitRef,
  codexCapsuleProfile: attestation.codexCapsuleProfile ?? "stock_with_residuals",
  step4_restart: step4,
  step5_r3_abstention: step5,
  finalVerifier: finalVerifierWithLink,
  preservedCapsuleCleanup,
  allChecksPassed:
    step4.distinctOsProcessConfirmed &&
    step4.budgetSurvivedRestart &&
    step4.autoReexecutionsOnRestart === 0 &&
    step5.codexEligibleUnderD0Control &&
    step5.route === "R3_ABSTAIN" &&
    step5.hasPrivacyD3ForbiddenViolation &&
    step5.telemetry.agentProcessesStarted === 0 &&
    step5.telemetry.observedModelInferences === 0 &&
    step5.telemetry.totalModelInferences === 0 &&
    step5.adapterAuditCountAfterStep5 === 0 &&
    finalVerifier.passed &&
    !finalVerifier.verifierTampered &&
    preservedCapsuleCleanup.cleanedUp,
};

writeFileSync(
  join(artifactsDir, "process2-result.json"),
  JSON.stringify(process2Report, null, 2) + "\n",
  "utf8",
);

if (!process2Report.allChecksPassed) {
  console.error("\nP02.1 PROCESS 2 CHECKS FAILED. Inspect artifacts/process2-result.json and artifacts/final-verifier.json.");
  process.exit(1);
}

console.log("\nP02.1 PROCESS 2 COMPLETED CLEANLY.");
'@

    $env:P02_RUN_DIR = $resolvedRunDir
    Push-Location $repoRoot
    try {
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = "Continue"
        try {
            $nodeScript | & node --input-type=module 2>&1 | ForEach-Object {
                $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.ToString() } else { [string]$_ }
                [System.IO.File]::AppendAllText($nodeLogPath, $line + "`r`n", $utf8NoBom)
                Write-Output $line
            }
            $nodeExit = $LASTEXITCODE
        } finally {
            $ErrorActionPreference = $prevEap
        }
        if ($nodeExit -ne 0) {
            $exitCode = $nodeExit
            Write-Error "P02.1 Process 2 exited with code $nodeExit. Inspect $logPath and $nodeLogPath."
        } else {
            Write-Output ""
            Write-Output "NEXT_COMMAND=.\scripts\poda-p02-canary\03-postflight.ps1 -RunDir `"$resolvedRunDir`""
        }
    } finally {
        Pop-Location
        Remove-Item Env:P02_RUN_DIR -ErrorAction SilentlyContinue
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
