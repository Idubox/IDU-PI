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
	[string]$OutputDir = "",
	[string]$R5CheckpointDir = "C:\Users\elmas\poda-runs\p07-5\selfdev-observer\r5-candidate-checkpoint"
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

$prepareArgs = @(
	$cliEntry, "poda", "mission", "prepare",
	"--approved-revision", $ApprovedRevision,
	"--source", $worktreePath,
	"--dependencies", $dependencies,
	"--pi-package", $piPackage,
	"--operator", $OperatorId,
	"--authorize", $AuthorizationReference,
	"--output", $OutputDir,
	"--json"
)
if (-not [string]::IsNullOrWhiteSpace($R5CheckpointDir)) {
	if (-not (Test-Path -LiteralPath $R5CheckpointDir)) { throw "R5 candidate checkpoint directory missing: $R5CheckpointDir" }
	$prepareArgs += @("--r5-checkpoint", (Resolve-Path -LiteralPath $R5CheckpointDir).Path)
}
& node @prepareArgs | Out-Null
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
if ($spec.missionContract.missionId -ne "poda-first-selfdev-readonly-observer") { throw "Observer missionId mismatch." }
if ($plan.policy.policyVersion -ne "poda-observer-readonly/v1" -or
	$plan.policy.observerIsReadOnly -ne $true -or
	$plan.policy.observerConsumesInference -ne $false -or
	$plan.policy.controllerRunsProtectedCommands -ne $true -or
	$spec.upstream.policy.policyVersion -ne "poda-observer-readonly/v1" -or
	$spec.upstream.policy.observerIsReadOnly -ne $true) {
	throw "Observer policy identity/read-only controls changed."
}
if ($plan.budget.maxTurns -ne 8 -or $plan.budget.maxGenerativeProcesses -ne 8 -or
	$plan.budget.maxGrossTokens -ne 400000 -or $plan.budget.maxNewTokens -ne 80000 -or
	$plan.budget.maxWallClockMs -ne 900000 -or $plan.budget.maxNativeActivityEvents -ne 120 -or
	$plan.budget.maxAdditionalUsd -ne 0 -or
	$plan.budget.providerCaps.commandcode.max5hPp -ne 5 -or
	$plan.budget.providerCaps.commandcode.maxWeeklyPp -ne 2 -or
	$plan.budget.reserve5hPct -ne 20 -or $plan.budget.reserveWeeklyPct -ne 25) {
	throw "Observer budget differs from the preserved exact budget."
}
if ($spec.executor.maxOutputTokensPerRequest -ne 8192 -or
	$plan.outputLimit.maxOutputTokensPerRequest -ne 8192 -or
	$plan.outputLimit.scope -ne "per_request_policy_ceiling_not_a_verified_model_capability") {
	throw "Observer output ceiling must remain the mission-scoped 8192 policy ceiling."
}
if ((@($spec.executor.tools) -join ",") -ne "read,write,edit") { throw "Observer tool set changed." }
$reasoning = $spec.executor.reasoning
$verifiedReasoning = $reasoning.capabilities.verified
$observedEvidence = $verifiedReasoning.endpointObservationEvidence
if ($reasoning.requested.effort -ne "off" -or
	$reasoning.requested.wireParameter.field -ne "reasoning_effort" -or
	$reasoning.requested.wireParameter.value -ne "off" -or
	$reasoning.requested.wireParameter.status -ne "verified_supported" -or
	$verifiedReasoning.endpointReasoningEffortAcceptance -ne "supported" -or
	$verifiedReasoning.effectiveEffortObservability -ne "unknown" -or
	$verifiedReasoning.modelReasoning -ne "unknown" -or
	$verifiedReasoning.reasoningEffortParameter -ne "supported" -or
	$null -ne $verifiedReasoning.supportedEfforts -or
	$plan.reasoningProfile.profileId -ne "commandcode-openai-compatible/off" -or
	$plan.reasoningProfile.requestedEffort -ne "off" -or
	$plan.reasoningProfile.requested.wireParameter.status -ne "verified_supported") {
	throw "Observer reasoning profile must use the Probe 002 validated off profile with bounded unknowns."
}
$expectedManifestSha = "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c"
if ($null -eq $observedEvidence -or
	$observedEvidence.probeRunId -ne "poda-reasoning-write-probe-20261215-02" -or
	$observedEvidence.authorizationReference -ne "PODA-REASONING-WRITE-PROBE-002" -or
	$observedEvidence.model -ne "deepseek/deepseek-v4.1-flash" -or
	$observedEvidence.provider -ne "commandcode" -or
	$observedEvidence.harness -ne "pi" -or
	$observedEvidence.harnessVersion -ne "1.10.0" -or
	$observedEvidence.endpoint -ne "https://api.commandcode.ai/provider/v1/chat/completions" -or
	$observedEvidence.observedDate -ne "2026-12-15" -or
	$observedEvidence.approvedRevision -ne "ff0eaf3f3df5da8b3cd4fb33a7fd327b366d0add" -or
	$observedEvidence.requestsObserved -ne 2 -or
	@($observedEvidence.httpStatuses).Count -ne 2 -or
	@($observedEvidence.httpStatuses)[0] -ne 200 -or
	@($observedEvidence.httpStatuses)[1] -ne 200 -or
	$observedEvidence.wireParameter.field -ne "reasoning_effort" -or
	$observedEvidence.wireParameter.value -ne "off" -or
	$observedEvidence.wireParameter.acceptedHttp -ne $true -or
	@($observedEvidence.reportedReasoningTokens).Count -ne 2 -or
	@($observedEvidence.reportedReasoningTokens)[0] -ne 0 -or
	@($observedEvidence.reportedReasoningTokens)[1] -ne 0 -or
	$observedEvidence.observedBehavior -ne "compatible_with_reasoning_disabled_reported_tokens_zero" -or
	$observedEvidence.effectiveInternalEffort -ne "unknown" -or
	$observedEvidence.generalModelReasoningCapabilityDemonstrated -ne $false -or
	$observedEvidence.otherEffortValuesTested -ne $false -or
	$observedEvidence.otherProvidersTested -ne $false -or
	$observedEvidence.source -ne "probe_002_preserved_evidence_manifest" -or
	$observedEvidence.preservedEvidenceManifestSha256 -ne $expectedManifestSha) {
	throw "Observer off reasoning evidence is missing or changed; cannot bind R6."
}
$unknownReasoning = @($reasoning.capabilities.unknown)
foreach ($requiredUnknown in @("commandcode_effective_effort_observability", "commandcode_supported_effort_values", "commandcode_other_effort_value_acceptance", "commandcode_other_provider_capability", "effective_provider_effort")) {
	if ($unknownReasoning -notcontains $requiredUnknown) { throw "Observer reasoning unknown boundary missing: $requiredUnknown" }
}
if ($unknownReasoning -contains "commandcode_endpoint_reasoning_effort_acceptance") {
	throw "Observer off profile must not keep the resolved endpoint acceptance unknown."
}
if ($spec.supervisedCycle.enabled -ne $true -or $spec.supervisedCycle.maxAttempts -ne 8 -or
	@($spec.turns).Count -ne 7 -or
	$plan.supervisedCycle.maxAttempts -ne 8 -or
	$plan.workUnitPlan.plannedTurns -ne 7 -or
	$plan.workUnitPlan.maxAttempts -ne 8 -or
	@($plan.workUnitPlan.turns).Count -ne 7 -or
	$spec.contextAdministration.enabled -ne $true) {
	throw "Observer responsibility-fragment/supervised-cycle planning changed."
}
if ($plan.workUnitPlan.strategy -notmatch "responsibility fragments" -or
	$plan.workUnitPlan.strategy -notmatch "incremental edit" -or
	$plan.workUnitPlan.strategy -notmatch "1 attempt reserved for corrective work" -or
	$plan.workUnitPlan.strategy -notmatch "line ranges" -or
	$plan.workUnitPlan.strategy -notmatch "in stages" -or
	$plan.workUnitPlan.strategy -notmatch "avoid multiple large files") {
	throw "Observer incremental work-unit strategy changed."
}
if ($spec.turns[0].prompt -notmatch "read offset 1, limit 53" -or
	$spec.turns[1].prompt -notmatch "read offset 55, limit 158" -or
	$spec.turns[2].prompt -notmatch "read offset 214, limit 66" -or
	$spec.turns[3].prompt -notmatch "in stages by responsibility" -or
	$spec.turns[4].prompt -notmatch "in stages by responsibility" -or
	$spec.turns[1].prompt -notmatch "after a fresh-session checkpoint transition no prior read content is held") {
	throw "Observer bounded-read/staged-render/fresh-session prompt contract changed."
}
$expectedCheckpointSourceSha = "633e1833caf833d0c994246e49cd6f132f234d73006fe3b5fad3c8c6da2f55fc"
$expectedCheckpointArtifactSha = "2e6d7c29c1fc674ddd2feefe22520d305adf2fc117b05333738af8cdf58bc038"
if ($null -eq $plan.untrustedCandidateCheckpoint -or
	$spec.untrustedCandidateCheckpoint -eq $null -or
	$plan.untrustedCandidateCheckpoint.untrusted -ne $true -or
	$plan.untrustedCandidateCheckpoint.authorizedForMission -ne $true -or
	$plan.untrustedCandidateCheckpoint.sourceSha256 -ne $expectedCheckpointSourceSha -or
	$plan.untrustedCandidateCheckpoint.artifactSha256 -ne $expectedCheckpointArtifactSha -or
	$plan.untrustedCandidateCheckpoint.relativePath -ne "src/poda/observer/observer-model.ts" -or
	$spec.untrustedCandidateCheckpoint.sourceSha256 -ne $expectedCheckpointSourceSha -or
	$spec.untrustedCandidateCheckpoint.authorizedForMission -ne $true -or
	$spec.untrustedCandidateCheckpoint.untrusted -ne $true -or
	$spec.turns[0].prompt -notmatch "mission-authorized untrusted partial checkpoint") {
	throw "Observer R5 untrusted candidate checkpoint authorization metadata changed."
}
$workspaceCandidatePath = Join-Path $plan.sanitizedWorkspace.outputDir "src\poda\observer\observer-model.ts"
if (-not (Test-Path -LiteralPath $workspaceCandidatePath) -or
	(Get-FileHash -LiteralPath $workspaceCandidatePath -Algorithm SHA256).Hash.ToLowerInvariant() -ne $expectedCheckpointSourceSha) {
	throw "Sanitized observer workspace does not contain the exact authorized untrusted R5 candidate."
}
$requiredFragments = @("observer-helpers", "observer-build-view", "observer-apply-event", "observer-render", "observer-html", "observer-index", "observer-tests")
$actualFragments = @($spec.turns | ForEach-Object { $_.workUnitId })
if (($actualFragments -join ",") -ne ($requiredFragments -join ",")) {
	throw "Observer responsibility fragments must separate helpers, buildObserverView, applyJournalEvent, render, HTML, index and tests."
}
foreach ($turn in @($spec.turns)) {
	if (@($turn.partialCriteria).Count -lt 1) { throw "Observer work unit missing partial criteria: $($turn.workUnitId)" }
}
if ($plan.uiDecisions.visualSpecification.concept -notmatch "PODA Cockpit operational panel in neon.*Gentle Shell" -or
	$plan.uiDecisions.visualSpecification.layout.mainAreaWidthApproxPct -ne 70 -or
	$plan.uiDecisions.visualSpecification.layout.sidePanelWidthApproxPct -ne 30 -or
	$plan.uiDecisions.visualSpecification.visualReview.humanUsabilityApprovalRequired -ne $true -or
	$plan.uiDecisions.visualSpecification.visualReview.separateFromFunctionalVerdict -ne $true) {
	throw "Observer approved PODA Cockpit visual specification was not preserved."
}
if ($plan.sanitizedWorkspace.valid -ne $true -or
	$plan.sanitizedWorkspace.derivedDataClass -ne "D0" -or
	@($plan.sanitizedWorkspace.scanFindings).Count -ne 0) {
	throw "Bound observer sanitized workspace is not valid D0."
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
	missionFile = $missionPath
	activationTemplateFile = $activationPath
	missionSpecSha256 = $missionSha
	activationTemplateSha256 = $activationSha
	policySha256 = $plan.policySha256
	reasoningProfileId = $plan.reasoningProfile.profileId
	requestedEffort = "off"
	endpointReasoningEffortAcceptance = "supported"
	effectiveEffortObservability = "unknown"
	endpointObservationEvidenceManifestSha256 = $expectedManifestSha
	budgetMaxTurns = 8
	budgetMaxGrossTokens = 400000
	budgetMaxNewTokens = 80000
	workUnitPlan = $plan.workUnitPlan
	submitCommand = $plan.submitCommand
	offlineRehearsalScript = $plan.offlineRehearsalScript
	offlineRehearsalNote = $plan.offlineRehearsalNote
	untrustedCandidateCheckpoint = $plan.untrustedCandidateCheckpoint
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
Write-Output "  reasoning profile: $($plan.reasoningProfile.profileId) (HTTP acceptance supported for off only by Probe 002 manifest $expectedManifestSha; effective internal effort unknown; other efforts/providers not extrapolated)"
Write-Output "  work units: 7 responsibility fragments planned within 8 attempts (1 corrective attempt reserved)"
Write-Output "  submitCommand: $($plan.submitCommand)"
Write-Output "  offline rehearsal (fictitious fixtures): $($plan.offlineRehearsalScript)"
Write-Output "No real authorization was created and the mission was not run."
