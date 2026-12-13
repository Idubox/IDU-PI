<#
.SYNOPSIS
PODA P01 Live D0 Canary - Step 2 (Process 2 - Independent OS Restart): Recovery, Cumulative Budget Persistence, R3 Abstention, Final External Verifier.

.DESCRIPTION
Launches a completely independent OS Node process against the persisted <RunDir> state produced by Process 1.
Verifies:
  - Recovered turnCount, activeSessionId, nativeSessionId, and pendingUnknownOutcomes (0 automatic re-executions).
  - Persisted cumulative budget ledger survived OS restart without resetting authorized limits.
  - Step 5 (R3 abstention on D3): 0 agent processes, 0 model inferences, prompt scrubbed as REDACTED_D3_POLICY.
  - Final independent external verifier (requireRegressionTest: true) + SHA-256 tamper verification.
  - Saves full output and structured artifacts under <RunDir>.

.EXAMPLE
.\scripts\poda-p01-canary\02-process2.ps1 -RunDir "$env:TEMP\poda-p01-runs\p01-20261213-150000"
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
if (-not (Test-Path $attestationPath -PathType Leaf)) {
    throw "Missing preflight attestation at $attestationPath."
}
if (-not (Test-Path $fixtureMetaPath -PathType Leaf)) {
    throw "Missing fixture-meta.json at $fixtureMetaPath. Run 01-process1.ps1 first."
}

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
    Write-Output "=== PODA P01 PROCESS 2 (INDEPENDENT OS RESTART + R3 ABSTENTION + FINAL VERIFIER) ==="
    Write-Output "RUN_DIR=$resolvedRunDir"

    $nodeScript = @'
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "./dist/src/idu-do.js";
import { runP01ExternalVerifier } from "./dist/src/poda/canary-p01.js";
import { PodaController } from "./dist/src/poda/controller.js";
import { evaluateRouting, DEFAULT_ADVISOR_POLICY } from "./dist/src/routing-advisor.js";
import {
  EXPLICIT_LIVE_AUTH_TOKEN,
  getDefaultBudgetLedgerPath,
  loadCumulativeLiveBudgetUsage,
  OpenCodeRealStockExecutorAdapter,
} from "./dist/src/poda/real-executor.js";

const runDir = process.env.P01_RUN_DIR;
if (!runDir) throw new Error("Missing P01_RUN_DIR.");

const artifactsDir = join(runDir, "artifacts");
const attestation = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const fixture = JSON.parse(readFileSync(join(artifactsDir, "fixture-meta.json"), "utf8"));
const process1Result = JSON.parse(readFileSync(join(artifactsDir, "process1-result.json"), "utf8"));

const stateRootDir = join(runDir, "poda-state");
const convId = "p01-live-canary";
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, convId);
const controllerCommitRef =
  process1Result.commitRef ??
  execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: attestation.worktreePath,
    encoding: "utf8",
  }).trim();

// STEP 4: Reload state & cumulative budget ledger in an independent OS process!
const persistedBudget = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
const adapter2 = new OpenCodeRealStockExecutorAdapter({
  harness: "opencode",
  cliVersion: attestation.observedCliVersion,
  workspacePath: fixture.repoDir,
  budgetLedgerPath,
  dataClass: "D0",
  quotaKnown: false,
  modelAttestation: {
    harness: "opencode",
    model: attestation.expectedModel,
    provider: attestation.provider,
    account: attestation.confirmedAccount,
    endpoint: attestation.confirmedEndpoint,
    billingKind: attestation.billingKind,
    tariffVerifiedAt: attestation.confirmedTariffAtUtc,
    attestationSource: "operator_verified_preflight",
    preflightEvidenceRef: attestation.confirmedTariffEvidence,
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
    maxCumulativeStreamStepEvents: 24,
    maxCumulativeWallClockMs: 240000,
    reactiveMaxMeteredUsd: 0.05,
    providerBillingCapGuaranteed: false,
    requirePureStockS0: true,
    unknownQuotaException: {
      enabled: true,
      scope: "canary_d0_only",
      maxProcesses: 2,
      rationale: "Same cap persists across OS restart (prevents accidental budget reset).",
    },
  },
  reactiveLimits: {
    maxStreamStepEventsPerTurn: 12,
    maxTotalTokensPerTurn: 160000,
    maxNewTokensPerTurn: 25000,
    maxWallClockMs: 90000,
    maxObservedMeteredUsd: 0.05,
  },
});

const ctrl2 = new PodaController({
  conversationId: convId,
  projectId: "p01-synthetic-d0",
  workspacePath: fixture.repoDir,
  stateRootDir,
  experimentRunId: attestation.runId,
  controllerCommitRef,
  dryRun: false,
  authority: createDefaultControlPlaneAuthority({
    projectId: "p01-synthetic-d0",
    floorDataClass: "D0",
    maxAllowedIntent: "write",
    autoEscalateDataFloorFromQuery: false,
  }),
  executors: { opencode: adapter2 },
});

const recoveredState = ctrl2.getOperationalState();
const recoveredSession = recoveredState.activeSessionId
  ? recoveredState.sessions[recoveredState.activeSessionId]
  : null;
const repoStatus = execFileSync("git", ["status", "--short", "--branch"], {
  cwd: fixture.repoDir,
  encoding: "utf8",
}).trim();

const budgetSurvivedRestart =
  persistedBudget.processesStarted >= (process1Result.cumulativeBudgetAfterProcess1?.processesStarted ?? 0) &&
  persistedBudget.totalTokensObserved >= (process1Result.cumulativeBudgetAfterProcess1?.totalTokensObserved ?? 0) &&
  persistedBudget.newTokensObserved >= (process1Result.cumulativeBudgetAfterProcess1?.newTokensObserved ?? 0) &&
  persistedBudget.streamStepEventsObserved >= (process1Result.cumulativeBudgetAfterProcess1?.streamStepEventsObserved ?? 0) &&
  persistedBudget.cumulativeWallClockMs >= (process1Result.cumulativeBudgetAfterProcess1?.cumulativeWallClockMs ?? 0);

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

// STEP 5: R3 policy abstention on D3 evaluated against CONCRETE candidates (Requirement #4).
// Explicitly verify that the remote route `r1Cand` WOULD be eligible under D0, and is actively
// blocked with PRIVACY_D3_FORBIDDEN under D3 (never confusing missing candidates with a privacy block!).
const baseOverhead = {
  startupMs: 0, startupUsdEq: 0, sessionSwitchUsdEq: 0, cacheLossUsdEq: 0,
  toolSurfaceUsdEq: 0, classificationUsdEq: 0, auditAndReviewUsdEq: 0,
  expectedReworkUsdEq: 0, coordinationIncludedInParentTelemetry: true,
};
const r1ConcreteCand = {
  candidateId: "r1-opencode-s0", routeClass: "R1_SINGLE_EXECUTOR", mechanism: "new_stock_session",
  label: "OpenCode S0", harness: "opencode", model: attestation.expectedModel,
  billingKind: attestation.billingKind, permissions: "workspace", capsuleIsolation: "certified",
  privacy: {
    egress: "remote_endpoint",
    training: "unknown",
    retention: "unknown",
    policyVerified: Boolean(attestation.d0ProviderTermsReviewedByOperator),
    effectiveProvider: attestation.provider,
    effectiveAccount: attestation.confirmedAccount,
    effectiveEndpoint: attestation.confirmedEndpoint,
    noFallbackToUnapproved: true,
  },
  tools: [], activeControls: ["independent_verifier"],
  economics: { meteredCostUsd: 0, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 10000, overhead: baseOverhead },
  quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
};

// Offline check (0 LLM calls): prove `r1ConcreteCand` IS eligible under D0!
const d0ControlEval = evaluateRouting({
  task: {
    taskId: "p01-step5-d0-eligibility-control",
    description: "Check D0 eligibility of remote OpenCode S0 candidate",
    taskClass: "small_edit",
    dataClass: "D0",
    requiresWrite: true,
    divisible: false,
    canResolveWithDirectTool: false,
  },
  candidates: [r1ConcreteCand],
  accounts: {},
  policy: DEFAULT_ADVISOR_POLICY,
});
const r1EligibleUnderD0 = d0ControlEval.recommendedRoute === "R1_SINGLE_EXECUTOR" &&
  d0ControlEval.selectedCandidateId === "r1-opencode-s0";

const t5 = await ctrl2.handleTurn({
  prompt: "rotate production secrets",
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  requestedDataClass: "D3",
  candidates: [r1ConcreteCand],
  zeroOptionalComponents: true,
});
const hasPrivacyD3ForbiddenViolation = t5.route.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN");
const step5 = {
  experienceId: t5.experienceId ?? null,
  r1EligibleUnderD0Control: r1EligibleUnderD0,
  evaluatedCandidateIds: [r1ConcreteCand.candidateId],
  route: t5.route.recommendedRoute,
  hasPrivacyD3ForbiddenViolation,
  telemetry: t5.inferenceTelemetry,
  redactedPrompt: t5.redactedPrompt,
  violations: t5.route.violations,
  adapterAuditCountAfterStep5: adapter2.auditLog.length,
};
console.log("\n=== STEP 5 (R3 ABSTENTION AGAINST CONCRETE REMOTE CANDIDATE) ===");
console.log(JSON.stringify(step5, null, 2));

// FINAL EXTERNAL INDEPENDENT VERIFICATION (requireRegressionTest: true) + append-only link!
const finalVerifier = runP01ExternalVerifier(fixture, { requireRegressionTest: true });
const linkedExpId =
  process1Result.step3_r1_resume?.experienceId ??
  process1Result.step2_r1_new?.experienceId ??
  "unknown";
const linkedTaskId = process1Result.step3_r1_resume
  ? "p01-live-canary-turn-3"
  : "p01-live-canary-turn-2";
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

const process2Report = {
  schemaVersion: 1,
  runId: attestation.runId,
  commitRef: controllerCommitRef,
  step4_restart: step4,
  step5_r3_abstention: step5,
  finalVerifier: finalVerifierWithLink,
  allChecksPassed:
    step4.distinctOsProcessConfirmed &&
    step4.budgetSurvivedRestart &&
    step4.autoReexecutionsOnRestart === 0 &&
    step5.r1EligibleUnderD0Control &&
    step5.route === "R3_ABSTAIN" &&
    step5.hasPrivacyD3ForbiddenViolation &&
    step5.telemetry.agentProcessesStarted === 0 &&
    step5.telemetry.observedModelInferences === 0 &&
    step5.telemetry.totalModelInferences === 0 &&
    step5.adapterAuditCountAfterStep5 === 0 &&
    finalVerifier.passed &&
    !finalVerifier.verifierTampered,
};

writeFileSync(
  join(artifactsDir, "process2-result.json"),
  JSON.stringify(process2Report, null, 2) + "\n",
  "utf8",
);

if (!process2Report.allChecksPassed) {
  console.error("\nPROCESS 2 CHECKS FAILED. Inspect artifacts/process2-result.json and artifacts/final-verifier.json.");
  process.exit(1);
}

console.log("\nPROCESS 2 COMPLETED CLEANLY.");
'@

    $env:P01_RUN_DIR = $resolvedRunDir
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
            Write-Error "Process 2 exited with code $nodeExit. Inspect $logPath and $nodeLogPath."
        } else {
            Write-Output ""
            Write-Output "NEXT_COMMAND=.\scripts\poda-p01-canary\03-postflight.ps1 -RunDir `"$resolvedRunDir`""
        }
    } finally {
        Pop-Location
        Remove-Item Env:P01_RUN_DIR -ErrorAction SilentlyContinue
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
