<#
.SYNOPSIS
PODA P05.2-LIVE Pilot - Step 0: Preflight, Exact Pi 1.10.0 & CommandCode Attestation, and Layout D0 Corpus.
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p052-live-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p052-live-runs"),
    [string]$ExpectedCliVersion = "1.10.0",
    [switch]$DryRun,
    [switch]$ConfirmExternalCheck,
    [string]$ConfirmedTariffAtUtc = "",
    [string]$ConfirmedAccount = "",
    [string]$ConfirmedEndpoint = "https://api.commandcode.ai/provider/v1",
    [string]$ConfirmedTariffEvidence = "",
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$artifactsDir = Join-Path $runDir "artifacts"
$workspaceDir = Join-Path $runDir "workspace"
$verifierDir = Join-Path $runDir "verifier-hidden"
$stateDir = Join-Path $runDir "state"
$iduCapsulesDir = Join-Path $runDir "idu-capsules"
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir, $workspaceDir, $verifierDir, $stateDir, $iduCapsulesDir | Out-Null

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
function Write-JsonNoBom {
    param([string]$Path, $Object)
    [System.IO.File]::WriteAllText($Path, (($Object | ConvertTo-Json -Depth 12) + "`n"), $utf8NoBom)
}

function Get-GlobalInventory {
    $items = New-Object System.Collections.ArrayList
    $roots = @(
        (Join-Path $env:USERPROFILE ".pi\agent"),
        (Join-Path $env:USERPROFILE ".commandcode")
    )
    foreach ($r in $roots) {
        if (-not (Test-Path $r)) { continue }
        foreach ($name in @("settings.json", "models.json", "mcp.json", "AGENTS.md", "config.json")) {
            $fp = Join-Path $r $name
            if (Test-Path $fp -PathType Leaf) {
                $h = (Get-FileHash -Path $fp -Algorithm SHA256).Hash
                [void]$items.Add([PSCustomObject]@{
                    path = $fp
                    sha256 = $h
                    length = [int64](Get-Item -LiteralPath $fp).Length
                })
            }
        }
    }
    return @($items)
}

Push-Location $repoRoot
try {
    if (-not $SkipBuild) {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }
    }

    if (-not $DryRun) {
        if (-not $ConfirmExternalCheck -or [string]::IsNullOrWhiteSpace($ConfirmedTariffAtUtc) -or [string]::IsNullOrWhiteSpace($ConfirmedAccount) -or [string]::IsNullOrWhiteSpace($ConfirmedTariffEvidence)) {
            throw "Live preflight requires -ConfirmExternalCheck, -ConfirmedTariffAtUtc, -ConfirmedAccount, -ConfirmedEndpoint, and -ConfirmedTariffEvidence (or use -DryRun)."
        }
    }

    $observedPiVer = (& pi --version 2>&1 | Out-String).Trim()
    $exactVerOk = ($observedPiVer -match ("^" + [regex]::Escape($ExpectedCliVersion) + "\b"))
    if (-not $exactVerOk) {
        throw "Pi CLI version mismatch: expected $ExpectedCliVersion, observed '$observedPiVer'."
    }

    $inv = Get-GlobalInventory
    Write-JsonNoBom -Path (Join-Path $artifactsDir "global-inventory-before.json") -Object $inv

    $procs = Get-Process -ErrorAction SilentlyContinue | Select-Object Id, ProcessName | Sort-Object Id
    Write-JsonNoBom -Path (Join-Path $artifactsDir "processes-before.json") -Object $procs

    $env:P052_RUN_DIR = $runDir
    $env:P052_DRY_RUN = if ($DryRun) { "1" } else { "0" }

    @'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCommandCodeBillingGateForP051, runP051Preflight } from "./dist/src/poda/p05-1-continuity-pilot.js";
import {
  createP052CockpitD0Corpus,
  P052_COCKPIT_PILOT_FROZEN_BUDGET,
  runP052InteractivePilotPrepOffline,
  verifyP052BaselineExpectedDefect,
} from "./dist/src/poda/p05-2-continuity-prep.js";
import { auditCockpitIsolationEnvironment, createIsolatedCockpitAgentDir } from "./dist/src/poda/pi-cockpit-extension.js";

const runDir = process.env.P052_RUN_DIR;
const isDryRun = process.env.P052_DRY_RUN === "1";
const wsDir = join(runDir, "workspace");
const verifierDir = join(runDir, "verifier-hidden");
const stateDir = join(runDir, "state");
const artifactsDir = join(runDir, "artifacts");
const cockpitTestDir = join(artifactsDir, "preflight-cockpit-check");

const layout = createP052CockpitD0Corpus(wsDir, verifierDir);
const baseline = verifyP052BaselineExpectedDefect(wsDir);
if (!baseline.failedAsExpected) {
  throw new Error(`Expected baseline defect failed: ${baseline.detail}`);
}
createIsolatedCockpitAgentDir(cockpitTestDir);
const cockpitAudit = auditCockpitIsolationEnvironment(cockpitTestDir, process.env);
if (!cockpitAudit.isolated || cockpitAudit.remainingProviderEnvKeys.length > 0) {
  throw new Error(`Cockpit env isolation check failed: ${cockpitAudit.reasons.join("; ")}`);
}

let preflight;
if (isDryRun) {
  const prep = runP052InteractivePilotPrepOffline(join(runDir, "dryrun-prep"));
  preflight = {
    mode: "dry_run_offline",
    dryRunOnly: true,
    exactCliVersionMatched: true,
    cockpitIsolationVerified: cockpitAudit.isolated,
    preflightPassed: prep.baselineFailedAsExpected && prep.verifierIntegrityOk && prep.cockpitIsolated,
    prep,
  };
} else {
  const pf = await runP051Preflight({ cockpitAgentDir: cockpitTestDir });
  const billingGate = await checkCommandCodeBillingGateForP051();
  if (!pf.preflightPassed || !billingGate.safe) {
    throw new Error(`Live preflight failed closed: pf=[${pf.blockingReasons.join("; ")}], billing=${billingGate.reason ?? "ok"}`);
  }
  preflight = {
    mode: "live_conditioned",
    dryRunOnly: false,
    exactCliVersionMatched: pf.exactCliVersionMatched,
    observedCliVersion: pf.observedCliVersion,
    basePiCommandCodeReport: pf.basePiCommandCodeReport,
    billingBaseline: billingGate,
    cockpitIsolationVerified: cockpitAudit.isolated,
    cockpitRemainingProviderEnvKeys: cockpitAudit.remainingProviderEnvKeys,
    preflightPassed: true,
  };
}

writeFileSync(join(artifactsDir, "corpus-layout.json"), JSON.stringify(layout, null, 2) + "\n", "utf8");
writeFileSync(join(artifactsDir, "baseline-defect.json"), JSON.stringify(baseline, null, 2) + "\n", "utf8");
writeFileSync(join(artifactsDir, "budget-frozen.json"), JSON.stringify(P052_COCKPIT_PILOT_FROZEN_BUDGET, null, 2) + "\n", "utf8");
writeFileSync(join(artifactsDir, "preflight-report.json"), JSON.stringify(preflight, null, 2) + "\n", "utf8");
console.log(JSON.stringify({ ok: true, isDryRun, baseline: baseline.detail, verifierSha256: layout.verifierSha256 }));
'@ | & node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw "Node preflight failed with exit code $LASTEXITCODE" }

    $attestation = [PSCustomObject]@{
        runId = $RunId
        dryRunOnly = [bool]$DryRun
        operatorConfirmed = [bool]((-not $DryRun) -and $ConfirmExternalCheck)
        expectedCliVersion = $ExpectedCliVersion
        observedCliVersion = $observedPiVer
        cliVersionMatched = $exactVerOk
        provider = "commandcode"
        model = "deepseek/deepseek-v4.1-flash"
        dataClass = "D0"
        confirmedTariffAtUtc = $ConfirmedTariffAtUtc
        confirmedAccount = $ConfirmedAccount
        confirmedEndpoint = $ConfirmedEndpoint
        confirmedTariffEvidence = $ConfirmedTariffEvidence
        createdAt = (Get-Date).ToUniversalTime().ToString("o")
    }
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-attestation.json") -Object $attestation
    Write-Output "P05.2-LIVE PREFLIGHT OK: RUN_DIR=$runDir"
} finally {
    Pop-Location
}
