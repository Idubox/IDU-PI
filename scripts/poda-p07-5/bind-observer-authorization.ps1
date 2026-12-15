# PODA v0.1 observer — operator authorization binding procedure (PREPARED, DO NOT AUTO-RUN).
#
# Run manually only when a human operator has chosen the operator id and
# authorization reference for the observer mission. This script regenerates the
# inactive observer mission from an explicit worktree and full 40-hex revision,
# recomputes the definitive hashes, and validates that spec, activation template,
# plan and submit command stay bound. It does not create a real authorization
# artifact, does not approve a budget and does not run the mission.
#
# Example (human operator fills real values, never run automatically):
#   pwsh -File scripts\poda-p07-5\bind-observer-authorization.ps1 `
#     -Worktree "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule" `
#     -ApprovedRevision "<FULL_40_HEX_SHA>" `
#     -OperatorId "<OPERATOR_ID>" `
#     -AuthorizationReference "<AUTHORIZATION_REFERENCE>"
param(
	[Parameter(Mandatory = $true)][string]$Worktree,
	[Parameter(Mandatory = $true)][string]$ApprovedRevision,
	[Parameter(Mandatory = $true)][string]$OperatorId,
	[Parameter(Mandatory = $true)][string]$AuthorizationReference,
	[string]$OutputDir = ""
)

$ErrorActionPreference = "Stop"
if ($ApprovedRevision -notmatch "^[0-9a-f]{40}$") {
	throw "ApprovedRevision must be a full 40-hex commit SHA."
}
if ([string]::IsNullOrWhiteSpace($OperatorId) -or [string]::IsNullOrWhiteSpace($AuthorizationReference)) {
	throw "OperatorId and AuthorizationReference are required for definitive binding."
}
$worktreePath = (Resolve-Path -LiteralPath $Worktree).Path
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
	$OutputDir = Join-Path (Split-Path -Parent $worktreePath) "poda-runs\p07-5\selfdev-observer\prepared-bound-$($ApprovedRevision.Substring(0, 8))"
}
$cliEntry = Join-Path $worktreePath "dist\src\cli.js"
$dependencies = Join-Path $worktreePath "node_modules"
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
if (-not (Test-Path -LiteralPath $cliEntry)) {
	throw "Local worktree CLI not found: $cliEntry"
}

& node $cliEntry poda mission prepare `
	--approved-revision $ApprovedRevision `
	--source $worktreePath `
	--dependencies $dependencies `
	--pi-package $piPackage `
	--operator $OperatorId `
	--authorize $AuthorizationReference `
	--output $OutputDir `
	--json | Out-Null
if ($LASTEXITCODE -ne 0) {
	throw "Local prepare command failed with exit code $LASTEXITCODE"
}

$planPath = Join-Path $OutputDir "poda-first-selfdev-readonly-observer.plan.json"
$missionPath = Join-Path $OutputDir "poda-first-selfdev-readonly-observer.mission.json"
$activationPath = Join-Path $OutputDir "poda-first-selfdev-readonly-observer.activation-template.json"
$plan = Get-Content -LiteralPath $planPath -Raw | ConvertFrom-Json
$spec = Get-Content -LiteralPath $missionPath -Raw | ConvertFrom-Json
$activation = Get-Content -LiteralPath $activationPath -Raw | ConvertFrom-Json

$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
$activationSha = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
# Validate the definitive bytes and operator binding; no authorization is created here.
if ($plan.status -ne "prepared_inactive_ready_for_activation") { throw "Plan is not ready for operator binding: $($plan.status)" }
if ($plan.operatorLinked -ne $true) { throw "Plan is not operator-linked." }
if ($plan.operatorId -ne $OperatorId) { throw "Plan operatorId mismatch." }
if ($plan.authorizationReference -ne $AuthorizationReference) { throw "Plan authorizationReference mismatch." }
if ($plan.missionSpecSha256 -ne $missionSha) { throw "Definitive mission spec hash mismatch." }
if ($plan.activationTemplateSha256 -ne $activationSha) { throw "Definitive activation template hash mismatch." }
if ($spec.authorization.operatorId -ne $OperatorId -or $spec.authorization.authorizationReference -ne $AuthorizationReference) {
	throw "Mission spec operator/authorization binding mismatch."
}
if ($spec.missionContract.independentVerifier.approvedRevisionRef -ne $ApprovedRevision -or
	$spec.missionContract.independentVerifier.approvedRevisionSha -ne $ApprovedRevision) {
	throw "Mission spec approved revision must be the full 40-hex SHA in ref and sha fields."
}
if ($activation.operatorId -ne $OperatorId -or $activation.authorizationReference -ne $AuthorizationReference) {
	throw "Activation template operator/authorization binding mismatch."
}
if ($activation.approvedRevisionSha -ne $ApprovedRevision) {
	throw "Activation template approvedRevisionSha mismatch."
}
if ($activation.policySha256 -ne $plan.policySha256) { throw "Activation template policy hash mismatch." }
if ($plan.submitCommand -match "(?<![A-Za-z0-9_-])idu-pi(?![A-Za-z0-9_-])" -or
	$plan.submitCommand -notmatch "node `".*dist.src.cli\.js`" poda mission run") {
	throw "submitCommand must use local node dist/src/cli.js from the explicit worktree, not the idu-pi shim."
}
if ($plan.submitCommand -notmatch "--authorization-file" -or
	$plan.submitCommand -notmatch "--credential-stdin" -or
	$plan.submitCommand -notmatch "--follow") {
	throw "submitCommand is incomplete for real authorization execution."
}
if ($plan.offlineRehearsalNote -notmatch "real_provider") {
	throw "Plan must not present an offline rehearsal command as executable for real_provider."
}

$bindingValidation = [ordered]@{
	schemaVersion = 1
	validatedAt = (Get-Date).ToUniversalTime().ToString("o")
	status = "operator_binding_validated_inactive"
	worktree = $worktreePath
	approvedRevision = $ApprovedRevision
	operatorId = $OperatorId
	authorizationReference = $AuthorizationReference
	missionFile = $missionPath
	activationTemplateFile = $activationPath
	missionSpecSha256 = $missionSha
	activationTemplateSha256 = $activationSha
	policySha256 = $plan.policySha256
	submitCommand = $plan.submitCommand
	offlineRehearsalScript = $plan.offlineRehearsalScript
	offlineRehearsalNote = $plan.offlineRehearsalNote
	realAuthorizationCreated = $false
	budgetAuthorized = $false
}
$bindingFile = Join-Path $OutputDir "operator-binding-validation.json"
$bindingValidation | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $bindingFile -Encoding UTF8
Write-Output "Observer operator binding validated (inactive): $bindingFile"
Write-Output "  revision: $ApprovedRevision"
Write-Output "  missionSpecSha256: $missionSha"
Write-Output "  activationTemplateSha256: $activationSha"
Write-Output "  policySha256: $($plan.policySha256)"
Write-Output "  submitCommand: $($plan.submitCommand)"
Write-Output "  offline rehearsal (fictitious fixtures): $($plan.offlineRehearsalScript)"
Write-Output "No real authorization was created and the mission was not run."
