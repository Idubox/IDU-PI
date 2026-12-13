<#
.SYNOPSIS
PODA P01 Live D0 Canary - Step 1 (Process 1): Fixture Seed, Baseline Defect Check, R0, R1 New, Intermediate Verifier, R1 Resume.

.DESCRIPTION
Runs inside a dedicated OS process (Process 1) and exits cleanly so Process 2 can test a real OS restart.
Enforces:
  - Valid operator-confirmed preflight-attestation.json from 00-preflight.ps1.
  - Baseline expected-defect verification (aborts on infrastructure error before any model call).
  - Honest D0 privacy attestation (training: "unknown", retention: "unknown"; never claims unverified ZDR).
  - Hard stop if Step 2 fails, exceeds limits, is blocked, or ends with outcomeUnknown (never runs Step 3).
  - Intermediate independent external verifier after Step 2 (requireRegressionTest: false).
  - Strict verification that Step 3 resumes the exact native `ses...` session created in Step 2.
  - Saves all logs, telemetry, verifier verdicts, and cumulative budget under <RunDir>.

.EXAMPLE
.\scripts\poda-p01-canary\01-process1.ps1 -RunDir "$env:TEMP\poda-p01-runs\p01-20261213-150000"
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

if (-not (Test-Path $attestationPath -PathType Leaf)) {
    throw "Missing preflight attestation at $attestationPath. Run 00-preflight.ps1 first."
}

$att = Get-Content -LiteralPath $attestationPath -Raw | ConvertFrom-Json
if (-not $att.preflightPassed -or -not $att.operatorConfirmed -or -not $att.cliVersionMatched -or -not $att.exactModelMatched) {
    throw "Preflight attestation at $attestationPath is not valid/confirmed. Re-run 00-preflight.ps1 successfully before running Process 1."
}

New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$logPath = Join-Path $logsDir "01-process1.log"
$nodeLogPath = Join-Path $logsDir "01-process1-node.log"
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
    Write-Output "=== PODA P01 PROCESS 1 (REAL LIVE D0 CANARY - MAX 2 OPENCODE PROCESSES) ==="
    Write-Output "RUN_DIR=$resolvedRunDir"
    Write-Output "MODEL=$($att.expectedModel)"
    Write-Output "CLI_VERSION=$($att.observedCliVersion)"
    Write-Output "MANUAL_ABORT=Press Ctrl+C to trigger AbortController + killProcessTree (taskkill /T /F)"

    $nodeScript = @'
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "./dist/src/idu-do.js";
import {
  createP01SyntheticCanaryFixture,
  runP01ExternalVerifier,
  verifyP01BaselineExpectedDefect,
} from "./dist/src/poda/canary-p01.js";
import { PodaController } from "./dist/src/poda/controller.js";
import {
  EXPLICIT_LIVE_AUTH_TOKEN,
  getDefaultBudgetLedgerPath,
  OpenCodeRealStockExecutorAdapter,
} from "./dist/src/poda/real-executor.js";

const runDir = process.env.P01_RUN_DIR;
if (!runDir) throw new Error("Missing P01_RUN_DIR.");

const artifactsDir = join(runDir, "artifacts");
const attestation = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
if (
  !attestation.preflightPassed ||
  !attestation.operatorConfirmed ||
  !attestation.cliVersionMatched ||
  !attestation.exactModelMatched ||
  attestation.dataClass !== "D0" ||
  !attestation.confirmedTariffAtUtc ||
  !attestation.confirmedAccount ||
  !attestation.confirmedEndpoint ||
  !attestation.confirmedTariffEvidence
) {
  throw new Error("Invalid or unconfirmed preflight-attestation.json; aborting before any model call.");
}

const ac = new AbortController();
process.on("SIGINT", () => {
  console.error("\n[SIGINT] Aborting Process 1 and killing child process tree...");
  ac.abort();
});

const workspaceBaseDir = join(runDir, "canary-workspace");
mkdirSync(workspaceBaseDir, { recursive: true });
const fixture = createP01SyntheticCanaryFixture(workspaceBaseDir);
const stateRootDir = join(runDir, "poda-state");
const convId = "p01-live-canary";
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, convId);
const model = attestation.expectedModel;
const controllerCommitRef = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: attestation.worktreePath,
  encoding: "utf8",
}).trim();

writeFileSync(join(artifactsDir, "fixture-meta.json"), JSON.stringify(fixture, null, 2) + "\n", "utf8");
console.log("CANARY_REPO_DIR=" + fixture.repoDir);
console.log("VERIFIER_SHA256_BEFORE=" + fixture.verifierSha256Before);

// Operational Check #4: Confirm fixture fails for the EXPECTED synthetic defect, NOT an infrastructure error.
const baselineDefect = verifyP01BaselineExpectedDefect(fixture);
writeFileSync(
  join(artifactsDir, "baseline-defect-check.json"),
  JSON.stringify(baselineDefect, null, 2) + "\n",
  "utf8",
);
console.log("\n=== BASELINE EXPECTED DEFECT CHECK ===");
console.log(JSON.stringify(baselineDefect, null, 2));
if (!baselineDefect.validBaselineFailure) {
  throw new Error("Baseline fixture did NOT fail for the expected synthetic defect: " + baselineDefect.detail);
}

const adapter = new OpenCodeRealStockExecutorAdapter({
  harness: "opencode",
  cliVersion: attestation.observedCliVersion,
  workspacePath: fixture.repoDir,
  budgetLedgerPath,
  dataClass: "D0",
  quotaKnown: false,
  abortSignal: ac.signal,
  modelAttestation: {
    harness: "opencode",
    model,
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
      rationale: "OpenCode lacks headless quota meters; strictly bounded to 2 D0 canary processes.",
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

const ctrl = new PodaController({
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
  directResolvers: [
    {
      id: "local-git-status",
      description: "Read real git status without LLM",
      intent: "read",
      idempotent: true,
      endpointPolicy: {
        name: "local-git-status",
        egress: "local_only",
        training: "deny",
        retention: "zero",
        policyVerified: true,
        effectiveEndpoint: null,
      },
      matches: (q) => q.toLowerCase().includes("git status"),
      execute: async () => ({
        status: execFileSync("git", ["status", "--short", "--branch"], {
          cwd: fixture.repoDir,
          encoding: "utf8",
        }).trim(),
      }),
    },
  ],
  executors: { opencode: adapter },
});

const baseOverhead = {
  startupMs: 0, startupUsdEq: 0, sessionSwitchUsdEq: 0, cacheLossUsdEq: 0,
  toolSurfaceUsdEq: 0, classificationUsdEq: 0, auditAndReviewUsdEq: 0,
  expectedReworkUsdEq: 0, coordinationIncludedInParentTelemetry: true,
};

const r0Cand = {
  candidateId: "r0-git", routeClass: "R0_DIRECT_TOOL", mechanism: "local_cli",
  label: "Local git status", harness: null, model: null, billingKind: "none",
  permissions: "read-only", capsuleIsolation: "not_applicable",
  privacy: {
    egress: "local_only", training: "deny", retention: "zero", policyVerified: true,
    effectiveProvider: "local-os", effectiveAccount: null, effectiveEndpoint: null,
    noFallbackToUnapproved: true,
  },
  tools: [], activeControls: ["independent_verifier"],
  economics: { meteredCostUsd: 0, apiEquivalentUsd: 0, quotaDeltaByAccount: {}, latencyMs: 20, overhead: baseOverhead },
  quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
};

// Operational Check #3: Honest D0 privacy — NEVER declare unverified no-training or ZDR!
// `training: "unknown"` and `retention: "unknown"` keep this candidate automatically fail-closed on D1/D2.
const r1Cand = {
  candidateId: "r1-opencode-s0", routeClass: "R1_SINGLE_EXECUTOR", mechanism: "new_stock_session",
  label: "OpenCode S0", harness: "opencode", model, billingKind: attestation.billingKind,
  permissions: "workspace", capsuleIsolation: "certified",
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

const report = {
  schemaVersion: 1,
  runId: attestation.runId,
  commitRef: controllerCommitRef,
  process1Pid: process.pid,
  baselineDefect,
  step1_r0: null,
  step2_r1_new: null,
  intermediateVerifier: null,
  step3_r1_resume: null,
  stoppedBeforeStep3: false,
  stopReason: null,
  cumulativeBudgetAfterProcess1: null,
};

const saveReport = () => {
  report.cumulativeBudgetAfterProcess1 = adapter.getCumulativeUsage();
  writeFileSync(join(artifactsDir, "process1-result.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
};

// STEP 1: R0 (0 LLM)
const t1 = await ctrl.handleTurn({
  prompt: "Check real git status",
  taskClass: "lookup", requiresWrite: false, divisible: false, canResolveWithDirectTool: true,
  candidates: [r0Cand, r1Cand], zeroOptionalComponents: true,
});
report.step1_r0 = {
  experienceId: t1.experienceId ?? null,
  route: t1.route.recommendedRoute,
  telemetry: t1.inferenceTelemetry,
  summary: t1.responseSummary,
};
console.log("\n=== STEP 1 (R0) ===");
console.log(JSON.stringify(report.step1_r0, null, 2));
if (t1.route.recommendedRoute !== "R0_DIRECT_TOOL" || t1.inferenceTelemetry.agentProcessesStarted !== 0) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = "Step 1 did not resolve cleanly via R0_DIRECT_TOOL with 0 agent processes.";
  saveReport();
  throw new Error(report.stopReason);
}

// STEP 2: R1 new stock OpenCode S0
const t2 = await ctrl.handleTurn({
  prompt: "Fix the bug in src/duration.mjs so node --test passes and reject zero or negative values with RangeError. Do not add dependencies.",
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  candidates: [r1Cand], zeroOptionalComponents: true,
});
const opAfterStep2 = ctrl.getOperationalState();
const step2SessionId = opAfterStep2.activeSessionId;
const step2Session = step2SessionId ? opAfterStep2.sessions[step2SessionId] : null;
const step2NativeSessionId = step2Session?.nativeSessionId ?? null;
const step2Audit = adapter.auditLog.at(-1) ?? null;

report.step2_r1_new = {
  experienceId: t2.experienceId ?? null,
  route: t2.route,
  executionProvenance: t2.executionProvenance,
  telemetry: t2.inferenceTelemetry,
  summary: t2.responseSummary,
  sessionId: step2SessionId,
  nativeSessionId: step2NativeSessionId,
  pendingUnknownOutcomes: opAfterStep2.pendingUnknownOutcomes,
  audit: step2Audit,
};
console.log("\n=== STEP 2 (R1 NEW) ===");
console.log(JSON.stringify(report.step2_r1_new, null, 2));

// Operational Check #6: Hard stop if Step 2 failed, hit limits, was blocked, or ended with outcomeUnknown!
const step2AbortReasons = [];
if (t2.route.recommendedRoute !== "R1_SINGLE_EXECUTOR") {
  step2AbortReasons.push("Step 2 route was " + t2.route.recommendedRoute + " (expected R1_SINGLE_EXECUTOR).");
}
if (t2.executionProvenance !== "real_stock_executor") {
  step2AbortReasons.push("Step 2 provenance was " + t2.executionProvenance + ".");
}
if (t2.inferenceTelemetry.agentProcessesStarted !== 1) {
  step2AbortReasons.push("Step 2 started " + t2.inferenceTelemetry.agentProcessesStarted + " agent processes (expected 1; likely blocked by preventive gate).");
}
if (!step2Audit || step2Audit.reactiveAbort.triggered) {
  step2AbortReasons.push("Step 2 triggered reactive abort: " + (step2Audit?.reactiveAbort?.reason ?? "missing audit record"));
}
if (opAfterStep2.pendingUnknownOutcomes.length > 0) {
  step2AbortReasons.push("Step 2 ended with outcomeUnknown=true (pendingUnknownOutcomes.length=" + opAfterStep2.pendingUnknownOutcomes.length + ").");
}
if (t2.responseSummary.startsWith("Preventive gate refused")) {
  step2AbortReasons.push("Step 2 refused by preventive gate: " + t2.responseSummary);
}

if (step2AbortReasons.length > 0) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = "STEP 2 HARD STOP (Check #6): " + step2AbortReasons.join(" | ");
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

// Operational Check #5: Intermediate external verifier right after Step 2 (implementation ONLY; regression test NOT required yet).
const intermediateVerifier = runP01ExternalVerifier(fixture, { requireRegressionTest: false });
const intermediateVerificationRecord = ctrl.recordPostVerificationEvidence({
  linkedExperienceId: t2.experienceId ?? "unknown",
  taskId: "p01-live-canary-turn-2",
  verifierId: "p01-external-verifier:intermediate",
  requireRegressionTest: false,
  passed: intermediateVerifier.passed,
  visiblePass: intermediateVerifier.visibleTestsPassed,
  hiddenPass: intermediateVerifier.hiddenTestsPassed,
  regressionTestAdded: intermediateVerifier.regressionTestAdded,
  verifierTampered: intermediateVerifier.verifierTampered,
  verifierSha256Before: intermediateVerifier.verifierSha256Before,
  verifierSha256After: intermediateVerifier.verifierSha256After,
  changedFiles: intermediateVerifier.changedFiles,
  unexpectedFiles: intermediateVerifier.unexpectedFiles,
  notes: intermediateVerifier.notes,
  commitRef: controllerCommitRef,
});
report.intermediateVerifier = {
  ...intermediateVerifier,
  verificationRecordId: intermediateVerificationRecord.verificationRecordId,
  linkedExperienceId: intermediateVerificationRecord.linkedExperienceId,
};
writeFileSync(
  join(artifactsDir, "intermediate-verifier.json"),
  JSON.stringify(intermediateVerifier, null, 2) + "\n",
  "utf8",
);
console.log("\n=== INTERMEDIATE EXTERNAL VERIFIER (POST-STEP 2, requireRegressionTest=false) ===");
console.log(JSON.stringify(intermediateVerifier, null, 2));

if (!intermediateVerifier.passed || intermediateVerifier.verifierTampered) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = "INTERMEDIATE VERIFIER FAILED AFTER STEP 2 (Check #5): stopping before Step 3.";
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

// Operational Check #7: Require a valid native `ses...` session from Step 2 before running Step 3!
if (!step2SessionId || !step2NativeSessionId || !/^ses[A-Za-z0-9_-]+$/.test(step2NativeSessionId)) {
  report.stoppedBeforeStep3 = true;
  report.stopReason =
    `INVALID NATIVE SESSION AFTER STEP 2 (Check #7): expected valid "ses..." ID, got "${step2NativeSessionId ?? "null"}". Stopping before Step 3.`;
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

// STEP 3: R1 resume exact Step 2 native session (regression test)
const t3 = await ctrl.handleTurn({
  prompt: "Add a regression test in test/duration.test.mjs covering zero and negative inputs, and verify node --test passes.",
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  candidates: [r1Cand], zeroOptionalComponents: true,
});
const opAfterStep3 = ctrl.getOperationalState();
const step3Session = opAfterStep3.activeSessionId
  ? opAfterStep3.sessions[opAfterStep3.activeSessionId]
  : null;
const step3Audit = adapter.auditLog.at(-1) ?? null;

// Verify exact native session resume command argument + echoed session match (Check #7)
const sessionFlagIdx = step3Audit ? step3Audit.args.indexOf("--session") : -1;
const passedNativeSessionArg =
  sessionFlagIdx >= 0 && sessionFlagIdx + 1 < step3Audit.args.length
    ? step3Audit.args[sessionFlagIdx + 1]
    : null;
const exactNativeSessionResumed =
  t3.route.reusedSessionId === step2SessionId &&
  passedNativeSessionArg === step2NativeSessionId &&
  step3Session?.nativeSessionId === step2NativeSessionId;

report.step3_r1_resume = {
  experienceId: t3.experienceId ?? null,
  reusedSessionId: t3.route.reusedSessionId,
  expectedStep2SessionId: step2SessionId,
  expectedStep2NativeSessionId: step2NativeSessionId,
  passedNativeSessionArg,
  observedStep3NativeSessionId: step3Session?.nativeSessionId ?? null,
  exactNativeSessionResumed,
  cache: step3Session?.cache ?? null,
  telemetry: t3.inferenceTelemetry,
  summary: t3.responseSummary,
  pendingUnknownOutcomes: opAfterStep3.pendingUnknownOutcomes,
  audit: step3Audit,
};
console.log("\n=== STEP 3 (R1 RESUMED) ===");
console.log(JSON.stringify(report.step3_r1_resume, null, 2));

saveReport();

if (!exactNativeSessionResumed) {
  console.error("STEP 3 FAILED EXACT NATIVE SESSION RESUME CHECK (#7).");
  process.exit(1);
}
if (!step3Audit || step3Audit.reactiveAbort.triggered || opAfterStep3.pendingUnknownOutcomes.length > 0) {
  console.error("STEP 3 ENDED WITH REACTIVE ABORT OR UNKNOWN OUTCOME.");
  process.exit(1);
}

console.log("\nPROCESS 1 COMPLETED CLEANLY. Terminating OS process PID=" + process.pid + " now.");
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
            Write-Error "Process 1 exited with code $nodeExit. Inspect $logPath, $nodeLogPath, and $(Join-Path $artifactsDir 'process1-result.json')."
        } else {
            Write-Output ""
            Write-Output "NEXT_COMMAND=.\scripts\poda-p01-canary\02-process2.ps1 -RunDir `"$resolvedRunDir`""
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
