#!/usr/bin/env node
/**
 * PODA v0.1 — create the external operator authorization + activation artifact.
 *
 * The CommandCode experimental credential is read ONLY from stdin (first line).
 * It is never accepted on argv, from the environment, or from a file, and it
 * is never written to the output. Only its sha256 fingerprint is bound into
 * the activation.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
	buildIdentityAsExpected,
	collectPodaBuildIdentity,
} from "../../dist/src/poda/p07-5-build-identity.js";
import {
	buildPodaLiveActivationTemplate,
} from "../../dist/src/poda/p07-5-live-readiness.js";
import {
	buildPodaLiveAuthorization,
	verifyPodaLiveAuthorization,
} from "../../dist/src/poda/p07-5-live-authorization.js";
import {
	checkCommandCodeBillingGateForP051WithKey,
	createCommandCodeQuotaReaderFromKey,
} from "../../dist/src/poda/p05-1-continuity-pilot.js";

function arg(name, fallback) {
	const index = process.argv.indexOf(name);
	return index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("-")
		? process.argv[index + 1]
		: fallback;
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}

function readCredentialStdin() {
	const raw = readFileSync(0, "utf8");
	const line = raw.split(/\r?\n/)[0] ?? "";
	return line.trim();
}

async function main() {
	const missionPath = arg("--mission");
	const repoRoot = resolve(arg("--repo", process.cwd()));
	const runId = arg("--run-id");
	const operatorId = arg("--operator");
	const authorizationReference = arg("--authorization-ref");
	const accountLabel = arg("--account-label");
	const approvedRevision = arg("--approved-revision");
	const outputPath = resolve(arg("--output"));
	const offlineFixturePath = arg("--offline-fixture");
	const expiresMinutes = Number(arg("--expires-minutes", "10"));
	if (
		!missionPath ||
		!runId ||
		!operatorId ||
		!authorizationReference ||
		!accountLabel ||
		!approvedRevision ||
		!outputPath
	) {
		throw new Error(
			"usage: --mission <file> --repo <dir> --run-id <id> --operator <id> --authorization-ref <ref> --account-label <label> --approved-revision <sha> --output <file> [--offline-fixture <file>]",
		);
	}
	if (!/^[0-9a-f]{40}$/i.test(approvedRevision)) {
		throw new Error("--approved-revision must be a 40-hex commit SHA");
	}
	if (!Number.isFinite(expiresMinutes) || expiresMinutes <= 0 || expiresMinutes > 60) {
		throw new Error("--expires-minutes must be between 1 and 60");
	}
	const credential = readCredentialStdin();
	if (!credential) throw new Error("credential was not supplied on stdin");

	const rawSpec = readFileSync(resolve(missionPath));
	const rawSpecSha256 = sha256(rawSpec);
	const spec = JSON.parse(rawSpec.toString("utf8"));
	const buildIdentity = collectPodaBuildIdentity({ repoRoot });
	if (buildIdentity.revisionSha.toLowerCase() !== approvedRevision.toLowerCase()) {
		throw new Error(
			`build revision ${buildIdentity.revisionSha} differs from --approved-revision ${approvedRevision}`,
		);
	}
	if (buildIdentity.treeStatus !== "clean") {
		throw new Error("worktree must be clean when preparing the approved build identity");
	}
	if (
		spec.missionContract?.independentVerifier?.approvedRevisionSha?.toLowerCase() !==
		approvedRevision.toLowerCase()
	) {
		throw new Error("mission approvedRevisionSha differs from --approved-revision");
	}
	const expectedBuild = buildIdentityAsExpected(buildIdentity);
	const credentialFingerprintSha256 = sha256(credential);

	let quotaSnapshot;
	if (offlineFixturePath) {
		const fixture = JSON.parse(readFileSync(resolve(offlineFixturePath), "utf8"));
		const quota = fixture.quotaSnapshots?.[0];
		const gate = fixture.billingGates?.[0];
		if (!quota || !gate || gate.safe !== true) {
			throw new Error("offline fixture must contain a safe billing gate and quota snapshot");
		}
		quotaSnapshot = quota;
	} else {
		const quotaReader = createCommandCodeQuotaReaderFromKey(credential);
		const gate = await checkCommandCodeBillingGateForP051WithKey(credential);
		if (!gate.safe) {
			throw new Error(`billing gate refused authorization baseline: ${gate.reason ?? "unsafe"}`);
		}
		quotaSnapshot = await quotaReader();
	}
	if (quotaSnapshot.stale || !Number.isFinite(Date.parse(quotaSnapshot.capturedAt))) {
		throw new Error("fresh non-stale quota snapshot is required for activation");
	}
	const quotaAgeMs = Date.now() - Date.parse(quotaSnapshot.capturedAt);
	if (quotaAgeMs < 0 || quotaAgeMs > 10 * 60_000) {
		throw new Error("quota snapshot is not fresh (must be captured within 10 minutes)");
	}

	const activation = buildPodaLiveActivationTemplate({
		missionContract: spec.missionContract,
		policy: spec.upstream?.mode === "real_provider" ? spec.upstream.policy : null,
		runId,
		operatorId,
		authorizationReference,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		accountLabel,
		credentialFingerprintSha256,
		build: expectedBuild,
		quotaSnapshot,
	});
	const now = Date.now();
	const authorization = buildPodaLiveAuthorization({
		spec,
		activation,
		rawSpecSha256,
		authorizationId: `live-auth-${runId}`,
		runId,
		operatorId,
		authorizationReference,
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + expiresMinutes * 60_000).toISOString(),
		build: expectedBuild,
	});
	const verify = verifyPodaLiveAuthorization({
		spec,
		rawSpecSha256,
		authorization,
		activation,
		operatorId,
		authorizationReference,
		buildIdentity,
		quotaSnapshot,
		brokerCredentialPresent: true,
		credentialFingerprintSha256,
		workerEnvKeys: [],
		brokerEnvKeys: [],
		nowMs: now,
		allowScriptedRehearsal: Boolean(offlineFixturePath),
	});
	if (!verify.allowed) {
		throw new Error(`authorization self-check failed: ${verify.reasons.join("; ")}`);
	}
	mkdirSync(dirname(outputPath), { recursive: true });
	const output = `${JSON.stringify({ schemaVersion: 1, authorization, activation }, null, 2)}\n`;
	if (output.includes(credential)) {
		throw new Error("refusing to write authorization: credential appeared in output");
	}
	writeFileSync(outputPath, output, "utf8");
	console.log(
		JSON.stringify(
			{
				status: "prepared",
				authorizationId: authorization.authorizationId,
				runId,
				specSha256: rawSpecSha256,
				credentialFingerprintSha256,
				buildId: buildIdentity.buildId,
				revisionSha: buildIdentity.revisionSha,
				expiresAt: authorization.expiresAt,
				output: outputPath,
				credentialWritten: false,
			},
			null,
			2,
		),
	);
}

main().catch((err) => {
	console.error(`authorization not created: ${err instanceof Error ? err.message : String(err)}`);
	process.exit(1);
});
