# PODA v0.1 economic-continuity probe - operator authorization binding procedure (PREPARED, DO NOT AUTO-RUN).
#
# Run manually only when a human operator has chosen the operator id and
# authorization reference for the small independent economic-continuity probe.
# Regenerates the inactive mission from an explicit worktree and full 40-hex
# revision, recomputes definitive hashes, and validates that spec, activation
# template, plan, unchanged budget, behavioral acceptance, context
# administration, reasoning profile and submit command stay bound. It does not
# create a real authorization artifact, approve a budget or run the mission.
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
	$OutputDir = Join-Path (Split-Path -Parent $worktreePath) "poda-runs\p07-5\economic-continuity-probe\prepared-bound-$($ApprovedRevision.Substring(0, 8))"
}
$cliEntry = Join-Path $worktreePath "dist\src\cli.js"
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
if (-not (Test-Path -LiteralPath $cliEntry)) {
	throw "Local worktree CLI not found: $cliEntry"
}

& node $cliEntry poda mission prepare-continuity-probe `
	--approved-revision $ApprovedRevision `
	--source $worktreePath `
	--pi-package $piPackage `
	--operator $OperatorId `
	--authorize $AuthorizationReference `
	--output $OutputDir `
	--json | Out-Null
if ($LASTEXITCODE -ne 0) {
	throw "Local prepare-continuity-probe command failed with exit code $LASTEXITCODE"
}

$planPath = Join-Path $OutputDir "poda-economic-continuity-probe-002-d0.plan.json"
$missionPath = Join-Path $OutputDir "poda-economic-continuity-probe-002-d0.mission.json"
$activationPath = Join-Path $OutputDir "poda-economic-continuity-probe-002-d0.activation-template.json"
$plan = Get-Content -LiteralPath $planPath -Raw | ConvertFrom-Json
$spec = Get-Content -LiteralPath $missionPath -Raw | ConvertFrom-Json
$activation = Get-Content -LiteralPath $activationPath -Raw | ConvertFrom-Json

$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
$activationSha = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
if ($plan.status -ne "prepared_inactive_ready_for_activation") { throw "Plan is not ready for operator binding: $($plan.status)" }
if ($plan.operatorLinked -ne $true) { throw "Plan is not operator-linked." }
if ($plan.operatorId -ne $OperatorId) { throw "Plan operatorId mismatch." }
if ($plan.authorizationReference -ne $AuthorizationReference) { throw "Plan authorizationReference mismatch." }
if ($plan.missionId -ne "poda-economic-continuity-probe-002-d0") { throw "Plan missionId mismatch." }
if ($plan.approvalPhrase -ne "APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET") { throw "Plan approval phrase mismatch." }
if ($plan.missionSpecSha256 -ne $missionSha) { throw "Definitive mission spec hash mismatch." }
if ($plan.activationTemplateSha256 -ne $activationSha) { throw "Definitive activation template hash mismatch." }
if ($plan.missionSpecSha256 -ne $plan.definitiveHashes.missionSpecSha256 -or
	$plan.activationTemplateSha256 -ne $plan.definitiveHashes.activationTemplateSha256 -or
	$plan.policySha256 -ne $plan.definitiveHashes.policySha256) {
	throw "Definitive hashes mismatch."
}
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
if ($plan.policy.policyVersion -ne "poda-economic-continuity-probe/v1" -or
	$plan.policy.economicContinuityProbe -ne $true -or
	$plan.policy.progressPreservationRequired -ne $true -or
	$plan.policy.contextAdministrationRequired -ne $true) {
	throw "Economic continuity probe policy identity/controls changed."
}
if ($plan.budget.maxTurns -ne 2 -or $plan.budget.maxGenerativeProcesses -ne 2 -or
	$plan.budget.maxGrossTokens -ne 50000 -or $plan.budget.maxNewTokens -ne 15000 -or
	$plan.budget.maxWallClockMs -ne 240000 -or $plan.budget.maxNativeActivityEvents -ne 40 -or
	$plan.budget.maxAdditionalUsd -ne 0 -or
	$plan.budget.providerCaps.commandcode.max5hPp -ne 1 -or
	$plan.budget.providerCaps.commandcode.maxWeeklyPp -ne 0.5 -or
	$plan.budget.reserve5hPct -ne 20 -or $plan.budget.reserveWeeklyPct -ne 25) {
	throw "Economic continuity probe budget differs from the explicit unchanged budget."
}
if ($spec.missionContract.budget.maxTurns -ne 2 -or
	$spec.missionContract.budget.maxGenerativeProcesses -ne 2 -or
	$spec.missionContract.budget.maxGrossTokens -ne 50000 -or
	$spec.missionContract.budget.maxNewTokens -ne 15000 -or
	$spec.missionContract.budget.maxWallClockMs -ne 240000 -or
	$spec.missionContract.budget.maxNativeActivityEvents -ne 40 -or
	$spec.missionContract.budget.maxAdditionalUsd -ne 0) {
	throw "Mission spec budget differs from the explicit unchanged budget."
}
if ($spec.executor.maxOutputTokensPerRequest -ne 2048 -or
	$plan.outputLimit.maxOutputTokensPerRequest -ne 2048 -or
	$plan.outputLimit.scope -ne "per_request_policy_ceiling_not_a_verified_model_capability") {
	throw "Bound probe output ceiling must remain the explicit mission-scoped 2048 policy ceiling."
}
if ($spec.executor.reasoning.requested.effort -ne "off" -or
	$plan.reasoningProfile.requestedEffort -ne "off" -or
	$spec.executor.reasoning.requested.wireParameter.field -ne "reasoning_effort" -or
	$spec.executor.reasoning.requested.wireParameter.value -ne "off" -or
	$spec.executor.reasoning.requested.wireParameter.status -ne "verified_supported" -or
	$spec.executor.reasoning.capabilities.verified.endpointReasoningEffortAcceptance -ne "supported" -or
	$spec.executor.reasoning.capabilities.verified.effectiveEffortObservability -ne "unknown") {
	throw "Bound probe must preserve the Probe 002 validated CommandCode off profile."
}
$expectedManifestSha = "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c"
$observedEvidence = $spec.executor.reasoning.capabilities.verified.endpointObservationEvidence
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
	throw "Probe 002 off endpoint evidence is missing or changed; cannot bind economic-continuity probe."
}
if (($spec.missionContract.authorizedPaths -join ",") -ne "continuity-output.txt") {
	throw "Bound probe authorized paths changed."
}
if ((@($spec.executor.tools) -join ",") -ne "write,edit") {
	throw "Bound probe tools must be write/edit only; no read-before-write tool."
}
if ($spec.turns.Count -ne 2 -or
	$spec.turns[0].workUnitId -ne "continuity-part-a" -or
	$spec.turns[1].workUnitId -ne "continuity-final" -or
	@($spec.turns[0].partialCriteria).Count -lt 1 -or
	@($spec.turns[1].partialCriteria).Count -lt 1) {
	throw "Bound probe two-turn partial criteria contract changed."
}
if ($spec.turns[0].partialCriteria[0].checks[0].containsText -ne "PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt" -or
	$spec.turns[1].prompt -notmatch "Do not reconstruct the file from scratch" -or
	$spec.turns[1].prompt -notmatch "use edit") {
	throw "Bound probe incremental continuation contract changed."
}
$behavioralCommand = @($spec.verification.criteria.commands | Where-Object { $_.id -eq "continuity-final-acceptance" })
if ($behavioralCommand.Count -ne 1) { throw "Bound probe behavioral acceptance command missing or duplicated." }
$behavioralScript = [string]$behavioralCommand[0].args[1]
foreach ($needle in @(
	"PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK",
	"PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt",
	"PROGRESS: completed=PART_A; pending=PART_B,CONTINUITY_OK",
	"PART_B: status=complete; unit=continuity-final; preserved=PART_A",
	"CONTINUITY_OK: final=true; preserved=PART_A,PART_B",
	"PART_B behavioral continuation invalid",
	"CONTINUITY_OK behavioral state invalid"
)) {
	if (-not $behavioralScript.Contains($needle)) { throw "Bound probe behavioral acceptance missing invariant: $needle" }
}
if ($spec.contextAdministration.enabled -ne $true -or
	@($spec.contextAdministration.mandatoryInstructions).Count -ne 4 -or
	($spec.contextAdministration.mandatoryInstructions -join "|") -notmatch "authorized paths: continuity-output\.txt" -or
	($spec.contextAdministration.mandatoryInstructions -join "|") -notmatch "service_window_unpinned") {
	throw "Bound probe context administration/mandatory instructions changed."
}
if ($plan.pressureClassification -ne "experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption") {
	throw "Bound probe pressure classification changed."
}
$prompt1 = [string]$spec.turns[0].prompt
$prompt2 = [string]$spec.turns[1].prompt
if ($spec.workspace.kind -ne "fixture" -or
	((@($spec.workspace.initialFiles.PSObject.Properties.Name) -join ",") -ne "README.md") -or
	[Text.Encoding]::UTF8.GetByteCount($prompt1) -le 4000 -or
	-not $prompt1.Contains("Do not read any file before writing") -or
	-not $prompt1.Contains("Experimental neutral assignment context carried with work unit 1 to induce boundary economic pressure") -or
	-not $prompt1.Contains("PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt") -or
	-not $prompt1.Contains("PROGRESS: completed=PART_A; pending=PART_B,CONTINUITY_OK") -or
	$prompt2.Contains("Experimental neutral assignment context carried with work unit 1") -or
	-not $prompt2.Contains("PART_B: status=complete; unit=continuity-final; preserved=PART_A") -or
	-not $prompt2.Contains("CONTINUITY_OK: final=true; preserved=PART_A,PART_B") -or
	$prompt2 -notmatch "Do not reconstruct the file from scratch") {
	throw "Bound probe boundary-pressure prompt/protocol contract changed."
}
if ($spec.upstream.mode -ne "real_provider" -or $spec.upstream.activation -ne $null) {
	throw "Bound probe must remain real_provider and inactive."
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

$bindingValidation = [ordered]@{
	schemaVersion = 1
	validatedAt = (Get-Date).ToUniversalTime().ToString("o")
	status = "operator_binding_validated_inactive"
	worktree = $worktreePath
	approvedRevision = $ApprovedRevision
	operatorId = $OperatorId
	authorizationReference = $AuthorizationReference
	missionId = $plan.missionId
	missionFile = $missionPath
	activationTemplateFile = $activationPath
	missionSpecSha256 = $missionSha
	activationTemplateSha256 = $activationSha
	policySha256 = $plan.policySha256
	budget = $plan.budget
	pressureClassification = $plan.pressureClassification
	reasoningProfileId = $plan.reasoningProfile.profileId
	requestedEffort = "off"
	wireParameter = $spec.executor.reasoning.requested.wireParameter
	endpointReasoningEffortAcceptance = "supported"
	effectiveEffortObservability = "unknown"
	endpointObservationEvidenceManifestSha256 = $expectedManifestSha
	behavioralAcceptanceCommandId = "continuity-final-acceptance"
	contextAdministrationEnabled = $true
	partialCriteriaUnits = @("continuity-part-a", "continuity-final")
	submitCommand = $plan.submitCommand
	offlineRehearsalNote = $plan.offlineRehearsalNote
	realAuthorizationCreated = $false
	budgetAuthorized = $false
}
$bindingFile = Join-Path $OutputDir "operator-binding-validation.json"
$bindingValidation | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $bindingFile -Encoding UTF8
Write-Output "Economic continuity probe operator binding validated (inactive): $bindingFile"
Write-Output "  revision: $ApprovedRevision"
Write-Output "  missionSpecSha256: $missionSha"
Write-Output "  activationTemplateSha256: $activationSha"
Write-Output "  reasoning profile: $($plan.reasoningProfile.profileId) (off; Probe 002 validated, effective effort unknown)"
Write-Output "  pressure classification: $($plan.pressureClassification)"
Write-Output "  behavioral acceptance: $($behavioralCommand[0].id)"
Write-Output "No real authorization was created and the mission was not run."
