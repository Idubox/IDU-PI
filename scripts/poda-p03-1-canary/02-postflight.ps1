<#
.SYNOPSIS
PODA P03.1-Live Dynamic-Backpack Canary (Option B: OpenCode Free) - Step 2: Postflight & SUMMARY.json.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunId,
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-1-runs")
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
function Write-JsonNoBom {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)]$Object)
    $json = $Object | ConvertTo-Json -Depth 14
    [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
}

$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$artifactsDir = Join-Path $runDir "artifacts"
$logPath = Join-Path $logsDir "02-postflight.log"
$transcriptStarted = $false
try { Start-Transcript -Path $logPath -Force | Out-Null; $transcriptStarted = $true } catch {}

$exitCode = 0
try {
    $baseline = Get-Content -Raw (Join-Path $artifactsDir "global-baseline.json") | ConvertFrom-Json
    $procBase = Get-Content -Raw (Join-Path $artifactsDir "process-baseline.json") | ConvertFrom-Json
    $attest = Get-Content -Raw (Join-Path $artifactsDir "preflight-attestation.json") | ConvertFrom-Json
    $canaryResPath = Join-Path $artifactsDir "canary-result.json"
    $canaryRes = if (Test-Path $canaryResPath) { Get-Content -Raw $canaryResPath | ConvertFrom-Json } else { $null }

    # 1. Verify global config SHA-256 unchanged
    $modifiedFiles = New-Object System.Collections.ArrayList
    $missingFiles = New-Object System.Collections.ArrayList
    foreach ($f in $baseline.files) {
        if (-not (Test-Path -LiteralPath $f.path)) {
            [void]$missingFiles.Add($f.path)
        } else {
            $curHash = (Get-FileHash -LiteralPath $f.path -Algorithm SHA256).Hash
            if ($curHash -ne $f.sha256) {
                [void]$modifiedFiles.Add([PSCustomObject]@{ path = $f.path; before = $f.sha256; after = $curHash })
            }
        }
    }

    # 2. Check for orphan processes excluding baseline PIDs
    $basePids = New-Object System.Collections.Generic.HashSet[int]
    foreach ($bp in $procBase.processes) { [void]$basePids.Add([int]$bp.pid) }
    $curProcs = @(Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='codegraph.exe'" -ErrorAction SilentlyContinue)
    $orphans = New-Object System.Collections.ArrayList
    foreach ($cp in $curProcs) {
        if ($null -eq $cp) { continue }
        $cpid = [int]$cp.ProcessId
        if (-not $basePids.Contains($cpid)) {
            [void]$orphans.Add([PSCustomObject]@{ pid = $cpid; name = [string]$cp.Name; commandLine = [string]$cp.CommandLine })
        }
    }

    # 3. Check for leftover ephemeral capsules under isolated-idu-home
    $capRoot = Join-Path $runDir "isolated-idu-home\runtime\capsules"
    $leftoverCapsules = @(if (Test-Path $capRoot) { Get-ChildItem -Path $capRoot -Force | Select-Object -ExpandProperty Name })

    $modifiedCount = @($modifiedFiles).Count
    $missingCount = @($missingFiles).Count
    $orphanCount = @($orphans).Count
    $leftoverCount = @($leftoverCapsules).Count
    $postflightClean = ($modifiedCount -eq 0) -and ($missingCount -eq 0) -and ($orphanCount -eq 0) -and ($leftoverCount -eq 0)

    $postflightReport = [PSCustomObject]@{
        schemaVersion          = 1
        runId                  = $RunId
        checkedAtUtc           = (Get-Date).ToUniversalTime().ToString("o")
        globalFilesChecked     = $baseline.fileCount
        globalModifiedFiles    = @($modifiedFiles)
        globalMissingFiles     = @($missingFiles)
        orphanProcesses        = @($orphans)
        leftoverCapsules       = @($leftoverCapsules)
        postflightClean        = $postflightClean
    }
    Write-JsonNoBom -Path (Join-Path $artifactsDir "postflight-report.json") -Object $postflightReport

    $summary = [PSCustomObject]@{
        schemaVersion       = 1
        runId               = $RunId
        commitRef           = $attest.commitRef
        harness             = $attest.harness
        cliVersion          = $attest.cliVersionObserved
        model               = $attest.model
        endpoint            = $attest.endpoint
        opencodeQuotaStatus = "unknown"
        codexQuotaTouched   = $false
        preflightPassed     = $attest.preflightPassed
        canaryOverallPassed = if ($canaryRes) { $canaryRes.overallPassed } else { $false }
        postflightClean     = $postflightClean
        cumulativeBudget    = if ($canaryRes) { $canaryRes.cumulativeBudget } else { $null }
    }
    Write-JsonNoBom -Path (Join-Path $runDir "SUMMARY.json") -Object $summary

    Write-Output "=== PODA P03.1-LIVE POSTFLIGHT ==="
    Write-Output "Global files checked : $($baseline.fileCount) | modified=$modifiedCount | missing=$missingCount"
    Write-Output "Orphan processes     : $orphanCount"
    Write-Output "Leftover capsules    : $leftoverCount"
    Write-Output "Postflight clean     : $postflightClean"
    if (-not $postflightClean) { $exitCode = 1 }
} finally {
    if ($transcriptStarted) { try { Stop-Transcript | Out-Null } catch {} }
}
exit $exitCode
