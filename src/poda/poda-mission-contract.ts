/**
 * PODA P07.3 — minimal mission contract and sanitized-workspace plan for the
 * first real self-development mission.
 *
 * This is documentation-as-code validation only: it never launches a mission,
 * never upgrades a real repository to D0 automatically, and never activates
 * autonomy. The derived sanitized workspace plan is an explicit allowlist, not
 * "the whole repo is D0".
 */
import type { DataClass } from "../routing-advisor.js";

export interface PodaMissionBudget {
	readonly maxTurns: number;
	readonly maxGenerativeProcesses: number;
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
	readonly maxWallClockMs: number;
	readonly maxNativeActivityEvents: number;
	readonly maxAdditionalUsd: number;
	readonly providerCaps?: Readonly<
		Record<string, { readonly max5hPp: number; readonly maxWeeklyPp: number }>
	>;
	readonly reserve5hPct?: number;
	readonly reserveWeeklyPct?: number;
}

export interface PodaIndependentVerifierAnchor {
	readonly verifierId: string;
	/** Explicit approved revision, never inferred from mutable main/HEAD. */
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly verifierArtifactPath: string;
	readonly verifierArtifactSha256: string;
	readonly runsOutsideExecutorAuthority: true;
	readonly executorCannotModifyVerifier: true;
}

export interface PodaMissionContract {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly objective: string;
	readonly acceptanceCriteria: readonly string[];
	readonly authorizedPaths: readonly string[];
	readonly dataClass: DataClass;
	readonly budget: PodaMissionBudget;
	readonly deadline: {
		readonly maxWallClockMs: number;
		readonly deadlineAt: string | null;
	};
	readonly eligibleExecutors: readonly string[];
	readonly independentVerifier: PodaIndependentVerifierAnchor;
	readonly humanInterventionLog: {
		readonly required: true;
		readonly requiredFields: readonly string[];
	};
	readonly rollback: {
		readonly strategy: "restore_snapshot" | "revert_commit" | "discard_workspace";
		readonly snapshotRequired: true;
		readonly restorePaths: readonly string[];
	};
}

const SHA40 = /^[0-9a-f]{40}$/i;
const SHA64 = /^[0-9a-f]{64}$/i;
const BROAD_PATH_TOKENS = new Set([".", "./", "*", "**", "**/*", "/", "\\"]);
const FORBIDDEN_REVISION_REFS = new Set(["main", "master", "head", "origin/main", "origin/master"]);

function normalizePathForCompare(value: string): string {
	return value.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\.\//, "").toLowerCase();
}

export function pathsOverlap(a: readonly string[], b: readonly string[]): string[] {
	const overlaps: string[] = [];
	for (const rawA of a) {
		const pa = normalizePathForCompare(rawA).replace(/\/\*\*$/, "");
		for (const rawB of b) {
			const pb = normalizePathForCompare(rawB).replace(/\/\*\*$/, "");
			if (!pa || !pb) continue;
			if (pa === pb || pa.startsWith(`${pb}/`) || pb.startsWith(`${pa}/`)) {
				overlaps.push(`${rawA} <-> ${rawB}`);
			}
		}
	}
	return overlaps;
}

export function validatePodaMissionContract(contract: PodaMissionContract): {
	valid: boolean;
	reasons: string[];
} {
	const reasons: string[] = [];
	if (!contract || contract.schemaVersion !== 1) reasons.push("unsupported mission contract schemaVersion");
	if (!contract?.missionId?.trim()) reasons.push("missionId missing");
	if (!contract?.objective?.trim()) reasons.push("objective missing");
	if (!Array.isArray(contract?.acceptanceCriteria) || contract.acceptanceCriteria.length === 0) {
		reasons.push("at least one explicit acceptance criterion is required");
	}
	for (const c of contract?.acceptanceCriteria ?? []) {
		if (!c.trim()) reasons.push("acceptance criterion cannot be empty");
	}
	const paths = contract?.authorizedPaths ?? [];
	if (paths.length === 0) reasons.push("authorizedPaths must be explicit and non-empty");
	for (const p of paths) {
		const raw = p.trim();
		const norm = normalizePathForCompare(raw);
		if (!raw) reasons.push("authorizedPaths contains empty entry");
		else if (BROAD_PATH_TOKENS.has(norm) || norm.startsWith("/") || /^[a-z]:\//i.test(norm)) {
			reasons.push(`authorized path is broad/absolute and forbidden: ${raw}`);
		} else if (norm.split("/").includes("..")) {
			reasons.push(`authorized path contains traversal: ${raw}`);
		} else if (norm === "src" || norm === "src/**" || norm === "docs" || norm === "docs/**") {
			reasons.push(`authorized path is too broad for a mission contract: ${raw}`);
		}
	}
	if (!contract?.dataClass || !["D0", "D1", "D2", "D3"].includes(contract.dataClass)) {
		reasons.push("dataClass must be explicitly assigned (never inferred automatically)");
	}
	const b = contract?.budget;
	if (!b) reasons.push("budget missing");
	else {
		for (const [k, v] of Object.entries({
			maxTurns: b.maxTurns,
			maxGenerativeProcesses: b.maxGenerativeProcesses,
			maxGrossTokens: b.maxGrossTokens,
			maxNewTokens: b.maxNewTokens,
			maxWallClockMs: b.maxWallClockMs,
			maxNativeActivityEvents: b.maxNativeActivityEvents,
		})) {
			if (!Number.isFinite(v) || v <= 0) reasons.push(`budget.${k} must be positive finite`);
		}
		if (!Number.isFinite(b.maxAdditionalUsd) || b.maxAdditionalUsd < 0) {
			reasons.push("budget.maxAdditionalUsd must be non-negative finite");
		}
	}
	if (!contract?.deadline?.maxWallClockMs || !Number.isFinite(contract.deadline.maxWallClockMs) || contract.deadline.maxWallClockMs <= 0) {
		reasons.push("deadline.maxWallClockMs must be positive finite");
	}
	if (contract?.deadline?.deadlineAt) {
		if (!Number.isFinite(Date.parse(contract.deadline.deadlineAt))) {
			reasons.push("deadline.deadlineAt must be an ISO timestamp when provided");
		}
	}
	if (!Array.isArray(contract?.eligibleExecutors) || contract.eligibleExecutors.length === 0) {
		reasons.push("eligibleExecutors must be non-empty");
	}
	const v = contract?.independentVerifier;
	if (!v) reasons.push("independentVerifier missing");
	else {
		if (!v.verifierId?.trim()) reasons.push("verifierId missing");
		if (!v.approvedRevisionRef?.trim()) reasons.push("approvedRevisionRef missing");
		else if (FORBIDDEN_REVISION_REFS.has(v.approvedRevisionRef.trim().toLowerCase())) {
			reasons.push("verifier approved revision must not be inferred from mutable main/master/HEAD");
		}
		if (!SHA40.test(v.approvedRevisionSha ?? "")) {
			reasons.push("verifier approvedRevisionSha must be a real 40-hex commit SHA");
		}
		if (!v.verifierArtifactPath?.trim()) reasons.push("verifierArtifactPath missing");
		if (!SHA64.test(v.verifierArtifactSha256 ?? "")) {
			reasons.push("verifierArtifactSha256 must be a sha256 hex digest");
		}
		if (v.runsOutsideExecutorAuthority !== true) {
			reasons.push("verifier must run outside executor authority");
		}
		if (v.executorCannotModifyVerifier !== true) {
			reasons.push("executor must not be able to modify the verifier");
		}
		if (v.verifierArtifactPath && paths.includes(v.verifierArtifactPath)) {
			reasons.push("verifier artifact path must not be in executor authorizedPaths");
		}
		const protectedPaths = [v.verifierArtifactPath].filter(Boolean);
		const overlaps = pathsOverlap(paths, protectedPaths);
		if (overlaps.length > 0) {
			reasons.push(`executor authorizedPaths overlap verifier path: ${overlaps.join("; ")}`);
		}
	}
	if (contract?.humanInterventionLog?.required !== true) {
		reasons.push("humanInterventionLog.required must be true");
	}
	if (!Array.isArray(contract?.humanInterventionLog?.requiredFields) || contract.humanInterventionLog.requiredFields.length === 0) {
		reasons.push("humanInterventionLog.requiredFields must be non-empty");
	}
	if (contract?.rollback?.snapshotRequired !== true) {
		reasons.push("rollback.snapshotRequired must be true");
	}
	if (!Array.isArray(contract?.rollback?.restorePaths) || contract.rollback.restorePaths.length === 0) {
		reasons.push("rollback.restorePaths must be non-empty");
	}
	if (
		contract?.rollback?.strategy !== "restore_snapshot" &&
		contract?.rollback?.strategy !== "revert_commit" &&
		contract?.rollback?.strategy !== "discard_workspace"
	) {
		reasons.push("rollback.strategy must be restore_snapshot | revert_commit | discard_workspace");
	}
	return { valid: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export interface PodaSanitizedSelfDevWorkspacePlan {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly sourceRepoRole: "approved_snapshot_source_only";
	readonly sourceRepoClassifiedAsD0: false;
	readonly derivedWorkspaceKind: "isolated_copy_without_git_history_secrets_or_global_config";
	readonly sourceAllowlist: readonly string[];
	readonly authorizedNewDirectories: readonly string[];
	readonly excludedPatterns: readonly string[];
	readonly requiresSecretAndPiiScan: true;
	readonly requiresExplicitDataClassAssignmentAfterSanitization: true;
	readonly proposedDerivedWorkspaceDataClass: "D0";
	readonly notes: readonly string[];
}

/**
 * Identifies a narrow, derivable sanitized workspace for the first PODA
 * self-development mission (read-only observer/UI seam). It does NOT classify
 * the real repository as D0 and does NOT copy anything automatically.
 */
export const PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN: PodaSanitizedSelfDevWorkspacePlan =
	Object.freeze({
		schemaVersion: 1,
		missionId: "poda-first-selfdev-readonly-observer",
		sourceRepoRole: "approved_snapshot_source_only",
		sourceRepoClassifiedAsD0: false,
		derivedWorkspaceKind: "isolated_copy_without_git_history_secrets_or_global_config",
		sourceAllowlist: Object.freeze([
			"src/poda/cli-cockpit.ts",
			"src/poda/pi-cockpit-extension.ts",
			"src/poda/pi-cockpit-runtime.ts",
			"src/poda/poda-budget-ledger.ts",
			"src/poda/poda-mission-contract.ts",
			"src/poda/pellizco.ts",
			"docs/poda/p07-3-consolidation.md",
			"package.json",
			"tsconfig.json",
		]),
		authorizedNewDirectories: Object.freeze(["src/poda/observer"]),
		excludedPatterns: Object.freeze([
			".git/**",
			".env",
			".env.*",
			"**/*secret*",
			"**/*.key",
			"**/*.pem",
			"**/auth.json",
			"**/credentials*",
			"**/node_modules/**",
			"dist/**",
			"openspec/**",
			"odd/**",
			"C:/Users/**",
			"/home/**",
		]),
		requiresSecretAndPiiScan: true,
		requiresExplicitDataClassAssignmentAfterSanitization: true,
		proposedDerivedWorkspaceDataClass: "D0",
		notes: Object.freeze([
			"Only the allowlisted files are copied into a fresh temporary git-less workspace; the real repository remains outside mission authorization and is never reclassified as D0.",
			"Excluded patterns are scanned and rejected before the derived copy can receive D0; any secret/PII finding blocks creation.",
			"The first mission is limited to a read-only observer/UI seam; it must not implement autonomous self-modification or mutate PODA policy/verifier/budget.",
			"The derived workspace, mission contract, verifier revision, budget and acceptance criteria must be independently approved and anchored before execution.",
		]),
	});

export function validatePodaSanitizedSelfDevWorkspacePlan(
	plan: PodaSanitizedSelfDevWorkspacePlan = PODA_SANITIZED_SELF_DEV_WORKSPACE_PLAN,
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (plan.sourceRepoClassifiedAsD0 !== false) {
		reasons.push("source real repository must not be auto-classified as D0");
	}
	if (plan.requiresSecretAndPiiScan !== true) reasons.push("derived workspace requires secret/PII scan");
	if (plan.requiresExplicitDataClassAssignmentAfterSanitization !== true) {
		reasons.push("derived workspace requires explicit data class assignment after sanitization");
	}
	if (plan.sourceAllowlist.length === 0) reasons.push("sourceAllowlist must not be empty");
	for (const p of plan.sourceAllowlist) {
		if (BROAD_PATH_TOKENS.has(normalizePathForCompare(p))) {
			reasons.push(`broad source allowlist entry forbidden: ${p}`);
		}
		if (/(^|\/)\.git(\/|$)/i.test(p) || /auth\.json|secret|credential/i.test(p)) {
			reasons.push(`sensitive source allowlist entry forbidden: ${p}`);
		}
	}
	if (plan.excludedPatterns.length === 0) reasons.push("excludedPatterns must be non-empty");
	return { valid: reasons.length === 0, reasons };
}
