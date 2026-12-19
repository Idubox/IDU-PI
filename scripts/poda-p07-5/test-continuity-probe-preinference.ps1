# PODA v0.1 - integral pre-inference test of the Economic Continuity Probe operator procedure.
# Runs the real procedure through preflight, binding, budget approval and external authorization
# validation with a FICTITIOUS credential and an offline quota/billing fixture, then stops before
# mission execution. Uses the real dynamic canonical registry and leaves authorization inactive.
param(
	[string]$Worktree = "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule",
	[string]$ApprovedRevision = "",
	[string]$ProcedurePath = "",
	[string]$Culture = "en-US",
	[string]$BaselinePreparedDir = "",
	[string]$OperatorId = "operator-continuity-preinference-test",
	[string]$AuthorizationReference = "PODA-ECONOMIC-CONTINUITY-PROBE-002-PREINFERENCE",
	[string]$RunId = "poda-economic-continuity-probe-002-preinference"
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
	$ProcedurePath = Join-Path $HOME "poda-runs\p07-5\economic-continuity-probe\first-real-economic-continuity-probe-002.ps1"
}
if (-not (Test-Path -LiteralPath $ProcedurePath)) { throw "Procedure not found: $ProcedurePath" }
$ProcedurePath = (Resolve-Path -LiteralPath $ProcedurePath).Path

$cliEntry = Join-Path $Worktree "dist\src\cli.js"
if (-not (Test-Path -LiteralPath $cliEntry)) { throw "Worktree CLI missing: $cliEntry" }
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("poda-continuity-preinference-" + $Culture + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
	if ([string]::IsNullOrWhiteSpace($BaselinePreparedDir)) {
		$BaselinePreparedDir = Join-Path $tempRoot "baseline"
		$prepareOut = & node $cliEntry poda mission prepare-continuity-probe --approved-revision $ApprovedRevision --source $Worktree --pi-package $piPackage --output $BaselinePreparedDir --json
		if ($LASTEXITCODE -ne 0) { throw "Baseline prepare-continuity-probe failed with exit $LASTEXITCODE." }
		$baselinePlan = Get-Content -LiteralPath (Join-Path $BaselinePreparedDir "poda-economic-continuity-probe-002-d0.plan.json") -Raw | ConvertFrom-Json
		if ($baselinePlan.status -ne "prepared_pending_operator_authorization") { throw "Baseline prepare did not remain inactive pending operator authorization." }
	}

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
	$outputRoot = Join-Path $tempRoot "run"
	$fakeCredential = "FAKE_COMMANDCODE_CREDENTIAL_PREINFERENCE_" + [guid]::NewGuid().ToString("N")
	$expectedFingerprint = ([System.BitConverter]::ToString(
		[System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($fakeCredential))
	) -replace '-', '').ToLowerInvariant()

	# Override Read-Host only for this test process so the real procedure's prompts receive
	# the exact budget phrase and a fictitious SecureString credential in memory.
	function Read-Host {
		param(
			[switch]$AsSecureString,
			[Parameter(Position = 0)][string]$Prompt = ""
		)
		if ($Prompt -match '^Type exactly APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET') {
			return 'APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET'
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
	$authorizationPath = Join-Path $outputRoot "bound\economic-continuity-probe-002.authorization.json"
	$authorizationValidationPath = Join-Path $outputRoot "bound\authorization-validation.json"
	foreach ($required in @($preflightPath, $bindingPath, $authorizationPath, $authorizationValidationPath)) {
		if (-not (Test-Path -LiteralPath $required)) { throw "Pre-inference artifact missing: $required" }
	}
	if (Test-Path -LiteralPath (Join-Path $outputRoot "missions")) { throw "Pre-inference test must stop before mission execution (missions dir exists)." }
	if (Test-Path -LiteralPath (Join-Path $outputRoot "mission-run-transcript.log")) { throw "Pre-inference test must stop before mission execution (transcript exists)." }

	$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json
	$plan = Get-Content -LiteralPath (Join-Path $outputRoot "bound\poda-economic-continuity-probe-002-d0.plan.json") -Raw | ConvertFrom-Json
	$missionPath = Join-Path $outputRoot "bound\poda-economic-continuity-probe-002-d0.mission.json"
	$activationPath = Join-Path $outputRoot "bound\poda-economic-continuity-probe-002-d0.activation-template.json"
	$validation = Get-Content -LiteralPath $authorizationValidationPath -Raw | ConvertFrom-Json
	$binding = Get-Content -LiteralPath $bindingPath -Raw | ConvertFrom-Json
	$authDoc = Get-Content -LiteralPath $authorizationPath -Raw | ConvertFrom-Json
	$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
	$activationSha = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
	$spec = Get-Content -LiteralPath $missionPath -Raw | ConvertFrom-Json
	if ($validation.status -ne "prepared") { throw "Authorization validation status mismatch." }
	if ($validation.runId -ne $RunId -or $validation.operatorId -ne $OperatorId -or $validation.authorizationReference -ne $AuthorizationReference) { throw "Authorization validation binding mismatch." }
	if ($validation.missionSpecSha256 -ne $missionSha) { throw "Authorization validation mission hash mismatch." }
	if ($validation.policySha256 -ne $plan.policySha256) { throw "Authorization validation policy hash mismatch." }
	if ($validation.credentialPersisted -ne $false) { throw "Authorization validation did not confirm credentialPersisted=false." }
	if ($validation.credentialFingerprintSha256 -ne $expectedFingerprint) { throw "Authorization validation credential fingerprint mismatch." }
	if ($preflight.canonicalRegistry.validatedDynamicIntegrity -ne $true) { throw "Dynamic registry integrity was not validated." }
	if ($preflight.preservedProbe002Evidence.manifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c" -or $preflight.preservedProbe002Evidence.allCopiesMatch -ne $true) { throw "Preserved Probe 002 evidence manifest check failed." }
	if ($preflight.preservedProbe001Evidence.manifestSha256 -ne "f2691bc191819213a496fbf7459b794f38570eedb32281306d82f6e098f5498c" -or $preflight.preservedProbe001Evidence.allCopiesMatch -ne $true -or $preflight.preservedProbe001Evidence.fileCount -ne 54) { throw "Preserved Probe 001 failure evidence manifest check failed." }
	if ($preflight.r5CandidateCheckpoint.status -ne "unapproved_candidate_checkpoint" -or $preflight.r5CandidateCheckpoint.untrusted -ne $true -or $preflight.r5CandidateCheckpoint.appliedToRepository -ne $false -or $preflight.r5CandidateCheckpoint.authorizationReactivated -ne $false) { throw "R5 candidate checkpoint preservation flags changed." }
	if ($preflight.baselinePrepared.status -ne "prepared_pending_operator_authorization" -or $preflight.baselinePrepared.pressureClassification -ne "experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption" -or $preflight.baselinePrepared.behavioralAcceptanceCommandId -ne "continuity-final-acceptance" -or $preflight.baselinePrepared.unit1PromptBytes -le 4000) { throw "Baseline economic-continuity contract preflight mismatch." }
	if ($binding.status -ne "operator_binding_validated_inactive" -or $binding.realAuthorizationCreated -ne $false -or $binding.budgetAuthorized -ne $false) { throw "Binding validation did not remain inactive/unapproved." }
	if ($plan.status -ne "prepared_inactive_ready_for_activation" -or $plan.missionId -ne "poda-economic-continuity-probe-002-d0" -or $plan.approvalPhrase -ne "APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET") { throw "Bound plan status/approval metadata mismatch." }
	if ($plan.missionSpecSha256 -ne $missionSha -or $plan.activationTemplateSha256 -ne $activationSha) { throw "Definitive bound hashes mismatch." }
	if ($plan.operatorId -ne $OperatorId -or $plan.authorizationReference -ne $AuthorizationReference -or $spec.authorization.operatorId -ne $OperatorId -or $spec.authorization.authorizationReference -ne $AuthorizationReference) { throw "Bound operator/reference mismatch." }
	if ($plan.budget.maxTurns -ne 2 -or $plan.budget.maxGenerativeProcesses -ne 2 -or $plan.budget.maxGrossTokens -ne 50000 -or $plan.budget.maxNewTokens -ne 15000 -or $plan.budget.maxWallClockMs -ne 240000 -or $plan.budget.maxNativeActivityEvents -ne 40 -or $plan.budget.maxAdditionalUsd -ne 0 -or $plan.budget.providerCaps.commandcode.max5hPp -ne 1 -or $plan.budget.providerCaps.commandcode.maxWeeklyPp -ne 0.5 -or $plan.budget.reserve5hPct -ne 20 -or $plan.budget.reserveWeeklyPct -ne 25) { throw "Bound budget changed from the explicit unchanged budget." }
	if ($spec.executor.reasoning.requested.effort -ne "off" -or $spec.executor.reasoning.requested.wireParameter.value -ne "off" -or $spec.executor.reasoning.requested.wireParameter.status -ne "verified_supported" -or $spec.executor.reasoning.capabilities.verified.endpointReasoningEffortAcceptance -ne "supported" -or $spec.executor.reasoning.capabilities.verified.effectiveEffortObservability -ne "unknown") { throw "Bound Probe 002 CommandCode off profile mismatch." }
	$evidence = $spec.executor.reasoning.capabilities.verified.endpointObservationEvidence
	if ($null -eq $evidence -or $evidence.probeRunId -ne "poda-reasoning-write-probe-20261215-02" -or $evidence.effectiveInternalEffort -ne "unknown" -or $evidence.generalModelReasoningCapabilityDemonstrated -ne $false -or $evidence.otherEffortValuesTested -ne $false -or $evidence.otherProvidersTested -ne $false -or $evidence.preservedEvidenceManifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c") { throw "Off endpoint evidence boundary mismatch." }
	$behavioral = @($spec.verification.criteria.commands | Where-Object { $_.id -eq "continuity-final-acceptance" })
	if ($behavioral.Count -ne 1 -or -not ([string]$behavioral[0].args[1]).Contains("PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK") -or -not ([string]$behavioral[0].args[1]).Contains("PART_B behavioral continuation invalid")) { throw "Behavioral independent acceptance not bound." }
	if ($spec.turns.Count -ne 2 -or $spec.turns[0].workUnitId -ne "continuity-part-a" -or $spec.turns[1].workUnitId -ne "continuity-final" -or @($spec.turns[0].partialCriteria).Count -lt 1 -or @($spec.turns[1].partialCriteria).Count -lt 1) { throw "Two-turn partial criteria contract mismatch." }
	if ($spec.turns[0].prompt -notmatch "PART_A: status=partial" -or $spec.turns[1].prompt -notmatch "CONTINUITY_OK: final=true; preserved=PART_A,PART_B" -or $spec.turns[1].prompt -notmatch "Do not reconstruct the file from scratch" -or $spec.turns[0].prompt -notmatch "Experimental neutral assignment context carried with work unit 1" -or $spec.turns[0].prompt -notmatch "Do not read any file before writing") { throw "Continuation protocol or boundary-pressure prompt mismatch." }
	if ($spec.contextAdministration.enabled -ne $true -or @($spec.contextAdministration.mandatoryInstructions).Count -ne 4) { throw "Context administration/mandatory instructions mismatch." }
	if ($spec.upstream.mode -ne "real_provider" -or $spec.upstream.activation -ne $null) { throw "Bound probe must remain real_provider and inactive." }
	if ($authDoc.authorization.authorizationId -ne "live-auth-$RunId") { throw "AuthorizationId mismatch." }
	if ($authDoc.authorization.serviceWindowProvenance -ne "service_window_unpinned" -or $authDoc.authorization.modelRevisionAttribution -ne "none" -or $authDoc.authorization.policyPromotionAllowed -ne $false) { throw "Provenance/attribution constraints changed." }
	if ($authDoc.activation.provider.provider -ne "commandcode" -or $authDoc.activation.provider.modelAlias -ne "deepseek/deepseek-v4.1-flash" -or $authDoc.activation.provider.harnessVersion -ne "1.10.0") { throw "Activation provider/model identity mismatch." }
	if ($authDoc.activation.provider.credentialFingerprintSha256 -ne $expectedFingerprint) { throw "Activation credential fingerprint mismatch." }
	$registryShaAfter = if (Test-Path -LiteralPath $registryPath) {
		(Get-FileHash -LiteralPath $registryPath -Algorithm SHA256).Hash.ToLowerInvariant()
	} else { $null }
	if ($registryShaBefore -ne $registryShaAfter) { throw "Canonical registry changed during pre-inference test." }
	if ($binding.pressureClassification -ne "experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption") { throw "Pressure classification mismatch." }
	if ((@($preflight.baselinePrepared.executorTools) -join ",") -ne "write,edit") { throw "Baseline executor tools must be write/edit only." }
	if ((@($spec.workspace.initialFiles.PSObject.Properties.Name) -join ",") -ne "README.md") { throw "Baseline workspace must contain only README.md." }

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
		procedureSha256 = (Get-FileHash -LiteralPath $ProcedurePath -Algorithm SHA256).Hash.ToLowerInvariant()
		operatorId = $OperatorId
		authorizationReference = $AuthorizationReference
		runId = $RunId
		missionId = $plan.missionId
		missionSpecSha256 = $missionSha
		activationTemplateSha256 = $activationSha
		policySha256 = $validation.policySha256
		authorizationId = $authDoc.authorization.authorizationId
		issuedAt = $validation.issuedAt
		expiresAt = $validation.expiresAt
		credentialFingerprintSha256 = $validation.credentialFingerprintSha256
		credentialPersisted = $validation.credentialPersisted
		registrySha256 = $registryShaAfter
		registryDynamicIntegrity = $preflight.canonicalRegistry.validatedDynamicIntegrity
		preservedProbe002ManifestSha256 = $preflight.preservedProbe002Evidence.manifestSha256
		probe002OffProfilePreserved = $true
		r5CandidateCheckpointId = $preflight.r5CandidateCheckpoint.checkpointId
		r5CandidateCheckpointUntrustedUnapplied = $true
		budget = $plan.budget
		approvalPhrase = $plan.approvalPhrase
		behavioralAcceptanceCommandId = $behavioral[0].id
		contextAdministrationEnabled = $spec.contextAdministration.enabled
		pressureClassification = $binding.pressureClassification
		missionExecuted = $false
		missionsDirAbsent = $true
		outputRoot = $outputRoot
	} | ConvertTo-Json -Depth 8
} finally {
	if ($null -ne $fakeCredential) { $fakeCredential = $null }
}
