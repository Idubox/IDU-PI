# PODA v0.1 - verified operational helpers reused by operator procedures.
# Extracted from the R2/R3/R4 verified operator procedures; do not replace with
# ad-hoc copies. Kept intentionally small; no general architecture refactor.

# PowerShell 7 ConvertFrom-Json may materialize ISO 8601 strings as System.DateTime.
# Normalize all timestamp fields to UTC Unix milliseconds using invariant parsing.
function ConvertTo-PodaUnixMilliseconds {
	param(
		[Parameter(Mandatory = $true)][AllowNull()]$Value,
		[Parameter(Mandatory = $true)][string]$FieldName
	)
	if ($null -eq $Value) { throw "Missing timestamp field $FieldName." }
	if ($Value -is [System.DateTimeOffset]) {
		return $Value.ToUnixTimeMilliseconds()
	}
	if ($Value -is [System.DateTime]) {
		$dateTime = [System.DateTime]$Value
		if ($dateTime.Kind -eq [System.DateTimeKind]::Utc) {
			$utcDateTime = $dateTime
		} elseif ($dateTime.Kind -eq [System.DateTimeKind]::Local) {
			$utcDateTime = $dateTime.ToUniversalTime()
		} else {
			$utcDateTime = [System.DateTime]::SpecifyKind($dateTime, [System.DateTimeKind]::Utc)
		}
		return ([System.DateTimeOffset]::new($utcDateTime.Ticks, [System.TimeSpan]::Zero)).ToUnixTimeMilliseconds()
	}
	$text = [string]$Value
	if ([string]::IsNullOrWhiteSpace($text)) { throw "Empty timestamp field $FieldName." }
	$invariant = [System.Globalization.CultureInfo]::InvariantCulture
	$styles = [System.Globalization.DateTimeStyles]::AssumeUniversal -bor [System.Globalization.DateTimeStyles]::AdjustToUniversal
	$formats = [string[]]@("yyyy-MM-dd'T'HH:mm:ss.FFFFFFFK", "yyyy-MM-dd'T'HH:mm:ssK", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF", "yyyy-MM-dd'T'HH:mm:ss")
	$parsed = [System.DateTimeOffset]::MinValue
	if ([System.DateTimeOffset]::TryParseExact($text, $formats, $invariant, $styles, [ref]$parsed)) {
		return $parsed.ToUnixTimeMilliseconds()
	}
	if ([System.DateTimeOffset]::TryParse($text, $invariant, $styles, [ref]$parsed)) {
		return $parsed.ToUnixTimeMilliseconds()
	}
	throw "Timestamp field $FieldName is not valid ISO 8601: $text"
}

# Provider-account binding hash: must match runtime computePodaSpecBindings ->
# sha256Canonical({ provider, accountLabel, endpoint, modelAlias, subscription,
# harnessVersion, credentialFingerprintSha256 }).
function ConvertTo-PodaJsonString {
	param([AllowNull()][string]$Value)
	$sb = New-Object System.Text.StringBuilder
	[void]$sb.Append('"')
	foreach ($ch in ([string]$Value).ToCharArray()) {
		$code = [int]$ch
		if ($ch -eq '"') { [void]$sb.Append('\"') }
		elseif ($ch -eq '\') { [void]$sb.Append('\\') }
		elseif ($code -eq 8) { [void]$sb.Append('\b') }
		elseif ($code -eq 12) { [void]$sb.Append('\f') }
		elseif ($code -eq 10) { [void]$sb.Append('\n') }
		elseif ($code -eq 13) { [void]$sb.Append('\r') }
		elseif ($code -eq 9) { [void]$sb.Append('\t') }
		elseif ($code -lt 32) { [void]$sb.Append('\u' + $code.ToString('x4')) }
		else { [void]$sb.Append($ch) }
	}
	[void]$sb.Append('"')
	return $sb.ToString()
}

function ConvertTo-PodaCanonicalProviderAccountSha256 {
	param([Parameter(Mandatory = $true)]$Provider)
	foreach ($name in @('provider', 'accountLabel', 'endpoint', 'modelAlias', 'subscription', 'harnessVersion', 'credentialFingerprintSha256')) {
		$value = $Provider.$name
		if (-not ($value -is [string]) -or [string]::IsNullOrWhiteSpace($value)) {
			throw "Activation provider field $name is missing or not a string."
		}
	}
	$keys = @('accountLabel', 'credentialFingerprintSha256', 'endpoint', 'harnessVersion', 'modelAlias', 'provider', 'subscription')
	$parts = foreach ($key in $keys) {
		'"' + $key + '":' + (ConvertTo-PodaJsonString -Value ([string]$Provider.$key))
	}
	$canonical = '{' + ($parts -join ',') + '}'
	$sha = [System.Security.Cryptography.SHA256]::Create()
	try {
		$hash = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($canonical))
	} finally {
		$sha.Dispose()
	}
	return ([System.BitConverter]::ToString($hash) -replace '-', '').ToLowerInvariant()
}

function ConvertTo-PodaUtcIso8601 {
	param([Parameter(Mandatory = $true)][long]$Milliseconds)
	return [System.DateTimeOffset]::FromUnixTimeMilliseconds($Milliseconds).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [System.Globalization.CultureInfo]::InvariantCulture)
}

# Verify the external authorization/activation binding produced by
# create-live-authorization.mjs. Returns normalized UTC timestamps and the
# recomputed provider-account canonical hash on success; throws on mismatch.
function Assert-PodaAuthorizationArtifact {
	param(
		[Parameter(Mandatory = $true)]$Authorization,
		[Parameter(Mandatory = $true)]$Activation,
		[Parameter(Mandatory = $true)]$CreateInfo,
		[Parameter(Mandatory = $true)]$ActivationTemplate,
		[Parameter(Mandatory = $true)][string]$MissionSpecSha256,
		[Parameter(Mandatory = $true)][string]$PolicySha256,
		[Parameter(Mandatory = $true)][string]$ApprovedRevision,
		[Parameter(Mandatory = $true)][string]$MissionId,
		[Parameter(Mandatory = $true)][string]$RunId,
		[Parameter(Mandatory = $true)][string]$OperatorId,
		[Parameter(Mandatory = $true)][string]$AuthorizationReference,
		[Parameter(Mandatory = $true)][string]$BuildId,
		[Parameter(Mandatory = $true)][long]$NowMs
	)
	$a = $Authorization
	$act = $Activation
	$nowMs = $NowMs
	$issuedMs = ConvertTo-PodaUnixMilliseconds -Value $a.issuedAt -FieldName "authorization.issuedAt"
	$expiresMs = ConvertTo-PodaUnixMilliseconds -Value $a.expiresAt -FieldName "authorization.expiresAt"
	$issuedUtc = ConvertTo-PodaUtcIso8601 -Milliseconds $issuedMs
	$expiresUtc = ConvertTo-PodaUtcIso8601 -Milliseconds $expiresMs
	if ($a.schemaVersion -ne 1 -or $act.schemaVersion -ne 1) { throw "Authorization/activation schemaVersion mismatch." }
	if ($a.runId -ne $RunId -or $act.runId -ne $RunId) { throw "Authorization/activation RunId mismatch." }
	if ($a.operatorId -ne $OperatorId -or $act.operatorId -ne $OperatorId) { throw "Authorization/activation operator mismatch." }
	if ($a.authorizationReference -ne $AuthorizationReference -or $act.authorizationReference -ne $AuthorizationReference) { throw "Authorization/activation reference mismatch." }
	if ($a.specSha256 -ne $MissionSpecSha256) { throw "Authorization specSha256 does not match definitive mission bytes." }
	if ($a.policySha256 -ne $PolicySha256 -or $act.policySha256 -ne $PolicySha256) { throw "Authorization policy hash mismatch." }
	if ($a.missionContractSha256 -ne $ActivationTemplate.missionContractSha256 -or $act.missionContractSha256 -ne $ActivationTemplate.missionContractSha256) { throw "Authorization contract hash mismatch." }
	if ($a.budgetSha256 -ne $ActivationTemplate.budgetSha256 -or $act.budgetSha256 -ne $ActivationTemplate.budgetSha256) { throw "Authorization budget hash mismatch." }
	if ($a.verifierSha256 -ne $ActivationTemplate.verifierArtifactSha256 -or $act.verifierArtifactSha256 -ne $ActivationTemplate.verifierArtifactSha256) { throw "Authorization verifier hash mismatch." }
	if ($a.approvedRevisionRef -ne $ApprovedRevision -or $a.approvedRevisionSha -ne $ApprovedRevision -or $act.approvedRevisionRef -ne $ApprovedRevision -or $act.approvedRevisionSha -ne $ApprovedRevision) { throw "Authorization/activation approved revision mismatch." }
	if ($act.missionId -ne $MissionId) { throw "Activation missionId mismatch." }
	if ($act.provider.provider -ne "commandcode" -or $act.provider.endpoint -ne "https://api.commandcode.ai/provider/v1" -or $act.provider.modelAlias -ne "deepseek/deepseek-v4.1-flash" -or $act.provider.harnessVersion -ne "1.10.0") { throw "Activation provider/model identity mismatch." }
	$computedProviderAccountSha256 = ConvertTo-PodaCanonicalProviderAccountSha256 -Provider $act.provider
	if ($act.provider.credentialFingerprintSha256 -ne $CreateInfo.credentialFingerprintSha256 -or $a.providerAccountSha256 -ne $computedProviderAccountSha256) { throw "Credential/account binding mismatch." }
	if ($act.build.buildId -ne $BuildId -or $act.build.revisionSha -ne $ApprovedRevision) { throw "Activation build identity mismatch." }
	$capturedMs = ConvertTo-PodaUnixMilliseconds -Value $act.quota.capturedAt -FieldName "activation.quota.capturedAt"
	if ($act.quota.stale -ne $false -or $capturedMs -eq 0) { throw "Activation quota is stale/unknown." }
	$quotaAgeMs = $nowMs - $capturedMs
	if ($quotaAgeMs -lt 0 -or $quotaAgeMs -gt 600000) { throw "Activation quota snapshot is not fresh." }
	if (-not ($expiresMs -gt $nowMs) -or $issuedMs -gt ($nowMs + 300000)) { throw "Authorization is expired or issued in the future." }
	if ($a.serviceWindowProvenance -ne "service_window_unpinned" -or $a.modelRevisionAttribution -ne "none" -or $a.policyPromotionAllowed -ne $false) { throw "Authorization provenance/attribution constraints changed." }
	if ($act.controls.serviceWindowProvenance -ne "service_window_unpinned" -or $act.controls.policyPromotionAllowed -ne $false -or $act.controls.attributedModelRevision -ne $null) { throw "Activation controls/provenance constraints changed." }
	return [ordered]@{
		issuedMs = $issuedMs
		expiresMs = $expiresMs
		capturedMs = $capturedMs
		issuedUtc = $issuedUtc
		expiresUtc = $expiresUtc
		providerAccountSha256 = $computedProviderAccountSha256
	}
}
