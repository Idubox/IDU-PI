<#
.SYNOPSIS
PODA P03.3 F2-v2 Pilot - Step 1: Execute counterbalanced 3x3 pilot (MAX 9 agent processes, zero auto-retry).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunId,
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-3-runs"),
    [ValidateSet("pilot9", "dry3")][string]$Block = "pilot9",
    [switch]$Live
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$runnerScript = Join-Path $PSScriptRoot "run-p03-3-f2v2.mjs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$logPath = Join-Path $logsDir "01-run-f2v2.log"
$nodeOutLog = Join-Path $logsDir "01-run-f2v2-node.log"

$modeArg = if ($Live) { "--live --auth-token EXPLICIT_LIVE_AUTHORIZED" } else { "--dry-run" }
$maxProcsLabel = if ($Block -eq "dry3") { "3" } else { "9" }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "node"
$psi.Arguments = "`"$runnerScript`" $modeArg --block `"$Block`" --run-id `"$RunId`" --run-dir `"$runDir`""
$psi.WorkingDirectory = $repoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true

Write-Output "=== PODA P03.3 F2-v2 PILOT EXECUTION (BLOCK=$Block, MAX $maxProcsLabel AGENT PROCESSES, NO AUTO-RETRY) ==="
Write-Output "RunId  : $RunId"
Write-Output "Block  : $Block"
Write-Output "Mode   : $(if ($Live) { 'LIVE' } else { 'DRY-RUN' })"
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
