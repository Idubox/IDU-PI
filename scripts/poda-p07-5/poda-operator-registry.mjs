/**
 * PODA v0.1 - reusable dynamic validation of the historical authorization
 * registry for operator procedures. Never hardcode a stale consumed-entry
 * count or stale registry hash: validate every existing entry dynamically and
 * require the known historical anchors to be present.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export const PODA_REQUIRED_HISTORICAL_RUN_IDS = Object.freeze([
	"poda-live-run-20261215-070149",
	"poda-live-run-20261215-live002",
	"poda-live-run-20261215-live003",
	"poda-live-run-20261215-live004",
	"poda-first-selfdev-observer-20261215-03",
	"poda-first-selfdev-observer-20261215-04",
	"poda-reasoning-write-probe-20261215-01",
	"poda-reasoning-write-probe-20261215-02",
]);

export function validatePodaHistoricalAuthorizationRegistry(params) {
	const registryPath = params.registryPath;
	const runId = String(params.runId ?? "").trim();
	const authorizationReference = String(params.authorizationReference ?? "").trim();
	const requiredRunIds = params.requiredHistoricalRunIds ?? PODA_REQUIRED_HISTORICAL_RUN_IDS;
	const bytes = readFileSync(registryPath);
	const registrySha256 = createHash("sha256").update(bytes).digest("hex");
	const registry = JSON.parse(bytes.toString("utf8"));
	if (
		!registry ||
		registry.schemaVersion !== 1 ||
		!Array.isArray(registry.used) ||
		registry.used.length === 0
	) {
		throw new Error("canonical authorization registry schema invalid or empty");
	}
	const seenIds = new Set();
	const seenRuns = new Set();
	for (const [index, entry] of registry.used.entries()) {
		if (!entry || typeof entry !== "object") {
			throw new Error(`registry entry ${index} is not an object`);
		}
		const authorizationId = String(entry.authorizationId ?? "").trim();
		const entryRunId = String(entry.runId ?? "").trim();
		if (!authorizationId) throw new Error(`registry entry ${index} authorizationId missing`);
		if (!entryRunId) throw new Error(`registry entry ${index} runId missing`);
		if (authorizationId !== `live-auth-${entryRunId}`) {
			throw new Error(`registry entry ${index} authorizationId/runId mismatch`);
		}
		if (!/^[0-9a-f]{64}$/i.test(String(entry.specSha256 ?? ""))) {
			throw new Error(`registry entry ${index} specSha256 invalid`);
		}
		if (!Number.isFinite(Date.parse(String(entry.usedAt ?? "")))) {
			throw new Error(`registry entry ${index} usedAt invalid`);
		}
		if (seenIds.has(authorizationId)) {
			throw new Error(`duplicate authorizationId in registry: ${authorizationId}`);
		}
		if (seenRuns.has(entryRunId)) {
			throw new Error(`duplicate runId in registry: ${entryRunId}`);
		}
		seenIds.add(authorizationId);
		seenRuns.add(entryRunId);
	}
	for (const requiredRunId of requiredRunIds) {
		if (!seenRuns.has(requiredRunId)) {
			throw new Error(`historical registry anchor missing: ${requiredRunId}`);
		}
	}
	if (runId && seenRuns.has(runId)) {
		throw new Error("new RunId already present in canonical registry");
	}
	if (runId && seenIds.has(`live-auth-${runId}`)) {
		throw new Error("new authorizationId already present in canonical registry");
	}
	if (
		authorizationReference &&
		bytes.toString("utf8").toLowerCase().includes(authorizationReference.toLowerCase())
	) {
		throw new Error("new authorization reference already represented in canonical registry");
	}
	return {
		registryPath,
		registrySha256,
		usedCount: registry.used.length,
		usedRunIds: registry.used.map((entry) => String(entry.runId)),
		requiredHistoricalRunIds: [...requiredRunIds],
		validatedDynamicIntegrity: true,
	};
}
