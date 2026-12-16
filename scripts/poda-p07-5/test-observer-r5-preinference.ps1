# PODA v0.1 - integral pre-inference test of the R5 Observer operator procedure.
# Runs the real procedure through preflight, operator binding, budget approval and external
# authorization validation with a FICTITIOUS credential and an offline quota/billing fixture,
# then stops before mission execution. Tests date/canonical-hash/authorization helpers under the
# requested culture and verifies the bounded Probe 002 off profile evidence, budget, policy,
# hashes, build identity and registry anchors. No real authorization, no inference, no R5 run.
param(
	[string]$Worktree = "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule",
	[string]$ApprovedRevision = "",
	[string]$ProcedurePath = "",
	[string]$Culture = "en-US",
	[string]$BaselinePreparedDir = "",
	[string]$OperatorId = "operator-r5-preinference-test",
	[string]$AuthorizationReference = "PODA-SELFDEV-OBSERVER-005",
	[string]$RunId = "poda-first-selfdev-observer-20261215-05"
)

$ErrorActionPreference = "Stop"
if (Get-Variable PSNativeCommandUseErrorActionPreference -ErrorAction SilentlyContinue) {
	$PSNativeCommandUseErrorActionPreference = $false
}
$cultureInfo = [System.Globalization.CultureInfo]::new($Culture)
[System.Threading.Thread]::CurrentThread.CurrentCulture = $cultureInfo
[System.Threading.Thread]::CurrentThread.CurrentUICulture = $cultureInfo
[System.Globalization.CultureInfo]::DefaultThreadCurrentCulture = $cultureInfo
[System.Globalization.CultureInfo]::DefaultThreadCurrentUICulture = $cultureInfo

$Worktree = (Resolve-Path -LiteralPath $Worktree).Path
if ([string]::IsNullOrWhiteSpace($ApprovedRevision)) {
	$ApprovedRevision = (& git -C $Worktree rev-parse HEAD).Trim().ToLowerInvariant()
}
if ($ApprovedRevision -notmatch "^[0-9a-f]{40}$") { throw "ApprovedRevision must be a full 40-hex SHA." }
if ([string]::IsNullOrWhiteSpace($ProcedurePath)) {
	$ProcedurePath = Join-Path $HOME "poda-runs\p07-5\selfdev-observer\first-real-observer-r5-procedure.ps1"
}
if (-not (Test-Path -LiteralPath $ProcedurePath)) { throw "Procedure not found: $ProcedurePath" }
$ProcedurePath = (Resolve-Path -LiteralPath $ProcedurePath).Path
$procedureSha256 = (Get-FileHash -LiteralPath $ProcedurePath -Algorithm SHA256).Hash.ToLowerInvariant()

$cliEntry = Join-Path $Worktree "dist\src\cli.js"
if (-not (Test-Path -LiteralPath $cliEntry)) { throw "Worktree CLI missing: $cliEntry" }
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("poda-r5-preinference-" + $Culture + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

$fakeCredential = $null
try {
	if ([string]::IsNullOrWhiteSpace($BaselinePreparedDir)) {
		$BaselinePreparedDir = Join-Path $tempRoot "baseline"
		$prepareOut = & node $cliEntry poda mission prepare `
			--approved-revision $ApprovedRevision `
			--source $Worktree `
			--dependencies (Join-Path $Worktree "node_modules") `
			--pi-package $piPackage `
			--output $BaselinePreparedDir `
			--json
		if ($LASTEXITCODE -ne 0) { throw "Baseline prepare failed with exit $LASTEXITCODE." }
	}
	$BaselinePreparedDir = (Resolve-Path -LiteralPath $BaselinePreparedDir).Path

	$now = [DateTimeOffset]::UtcNow
	$capturedAt = $now.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
	$resetsAt = $now.AddDays(4).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
	$quota = [ordered]@{
		source = "cmdc"
		harness = "commandcode"
		billingModel = "plan"
		plan = $null
		meters = [ordered]@{
			plan = [ordered]@{
				id = "plan"
				label = "credits"
				windows = [ordered]@{
					"5h" = [ordered]@{ remainingPercent = 80; resetsAt = $null; resetsInSeconds = $null; windowSeconds = 18000 }
					week = [ordered]@{ remainingPercent = 70; resetsAt = $resetsAt; resetsInSeconds = 345600; windowSeconds = 604800 }
				}
			}
		}
		capturedAt = $capturedAt
		stale = $false
		unknownReason = $null
	}
	$gate = [ordered]@{
		safe = $true
		reason = $null
		remaining5hPct = 80
		remainingWeeklyPct = 70
		billing = [ordered]@{
			capturedAt = $capturedAt
			httpStatus = 200
			purchasedCredits = 0
			monthlyCredits = 30
			freeCredits = 0
			belowThreshold = $false
			windowLimitsLimited = $true
			fiveHourUsed = 2
			fiveHourCap = 14
			weeklyUsed = 10
			weeklyCap = 35
		}
	}
	$fixtureFile = Join-Path $tempRoot "offline-fixture.json"
	@{
		quotaSnapshots = @($quota)
		billingGates = @($gate)
	} | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $fixtureFile -Encoding UTF8

	$registryPath = Join-Path $HOME ".idu\poda\live-authorization-registry.json"
	$registryShaBefore = if (Test-Path -LiteralPath $registryPath) {
		(Get-FileHash -LiteralPath $registryPath -Algorithm SHA256).Hash.ToLowerInvariant()
	} else { $null }
	$registryCountBefore = if (Test-Path -LiteralPath $registryPath) {
		@((Get-Content -LiteralPath $registryPath -Raw | ConvertFrom-Json).used).Count
	} else { $null }
	$outputRoot = Join-Path $tempRoot "run"
	$fakeCredential = "FAKE_COMMANDCODE_CREDENTIAL_R5_PREINFERENCE_" + [guid]::NewGuid().ToString("N")
	$expectedFingerprint = ([System.BitConverter]::ToString(
		[System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($fakeCredential))
	) -replace '-', '').ToLowerInvariant()

	# Override Read-Host only for this test process so the real procedure's prompts receive
	# the exact R5 budget phrase and a fictitious SecureString credential in memory.
	function Read-Host {
		param(
			[switch]$AsSecureString,
			[Parameter(Position = 0)][string]$Prompt = ""
		)
		if ($Prompt -match '^Type exactly APPROVE-FIRST-SELFDEV-OBSERVER-R5-BUDGET') {
			return 'APPROVE-FIRST-SELFDEV-OBSERVER-R5-BUDGET'
		}
		if ($AsSecureString) {
			return (ConvertTo-SecureString -String $fakeCredential -AsPlainText -Force)
		}
		if ($Prompt -match 'Operator id') { return $OperatorId }
		throw "Unexpected Read-Host prompt in pre-inference test: $Prompt"
	}

	. $ProcedurePath `
		-Worktree $Worktree `
		-ApprovedRevision $ApprovedRevision `
		-OperatorId $OperatorId `
		-AuthorizationReference $AuthorizationReference `
		-RunId $RunId `
		-OutputRoot $outputRoot `
		-BaselinePreparedDir $BaselinePreparedDir `
		-OfflineFixturePath $fixtureFile `
		-PreInferenceTestOnly

	$preflightPath = Join-Path $outputRoot "preflight-report.json"
	$bindingPath = Join-Path $outputRoot "bound\operator-binding-validation.json"
	$authorizationPath = Join-Path $outputRoot "bound\observer-r5.authorization.json"
	$authorizationValidationPath = Join-Path $outputRoot "bound\authorization-validation.json"
	foreach ($required in @($preflightPath, $bindingPath, $authorizationPath, $authorizationValidationPath)) {
		if (-not (Test-Path -LiteralPath $required)) { throw "Pre-inference artifact missing: $required" }
	}
	if (Test-Path -LiteralPath (Join-Path $outputRoot "missions")) { throw "Pre-inference test must stop before mission execution (missions dir exists)." }
	if (Test-Path -LiteralPath (Join-Path $outputRoot "mission-run-transcript.log")) { throw "Pre-inference test must stop before mission execution (transcript exists)." }

	$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json
	$binding = Get-Content -LiteralPath $bindingPath -Raw | ConvertFrom-Json
	$plan = Get-Content -LiteralPath (Join-Path $outputRoot "bound\poda-first-selfdev-readonly-observer.plan.json") -Raw | ConvertFrom-Json
	$missionPath = Join-Path $outputRoot "bound\poda-first-selfdev-readonly-observer.mission.json"
	$activationPath = Join-Path $outputRoot "bound\poda-first-selfdev-readonly-observer.activation-template.json"
	$validation = Get-Content -LiteralPath $authorizationValidationPath -Raw | ConvertFrom-Json
	$authDoc = Get-Content -LiteralPath $authorizationPath -Raw | ConvertFrom-Json
	$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
	$activationSha = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
	$spec = Get-Content -LiteralPath $missionPath -Raw | ConvertFrom-Json
	$activation = Get-Content -LiteralPath $activationPath -Raw | ConvertFrom-Json

	if ($preflight.canonicalRegistry.validatedDynamicIntegrity -ne $true) { throw "Dynamic registry integrity was not validated." }
	if (@($preflight.canonicalRegistry.requiredHistoricalAnchors) -notcontains "poda-reasoning-write-probe-20261215-02") { throw "Probe 002 registry anchor missing from preflight report." }
	if ($preflight.canonicalRegistry.usedCount -ne $registryCountBefore) { throw "Preflight registry usedCount mismatch." }
	if ($preflight.newRunId -ne $RunId -or $preflight.newAuthorizationReference -ne $AuthorizationReference) { throw "Preflight reserved identifiers mismatch." }
	if ($preflight.preservedProbe002Evidence.manifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c" -or $preflight.preservedProbe002Evidence.allCopiesMatch -ne $true) { throw "Preserved Probe 002 evidence manifest check failed." }
	if ($preflight.baselinePrepared.status -notin @("prepared_pending_operator_authorization", "prepared_inactive_ready_for_activation")) { throw "Baseline plan must remain inactive-prepared." }

	if ($binding.status -ne "operator_binding_validated_inactive" -or $binding.realAuthorizationCreated -ne $false -or $binding.budgetAuthorized -ne $false) { throw "Operator binding validation status mismatch." }
	if ($binding.missionSpecSha256 -ne $missionSha -or $binding.activationTemplateSha256 -ne $activationSha) { throw "Operator binding hashes mismatch." }
	if ($binding.endpointReasoningEffortAcceptance -ne "supported" -or $binding.effectiveEffortObservability -ne "unknown") { throw "Operator binding reasoning boundary mismatch." }
	if ($binding.endpointObservationEvidenceManifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c") { throw "Operator binding probe evidence manifest mismatch." }

	if ($plan.status -ne "prepared_inactive_ready_for_activation") { throw "Bound plan status mismatch." }
	if ($plan.operatorLinked -ne $true -or $plan.operatorId -ne $OperatorId -or $plan.authorizationReference -ne $AuthorizationReference) { throw "Bound plan operator/reference mismatch." }
	if ($plan.missionSpecSha256 -ne $missionSha -or $plan.activationTemplateSha256 -ne $activationSha) { throw "Definitive bound hashes mismatch." }
	if ($plan.policy.policyVersion -ne "poda-observer-readonly/v1" -or $plan.policy.observerIsReadOnly -ne $true -or $plan.policy.observerConsumesInference -ne $false) { throw "Observer policy mismatch." }
	if ($plan.budget.maxTurns -ne 8 -or $plan.budget.maxGenerativeProcesses -ne 8 -or $plan.budget.maxGrossTokens -ne 400000 -or $plan.budget.maxNewTokens -ne 80000 -or $plan.budget.maxWallClockMs -ne 900000 -or $plan.budget.maxNativeActivityEvents -ne 120 -or $plan.budget.maxAdditionalUsd -ne 0 -or $plan.budget.providerCaps.commandcode.max5hPp -ne 5 -or $plan.budget.providerCaps.commandcode.maxWeeklyPp -ne 2 -or $plan.budget.reserve5hPct -ne 20 -or $plan.budget.reserveWeeklyPct -ne 25) { throw "Observer budget differs from preserved budget." }
	if ($spec.missionContract.budget.maxTurns -ne 8 -or $spec.missionContract.budget.maxGrossTokens -ne 400000 -or $spec.missionContract.budget.maxNewTokens -ne 80000 -or $spec.missionContract.budget.maxWallClockMs -ne 900000 -or $spec.missionContract.budget.maxNativeActivityEvents -ne 120 -or $spec.missionContract.budget.maxAdditionalUsd -ne 0) { throw "Observer mission contract budget mismatch." }
	if ($spec.executor.maxOutputTokensPerRequest -ne 8192 -or $plan.outputLimit.maxOutputTokensPerRequest -ne 8192 -or $plan.outputLimit.scope -ne "per_request_policy_ceiling_not_a_verified_model_capability") { throw "Observer output ceiling mismatch." }

	$reasoning = $spec.executor.reasoning
	$verified = $reasoning.capabilities.verified
	$evidence = $verified.endpointObservationEvidence
	$statuses = @($evidence.httpStatuses)
	$reasoningTokens = @($evidence.reportedReasoningTokens)
	$unknown = @($reasoning.capabilities.unknown)
	if ($reasoning.requested.effort -ne "off" -or $reasoning.requested.wireParameter.field -ne "reasoning_effort" -or $reasoning.requested.wireParameter.value -ne "off" -or $reasoning.requested.wireParameter.status -ne "verified_supported") { throw "Observer off reasoning request mismatch." }
	if ($verified.endpointReasoningEffortAcceptance -ne "supported" -or $verified.effectiveEffortObservability -ne "unknown" -or $verified.modelReasoning -ne "unknown" -or $verified.reasoningEffortParameter -ne "supported" -or $null -ne $verified.supportedEfforts) { throw "Observer reasoning capability boundary mismatch." }
	if ($null -eq $evidence -or $evidence.probeRunId -ne "poda-reasoning-write-probe-20261215-02" -or $evidence.provider -ne "commandcode" -or $evidence.harness -ne "pi" -or $evidence.harnessVersion -ne "1.10.0" -or $evidence.model -ne "deepseek/deepseek-v4.1-flash" -or $evidence.endpoint -ne "https://api.commandcode.ai/provider/v1/chat/completions" -or $evidence.observedDate -ne "2026-12-15" -or $evidence.approvedRevision -ne "ff0eaf3f3df5da8b3cd4fb33a7fd327b366d0add" -or $evidence.requestsObserved -ne 2 -or $statuses.Count -ne 2 -or $statuses[0] -ne 200 -or $statuses[1] -ne 200 -or $evidence.wireParameter.field -ne "reasoning_effort" -or $evidence.wireParameter.value -ne "off" -or $evidence.wireParameter.acceptedHttp -ne $true -or $reasoningTokens.Count -ne 2 -or $reasoningTokens[0] -ne 0 -or $reasoningTokens[1] -ne 0 -or $evidence.observedBehavior -ne "compatible_with_reasoning_disabled_reported_tokens_zero" -or $evidence.effectiveInternalEffort -ne "unknown" -or $evidence.generalModelReasoningCapabilityDemonstrated -ne $false -or $evidence.otherEffortValuesTested -ne $false -or $evidence.otherProvidersTested -ne $false -or $evidence.preservedEvidenceManifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c") { throw "Observer Probe 002 off evidence mismatch." }
	foreach ($requiredUnknown in @("commandcode_effective_effort_observability", "commandcode_supported_effort_values", "commandcode_other_effort_value_acceptance", "commandcode_other_provider_capability", "effective_provider_effort")) {
		if ($unknown -notcontains $requiredUnknown) { throw "Observer reasoning unknown boundary missing: $requiredUnknown" }
	}
	if ($unknown -contains "commandcode_endpoint_reasoning_effort_acceptance") { throw "Observer off profile must not retain resolved endpoint acceptance unknown." }
	if ($spec.supervisedCycle.enabled -ne $true -or $spec.supervisedCycle.maxAttempts -ne 8 -or @($spec.turns).Count -ne 7 -or $plan.workUnitPlan.plannedTurns -ne 7 -or $plan.workUnitPlan.maxAttempts -ne 8 -or @($plan.workUnitPlan.turns).Count -ne 7 -or $spec.contextAdministration.enabled -ne $true) { throw "Observer work unit planning mismatch." }
	if ($spec.executor.tools -notcontains "read" -or $spec.executor.tools -notcontains "write" -or $spec.executor.tools -notcontains "edit") { throw "Observer tool set mismatch." }
	if ($plan.uiDecisions.visualSpecification.layout.mainAreaWidthApproxPct -ne 70 -or $plan.uiDecisions.visualSpecification.layout.sidePanelWidthApproxPct -ne 30 -or $plan.uiDecisions.visualSpecification.visualReview.humanUsabilityApprovalRequired -ne $true -or $plan.uiDecisions.visualSpecification.visualReview.separateFromFunctionalVerdict -ne $true) { throw "Approved visual specification mismatch." }

	if ($activation.operatorId -ne $OperatorId -or $activation.authorizationReference -ne $AuthorizationReference -or $activation.runId -ne "PENDING_RUN_ID" -or $activation.approvedRevisionSha -ne $ApprovedRevision -or $activation.policySha256 -ne $plan.policySha256) { throw "Activation template binding mismatch." }
	if ($validation.status -ne "prepared" -or $validation.runId -ne $RunId -or $validation.operatorId -ne $OperatorId -or $validation.authorizationReference -ne $AuthorizationReference) { throw "Authorization validation binding mismatch." }
	if ($validation.missionSpecSha256 -ne $missionSha -or $validation.policySha256 -ne $plan.policySha256) { throw "Authorization validation hash mismatch." }
	if ($validation.credentialPersisted -ne $false -or $validation.credentialFingerprintSha256 -ne $expectedFingerprint) { throw "Authorization validation credential boundary mismatch." }
	if ($authDoc.authorization.authorizationId -ne "live-auth-$RunId") { throw "AuthorizationId mismatch." }
	if ($authDoc.authorization.serviceWindowProvenance -ne "service_window_unpinned" -or $authDoc.authorization.modelRevisionAttribution -ne "none" -or $authDoc.authorization.policyPromotionAllowed -ne $false) { throw "Authorization provenance/attribution constraints changed." }
	if ($authDoc.activation.controls.serviceWindowProvenance -ne "service_window_unpinned" -or $authDoc.activation.controls.policyPromotionAllowed -ne $false -or $null -ne $authDoc.activation.controls.attributedModelRevision) { throw "Activation provenance/attribution constraints changed." }

	$registryShaAfter = if (Test-Path -LiteralPath $registryPath) {
		(Get-FileHash -LiteralPath $registryPath -Algorithm SHA256).Hash.ToLowerInvariant()
	} else { $null }
	if ($registryShaBefore -ne $registryShaAfter) { throw "Canonical registry changed during pre-inference test." }

	$secretHits = @()
	Get-ChildItem -LiteralPath $outputRoot -Recurse -File | ForEach-Object {
		try {
			$text = Get-Content -LiteralPath $_.FullName -Raw -ErrorAction Stop
			if ($text -and $text.Contains($fakeCredential)) { $secretHits += $_.FullName }
		} catch { }
	}
	if ($secretHits.Count -gt 0) { throw "Fictitious credential leaked into output: $($secretHits -join ', ')" }

	[ordered]@{
		status = "PRE_INFERENCE_TEST_PASS"
		culture = [System.Threading.Thread]::CurrentThread.CurrentCulture.Name
		approvedRevision = $ApprovedRevision
		procedurePath = $ProcedurePath
		procedureSha256 = $procedureSha256
		operatorId = $OperatorId
		authorizationReference = $AuthorizationReference
		runId = $RunId
		missionSpecSha256 = $missionSha
		activationTemplateSha256 = $activationSha
		authorizationId = $authDoc.authorization.authorizationId
		issuedAt = $validation.issuedAt
		expiresAt = $validation.expiresAt
		policySha256 = $validation.policySha256
		credentialFingerprintSha256 = $validation.credentialFingerprintSha256
		credentialPersisted = $validation.credentialPersisted
		registrySha256 = $registryShaAfter
		registryUsedCount = $preflight.canonicalRegistry.usedCount
		profileEvidenceManifestSha256 = $evidence.preservedEvidenceManifestSha256
		visualReviewSeparate = $true
		missionExecuted = $false
		missionsDirAbsent = $true
		outputRoot = $outputRoot
	} | ConvertTo-Json -Depth 6
} finally {
	if ($null -ne $fakeCredential) { $fakeCredential = $null }
}
