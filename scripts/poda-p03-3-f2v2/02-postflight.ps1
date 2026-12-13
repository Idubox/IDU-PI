<#
.SYNOPSIS
PODA P03.3 F2-v2 Pilot - Step 2: StrictMode-safe Postflight & SUMMARY.json.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunId,
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-3-runs")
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
$exitCode = 0

try {
    New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null
    try { Start-Transcript -Path $logPath -Force | Out-Null; $transcriptStarted = $true } catch {}

    $baseline = Get-Content -LiteralPath (Join-Path $artifactsDir "global-baseline.json") -Raw | ConvertFrom-Json
    $procBase = Get-Content -LiteralPath (Join-Path $artifactsDir "process-baseline.json") -Raw | ConvertFrom-Json
    $attest = Get-Content -LiteralPath (Join-Path $artifactsDir "preflight-attestation.json") -Raw | ConvertFrom-Json
    $resPath = Join-Path $artifactsDir "f2v2-result.json"
    $f2v2Res = if (Test-Path $resPath) { Get-Content -LiteralPath $resPath -Raw | ConvertFrom-Json } else { $null }

    $modifiedFiles = New-Object System.Collections.ArrayList
    $missingFiles = New-Object System.Collections.ArrayList
    foreach ($entry in $baseline.files) {
        if ($null -eq $entry) { continue }
        if (-not (Test-Path -LiteralPath $entry.path -PathType Leaf)) {
            [void]$missingFiles.Add($entry.path)
        } else {
            $curHash = (Get-FileHash -LiteralPath $entry.path -Algorithm SHA256).Hash
            if ($curHash -ne $entry.sha256) {
                [void]$modifiedFiles.Add([PSCustomObject]@{ path = $entry.path; before = $entry.sha256; after = $curHash })
            }
        }
    }

    $basePids = New-Object System.Collections.Generic.HashSet[int]
    foreach ($bp in $procBase.processes) {
        if ($null -eq $bp) { continue }
        [void]$basePids.Add([int]$bp.pid)
    }
    $curProcs = @(Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='codegraph.exe'" -ErrorAction SilentlyContinue)
    $orphans = New-Object System.Collections.ArrayList
    foreach ($cp in $curProcs) {
        if ($null -eq $cp) { continue }
        $cpid = [int]$cp.ProcessId
        if (-not $basePids.Contains($cpid)) {
            [void]$orphans.Add([PSCustomObject]@{ pid = $cpid; name = [string]$cp.Name; commandLine = [string]$cp.CommandLine })
        }
    }

    $capRoot = Join-Path $runDir "isolated-idu-home\runtime\capsules"
    $leftoverCapsules = @(if (Test-Path $capRoot) { Get-ChildItem -Path $capRoot -Force | Select-Object -ExpandProperty Name })

    $modifiedCount = @($modifiedFiles).Count
    $missingCount = @($missingFiles).Count
    $orphanCount = @($orphans).Count
    $leftoverCount = @($leftoverCapsules).Count
    $postflightClean = ($modifiedCount -eq 0) -and ($missingCount -eq 0) -and ($orphanCount -eq 0) -and ($leftoverCount -eq 0)

    $postflightReport = [PSCustomObject]@{
        schemaVersion       = 1
        runId               = $RunId
        checkedAtUtc        = (Get-Date).ToUniversalTime().ToString("o")
        globalFilesChecked  = $baseline.fileCount
        globalModifiedFiles = @($modifiedFiles)
        globalMissingFiles  = @($missingFiles)
        orphanProcesses     = @($orphans)
        leftoverCapsules    = @($leftoverCapsules)
        postflightClean     = $postflightClean
    }
    Write-JsonNoBom -Path (Join-Path $artifactsDir "postflight-report.json") -Object $postflightReport

    $blockProp = if ($f2v2Res -and $f2v2Res.PSObject.Properties["block"]) { $f2v2Res.block } else { "pilot9" }
    $regimeProp = if ($f2v2Res -and $f2v2Res.PSObject.Properties["budgetRegime"]) { $f2v2Res.budgetRegime.regimeId } else { $null }
    $summary = [PSCustomObject]@{
        schemaVersion            = 1
        runId                    = $RunId
        experiment               = "P03.3_F2-v2"
        block                    = $blockProp
        budgetRegimeId           = $regimeProp
        commitRef                = $attest.commitRef
        harness                  = $attest.harness
        cliVersion               = $attest.cliVersionObserved
        model                    = $attest.model
        endpoint                 = $attest.endpoint
        opencodeQuotaStatus      = "unknown"
        codexQuotaTouched        = $false
        preflightPassed          = $attest.preflightPassed
        totalAgentProcesses      = if ($f2v2Res) { $f2v2Res.totalAgentProcessesStarted } else { $null }
        haltedEarly              = if ($f2v2Res) { $f2v2Res.haltedEarly } else { $true }
        haltedReason             = if ($f2v2Res) { $f2v2Res.haltedReason } else { "missing f2v2-result.json" }
        postflightClean          = $postflightClean
        cumulativeBudget         = if ($f2v2Res) { $f2v2Res.cumulativeBudget } else { $null }
    }
    Write-JsonNoBom -Path (Join-Path $runDir "SUMMARY.json") -Object $summary

    Write-Output "=== PODA P03.3 F2-v2 POSTFLIGHT ==="
    Write-Output "Global files checked : $($baseline.fileCount) | modified=$modifiedCount | missing=$missingCount"
    Write-Output "Orphan processes     : $orphanCount"
    Write-Output "Leftover capsules    : $leftoverCount"
    Write-Output "Postflight clean     : $postflightClean"
    if (-not $postflightClean) { $exitCode = 1 }
} finally {
    if ($transcriptStarted) { try { Stop-Transcript | Out-Null } catch {} }
}
exit $exitCode
