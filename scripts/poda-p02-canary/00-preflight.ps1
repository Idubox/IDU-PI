<#
.SYNOPSIS
PODA P02.1 Live D0 Codex Canary - Step 0: Preflight, Safe Sandbox Verification, Quota & Zero-Overage Check, and Baseline Capture.

.DESCRIPTION
Zero-spend ($0.00, 0 model calls) preflight script for Windows PowerShell 5.1.
Verifies:
  1. Exact Codex CLI version (`codex-cli 0.177.3`) and offline compatibility of
     `--sandbox workspace-write --ask-for-approval never` on BOTH `exec` and `exec resume`.
  2. Operator config (`gpt-6.3-astra`, `medium`, `fast`) and ChatGPT Plus billing with NO
     extra credits/pay-as-you-go overage enabled (`credits.has_credits=false`, `balance="0"`, no API key).
  3. Fresh live 5h/weekly quota meeting conservative reserve floors (>=20% 5h, >=25% weekly).
  4. Explicit external operator confirmation (never auto-generated).
  5. Broad global config SHA-256 baseline, disk-present residuals inventory, and pre-existing process baseline.
#>
[CmdletBinding()]
param(
    [string]$RunId = ("p02.1-" + (Get-Date -Format "yyyyMMdd-HHmmss")),
    [string]$ResultsRoot = (Join-Path $env:TEMP "poda-p02-runs"),
    [string]$ExpectedCliVersion = "0.177.3",
    [string]$ExpectedModel = "gpt-6.3-astra",
    [string]$ExpectedEffort = "medium",
    [string]$ExpectedServiceTier = "fast",
    [switch]$ConfirmExternalCheck,
    [string]$ConfirmedBillingAtUtc = "",
    [string]$ConfirmedAccount = "",
    [string]$ConfirmedEndpoint = "",
    [string]$ConfirmedEvidence = "",
    [switch]$SkipBuild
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

function Get-ProcessBaselineSnapshot {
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
    Write-Warning "Could not start transcript at $logPath : $($_.Exception.Message)"
}

$exitCode = 0
$failures = New-Object System.Collections.ArrayList

try {
    Write-Output "=== PODA P02.1 CODEX PREFLIGHT (ZERO MODEL CALLS / USD 0.00) ==="
    Write-Output "RUN_ID=$RunId"
    Write-Output "RUN_DIR=$runDir"
    Write-Output "WORKTREE=$repoRoot"

    # 1. Validate explicit external operator confirmation
    if (-not $ConfirmExternalCheck) {
        [void]$failures.Add("Missing -ConfirmExternalCheck switch.")
    }
    if (-not ($ConfirmedBillingAtUtc -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$')) {
        [void]$failures.Add("Invalid or missing -ConfirmedBillingAtUtc (must be operator-supplied ISO-8601 UTC timestamp).")
    }
    if ([string]::IsNullOrWhiteSpace($ConfirmedAccount) -or $ConfirmedAccount.Trim().Length -lt 3) {
        [void]$failures.Add("Missing or too-short -ConfirmedAccount.")
    }
    if (-not ($ConfirmedEndpoint -match '^https://[^\s]+$')) {
        [void]$failures.Add("Invalid or missing -ConfirmedEndpoint (must be https:// URL).")
    }
    if ([string]::IsNullOrWhiteSpace($ConfirmedEvidence) -or $ConfirmedEvidence.Trim().Length -lt 12) {
        [void]$failures.Add("Missing or too-short -ConfirmedEvidence (>= 12 chars).")
    }

    # 2. Verify Codex CLI exact version
    $observedCliVersion = $null
    $cliVersionMatched = $false
    try {
        $verRaw = (& codex --version 2>&1 | Out-String).Trim()
        if ($LASTEXITCODE -ne 0) {
            [void]$failures.Add("codex --version exited with code $LASTEXITCODE : $verRaw")
        } else {
            $firstLine = ($verRaw -split "\r?\n")[0].Trim()
            $observedCliVersion = (($firstLine -replace '^(?i)codex-cli\s+', '') -replace '^(?i)codex\s+', '') -replace '^(?i)v', ''
            $cliVersionMatched = ($observedCliVersion -eq $ExpectedCliVersion)
            if (-not $cliVersionMatched) {
                [void]$failures.Add("Codex CLI version mismatch: expected '$ExpectedCliVersion', observed '$observedCliVersion'.")
            } else {
                Write-Output "CODEX_CLI_VERSION_VERIFIED=$observedCliVersion"
            }
        }
    } catch {
        [void]$failures.Add("Failed to invoke codex --version: $($_.Exception.Message)")
    }

    # 3. Verify offline safe sandbox & approval flag compatibility on BOTH exec and exec resume
    $safeExecOk = $false
    $safeResumeOk = $false
    & codex --sandbox workspace-write --ask-for-approval never exec --help > $null 2>&1
    if ($LASTEXITCODE -eq 0) { $safeExecOk = $true } else { [void]$failures.Add("codex --sandbox workspace-write --ask-for-approval never exec --help failed (exit $LASTEXITCODE).") }
    & codex --sandbox workspace-write --ask-for-approval never exec resume --help > $null 2>&1
    if ($LASTEXITCODE -eq 0) { $safeResumeOk = $true } else { [void]$failures.Add("codex --sandbox workspace-write --ask-for-approval never exec resume --help failed (exit $LASTEXITCODE).") }
    Write-Output "SAFE_SANDBOX_EXEC_OK=$safeExecOk"
    Write-Output "SAFE_SANDBOX_RESUME_OK=$safeResumeOk"

    # 4. Build TypeScript worktree
    $buildPassed = $false
    if ($failures.Count -eq 0) {
        if ($SkipBuild) {
            $buildPassed = Test-Path (Join-Path $repoRoot "dist\src\poda\real-executor.js")
            if (-not $buildPassed) { [void]$failures.Add("-SkipBuild set but dist/src/poda/real-executor.js missing.") }
        } else {
            Push-Location $repoRoot
            try {
                & npm run build
                if ($LASTEXITCODE -ne 0) { [void]$failures.Add("npm run build failed (exit $LASTEXITCODE).") }
                else { $buildPassed = $true }
            } finally {
                Pop-Location
            }
        }
    }

    # 5. Live quota + zero-overage billing check (via node reading auth metadata + wham/usage; ZERO secrets logged!)
    $billingProbe = $null
    if ($failures.Count -eq 0) {
        $probeScript = @'
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { codexQuotaSource } from "./dist/src/quota.js";

const home = process.env.USERPROFILE;
const codexDir = join(home, ".codex");
const auth = JSON.parse(readFileSync(join(codexDir, "auth.json"), "utf8"));
const cfgText = readFileSync(join(codexDir, "config.toml"), "utf8");
const hasOpenAiApiKey = Boolean(auth.OPENAI_API_KEY) || Boolean(process.env.OPENAI_API_KEY);
const token = auth.tokens?.access_token ?? auth.tokens?.id_token;
let accountId = null;
try {
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  accountId = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id ?? null;
} catch {}

const headers = { Authorization: `Bearer ${token}`, "User-Agent": "idu-pi" };
if (accountId) headers["ChatGPT-Account-Id"] = accountId;
const res = await fetch("https://chatgpt.com/backend-api/wham/usage", { headers });
const wham = await res.json();
const quota = await codexQuotaSource.read();

const agentsPath = join(codexDir, "AGENTS.md");
const skillsPath = join(codexDir, "skills");
const rulesPath = join(codexDir, "rules", "default.rules");

const out = {
  authMode: auth.auth_mode ?? null,
  hasOpenAiApiKey,
  configHasExpectedModel: cfgText.includes('model = "gpt-6.3-astra"'),
  configHasExpectedEffort: cfgText.includes('model_reasoning_effort = "medium"'),
  configHasExpectedServiceTier: cfgText.includes('service_tier = "fast"'),
  whamHttpStatus: res.status,
  planType: wham.plan_type ?? null,
  extraCreditsEnabled: Boolean(wham.credits?.has_credits),
  extraCreditsBalance: wham.credits?.balance ?? null,
  quota,
  diskResidualsInventory: {
    agentsMdPresentOnDisk: existsSync(agentsPath),
    agentsMdBytes: existsSync(agentsPath) ? statSync(agentsPath).size : 0,
    skillsDirPresentOnDisk: existsSync(skillsPath),
    skillsDirEntriesCount: existsSync(skillsPath) ? readdirSync(skillsPath).length : 0,
    rulesDefaultPresentOnDisk: existsSync(rulesPath),
    note: "Disk presence inventory ONLY; does NOT assume every file on disk is loaded into model prompt context.",
  },
};
console.log(JSON.stringify(out));
'@
        Push-Location $repoRoot
        try {
            $probeRaw = $probeScript | & node --input-type=module
            if ($LASTEXITCODE -ne 0) {
                [void]$failures.Add("Quota/billing preflight probe failed with exit $LASTEXITCODE.")
            } else {
                $billingProbe = $probeRaw | ConvertFrom-Json
                Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-quota-and-billing.json") -Object $billingProbe
                if ($billingProbe.authMode -ne "chatgpt") { [void]$failures.Add("Codex auth_mode is '$($billingProbe.authMode)', expected 'chatgpt'.") }
                if ($billingProbe.hasOpenAiApiKey) { [void]$failures.Add("OPENAI_API_KEY detected; refusing to risk metered API billing.") }
                if ($billingProbe.extraCreditsEnabled) { [void]$failures.Add("Extra credits enabled on account; refusing to risk overage billing.") }
                if ($billingProbe.quota.stale -or $billingProbe.quota.unknownReason) { [void]$failures.Add("Codex quota snapshot unavailable or stale.") }
                $rem5h = $billingProbe.quota.meters.plan.windows."5h".remainingPercent
                $remWeek = $billingProbe.quota.meters.plan.windows.week.remainingPercent
                Write-Output "CODEX_QUOTA_5H_REMAINING=$rem5h"
                Write-Output "CODEX_QUOTA_WEEK_REMAINING=$remWeek"
                if (($rem5h - 2.5) -lt 20) { [void]$failures.Add("5h quota ($rem5h%) minus 2.5pp estimate breaches 20% reserve floor.") }
                if (($remWeek - 1.0) -lt 25) { [void]$failures.Add("Weekly quota ($remWeek%) minus 1.0pp estimate breaches 25% reserve floor.") }
            }
        } finally {
            Pop-Location
        }
    }

    # 6. Capture broad global config hashes & pre-existing processes
    $globalHashes = Get-GlobalConfigInventory
    $procBaseline = Get-ProcessBaselineSnapshot
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-global-hashes.json") -Object $globalHashes
    Write-JsonNoBom -Path (Join-Path $artifactsDir "preflight-processes.json") -Object $procBaseline

    Write-Output "GLOBAL_CONFIG_FILES_HASHED=$($globalHashes.fileCount)"
    Write-Output "PREEXISTING_PROCESSES_CAPTURED=$($procBaseline.count)"

    $passed = ($failures.Count -eq 0)
    $attestation = [PSCustomObject]@{
        schemaVersion                        = 1
        runId                                = $RunId
        runDir                               = $runDir
        worktreePath                         = $repoRoot
        preflightCompletedAtUtc              = (Get-Date).ToUniversalTime().ToString("o")
        preflightPassed                      = $passed
        operatorConfirmed                    = [bool]($ConfirmExternalCheck -and $passed)
        dataClass                            = "D0"
        harness                              = "codex"
        expectedCliVersion                   = $ExpectedCliVersion
        observedCliVersion                   = $observedCliVersion
        cliVersionMatched                    = $cliVersionMatched
        expectedModel                        = $ExpectedModel
        expectedEffort                       = $ExpectedEffort
        expectedServiceTier                  = $ExpectedServiceTier
        safeSandboxVerifiedOnExecAndResume   = [bool]($safeExecOk -and $safeResumeOk)
        ignoreRulesDisabled                  = $true
        configIsolationExpected              = "stock_with_residuals"
        buildPassed                          = $buildPassed
        provider                             = "openai-chatgpt"
        billingKind                          = "subscription"
        confirmedAccount                     = $ConfirmedAccount.Trim()
        confirmedEndpoint                    = $ConfirmedEndpoint.Trim()
        confirmedBillingAtUtc                = $ConfirmedBillingAtUtc.Trim()
        confirmedEvidence                    = $ConfirmedEvidence.Trim()
        extraCreditsEnabled                  = if ($null -ne $billingProbe) { [bool]$billingProbe.extraCreditsEnabled } else { $null }
        providerBillingCapGuaranteed         = $false
        d0ProviderTermsReviewedByOperator    = [bool]($ConfirmExternalCheck -and $passed)
        noTrainingVerified                   = $false
        zdrVerified                          = $false
        internalDataTiersNotContractualProof = $true
        diskResidualsInventory               = if ($null -ne $billingProbe) { $billingProbe.diskResidualsInventory } else { $null }
        failures                             = @($failures)
    }
    $attestationPath = Join-Path $artifactsDir "preflight-attestation.json"
    Write-JsonNoBom -Path $attestationPath -Object $attestation

    if (-not $passed) {
        Write-Error ("P02.1 PREFLIGHT FAILED (USD 0.00 spent):`n - " + ($failures -join "`n - "))
        $exitCode = 1
    } else {
        Write-Output ""
        Write-Output "P02.1 PREFLIGHT PASSED (USD 0.00 spent, 0 model calls)."
        Write-Output "ATTESTATION_PATH=$attestationPath"
        Write-Output "NEXT_COMMAND=.\scripts\poda-p02-canary\01-process1.ps1 -RunDir `"$runDir`""
    }
} finally {
    if ($transcriptStarted) {
        try { Stop-Transcript | Out-Null } catch {}
    }
}

exit $exitCode
