# Compares the CommandCode usage panel with one reading of the same account.
#
#   -Rehearse   fictitious figures, no network.
#   -Read       REAL, run by the operator: one GET that generates nothing.
#
# The credential is typed, stays in memory and is never printed or written.
[CmdletBinding()]
param(
	[string]$Output = "",
	[string]$PlanMonthlyCredits = "",
	[switch]$Rehearse,
	[switch]$Read
)

$ErrorActionPreference = "Stop"
$OutputEncoding = New-Object System.Text.UTF8Encoding($false)
if ($Rehearse -eq $Read) { throw "Use -Rehearse or -Read." }
Set-Location -LiteralPath (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
& node "node_modules/typescript/bin/tsc" "-p" "tsconfig.json"
if ($LASTEXITCODE -ne 0) { throw "The build failed." }
if ($Rehearse) {
	& node "scripts/poda-p07-5/compare-quota-panel.mjs" "--rehearse"
	if ($LASTEXITCODE -ne 0) { throw "The rehearsal failed." }
	Write-Host "REHEARSAL PASS: no account was read."
	return
}

if ([string]::IsNullOrWhiteSpace($Output)) { throw "-Output must be a new file." }
if (Test-Path -LiteralPath $Output) { throw "Output must be a new file: $Output" }
$folder = Split-Path -Parent $Output
if ($folder -and -not (Test-Path -LiteralPath $folder)) { throw "The evidence folder does not exist: $folder" }
$phrase = "READ QUOTA ONCE"
if ((Read-Host "Type exactly: $phrase") -cne $phrase) { throw "The reading was not approved." }
$secure = Read-Host -AsSecureString "CommandCode credential of the account of the panel"
$credential = [Net.NetworkCredential]::new("", $secure).Password
$secure.Dispose()
try {
	Read-Host "Reload the usage panel completely, then press Enter" | Out-Null
	$observedAt = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", [Globalization.CultureInfo]::InvariantCulture)
	$figures = foreach ($window in @("5h", "week", "month")) {
		$value = (Read-Host "Percentage of $window in the panel").Trim().TrimEnd("%").Trim().Replace(",", ".")
		"$window=$value"
	}
	$arguments = @("scripts/poda-p07-5/compare-quota-panel.mjs", "--read-account", "--panel", ($figures -join ","), "--observed-at", $observedAt, "--output", $Output)
	if ($PlanMonthlyCredits) { $arguments += @("--plan-monthly-credits", $PlanMonthlyCredits.Replace(",", ".")) }
	$credential | & node @arguments
	if ($LASTEXITCODE -ne 0) { throw "Nothing was compared." }
} finally {
	$credential = $null
}
