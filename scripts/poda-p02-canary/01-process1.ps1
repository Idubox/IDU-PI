<#
.SYNOPSIS
PODA P02.1 Live D0 Codex Canary - Process 1: Fixture Seed, Baseline Check, R0, Codex S0 New + Pre/Post Quota, Intermediate Verifier, Codex UUID Resume + Pre/Post Quota.

.DESCRIPTION
Runs inside a dedicated OS process (Process 1) and exits cleanly so Process 2 validates a real OS restart.
Enforces:
  - Safe native sandbox (`--sandbox workspace-write --ask-for-approval never`; NEVER --dangerously-bypass-approvals-and-sandbox).
  - `--ignore-rules` disabled so project rules stay intact.
  - Pre- and post-turn live quota snapshots on BOTH Step 2 and Step 3.
  - Fail-closed BEFORE Step 3 if Step 2 fails, ends with outcomeUnknown, has unknown/reset/unattributable quota,
    or if cumulative observed quota + conservative next-turn estimate exceeds 5pp (5h) or 2pp (weekly).
  - Records requested vs observed serviceTier separately (`null` if not echoed).
  - Full stdout + stderr Node log capture in PowerShell 5.1 preserving exit codes.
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
if (-not $att.preflightPassed -or -not $att.operatorConfirmed -or -not $att.cliVersionMatched -or -not $att.safeSandboxVerifiedOnExecAndResume) {
    throw "Preflight attestation at $attestationPath is not valid/confirmed. Re-run 00-preflight.ps1 successfully first."
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null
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
    Write-Output "=== PODA P02.1 CODEX PROCESS 1 (MAX 2 CODEX PROCESSES / 5pp 5h / 2pp WEEK) ==="
    Write-Output "RUN_DIR=$resolvedRunDir"
    Write-Output "MODEL=$($att.expectedModel) effort=$($att.expectedEffort) serviceTier=$($att.expectedServiceTier)"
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
import { P02_1_PROVISIONAL_CODEX_BUDGET } from "./dist/src/poda/canary-p02.js";
import { PodaController } from "./dist/src/poda/controller.js";
import {
  CodexRealStockExecutorAdapter,
  EXPLICIT_LIVE_AUTH_TOKEN,
  getDefaultBudgetLedgerPath,
} from "./dist/src/poda/real-executor.js";
import { codexQuotaSource } from "./dist/src/quota.js";
import { isUuid } from "./dist/src/session-ids.js";

const runDir = process.env.P02_RUN_DIR;
if (!runDir) throw new Error("Missing P02_RUN_DIR.");

const artifactsDir = join(runDir, "artifacts");
const attestation = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
if (
  !attestation.preflightPassed ||
  !attestation.operatorConfirmed ||
  !attestation.cliVersionMatched ||
  !attestation.safeSandboxVerifiedOnExecAndResume ||
  attestation.dataClass !== "D0" ||
  attestation.extraCreditsEnabled !== false
) {
  throw new Error("Invalid or unconfirmed preflight-attestation.json; aborting before any model call.");
}

const ac = new AbortController();
process.on("SIGINT", () => {
  console.error("\n[SIGINT] Aborting P02.1 Process 1 and killing child process tree...");
  ac.abort();
});

const workspaceBaseDir = join(runDir, "canary-workspace");
mkdirSync(workspaceBaseDir, { recursive: true });
const fixture = createP01SyntheticCanaryFixture(workspaceBaseDir);
const stateRootDir = join(runDir, "poda-state");
const convId = "p02-codex-canary";
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, convId);
const controllerCommitRef = execFileSync("git", ["rev-parse", "HEAD"], {
  cwd: attestation.worktreePath,
  encoding: "utf8",
}).trim();

writeFileSync(join(artifactsDir, "fixture-meta.json"), JSON.stringify(fixture, null, 2) + "\n", "utf8");
console.log("CANARY_REPO_DIR=" + fixture.repoDir);
console.log("VERIFIER_SHA256_BEFORE=" + fixture.verifierSha256Before);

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

// Track every live quota snapshot read before and after each turn!
const quotaTimeline = [];
const auditedQuotaReader = async () => {
  const snap = await codexQuotaSource.read();
  quotaTimeline.push({
    seq: quotaTimeline.length + 1,
    capturedAt: snap.capturedAt,
    stale: snap.stale,
    unknownReason: snap.unknownReason,
    remaining5h: snap.meters?.plan?.windows?.["5h"]?.remainingPercent ?? null,
    resetsAt5h: snap.meters?.plan?.windows?.["5h"]?.resetsAt ?? null,
    remainingWeek: snap.meters?.plan?.windows?.week?.remainingPercent ?? null,
    resetsAtWeek: snap.meters?.plan?.windows?.week?.resetsAt ?? null,
  });
  return snap;
};

const adapter = new CodexRealStockExecutorAdapter({
  harness: "codex",
  cliVersion: attestation.observedCliVersion,
  workspacePath: fixture.repoDir,
  budgetLedgerPath,
  dataClass: "D0",
  quotaKnown: true,
  quotaReader: auditedQuotaReader,
  codexCapsuleProfile: attestation.codexCapsuleProfile ?? "stock_with_residuals",
  abortSignal: ac.signal,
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

const ctrl = new PodaController({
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
  executors: { codex: adapter },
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

const r1CodexCand = {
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

const report = {
  schemaVersion: 1,
  runId: attestation.runId,
  commitRef: controllerCommitRef,
  codexCapsuleProfile: attestation.codexCapsuleProfile ?? "stock_with_residuals",
  preservedCodexCapsuleDir: null,
  process1Pid: process.pid,
  historicalP02CumulativeQuotaNote: {
    priorRunsIncluded: ["p02.1-dd38582-20261213-132624 (3pp 5h apparent, 1pp week)", "p02.1.2-67a30ea-20261213-141301 (1pp 5h, 0pp week)"],
    priorCumulative5hPpObservedOrApparent: 4,
    priorCumulativeWeeklyPpObserved: 1,
    thisRunFreshBudgetCaps: { maxProcesses: 2, maxExperiment5hPp: 5, maxExperimentWeeklyPp: 2, additionalMonetarySpendUsd: 0 },
  },
  baselineDefect,
  quotaTimeline,
  step1_r0: null,
  step2_r1_new: null,
  intermediateVerifier: null,
  step2AlreadyAddedRegressionTest: false,
  step3_r1_resume: null,
  stoppedBeforeStep3: false,
  stopReason: null,
  cumulativeBudgetAfterProcess1: null,
};

const saveReport = () => {
  const activeSid = ctrl.getOperationalState().activeSessionId;
  if (activeSid) {
    report.preservedCodexCapsuleDir = adapter.getPreservedCapsuleDir(activeSid);
  }
  report.cumulativeBudgetAfterProcess1 = adapter.getCumulativeUsage();
  writeFileSync(join(artifactsDir, "process1-result.json"), JSON.stringify(report, null, 2) + "\n", "utf8");
};

// STEP 1: R0 (0 LLM, 0 quota)
const t1 = await ctrl.handleTurn({
  prompt: "Check real git status",
  taskClass: "lookup", requiresWrite: false, divisible: false, canResolveWithDirectTool: true,
  candidates: [r0Cand, r1CodexCand], zeroOptionalComponents: true,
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
  report.stopReason = "Step 1 did not resolve cleanly via R0_DIRECT_TOOL.";
  saveReport();
  throw new Error(report.stopReason);
}

// STEP 2: R1 new Codex S0 (safe workspace-write sandbox)
const t2 = await ctrl.handleTurn({
  prompt: "Fix the bug in src/duration.mjs so node --test passes and reject zero or negative values with RangeError. Do not add dependencies.",
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  candidates: [r1CodexCand], zeroOptionalComponents: true,
});
const opAfterStep2 = ctrl.getOperationalState();
const step2SessionId = opAfterStep2.activeSessionId;
const step2Session = step2SessionId ? opAfterStep2.sessions[step2SessionId] : null;
const step2NativeSessionId = step2Session?.nativeSessionId ?? null;
const step2Audit = adapter.auditLog.at(-1) ?? null;
const budgetAfterStep2 = adapter.getCumulativeUsage();

report.step2_r1_new = {
  experienceId: t2.experienceId ?? null,
  route: t2.route,
  executionProvenance: t2.executionProvenance,
  telemetry: t2.inferenceTelemetry,
  summary: t2.responseSummary,
  sessionId: step2SessionId,
  nativeSessionId: step2NativeSessionId,
  pendingUnknownOutcomes: opAfterStep2.pendingUnknownOutcomes,
  budgetAfterStep2,
  audit: step2Audit,
};
console.log("\n=== STEP 2 (R1 NEW CODEX S0) ===");
console.log(JSON.stringify(report.step2_r1_new, null, 2));

const step2AbortReasons = [];
if (t2.route.recommendedRoute !== "R1_SINGLE_EXECUTOR") step2AbortReasons.push("Route was " + t2.route.recommendedRoute);
if (t2.inferenceTelemetry.agentProcessesStarted !== 1) step2AbortReasons.push("Started " + t2.inferenceTelemetry.agentProcessesStarted + " processes (expected 1).");
if (!step2Audit || step2Audit.reactiveAbort.triggered) step2AbortReasons.push("Reactive abort: " + (step2Audit?.reactiveAbort?.reason ?? "missing audit"));
if (opAfterStep2.pendingUnknownOutcomes.length > 0) step2AbortReasons.push("outcomeUnknown=true recorded.");
if (t2.responseSummary.startsWith("Preventive gate refused")) step2AbortReasons.push("Refused by preventive gate: " + t2.responseSummary);
if (budgetAfterStep2.quotaBudgetUncertainReason) step2AbortReasons.push("Post-Step-2 quota uncertain/reset: " + budgetAfterStep2.quotaBudgetUncertainReason);
if (budgetAfterStep2.observed5hPpUsed + 2.5 > 5) step2AbortReasons.push(`5h quota + 2.5pp estimate (${budgetAfterStep2.observed5hPpUsed + 2.5}pp) exceeds 5pp cap.`);
if (budgetAfterStep2.observedWeeklyPpUsed + 1.0 > 2) step2AbortReasons.push(`Weekly quota + 1.0pp estimate (${budgetAfterStep2.observedWeeklyPpUsed + 1.0}pp) exceeds 2pp cap.`);

if (step2AbortReasons.length > 0) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = "STEP 2 HARD STOP: " + step2AbortReasons.join(" | ");
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

// INTERMEDIATE EXTERNAL VERIFIER (requireRegressionTest: false) + append-only link
const intermediateVerifier = runP01ExternalVerifier(fixture, { requireRegressionTest: false });
const intermediateVerificationRecord = ctrl.recordPostVerificationEvidence({
  linkedExperienceId: t2.experienceId ?? "unknown",
  taskId: "p02-codex-canary-turn-2",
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
  JSON.stringify(report.intermediateVerifier, null, 2) + "\n",
  "utf8",
);
console.log("\n=== INTERMEDIATE EXTERNAL VERIFIER (POST-STEP 2, requireRegressionTest=false) ===");
console.log(JSON.stringify(report.intermediateVerifier, null, 2));

if (!intermediateVerifier.passed || intermediateVerifier.verifierTampered) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = "INTERMEDIATE VERIFIER FAILED AFTER STEP 2: stopping before Step 3.";
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

// Require valid UUID native thread_id before Step 3
if (!step2SessionId || !step2NativeSessionId || !isUuid(step2NativeSessionId)) {
  report.stoppedBeforeStep3 = true;
  report.stopReason = `INVALID CODEX UUID AFTER STEP 2: got "${step2NativeSessionId ?? "null"}". Stopping before Step 3.`;
  saveReport();
  console.error("\n" + report.stopReason);
  process.exit(1);
}

report.step2AlreadyAddedRegressionTest = Boolean(intermediateVerifier.regressionTestAdded);
const diffBeforeStep3 = execFileSync("git", ["diff"], { cwd: fixture.repoDir, encoding: "utf8" });

// STEP 3: R1 resume exact Codex UUIDv7 session
const step3Prompt = report.step2AlreadyAddedRegressionTest
  ? "Verify the existing regression tests in test/duration.test.mjs covering zero and negative inputs, add an edge-case assertion for negative minute input (e.g. '-2m') if not already covered, and confirm node --test passes."
  : "Add a regression test in test/duration.test.mjs covering zero and negative inputs, and verify node --test passes.";
const t3 = await ctrl.handleTurn({
  prompt: step3Prompt,
  taskClass: "small_edit", requiresWrite: true, divisible: false, canResolveWithDirectTool: false,
  candidates: [r1CodexCand], zeroOptionalComponents: true,
});
const diffAfterStep3 = execFileSync("git", ["diff"], { cwd: fixture.repoDir, encoding: "utf8" });
const step3ModifiedWorkspace = diffAfterStep3 !== diffBeforeStep3;
const opAfterStep3 = ctrl.getOperationalState();
const step3Session = opAfterStep3.activeSessionId
  ? opAfterStep3.sessions[opAfterStep3.activeSessionId]
  : null;
const step3Audit = adapter.auditLog.at(-1) ?? null;

const resumeIdx = step3Audit ? step3Audit.args.indexOf("resume") : -1;
const passedUuidArg =
  resumeIdx >= 0 && resumeIdx + 1 < step3Audit.args.length ? step3Audit.args[resumeIdx + 1] : null;
const exactNativeSessionResumed =
  t3.route.reusedSessionId === step2SessionId &&
  passedUuidArg === step2NativeSessionId &&
  step3Session?.nativeSessionId === step2NativeSessionId &&
  !(step3Audit?.args.includes("--dangerously-bypass-approvals-and-sandbox") ?? true);

report.step3_r1_resume = {
  experienceId: t3.experienceId ?? null,
  reusedSessionId: t3.route.reusedSessionId,
  expectedStep2SessionId: step2SessionId,
  expectedStep2NativeSessionId: step2NativeSessionId,
  passedUuidArg,
  observedStep3NativeSessionId: step3Session?.nativeSessionId ?? null,
  exactNativeSessionResumed,
  step2AlreadyAddedRegressionTest: report.step2AlreadyAddedRegressionTest,
  step3ModifiedWorkspace,
  step3WorkClassification: step3ModifiedWorkspace
    ? "new_edit_applied_in_resumed_session"
    : "verification_only_work_already_done_in_step2",
  cache: step3Session?.cache ?? null,
  telemetry: t3.inferenceTelemetry,
  summary: t3.responseSummary,
  pendingUnknownOutcomes: opAfterStep3.pendingUnknownOutcomes,
  audit: step3Audit,
};
console.log("\n=== STEP 3 (R1 RESUMED CODEX UUID) ===");
console.log(JSON.stringify(report.step3_r1_resume, null, 2));

saveReport();

if (!exactNativeSessionResumed) {
  console.error("STEP 3 FAILED EXACT CODEX UUID RESUME CHECK.");
  process.exit(1);
}
if (!step3Audit || step3Audit.reactiveAbort.triggered || opAfterStep3.pendingUnknownOutcomes.length > 0) {
  console.error("STEP 3 ENDED WITH REACTIVE ABORT OR UNKNOWN OUTCOME.");
  process.exit(1);
}

console.log("\nP02.1 PROCESS 1 COMPLETED CLEANLY. Terminating OS process PID=" + process.pid + " now.");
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
            Write-Error "P02.1 Process 1 exited with code $nodeExit. Inspect $logPath, $nodeLogPath, and $(Join-Path $artifactsDir 'process1-result.json')."
        } else {
            Write-Output ""
            Write-Output "NEXT_COMMAND=.\scripts\poda-p02-canary\02-process2.ps1 -RunDir `"$resolvedRunDir`""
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
