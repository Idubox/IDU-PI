<#
.SYNOPSIS
PODA P03.2 Micropilot - Step 1: Execute 8-process micropilot (Etapa B, zero auto-retry).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$RunId,
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-2-runs"),
    [ValidateSet("micropilot", "f2")][string]$Block = "micropilot",
    [switch]$Live
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$runDir = Join-Path $ResultsRoot $RunId
$logsDir = Join-Path $runDir "logs"
$runnerScript = Join-Path $PSScriptRoot "run-p03-2-micropilot.mjs"
New-Item -ItemType Directory -Force -Path $logsDir | Out-Null

$logPath = Join-Path $logsDir "01-run-micropilot.log"
$nodeOutLog = Join-Path $logsDir "01-run-micropilot-node.log"

$modeArg = if ($Live) { "--live --auth-token EXPLICIT_LIVE_AUTHORIZED" } else { "--dry-run" }
$maxProcsLabel = if ($Block -eq "f2") { "4" } else { "8" }

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = "node"
$psi.Arguments = "`"$runnerScript`" $modeArg --block `"$Block`" --run-id `"$RunId`" --run-dir `"$runDir`""
$psi.WorkingDirectory = $repoRoot
$psi.UseShellExecute = $false
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true

Write-Output "=== PODA P03.2 MICROPILOT EXECUTION (BLOCK=$Block, MAX $maxProcsLabel AGENT PROCESSES, NO AUTO-RETRY) ==="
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
