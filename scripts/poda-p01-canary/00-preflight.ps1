<#
.SYNOPSIS
PODA P01 Live D0 Canary - Step 0: Preflight, Exact CLI/Model Gate, Operator Attestation, and Baseline Capture.

.DESCRIPTION
Zero-spend ($0.00, 0 model calls) preflight script for Windows PowerShell 5.1.
Enforces:
  1. Exact OpenCode CLI version match and exact authorized model availability (aborts on mismatch).
  2. Explicit external operator confirmation of tariff, account, endpoint, and verification timestamp
     (never auto-generates a valid attestation timestamp or placeholder text).
  3. Honest D0 synthetic scope: never claims unverified no-training or ZDR contractual guarantees.
  4. Broad global configuration SHA-256 inventory and pre-existing process baseline capture.
  5. Automatic logging and artifact storage under <ResultsRoot>\<RunId>\.

.EXAMPLE
.\scripts\poda-p01-canary\00-preflight.ps1 `
  -ConfirmExternalCheck `
  -ConfirmedTariffAtUtc "2026-12-13T15:00:00Z" `
  -ConfirmedAccount "opencode-zen-free" `
  -ConfirmedEndpoint "https://opencode.ai/zen/v1" `
  -ConfirmedTariffEvidence "Verified opencode.ai/docs/zen: deepseek-v4.1-flash-free listed at $0/M for public/synthetic testing"
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p01-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p01-runs"),
    [string]$ExpectedCliVersion = "2.5.1",
    [string]$ExpectedModel = "opencode/deepseek-v4.1-flash-free",
    [switch]$ConfirmExternalCheck,
    [string]$ConfirmedTariffAtUtc = "",
    [string]$ConfirmedAccount = "",
    [string]$ConfirmedEndpoint = "",
    [string]$ConfirmedTariffEvidence = "",
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-JsonNoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Object
    )
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth 12
    [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
}

function Get-GlobalConfigInventory {
    $items = New-Object System.Collections.ArrayList
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)

    $excludedDirs = @("node_modules", "cache", "logs", ".git", "tmp")

    $opencodeConfigRoot = Join-Path $env:USERPROFILE ".config\opencode"
    if (Test-Path $opencodeConfigRoot) {
        $files = Get-ChildItem -Path $opencodeConfigRoot -File -Recurse -ErrorAction SilentlyContinue
        foreach ($f in $files) {
            $rel = $f.FullName.Substring($opencodeConfigRoot.Length).TrimStart('\')
            $segments = $rel.Split('\')
            $skip = $false
            foreach ($seg in $segments) {
                if ($excludedDirs -contains $seg.ToLowerInvariant()) {
                    $skip = $true
                    break
                }
            }
            if ($skip) { continue }
            if ($f.Length -gt 10485760) { continue }
            if ($seen.Add($f.FullName)) {
                $hash = (Get-FileHash -Path $f.FullName -Algorithm SHA256).Hash
                [void]$items.Add([PSCustomObject]@{
                    path             = $f.FullName
                    sha256           = $hash
                    length           = [int64]$f.Length
                    lastWriteTimeUtc = $f.LastWriteTimeUtc.ToString("o")
                })
            }
        }
    }

    $explicitFiles = @(
        (Join-Path $env:USERPROFILE ".local\share\opencode\auth.json"),
        (Join-Path $env:APPDATA "opencode\auth.json"),
        (Join-Path $env:LOCALAPPDATA "opencode\auth.json"),
        (Join-Path $env:USERPROFILE ".codex\config.toml"),
        (Join-Path $env:USERPROFILE ".codex\auth.json"),
        (Join-Path $env:USERPROFILE ".idu\config.json"),
        (Join-Path $env:USERPROFILE ".idu\profiles.json")
    )

    foreach ($fp in $explicitFiles) {
        if ((Test-Path $fp -PathType Leaf) -and $seen.Add($fp)) {
            $fi = Get-Item -LiteralPath $fp
            $hash = (Get-FileHash -Path $fp -Algorithm SHA256).Hash
            [void]$items.Add([PSCustomObject]@{
                path             = $fi.FullName
                sha256           = $hash
                length           = [int64]$fi.Length
                lastWriteTimeUtc = $fi.LastWriteTimeUtc.ToString("o")
            })
        }
    }

    return [PSCustomObject]@{
        capturedAtUtc      = (Get-Date).ToUniversalTime().ToString("o")
        opencodeConfigRoot = $opencodeConfigRoot
        fileCount          = $items.Count
        files              = @($items | Sort-Object path)
    }
}

function Get-ProcessBaselineSnapshot {
    $procs = Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue
    $list = New-Object System.Collections.ArrayList
    foreach ($p in $procs) {
        $createdIso = $null
        if ($p.CreationDate) {
            try { $createdIso = ([DateTime]$p.CreationDate).ToUniversalTime().ToString("o") } catch { $createdIso = [string]$p.CreationDate }
        }
        [void]$list.Add([PSCustomObject]@{
            pid           = [int]$p.ProcessId
            name          = [string]$p.Name
            creationDate  = $createdIso
            commandLine   = if ($p.CommandLine) { [string]$p.CommandLine } else { "" }
        })
    }
    return [PSCustomObject]@{
        capturedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
        count         = $list.Count
        processes     = @($list | Sort-Object name, pid)
    }
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$artifactsDir = Join-Path $runDir "artifacts"
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null

$logPath = Join-Path $logsDir "00-preflight.log"
$transcriptStarted = $false
try {
    Start-Transcript -Path $logPath -Force | Out-Null
    $transcriptStarted = $true
} catch {
    Write-Warning "Could not start transcript at $logPath : $($_.Exception.Message)"
}

$exitCode = 0
$failures = New-Object System.Collections.ArrayList

try {
    Write-Output "=== PODA P01 PREFLIGHT (ZERO MODEL CALLS / USD 0.00) ==="
    Write-Output "RUN_ID=$RunId"
    Write-Output "RUN_DIR=$runDir"
    Write-Output "WORKTREE=$repoRoot"

    # 1. Validate explicit external operator confirmation (Condition 2 & 3)
    if (-not $ConfirmExternalCheck) {
        [void]$failures.Add("Missing -ConfirmExternalCheck switch. Operator must externally verify tariff, account, and endpoint before preflight can pass.")
    }
    if (-not ($ConfirmedTariffAtUtc -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$')) {
        [void]$failures.Add("Invalid or missing -ConfirmedTariffAtUtc (must be an operator-supplied ISO-8601 UTC timestamp, e.g. 2026-12-13T15:00:00Z; never auto-generated).")
    }
    if ([string]::IsNullOrWhiteSpace($ConfirmedAccount) -or $ConfirmedAccount.Trim().Length -lt 3) {
        [void]$failures.Add("Missing or too-short -ConfirmedAccount (operator must explicitly supply the verified account identifier).")
    }
    if (-not ($ConfirmedEndpoint -match '^https://[^\s]+$')) {
        [void]$failures.Add("Invalid or missing -ConfirmedEndpoint (must be an operator-verified https:// endpoint URL).")
    }
    if ([string]::IsNullOrWhiteSpace($ConfirmedTariffEvidence) -or $ConfirmedTariffEvidence.Trim().Length -lt 12) {
        [void]$failures.Add("Missing or too-short -ConfirmedTariffEvidence (operator must supply external verification details, >= 12 chars).")
    }

    # 2. Verify OpenCode CLI exact version (Condition 1)
    $observedCliVersion = $null
    $cliVersionMatched = $false
    try {
        $verRaw = (& opencode --version 2>&1 | Out-String).Trim()
        $verExit = $LASTEXITCODE
        if ($verExit -ne 0) {
            [void]$failures.Add("opencode --version exited with code $verExit : $verRaw")
        } else {
            $firstLine = ($verRaw -split "\r?\n")[0].Trim()
            $observedCliVersion = (($firstLine -replace '^(?i)opencode\s+', '') -replace '^(?i)v', '').Trim()
            $cliVersionMatched = ($observedCliVersion -eq $ExpectedCliVersion)
            if (-not $cliVersionMatched) {
                [void]$failures.Add("OpenCode CLI version mismatch: expected '$ExpectedCliVersion', observed '$observedCliVersion'. Aborting preflight.")
            } else {
                Write-Output "CLI_VERSION_VERIFIED=$observedCliVersion"
            }
        }
    } catch {
        [void]$failures.Add("Failed to invoke opencode --version: $($_.Exception.Message)")
    }

    # 3. Verify exact authorized model presence (Condition 1)
    $exactModelMatched = $false
    $escapedModel = [Regex]::Escape($ExpectedModel)
    try {
        $modelsRaw = @(& opencode models 2>&1)
        $modelsExit = $LASTEXITCODE
        if ($modelsExit -ne 0) {
            [void]$failures.Add("opencode models exited with code $modelsExit")
        } else {
            $matches = @($modelsRaw | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -match "^$escapedModel$" })
            $exactModelMatched = ($matches.Count -ge 1)
            if (-not $exactModelMatched) {
                [void]$failures.Add("Exact authorized model '$ExpectedModel' was NOT found in 'opencode models'. Aborting preflight.")
            } else {
                Write-Output "MODEL_VERIFIED=$ExpectedModel"
            }
        }
    } catch {
        [void]$failures.Add("Failed to invoke opencode models: $($_.Exception.Message)")
    }

    # 4. Build TypeScript worktree (unless -SkipBuild)
    $buildPassed = $false
    if ($failures.Count -eq 0) {
        if ($SkipBuild) {
            $buildPassed = Test-Path (Join-Path $repoRoot "dist\src\poda\real-executor.js")
            if (-not $buildPassed) {
                [void]$failures.Add("-SkipBuild was set, but dist/src/poda/real-executor.js does not exist.")
            }
        } else {
            Write-Output "Running npm run build in $repoRoot ..."
            Push-Location $repoRoot
            try {
                & npm run build
                if ($LASTEXITCODE -ne 0) {
                    [void]$failures.Add("npm run build failed with exit code $LASTEXITCODE.")
                } else {
                    $buildPassed = $true
                }
            } finally {
                Pop-Location
            }
        }
    }

    # 5. Capture broad global config hashes & pre-existing processes (Condition 8)
    $globalHashes = Get-GlobalConfigInventory
    $procBaseline = Get-ProcessBaselineSnapshot
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-global-hashes.json") -Object $globalHashes
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-processes.json") -Object $procBaseline

    Write-Output "GLOBAL_CONFIG_FILES_HASHED=$($globalHashes.fileCount)"
    Write-Output "PREEXISTING_PROCESSES_CAPTURED=$($procBaseline.count)"

    $passed = ($failures.Count -eq 0)

    # 6. Write preflight attestation artifact (Condition 2, 3, 10)
    $attestation = [PSCustomObject]@{
        schemaVersion                        = 1
        runId                                = $RunId
        runDir                               = $runDir
        worktreePath                         = $repoRoot
        preflightCompletedAtUtc              = (Get-Date).ToUniversalTime().ToString("o")
        preflightPassed                      = $passed
        operatorConfirmed                    = [bool]($ConfirmExternalCheck -and $passed)
        dataClass                            = "D0"
        expectedCliVersion                   = $ExpectedCliVersion
        observedCliVersion                   = $observedCliVersion
        cliVersionMatched                    = $cliVersionMatched
        expectedModel                        = $ExpectedModel
        exactModelMatched                    = $exactModelMatched
        buildPassed                          = $buildPassed
        provider                             = "opencode"
        billingKind                          = "free"
        confirmedAccount                     = $ConfirmedAccount.Trim()
        confirmedEndpoint                    = $ConfirmedEndpoint.Trim()
        confirmedTariffAtUtc                 = $ConfirmedTariffAtUtc.Trim()
        confirmedTariffEvidence              = $ConfirmedTariffEvidence.Trim()
        providerBillingCapGuaranteed         = $false
        d0ProviderTermsReviewedByOperator    = [bool]($ConfirmExternalCheck -and $passed)
        noTrainingVerified                   = $false
        zdrVerified                          = $false
        internalDataTiersNotContractualProof = $true
        privacyNotice                        = "Strictly D0 synthetic only. No-training and zero-data-retention (ZDR) are NOT verified contractual guarantees."
        failures                             = @($failures)
    }

    $attestationPath = Join-Path $artifactsDir "preflight-attestation.json"
    Write-JsonNoBom -Path $attestationPath -Object $attestation

    if (-not $passed) {
        Write-Error ("PREFLIGHT FAILED (`$0.00 spent):`n - " + ($failures -join "`n - "))
        $exitCode = 1
    } else {
        Write-Output ""
        Write-Output "PREFLIGHT PASSED (USD 0.00 spent, 0 model calls)."
        Write-Output "ATTESTATION_PATH=$attestationPath"
        Write-Output "NEXT_COMMAND=.\scripts\poda-p01-canary\01-process1.ps1 -RunDir `"$runDir`""
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
