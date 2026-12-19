<#
.SYNOPSIS
PODA P03.2 Micropilot (Option 1: OpenCode v2.5.1 + deepseek-v4.1-flash-free) - Step 0: Preflight.

.DESCRIPTION
Zero-spend ($0.00, 0 model inferences) preflight for Windows PowerShell 5.1.
Verifies:
  1. Exact OpenCode CLI (2.5.1), Codex reference (0.177.3), and CodeGraph CLI availability.
  2. Exact authorized free model availability (`opencode/deepseek-v4.1-flash-free`) + external tariff/account/endpoint confirmation.
  3. OpenCode `sanitized-home` effective CLI tool exposure via `opencode serve` `/mcp`:
     - Arm B (S0): 0 MCP servers connected
     - Arm C/D-L0 F2 (S1[codegraph]): ONLY `codegraph` connected
     - Arm A (trad_habitual sanitized): ONLY `codegraph`, `docs-helper`, `memory-view` connected (0 host private MCPs/credentials!)
  4. Broad global configuration SHA-256 baseline + OS process PID baseline.
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p03.2-pilot-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-2-runs"),
    [string]$ExpectedOpenCodeVersion = "2.5.1",
    [string]$ExpectedCodexVersion = "0.177.3",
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
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)]$Object)
    $parent = Split-Path -Parent $Path
    if (-not (Test-Path $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    $json = $Object | ConvertTo-Json -Depth 14
    [System.IO.File]::WriteAllText($Path, $json + "`n", $utf8NoBom)
}

function Invoke-ProcessCapture {
    param(
        [Parameter(Mandatory = $true)][string]$FileName,
        [Parameter(Mandatory = $true)][string]$Arguments,
        [string]$WorkingDirectory = (Get-Location).Path
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FileName
    $psi.Arguments = $Arguments
    $psi.WorkingDirectory = $WorkingDirectory
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    $stdoutTask = $p.StandardOutput.ReadToEndAsync()
    $stderrTask = $p.StandardError.ReadToEndAsync()
    $p.WaitForExit()
    return [PSCustomObject]@{
        exitCode = [int]$p.ExitCode
        stdout   = $stdoutTask.Result
        stderr   = $stderrTask.Result
    }
}

function Get-GlobalConfigInventory {
    $items = New-Object System.Collections.ArrayList
    $seen = New-Object System.Collections.Generic.HashSet[string]([System.StringComparer]::OrdinalIgnoreCase)
    $excludedDirs = @("node_modules", "cache", "logs", ".git", "tmp")

    $opencodeConfigRoot = Join-Path $env:USERPROFILE ".config\opencode"
    if (Test-Path $opencodeConfigRoot) {
        $files = @(Get-ChildItem -Path $opencodeConfigRoot -File -Recurse -ErrorAction SilentlyContinue)
        foreach ($f in $files) {
            if ($null -eq $f) { continue }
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
        fileCount          = @($items).Count
        files              = @($items | Sort-Object path)
    }
}

function Get-ProcessBaselineSnapshot {
    $procs = @(Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='node.exe' OR Name='codegraph.exe'" -ErrorAction SilentlyContinue)
    $list = New-Object System.Collections.ArrayList
    foreach ($p in $procs) {
        if ($null -eq $p) { continue }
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
    return [PSCustomObject]@{
        capturedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
        count         = @($list).Count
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
    Write-Warning "Could not start transcript: $($_.Exception.Message)"
}

$exitCode = 0
$failures = New-Object System.Collections.ArrayList

try {
    Write-Output "=== PODA P03.2 MICROPILOT PREFLIGHT (OPENCODE v2.5.1 + DEEPSEEK FREE, USD 0.00) ==="
    Write-Output "RunId       : $RunId"
    Write-Output "RepoRoot    : $repoRoot"
    Write-Output "ResultsDir  : $runDir"

    if (-not $SkipBuild) {
        Write-Output "[1/5] Building dist/..."
        $buildRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c npm run build" -WorkingDirectory $repoRoot
        if ($buildRes.exitCode -ne 0) {
            [void]$failures.Add("npm run build failed (exit $($buildRes.exitCode)): $($buildRes.stderr)")
        }
    }

    $commitRef = (Invoke-ProcessCapture -FileName "git" -Arguments "rev-parse HEAD" -WorkingDirectory $repoRoot).stdout.Trim()
    $branchName = (Invoke-ProcessCapture -FileName "git" -Arguments "rev-parse --abbrev-ref HEAD" -WorkingDirectory $repoRoot).stdout.Trim()
    Write-Output "CommitRef   : $commitRef ($branchName)"

    Write-Output "[2/5] Verifying CLI versions (OpenCode, Codex ref, CodeGraph)..."
    $ocVerRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c opencode --version" -WorkingDirectory $repoRoot
    $ocRawVer = $ocVerRes.stdout.Trim()
    $ocMatched = ($ocVerRes.exitCode -eq 0) -and ($ocRawVer -match ([regex]::Escape($ExpectedOpenCodeVersion)))
    Write-Output "OpenCode CLI: $ocRawVer (expected $ExpectedOpenCodeVersion, match=$ocMatched)"
    if (-not $ocMatched) {
        [void]$failures.Add("OpenCode CLI version mismatch: got '$ocRawVer', expected '$ExpectedOpenCodeVersion'.")
    }

    $cxVerRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c codex --version" -WorkingDirectory $repoRoot
    $cxRawVer = $cxVerRes.stdout.Trim()
    Write-Output "Codex CLI   : $cxRawVer (reference expected $ExpectedCodexVersion)"

    $cgVerRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c codegraph --version" -WorkingDirectory $repoRoot
    $cgRawVer = $cgVerRes.stdout.Trim()
    Write-Output "CodeGraph   : $cgRawVer (exit=$($cgVerRes.exitCode))"
    if ($cgVerRes.exitCode -ne 0 -or -not $cgRawVer) {
        [void]$failures.Add("CodeGraph CLI unavailable; failing closed.")
    }

    Write-Output "[3/5] Verifying exact free model availability & external confirmation..."
    $modelsRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c opencode models" -WorkingDirectory $repoRoot
    $modelLines = @($modelsRes.stdout -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $modelFound = $modelLines -contains $ExpectedModel
    Write-Output "Model exact match ($ExpectedModel): $modelFound"
    if (-not $modelFound) {
        [void]$failures.Add("Authorized free model '$ExpectedModel' not found in 'opencode models'; paid fallback prohibited.")
    }

    if (-not $ConfirmExternalCheck -or
        [string]::IsNullOrWhiteSpace($ConfirmedTariffAtUtc) -or
        [string]::IsNullOrWhiteSpace($ConfirmedAccount) -or
        [string]::IsNullOrWhiteSpace($ConfirmedEndpoint) -or
        [string]::IsNullOrWhiteSpace($ConfirmedTariffEvidence)) {
        [void]$failures.Add("Missing external operator tariff/account/endpoint confirmation flags.")
    }

    Write-Output "[4/5] Probing effective CLI MCP exposure for Arm B (S0), Arm C/D-L0 (S1[codegraph]), and Arm A (sanitized habitual)..."
    $probeScriptPath = Join-Path $artifactsDir "probe-p03-2-exposure.mjs"
    $workerCapUrl = ("file:///" + (Join-Path $repoRoot "dist\src\worker-capsule.js").Replace('\', '/'))
    $corpusUrl = ("file:///" + (Join-Path $PSScriptRoot "corpus-and-verifiers.mjs").Replace('\', '/'))
    $probeJs = @"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { prepareWorkerCapsule, cleanupWorkerCapsule } from "$workerCapUrl";
import { buildFrozenP032Workspace, buildSanitizedHomeDir } from "$corpusUrl";

const tmp = mkdtempSync(join(tmpdir(), "p03-2-preflight-probe-"));
const ws = join(tmp, "ws");
buildFrozenP032Workspace(ws, "F2", { initCodeGraph: true });

async function probeArm(label, allowedMcps, includeArmAHabitual) {
  const sanHome = join(tmp, "home-" + label);
  buildSanitizedHomeDir(sanHome, ws, includeArmAHabitual);
  const cap = prepareWorkerCapsule({
    harness: "opencode",
    runId: "preflight-" + label,
    allowedMcps,
    allowEngramWrite: false,
    homeDir: sanHome,
    iduHome: join(tmp, "idu"),
  });
  const env = { ...process.env, ...cap.envOverrides, OPENCODE_PASSWORD: "p032-preflight-pass" };
  const child = spawn("cmd.exe", ["/c", "opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: ws,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let url = null, buf = "";
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for opencode serve: " + buf)), 15000);
    const onD = (d) => {
      buf += d.toString("utf8");
      const m = /https?:\/\/127\.0\.0\.1:\d+/.exec(buf);
      if (m && !url) { url = m[0]; clearTimeout(t); resolve(); }
    };
    child.stdout.on("data", onD);
    child.stderr.on("data", onD);
    child.on("exit", (c) => { if (!url) { clearTimeout(t); reject(new Error("opencode serve exited " + c + ": " + buf)); } });
  });
  try {
    const auth = "Basic " + Buffer.from("opencode:p032-preflight-pass").toString("base64");
    let apiMcp = [];
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const r = await fetch(url + "/api/mcp?directory=" + encodeURIComponent(ws), {
        headers: { Authorization: auth, Accept: "application/json" },
      });
      const j = await r.json();
      apiMcp = Array.isArray(j.data) ? j.data : [];
      if (allowedMcps.length === 0 && i >= 2) break;
      if (allowedMcps.length > 0 && apiMcp.length >= allowedMcps.length && apiMcp.every((m) => (typeof m.status === "string" ? m.status : m.status?.status) === "connected")) break;
    }
    const cliMcpList = execFileSync("cmd.exe", ["/c", "opencode", "mcp", "list", "--server", url], {
      cwd: ws,
      env,
      encoding: "utf8",
    }).trim();
    return {
      resolvedMcps: cap.manifest.resolvedMcps,
      apiMcp,
      cliMcpList,
      envIsolatedHome: cap.envOverrides.XDG_DATA_HOME === join(sanHome, ".local", "share"),
    };
  } finally {
    try { spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
    if (cap.capsuleDir) cleanupWorkerCapsule(cap.capsuleDir, join(tmp, "idu"));
  }
}

try {
  const armB = await probeArm("B", [], false);
  const armC = await probeArm("C", ["codegraph"], false);
  const armA = await probeArm("A", ["codegraph", "docs-helper", "memory-view"], true);
  console.log(JSON.stringify({ armB, armC, armA }, null, 2));
} finally {
  try { rmSync(tmp, { recursive: true, force: true }); } catch {}
}
"@
    [System.IO.File]::WriteAllText($probeScriptPath, $probeJs + "`n", $utf8NoBom)
    $probeRes = Invoke-ProcessCapture -FileName "node" -Arguments "`"$probeScriptPath`"" -WorkingDirectory $repoRoot
    $exposureProbe = $null
    if ($probeRes.exitCode -ne 0) {
        [void]$failures.Add("CLI exposure probe failed (exit $($probeRes.exitCode)): $($probeRes.stderr) $($probeRes.stdout)")
    } else {
        try {
            $exposureProbe = $probeRes.stdout.Trim() | ConvertFrom-Json
            $bKeys = @($exposureProbe.armB.apiMcp | Where-Object { $null -ne $_ } | ForEach-Object { $_.name })
            $cMap = @{}
            foreach ($m in @($exposureProbe.armC.apiMcp)) {
                if ($null -ne $m) {
                    $st = if ($m.status -is [string]) { $m.status } else { $m.status.status }
                    $cMap[$m.name] = $st
                }
            }
            $aMap = @{}
            foreach ($m in @($exposureProbe.armA.apiMcp)) {
                if ($null -ne $m) {
                    $st = if ($m.status -is [string]) { $m.status } else { $m.status.status }
                    $aMap[$m.name] = $st
                }
            }
            if (@($bKeys).Count -ne 0 -or ($exposureProbe.armB.cliMcpList -notmatch "No MCP servers configured")) {
                [void]$failures.Add("Arm B S0 exposed unexpected MCPs: keys=$($bKeys -join ',') cli=$($exposureProbe.armB.cliMcpList)")
            }
            if (@($cMap.Keys).Count -ne 1 -or $cMap["codegraph"] -ne "connected") {
                [void]$failures.Add("Arm C/D-L0 S1[codegraph] did not connect exclusively: keys=$($cMap.Keys -join ',')")
            }
            foreach ($reqArmA in @("codegraph", "docs-helper", "memory-view")) {
                if (-not $aMap.ContainsKey($reqArmA) -or $aMap[$reqArmA] -ne "connected") {
                    [void]$failures.Add("Arm A sanitized MCP '$reqArmA' not connected via OpenCode CLI (status=$($aMap[$reqArmA])).")
                }
            }
            if (@($aMap.Keys).Count -ne 3) {
                [void]$failures.Add("Arm A expected exactly 3 sanitized MCPs, got $(@($aMap.Keys) -join ',')")
            }
            if (-not $exposureProbe.armA.envIsolatedHome) {
                [void]$failures.Add("Arm A XDG_DATA_HOME not isolated inside sanitized-home.")
            }
            Write-Output "Exposure verified -> ArmB=$(@($bKeys).Count) MCPs | ArmC=$(@($cMap.Keys) -join ',') | ArmA=$(@($aMap.Keys) -join ',')"
        } catch {
            [void]$failures.Add("Failed parsing exposure probe JSON: $($_.Exception.Message)")
        }
    }

    Write-Output "[5/5] Capturing global config SHA-256 baseline and OS process baseline..."
    $globalBaseline = Get-GlobalConfigInventory
    $procBaseline = Get-ProcessBaselineSnapshot
    Write-JsonNoBom -Path (Join-Path $artifactsDir "global-baseline.json") -Object $globalBaseline
    Write-JsonNoBom -Path (Join-Path $artifactsDir "process-baseline.json") -Object $procBaseline

    $preflightPassed = (@($failures).Count -eq 0)
    $attestation = [PSCustomObject]@{
        schemaVersion           = 1
        runId                   = $RunId
        commitRef               = $commitRef
        branch                  = $branchName
        harness                 = "opencode"
        cliVersionExpected      = $ExpectedOpenCodeVersion
        cliVersionObserved      = $ocRawVer
        codexCliVersionRef      = $cxRawVer
        codegraphVersion        = $cgRawVer
        model                   = $ExpectedModel
        provider                = "opencode"
        account                 = $ConfirmedAccount
        endpoint                = $ConfirmedEndpoint
        tariffVerifiedAtUtc     = $ConfirmedTariffAtUtc
        tariffEvidence          = $ConfirmedTariffEvidence
        billingKind             = "free"
        opencodeQuotaStatus     = "unknown"
        codexQuotaTouched       = $false
        exposureProbe           = $exposureProbe
        failures                = @($failures)
        preflightPassed         = $preflightPassed
    }
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-attestation.json") -Object $attestation

    Write-Output "=== PREFLIGHT RESULT: $(if ($preflightPassed) { 'PASS' } else { 'FAIL' }) ==="
    if (-not $preflightPassed) {
        foreach ($f in $failures) { Write-Output "FAIL: $f" }
        $exitCode = 1
    }
} finally {
    if ($transcriptStarted) { try { Stop-Transcript | Out-Null } catch {} }
}
exit $exitCode
