<#
.SYNOPSIS
PODA P05.2-LIVE Pilot - Step 1: Real Turn 1 Entered EXCLUSIVELY via Interactive Pi v1.10.0 Cockpit RPC.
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
    throw "Operator confirmation or CLI version check missing for live Turn 1."
}

Push-Location $repoRoot
try {
    $env:P052_RUN_DIR = $resolvedRunDir
    $env:P052_LIVE = if ($Live) { "1" } else { "0" }
    @'
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCommandCodeBillingGateForP051 } from "./dist/src/poda/p05-1-continuity-pilot.js";
import { P052_COCKPIT_PILOT_FROZEN_BUDGET, P052_PROMPTS, runP052ExternalVerifier } from "./dist/src/poda/p05-2-continuity-prep.js";
import {
  preparePiCockpitLaunchDescriptor,
  spawnPiCockpitProcess,
  verifyCockpitZeroGenerativeRequests,
} from "./dist/src/poda/pi-cockpit-runtime.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, getDefaultBudgetLedgerPath } from "./dist/src/poda/real-executor.js";
import { loadConversationHistory, loadOperationalState, scanDirectoryForCredentialLeaks } from "./dist/src/poda/stores.js";

const runDir = process.env.P052_RUN_DIR;
if (process.env.P052_LIVE !== "1") {
  throw new Error("01-turn1-via-cockpit.ps1 requires -Live authorization; use P05.2 offline scripts for dry-run.");
}

const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const wsDir = join(runDir, "workspace");
const iduHome = join(runDir, "idu-capsules");
const layout = JSON.parse(readFileSync(join(artifactsDir, "corpus-layout.json"), "utf8"));
const att = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const preflight = JSON.parse(readFileSync(join(artifactsDir, "preflight-report.json"), "utf8"));

const billingBefore = await checkCommandCodeBillingGateForP051();
if (!billingBefore.safe) {
  throw new Error(`Turn 1 pre-check failed closed: ${billingBefore.reason}`);
}

const convId = att.runId;
const cockpitBase = join(stateDir, "cockpit", convId);
const billingAuditLogPath = join(cockpitBase, "worker-billing-audits.jsonl");
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateDir, "p052-live");

const desc = preparePiCockpitLaunchDescriptor({
  conversationId: convId,
  projectId: "p052-live-cockpit",
  workspacePath: wsDir,
  stateRootDir: stateDir,
  dryRun: false,
  dataClassFloor: "D0",
  requireZdrForPrivate: true,
  executorMode: "live_pi_commandcode",
  mode: "rpc",
  enableCockpitNetworkAudit: true,
  liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
  liveWorkerConfig: {
    experimentRunId: att.runId,
    iduHome,
    budgetLedgerPath,
    billingAuditLogPath,
    confirmedAccount: att.confirmedAccount,
    confirmedTariffAtUtc: att.confirmedTariffAtUtc,
    confirmedTariffEvidence: att.confirmedTariffEvidence,
    baselineRemaining5hPct: preflight.billingBaseline?.remaining5hPct ?? billingBefore.remaining5hPct,
    baselineRemainingWeeklyPct: preflight.billingBaseline?.remainingWeeklyPct ?? billingBefore.remainingWeeklyPct,
    perTurnMaxGrossTokens: P052_COCKPIT_PILOT_FROZEN_BUDGET.perTurnMaxGrossTokens,
    perTurnMaxNewTokens: P052_COCKPIT_PILOT_FROZEN_BUDGET.perTurnMaxNewTokens,
    perTurnMaxTurnEndEvents: P052_COCKPIT_PILOT_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
    perTurnMaxWallClockMs: P052_COCKPIT_PILOT_FROZEN_BUDGET.perTurnMaxWallClockMs,
    totalMaxProcesses: P052_COCKPIT_PILOT_FROZEN_BUDGET.maxWorkerProcesses,
    totalMaxGrossTokens: P052_COCKPIT_PILOT_FROZEN_BUDGET.totalMaxGrossTokens,
    totalMaxNewTokens: P052_COCKPIT_PILOT_FROZEN_BUDGET.totalMaxNewTokens,
    totalMaxTurnEndEvents: P052_COCKPIT_PILOT_FROZEN_BUDGET.totalMaxTurnEndEvents,
    totalMaxWallClockMs: P052_COCKPIT_PILOT_FROZEN_BUDGET.totalMaxWallClockMs,
    commandCodeMax5hPp: P052_COCKPIT_PILOT_FROZEN_BUDGET.commandCodeMax5hPp,
    commandCodeMaxWeeklyPp: P052_COCKPIT_PILOT_FROZEN_BUDGET.commandCodeMaxWeeklyPp,
    reserve5hPct: P052_COCKPIT_PILOT_FROZEN_BUDGET.reserve5hPct,
    reserveWeeklyPct: P052_COCKPIT_PILOT_FROZEN_BUDGET.reserveWeeklyPct,
  },
});

const child = spawnPiCockpitProcess(desc, { stdio: "pipe" });
const rpcEvents = [];
let stdoutBuf = "";
let stderrText = "";
child.stdout.on("data", (d) => {
  stdoutBuf += d.toString("utf8");
  const lines = stdoutBuf.split(/\r?\n/);
  stdoutBuf = lines.pop() ?? "";
  for (const raw of lines) {
    if (!raw.trim()) continue;
    try { rpcEvents.push(JSON.parse(raw)); } catch {}
  }
});
child.stderr.on("data", (d) => { stderrText += d.toString("utf8"); });

await new Promise((r) => setTimeout(r, 500));

const transcript = [];
async function sendToCockpit(stepLabel, message, timeoutMs = 170_000) {
  const id = `t1-${transcript.length}`;
  const startLen = rpcEvents.length;
  const startedAt = new Date().toISOString();
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Cockpit RPC timeout at ${stepLabel} (stderr=${stderrText})`)), timeoutMs);
    const poll = setInterval(() => {
      const done = rpcEvents.slice(startLen).some((e) => e.type === "response" && e.id === id && e.success === true);
      if (done) {
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      }
    }, 50);
    child.stdin.write(JSON.stringify({ id, type: "prompt", message }) + "\n");
  });
  await new Promise((r) => setTimeout(r, 200));
  const stepEvents = rpcEvents.slice(startLen);
  const notifications = stepEvents
    .filter((e) => e.type === "extension_ui_request" && e.method === "notify")
    .map((e) => ({ notifyType: e.notifyType ?? "info", message: e.message }));
  const statuses = stepEvents
    .filter((e) => e.type === "extension_ui_request" && e.method === "setStatus")
    .map((e) => e.statusText ?? null);
  transcript.push({ stepLabel, startedAt, input: message, notifications, statuses });
}

// 1) Security checks inside real interactive cockpit: cancel guard, unknown slash, ack cancel
await sendToCockpit("sec_cancel_enable", "/poda-cancel", 15_000);
await sendToCockpit("sec_blocked_while_cancelled", "Must NOT run while cancelled", 15_000);
await sendToCockpit("sec_ack_cancel", "/poda-ack-cancel", 15_000);
await sendToCockpit("sec_unknown_slash", "/poda-nonexistent-cmd", 15_000);

// 2) Turn 1 real task entered through Pi cockpit input -> PodaController -> CommandCode DeepSeek Pi worker
await sendToCockpit("turn1_user_prompt", P052_PROMPTS.turn1, 175_000);

// 3) Inspect interactive status, backpack, budget, details directly via Pi cockpit commands
await sendToCockpit("cmd_status", "/poda-status", 15_000);
await sendToCockpit("cmd_backpack", "/poda-backpack", 15_000);
await sendToCockpit("cmd_budget", "/poda-budget", 15_000);
await sendToCockpit("cmd_details", "/poda-details", 15_000);

child.stdin.end();
const exitCode = await new Promise((r) => child.on("close", (c) => r(c ?? 1)));

const billingAfter = await checkCommandCodeBillingGateForP051();
const zeroCheck = verifyCockpitZeroGenerativeRequests(
  desc.spec.cockpitUiSessionDir,
  desc.spec.cockpitPiAgentDir,
  desc.spec.cockpitNetAuditLogPath,
);
const opLoaded = loadOperationalState(stateDir, convId);
const opState = opLoaded?.state ?? null;
const history = loadConversationHistory(stateDir, convId);
const sess = opState?.activeSessionId ? opState.sessions[opState.activeSessionId] : null;
const authSessFiles = sess?.authorizedSessionDir && existsSync(sess.authorizedSessionDir)
  ? readdirSync(sess.authorizedSessionDir).filter((f) => f.endsWith(".jsonl"))
  : [];
const capDir = join(iduHome, "runtime", "capsules");
const leftoverCapsules = existsSync(capDir) ? readdirSync(capDir) : [];
const billingLogs = existsSync(billingAuditLogPath)
  ? readFileSync(billingAuditLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : [];
const ver1 = runP052ExternalVerifier({ layout, stage: 1 });
const sessionLeaks = sess?.authorizedSessionDir ? scanDirectoryForCredentialLeaks(sess.authorizedSessionDir).length : 0;

writeFileSync(
  join(artifactsDir, "turn1-result.json"),
  JSON.stringify(
    {
      exitCode,
      stderrText,
      transcript,
      cockpitZeroInferenceVerification: zeroCheck,
      billingBefore,
      billingAfter,
      workerBillingAuditEntry: billingLogs.at(-1) ?? null,
      operationalState: opState,
      turnRecord: history.records.at(-1) ?? null,
      authorizedSessionFiles: authSessFiles,
      sessionDirLeaks: sessionLeaks,
      leftoverCapsules,
      verifier1: ver1,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

if (
  exitCode !== 0 ||
  !zeroCheck.verifiedZeroCockpitInferences ||
  !zeroCheck.networkAuditPreloadActive ||
  !ver1.passed ||
  !sess?.nativeSessionId ||
  authSessFiles.length === 0 ||
  sessionLeaks > 0 ||
  (opState?.pendingUnknownOutcomes.length ?? 1) > 0 ||
  !billingAfter.safe
) {
  throw new Error(
    `Turn 1 gate stopped fail-closed (exit=${exitCode}, cockpitZero=${zeroCheck.verifiedZeroCockpitInferences}, preload=${zeroCheck.networkAuditPreloadActive}, ver1=${ver1.passed}, nativeId=${sess?.nativeSessionId ?? "null"}, sessFiles=${authSessFiles.length}, leaks=${sessionLeaks}, unknown=${opState?.pendingUnknownOutcomes.length ?? "?"}, billingSafe=${billingAfter.safe}).`,
  );
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Turn 1 via cockpit failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
