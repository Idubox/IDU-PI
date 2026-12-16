#!/usr/bin/env node
/**
 * Prepares an untrusted candidate checkpoint from an explicitly supplied
 * unapproved candidate source file. Never applies the candidate to the repo,
 * never executes it and never reactivates an authorization.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function arg(name, fallback = "") {
	const index = process.argv.indexOf(`--${name}`);
	return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const sourceFile = arg("source-file");
const relativePath = arg("relative-path", "src/poda/observer/observer-model.ts");
const outputDir = arg("output");
const runId = arg("run-id");
const authorizationReference = arg("authorization-reference");
const sourceMissionDir = arg("source-mission-dir");
const preservedEvidenceManifestSha256 = arg("preserved-evidence-manifest-sha256", "") || null;
if (!sourceFile || !outputDir || !runId || !authorizationReference || !sourceMissionDir) {
	console.error(
		"usage: prepare-r5-candidate-checkpoint.mjs --source-file <file> --output <dir> --run-id <id> --authorization-reference <ref> --source-mission-dir <dir> [--relative-path <path>] [--preserved-evidence-manifest-sha256 <sha>]",
	);
	process.exit(2);
}
if (!existsSync(sourceFile)) {
	console.error(`source file missing: ${sourceFile}`);
	process.exit(2);
}
const repoRoot = resolve(join(import.meta.dirname, "..", ".."));
const modulePath = pathToFileURL(
	join(repoRoot, "dist", "src", "poda", "p07-5-untrusted-candidate-checkpoint.js"),
).href;
const mod = await import(modulePath);
const checkpoint = mod.createPodaUntrustedCandidateCheckpoint({
	sourceFile: resolve(sourceFile),
	relativePath,
	outputDir: resolve(outputDir),
	runId,
	authorizationReference,
	sourceMissionDir,
	preservedEvidenceManifestSha256,
});
const validation = mod.validatePodaUntrustedCandidateCheckpoint({
	checkpointDir: resolve(outputDir),
	expectedSourceSha256: checkpoint.provenance.sourceSha256,
});
console.log(
	JSON.stringify(
		{
			status: validation.valid ? "candidate_checkpoint_prepared_inactive" : "candidate_checkpoint_invalid",
			outputDir: resolve(outputDir),
			checkpointId: checkpoint.checkpointId,
			sourceSha256: checkpoint.provenance.sourceSha256,
			artifactSha256: checkpoint.artifactSha256,
			sanitizationClean: checkpoint.sanitization.clean,
			compatibilityStatus: checkpoint.compatibility.status,
			compatibilityMissingFinalExports: checkpoint.compatibility.missingRequiredFinalExports,
			validationValid: validation.valid,
			validationReasons: validation.reasons,
			appliedToRepository: false,
			authorizationReactivated: false,
		},
		null,
		2,
	),
);
process.exit(validation.valid ? 0 : 1);
