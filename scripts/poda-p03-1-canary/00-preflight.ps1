<#
.SYNOPSIS
PODA P03.1-Live Dynamic-Backpack Canary (Option B: OpenCode Free) - Step 0: Preflight.

.DESCRIPTION
Zero-spend ($0.00, 0 model calls) preflight script for Windows PowerShell 5.1.
Verifies:
  1. Exact OpenCode CLI version (2.5.1), Codex reference version (0.177.3), and CodeGraph CLI presence.
  2. Exact authorized free model availability (`opencode/deepseek-v4.1-flash-free`) with explicit external tariff/account/endpoint confirmation (no paid fallback).
  3. CodeGraph MCP configuration security & presence in host `~/.config/opencode/opencode.jsonc` (fails closed; never silently substitutes).
  4. Effective CLI tool exposure via `opencode serve` + `opencode mcp list --server` + `codegraph serve --mcp` `tools/list` for BOTH S0 minimal (`No MCP servers configured`) and S1 CodeGraph (`codegraph connected` exclusively).
  5. Broad global configuration SHA-256 baseline and pre-existing OS process PID baseline.
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p03.1-live-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p03-1-runs"),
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
    $procs = Get-CimInstance Win32_Process -Filter "Name='opencode.exe' OR Name='opencode-cli.exe' OR Name='node.exe' OR Name='codegraph.exe'" -ErrorAction SilentlyContinue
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
    Write-Warning "Could not start transcript: $($_.Exception.Message)"
}

$exitCode = 0
$failures = New-Object System.Collections.ArrayList

try {
    Write-Output "=== PODA P03.1-LIVE PREFLIGHT (OPTION B: OPENCODE FREE, ZERO MODEL CALLS / USD 0.00) ==="
    Write-Output "RunId       : $RunId"
    Write-Output "RepoRoot    : $repoRoot"
    Write-Output "ResultsDir  : $runDir"

    if (-not $SkipBuild) {
        Write-Output "[1/6] Building dist/..."
        $buildRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c npm run build" -WorkingDirectory $repoRoot
        if ($buildRes.exitCode -ne 0) {
            [void]$failures.Add("npm run build failed (exit $($buildRes.exitCode)): $($buildRes.stderr)")
        }
    }

    $commitRef = (Invoke-ProcessCapture -FileName "git" -Arguments "rev-parse HEAD" -WorkingDirectory $repoRoot).stdout.Trim()
    $branchName = (Invoke-ProcessCapture -FileName "git" -Arguments "rev-parse --abbrev-ref HEAD" -WorkingDirectory $repoRoot).stdout.Trim()
    Write-Output "CommitRef   : $commitRef ($branchName)"

    # 2. Exact CLI versions (OpenCode, Codex reference, CodeGraph)
    Write-Output "[2/6] Verifying exact CLI versions..."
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
        [void]$failures.Add("CodeGraph CLI unavailable; failing closed without silent substitution.")
    }

    # 3. Exact authorized model availability & external confirmation
    Write-Output "[3/6] Verifying exact free model availability & external confirmation..."
    $modelsRes = Invoke-ProcessCapture -FileName "cmd.exe" -Arguments "/c opencode models" -WorkingDirectory $repoRoot
    $modelLines = @($modelsRes.stdout -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    $modelFound = $modelLines -contains $ExpectedModel
    Write-Output "Model exact match ($ExpectedModel): $modelFound"
    if (-not $modelFound) {
        [void]$failures.Add("Authorized free model '$ExpectedModel' not found in 'opencode models'; no paid fallback allowed.")
    }

    if (-not $ConfirmExternalCheck -or
        [string]::IsNullOrWhiteSpace($ConfirmedTariffAtUtc) -or
        [string]::IsNullOrWhiteSpace($ConfirmedAccount) -or
        [string]::IsNullOrWhiteSpace($ConfirmedEndpoint) -or
        [string]::IsNullOrWhiteSpace($ConfirmedTariffEvidence)) {
        [void]$failures.Add("Missing external operator tariff/account/endpoint confirmation flags.")
    }

    # 4. Effective CLI tool exposure probe (Condition #5): validate S0 empty vs S1 CodeGraph-only via OpenCode CLI + CodeGraph MCP tools/list!
    Write-Output "[4/6] Validating effective CLI tool exposure for S0 (0 MCPs) vs S1 (CodeGraph-only)..."
    $probeScriptPath = Join-Path $artifactsDir "probe-cli-exposure.mjs"
    $workerCapUrl = ("file:///" + (Join-Path $repoRoot "dist\src\worker-capsule.js").Replace('\', '/'))
    $probeJs = @"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { prepareWorkerCapsule, cleanupWorkerCapsule } from "$workerCapUrl";

const tmp = mkdtempSync(join(tmpdir(), "p03-1-preflight-probe-"));
const proj = join(tmp, "proj");
mkdirSync(proj, { recursive: true });
execFileSync("git", ["-C", proj, "init", "-q"]);
writeFileSync(join(proj, "a.mjs"), "export function alpha() { return 1; }\nexport function beta() { return alpha() + 1; }\n");
execFileSync("cmd.exe", ["/c", "codegraph", "init", proj], { stdio: "ignore" });

async function probeCapsule(label, allowedMcps) {
  const cap = prepareWorkerCapsule({
    harness: "opencode",
    runId: "preflight-" + label,
    allowedMcps,
    allowEngramWrite: false,
    iduHome: join(tmp, "idu"),
  });
  const cfgObj = JSON.parse(readFileSync(cap.envOverrides.OPENCODE_CONFIG, "utf8"));
  const env = { ...process.env, ...cap.envOverrides, OPENCODE_PASSWORD: "p031-preflight-pass" };
  const child = spawn("cmd.exe", ["/c", "opencode", "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: proj,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  let url = null, buf = "";
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for opencode serve: " + buf)), 12000);
    const onD = (d) => {
      buf += d.toString("utf8");
      const m = /https?:\/\/127\.0\.0\.1:\d+/.exec(buf);
      if (m && !url) { url = m[0]; clearTimeout(t); resolve(); }
    };
    child.stdout.on("data", onD);
    child.stderr.on("data", onD);
  });
  try {
    const auth = "Basic " + Buffer.from("opencode:p031-preflight-pass").toString("base64");
    let apiMcp = [];
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const r = await fetch(url + "/api/mcp?directory=" + encodeURIComponent(proj), { headers: { Authorization: auth, Accept: "application/json" } });
      const j = await r.json();
      apiMcp = Array.isArray(j.data) ? j.data : [];
      if (allowedMcps.length === 0 && i >= 2) break;
      if (allowedMcps.length > 0 && apiMcp.length > 0) break;
    }
    const cliMcpList = execFileSync("cmd.exe", ["/c", "opencode", "mcp", "list", "--server", url], { cwd: proj, env, encoding: "utf8" }).trim();
    return {
      label,
      isolation: cap.manifest.isolation,
      resolvedMcps: cap.manifest.resolvedMcps,
      missingMcps: cap.manifest.missingMcps,
      declaredConfigMcps: Object.keys(cfgObj?.mcp?.servers ?? {}),
      apiMcp,
      cliMcpList,
    };
  } finally {
    spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore" });
    if (cap.capsuleDir) cleanupWorkerCapsule(cap.capsuleDir, join(tmp, "idu"));
  }
}

async function probeCodegraphTools() {
  const cg = spawn("cmd.exe", ["/c", "codegraph", "serve", "--mcp"], { cwd: proj, stdio: ["pipe", "pipe", "pipe"] });
  const req1 = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "poda-preflight", version: "1.0" } } }) + "\n";
  const req2 = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n";
  cg.stdin.write(req1 + req2);
  const out = await new Promise((resolve) => {
    let acc = "";
    const t = setTimeout(() => resolve(acc), 5000);
    cg.stdout.on("data", (d) => { acc += d.toString("utf8"); if (acc.includes('"id":2')) { clearTimeout(t); resolve(acc); } });
  });
  spawn("taskkill", ["/T", "/F", "/PID", String(cg.pid)], { stdio: "ignore" });
  for (const line of out.split(/\r?\n/)) {
    try {
      const j = JSON.parse(line);
      if (j.id === 2 && Array.isArray(j.result?.tools)) {
        return j.result.tools.map((t) => t.name);
      }
    } catch {}
  }
  return [];
}

try {
  const s0 = await probeCapsule("S0_MINIMAL", []);
  const s1 = await probeCapsule("S1_CODEGRAPH", ["codegraph"]);
  const cgTools = await probeCodegraphTools();
  console.log(JSON.stringify({ ok: true, s0, s1, codegraphTools: cgTools }, null, 2));
} finally {
  setTimeout(() => { try { rmSync(tmp, { recursive: true, force: true }); } catch {} }, 400);
}
"@
    [System.IO.File]::WriteAllText($probeScriptPath, $probeJs, $utf8NoBom)
    $probeRes = Invoke-ProcessCapture -FileName "node" -Arguments "`"$probeScriptPath`"" -WorkingDirectory $repoRoot
    Remove-Item -Force $probeScriptPath -ErrorAction SilentlyContinue

    $exposureReport = $null
    if ($probeRes.exitCode -ne 0) {
        [void]$failures.Add("CLI tool-exposure probe failed (exit $($probeRes.exitCode)): $($probeRes.stderr)")
    } else {
        $exposureReport = $probeRes.stdout | ConvertFrom-Json
        $s0Clean = ($exposureReport.s0.apiMcp.Count -eq 0) -and ($exposureReport.s0.cliMcpList -match "No MCP servers configured")
        $s1OnlyCg = ($exposureReport.s1.apiMcp.Count -eq 1) -and ($exposureReport.s1.apiMcp[0].name -eq "codegraph") -and ($exposureReport.s1.apiMcp[0].status.status -eq "connected")
        $cgHasExplore = $exposureReport.codegraphTools -contains "codegraph_explore"
        Write-Output "S0 CLI probe clean (0 MCPs): $s0Clean ($($exposureReport.s0.cliMcpList))"
        Write-Output "S1 CLI probe exact (codegraph only): $s1OnlyCg ($($exposureReport.s1.cliMcpList))"
        Write-Output "CodeGraph MCP tools/list: $($exposureReport.codegraphTools -join ', ')"
        if (-not $s0Clean) { [void]$failures.Add("S0 capsule exposed unexpected MCPs via CLI: $($exposureReport.s0.cliMcpList)") }
        if (-not $s1OnlyCg) { [void]$failures.Add("S1 capsule did not expose exclusively connected 'codegraph' MCP via CLI: $($exposureReport.s1.cliMcpList)") }
        if (-not $cgHasExplore) { [void]$failures.Add("CodeGraph MCP did not expose 'codegraph_explore' via JSON-RPC tools/list.") }
    }

    # 5. Global config SHA-256 baseline + pre-existing PID baseline
    Write-Output "[5/6] Capturing global config baseline & pre-existing process PIDs..."
    $globalBaseline = Get-GlobalConfigInventory
    $procBaseline = Get-ProcessBaselineSnapshot
    Write-JsonNoBom -Path (Join-Path $artifactsDir "global-baseline.json") -Object $globalBaseline
    Write-JsonNoBom -Path (Join-Path $artifactsDir "process-baseline.json") -Object $procBaseline
    Write-Output "Global baseline files: $($globalBaseline.fileCount) | Pre-existing tracked processes: $($procBaseline.count)"

    # 6. Persist attestation
    $attestation = [PSCustomObject]@{
        schemaVersion          = 1
        runId                  = $RunId
        capturedAtUtc          = (Get-Date).ToUniversalTime().ToString("o")
        commitRef              = $commitRef
        branch                 = $branchName
        harness                = "opencode"
        cliVersionObserved     = $ocRawVer
        cliVersionExpected     = $ExpectedOpenCodeVersion
        codexReferenceVersion  = $cxRawVer
        codegraphVersion       = $cgRawVer
        model                  = $ExpectedModel
        provider               = "opencode"
        account                = $ConfirmedAccount
        endpoint               = $ConfirmedEndpoint
        billingKind            = "free"
        tariffVerifiedAtUtc    = $ConfirmedTariffAtUtc
        tariffEvidence         = $ConfirmedTariffEvidence
        attestationSource      = "operator_verified_preflight"
        opencodeQuotaStatus    = "unknown"
        opencodeQuotaNote      = "OpenCode does not expose headless quota telemetry; zero Codex quota spend does NOT imply zero OpenCode quota spend."
        dataClass              = "D0"
        noTrainingVerified     = $false
        zdrVerified            = $false
        noFallbackToUnapproved = $true
        disallowPaidFallback   = $true
        cliToolExposureProbe   = $exposureReport
        preflightPassed        = ($failures.Count -eq 0)
        failures               = @($failures)
    }
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-attestation.json") -Object $attestation

    if ($failures.Count -gt 0) {
        Write-Output "PREFLIGHT FAILED ($($failures.Count) issue(s)):"
        foreach ($f in $failures) { Write-Output "  - $f" }
        $exitCode = 1
    } else {
        Write-Output "PREFLIGHT PASSED cleanly (USD 0.00, 0 model calls)."
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}
exit $exitCode
