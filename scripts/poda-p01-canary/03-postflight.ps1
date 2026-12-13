<#
.SYNOPSIS
PODA P01 Live D0 Canary - Step 3: Postflight Integrity Audit, Process Diff, Capsule Hygiene, and Consolidated Summary.

.DESCRIPTION
Zero-spend postflight verification for Windows PowerShell 5.1.
Checks:
  1. Re-hashes ALL global configuration files captured in 00-preflight.ps1 and reports added/removed/modified files.
  2. Diffs running opencode/node processes against preflight-processes.json (by PID + CreationDate) so pre-existing
     processes are NOT confused with canary orphans.
  3. Checks for any orphan P01 capsule directories in %TEMP% and ~/.idu/runtime/capsules.
  4. Consolidates preflight, Process 1, intermediate verifier, Process 2, final verifier, cumulative budget, and
     real experience records into <RunDir>\SUMMARY.json.

.EXAMPLE
.\scripts\poda-p01-canary\03-postflight.ps1 -RunDir "$env:TEMP\poda-p01-runs\p01-20261213-150000"
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$RunDir,
    [switch]$CleanupCanaryWorkspace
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

function Read-JsonIfExists {
    param([string]$Path)
    if (Test-Path $Path -PathType Leaf) {
        return (Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json)
    }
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

function Get-ProcessSnapshot {
    $procs = Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue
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
    Write-Output "=== PODA P01 POSTFLIGHT AUDIT ==="
    Write-Output "RUN_DIR=$resolvedRunDir"

    $beforeHashesObj = Read-JsonIfExists (Join-Path $artifactsDir "preflight-global-hashes.json")
    $beforeProcsObj = Read-JsonIfExists (Join-Path $artifactsDir "preflight-processes.json")
    if ($null -eq $beforeHashesObj -or $null -eq $beforeProcsObj) {
        throw "Missing preflight baseline files under $artifactsDir. Run 00-preflight.ps1 first."
    }

    # 1. Global config diff
    $afterHashesObj = Get-GlobalConfigInventory
    $beforeMap = @{}
    foreach ($f in @($beforeHashesObj.files)) { $beforeMap[$f.path] = $f }
    $afterMap = @{}
    foreach ($f in @($afterHashesObj.files)) { $afterMap[$f.path] = $f }

    $addedFiles = New-Object System.Collections.ArrayList
    $removedFiles = New-Object System.Collections.ArrayList
    $modifiedFiles = New-Object System.Collections.ArrayList

    foreach ($k in $afterMap.Keys) {
        if (-not $beforeMap.ContainsKey($k)) {
            [void]$addedFiles.Add($k)
        } elseif ($beforeMap[$k].sha256 -ne $afterMap[$k].sha256) {
            [void]$modifiedFiles.Add([PSCustomObject]@{
                path         = $k
                sha256Before = $beforeMap[$k].sha256
                sha256After  = $afterMap[$k].sha256
            })
        }
    }
    foreach ($k in $beforeMap.Keys) {
        if (-not $afterMap.ContainsKey($k)) {
            [void]$removedFiles.Add($k)
        }
    }
    $globalConfigUnchanged = ($addedFiles.Count -eq 0 -and $removedFiles.Count -eq 0 -and $modifiedFiles.Count -eq 0)

    # 2. Process diff against preflight baseline (PID + CreationDate)
    $preExistingKeys = New-Object System.Collections.Generic.HashSet[string]
    foreach ($p in @($beforeProcsObj.processes)) {
        [void]$preExistingKeys.Add("$($p.pid)|$($p.creationDate)")
    }

    $currentProcs = Get-ProcessSnapshot
    $preExistingOpencodeStillRunning = New-Object System.Collections.ArrayList
    $newOrphanOpencode = New-Object System.Collections.ArrayList
    $newOrphanCanaryNode = New-Object System.Collections.ArrayList

    foreach ($p in $currentProcs) {
        $key = "$($p.pid)|$($p.creationDate)"
        $isPreExisting = $preExistingKeys.Contains($key)
        $lowerName = $p.name.ToLowerInvariant()
        if ($lowerName -eq "opencode.exe" -or $lowerName -eq "opencode-cli.exe") {
            if ($isPreExisting) {
                [void]$preExistingOpencodeStillRunning.Add($p)
            } else {
                [void]$newOrphanOpencode.Add($p)
            }
        } elseif ($lowerName -eq "node.exe" -and -not $isPreExisting) {
            if ($p.commandLine -like "*$resolvedRunDir*" -or $p.commandLine -like "*poda-p01-canary*") {
                [void]$newOrphanCanaryNode.Add($p)
            }
        }
    }

    # 3. Capsule orphan scan (exact P01 capsule prefix: p01-poda-sess-*)
    $orphanCapsules = New-Object System.Collections.ArrayList
    $capsuleDirsToCheck = @(
        (Join-Path $env:USERPROFILE ".idu\runtime\capsules"),
        $env:TEMP
    )
    foreach ($base in $capsuleDirsToCheck) {
        if (Test-Path $base) {
            $found = Get-ChildItem -Path $base -Directory -Filter "p01-poda-sess-*" -ErrorAction SilentlyContinue
            foreach ($d in $found) {
                if ($d.FullName -ne $resolvedRunDir) {
                    [void]$orphanCapsules.Add($d.FullName)
                }
            }
        }
    }

    # 4. Read experimental telemetry, post-verifications & budget ledger
    $budgetLedgerPath = Join-Path $resolvedRunDir "poda-state\operational\p01-live-canary.live-budget.json"
    $realExpPath = Join-Path $resolvedRunDir "poda-state\experimental\p01-canary-real.jsonl"
    $postVerifPath = Join-Path $resolvedRunDir "poda-state\experimental\p01-canary-verifications.jsonl"
    $budgetLedger = Read-JsonIfExists $budgetLedgerPath
    $realExpCount = 0
    if (Test-Path $realExpPath -PathType Leaf) {
        $realExpCount = @(Get-Content -LiteralPath $realExpPath | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }).Count
    }
    $postVerifCount = 0
    if (Test-Path $postVerifPath -PathType Leaf) {
        $postVerifCount = @(Get-Content -LiteralPath $postVerifPath | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }).Count
    }

    $postflightReport = [PSCustomObject]@{
        schemaVersion                    = 1
        auditedAtUtc                     = (Get-Date).ToUniversalTime().ToString("o")
        runDir                           = $resolvedRunDir
        globalConfigUnchanged            = $globalConfigUnchanged
        globalConfigDiff                 = [PSCustomObject]@{
            filesBeforeCount = $beforeHashesObj.fileCount
            filesAfterCount  = $afterHashesObj.fileCount
            added            = @($addedFiles)
            removed          = @($removedFiles)
            modified         = @($modifiedFiles)
        }
        processDiff                      = [PSCustomObject]@{
            preExistingOpencodeStillRunning = @($preExistingOpencodeStillRunning)
            newOrphanOpencode               = @($newOrphanOpencode)
            newOrphanCanaryNode             = @($newOrphanCanaryNode)
        }
        orphanP01Capsules                = @($orphanCapsules)
        realExperienceRecordsCount       = $realExpCount
        postVerificationRecordsCount     = $postVerifCount
        budgetLedgerPath                 = $budgetLedgerPath
        realExperiencesPath              = $realExpPath
        postVerificationsPath            = $postVerifPath
        hygienePassed                    = (
            $globalConfigUnchanged -and
            $newOrphanOpencode.Count -eq 0 -and
            $newOrphanCanaryNode.Count -eq 0 -and
            $orphanCapsules.Count -eq 0
        )
    }

    Write-JsonNoBom -Path (Join-Path $artifactsDir "postflight-report.json") -Object $postflightReport

    # 5. Consolidate SUMMARY.json under <RunDir>\SUMMARY.json
    $summary = [PSCustomObject]@{
        schemaVersion        = 1
        generatedAtUtc       = (Get-Date).ToUniversalTime().ToString("o")
        runDir               = $resolvedRunDir
        preflight            = Read-JsonIfExists (Join-Path $artifactsDir "preflight-attestation.json")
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
    Write-Output "PREEXISTING_OPENCODE_IGNORED=$($preExistingOpencodeStillRunning.Count)"
    Write-Output "NEW_ORPHAN_OPENCODE=$($newOrphanOpencode.Count)"
    Write-Output "NEW_ORPHAN_CANARY_NODE=$($newOrphanCanaryNode.Count)"
    Write-Output "ORPHAN_P01_CAPSULES=$($orphanCapsules.Count)"
    Write-Output "REAL_EXPERIENCE_RECORDS=$realExpCount"
    Write-Output "POST_VERIFICATION_RECORDS=$postVerifCount"
    Write-Output "SUMMARY_PATH=$summaryPath"

    if ($CleanupCanaryWorkspace) {
        $wsPath = Join-Path $resolvedRunDir "canary-workspace"
        if (Test-Path $wsPath) {
            # Restore write permission on read-only verify.mjs before deleting
            Get-ChildItem -Path $wsPath -File -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
                try { $_.IsReadOnly = $false } catch {}
            }
            Remove-Item -LiteralPath $wsPath -Recurse -Force
            Write-Output "CLEANED_CANARY_WORKSPACE=$wsPath"
        }
    }

    if (-not $postflightReport.hygienePassed) {
        Write-Error "POSTFLIGHT HYGIENE FAILED. Inspect $(Join-Path $artifactsDir 'postflight-report.json')."
        $exitCode = 1
    } else {
        Write-Output ""
        Write-Output "POSTFLIGHT PASSED CLEANLY."
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
