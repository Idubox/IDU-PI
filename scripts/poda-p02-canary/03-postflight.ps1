<#
.SYNOPSIS
PODA P02.1 Live D0 Codex Canary - Step 3: Postflight Integrity Audit, Process Diff, Capsule Hygiene, and SUMMARY.json.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RunDir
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
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $json = $Object | ConvertTo-Json -Depth 12
    [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
}

function Read-JsonIfExists {
    param([string]$Path)
    if (Test-Path $Path -PathType Leaf) { return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json) }
    return $null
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
            $skip = $false
            foreach ($seg in $rel.Split('\')) {
                if ($excludedDirs -contains $seg.ToLowerInvariant()) { $skip = $true; break }
            }
            if ($skip -or $f.Length -gt 10485760) { continue }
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
        (Join-Path $env:USERPROFILE ".codex\config.toml"),
        (Join-Path $env:USERPROFILE ".codex\auth.json"),
        (Join-Path $env:USERPROFILE ".codex\AGENTS.md"),
        (Join-Path $env:USERPROFILE ".codex\rules\default.rules"),
        (Join-Path $env:USERPROFILE ".local\share\opencode\auth.json"),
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
        capturedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
        fileCount     = $items.Count
        files         = @($items | Sort-Object path)
    }
}

function Get-ProcessSnapshot {
    $procs = Get-CimInstance Win32_Process -Filter "Name='codex.exe' OR Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue
    $list = New-Object System.Collections.ArrayList
    foreach ($p in $procs) {
        $createdIso = $null
        if ($p.CreationDate) {
            try { $createdIso = ([DateTime]$p.CreationDate).ToUniversalTime().ToString("o") } catch { $createdIso = [string]$p.CreationDate }
        }
        [void]$list.Add([PSCustomObject]@{
            pid          = [int]$p.ProcessId
            name         = [string]$p.Name
            creationDate = $createdIso
            commandLine  = if ($p.CommandLine) { [string]$p.CommandLine } else { "" }
        })
    }
    return @($list | Sort-Object name, pid)
}

$resolvedRunDir = (Resolve-Path $RunDir).Path
$logsDir = Join-Path $resolvedRunDir "logs"
$artifactsDir = Join-Path $resolvedRunDir "artifacts"
New-Item -ItemType Directory -Force -Path $logsDir, $artifactsDir | Out-Null

$logPath = Join-Path $logsDir "03-postflight.log"
$transcriptStarted = $false
try {
    Start-Transcript -Path $logPath -Force | Out-Null
    $transcriptStarted = $true
} catch {
    Write-Warning "Could not start transcript at $logPath : $($_.Exception.Message)"
}

$exitCode = 0

try {
    Write-Output "=== PODA P02.1 CODEX POSTFLIGHT AUDIT ==="
    Write-Output "RUN_DIR=$resolvedRunDir"

    $beforeHashesObj = Read-JsonIfExists (Join-Path $artifactsDir "preflight-global-hashes.json")
    $beforeProcsObj = Read-JsonIfExists (Join-Path $artifactsDir "preflight-processes.json")
    if ($null -eq $beforeHashesObj -or $null -eq $beforeProcsObj) {
        throw "Missing preflight baseline files under $artifactsDir."
    }

    $afterHashesObj = Get-GlobalConfigInventory
    $beforeMap = @{}
    foreach ($f in @($beforeHashesObj.files)) { $beforeMap[$f.path] = $f }
    $afterMap = @{}
    foreach ($f in @($afterHashesObj.files)) { $afterMap[$f.path] = $f }

    $addedFiles = New-Object System.Collections.ArrayList
    $removedFiles = New-Object System.Collections.ArrayList
    $modifiedFiles = New-Object System.Collections.ArrayList
    foreach ($k in $afterMap.Keys) {
        if (-not $beforeMap.ContainsKey($k)) { [void]$addedFiles.Add($k) }
        elseif ($beforeMap[$k].sha256 -ne $afterMap[$k].sha256) {
            [void]$modifiedFiles.Add([PSCustomObject]@{ path = $k; sha256Before = $beforeMap[$k].sha256; sha256After = $afterMap[$k].sha256 })
        }
    }
    foreach ($k in $beforeMap.Keys) {
        if (-not $afterMap.ContainsKey($k)) { [void]$removedFiles.Add($k) }
    }
    $globalConfigUnchanged = ($addedFiles.Count -eq 0 -and $removedFiles.Count -eq 0 -and $modifiedFiles.Count -eq 0)

    $preExistingKeys = New-Object System.Collections.Generic.HashSet[string]
    foreach ($p in @($beforeProcsObj.processes)) { [void]$preExistingKeys.Add("$($p.pid)|$($p.creationDate)") }

    $currentProcs = Get-ProcessSnapshot
    $preExistingStillRunning = New-Object System.Collections.ArrayList
    $newOrphanCodex = New-Object System.Collections.ArrayList
    $newOrphanCanaryNode = New-Object System.Collections.ArrayList
    foreach ($p in $currentProcs) {
        $key = "$($p.pid)|$($p.creationDate)"
        $isPre = $preExistingKeys.Contains($key)
        $ln = $p.name.ToLowerInvariant()
        if ($ln -eq "codex.exe") {
            if ($isPre) { [void]$preExistingStillRunning.Add($p) } else { [void]$newOrphanCodex.Add($p) }
        } elseif ($ln -eq "node.exe" -and -not $isPre) {
            if ($p.commandLine -like "*$resolvedRunDir*" -or $p.commandLine -like "*poda-p02-canary*") {
                [void]$newOrphanCanaryNode.Add($p)
            }
        }
    }

    $orphanCapsules = New-Object System.Collections.ArrayList
    foreach ($base in @((Join-Path $env:USERPROFILE ".idu\runtime\capsules"), $env:TEMP)) {
        if (Test-Path $base) {
            foreach ($pattern in @("p01-poda-sess-*", "codex-home-poda-sess-*", "codex-home-preflight-*")) {
                $found = Get-ChildItem -Path $base -Directory -Filter $pattern -ErrorAction SilentlyContinue
                foreach ($d in $found) { if ($d.FullName -ne $resolvedRunDir) { [void]$orphanCapsules.Add($d.FullName) } }
            }
        }
    }

    $budgetLedgerPath = Join-Path $resolvedRunDir "poda-state\operational\p02-codex-canary.live-budget.json"
    $realExpPath = Join-Path $resolvedRunDir "poda-state\experimental\p01-canary-real.jsonl"
    $postVerifPath = Join-Path $resolvedRunDir "poda-state\experimental\p01-canary-verifications.jsonl"
    $budgetLedger = Read-JsonIfExists $budgetLedgerPath
    $realExpCount = if (Test-Path $realExpPath -PathType Leaf) { @(Get-Content -LiteralPath $realExpPath | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }).Count } else { 0 }
    $postVerifCount = if (Test-Path $postVerifPath -PathType Leaf) { @(Get-Content -LiteralPath $postVerifPath | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }).Count } else { 0 }

    $postflightReport = [PSCustomObject]@{
        schemaVersion                = 1
        auditedAtUtc                 = (Get-Date).ToUniversalTime().ToString("o")
        runDir                       = $resolvedRunDir
        globalConfigUnchanged        = $globalConfigUnchanged
        globalConfigDiff             = [PSCustomObject]@{
            filesBeforeCount = $beforeHashesObj.fileCount
            filesAfterCount  = $afterHashesObj.fileCount
            added            = @($addedFiles)
            removed          = @($removedFiles)
            modified         = @($modifiedFiles)
        }
        processDiff                  = [PSCustomObject]@{
            preExistingCodexStillRunning = @($preExistingStillRunning)
            newOrphanCodex               = @($newOrphanCodex)
            newOrphanCanaryNode          = @($newOrphanCanaryNode)
        }
        orphanCapsules               = @($orphanCapsules)
        realExperienceRecordsCount   = $realExpCount
        postVerificationRecordsCount = $postVerifCount
        hygienePassed                = (
            $globalConfigUnchanged -and
            $newOrphanCodex.Count -eq 0 -and
            $newOrphanCanaryNode.Count -eq 0 -and
            $orphanCapsules.Count -eq 0
        )
    }

    Write-JsonNoBom -Path (Join-Path $artifactsDir "postflight-report.json") -Object $postflightReport

    $summary = [PSCustomObject]@{
        schemaVersion        = 1
        generatedAtUtc       = (Get-Date).ToUniversalTime().ToString("o")
        runDir               = $resolvedRunDir
        preflight            = Read-JsonIfExists (Join-Path $artifactsDir "preflight-attestation.json")
        preflightQuota       = Read-JsonIfExists (Join-Path $artifactsDir "preflight-quota-and-billing.json")
        baselineDefectCheck  = Read-JsonIfExists (Join-Path $artifactsDir "baseline-defect-check.json")
        process1             = Read-JsonIfExists (Join-Path $artifactsDir "process1-result.json")
        intermediateVerifier = Read-JsonIfExists (Join-Path $artifactsDir "intermediate-verifier.json")
        process2             = Read-JsonIfExists (Join-Path $artifactsDir "process2-result.json")
        finalVerifier        = Read-JsonIfExists (Join-Path $artifactsDir "final-verifier.json")
        cumulativeBudget     = $budgetLedger
        postflight           = $postflightReport
    }

    $summaryPath = Join-Path $resolvedRunDir "SUMMARY.json"
    Write-JsonNoBom -Path $summaryPath -Object $summary

    Write-Output "GLOBAL_CONFIG_UNCHANGED=$globalConfigUnchanged"
    Write-Output "NEW_ORPHAN_CODEX=$($newOrphanCodex.Count)"
    Write-Output "NEW_ORPHAN_CANARY_NODE=$($newOrphanCanaryNode.Count)"
    Write-Output "ORPHAN_CAPSULES=$($orphanCapsules.Count)"
    Write-Output "REAL_EXPERIENCE_RECORDS=$realExpCount"
    Write-Output "POST_VERIFICATION_RECORDS=$postVerifCount"
    Write-Output "SUMMARY_PATH=$summaryPath"

    if (-not $postflightReport.hygienePassed) {
        Write-Error "P02.1 POSTFLIGHT HYGIENE FAILED."
        $exitCode = 1
    } else {
        Write-Output ""
        Write-Output "P02.1 POSTFLIGHT PASSED CLEANLY."
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
