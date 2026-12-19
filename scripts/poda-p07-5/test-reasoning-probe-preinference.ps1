# PODA v0.1 - integral pre-inference test of the Reasoning Probe 002 operator procedure.
# Runs the real procedure through preflight, binding, budget approval and external authorization
# validation with a FICTITIOUS credential and an offline quota/billing fixture, then stops before
# mission execution. Tests date/canonical-hash/authorization helpers under the requested culture.
param(
	[string]$Worktree = "C:\Users\elmas\cross-cli-worktrees\issue-795-stock-capsule",
	[string]$ApprovedRevision = "",
	[string]$ProcedurePath = "",
	[string]$Culture = "en-US",
	[string]$BaselinePreparedDir = "",
	[string]$OperatorId = "operator-preinference-test",
	[string]$AuthorizationReference = "PODA-REASONING-WRITE-PROBE-002",
	[string]$RunId = "poda-reasoning-write-probe-20261215-02"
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
$short = $ApprovedRevision.Substring(0, 7)
if ([string]::IsNullOrWhiteSpace($ProcedurePath)) {
	$ProcedurePath = Join-Path $HOME "poda-runs\p07-5\reasoning-probe\first-real-reasoning-probe-002.ps1"
}
if (-not (Test-Path -LiteralPath $ProcedurePath)) { throw "Procedure not found: $ProcedurePath" }
$ProcedurePath = (Resolve-Path -LiteralPath $ProcedurePath).Path

$cliEntry = Join-Path $Worktree "dist\src\cli.js"
if (-not (Test-Path -LiteralPath $cliEntry)) { throw "Worktree CLI missing: $cliEntry" }
$piPackage = Join-Path $env:APPDATA "npm\node_modules\@earendil-works\pi-coding-agent"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("poda-preinference-" + $Culture + "-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
	if ([string]::IsNullOrWhiteSpace($BaselinePreparedDir)) {
		$BaselinePreparedDir = Join-Path $tempRoot "baseline"
		$prepareOut = & node $cliEntry poda mission prepare-reasoning-probe --approved-revision $ApprovedRevision --source $Worktree --pi-package $piPackage --output $BaselinePreparedDir --json
		if ($LASTEXITCODE -ne 0) { throw "Baseline prepare-reasoning-probe failed with exit $LASTEXITCODE." }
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
		if ($Prompt -match '^Type exactly APPROVE-REASONING-WRITE-PROBE-002-BUDGET') {
			return 'APPROVE-REASONING-WRITE-PROBE-002-BUDGET'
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
	$authorizationPath = Join-Path $outputRoot "bound\reasoning-write-probe.authorization.json"
	$authorizationValidationPath = Join-Path $outputRoot "bound\authorization-validation.json"
	foreach ($required in @($preflightPath, $bindingPath, $authorizationPath, $authorizationValidationPath)) {
		if (-not (Test-Path -LiteralPath $required)) { throw "Pre-inference artifact missing: $required" }
	}
	if (Test-Path -LiteralPath (Join-Path $outputRoot "missions")) { throw "Pre-inference test must stop before mission execution (missions dir exists)." }
	if (Test-Path -LiteralPath (Join-Path $outputRoot "mission-run-transcript.log")) { throw "Pre-inference test must stop before mission execution (transcript exists)." }

	$preflight = Get-Content -LiteralPath $preflightPath -Raw | ConvertFrom-Json
	$plan = Get-Content -LiteralPath (Join-Path $outputRoot "bound\poda-reasoning-write-probe-d0.plan.json") -Raw | ConvertFrom-Json
	$missionPath = Join-Path $outputRoot "bound\poda-reasoning-write-probe-d0.mission.json"
	$activationPath = Join-Path $outputRoot "bound\poda-reasoning-write-probe-d0.activation-template.json"
	$validation = Get-Content -LiteralPath $authorizationValidationPath -Raw | ConvertFrom-Json
	$authDoc = Get-Content -LiteralPath $authorizationPath -Raw | ConvertFrom-Json
	$missionSha = (Get-FileHash -LiteralPath $missionPath -Algorithm SHA256).Hash.ToLowerInvariant()
	if ($validation.status -ne "prepared") { throw "Authorization validation status mismatch." }
	if ($validation.runId -ne $RunId -or $validation.operatorId -ne $OperatorId -or $validation.authorizationReference -ne $AuthorizationReference) { throw "Authorization validation binding mismatch." }
	if ($validation.missionSpecSha256 -ne $missionSha) { throw "Authorization validation mission hash mismatch." }
	if ($validation.policySha256 -ne $plan.policySha256) { throw "Authorization validation policy hash mismatch." }
	if ($validation.credentialPersisted -ne $false) { throw "Authorization validation did not confirm credentialPersisted=false." }
	if ($validation.credentialFingerprintSha256 -ne $expectedFingerprint) { throw "Authorization validation credential fingerprint mismatch." }
	if ($preflight.canonicalRegistry.validatedDynamicIntegrity -ne $true) { throw "Dynamic registry integrity was not validated." }
	if ($authDoc.authorization.authorizationId -ne "live-auth-$RunId") { throw "AuthorizationId mismatch." }
	if ($authDoc.authorization.serviceWindowProvenance -ne "service_window_unpinned" -or $authDoc.authorization.modelRevisionAttribution -ne "none") { throw "Provenance/attribution constraints changed." }
	if (Test-Path -LiteralPath (Join-Path $outputRoot "bound\poda-reasoning-write-probe-d0.mission.json")) {
		$spec = Get-Content -LiteralPath (Join-Path $outputRoot "bound\poda-reasoning-write-probe-d0.mission.json") -Raw | ConvertFrom-Json
		if ($spec.executor.reasoning.requested.effort -ne "off" -or $spec.executor.reasoning.requested.wireParameter.value -ne "off") { throw "Probe 002 CommandCode off mapping mismatch." }
		if ($spec.executor.reasoning.capabilities.verified.endpointReasoningEffortAcceptance -ne "supported") { throw "Off endpoint acceptance evidence mismatch." }
		if ($spec.executor.reasoning.requested.wireParameter.status -ne "verified_supported") { throw "Off wire parameter status mismatch." }
		$evidence = $spec.executor.reasoning.capabilities.verified.endpointObservationEvidence
		if ($null -eq $evidence -or $evidence.effectiveInternalEffort -ne "unknown" -or $evidence.generalModelReasoningCapabilityDemonstrated -ne $false -or $evidence.otherEffortValuesTested -ne $false -or $evidence.preservedEvidenceManifestSha256 -ne "08d82b9943e2aeaabc6a24492f1efcb792be0b3bed6550260f5781fa4172496c") { throw "Off endpoint evidence boundary mismatch." }
	}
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
		operatorId = $OperatorId
		authorizationReference = $AuthorizationReference
		runId = $RunId
		missionSpecSha256 = $missionSha
		activationTemplateSha256 = (Get-FileHash -LiteralPath $activationPath -Algorithm SHA256).Hash.ToLowerInvariant()
		authorizationId = $authDoc.authorization.authorizationId
		issuedAt = $validation.issuedAt
		expiresAt = $validation.expiresAt
		policySha256 = $validation.policySha256
		credentialFingerprintSha256 = $validation.credentialFingerprintSha256
		credentialPersisted = $validation.credentialPersisted
		registrySha256 = $registryShaAfter
		missionExecuted = $false
		missionsDirAbsent = $true
		outputRoot = $outputRoot
	} | ConvertTo-Json -Depth 6
} finally {
	if ($null -ne $fakeCredential) { $fakeCredential = $null }
}
