/**
 * PODA P07.3 — externally anchored P07-A control authorization checks.
 *
 * C1: the authorization must bind a real commit SHA, canonical policy hash,
 * canonical budget hash, frozen I0/I1 manifest fingerprints, skill hash,
 * verifier artifact hash and host config fingerprint. These are compared both
 * to the live host observation and to this checked-in approved control anchor
 * artifact (never to a reference derived only from the same mutable object).
 *
 * The anchor deliberately lists NO approved active policy hash yet: P07-A LIVE
 * remains blocked until a future independently reviewed active policy hash is
 * explicitly added to a new approved anchor artifact/commit.
 */
import {
	captureP07FrozenControlIntegrity,
	computeP07ActivePolicySha256,
	type P07FrozenControlIntegritySnapshot,
} from "./p07-control-integrity.js";
import type { P07LiveHostContext } from "./p07-host-controls.js";

export interface P07AnchoredLiveAuthorization {
	readonly authorizationReference: string;
	readonly runId: string;
	readonly operator: string;
	readonly authorizedAt: string;
	readonly policyVersion: string;
	/** Real 40-hex commit SHA the authorization applies to. */
	readonly commitSha: string;
	/** Canonical sha256 of the active policy object. */
	readonly policySha256: string;
	/** Canonical sha256 of the frozen P07 budget. */
	readonly budgetSha256: string;
	/** Frozen approved I0/I1 profile manifest fingerprints. */
	readonly profileManifestFingerprints: Readonly<{ I0: string; I1: string }>;
	/** Real skill content sha256. */
	readonly skillSha256: string;
	/** Real verifier artifact sha256. */
	readonly verifierSha256: string;
	/** Observed host CommandCode config.json sha256 at authorization time. */
	readonly hostConfigSha256: string;
}

export interface P07ApprovedControlAnchors {
	readonly schemaVersion: 1;
	readonly anchorId: string;
	readonly description: string;
	readonly budgetSha256: string;
	readonly profileManifestFingerprints: Readonly<{ I0: string; I1: string }>;
	readonly skillSha256: string;
	readonly verifierSha256: string;
	readonly approvedActivePolicyHashes: readonly string[];
}

/**
 * Checked-in approved control anchors. Values are literals computed from the
 * frozen P07.1/P07.2 artifacts; they are intentionally not recomputed at module
 * load so accidental runtime drift fails closed instead of silently agreeing
 * with itself.
 */
export const P07_APPROVED_CONTROL_ANCHORS: P07ApprovedControlAnchors = Object.freeze({
	schemaVersion: 1,
	anchorId: "p07-controls-anchor/v1",
	description:
		"Approved P07 control baseline (budget, I0/I1 manifests, skill, verifier). No active policy is approved for LIVE; approvedActivePolicyHashes is intentionally empty.",
	budgetSha256: "12659272c02fd13cb49aa03a7437b273b9d91d78859395bb72750461e9ff7aa8",
	profileManifestFingerprints: Object.freeze({
		I0: "73ec51ed90b9b7277be0d68ea44312bffa7985e431be9aace1af4634159f6cb2",
		I1: "6e818bb79a99170dde5bc9884a8a136c30cfb08ef8945d9d3caf1a69cda54e27",
	}),
	skillSha256: "5aadce859e7c9e5eb6abeafdb9cec56d2100631cf7016c0e2ec93897dc91995b",
	verifierSha256: "f07b7ddcd436d552325407ca26d7f6974bf40fd5b7db498042de1cd309b7b7e9",
	approvedActivePolicyHashes: Object.freeze([]),
});

const SHA256_RE = /^[0-9a-f]{64}$/i;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export function verifyP07ApprovedAnchorsMatchCurrent(
	anchors: P07ApprovedControlAnchors = P07_APPROVED_CONTROL_ANCHORS,
	current: P07FrozenControlIntegritySnapshot = captureP07FrozenControlIntegrity(),
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!SHA256_RE.test(anchors.budgetSha256) || anchors.budgetSha256 !== current.budgetSha256) {
		reasons.push("approved budget hash does not match current frozen budget");
	}
	if (
		anchors.profileManifestFingerprints.I0 !== current.profileManifestFingerprints.I0 ||
		anchors.profileManifestFingerprints.I1 !== current.profileManifestFingerprints.I1
	) {
		reasons.push("approved profile manifest fingerprints do not match current frozen manifests");
	}
	if (!SHA256_RE.test(anchors.skillSha256) || anchors.skillSha256 !== current.skillSha256) {
		reasons.push("approved skill hash does not match current skill content");
	}
	if (!SHA256_RE.test(anchors.verifierSha256) || anchors.verifierSha256 !== current.verifierSha256) {
		reasons.push("approved verifier hash does not match current verifier artifact");
	}
	if (current.integrityReasons.length > 0) {
		reasons.push(...current.integrityReasons);
	}
	return { valid: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export interface P07AnchorBindingResult {
	readonly allowed: boolean;
	readonly reasons: string[];
	readonly checks: Record<string, boolean>;
}

export function evaluateP07AnchorBinding(params: {
	readonly authorization: P07AnchoredLiveAuthorization | null | undefined;
	readonly activePolicy: unknown;
	readonly hostContext: P07LiveHostContext | null | undefined;
	readonly anchors?: P07ApprovedControlAnchors;
	readonly currentSnapshot?: P07FrozenControlIntegritySnapshot;
}): P07AnchorBindingResult {
	const reasons: string[] = [];
	const checks: Record<string, boolean> = {};
	const auth = params.authorization ?? null;
	const host = params.hostContext ?? null;
	const anchors = params.anchors ?? P07_APPROVED_CONTROL_ANCHORS;
	const current = params.currentSnapshot ?? captureP07FrozenControlIntegrity();
	const anchorsCurrent = verifyP07ApprovedAnchorsMatchCurrent(anchors, current);
	if (!anchorsCurrent.valid) reasons.push(...anchorsCurrent.reasons);
	checks.approved_anchors_match_current_control_artifacts = anchorsCurrent.valid;

	if (!auth) {
		return {
			allowed: false,
			reasons: [...new Set([...reasons, "anchored authorization object is required"])],
			checks: { ...checks, authorization_present: false },
		};
	}
	const commitOk = COMMIT_SHA_RE.test(auth.commitSha.trim());
	checks.authorization_commit_sha_format = commitOk;
	if (!commitOk) reasons.push("authorization.commitSha must be a real 40-hex commit SHA");

	const headObserved = Boolean(
		host?.observedHeadCommitSha && COMMIT_SHA_RE.test(host.observedHeadCommitSha),
	);
	checks.host_head_commit_observed = headObserved;
	if (!host?.observedHeadCommitSha) {
		reasons.push(
			`observed git HEAD commit unavailable: ${host?.headCommitObservationError ?? "missing host context"}`,
		);
	} else if (commitOk && auth.commitSha.toLowerCase() !== host.observedHeadCommitSha.toLowerCase()) {
		reasons.push("authorization.commitSha does not match the observed real git HEAD commit");
	}
	checks.authorization_commit_matches_host_head = Boolean(
		commitOk &&
			host?.observedHeadCommitSha &&
			auth.commitSha.toLowerCase() === host.observedHeadCommitSha.toLowerCase(),
	);

	const policyHash = auth.policySha256.trim().toLowerCase();
	checks.authorization_policy_hash_format = SHA256_RE.test(policyHash);
	if (!SHA256_RE.test(policyHash)) {
		reasons.push("authorization.policySha256 must be a sha256 hex digest");
	}
	const computedPolicyHash = params.activePolicy
		? computeP07ActivePolicySha256(params.activePolicy)
		: null;
	const policyMatchesActive = Boolean(computedPolicyHash && policyHash === computedPolicyHash);
	checks.authorization_policy_hash_matches_active_policy = policyMatchesActive;
	if (computedPolicyHash && policyHash !== computedPolicyHash) {
		reasons.push("authorization.policySha256 does not match canonical active policy hash");
	}
	const approvedPolicyHashes = anchors.approvedActivePolicyHashes.map((h) => h.toLowerCase());
	const policyIndependentlyApproved = Boolean(
		policyMatchesActive && approvedPolicyHashes.includes(policyHash),
	);
	checks.authorization_policy_hash_matches_approved_anchor = policyIndependentlyApproved;
	if (!policyIndependentlyApproved) {
		reasons.push(
			"no independently approved active policy hash is anchored; independent review + new anchor artifact required before LIVE",
		);
	}

	const budgetHash = auth.budgetSha256.trim().toLowerCase();
	checks.authorization_budget_hash_matches_anchor_budget = Boolean(
		SHA256_RE.test(budgetHash) &&
			budgetHash === anchors.budgetSha256.toLowerCase() &&
			budgetHash === current.budgetSha256.toLowerCase(),
	);
	if (!checks.authorization_budget_hash_matches_anchor_budget) {
		reasons.push("authorization.budgetSha256 does not match approved/current frozen budget");
	}

	const manifestsMatch = Boolean(
		auth.profileManifestFingerprints &&
			auth.profileManifestFingerprints.I0 === anchors.profileManifestFingerprints.I0 &&
			auth.profileManifestFingerprints.I1 === anchors.profileManifestFingerprints.I1 &&
			auth.profileManifestFingerprints.I0 === current.profileManifestFingerprints.I0 &&
			auth.profileManifestFingerprints.I1 === current.profileManifestFingerprints.I1,
	);
	checks.authorization_profile_fingerprints_match_anchor = manifestsMatch;
	if (!manifestsMatch) {
		reasons.push("authorization I0/I1 manifest fingerprints do not match approved/current manifests");
	}

	const skillMatches = Boolean(
		SHA256_RE.test(auth.skillSha256) &&
			auth.skillSha256.toLowerCase() === anchors.skillSha256.toLowerCase() &&
			auth.skillSha256.toLowerCase() === current.skillSha256.toLowerCase(),
	);
	checks.authorization_skill_hash_matches_anchor = skillMatches;
	if (!skillMatches) reasons.push("authorization.skillSha256 does not match approved/current skill hash");

	const verifierMatches = Boolean(
		SHA256_RE.test(auth.verifierSha256) &&
			auth.verifierSha256.toLowerCase() === anchors.verifierSha256.toLowerCase() &&
			auth.verifierSha256.toLowerCase() === current.verifierSha256.toLowerCase(),
	);
	checks.authorization_verifier_hash_matches_anchor = verifierMatches;
	if (!verifierMatches) {
		reasons.push("authorization.verifierSha256 does not match approved/current verifier artifact hash");
	}

	const observedConfigSha = host?.commandCodeConfig.sha256?.toLowerCase() ?? null;
	const configMatches = Boolean(
		SHA256_RE.test(auth.hostConfigSha256) &&
			observedConfigSha &&
			auth.hostConfigSha256.toLowerCase() === observedConfigSha,
	);
	checks.authorization_host_config_matches_observed = configMatches;
	if (!configMatches) {
		reasons.push(
			"authorization.hostConfigSha256 does not match observed CommandCode config fingerprint",
		);
	}
	if (!host?.commandCodeConfig.observed || !observedConfigSha) {
		reasons.push("CommandCode config fingerprint was not observed on host");
	}
	if (!host?.commandCodeCredential.available) {
		reasons.push("CommandCode credential was not observed as available in memory");
	}

	return {
		allowed: reasons.length === 0,
		reasons: [...new Set(reasons)],
		checks,
	};
}
