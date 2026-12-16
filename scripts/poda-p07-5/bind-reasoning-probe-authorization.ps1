# PODA v0.1 reasoning/write probe - operator authorization binding procedure (PREPARED, DO NOT AUTO-RUN).
#
# Run manually only when a human operator has chosen the operator id and
# authorization reference for the independent D0 reasoning/write probe.
# Regenerates the inactive probe mission from an explicit worktree and full
# 40-hex revision, recomputes definitive hashes, and validates that spec,
# activation template, plan, budget, reasoning profile and submit command stay
# bound. It does not create a real authorization artifact, approve a budget or
# run the mission.
param(
	[Parameter(Mandatory = $true)][string]$Worktree,
	[Parameter(Mandatory = $true)][string]$ApprovedRevision,
	[Parameter(Mandatory = $true)][string]$OperatorId,
	[Parameter(Mandatory = $true)][string]$AuthorizationReference,
	[string]$OutputDir = "",
	[string]$Effort = "off"
)

$ErrorActionPreference = "Stop"
if ($ApprovedRevision -notmatch "^[0-9a-f]{40}$") {
	throw "ApprovedRevision must be a full 40-hex commit SHA."
}
if ([string]::IsNullOrWhiteSpace($OperatorId) -or [string]::IsNullOrWhiteSpace($AuthorizationReference)) {
	throw "OperatorId and AuthorizationReference are required for definitive binding."
}
if ($Effort -ne "off" -and $Effort -ne "low") {
	throw "Effort must be off or low."
}
$worktreePath = (Resolve-Path -LiteralPath $Worktree).Path
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
	$OutputDir = Join-Path (Split-Path -Parent $worktreePath) "poda-runs\p07-5\reasoning-probe\prepared-bound-$($ApprovedRevision.Substring(0, 8))"
}
$cliEntry = Join-Path $worktreePath "dist\src\cli.js"
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
if (-not (Test-Path -LiteralPath $cliEntry)) {
	throw "Local worktree CLI not found: $cliEntry"
}

& node $cliEntry poda mission prepare-reasoning-probe `
	--approved-revision $ApprovedRevision `
	--source $worktreePath `
	--pi-package $piPackage `
	--operator $OperatorId `
	--authorize $AuthorizationReference `
	--output $OutputDir `
	--effort $Effort `
	--json | Out-Null
if ($LASTEXITCODE -ne 0) {
	throw "Local prepare-reasoning-probe command failed with exit code $LASTEXITCODE"
}

$planPath = Join-Path $OutputDir "poda-reasoning-write-probe-d0.plan.json"
$missionPath = Join-Path $OutputDir "poda-reasoning-write-probe-d0.mission.json"
$activationPath = Join-Path $OutputDir "poda-reasoning-write-probe-d0.activation-template.json"
$plan = Get-Content -LiteralPath $planPath -Raw | ConvertFrom-Json
$spec = Get-Content -LiteralPath $missionPath -Raw | ConvertFrom-Json
$activation = Get-Content -LiteralPath $activationPath -Raw | ConvertFrom-Json

$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
$activationSha = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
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
if ($activation.runId -ne "PENDING_RUN_ID") {
	throw "Activation template must remain inactive with PENDING_RUN_ID."
}
if ($activation.policySha256 -ne $plan.policySha256) { throw "Activation template policy hash mismatch." }
if ($plan.policy.policyVersion -ne "poda-reasoning-write-probe/v1" -or
	$plan.policy.reasoningEffortControlRequired -ne $true -or
	$plan.policy.effectiveEffortObservability -ne "unknown_until_provider_evidence") {
	throw "Probe policy identity/controls changed."
}
if ($plan.budget.maxTurns -ne 1 -or $plan.budget.maxGenerativeProcesses -ne 1 -or
	$plan.budget.maxGrossTokens -ne 20000 -or $plan.budget.maxNewTokens -ne 12000 -or
	$plan.budget.maxWallClockMs -ne 120000 -or $plan.budget.maxNativeActivityEvents -ne 20 -or
	$plan.budget.maxAdditionalUsd -ne 0 -or
	$plan.budget.providerCaps.commandcode.max5hPp -ne 1 -or
	$plan.budget.providerCaps.commandcode.maxWeeklyPp -ne 0.5 -or
	$plan.budget.reserve5hPct -ne 20 -or $plan.budget.reserveWeeklyPct -ne 25) {
	throw "Probe budget differs from the explicit reduced budget."
}
if ($spec.executor.maxOutputTokensPerRequest -ne 8192 -or
	$plan.outputLimit.maxOutputTokensPerRequest -ne 8192 -or
	$plan.outputLimit.scope -ne "per_request_policy_ceiling_not_a_verified_model_capability") {
	throw "Probe output ceiling must remain the explicit mission-scoped 8192 policy ceiling."
}
$expectedEndpointAcceptance = if ($Effort -eq "off") { "supported" } else { "unknown" }
$expectedWireStatus = if ($Effort -eq "off") { "verified_supported" } else { "candidate_experimental_unverified" }
if ($spec.executor.reasoning.requested.effort -ne $Effort -or
	$plan.reasoningProfile.requestedEffort -ne $Effort -or
	$spec.executor.reasoning.capabilities.verified.endpointReasoningEffortAcceptance -ne $expectedEndpointAcceptance -or
	$spec.executor.reasoning.capabilities.verified.effectiveEffortObservability -ne "unknown") {
	throw "Probe reasoning profile mismatch or endpoint acceptance/effective effort evidence changed."
}
if ($spec.executor.reasoning.requested.wireParameter.field -ne "reasoning_effort") {
	throw "Probe reasoning wire parameter field mismatch."
}
$expectedWireValue = if ($Effort -eq "off") { "off" } else { "low" }
if ($spec.executor.reasoning.requested.wireParameter.value -ne $expectedWireValue -or
	$spec.executor.reasoning.requested.wireParameter.status -ne $expectedWireStatus) {
	throw "Probe reasoning wire parameter value/status mismatch."
}
$expectedManifestSha = "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c"
$observedEvidence = $spec.executor.reasoning.capabilities.verified.endpointObservationEvidence
if ($Effort -eq "off") {
	if ($null -eq $observedEvidence -or
		$observedEvidence.probeRunId -ne "poda-reasoning-write-probe-20261215-02" -or
		$observedEvidence.provider -ne "commandcode" -or
		$observedEvidence.harness -ne "pi" -or
		$observedEvidence.model -ne "deepseek/deepseek-v4.1-flash" -or
		$observedEvidence.harnessVersion -ne "1.10.0" -or
		$observedEvidence.endpoint -ne "https://api.commandcode.ai/provider/v1/chat/completions" -or
		$observedEvidence.wireParameter.field -ne "reasoning_effort" -or
		$observedEvidence.wireParameter.value -ne "off" -or
		$observedEvidence.wireParameter.acceptedHttp -ne $true -or
		@($observedEvidence.httpStatuses).Count -ne 2 -or
		@($observedEvidence.httpStatuses)[0] -ne 200 -or
		@($observedEvidence.httpStatuses)[1] -ne 200 -or
		@($observedEvidence.reportedReasoningTokens).Count -ne 2 -or
		@($observedEvidence.reportedReasoningTokens)[0] -ne 0 -or
		@($observedEvidence.reportedReasoningTokens)[1] -ne 0 -or
		$observedEvidence.observedBehavior -ne "compatible_with_reasoning_disabled_reported_tokens_zero" -or
		$observedEvidence.effectiveInternalEffort -ne "unknown" -or
		$observedEvidence.generalModelReasoningCapabilityDemonstrated -ne $false -or
		$observedEvidence.otherEffortValuesTested -ne $false -or
		$observedEvidence.otherProvidersTested -ne $false -or
		$observedEvidence.preservedEvidenceManifestSha256 -ne $expectedManifestSha) {
		throw "Probe 002 off endpoint evidence is missing or changed; cannot bind off probe."
	}
} elseif ($null -ne $observedEvidence) {
	throw "Low reasoning effort must not inherit Probe 002 off endpoint evidence."
}
if (($spec.missionContract.authorizedPaths -join ",") -ne "temperature.mjs") {
	throw "Probe authorized paths changed."
}
if ($plan.task.notNonceOnly -ne $true -or
	$plan.task.behavioralAcceptanceCommandId -ne "reasoning-write-probe-behavior") {
	throw "Probe independent programming acceptance marker missing."
}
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

$endpointEvidenceManifestSha = if ($Effort -eq "off") { $expectedManifestSha } else { $null }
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
	reasoningProfileId = $plan.reasoningProfile.profileId
	requestedEffort = $Effort
	endpointReasoningEffortAcceptance = $expectedEndpointAcceptance
	effectiveEffortObservability = "unknown"
	endpointObservationEvidenceManifestSha256 = $endpointEvidenceManifestSha
	submitCommand = $plan.submitCommand
	offlineRehearsalScript = $plan.offlineRehearsalScript
	offlineRehearsalNote = $plan.offlineRehearsalNote
	realAuthorizationCreated = $false
	budgetAuthorized = $false
}
$bindingFile = Join-Path $OutputDir "operator-binding-validation.json"
$bindingValidation | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $bindingFile -Encoding UTF8
Write-Output "Reasoning probe operator binding validated (inactive): $bindingFile"
Write-Output "  revision: $ApprovedRevision"
Write-Output "  missionSpecSha256: $missionSha"
Write-Output "  activationTemplateSha256: $activationSha"
Write-Output "  reasoning profile: $($plan.reasoningProfile.profileId) ($Effort)"
if ($Effort -eq "off") {
	Write-Output "  endpoint reasoning_effort acceptance: supported for off by Probe 002 HTTP 200 evidence (manifest sha256 $expectedManifestSha); effective internal effort remains unknown and other efforts/providers are not extrapolated"
} else {
	Write-Output "  endpoint reasoning_effort acceptance: unknown for low (Probe 002 off evidence is not extrapolated)"
}
Write-Output "  offline rehearsal (fictitious fixtures): $($plan.offlineRehearsalScript)"
Write-Output "No real authorization was created and the mission was not run."
