<#
.SYNOPSIS
Launch PODA P05.2 Interactive Pi v1.10.0 Cockpit (strictly isolated, $0.00 dry-run default).

.DESCRIPTION
Opens the Pi interactive terminal UI as PODA's cockpit host WITHOUT touching `~/.pi/agent`
or passing any generative provider API keys to Pi. Every natural-language prompt and slash
command (`/poda-status`, `/poda-backpack`, `/poda-economics`, `/poda-budget`, `/poda-details`,
`/poda-history`, `/poda-resume`, `/poda-cancel`, `/poda-audit`, `/poda-help`) routes through
`PodaController`, verifying zero native Pi model calls on exit.
#>
[CmdletBinding()]
param(
    [string]$ConversationId = "poda-pi-cockpit",
    [string]$Workspace = (Get-Location).Path,
    [string]$StateDir = (Join-Path $env:TEMP "poda-pi-cockpit-state"),
    [ValidateSet("dry_run", "simulated_stub")][string]$ExecutorMode = "dry_run",
    [switch]$PrintCommandOnly,
    [switch]$SkipBuild
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Push-Location $repoRoot
try {
    if (-not $SkipBuild) {
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "Build failed with exit code $LASTEXITCODE" }
    }

    $cliArgs = @(
        "dist/src/cli.js",
        "poda",
        "cockpit",
        "--conversation", $ConversationId,
        "--workspace", $Workspace,
        "--state-dir", $StateDir,
        "--executor-mode", $ExecutorMode
    )
    if ($PrintCommandOnly) {
        $cliArgs += "--print-command"
    }

    & node @cliArgs
    if ($LASTEXITCODE -ne 0) { throw "Cockpit launcher exited with code $LASTEXITCODE" }
} finally {
    Pop-Location
}
