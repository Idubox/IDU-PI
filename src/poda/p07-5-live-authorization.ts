/**
 * PODA v0.1 — independent operator authorization root.
 *
 * The approval artifact is supplied outside the mission spec, binds the full
 * effective spec bytes and every critical component hash, expires, and is
 * consumed once through a host-only locked registry. The executor can neither
 * issue nor approve its own authorization.
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	sha256Canonical,
	evaluatePodaLiveReadiness,
	type PodaLiveActivationEnvelope,
} from "./p07-5-live-readiness.js";
import {
	verifyPodaBuildIdentity,
	type PodaBuildIdentity,
	type PodaExpectedBuildIdentity,
} from "./p07-5-build-identity.js";
import { PODA_PI_LAUNCH_ISOLATION_FLAGS } from "./p07-5-docker-pi-executor.js";
import type { PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import type { QuotaSnapshot } from "../types.js";

export interface PodaLiveAuthorizationArtifact {
	readonly schemaVersion: 1;
	readonly authorizationId: string;
	readonly runId: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly issuedAt: string;
	readonly expiresAt: string;
	readonly missionId: string;
	readonly specSha256: string;
	readonly specCanonicalSha256: string;
	readonly missionContractSha256: string;
	readonly budgetSha256: string;
	readonly policySha256: string;
	readonly toolsSha256: string;
	readonly workspaceManifestSha256: string;
	readonly verificationSha256: string;
	readonly executorIdentitySha256: string;
	readonly providerAccountSha256: string;
	readonly verifierSha256: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly activationSha256: string;
	readonly build: PodaExpectedBuildIdentity;
	readonly serviceWindowProvenance: "service_window_unpinned";
	readonly modelRevisionAttribution: "none";
	readonly policyPromotionAllowed: false;
}

export interface PodaLiveAuthorizationFile {
	readonly schemaVersion: 1;
	readonly authorization: PodaLiveAuthorizationArtifact;
	readonly activation: PodaLiveActivationEnvelope;
}

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const FORBIDDEN_REFS = new Set(["main", "master", "head", "origin/main", "origin/master"]);

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function listWorkspaceFiles(root: string, base = root): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		if (entry.isSymbolicLink()) continue;
		if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
		const abs = join(root, entry.name);
		if (entry.isDirectory()) out.push(...listWorkspaceFiles(abs, base));
		else if (entry.isFile()) out.push(abs.slice(base.length + 1).replace(/\\/g, "/"));
	}
	return out.sort();
}

export function computePodaWorkspaceManifestSha256(spec: PodaV01MissionSpec): string {
	const workspace = spec.workspace;
	if (workspace.kind === "fixture") {
		const entries = Object.keys(workspace.initialFiles)
			.sort()
			.map((path) => ({
				path,
				sha256: sha256(workspace.initialFiles[path]),
			}));
		return sha256Canonical(entries);
	}
	const source = workspace.sourceDir;
	if (!existsSync(source)) return sha256Canonical({ missingWorkspace: source });
	const entries = listWorkspaceFiles(source).map((path) => ({
		path,
		sha256: sha(join(source, path)),
	}));
	return sha256Canonical(entries);
}

function sha(path: string): string {
	return sha256(readFileSync(path));
}

export function computePodaSpecBindings(params: {
	readonly spec: PodaV01MissionSpec;
	readonly activation: PodaLiveActivationEnvelope;
	readonly rawSpecSha256: string;
}): Omit<
	PodaLiveAuthorizationArtifact,
	| "schemaVersion"
	| "authorizationId"
	| "runId"
	| "operatorId"
	| "authorizationReference"
	| "issuedAt"
	| "expiresAt"
	| "build"
	| "serviceWindowProvenance"
	| "modelRevisionAttribution"
	| "policyPromotionAllowed"
> {
	const spec = params.spec;
	const activation = params.activation;
	const policy = spec.upstream.mode === "real_provider" ? spec.upstream.policy : null;
	return {
		missionId: spec.missionContract.missionId,
		specSha256: params.rawSpecSha256,
		specCanonicalSha256: sha256Canonical(spec),
		missionContractSha256: sha256Canonical(spec.missionContract),
		budgetSha256: sha256Canonical(spec.missionContract.budget),
		policySha256: sha256Canonical(policy),
		toolsSha256: sha256Canonical([...spec.executor.tools].sort()),
		workspaceManifestSha256: computePodaWorkspaceManifestSha256(spec),
		verificationSha256: sha256Canonical(spec.verification),
		executorIdentitySha256: sha256Canonical({
			executorId: spec.executor.executorId,
			harness: spec.executor.harness,
			provider: spec.executor.provider,
			model: spec.executor.model,
			piVersion: spec.executor.piVersion ?? null,
			imageTag: spec.executor.imageTag ?? null,
			piPackageDir: spec.executor.piPackageDir,
			maxOutputTokensPerRequest: spec.executor.maxOutputTokensPerRequest ?? null,
			reasoningProfile: spec.executor.reasoning ?? null,
			dependencySourceDir: spec.executor.dependencySourceDir ?? null,
			launchIsolationFlags: PODA_PI_LAUNCH_ISOLATION_FLAGS,
		}),
		providerAccountSha256: sha256Canonical({
			provider: activation.provider.provider,
			accountLabel: activation.provider.accountLabel,
			endpoint: activation.provider.endpoint,
			modelAlias: activation.provider.modelAlias,
			subscription: activation.provider.subscription,
			harnessVersion: activation.provider.harnessVersion,
			credentialFingerprintSha256: activation.provider.credentialFingerprintSha256,
		}),
		verifierSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		activationSha256: sha256Canonical(activation),
	};
}

export function buildPodaLiveAuthorization(params: {
	readonly spec: PodaV01MissionSpec;
	readonly activation: PodaLiveActivationEnvelope;
	readonly rawSpecSha256: string;
	readonly authorizationId: string;
	readonly runId: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly issuedAt: string;
	readonly expiresAt: string;
	readonly build: PodaExpectedBuildIdentity;
}): PodaLiveAuthorizationArtifact {
	const bindings = computePodaSpecBindings(params);
	return {
		schemaVersion: 1,
		authorizationId: params.authorizationId,
		runId: params.runId,
		operatorId: params.operatorId,
		authorizationReference: params.authorizationReference,
		issuedAt: params.issuedAt,
		expiresAt: params.expiresAt,
		...bindings,
		build: params.build,
		serviceWindowProvenance: "service_window_unpinned",
		modelRevisionAttribution: "none",
		policyPromotionAllowed: false,
	};
}

export interface PodaLiveAuthorizationVerification {
	readonly allowed: boolean;
	readonly reasons: string[];
	readonly checks: Record<string, boolean>;
}

export function verifyPodaLiveAuthorization(params: {
	readonly spec: PodaV01MissionSpec;
	readonly rawSpecSha256: string;
	readonly authorization: PodaLiveAuthorizationArtifact | null;
	readonly activation: PodaLiveActivationEnvelope | null;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly buildIdentity: PodaBuildIdentity;
	readonly quotaSnapshot: QuotaSnapshot | null;
	readonly brokerCredentialPresent: boolean;
	readonly credentialFingerprintSha256: string | null;
	readonly workerEnvKeys: readonly string[];
	readonly brokerEnvKeys: readonly string[];
	readonly nowMs?: number;
	readonly allowScriptedRehearsal?: boolean;
}): PodaLiveAuthorizationVerification {
	const reasons: string[] = [];
	const checks: Record<string, boolean> = {};
	const now = params.nowMs ?? Date.now();
	const spec = params.spec;
	const a = params.authorization;
	const activation = params.activation;
	checks.authorization_present = a !== null;
	checks.activation_present = activation !== null;
	if (!a || !activation) {
		reasons.push("external operator authorization and activation artifacts are required");
		return { allowed: false, reasons, checks };
	}
	checks.schema = a.schemaVersion === 1;
	if (!checks.schema) reasons.push("authorization schemaVersion must be 1");
	checks.operator_matches_cli = a.operatorId === params.operatorId;
	checks.reference_matches_cli = a.authorizationReference === params.authorizationReference;
	checks.run_id_matches_activation = a.runId === activation.runId;
	checks.activation_operator_matches = activation.operatorId === a.operatorId;
	checks.activation_reference_matches = activation.authorizationReference === a.authorizationReference;
	checks.spec_operator_matches = spec.authorization.operatorId === a.operatorId;
	checks.spec_reference_matches =
		spec.authorization.authorizationReference === a.authorizationReference;
	if (!checks.operator_matches_cli) reasons.push("authorization operator differs from the submitting operator");
	if (!checks.reference_matches_cli) reasons.push("authorization reference differs from the submitted authorization");
	if (!checks.run_id_matches_activation) reasons.push("authorization RunId differs from the activation RunId");
	if (!checks.activation_operator_matches) reasons.push("activation operator differs from the operator authorization");
	if (!checks.activation_reference_matches) {
		reasons.push("activation authorization reference differs from the operator authorization");
	}
	if (!checks.spec_operator_matches) reasons.push("mission spec operator differs from the operator authorization");
	if (!checks.spec_reference_matches) {
		reasons.push("mission spec authorization reference differs from the operator authorization");
	}
	for (const [name, value] of Object.entries({
		authorizationId: a.authorizationId,
		runId: a.runId,
		operatorId: a.operatorId,
		authorizationReference: a.authorizationReference,
	})) {
		checks[`present_${name}`] = typeof value === "string" && value.trim().length > 0;
		if (!checks[`present_${name}`]) reasons.push(`authorization ${name} missing`);
	}
	const issued = Date.parse(a.issuedAt);
	const expires = Date.parse(a.expiresAt);
	checks.valid_dates = Number.isFinite(issued) && Number.isFinite(expires);
	checks.not_expired = Number.isFinite(expires) && expires > now;
	checks.issued_not_future = Number.isFinite(issued) && issued <= now + 5 * 60_000;
	if (!checks.valid_dates) reasons.push("authorization issuedAt/expiresAt invalid");
	if (!checks.not_expired) reasons.push("operator authorization expired");
	if (!checks.issued_not_future) reasons.push("authorization issuedAt is in the future");

	if (!params.allowScriptedRehearsal) {
		checks.real_upstream_mode = spec.upstream.mode === "real_provider";
		if (!checks.real_upstream_mode) reasons.push("authorized live mission must use real_provider upstream");
	}
	checks.spec_activation_not_self_issued =
		spec.upstream.mode !== "real_provider" || spec.upstream.activation === null;
	if (!checks.spec_activation_not_self_issued) {
		reasons.push("activation must be supplied outside the mission spec; the spec cannot approve itself");
	}
	const recomputed = computePodaSpecBindings({ spec, activation, rawSpecSha256: params.rawSpecSha256 });
	const bindingFields = [
		"missionId",
		"specSha256",
		"specCanonicalSha256",
		"missionContractSha256",
		"budgetSha256",
		"policySha256",
		"toolsSha256",
		"workspaceManifestSha256",
		"verificationSha256",
		"executorIdentitySha256",
		"providerAccountSha256",
		"verifierSha256",
		"approvedRevisionRef",
		"approvedRevisionSha",
		"activationSha256",
	] as const;
	for (const field of bindingFields) {
		checks[`binding_${field}`] = (a[field] as unknown) === (recomputed[field] as unknown);
		if (!checks[`binding_${field}`]) reasons.push(`authorization binding mismatch: ${field}`);
	}
	if (!SHA64.test(a.specSha256) || !SHA64.test(a.specCanonicalSha256)) {
		reasons.push("authorization spec hashes must be sha256");
	}
	checks.approved_revision_ref = !FORBIDDEN_REFS.has(a.approvedRevisionRef.toLowerCase());
	checks.approved_revision_sha = SHA40.test(a.approvedRevisionSha);
	if (!checks.approved_revision_ref) reasons.push("authorization revision ref is mutable/forbidden");
	if (!checks.approved_revision_sha) reasons.push("authorization revision SHA invalid");
	checks.verifier_approved_revision =
		spec.verification.candidateExecutor.kind === "approved_revision" &&
		spec.verification.evaluator.kind === "approved_revision" &&
		(spec.verification.protectedArtifacts ?? []).every(
			(artifact) => artifact.source.kind === "approved_revision",
		);
	if (!checks.verifier_approved_revision) {
		reasons.push("all verifier artifacts must come from an approved revision, not operator/local files");
	}
	const buildCheck = verifyPodaBuildIdentity({ expected: a.build, actual: params.buildIdentity });
	checks.build_identity = buildCheck.valid;
	reasons.push(...buildCheck.reasons);
	checks.activation_build_matches_authorization = sha256Canonical(activation.build) === sha256Canonical(a.build);
	if (!checks.activation_build_matches_authorization) {
		reasons.push("activation build binding differs from the operator authorization");
	}
	checks.credential_fingerprint =
		Boolean(params.credentialFingerprintSha256) &&
		params.credentialFingerprintSha256 === activation.provider.credentialFingerprintSha256;
	if (!checks.credential_fingerprint) {
		reasons.push("credential fingerprint does not match the authorized account/credential binding");
	}
	const readiness = evaluatePodaLiveReadiness({
		envelope: activation,
		missionContract: spec.missionContract,
		policy: spec.upstream.mode === "real_provider" ? spec.upstream.policy : null,
		approvedRevisionRef: spec.missionContract.independentVerifier.approvedRevisionRef,
		approvedRevisionSha: spec.missionContract.independentVerifier.approvedRevisionSha,
		verifierArtifactSha256: spec.missionContract.independentVerifier.verifierArtifactSha256,
		quotaSnapshot: params.quotaSnapshot,
		brokerCredentialPresent: params.brokerCredentialPresent,
		workerEnvKeys: params.workerEnvKeys,
		brokerEnvKeys: params.brokerEnvKeys,
		buildIdentity: params.buildIdentity,
		nowMs: now,
	});
	checks.activation_readiness = readiness.allowed;
	reasons.push(...readiness.reasons);
	checks.service_window_provenance =
		a.serviceWindowProvenance === "service_window_unpinned" &&
		a.modelRevisionAttribution === "none" &&
		a.policyPromotionAllowed === false;
	if (!checks.service_window_provenance) {
		reasons.push("authorization must preserve service_window_unpinned and forbid model-revision/policy promotion");
	}
	return { allowed: reasons.length === 0, reasons: [...new Set(reasons)], checks };
}

export interface PodaAuthorizationRegistry {
	readonly schemaVersion: 1;
	readonly used: readonly {
		readonly authorizationId: string;
		readonly runId: string;
		readonly specSha256: string;
		readonly usedAt: string;
	}[];
}

/**
 * Authority root fixed by the OS user account, independent of IDU_HOME and
 * invocation-controlled environment/config overrides. The trust boundary is
 * the local operator account and the host OS; a compromised local OS/user can
 * still alter local files and is explicitly out of scope.
 */
export function resolvePodaAuthorityRoot(): string {
	const info = userInfo();
	if (!info || typeof info.homedir !== "string" || !isAbsolute(info.homedir)) {
		throw new Error("OS user authority root could not be resolved");
	}
	return resolve(info.homedir);
}

export function resolvePodaCanonicalAuthorizationRegistryPath(): string {
	return join(resolvePodaAuthorityRoot(), ".idu", "poda", "live-authorization-registry.json");
}

function validateRegistryEntries(parsed: PodaAuthorizationRegistry): string[] {
	const reasons: string[] = [];
	if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.used)) {
		return ["authorization registry schema is invalid"];
	}
	const ids = new Set<string>();
	const runs = new Set<string>();
	const specs = new Set<string>();
	for (const [index, entry] of parsed.used.entries()) {
		if (
			!entry ||
			typeof entry.authorizationId !== "string" || !entry.authorizationId.trim() ||
			typeof entry.runId !== "string" || !entry.runId.trim() ||
			typeof entry.specSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.specSha256) ||
			typeof entry.usedAt !== "string" || !Number.isFinite(Date.parse(entry.usedAt))
		) {
			reasons.push(`authorization registry entry ${index + 1} is malformed`);
			continue;
		}
		if (ids.has(entry.authorizationId) || runs.has(entry.runId) || specs.has(entry.specSha256)) {
			reasons.push(`authorization registry entry ${index + 1} duplicates an existing authorization identity`);
		}
		ids.add(entry.authorizationId);
		runs.add(entry.runId);
		specs.add(entry.specSha256);
	}
	return reasons;
}

function readRegistry(path: string, requireExisting = false): PodaAuthorizationRegistry {
	if (existsSync(path)) {
		let parsed: PodaAuthorizationRegistry;
		try {
			const stat = lstatSync(path);
			if (stat.isSymbolicLink()) {
				throw new Error("authorization registry path is a symlink; refusing unknown authority");
			}
			parsed = JSON.parse(readFileSync(path, "utf8")) as PodaAuthorizationRegistry;
		} catch (err) {
			if (err instanceof Error && err.message.includes("symlink")) throw err;
			throw new Error("authorization registry is corrupted; refusing to reuse an unknown state");
		}
		const validation = validateRegistryEntries(parsed);
		if (validation.length > 0) throw new Error(validation.join("; "));
		return parsed;
	}
	if (requireExisting) {
		throw new Error("canonical authorization registry is missing; refusing to restart history");
	}
	return { schemaVersion: 1, used: [] };
}

export function inspectPodaAuthorizationRegistry(
	path: string,
	options: { readonly requireExisting?: boolean } = {},
): { ok: boolean; reasons: string[] } {
	try {
		readRegistry(path, options.requireExisting === true);
		return { ok: true, reasons: [] };
	} catch (err) {
		return { ok: false, reasons: [err instanceof Error ? err.message : String(err)] };
	}
}

/** Consumes an authorization exactly once; protected by an atomic lock for concurrent attempts. */
export async function consumePodaLiveAuthorization(params: {
	readonly authorization: PodaLiveAuthorizationArtifact;
	readonly registryPath: string;
	readonly nowMs?: number;
	readonly requireExistingRegistry?: boolean;
}): Promise<{ consumed: boolean; reasons: string[] }> {
	const lockPath = `${params.registryPath}.lock`;
	mkdirSync(join(params.registryPath, ".."), { recursive: true });
	let lockAcquired = false;
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			mkdirSync(lockPath);
			lockAcquired = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}
	if (!lockAcquired) {
		return { consumed: false, reasons: ["authorization registry lock could not be acquired"] };
	}
	try {
		let registry: PodaAuthorizationRegistry;
		try {
			registry = readRegistry(params.registryPath, params.requireExistingRegistry === true);
		} catch (err) {
			return { consumed: false, reasons: [err instanceof Error ? err.message : String(err)] };
		}
		// Revalidate expiry INSIDE the critical section: pre-lock verification is
		// not sufficient while lock contention can delay consumption.
		const criticalNow = params.nowMs ?? Date.now();
		const issued = Date.parse(params.authorization.issuedAt);
		const expires = Date.parse(params.authorization.expiresAt);
		if (!Number.isFinite(issued) || !Number.isFinite(expires)) {
			return { consumed: false, reasons: ["authorization issuedAt/expiresAt invalid at consumption critical section"] };
		}
		if (expires <= criticalNow) {
			return { consumed: false, reasons: ["operator authorization expired at consumption critical section"] };
		}
		if (issued > criticalNow + 5 * 60_000) {
			return { consumed: false, reasons: ["authorization issuedAt is in the future at consumption critical section"] };
		}
		const reused = registry.used.some(
			(entry) =>
				entry.authorizationId === params.authorization.authorizationId ||
				entry.runId === params.authorization.runId ||
				entry.specSha256 === params.authorization.specSha256,
		);
		if (reused) {
			return { consumed: false, reasons: ["authorization was already used; one-time authorization required"] };
		}
		const next: PodaAuthorizationRegistry = {
			schemaVersion: 1,
			used: [
				...registry.used,
				{
					authorizationId: params.authorization.authorizationId,
					runId: params.authorization.runId,
					specSha256: params.authorization.specSha256,
					usedAt: new Date(criticalNow).toISOString(),
				},
			],
		};
		const tempPath = `${params.registryPath}.tmp-${process.pid}-${Date.now()}`;
		writeFileSync(tempPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
		renameSync(tempPath, params.registryPath);
		return { consumed: true, reasons: [] };
	} finally {
		try {
			rmdirSync(lockPath);
		} catch {
			// best effort; a stale lock fails closed on the next attempt
		}
	}
}
