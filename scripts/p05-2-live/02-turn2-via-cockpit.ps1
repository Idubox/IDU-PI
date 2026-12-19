<#
.SYNOPSIS
PODA P05.2-LIVE Pilot - Step 2: Restart Cockpit & Controller cleanly, /poda-resume, and Real Turn 2 via Pi Cockpit RPC.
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
    $env:P052_RUN_DIR = $resolvedRunDir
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
const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const wsDir = join(runDir, "workspace");
const iduHome = join(runDir, "idu-capsules");
const layout = JSON.parse(readFileSync(join(artifactsDir, "corpus-layout.json"), "utf8"));
const att = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const preflight = JSON.parse(readFileSync(join(artifactsDir, "preflight-report.json"), "utf8"));
const t1 = JSON.parse(readFileSync(join(artifactsDir, "turn1-result.json"), "utf8"));

const t1Op = t1?.operationalState?.state ?? t1?.operationalState ?? null;
const prevSessId = t1Op?.activeSessionId ?? null;
const prevNativeId = prevSessId ? t1Op?.sessions?.[prevSessId]?.nativeSessionId : null;
if (!t1?.verifier1?.passed || !prevNativeId) {
  throw new Error("Turn 1 did not pass cleanly with a valid nativeSessionId; halting fail-closed before Turn 2.");
}

const billingBefore = await checkCommandCodeBillingGateForP051();
const start5h = preflight?.billingBaseline?.remaining5hPct ?? t1?.billingBefore?.remaining5hPct ?? null;
const startWk = preflight?.billingBaseline?.remainingWeeklyPct ?? t1?.billingBefore?.remainingWeeklyPct ?? null;
const used5hBefore = (typeof start5h === "number" && typeof billingBefore.remaining5hPct === "number")
  ? Math.round((start5h - billingBefore.remaining5hPct) * 100) / 100
  : null;
const usedWkBefore = (typeof startWk === "number" && typeof billingBefore.remainingWeeklyPct === "number")
  ? Math.round((startWk - billingBefore.remainingWeeklyPct) * 100) / 100
  : null;
if (!billingBefore.safe || used5hBefore === null || usedWkBefore === null || used5hBefore < 0 || usedWkBefore < 0 || used5hBefore >= P052_COCKPIT_PILOT_FROZEN_BUDGET.commandCodeMax5hPp || usedWkBefore >= P052_COCKPIT_PILOT_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
  throw new Error(`Turn 2 pre-check billing/quota halt: safe=${billingBefore.safe}, reason=${billingBefore.reason ?? "quota"}, used5h=${used5hBefore}, usedWk=${usedWkBefore}`);
}

const convId = att.runId;
const cockpitBase = join(stateDir, "cockpit", convId);
const billingAuditLogPath = join(cockpitBase, "worker-billing-audits.jsonl");
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateDir, "p052-live");

// Fresh Pi v1.10.0 cockpit process & newly instantiated PodaController after restart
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
    baselineRemaining5hPct: start5h,
    baselineRemainingWeeklyPct: startWk,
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
  const id = `t2-${transcript.length}`;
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

// 1) Recover authorized persisted conversation after process restart
await sendToCockpit("cmd_resume", "/poda-resume", 15_000);

// 2) Execute Turn 2 real task entered through restarted Pi cockpit input
await sendToCockpit("turn2_user_prompt", P052_PROMPTS.turn2, 175_000);

// 3) Inspect interactive history, economics, audit, budget, status, details
await sendToCockpit("cmd_status", "/poda-status", 15_000);
await sendToCockpit("cmd_history", "/poda-history", 15_000);
await sendToCockpit("cmd_economics", "/poda-economics", 15_000);
await sendToCockpit("cmd_audit", "/poda-audit", 15_000);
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
const turn2Rec = history.records.at(-1) ?? null;
const sess2 = opState?.activeSessionId ? opState.sessions[opState.activeSessionId] : null;
const exactNativeResumed =
  sess2?.nativeSessionId === prevNativeId &&
  turn2Rec?.route?.reusedSessionId === prevSessId;
const authSessFiles = sess2?.authorizedSessionDir && existsSync(sess2.authorizedSessionDir)
  ? readdirSync(sess2.authorizedSessionDir).filter((f) => f.endsWith(".jsonl"))
  : [];
const capDir = join(iduHome, "runtime", "capsules");
const leftoverCapsules = existsSync(capDir) ? readdirSync(capDir) : [];
const billingLogs = existsSync(billingAuditLogPath)
  ? readFileSync(billingAuditLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : [];
const ver2 = runP052ExternalVerifier({ layout, stage: 2 });
const sessionLeaks = sess2?.authorizedSessionDir ? scanDirectoryForCredentialLeaks(sess2.authorizedSessionDir).length : 0;

writeFileSync(
  join(artifactsDir, "turn2-result.json"),
  JSON.stringify(
    {
      exitCode,
      stderrText,
      transcript,
      cockpitZeroInferenceVerification: zeroCheck,
      exactNativeResumed,
      prevSessId,
      prevNativeId,
      resumedSessId: sess2?.sessionId ?? null,
      resumedNativeId: sess2?.nativeSessionId ?? null,
      billingBefore,
      billingAfter,
      workerBillingAuditEntry: billingLogs.at(-1) ?? null,
      operationalState: opState,
      turnRecord: turn2Rec,
      authorizedSessionFiles: authSessFiles,
      sessionDirLeaks: sessionLeaks,
      leftoverCapsules,
      verifier2: ver2,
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
  !exactNativeResumed ||
  !ver2.passed ||
  authSessFiles.length === 0 ||
  sessionLeaks > 0 ||
  (opState?.pendingUnknownOutcomes.length ?? 1) > 0 ||
  !billingAfter.safe
) {
  throw new Error(
    `Turn 2 gate failed (exit=${exitCode}, cockpitZero=${zeroCheck.verifiedZeroCockpitInferences}, resumed=${exactNativeResumed}, ver2=${ver2.passed}, leaks=${sessionLeaks}, billingSafe=${billingAfter.safe}).`,
  );
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Turn 2 via cockpit failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
