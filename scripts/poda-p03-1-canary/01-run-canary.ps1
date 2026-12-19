<#
.SYNOPSIS
PODA P03.1-Live Dynamic-Backpack Canary (Option B: OpenCode Free) - Step 1: Execute single authorized live run.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunId,
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-1-runs")
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$runnerScript = Join-Path $PSScriptRoot "run-p03-1-canary.mjs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$logPath = Join-Path $logsDir "01-run-canary.log"
$nodeOutLog = Join-Path $logsDir "01-run-canary-node.log"

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "node"
$psi.Arguments = "`"$runnerScript`" --run-dir `"$runDir`""
$psi.WorkingDirectory = $repoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true

Write-Output "=== PODA P03.1-LIVE EXECUTION (SINGLE RUN, ZERO AUTO-RETRY) ==="
Write-Output "RunId  : $RunId"
Write-Output "RunDir : $runDir"

$p = [System.Diagnostics.Process]::Start($psi)
$stdoutTask = $p.StandardOutput.ReadToEndAsync()
$stderrTask = $p.StandardError.ReadToEndAsync()
$p.WaitForExit()
$stdout = $stdoutTask.Result
$stderr = $stderrTask.Result
$code = [int]$p.ExitCode

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$combined = "=== STDOUT ===`n$stdout`n=== STDERR ===`n$stderr`n=== EXIT CODE: $code ===`n"
[System.IO.File]::WriteAllText($nodeOutLog, $combined, $utf8NoBom)
[System.IO.File]::WriteAllText($logPath, $combined, $utf8NoBom)

Write-Output $stdout
if ($stderr) { Write-Output "STDERR: $stderr" }
Write-Output "Runner exit code: $code"
exit $code
