<#
.SYNOPSIS
PODA P05.1 Native Continuity Pilot - Step 0: Preflight, Exact Pi 1.10.0 & CommandCode Verification, and Baseline Corpus.

.DESCRIPTION
Supports BOTH:
  - `-DryRun` (strictly $0.00 offline verification of corpus, verifier, cockpit isolation, and preflight schema)
  - `-ConfirmExternalCheck` + operator attestation fields for live pilot preparation (never executes models in preflight).
Enforces:
  1. Exact Pi CLI version `1.10.0` (aborts on mismatch).
  2. External operator attestation + live CommandCode `/v1/billing/subscriptions`, `/v1/billing/credits`, `/provider/v1/models` checks (never fabricates timestamps or ZDR proofs).
  3. Isolated zero-credential Pi cockpit directory verification (`createIsolatedCockpitAgentDir`).
  4. New synthetic D0 corpus + external SHA-256 verifier + baseline expected defect check.
  5. Global config SHA-256 inventory and baseline OS process capture.
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p051-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p051-runs"),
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
$cockpitDir = Join-Path $runDir "pi-cockpit-agent"
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir, $workspaceDir, $verifierDir, $stateDir, $cockpitDir | Out-Null

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
function Write-JsonNoBom {
    param([string]$Path, $Object)
    [System.IO.File]::WriteAllText($Path, (($Object | ConvertTo-Json -Depth 12) + "`n"), $utf8NoBom)
}

function Get-PiGlobalInventory {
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
            throw "Live preflight requires -ConfirmExternalCheck, -ConfirmedTariffAtUtc, -ConfirmedAccount, -ConfirmedEndpoint, and -ConfirmedTariffEvidence (or use -DryRun for offline $0.00 prep validation)."
        }
    }

    $observedPiVer = (& pi --version 2>&1 | Out-String).Trim()
    $exactVerOk = ($observedPiVer -match ("^" + [regex]::Escape($ExpectedCliVersion) + "\b"))
    if (-not $exactVerOk) {
        throw "Pi CLI version mismatch: expected $ExpectedCliVersion, observed '$observedPiVer'."
    }

    $inv = Get-PiGlobalInventory
    Write-JsonNoBom -Path (Join-Path $artifactsDir "global-inventory-before.json") -Object $inv

    $procs = Get-Process -ErrorAction SilentlyContinue | Select-Object Id, ProcessName | Sort-Object Id
    Write-JsonNoBom -Path (Join-Path $artifactsDir "processes-before.json") -Object $procs

    $env:P051_RUN_DIR = $runDir
    $env:P051_DRY_RUN = if ($DryRun) { "1" } else { "0" }

    $nodeOut = @'
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createP051D0ContinuityCorpus,
  P051_PI_FROZEN_BUDGET,
  runP051DryRunSimulation,
  runP051Preflight,
  verifyP051BaselineExpectedDefect,
} from "./dist/src/poda/p05-1-continuity-pilot.js";
import {
  auditCockpitIsolationEnvironment,
  createIsolatedCockpitAgentDir,
} from "./dist/src/poda/pi-cockpit-extension.js";

const runDir = process.env.P051_RUN_DIR;
const isDryRun = process.env.P051_DRY_RUN === "1";
const wsDir = join(runDir, "workspace");
const verifierDir = join(runDir, "verifier-hidden");
const cockpitDir = join(runDir, "pi-cockpit-agent");
const artifactsDir = join(runDir, "artifacts");

const layout = createP051D0ContinuityCorpus(wsDir, verifierDir);
const baseline = verifyP051BaselineExpectedDefect(wsDir);
if (!baseline.failedAsExpected) {
  throw new Error(`Baseline defect check failed: ${baseline.detail}`);
}
const cockpit = createIsolatedCockpitAgentDir(cockpitDir);
const cockpitEnvAudit = auditCockpitIsolationEnvironment(cockpitDir, process.env);
if (cockpit.credentialLeaks > 0 || !cockpitEnvAudit.isolated || cockpitEnvAudit.remainingProviderEnvKeys.length > 0) {
  throw new Error(`Cockpit isolation failed: leaks=${cockpit.credentialLeaks}, reasons=${cockpitEnvAudit.reasons.join("; ")}`);
}

let preflight;
if (isDryRun) {
  const drySim = await runP051DryRunSimulation(join(runDir, "dryrun-sim"));
  preflight = {
    mode: "dry_run_offline",
    dryRunOnly: true,
    exactCliVersionMatched: true,
    cockpitIsolationVerified: cockpitEnvAudit.isolated,
    cockpitCredentialLeaks: cockpit.credentialLeaks,
    cockpitRemainingProviderEnvKeys: cockpitEnvAudit.remainingProviderEnvKeys,
    preflightPassed: cockpitEnvAudit.isolated && drySim.allVerifierStagesPassed && !drySim.verifierTampered && drySim.nativeIdDistinctFromPodaId && drySim.turn2CatchupDelivered && drySim.revocationBlockedPriorSession && drySim.concurrentDoubleLockBlocked && drySim.unknownOutcomeNoAutoRetry,
    dryRunSimulation: drySim,
  };
} else {
  preflight = await runP051Preflight({ cockpitAgentDir: cockpitDir });
  preflight.cockpitRemainingProviderEnvKeys = cockpitEnvAudit.remainingProviderEnvKeys;
  preflight.cockpitPiOfflineEnv = cockpitEnvAudit.sanitizedEnv.PI_OFFLINE === "1";
  if (!preflight.preflightPassed || !cockpitEnvAudit.isolated) {
    throw new Error(`Live preflight failed: ${preflight.blockingReasons.join("; ")}`);
  }
}

writeFileSync(join(artifactsDir, "corpus-layout.json"), JSON.stringify(layout, null, 2) + "\n", "utf8");
writeFileSync(join(artifactsDir, "baseline-defect.json"), JSON.stringify(baseline, null, 2) + "\n", "utf8");
writeFileSync(join(artifactsDir, "budget-frozen.json"), JSON.stringify(P051_PI_FROZEN_BUDGET, null, 2) + "\n", "utf8");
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
    Write-Output "P05.1 PREFLIGHT OK: RUN_DIR=$runDir"
} finally {
    Pop-Location
}
