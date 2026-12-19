import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
type RegistryHelperModule = {
	readonly PODA_REQUIRED_HISTORICAL_RUN_IDS: readonly string[];
	readonly validatePodaHistoricalAuthorizationRegistry: (params: {
		readonly registryPath: string;
		readonly runId: string;
		readonly authorizationReference: string;
		readonly requiredHistoricalRunIds?: readonly string[];
	}) => {
		readonly registryPath: string;
		readonly registrySha256: string;
		readonly usedCount: number;
		readonly usedRunIds: readonly string[];
		readonly requiredHistoricalRunIds: readonly string[];
		readonly validatedDynamicIntegrity: boolean;
	};
};

async function loadRegistryHelper(): Promise<RegistryHelperModule> {
	return (await import(
		new URL("../../scripts/poda-p07-5/poda-operator-registry.mjs", import.meta.url).href
	)) as RegistryHelperModule;
}

function registryEntry(runId: string): Record<string, unknown> {
	return {
		authorizationId: `live-auth-${runId}`,
		runId,
		specSha256: "a".repeat(64),
		usedAt: "2026-12-15T20:38:28.000Z",
	};
}

function writeRegistry(used: unknown[]): string {
	const dir = mkdtempSync(join(tmpdir(), "poda-registry-helper-"));
	const file = join(dir, "registry.json");
	writeFileSync(file, `${JSON.stringify({ schemaVersion: 1, used }, null, 2)}\n`, "utf8");
	return file;
}

test("operator registry helper validates dynamic historical anchors without stale count/hash", async () => {
	const {
		PODA_REQUIRED_HISTORICAL_RUN_IDS,
		validatePodaHistoricalAuthorizationRegistry,
	} = await loadRegistryHelper();
	assert.ok(
		PODA_REQUIRED_HISTORICAL_RUN_IDS.includes("poda-reasoning-write-probe-20261215-02"),
	);
	const file = writeRegistry(PODA_REQUIRED_HISTORICAL_RUN_IDS.map(registryEntry));
	const newRunId = "poda-first-selfdev-observer-20261215-05";
	const newAuthorizationReference = "PODA-SELFDEV-OBSERVER-005";
	const result = validatePodaHistoricalAuthorizationRegistry({
		registryPath: file,
		runId: newRunId,
		authorizationReference: newAuthorizationReference,
	});
	assert.equal(result.usedCount, 8);
	assert.equal(result.validatedDynamicIntegrity, true);
	assert.equal(result.requiredHistoricalRunIds.length, 8);
	assert.equal(
		result.requiredHistoricalRunIds.includes("poda-reasoning-write-probe-20261215-02"),
		true,
	);
	assert.match(result.registrySha256, /^[0-9a-f]{64}$/);
	assert.deepEqual(result.usedRunIds, [...PODA_REQUIRED_HISTORICAL_RUN_IDS]);

	// Extra valid historical entries do not require updating a hardcoded count.
	const extraFile = writeRegistry([
		...PODA_REQUIRED_HISTORICAL_RUN_IDS.map(registryEntry),
		registryEntry("poda-extra-historical-01"),
	]);
	const extraResult = validatePodaHistoricalAuthorizationRegistry({
		registryPath: extraFile,
		runId: newRunId,
		authorizationReference: newAuthorizationReference,
	});
	assert.equal(extraResult.usedCount, 9);

	const missingAnchor = writeRegistry(
		PODA_REQUIRED_HISTORICAL_RUN_IDS.filter(
			(runId) => runId !== "poda-reasoning-write-probe-20261215-02",
		).map(registryEntry),
	);
	assert.throws(
		() =>
			validatePodaHistoricalAuthorizationRegistry({
				registryPath: missingAnchor,
				runId: newRunId,
				authorizationReference: newAuthorizationReference,
			}),
		/historical registry anchor missing: poda-reasoning-write-probe-20261215-02/,
	);

	const reusedRun = writeRegistry([
		...PODA_REQUIRED_HISTORICAL_RUN_IDS.map(registryEntry),
		registryEntry("poda-first-selfdev-observer-20261215-05"),
	]);
	assert.throws(
		() =>
			validatePodaHistoricalAuthorizationRegistry({
				registryPath: reusedRun,
				runId: newRunId,
				authorizationReference: newAuthorizationReference,
			}),
		/new RunId already present/,
	);

	const duplicate = writeRegistry([
		...PODA_REQUIRED_HISTORICAL_RUN_IDS.map(registryEntry),
		registryEntry(PODA_REQUIRED_HISTORICAL_RUN_IDS[0]!),
	]);
	assert.throws(
		() =>
			validatePodaHistoricalAuthorizationRegistry({
				registryPath: duplicate,
				runId: newRunId,
				authorizationReference: newAuthorizationReference,
			}),
		/duplicate authorizationId|duplicate runId/,
	);
});

test("operator PowerShell helpers reuse verified date, canonical hash and UTC conversion under es-CL and en-US", (t) => {
	const pwsh = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8", timeout: 30_000 });
	if (pwsh.error !== undefined || pwsh.status !== 0) return t.skip("PowerShell 7 (pwsh) not installed");
	const helperPath = join(process.cwd(), "scripts", "poda-p07-5", "poda-operator-helpers.ps1");
	const provider = {
		provider: "commandcode",
		accountLabel: "commandcode-experimental",
		endpoint: "https://api.commandcode.ai/provider/v1",
		modelAlias: "deepseek/deepseek-v4.1-flash",
		subscription: "subscription",
		harnessVersion: "1.10.0",
		credentialFingerprintSha256: "b".repeat(64),
	};
	const expectedCanonical = JSON.stringify({
		accountLabel: provider.accountLabel,
		credentialFingerprintSha256: provider.credentialFingerprintSha256,
		endpoint: provider.endpoint,
		harnessVersion: provider.harnessVersion,
		modelAlias: provider.modelAlias,
		provider: provider.provider,
		subscription: provider.subscription,
	});
	const expectedSha = createHash("sha256").update(expectedCanonical).digest("hex");
	for (const culture of ["es-CL", "en-US"]) {
		const command = [
			`$ErrorActionPreference='Stop'`,
			`[System.Threading.Thread]::CurrentThread.CurrentCulture=[System.Globalization.CultureInfo]::new('${culture}')`,
			`[System.Threading.Thread]::CurrentThread.CurrentUICulture=[System.Globalization.CultureInfo]::new('${culture}')`,
			`. '${helperPath.replace(/'/g, "''")}'`,
			`$provider=[pscustomobject]@{provider='commandcode';accountLabel='commandcode-experimental';endpoint='https://api.commandcode.ai/provider/v1';modelAlias='deepseek/deepseek-v4.1-flash';subscription='subscription';harnessVersion='1.10.0';credentialFingerprintSha256='${"b".repeat(64)}'}`,
			`$dateObj=[System.DateTime]::SpecifyKind([System.DateTime]::new(2026,12,15,20,38,28,123), [System.DateTimeKind]::Utc)`,
			`$fromDate=ConvertTo-PodaUnixMilliseconds -Value $dateObj -FieldName 'dateObj'`,
			`$fromString=ConvertTo-PodaUnixMilliseconds -Value '2026-12-15T20:38:28.123Z' -FieldName 'isoString'`,
			`$hash=ConvertTo-PodaCanonicalProviderAccountSha256 -Provider $provider`,
			`$utc=ConvertTo-PodaUtcIso8601 -Milliseconds $fromDate`,
			`[ordered]@{fromDate=$fromDate;fromString=$fromString;hash=$hash;utc=$utc;culture=[System.Threading.Thread]::CurrentThread.CurrentCulture.Name} | ConvertTo-Json -Compress`,
		].join("; ");
		const run = spawnSync("pwsh", ["-NoProfile", "-Command", command], {
			encoding: "utf8",
			timeout: 30_000,
		});
		assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
		const parsed = JSON.parse(run.stdout.trim()) as {
			fromDate: number;
			fromString: number;
			hash: string;
			utc: string;
			culture: string;
		};
		assert.equal(parsed.culture, culture);
		assert.equal(parsed.fromDate, parsed.fromString);
		assert.equal(parsed.utc, "2026-12-15T20:38:28.123Z");
		assert.equal(parsed.hash, expectedSha);
	}
});
