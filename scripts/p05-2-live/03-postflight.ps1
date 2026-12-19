<#
.SYNOPSIS
PODA P05.2-LIVE Pilot - Step 3: Global Hash Audit, Network Audit, Transcript, P01-P05 Recovery Proposal, P05.3 Prep, and SUMMARY.json.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$resolvedRunDir = (Resolve-Path $RunDir).Path
$artifactsDir = Join-Path $resolvedRunDir "artifacts"
$beforePath = Join-Path $artifactsDir "global-inventory-before.json"
$beforeInv = Get-Content -LiteralPath $beforePath -Raw | ConvertFrom-Json

$configChanged = $false
foreach ($item in $beforeInv) {
    if (-not (Test-Path $item.path -PathType Leaf)) {
        $configChanged = $true
        Write-Warning "Global config file removed: $($item.path)"
    } else {
        $nowHash = (Get-FileHash -Path $item.path -Algorithm SHA256).Hash
        if ($nowHash -ne $item.sha256) {
            $configChanged = $true
            Write-Warning "Global config file changed: $($item.path)"
        }
    }
}

Push-Location $repoRoot
try {
    $env:P052_RUN_DIR = $resolvedRunDir
    $env:P052_CONFIG_CHANGED = if ($configChanged) { "1" } else { "0" }
    @'
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildP01ToP05CorpusRecoveryProposal, buildP053CrossExecutorPrepSpec } from "./dist/src/poda/p05-2-continuity-prep.js";
import { verifyCockpitZeroGenerativeRequests } from "./dist/src/poda/pi-cockpit-runtime.js";
import { getDefaultBudgetLedgerPath, loadCumulativeLiveBudgetUsage } from "./dist/src/poda/real-executor.js";
import { readExperienceRecords } from "./dist/src/routing-advisor.js";
import { readCheckedJsonlWithRecovery, scanDirectoryForCredentialLeaks } from "./dist/src/poda/stores.js";

const runDir = process.env.P052_RUN_DIR;
const configChanged = process.env.P052_CONFIG_CHANGED === "1";
const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const att = JSON.parse(readFileSync(join(artifactsDir, "preflight-attestation.json"), "utf8"));
const preflight = JSON.parse(readFileSync(join(artifactsDir, "preflight-report.json"), "utf8"));
const readIf = (n) => existsSync(join(artifactsDir, n)) ? JSON.parse(readFileSync(join(artifactsDir, n), "utf8")) : null;

const convId = att.runId;
const cockpitBase = join(stateDir, "cockpit", convId);
const cockpitAgentDir = join(cockpitBase, "pi-agent-dir");
const cockpitUiSessionsDir = join(cockpitBase, "pi-ui-sessions");
const cockpitNetAuditPath = join(cockpitBase, "cockpit-net-audit.jsonl");

const zeroInferenceFinalAudit = verifyCockpitZeroGenerativeRequests(
  cockpitUiSessionsDir,
  cockpitAgentDir,
  cockpitNetAuditPath,
);
const netAuditEvents = existsSync(cockpitNetAuditPath)
  ? readFileSync(cockpitNetAuditPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
  : [];

const stateLeaks = existsSync(stateDir) ? scanDirectoryForCredentialLeaks(stateDir).length : 0;
const iduCapsulesDir = join(runDir, "idu-capsules", "runtime", "capsules");
const leftoverCapsules = existsSync(iduCapsulesDir) ? readdirSync(iduCapsulesDir) : [];

const budgetLedgerPath = getDefaultBudgetLedgerPath(stateDir, "p052-live");
const cumulativeBudget = existsSync(budgetLedgerPath) ? loadCumulativeLiveBudgetUsage(budgetLedgerPath) : null;

const expDir = join(stateDir, "experimental");
const readExp = (file) => {
  const fp = join(expDir, file);
  if (!existsSync(fp)) return null;
  return readCheckedJsonlWithRecovery(fp);
};

const t1 = readIf("turn1-result.json");
const t2 = readIf("turn2-result.json");

const consolidatedTranscript = {
  runId: convId,
  capturedAt: new Date().toISOString(),
  turn1ProcessTranscript: t1?.transcript ?? [],
  turn2RestartProcessTranscript: t2?.transcript ?? [],
};
writeFileSync(join(runDir, "CONVERSATION_TRANSCRIPT.json"), JSON.stringify(consolidatedTranscript, null, 2) + "\n", "utf8");

const summary = {
  runId: convId,
  runDir,
  completedAt: new Date().toISOString(),
  globalConfigUntouched: !configChanged,
  stateDirCredentialLeaks: stateLeaks,
  leftoverCapsules,
  cockpitZeroInferenceFinalAudit: zeroInferenceFinalAudit,
  cockpitNetworkAuditEvents: netAuditEvents,
  cumulativeBudget,
  preflight,
  turn1: t1,
  turn2: t2,
  experimentalPlanes: {
    experiences: existsSync(join(expDir, "p01-canary-real.jsonl")) ? { records: readExperienceRecords(join(expDir, "p01-canary-real.jsonl")) } : null,
    predictions: readExp("predictions.jsonl"),
    shadowRecommendations: readExp("shadow-recommendations.jsonl"),
    shadowDeviations: readExp("shadow-deviations.jsonl"),
  },
  p01ToP05CorpusRecoveryProposal: buildP01ToP05CorpusRecoveryProposal(),
  p053CrossExecutorPrepSpec: buildP053CrossExecutorPrepSpec(),
};

writeFileSync(join(runDir, "SUMMARY.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
const ok =
  !configChanged &&
  stateLeaks === 0 &&
  leftoverCapsules.length === 0 &&
  zeroInferenceFinalAudit.verifiedZeroCockpitInferences;
console.log(JSON.stringify({ ok, summaryPath: join(runDir, "SUMMARY.json"), transcriptPath: join(runDir, "CONVERSATION_TRANSCRIPT.json") }));
if (!ok) {
  process.exit(1);
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Postflight failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
