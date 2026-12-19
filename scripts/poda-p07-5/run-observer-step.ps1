# PODA observer - one small mission, run by the operator.
#
#   (no switch)   prepares the mission and shows its budget. Nothing is authorized.
#   -Rehearse     also builds the authorization with a fictitious credential and a
#                 fictitious quota, checks it and stops before the mission.
#   -Launch       REAL: asks for the budget approval and the credential, then runs once.
#
# It never retries, applies or merges. The credential is typed, stays in memory and
# is never printed or written.
[CmdletBinding()]
param(
	[Parameter(Mandatory = $true)][string]$ApprovedRevision,
	[Parameter(Mandatory = $true)][string]$OperatorId,
	[Parameter(Mandatory = $true)][string]$AuthorizationReference,
	[Parameter(Mandatory = $true)][string]$RunId,
	[Parameter(Mandatory = $true)][string]$Checkpoint,
	[Parameter(Mandatory = $true)][string]$CheckpointSha256,
	[Parameter(Mandatory = $true)][string]$Ledger,
	[Parameter(Mandatory = $true)][string]$Output,
	[int]$CapGross = 904040,
	[int]$CapNew = 283592,
	# Limits of this mission. They never raise the two caps of the project above.
	[ValidateRange(1, 7)][int]$UnitsPerMission = 2,
	[ValidateRange(1, 200000)][int]$MaxGross = 200000,
	[ValidateRange(1, 60000)][int]$MaxNew = 60000,
	[string]$FailedMissionDir = "",
	[string]$Diagnosis = "",
	[string]$PlanChange = "",
	[string]$AccountLabel = "commandcode-experimental",
	[ValidateRange(1, 60)][int]$AuthorizationValidMinutes = 10,
	[switch]$Rehearse,
	[switch]$Launch
)

$ErrorActionPreference = "Stop"
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
	$PSNativeCommandUseErrorActionPreference = $false
}
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if ($Rehearse -and $Launch) { throw "Use -Rehearse or -Launch, not both." }
if (Test-Path -LiteralPath $Output) { throw "Output must be a new folder: $Output" }

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
Set-Location -LiteralPath $repo
. (Join-Path $PSScriptRoot "poda-operator-helpers.ps1")

Write-Host "== 1. Repository, Docker and used authorizations =="
$ApprovedRevision = $ApprovedRevision.Trim().ToLowerInvariant()
$head = (& git rev-parse HEAD).Trim()
if ($head -ne $ApprovedRevision) { throw "HEAD $head is not the approved revision $ApprovedRevision." }
if (@(& git status --porcelain).Count -gt 0) { throw "The worktree must be clean." }
& node "node_modules/typescript/bin/tsc" "-p" "tsconfig.json"
if ($LASTEXITCODE -ne 0) { throw "The build failed." }
& docker image inspect node:24 --format "{{.Id}}" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Docker or its image node:24 is not available." }
$leftovers = @(& docker ps -a --format "{{.Names}}" | Where-Object { $_ -match "poda-" })
if ($leftovers.Count -gt 0) { throw "Containers of another mission are still there: $($leftovers -join ', ')" }
$env:PODA_STEP_RUN_ID = $RunId
$env:PODA_STEP_REFERENCE = $AuthorizationReference
$registryCheck = @'
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const { validatePodaHistoricalAuthorizationRegistry } = await import(pathToFileURL(join(process.cwd(), "scripts/poda-p07-5/poda-operator-registry.mjs")).href);
const registryPath = join(homedir(), ".idu", "poda", "live-authorization-registry.json");
if (!existsSync(registryPath)) throw new Error("the registry of used authorizations is missing");
validatePodaHistoricalAuthorizationRegistry({ registryPath, runId: process.env.PODA_STEP_RUN_ID, authorizationReference: process.env.PODA_STEP_REFERENCE });
'@
$registryCheck | & node --input-type=module -
if ($LASTEXITCODE -ne 0) { throw "The run id or the authorization reference cannot be used." }

Write-Host "== 2. Mission, without activation =="
$prepareArgs = @(
	"scripts/poda-p07-5/prepare-observer-step.mjs", "prepare",
	"--approved-revision", $ApprovedRevision,
	"--checkpoint", $Checkpoint, "--checkpoint-sha256", $CheckpointSha256,
	"--ledger", $Ledger, "--cap-gross", "$CapGross", "--cap-new", "$CapNew",
	"--units-per-mission", "$UnitsPerMission", "--max-gross", "$MaxGross", "--max-new", "$MaxNew",
	"--operator", $OperatorId, "--authorize", $AuthorizationReference,
	"--output", $Output
)
if ($FailedMissionDir) { $prepareArgs += @("--failed-mission-dir", $FailedMissionDir, "--diagnosis", $Diagnosis, "--plan-change", $PlanChange) }
& node @prepareArgs
if ($LASTEXITCODE -ne 0) { throw "The mission was not prepared." }
$missionFile = Join-Path $Output "mission.json"
if (-not (Test-Path -LiteralPath $missionFile)) { Write-Host "Nothing is pending."; return }
$spec = Get-Content -LiteralPath $missionFile -Raw | ConvertFrom-Json
$template = Get-Content -LiteralPath (Join-Path $Output "activation-template.json") -Raw | ConvertFrom-Json
$missionSha = (Get-FileHash -LiteralPath $missionFile -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "Mission $($spec.missionContract.missionId), sha256 $missionSha"
Write-Host ($spec.missionContract.budget | ConvertTo-Json -Depth 6)

if (-not $Rehearse -and -not $Launch) {
	Write-Host "INACTIVE: nothing was authorized. Use -Rehearse to check the authorization, or -Launch to run it."
	return
}

$credential = $null
try {
	$authorizationFile = Join-Path $Output "authorization.json"
	$createArgs = @(
		"scripts/poda-p07-5/create-live-authorization.mjs",
		"--mission", $missionFile, "--repo", $repo, "--run-id", $RunId,
		"--operator", $OperatorId, "--authorization-ref", $AuthorizationReference,
		"--account-label", $AccountLabel, "--approved-revision", $ApprovedRevision,
		"--output", $authorizationFile, "--expires-minutes", "$AuthorizationValidMinutes"
	)
	if ($Rehearse) {
		Write-Host "== 3. Authorization with a FICTITIOUS credential and quota =="
		$credential = "FICTITIOUS-" + [guid]::NewGuid().ToString("N")
		$now = [DateTimeOffset]::UtcNow
		$utc = { param($value) $value.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture) }
		$fixtureFile = Join-Path $Output "fictitious-quota.json"
		$fixture = @{
			quotaSnapshots = @(@{
				source = "cmdc"; harness = "commandcode"; billingModel = "plan"; plan = $null; stale = $false; unknownReason = $null
				capturedAt = (& $utc $now)
				meters = @{ plan = @{ id = "plan"; label = "credits"; windows = @{
					"5h" = @{ remainingPercent = 80; resetsAt = $null; resetsInSeconds = $null; windowSeconds = 18000 }
					week = @{ remainingPercent = 70; resetsAt = (& $utc $now.AddDays(4)); resetsInSeconds = 345600; windowSeconds = 604800 }
				} } }
			})
			billingGates = @(@{ safe = $true; reason = $null })
		}
		# Windows PowerShell 5.1 adds a BOM with Set-Content, and JSON does not accept it.
		[IO.File]::WriteAllText((Join-Path (Resolve-Path -LiteralPath $Output).Path "fictitious-quota.json"), ($fixture | ConvertTo-Json -Depth 12))
		$createArgs += @("--offline-fixture", $fixtureFile)
	} else {
		Write-Host "== 3. Budget approval and credential =="
		$phrase = "APPROVE $($spec.missionContract.missionId) $RunId"
		if ((Read-Host "Type exactly: $phrase") -cne $phrase) { throw "The budget was not approved." }
		$secure = Read-Host -AsSecureString "CommandCode experimental credential"
		$credential = [Net.NetworkCredential]::new("", $secure).Password
		$secure.Dispose()
		if ([string]::IsNullOrWhiteSpace($credential)) { throw "The credential is empty." }
	}
	$createOutput = $credential | & node @createArgs
	if ($LASTEXITCODE -ne 0) { throw "The authorization was not created." }
	$document = Get-Content -LiteralPath $authorizationFile -Raw | ConvertFrom-Json
	$checked = Assert-PodaAuthorizationArtifact `
		-Authorization $document.authorization -Activation $document.activation `
		-CreateInfo (($createOutput -join "`n") | ConvertFrom-Json) -ActivationTemplate $template `
		-MissionSpecSha256 $missionSha -PolicySha256 $template.policySha256 -ApprovedRevision $ApprovedRevision `
		-MissionId $spec.missionContract.missionId -RunId $RunId -OperatorId $OperatorId `
		-AuthorizationReference $AuthorizationReference -BuildId $template.build.buildId `
		-NowMs ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
	Write-Host "Authorization checked. It expires at $($checked.expiresUtc)."
	if ($Rehearse) {
		Remove-Item -LiteralPath $authorizationFile, $fixtureFile
		Write-Host "REHEARSAL PASS: stopped before the mission. The fictitious authorization was removed."
		return
	}

	Write-Host "== 4. Mission, one run and no retry =="
	$missionRoot = Join-Path $Output "missions"
	$credential | & node "dist/src/cli.js" poda mission run --mission $missionFile --authorize $AuthorizationReference `
		--operator $OperatorId --authorization-file $authorizationFile --credential-stdin --follow --mission-root $missionRoot 2>&1 |
		Tee-Object -FilePath (Join-Path $Output "transcript.log")
	$runExit = $LASTEXITCODE
} finally {
	$credential = $null
}

Write-Host "== 5. Result (exit $runExit) =="
$result = Get-ChildItem -LiteralPath $missionRoot -Recurse -Filter "mission-result.json" -File -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $result) {
	Write-Host "There is no mission-result.json. If the ledger has an open mission, its whole budget stays counted."
	exit 1
}
$missionDir = $result.DirectoryName
$diffFile = Join-Path $Output "generated.diff"
& git diff --no-index --no-color "--output=$diffFile" -- (Join-Path $missionDir "workspace-baseline") (Join-Path $missionDir "workspace")
$status = (Get-Content -LiteralPath $result.FullName -Raw | ConvertFrom-Json).status
Write-Host "Status: $status. Review $diffFile; nothing was applied."
Write-Host "Keep the work as the next input:"
Write-Host "  node scripts/poda-p07-5/prepare-observer-step.mjs checkpoint --mission-dir `"$missionDir`" --output <new folder>"
if ($status -ne "completed") {
	Write-Host "The next mission needs a new plan: add -FailedMissionDir `"$missionDir`" -Diagnosis `"<cause>`" -PlanChange `"<what will be different>`" and the new checkpoint."
}
