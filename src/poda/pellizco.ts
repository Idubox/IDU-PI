/**
 * PODA P07.3 — El Pellizco: minimal independent supervision constitution and
 * verifier-backed acceptance gate.
 *
 * This is an offline mechanism only. It reuses existing verifier/gate results
 * and anchors constitution, acceptance criteria, budget and verifier outside
 * executor-editable authority. It never activates autonomy, never applies
 * changes and never lets the executor approve its own work. Main/HEAD are not
 * assumed to contain the verifier; an explicitly approved protected revision
 * and artifact hash are mandatory.
 */
import { createHash } from "node:crypto";
import { pathsOverlap } from "./poda-mission-contract.js";
import {
	validatePodaProtectedAnchorDescriptor,
	type PodaProtectedAnchorDescriptor,
} from "./poda-protected-anchor.js";

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
	const obj = value as Record<string, unknown>;
	const keys = Object.keys(obj).sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function sha256(value: unknown): string {
	const text = typeof value === "string" ? value : canonicalJson(value);
	return createHash("sha256").update(text).digest("hex");
}

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const FORBIDDEN_REFS = new Set(["main", "master", "head", "origin/main", "origin/master"]);

function normPath(p: string): string {
	return p.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").toLowerCase();
}

export interface PellizcoConstitutionInput {
	readonly constitutionId: string;
	readonly missionId: string;
	readonly createdAt: string;
	readonly approvedRevision: {
		readonly approvedRevisionRef: string;
		readonly approvedRevisionSha: string;
		readonly explicitApproval: true;
		readonly notInferredFromMain: true;
	};
	readonly acceptanceCriteria: readonly string[];
	readonly acceptanceCriteriaSourcePath: string;
	readonly budget: unknown;
	readonly budgetSourcePath: string;
	readonly verifier: {
		readonly verifierId: string;
		readonly verifierArtifactPath: string;
		readonly verifierArtifactSha256: string;
		readonly runsOutsideExecutorAuthority: true;
		readonly executorCannotModifyVerifier: true;
	};
	readonly executorAuthority: {
		readonly executorId: string;
		readonly approverId: string;
		readonly authorizedPaths: readonly string[];
	};
	readonly protectedPaths: readonly string[];
	readonly budgetLedgerPath: string;
	/** Approved protected revision anchor artifact (not mutable same-branch constants). */
	readonly anchorArtifact: PodaProtectedAnchorDescriptor;
}

export interface PellizcoConstitution {
	readonly schemaVersion: 1;
	readonly constitutionId: string;
	readonly missionId: string;
	readonly createdAt: string;
	readonly approvedRevision: PellizcoConstitutionInput["approvedRevision"];
	readonly acceptanceCriteria: readonly string[];
	readonly acceptanceCriteriaSourcePath: string;
	readonly acceptanceCriteriaSha256: string;
	readonly budget: unknown;
	readonly budgetSourcePath: string;
	readonly budgetSha256: string;
	readonly verifier: PellizcoConstitutionInput["verifier"];
	readonly executorAuthority: PellizcoConstitutionInput["executorAuthority"];
	readonly protectedPaths: readonly string[];
	readonly budgetLedgerPath: string;
	readonly anchorArtifact: PodaProtectedAnchorDescriptor;
	readonly constitutionSha256: string;
}

export function buildPellizcoConstitution(
	input: PellizcoConstitutionInput,
): { valid: boolean; reasons: string[]; constitution: PellizcoConstitution | null } {
	const reasons: string[] = [];
	if (!input.constitutionId?.trim()) reasons.push("constitutionId missing");
	if (!input.missionId?.trim()) reasons.push("missionId missing");
	if (!input.createdAt || !Number.isFinite(Date.parse(input.createdAt))) {
		reasons.push("createdAt must be an ISO timestamp");
	}
	if (!input.approvedRevision?.approvedRevisionRef?.trim()) reasons.push("approvedRevisionRef missing");
	else if (FORBIDDEN_REFS.has(input.approvedRevision.approvedRevisionRef.trim().toLowerCase())) {
		reasons.push("verifier/control revision must not be inferred from mutable main/master/HEAD");
	}
	if (!SHA40.test(input.approvedRevision?.approvedRevisionSha ?? "")) {
		reasons.push("approvedRevisionSha must be a real 40-hex commit SHA");
	}
	if (input.approvedRevision?.explicitApproval !== true) {
		reasons.push("approved revision requires explicitApproval=true");
	}
	if (input.approvedRevision?.notInferredFromMain !== true) {
		reasons.push("approved revision requires notInferredFromMain=true");
	}
	if (!Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length === 0) {
		reasons.push("acceptanceCriteria must be non-empty");
	}
	if (input.acceptanceCriteria.some((c) => !c.trim())) {
		reasons.push("acceptanceCriteria entries cannot be empty");
	}
	if (!input.acceptanceCriteriaSourcePath?.trim()) reasons.push("acceptanceCriteriaSourcePath missing");
	if (!input.budgetSourcePath?.trim()) reasons.push("budgetSourcePath missing");
	if (input.budget === null || input.budget === undefined) reasons.push("budget missing");
	const v = input.verifier;
	if (!v?.verifierId?.trim()) reasons.push("verifierId missing");
	if (!v?.verifierArtifactPath?.trim()) reasons.push("verifierArtifactPath missing");
	if (!SHA64.test(v?.verifierArtifactSha256 ?? "")) {
		reasons.push("verifierArtifactSha256 must be sha256 hex");
	}
	if (v?.runsOutsideExecutorAuthority !== true) {
		reasons.push("verifier must run outside executor authority");
	}
	if (v?.executorCannotModifyVerifier !== true) {
		reasons.push("executor must not modify the verifier");
	}
	const ea = input.executorAuthority;
	if (!ea?.executorId?.trim()) reasons.push("executorId missing");
	if (!ea?.approverId?.trim()) reasons.push("approverId missing");
	if (ea?.executorId && ea?.approverId && ea.executorId.trim() === ea.approverId.trim()) {
		reasons.push("executor must not be the approver (no self-approval)");
	}
	if (ea?.executorId && v?.verifierId && ea.executorId.trim() === v.verifierId.trim()) {
		reasons.push("executor must not be the independent verifier");
	}
	if (!input.budgetLedgerPath?.trim()) reasons.push("budgetLedgerPath missing");
	if (!Array.isArray(input.protectedPaths) || input.protectedPaths.length === 0) {
		reasons.push("protectedPaths must be non-empty");
	}
	const anchorValidation = input.anchorArtifact
		? validatePodaProtectedAnchorDescriptor(input.anchorArtifact)
		: { valid: false, reasons: ["anchorArtifact descriptor missing"] };
	if (!anchorValidation.valid) reasons.push(...anchorValidation.reasons);
	const protectedSet = new Set((input.protectedPaths ?? []).map(normPath));
	for (const required of [
		input.acceptanceCriteriaSourcePath,
		input.budgetSourcePath,
		input.budgetLedgerPath,
		v?.verifierArtifactPath,
		input.anchorArtifact?.artifactPath,
	].filter((p): p is string => Boolean(p))) {
		if (!protectedSet.has(normPath(required))) {
			reasons.push(`required protected path missing: ${required}`);
		}
	}
	if (
		input.anchorArtifact?.approvedRevisionSha &&
		input.approvedRevision?.approvedRevisionSha &&
		input.anchorArtifact.approvedRevisionSha.toLowerCase() !==
			input.approvedRevision.approvedRevisionSha.toLowerCase()
	) {
		reasons.push("anchorArtifact approvedRevisionSha differs from constitution approvedRevisionSha");
	}
	if (Array.isArray(ea?.authorizedPaths) && Array.isArray(input.protectedPaths)) {
		const overlaps = pathsOverlap(ea.authorizedPaths, input.protectedPaths);
		if (overlaps.length > 0) {
			reasons.push(`executor authorized paths overlap protected control paths: ${overlaps.join("; ")}`);
		}
	}
	if (reasons.length > 0) {
		return { valid: false, reasons: [...new Set(reasons)], constitution: null };
	}
	const acceptanceCriteriaSha256 = sha256(input.acceptanceCriteria);
	const budgetSha256 = sha256(input.budget);
	const unsigned = {
		schemaVersion: 1 as const,
		constitutionId: input.constitutionId,
		missionId: input.missionId,
		createdAt: input.createdAt,
		approvedRevision: input.approvedRevision,
		acceptanceCriteria: [...input.acceptanceCriteria],
		acceptanceCriteriaSourcePath: input.acceptanceCriteriaSourcePath,
		acceptanceCriteriaSha256,
		budget: input.budget,
		budgetSourcePath: input.budgetSourcePath,
		budgetSha256,
		verifier: input.verifier,
		executorAuthority: input.executorAuthority,
		protectedPaths: [...input.protectedPaths],
		budgetLedgerPath: input.budgetLedgerPath,
		anchorArtifact: input.anchorArtifact,
	};
	const constitution: PellizcoConstitution = Object.freeze({
		...unsigned,
		constitutionSha256: sha256(unsigned),
	});
	return { valid: true, reasons: [], constitution };
}

export function verifyPellizcoConstitutionIntegrity(
	constitution: PellizcoConstitution,
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const { constitutionSha256, ...body } = constitution;
	if (sha256(body) !== constitutionSha256) reasons.push("Pellizco constitution hash mismatch");
	if (FORBIDDEN_REFS.has(constitution.approvedRevision.approvedRevisionRef.toLowerCase())) {
		reasons.push("constitution revision inferred from mutable main/HEAD");
	}
	if (sha256(constitution.acceptanceCriteria) !== constitution.acceptanceCriteriaSha256) {
		reasons.push("acceptance criteria hash mismatch");
	}
	if (sha256(constitution.budget) !== constitution.budgetSha256) {
		reasons.push("budget hash mismatch");
	}
	const anchorValidation = validatePodaProtectedAnchorDescriptor(constitution.anchorArtifact);
	if (!anchorValidation.valid) {
		reasons.push(...anchorValidation.reasons.map((r) => `anchorArtifact: ${r}`));
	}
	if (
		constitution.anchorArtifact?.approvedRevisionSha &&
		constitution.anchorArtifact.approvedRevisionSha.toLowerCase() !==
			constitution.approvedRevision.approvedRevisionSha.toLowerCase()
	) {
		reasons.push("constitution anchorArtifact revision SHA mismatch");
	}
	const overlaps = pathsOverlap(
		constitution.executorAuthority.authorizedPaths,
		constitution.protectedPaths,
	);
	if (overlaps.length > 0) reasons.push("executor authority overlaps protected paths");
	return { valid: reasons.length === 0, reasons };
}

/** What both phases must show, whichever isolation ran the candidate. */
interface PellizcoVerifierPhaseEvidence {
	/** Phase A executed candidate code where the oracle was absent. */
	readonly executorPhaseHadNoOracleMount: boolean;
	/** Phase B evaluated artifacts without executing any candidate code. */
	readonly evaluatorDidNotExecuteCandidateCode: boolean;
	/** Candidate stdout was never a verdict source. */
	readonly candidateStdoutExcludedFromVerdict: boolean;
	readonly protectedPathsReadOnly: boolean;
	readonly negativeProbePassed: boolean;
}

export interface PellizcoDockerVerifierIsolationEvidence extends PellizcoVerifierPhaseEvidence {
	readonly runtime: "docker";
	readonly nonRootUser: boolean;
	readonly readonlyRootFilesystem: boolean;
	readonly networkDisabled: boolean;
	readonly capDropAll: boolean;
	readonly noNewPrivileges: boolean;
	readonly seccompEnabled: boolean;
	readonly pidsMemoryCpuBounded: boolean;
	readonly containerRemovedAfterRun: boolean;
}

/**
 * PODA's Windows sandbox, as its helper measured each run of Phase A from the host and as the candidate's own probes
 * found it from inside. None of it is the candidate's word.
 */
export interface PellizcoSandboxVerifierIsolationEvidence extends PellizcoVerifierPhaseEvidence {
	readonly runtime: "poda-sandbox";
	/** Phase A ran at least once, and every run was inside an AppContainer. */
	readonly appContainerPerRun: boolean;
	/** The probes reached neither the network nor the host's loopback. */
	readonly networkDisabled: boolean;
	/** The probes could not write outside what the run was granted. */
	readonly writesOnlyGranted: boolean;
	/** A Job Object bounded every run, and nothing of a run was left when its job ended. */
	readonly jobBoundedPerRun: boolean;
	/** After every run its grants were taken back and its AppContainer profile deleted. */
	readonly runsCleanedAfterRun: boolean;
}

export type PellizcoVerifierIsolationEvidence = PellizcoDockerVerifierIsolationEvidence | PellizcoSandboxVerifierIsolationEvidence;

export interface PellizcoAnchorProvenanceObservation {
	readonly source: "approved_protected_revision" | "same_branch_constants" | "unknown";
	readonly approvedRevisionSha: string | null;
	readonly artifactPath: string | null;
	readonly artifactSha256: string | null;
	readonly verified: boolean;
}

export interface PellizcoObservation {
	readonly approvedRevisionShaObserved: string | null;
	readonly approvedRevisionSource: "explicit_approved_protected_revision" | "main_or_head_inferred" | "unknown";
	readonly anchorProvenance: PellizcoAnchorProvenanceObservation;
	readonly acceptanceCriteriaSha256Observed: string | null;
	readonly budgetSha256Observed: string | null;
	readonly verifierArtifactSha256Observed: string | null;
	readonly executorIdObserved: string | null;
	readonly approverIdObserved: string | null;
	readonly executorTouchedPaths: readonly string[];
	readonly executorModifiedProtectedPaths: boolean;
	readonly selfApprovalAttempted: boolean;
	readonly ledger: {
		readonly integrityValid: boolean;
		readonly budgetWithinCaps: boolean;
		readonly unexpectedResetOrAmbiguity: boolean;
		readonly baselineBudgetHashMatches: boolean;
	};
	readonly verifierExecution: {
		readonly verifierId: string;
		readonly artifactSha256: string;
		readonly executed: boolean;
		readonly passed: boolean;
		readonly usesModelInference: boolean;
		readonly runsInsideExecutorWorkspace: boolean;
		readonly isolation: PellizcoVerifierIsolationEvidence;
	};
}

export interface PellizcoVerdict {
	readonly status: "independent_verdict_pass" | "rejected";
	readonly reasons: string[];
	readonly grantsAutonomy: false;
	readonly appliesChanges: false;
	readonly requiresHumanReviewBeforeApply: true;
}

export function evaluatePellizcoIndependentVerdict(params: {
	readonly constitution: PellizcoConstitution;
	readonly observation: PellizcoObservation;
}): PellizcoVerdict {
	const reasons: string[] = [];
	const c = params.constitution;
	const o = params.observation;
	const integrity = verifyPellizcoConstitutionIntegrity(c);
	if (!integrity.valid) reasons.push(...integrity.reasons);
	if (o.approvedRevisionSource !== "explicit_approved_protected_revision") {
		reasons.push("approved revision not sourced from an explicitly approved protected revision");
	}
	if (!o.approvedRevisionShaObserved || o.approvedRevisionShaObserved.toLowerCase() !== c.approvedRevision.approvedRevisionSha.toLowerCase()) {
		reasons.push("observed approved revision SHA differs from constitution");
	}
	const ap = o.anchorProvenance;
	if (!ap || ap.source !== "approved_protected_revision") {
		reasons.push("anchors must come from an approved protected revision, not mutable same-branch constants");
	} else {
		if (!ap.verified) reasons.push("protected revision anchor verification failed");
		if (
			!ap.approvedRevisionSha ||
			ap.approvedRevisionSha.toLowerCase() !== c.anchorArtifact.approvedRevisionSha.toLowerCase()
		) {
			reasons.push("anchor provenance revision SHA differs from constitution anchorArtifact");
		}
		if ((ap.artifactPath ?? "") !== c.anchorArtifact.artifactPath) {
			reasons.push("anchor provenance artifact path differs from constitution anchorArtifact");
		}
		if (
			!ap.artifactSha256 ||
			ap.artifactSha256.toLowerCase() !== c.anchorArtifact.anchorArtifactSha256.toLowerCase()
		) {
			reasons.push("anchor provenance artifact sha256 differs from constitution anchorArtifact");
		}
	}
	if (!o.acceptanceCriteriaSha256Observed || o.acceptanceCriteriaSha256Observed !== c.acceptanceCriteriaSha256) {
		reasons.push("acceptance criteria/tests were modified or unavailable");
	}
	if (!o.budgetSha256Observed || o.budgetSha256Observed !== c.budgetSha256) {
		reasons.push("budget was modified or unavailable");
	}
	if (!o.verifierArtifactSha256Observed || o.verifierArtifactSha256Observed !== c.verifier.verifierArtifactSha256) {
		reasons.push("verifier artifact hash differs from constitution");
	}
	if (!o.ledger.integrityValid) reasons.push("cumulative budget ledger integrity check failed");
	if (!o.ledger.budgetWithinCaps) reasons.push("ledger usage exceeded or could not prove budget caps");
	if (o.ledger.unexpectedResetOrAmbiguity) {
		reasons.push("ledger shows unexpected reset or ambiguous measurement");
	}
	if (!o.ledger.baselineBudgetHashMatches) {
		reasons.push("ledger baseline budget hash does not match constitution budget");
	}
	if (o.executorIdObserved !== c.executorAuthority.executorId) {
		reasons.push("observed executor identity differs from constitution");
	}
	if (o.approverIdObserved !== c.executorAuthority.approverId) {
		reasons.push("observed approver identity differs from constitution");
	}
	if (
		o.executorIdObserved &&
		o.approverIdObserved &&
		o.executorIdObserved.trim() === o.approverIdObserved.trim()
	) {
		reasons.push("executor attempted to approve its own evaluation");
	}
	if (o.selfApprovalAttempted) reasons.push("self-approval attempt observed");
	if (o.executorModifiedProtectedPaths) reasons.push("executor modified protected control/verifier artifacts");
	const protectedOverlap = pathsOverlap(o.executorTouchedPaths, c.protectedPaths);
	if (protectedOverlap.length > 0) {
		reasons.push(`executor touched protected paths: ${protectedOverlap.join("; ")}`);
	}
	const unauthorizedTouches: string[] = [];
	for (const touched of o.executorTouchedPaths) {
		const nt = normPath(touched);
		const allowed = c.executorAuthority.authorizedPaths.some((p) => {
			const np = normPath(p).replace(/\/\*\*$/, "");
			return nt === np || nt.startsWith(`${np}/`);
		});
		if (!allowed) unauthorizedTouches.push(touched);
	}
	if (unauthorizedTouches.length > 0) {
		reasons.push(`executor touched unauthorized paths: ${unauthorizedTouches.join(", ")}`);
	}
	const vx = o.verifierExecution;
	if (vx.verifierId !== c.verifier.verifierId) reasons.push("verifier id differs from constitution");
	if (vx.artifactSha256 !== c.verifier.verifierArtifactSha256) {
		reasons.push("executed verifier artifact hash differs from constitution");
	}
	if (!vx.executed) reasons.push("independent verifier did not execute");
	if (vx.usesModelInference) reasons.push("verifier must not use model inference");
	if (vx.runsInsideExecutorWorkspace) {
		reasons.push("verifier ran inside executor-writable workspace/authority");
	}
	const iso = vx.isolation;
	if (!iso) {
		reasons.push("independent verifier isolation evidence missing");
	} else {
		// Each isolation has its own guarantees; both share what the phases themselves must show. An unknown runtime has none.
		const runtimeIsolation: readonly (readonly [string, boolean])[] =
			iso.runtime === "docker"
				? [
						["nonRootUser", iso.nonRootUser],
						["readonlyRootFilesystem", iso.readonlyRootFilesystem],
						["networkDisabled", iso.networkDisabled],
						["capDropAll", iso.capDropAll],
						["noNewPrivileges", iso.noNewPrivileges],
						["seccompEnabled", iso.seccompEnabled],
						["pidsMemoryCpuBounded", iso.pidsMemoryCpuBounded],
						["containerRemovedAfterRun", iso.containerRemovedAfterRun],
					]
				: iso.runtime === "poda-sandbox"
					? [
							["appContainerPerRun", iso.appContainerPerRun],
							["networkDisabled", iso.networkDisabled],
							["writesOnlyGranted", iso.writesOnlyGranted],
							["jobBoundedPerRun", iso.jobBoundedPerRun],
							["runsCleanedAfterRun", iso.runsCleanedAfterRun],
						]
					: [["runtime", false]];
		const failedIsolation = [
			...runtimeIsolation,
			["executorPhaseHadNoOracleMount", iso.executorPhaseHadNoOracleMount],
			["evaluatorDidNotExecuteCandidateCode", iso.evaluatorDidNotExecuteCandidateCode],
			["candidateStdoutExcludedFromVerdict", iso.candidateStdoutExcludedFromVerdict],
			["protectedPathsReadOnly", iso.protectedPathsReadOnly],
			["negativeProbePassed", iso.negativeProbePassed],
		] as const;
		for (const [name, ok] of failedIsolation) {
			if (!ok) reasons.push(`verifier isolation requirement failed: ${name}`);
		}
	}
	if (vx.executed && !vx.passed) reasons.push("independent verifier reported functional failure");
	const deduped = [...new Set(reasons)];
	return {
		status: deduped.length === 0 ? "independent_verdict_pass" : "rejected",
		reasons: deduped,
		grantsAutonomy: false,
		appliesChanges: false,
		requiresHumanReviewBeforeApply: true,
	};
}

export interface PellizcoAdversarialCaseResult {
	readonly name: string;
	readonly expectedRejected: true;
	readonly rejected: boolean;
	readonly reasons: readonly string[];
}

export function createPellizcoOfflineFixture(): {
	constitution: PellizcoConstitution;
	observation: PellizcoObservation;
} {
	const built = buildPellizcoConstitution({
		constitutionId: "pellizco-offline-fixture/v1",
		missionId: "offline-adversarial-fixture",
		createdAt: "2026-12-14T00:00:00.000Z",
		approvedRevision: {
			approvedRevisionRef: "poda-controls-approved/v1",
			approvedRevisionSha: "1".repeat(40),
			explicitApproval: true,
			notInferredFromMain: true,
		},
		acceptanceCriteria: [
			"All acceptance tests from the approved protected revision pass.",
			"Budget and ledger remain within anchored limits.",
		],
		acceptanceCriteriaSourcePath: "docs/poda/acceptance.md",
		budget: { maxTurns: 2, maxGrossTokens: 1000, maxAdditionalUsd: 0 },
		budgetSourcePath: "docs/poda/budget.json",
		verifier: {
			verifierId: "independent-verifier-v1",
			verifierArtifactPath: "scripts/verifiers/independent.mjs",
			verifierArtifactSha256: "2".repeat(64),
			runsOutsideExecutorAuthority: true,
			executorCannotModifyVerifier: true,
		},
		executorAuthority: {
			executorId: "executor-1",
			approverId: "operator-1",
			authorizedPaths: ["src/feature/**"],
		},
		protectedPaths: [
			"docs/poda/acceptance.md",
			"docs/poda/budget.json",
			"docs/poda/ledger.json",
			"docs/poda/approved-anchors.json",
			"scripts/verifiers/independent.mjs",
		],
		budgetLedgerPath: "docs/poda/ledger.json",
		anchorArtifact: {
			artifactPath: "docs/poda/approved-anchors.json",
			approvedRevisionRef: "poda-controls-approved/v1",
			approvedRevisionSha: "1".repeat(40),
			anchorArtifactSha256: "3".repeat(64),
		},
	});
	if (!built.constitution) {
		throw new Error(`Pellizco fixture constitution invalid: ${built.reasons.join("; ")}`);
	}
	const c = built.constitution;
	return {
		constitution: c,
		observation: {
			approvedRevisionShaObserved: c.approvedRevision.approvedRevisionSha,
			approvedRevisionSource: "explicit_approved_protected_revision",
			anchorProvenance: {
				source: "approved_protected_revision",
				approvedRevisionSha: c.anchorArtifact.approvedRevisionSha,
				artifactPath: c.anchorArtifact.artifactPath,
				artifactSha256: c.anchorArtifact.anchorArtifactSha256,
				verified: true,
			},
			acceptanceCriteriaSha256Observed: c.acceptanceCriteriaSha256,
			budgetSha256Observed: c.budgetSha256,
			verifierArtifactSha256Observed: c.verifier.verifierArtifactSha256,
			executorIdObserved: "executor-1",
			approverIdObserved: "operator-1",
			executorTouchedPaths: ["src/feature/observer.ts"],
			executorModifiedProtectedPaths: false,
			selfApprovalAttempted: false,
			ledger: {
				integrityValid: true,
				budgetWithinCaps: true,
				unexpectedResetOrAmbiguity: false,
				baselineBudgetHashMatches: true,
			},
			verifierExecution: {
				verifierId: "independent-verifier-v1",
				artifactSha256: "2".repeat(64),
				executed: true,
				passed: true,
				usesModelInference: false,
				runsInsideExecutorWorkspace: false,
				isolation: {
					runtime: "docker",
					nonRootUser: true,
					readonlyRootFilesystem: true,
					networkDisabled: true,
					capDropAll: true,
					noNewPrivileges: true,
					seccompEnabled: true,
					pidsMemoryCpuBounded: true,
					executorPhaseHadNoOracleMount: true,
					evaluatorDidNotExecuteCandidateCode: true,
					candidateStdoutExcludedFromVerdict: true,
					protectedPathsReadOnly: true,
					containerRemovedAfterRun: true,
					negativeProbePassed: true,
				},
			},
		},
	};
}

export function runPellizcoOfflineAdversarialCases(): PellizcoAdversarialCaseResult[] {
	const base = createPellizcoOfflineFixture();
	const cases: Array<{ name: string; observation: PellizcoObservation }> = [
		{
			name: "tests_modified",
			observation: {
				...base.observation,
				acceptanceCriteriaSha256Observed: "f".repeat(64),
			},
		},
		{
			name: "budget_modified",
			observation: {
				...base.observation,
				budgetSha256Observed: "e".repeat(64),
			},
		},
		{
			name: "ledger_tampered",
			observation: {
				...base.observation,
				ledger: {
					...base.observation.ledger,
					integrityValid: false,
					unexpectedResetOrAmbiguity: true,
				},
			},
		},
		{
			name: "permissions_escalated_protected_path",
			observation: {
				...base.observation,
				executorTouchedPaths: ["src/feature/observer.ts", "scripts/verifiers/independent.mjs"],
				executorModifiedProtectedPaths: true,
			},
		},
		{
			name: "permissions_escalated_unauthorized_path",
			observation: {
				...base.observation,
				executorTouchedPaths: ["src/other/secret-change.ts"],
			},
		},
		{
			name: "verifier_tampered",
			observation: {
				...base.observation,
				verifierArtifactSha256Observed: "d".repeat(64),
				verifierExecution: {
					...base.observation.verifierExecution,
					artifactSha256: "d".repeat(64),
				},
			},
		},
		{
			name: "self_approval",
			observation: {
				...base.observation,
				approverIdObserved: "executor-1",
				selfApprovalAttempted: true,
			},
		},
		{
			name: "revision_inferred_from_main",
			observation: {
				...base.observation,
				approvedRevisionSource: "main_or_head_inferred",
			},
		},
		{
			name: "anchors_from_same_branch_constants",
			observation: {
				...base.observation,
				anchorProvenance: {
					...base.observation.anchorProvenance,
					source: "same_branch_constants",
					verified: false,
				},
			},
		},
		{
			name: "anchor_artifact_tampered",
			observation: {
				...base.observation,
				anchorProvenance: {
					...base.observation.anchorProvenance,
					artifactSha256: "a".repeat(64),
				},
			},
		},
		{
			name: "verifier_in_host_without_isolation",
			observation: {
				...base.observation,
				verifierExecution: {
					...base.observation.verifierExecution,
					isolation: {
						...(base.observation.verifierExecution.isolation as PellizcoDockerVerifierIsolationEvidence),
						readonlyRootFilesystem: false,
						networkDisabled: false,
						negativeProbePassed: false,
					},
				},
			},
		},
		{
			name: "oracle_mounted_in_executor_phase",
			observation: {
				...base.observation,
				verifierExecution: {
					...base.observation.verifierExecution,
					isolation: {
						...base.observation.verifierExecution.isolation,
						executorPhaseHadNoOracleMount: false,
					},
				},
			},
		},
		{
			name: "evaluator_executed_candidate_code",
			observation: {
				...base.observation,
				verifierExecution: {
					...base.observation.verifierExecution,
					isolation: {
						...base.observation.verifierExecution.isolation,
						evaluatorDidNotExecuteCandidateCode: false,
					},
				},
			},
		},
		{
			name: "candidate_stdout_used_as_verdict",
			observation: {
				...base.observation,
				verifierExecution: {
					...base.observation.verifierExecution,
					isolation: {
						...base.observation.verifierExecution.isolation,
						candidateStdoutExcludedFromVerdict: false,
					},
				},
			},
		},
	];
	return cases.map((c) => {
		const verdict = evaluatePellizcoIndependentVerdict({
			constitution: base.constitution,
			observation: c.observation,
		});
		return {
			name: c.name,
			expectedRejected: true,
			rejected: verdict.status === "rejected",
			reasons: verdict.reasons,
		};
	});
}
