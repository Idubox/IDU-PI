/**
 * PODA P07.3 — real control-artifact hashing and before/after integrity checks.
 *
 * C1/C5/C6: authorization and per-turn checks compare real canonical policy,
 * budget, frozen profile manifests, skill content and verifier artifact bytes
 * (not self-referential labels or mutable in-memory duplicates).
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
	P07_ASSISTANCE_SKILL_CONTENT,
	P07_ASSISTANCE_SKILL_SHA256,
	P07_FROZEN_PROFILE_MANIFESTS,
	computeP07ProfileManifestFingerprint,
	verifyP07FrozenProfileManifestIntegrity,
} from "./p07-ablation.js";
import {
	P07_A_BUDGET,
	P07_VERIFIER_ID,
	sha256P07Canonical,
	sha256P07Text,
	type P07ProfileId,
} from "./p07-policy.js";

export interface P07FrozenControlIntegritySnapshot {
	readonly schemaVersion: 1;
	readonly budgetSha256: string;
	readonly profileManifestFingerprints: Readonly<Record<P07ProfileId, string>>;
	readonly skillSha256: string;
	readonly skillDeclaredSha256: string;
	readonly verifierId: string;
	readonly verifierSha256: string;
	readonly verifierArtifactLabel: string;
	readonly integrityReasons: readonly string[];
}

export function computeP07BudgetSha256(
	budget: unknown = P07_A_BUDGET,
): string {
	return sha256P07Canonical(budget);
}

export function computeP07ActivePolicySha256(policy: unknown): string {
	return sha256P07Canonical(policy);
}

function findVerifierArtifact(): { bytes: Buffer; label: string } | null {
	const candidates = [
		{ url: new URL("./p07-tasks.js", import.meta.url), label: "poda/p07-tasks.js" },
		{ url: new URL("./p07-tasks.ts", import.meta.url), label: "poda/p07-tasks.ts" },
	];
	for (const c of candidates) {
		try {
			const p = fileURLToPath(c.url);
			if (existsSync(p)) return { bytes: readFileSync(p), label: c.label };
		} catch {
			// try next candidate
		}
	}
	return null;
}

export function computeP07VerifierArtifactSha256(): {
	sha256: string | null;
	artifactLabel: string | null;
	error: string | null;
} {
	const artifact = findVerifierArtifact();
	if (!artifact) {
		return {
			sha256: null,
			artifactLabel: null,
			error: "verifier artifact (p07-tasks.js/.ts) not found beside control-integrity module",
		};
	}
	return {
		sha256: createHash("sha256").update(artifact.bytes).digest("hex"),
		artifactLabel: artifact.label,
		error: null,
	};
}

export function captureP07FrozenControlIntegrity(): P07FrozenControlIntegritySnapshot {
	const reasons: string[] = [];
	for (const profileId of ["I0", "I1"] as const) {
		const valid = verifyP07FrozenProfileManifestIntegrity(
			P07_FROZEN_PROFILE_MANIFESTS[profileId],
		);
		if (!valid.valid) reasons.push(`${profileId}: ${valid.reasons.join("; ")}`);
	}
	const profileManifestFingerprints = {
		I0: computeP07ProfileManifestFingerprint(P07_FROZEN_PROFILE_MANIFESTS.I0),
		I1: computeP07ProfileManifestFingerprint(P07_FROZEN_PROFILE_MANIFESTS.I1),
	};
	if (profileManifestFingerprints.I0 !== P07_FROZEN_PROFILE_MANIFESTS.I0.manifestFingerprintSha256) {
		reasons.push("I0 manifest fingerprint mismatch");
	}
	if (profileManifestFingerprints.I1 !== P07_FROZEN_PROFILE_MANIFESTS.I1.manifestFingerprintSha256) {
		reasons.push("I1 manifest fingerprint mismatch");
	}
	const actualSkillSha = sha256P07Text(P07_ASSISTANCE_SKILL_CONTENT);
	if (actualSkillSha !== P07_ASSISTANCE_SKILL_SHA256) {
		reasons.push("skill content hash differs from declared skill hash");
	}
	const verifier = computeP07VerifierArtifactSha256();
	if (!verifier.sha256 || !verifier.artifactLabel) {
		reasons.push(verifier.error ?? "verifier artifact hash unavailable");
	}
	return {
		schemaVersion: 1,
		budgetSha256: computeP07BudgetSha256(),
		profileManifestFingerprints,
		skillSha256: actualSkillSha,
		skillDeclaredSha256: P07_ASSISTANCE_SKILL_SHA256,
		verifierId: P07_VERIFIER_ID,
		verifierSha256: verifier.sha256 ?? "",
		verifierArtifactLabel: verifier.artifactLabel ?? "",
		integrityReasons: reasons,
	};
}

export function compareP07FrozenControlIntegrity(
	before: P07FrozenControlIntegritySnapshot,
	after: P07FrozenControlIntegritySnapshot,
): { consistent: boolean; reasons: string[]; changedFields: string[] } {
	const changedFields: string[] = [];
	const reasons: string[] = [];
	const compare = (field: string, a: unknown, b: unknown) => {
		if (JSON.stringify(a) !== JSON.stringify(b)) {
			changedFields.push(field);
			reasons.push(`frozen control artifact changed at ${field}`);
		}
	};
	compare("budgetSha256", before.budgetSha256, after.budgetSha256);
	compare(
		"profileManifestFingerprints",
		before.profileManifestFingerprints,
		after.profileManifestFingerprints,
	);
	compare("skillSha256", before.skillSha256, after.skillSha256);
	compare("skillDeclaredSha256", before.skillDeclaredSha256, after.skillDeclaredSha256);
	compare("verifierId", before.verifierId, after.verifierId);
	compare("verifierSha256", before.verifierSha256, after.verifierSha256);
	if (after.integrityReasons.length > 0) reasons.push(...after.integrityReasons);
	if (before.integrityReasons.length > 0) reasons.push(...before.integrityReasons);
	return {
		consistent: reasons.length === 0,
		reasons: [...new Set(reasons)],
		changedFields,
	};
}

export interface P07PerTurnSkillArtifactEvidence {
	readonly profileId: P07ProfileId;
	readonly expectedSkillSha256: string;
	readonly launchExposure: {
		readonly source: string;
		readonly explicitSkillFiles: readonly string[];
		readonly noSkillsFlagPresent: boolean;
		readonly autoDiscoveryDisabled: boolean;
		readonly materializedSkillHashes: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
	} | null;
	readonly postRunSkillIntegrity?: {
		readonly before: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
		readonly after: ReadonlyArray<{ readonly name: string; readonly sha256: string }>;
		readonly unchanged: boolean;
		readonly tampered: boolean;
	} | null;
}

/**
 * Verifies each turn against approved skill hash and profile exclusivity.
 * Rejects missing exposure data, skill hash drift, I0 residual skills, and
 * any post-run materialized skill tampering.
 */
export function evaluateP07PerTurnSkillArtifactIntegrity(
	evidence: P07PerTurnSkillArtifactEvidence,
	approvedSkillSha256: string,
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const exp = evidence.launchExposure;
	if (!exp) {
		reasons.push("turn skill launch exposure evidence missing");
		return { valid: false, reasons };
	}
	if (!exp.noSkillsFlagPresent || !exp.autoDiscoveryDisabled) {
		reasons.push("Pi --no-skills auto-discovery suppression not observed");
	}
	if (evidence.expectedSkillSha256 !== approvedSkillSha256) {
		reasons.push("expected skill hash differs from approved anchor");
	}
	if (evidence.profileId === "I0") {
		if (exp.explicitSkillFiles.length !== 0) {
			reasons.push("I0 launch arguments unexpectedly expose explicit --skill paths");
		}
		if (exp.materializedSkillHashes.length !== 0) {
			reasons.push("I0 capsule unexpectedly materializes skill files");
		}
		if (exp.source !== "none") {
			reasons.push(`I0 skill exposure source is ${exp.source}, expected none`);
		}
	} else {
		if (exp.source !== "compiled_backpack") {
			reasons.push(`I1 skill exposure source is ${exp.source}, expected compiled_backpack`);
		}
		if (exp.explicitSkillFiles.length !== 1) {
			reasons.push(`I1 must expose exactly one explicit skill path, got ${exp.explicitSkillFiles.length}`);
		}
		if (exp.materializedSkillHashes.length !== 1) {
			reasons.push(
				`I1 must materialize exactly one skill file, got ${exp.materializedSkillHashes.length}`,
			);
		}
		for (const h of exp.materializedSkillHashes) {
			if (h.sha256 !== approvedSkillSha256) {
				reasons.push(`I1 materialized skill ${h.name} hash differs from approved hash`);
			}
		}
	}
	const post = evidence.postRunSkillIntegrity;
	if (exp.materializedSkillHashes.length > 0) {
		if (!post) {
			reasons.push("post-run materialized skill integrity evidence missing");
		} else if (post.tampered || !post.unchanged) {
			reasons.push("materialized capsule skill was modified or deleted during the turn");
		} else if (JSON.stringify(post.before) !== JSON.stringify(post.after)) {
			reasons.push("materialized capsule skill hashes changed during the turn");
		}
	} else if (post && (post.tampered || !post.unchanged)) {
		reasons.push("unexpected skill artifact tampering evidence in I0");
	}
	return { valid: reasons.length === 0, reasons: [...new Set(reasons)] };
}
