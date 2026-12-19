<#
.SYNOPSIS
PODA P05.1 Native Continuity Pilot - Step 4: Postflight Integrity, Config Hashes, Credential Scan, and SUMMARY.json.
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
    $env:P051_RUN_DIR = $resolvedRunDir
    $env:P051_CONFIG_CHANGED = if ($configChanged) { "1" } else { "0" }
    @'
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDefaultBudgetLedgerPath, loadCumulativeLiveBudgetUsage } from "./dist/src/poda/real-executor.js";
import { scanDirectoryForCredentialLeaks } from "./dist/src/poda/stores.js";

const runDir = process.env.P051_RUN_DIR;
const configChanged = process.env.P051_CONFIG_CHANGED === "1";
const artifactsDir = join(runDir, "artifacts");
const stateDir = join(runDir, "state");
const cockpitDir = join(runDir, "pi-cockpit-agent");
const iduCapsulesDir = join(runDir, "idu-capsules", "runtime", "capsules");

const sessionLeaks = existsSync(join(stateDir, "sessions")) ? scanDirectoryForCredentialLeaks(join(stateDir, "sessions")).length : 0;
const cockpitLeaks = existsSync(cockpitDir) ? scanDirectoryForCredentialLeaks(cockpitDir).length : 0;
const stateLeaks = existsSync(stateDir) ? scanDirectoryForCredentialLeaks(stateDir).length : 0;
const leftoverCapsules = existsSync(iduCapsulesDir) ? readdirSync(iduCapsulesDir) : [];

const preflight = JSON.parse(readFileSync(join(artifactsDir, "preflight-report.json"), "utf8"));
const readIf = (n) => existsSync(join(artifactsDir, n)) ? JSON.parse(readFileSync(join(artifactsDir, n), "utf8")) : null;
const budgetLedgerPath = getDefaultBudgetLedgerPath(stateDir, "p051-live");
const cumulativeBudget = existsSync(budgetLedgerPath) ? loadCumulativeLiveBudgetUsage(budgetLedgerPath) : null;

const summary = {
  runDir,
  completedAt: new Date().toISOString(),
  globalConfigUntouched: !configChanged,
  sessionDirCredentialLeaks: sessionLeaks,
  cockpitDirCredentialLeaks: cockpitLeaks,
  stateDirCredentialLeaks: stateLeaks,
  leftoverCapsules,
  cumulativeBudget,
  preflight,
  process1: readIf("process1-result.json"),
  process2: readIf("process2-result.json"),
  process3: readIf("process3-result.json"),
};
writeFileSync(join(runDir, "SUMMARY.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ ok: !configChanged && sessionLeaks === 0 && cockpitLeaks === 0, summaryPath: join(runDir, "SUMMARY.json") }));
if (configChanged || sessionLeaks > 0 || cockpitLeaks > 0) {
  process.exit(1);
}
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Postflight failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}
