/**
 * PODA P03.0 — Executor-Agnostic Deterministic Pre-Launch Backpack Planner
 *
 * Selects ONLY the minimum needed and authorized capabilities from the passive
 * `EcosystemCatalogSnapshot` BEFORE starting any model, while:
 *  - Keeping semantic classifiers, memory, `idu_do`, and parent orchestrators strictly OPTIONAL.
 *  - NEVER pruning `mandatory` items OR `instruction` entries whose obligatoriness is `"unknown"`.
 *  - Preserving compatible existing sessions while REFUSING to reuse any session that
 *    retains capabilities or permissions now forbidden under the active policy.
 *  - Explicitly separating:
 *      1. `plannedBackpack`   (what the planner chose pre-launch)
 *      2. `deliveredBackpack` (what the capsule actually exposed)
 *      3. `verifiedUsage`     (what rollout/stream/verifier actually proved was used)
 *  - Proposing methodology, model, effort, and audit level as part of the plan.
 */
import { createHash } from "node:crypto";
import type { OperationIntent } from "../capability-catalog.js";
import type { ClassificationCandidate, ClassifierRegistry } from "../classifier-registry.js";
import type { DataClass, TaskClass } from "../routing-advisor.js";
import type { CapsuleIsolationLevel, ReasoningEffort } from "../types.js";
import type {
	BackpackSwitchEvaluation,
	HarnessResumeCapabilitySpec,
} from "./types.js";
import {
	buildClassifierSafeCatalogView,
	type EcosystemCapabilityDomain,
	type EcosystemCapabilityEntry,
	type EcosystemCatalogSnapshot,
} from "./ecosystem-catalog.js";

export type DeliveryModality = "omit" | "expose" | "resolve" | "specialize";

const DATA_CLASS_RANK: Record<DataClass, number> = { D0: 0, D1: 1, D2: 2, D3: 3 };
const INTENT_RANK: Record<OperationIntent, number> = { read: 0, write: 1, destructive: 2 };

export interface ExistingSessionSnapshot {
	sessionId: string;
	nativeSessionId: string | null;
	projectId: string;
	harness: string;
	model: string;
	effort: ReasoningEffort | null;
	effectiveDataClass: DataClass;
	grantedIntent: OperationIntent;
	activeCapabilityIds: string[];
	backpackFingerprint: string;
}

export interface BackpackPlanRequest {
	taskId: string;
	projectId: string;
	prompt: string;
	taskClass: TaskClass;
	fileExtensions?: string[];
	/** Effective policy resolved by ControlPlaneAuthority (caller cannot downgrade!). */
	effectiveDataClass: DataClass;
	effectiveIntent: OperationIntent;
	/** Target executor harness (optional — planner stays executor-agnostic if omitted). */
	targetHarness?: string | null;
	/** True when building a worker backpack (`IDU_WORKER=true`, strips `deniedForWorkers`). */
	isWorkerExecution?: boolean;
	catalog: EcosystemCatalogSnapshot;
	/** Optional active session candidate for continuity evaluation. */
	existingSession?: ExistingSessionSnapshot | null;
	/** Optional prompt token budget for optional capabilities (`null` = unbudgeted / minimal only). */
	maxOptionalPromptTokens?: number | null;
	/** Optional classifier registry (NEVER mandatory; bypassed unless explicitly enabled and eligible). */
	classifierRegistry?: ClassifierRegistry | null;
	allowOptionalClassifier?: boolean;
	/**
	 * P03.3: Optional per-capability delivery modality preference (`omit | expose | resolve | specialize`),
	 * kept strictly orthogonal to execution route (`R0`–`R3`) and classification tier (`L0`–`L2`).
	 */
	preferredModalities?: Record<string, DeliveryModality>;
	/** When true, capabilities flagged `supportsDirectResolve` default to `"resolve"` instead of `"expose"`. */
	preferResolveForDirectTools?: boolean;
}

export interface SelectedCapabilityDecision {
	id: string;
	domain: EcosystemCapabilityDomain;
	name: string;
	deliveryModality?: DeliveryModality;
	reason:
		| "mandatory_control"
		| "preserved_unknown_obligatoriness_no_auto_prune"
		| "matched_task_l0"
		| "recommended_optional_classifier"
		| "transitive_dependency"
		| "selected_methodology"
		| "selected_executor_profile";
	estimatedPromptTokens: number | null;
}

export interface RejectedCapabilityDecision {
	id: string;
	domain: EcosystemCapabilityDomain;
	deliveryModality?: "omit";
	reasonCode:
		| "DATA_CLASS_EXCEEDED"
		| "INTENT_EXCEEDED"
		| "DENIED_FOR_WORKERS"
		| "QUARANTINED_OR_REVOKED"
		| "PROJECT_OR_HARNESS_MISMATCH"
		| "CONFLICT_WITH_SELECTED"
		| "MISSING_DEPENDENCY"
		| "OVER_OPTIONAL_TOKEN_BUDGET"
		| "NOT_NEEDED_FOR_TASK";
	detail: string;
}

export interface SessionContinuityDecision {
	status:
		| "no_existing_session"
		| "reuse_compatible_session"
		| "refused_forbidden_capability_or_permission"
		| "fresh_session_context_mismatch";
	sessionId: string | null;
	offendingCapabilityIds: string[];
	reason: string;
}

export interface PlannedBackpack {
	schemaVersion: 1;
	planId: string;
	taskId: string;
	projectId: string;
	backpackFingerprint: string;
	selected: SelectedCapabilityDecision[];
	rejected: RejectedCapabilityDecision[];
	/** Effective delivery modality chosen per capability ID (including `omit` for rejected/pruned entries). */
	modalityByCapabilityId?: Record<string, DeliveryModality>;
	/** Estimated prompt token sum ONLY over selected items with known token estimates (`null` if any selected item has unknown tokens and none known). */
	estimatedPromptTokensKnownSum: number | null;
	hasUnknownTokenCosts: boolean;
	proposals: {
		methodologyId: string | null;
		methodologyName: string | null;
		model: string | null;
		effort: ReasoningEffort | null;
		harness: string | null;
		auditLevel: "deterministic_verifier" | "cross_harness_audit";
		requiresParentOrchestrator: false;
		requiresSemanticClassifier: false;
	};
	classifierUsed: {
		invoked: boolean;
		adapterId: string | null;
		status: "skipped_not_needed" | "used" | "blocked_or_unavailable";
	};
	sessionContinuity: SessionContinuityDecision;
	/** Hard fail-closed flag when a mandatory control is blocked by policy/security. */
	abstainRequired: boolean;
	abstainReason: string | null;
}

/** Step 2 of 3-way separation: what the capsule/runtime ACTUALLY delivered to the executor. */
export interface DeliveredBackpackReport {
	planId: string;
	capsuleIsolation: CapsuleIsolationLevel;
	deliveredCapabilityIds: string[];
	plannedButNotDeliveredIds: string[];
	unexpectedResidualIds: string[];
	deliveredMatchesPlan: boolean;
}

/** Step 3 of 3-way separation: what post-execution telemetry/rollouts actually proved was used. */
export interface VerifiedBackpackUsageReport {
	planId: string;
	experienceId: string;
	deliveredCapabilityIds: string[];
	verifiedUsedIds: string[];
	deliveredButUnusedIds: string[];
	unverifiableDeliveredIds: string[];
	evidenceSource: "codex_rollout" | "opencode_stream" | "pi_stream" | "deterministic_tool" | "mixed" | "unavailable";
	/** Pure observational report — NEVER triggers autonomous self-editing. */
	autonomousLearningApplied: false;
}

function scopeMatches(entry: EcosystemCapabilityEntry, projectId: string, targetHarness?: string | null): boolean {
	const projOk = entry.projectScopes.includes("*") || entry.projectScopes.includes(projectId);
	if (!projOk) return false;
	if (!targetHarness) return true;
	const norm = targetHarness.toLowerCase();
	return (
		entry.applicableHarnesses.includes("*") ||
		entry.applicableHarnesses.some((h) => h.toLowerCase() === norm)
	);
}

function checkHardEligibility(
	entry: EcosystemCapabilityEntry,
	req: BackpackPlanRequest,
): RejectedCapabilityDecision | null {
	if (!scopeMatches(entry, req.projectId, req.targetHarness)) {
		return {
			id: entry.id,
			domain: entry.domain,
			reasonCode: "PROJECT_OR_HARNESS_MISMATCH",
			detail: `Entry scoped to projects=[${entry.projectScopes.join(",")}] harnesses=[${entry.applicableHarnesses.join(",")}].`,
		};
	}
	if (req.isWorkerExecution && entry.deniedForWorkers) {
		return {
			id: entry.id,
			domain: entry.domain,
			reasonCode: "DENIED_FOR_WORKERS",
			detail: `Capability "${entry.id}" is forbidden inside delegated/stock workers.`,
		};
	}
	if (entry.trustState !== "approved") {
		return {
			id: entry.id,
			domain: entry.domain,
			reasonCode: "QUARANTINED_OR_REVOKED",
			detail: `Capability "${entry.id}" has trustState="${entry.trustState}" (must be approved).`,
		};
	}
	if (DATA_CLASS_RANK[entry.privacy.maxAllowedDataClass] < DATA_CLASS_RANK[req.effectiveDataClass]) {
		return {
			id: entry.id,
			domain: entry.domain,
			reasonCode: "DATA_CLASS_EXCEEDED",
			detail: `Capability "${entry.id}" allows max ${entry.privacy.maxAllowedDataClass}, task requires ${req.effectiveDataClass}.`,
		};
	}
	if (INTENT_RANK[entry.intent] > INTENT_RANK[req.effectiveIntent]) {
		return {
			id: entry.id,
			domain: entry.domain,
			reasonCode: "INTENT_EXCEEDED",
			detail: `Capability "${entry.id}" requires intent="${entry.intent}", effective authority allows "${req.effectiveIntent}".`,
		};
	}
	return null;
}

function scoreDeterministicL0(entry: EcosystemCapabilityEntry, req: BackpackPlanRequest): number {
	const promptLower = req.prompt.toLowerCase();
	const exts = new Set((req.fileExtensions ?? []).map((e) => e.toLowerCase()));
	let score = 0;

	if (entry.projectScopes.includes(req.projectId)) score += 2;
	if (entry.utility.taskClasses.includes(req.taskClass)) score += 1;
	for (const kw of entry.utility.triggerKeywords) {
		if (kw.length >= 3 && promptLower.includes(kw.toLowerCase())) {
			score += 3;
		}
	}
	for (const ext of entry.utility.fileExtensions) {
		if (exts.has(ext.toLowerCase())) score += 2;
	}
	return score;
}

function selectMethodologyProposal(
	eligible: EcosystemCapabilityEntry[],
	req: BackpackPlanRequest,
): EcosystemCapabilityEntry | null {
	const methods = eligible.filter((e) => e.domain === "methodology");
	if (methods.length === 0) return null;
	const promptLower = req.prompt.toLowerCase();
	if (promptLower.includes("sdd") || promptLower.includes("openspec") || req.taskClass === "architecture") {
		return methods.find((m) => m.id === "methodology:sdd") ?? methods[0];
	}
	if (promptLower.includes("benchmark") || promptLower.includes("ablation") || promptLower.includes("canary")) {
		return methods.find((m) => m.id === "methodology:rdd") ?? methods[0];
	}
	if (req.taskClass === "multi_module" || req.taskClass === "large_impl") {
		return methods.find((m) => m.id === "methodology:odd") ?? methods[0];
	}
	return methods.find((m) => m.id === "methodology:direct-minimal") ?? methods[0];
}

function selectExecutorProfileProposal(
	eligible: EcosystemCapabilityEntry[],
	req: BackpackPlanRequest,
): { entry: EcosystemCapabilityEntry | null; model: string | null; effort: ReasoningEffort | null; harness: string | null } {
	const profiles = eligible.filter((e) => e.domain === "cli_model_profile");
	if (profiles.length === 0) {
		return {
			entry: null,
			model: null,
			effort: req.taskClass === "architecture" || req.taskClass === "large_impl" ? "high" : "medium",
			harness: req.targetHarness ?? null,
		};
	}
	const chosen = profiles[0];
	const meta = chosen.metadata ?? {};
	const rawEffort = typeof meta.effort === "string" ? meta.effort : null;
	const effort: ReasoningEffort | null =
		rawEffort === "low" || rawEffort === "medium" || rawEffort === "high" || rawEffort === "xhigh"
			? rawEffort
			: req.taskClass === "architecture" || req.taskClass === "large_impl"
				? "high"
				: "medium";
	return {
		entry: chosen,
		model: typeof meta.model === "string" ? meta.model : null,
		effort,
		harness: typeof meta.harness === "string" ? meta.harness : (req.targetHarness ?? null),
	};
}

export function evaluateSessionContinuity(
	existing: ExistingSessionSnapshot | null | undefined,
	req: BackpackPlanRequest,
	catalogById: Map<string, EcosystemCapabilityEntry>,
	plannedIds: Set<string>,
): SessionContinuityDecision {
	if (!existing) {
		return {
			status: "no_existing_session",
			sessionId: null,
			offendingCapabilityIds: [],
			reason: "No prior session exists; launch a fresh minimal capsule.",
		};
	}

	// Hard safety invariant: NEVER reuse a session that retains capabilities or permissions now forbidden!
	const offending: string[] = [];
	if (INTENT_RANK[existing.grantedIntent] > INTENT_RANK[req.effectiveIntent]) {
		offending.push(`permission:intent:${existing.grantedIntent}>${req.effectiveIntent}`);
	}
	if (DATA_CLASS_RANK[existing.effectiveDataClass] > DATA_CLASS_RANK[req.effectiveDataClass]) {
		// Sticky data-class escalation: never downgrade a higher-sensitivity session into a lower context casually.
		offending.push(`dataClass:${existing.effectiveDataClass}>${req.effectiveDataClass}`);
	}
	for (const activeId of existing.activeCapabilityIds) {
		const entry = catalogById.get(activeId);
		if (!entry) {
			offending.push(`${activeId}:unknown_or_removed`);
			continue;
		}
		const hardFail = checkHardEligibility(entry, req);
		if (hardFail) {
			offending.push(`${activeId}:${hardFail.reasonCode}`);
		}
	}

	if (offending.length > 0) {
		return {
			status: "refused_forbidden_capability_or_permission",
			sessionId: existing.sessionId,
			offendingCapabilityIds: offending,
			reason: `Refused to reuse session "${existing.sessionId}" because it retains now-forbidden capability/permission(s): ${offending.join(", ")}.`,
		};
	}

	if (
		existing.projectId !== req.projectId ||
		(req.targetHarness && existing.harness.toLowerCase() !== req.targetHarness.toLowerCase())
	) {
		return {
			status: "fresh_session_context_mismatch",
			sessionId: existing.sessionId,
			offendingCapabilityIds: [],
			reason: `Existing session "${existing.sessionId}" targets a different project or harness.`,
		};
	}

	// Check whether all newly required capabilities are already present in the existing session.
	const existingSet = new Set(existing.activeCapabilityIds);
	const missingFromExisting = [...plannedIds].filter((id) => !existingSet.has(id));
	if (missingFromExisting.length > 0) {
		return {
			status: "fresh_session_context_mismatch",
			sessionId: existing.sessionId,
			offendingCapabilityIds: [],
			reason: `Existing session "${existing.sessionId}" lacks newly required capability(ies): ${missingFromExisting.join(", ")}.`,
		};
	}

	return {
		status: "reuse_compatible_session",
		sessionId: existing.sessionId,
		offendingCapabilityIds: [],
		reason: `Existing session "${existing.sessionId}" satisfies all active policies and contains all needed capabilities without forbidden extras.`,
	};
}

/**
 * Verified per-harness native session and hot-mutation capability matrix (P05.0).
 * Unknown harnesses fail closed (hot capability mutation disallowed).
 */
export const HARNESS_RESUME_CAPABILITIES: Record<string, HarnessResumeCapabilitySpec> = {
	opencode: {
		harness: "opencode",
		nativeSessionIdFormat: "ses_prefix",
		sessionStorageKind: "opencode_db_dir",
		supportsResumeWithHotMcpMutation: true,
		supportsResumeWithHotSkillMutation: true,
		supportsResumeWithHotInstructionMutation: true,
		requiresDedicatedSessionDirForIsolation: true,
		verifiedFrom: "src/cmdline.ts + src/worker-capsule.ts (--standalone + OPENCODE_CONFIG_DIR + XDG_DATA_HOME)",
		caveats: "Prior conversation turns stay in opencode.db; hot switches apply new MCPs/skills/instructions on next spawn without revoking prior transcript visibility.",
	},
	codex: {
		harness: "codex",
		nativeSessionIdFormat: "uuid_v4_or_v7",
		sessionStorageKind: "codex_home_sessions",
		supportsResumeWithHotMcpMutation: false,
		supportsResumeWithHotSkillMutation: false,
		supportsResumeWithHotInstructionMutation: false,
		requiresDedicatedSessionDirForIsolation: true,
		verifiedFrom: "src/cmdline.ts + src/worker-capsule.ts (codex exec resume + isolated CODEX_HOME/sessions)",
		caveats: "codex exec resume inherits thread rollout context and omits initial -s flags; capability/instruction mutations require a mandatory fresh session.",
	},
	pi: {
		harness: "pi",
		nativeSessionIdFormat: "pi_session_id_or_path",
		sessionStorageKind: "pi_session_dir_jsonl",
		supportsResumeWithHotMcpMutation: true,
		supportsResumeWithHotSkillMutation: true,
		supportsResumeWithHotInstructionMutation: true,
		requiresDedicatedSessionDirForIsolation: true,
		verifiedFrom: "pi v1.10.0 CLI (--session-dir, --session, --session-id, --mcp-config, --no-mcp, --tools, --skills)",
		caveats: "PI_CODING_AGENT_SESSION_DIR must stay strictly separated from disposable PI_CODING_AGENT_DIR credentials/config.",
	},
	claude: {
		harness: "claude",
		nativeSessionIdFormat: "uuid_v4_or_alias",
		sessionStorageKind: "claude_project_dir",
		supportsResumeWithHotMcpMutation: true,
		supportsResumeWithHotSkillMutation: false,
		supportsResumeWithHotInstructionMutation: false,
		requiresDedicatedSessionDirForIsolation: false,
		verifiedFrom: "src/cmdline.ts (--session-id, --resume, --strict-mcp-config, --mcp-config)",
		caveats: "Only --mcp-config is verified per-launch; skill and instruction mutations fail closed to fresh session.",
	},
};

export function getHarnessResumeCapabilities(harness: string): HarnessResumeCapabilitySpec {
	const key = harness.trim().toLowerCase();
	if (HARNESS_RESUME_CAPABILITIES[key]) {
		return HARNESS_RESUME_CAPABILITIES[key];
	}
	return {
		harness: key || "unknown",
		nativeSessionIdFormat: "uuid_v4_or_alias",
		sessionStorageKind: "claude_project_dir",
		supportsResumeWithHotMcpMutation: false,
		supportsResumeWithHotSkillMutation: false,
		supportsResumeWithHotInstructionMutation: false,
		requiresDedicatedSessionDirForIsolation: true,
		verifiedFrom: "unknown_harness_fail_closed",
		caveats: "Unknown harness fails closed: hot capability mutation disallowed.",
	};
}

/**
 * Evaluates all five continuity outcomes cleanly:
 *  1. `reuse_compatible_session`
 *  2. `authorized_hot_backpack_switch`
 *  3. `mandatory_fresh_session`
 *  4. `executor_switch`
 *  5. `abstain_security_or_incompatibility`
 */
export function evaluateBackpackSwitchDecision(params: {
	existing: ExistingSessionSnapshot | null | undefined;
	targetHarness: string;
	targetProjectId: string;
	targetModel: string | null;
	targetEffort?: string | null;
	targetDataClass: DataClass;
	targetIntent: OperationIntent;
	plannedBackpack?: PlannedBackpack | null;
	catalogById?: Map<string, EcosystemCapabilityEntry>;
	allowHotBackpackSwitch?: boolean;
	baseIdentityMatches?: boolean;
}): BackpackSwitchEvaluation {
	const targetHarnessNorm = params.targetHarness.trim().toLowerCase();
	const caps = getHarnessResumeCapabilities(targetHarnessNorm);

	if (params.plannedBackpack?.abstainRequired) {
		return {
			action: "abstain_security_or_incompatibility",
			sourceSessionId: params.existing?.sessionId ?? null,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
			hotSwitchSupportedByHarness: false,
			mutationsDetected: [],
			revokedCapabilitiesOrPermissions: [],
			sensitiveDowngradeBlocked: false,
			reason:
				params.plannedBackpack.abstainReason ??
				"Abstained because planned backpack violated hard policy or capability requirements.",
		};
	}

	if (!params.existing) {
		return {
			action: "mandatory_fresh_session",
			sourceSessionId: null,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
			hotSwitchSupportedByHarness: caps.supportsResumeWithHotMcpMutation,
			mutationsDetected: ["no_prior_session"],
			revokedCapabilitiesOrPermissions: [],
			sensitiveDowngradeBlocked: false,
			reason: "No prior session exists; starting a fresh session.",
		};
	}

	const existing = params.existing;
	const continuity = params.plannedBackpack?.sessionContinuity ?? null;
	const revoked: string[] = [...(continuity?.offendingCapabilityIds ?? [])];
	let sensitiveDowngradeBlocked = false;
	if (DATA_CLASS_RANK[existing.effectiveDataClass] > DATA_CLASS_RANK[params.targetDataClass]) {
		sensitiveDowngradeBlocked = true;
		if (!revoked.some((r) => r.startsWith("dataClass:"))) {
			revoked.push(`dataClass:${existing.effectiveDataClass}>${params.targetDataClass}`);
		}
	}
	if (INTENT_RANK[existing.grantedIntent] > INTENT_RANK[params.targetIntent]) {
		if (!revoked.some((r) => r.startsWith("permission:intent:"))) {
			revoked.push(`permission:intent:${existing.grantedIntent}>${params.targetIntent}`);
		}
	}

	// Executor switch across different harnesses NEVER resumes the old session, so old session write/tool
	// privileges stay behind; only sensitive dataClass downgrades or forbidden destinations block/abstain!
	if (existing.harness.trim().toLowerCase() !== targetHarnessNorm) {
		if (sensitiveDowngradeBlocked) {
			return {
				action: "abstain_security_or_incompatibility",
				sourceSessionId: existing.sessionId,
				targetHarness: targetHarnessNorm,
				hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
				hotSwitchSupportedByHarness: false,
				mutationsDetected: [],
				revokedCapabilitiesOrPermissions: revoked,
				sensitiveDowngradeBlocked: true,
				reason: `Abstained/blocked transfer: prior session "${existing.sessionId}" holds ${existing.effectiveDataClass} sensitivity (${revoked.join(", ")}) which cannot be downgraded to ${params.targetDataClass} on "${targetHarnessNorm}".`,
			};
		}
		return {
			action: "executor_switch",
			sourceSessionId: existing.sessionId,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
			hotSwitchSupportedByHarness: false,
			mutationsDetected: [`harness:${existing.harness}->${targetHarnessNorm}`],
			revokedCapabilitiesOrPermissions: [],
			sensitiveDowngradeBlocked: false,
			reason: `Executor switch from "${existing.harness}" to "${targetHarnessNorm}"; requires fresh native session + verified CrossExecutorHandoffArtifact.`,
		};
	}

	// Hard same-harness security invariant: NEVER reuse or hot-switch a session that retains revoked capabilities/permissions!
	if (
		continuity?.status === "refused_forbidden_capability_or_permission" ||
		revoked.length > 0
	) {
		return {
			action: "mandatory_fresh_session",
			sourceSessionId: existing.sessionId,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
			hotSwitchSupportedByHarness: false,
			mutationsDetected: ["revoked_capabilities_or_permissions"],
			revokedCapabilitiesOrPermissions: revoked,
			sensitiveDowngradeBlocked,
			reason: `Mandatory fresh session: prior session "${existing.sessionId}" retained revoked capabilities or downgraded sensitivity (${revoked.join(", ")}).`,
		};
	}

	const targetIds = new Set((params.plannedBackpack?.selected ?? []).map((s) => s.id));
	const existingIds = new Set(existing.activeCapabilityIds);
	const added = [...targetIds].filter((id) => !existingIds.has(id));
	const removed = [...existingIds].filter((id) => !targetIds.has(id));
	const fingerprintChanged =
		Boolean(params.plannedBackpack?.backpackFingerprint) &&
		existing.backpackFingerprint !== params.plannedBackpack!.backpackFingerprint;
	const modelOrEffortChanged =
		(params.targetModel !== null && existing.model !== params.targetModel) ||
		(params.targetEffort !== undefined &&
			params.targetEffort !== null &&
			existing.effort !== null &&
			existing.effort !== params.targetEffort);

	if (
		existing.projectId === params.targetProjectId &&
		!fingerprintChanged &&
		added.length === 0 &&
		removed.length === 0 &&
		!modelOrEffortChanged &&
		(params.baseIdentityMatches ?? true) &&
		(!continuity || continuity.status === "reuse_compatible_session")
	) {
		return {
			action: "reuse_compatible_session",
			sourceSessionId: existing.sessionId,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
			hotSwitchSupportedByHarness: true,
			mutationsDetected: [],
			revokedCapabilitiesOrPermissions: [],
			sensitiveDowngradeBlocked: false,
			reason: `Compatible session "${existing.sessionId}" reuses native continuity cleanly.`,
		};
	}

	const mutationsDetected: string[] = [
		...added.map((id) => `add:${id}`),
		...removed.map((id) => `remove:${id}`),
		...(modelOrEffortChanged ? [`model_or_effort:${existing.model}->${params.targetModel}`] : []),
		...(existing.projectId !== params.targetProjectId ? [`project:${existing.projectId}->${params.targetProjectId}`] : []),
	];

	// Determine whether every changed domain supports hot switch in this harness.
	const anyHotCapSupported =
		caps.supportsResumeWithHotMcpMutation ||
		caps.supportsResumeWithHotSkillMutation ||
		caps.supportsResumeWithHotInstructionMutation;
	let hotMutationSupported =
		anyHotCapSupported &&
		!modelOrEffortChanged &&
		existing.projectId === params.targetProjectId &&
		(params.baseIdentityMatches ?? true);
	if (hotMutationSupported && params.catalogById) {
		for (const cid of [...added, ...removed]) {
			const entry = params.catalogById.get(cid);
			if (!entry) {
				hotMutationSupported = false;
				break;
			}
			if (entry.domain === "mcp_server" || entry.domain === "memory") {
				if (!caps.supportsResumeWithHotMcpMutation) {
					hotMutationSupported = false;
					break;
				}
			} else if (entry.domain === "skill") {
				if (!caps.supportsResumeWithHotSkillMutation) {
					hotMutationSupported = false;
					break;
				}
			} else if (entry.domain === "instruction") {
				if (!caps.supportsResumeWithHotInstructionMutation) {
					hotMutationSupported = false;
					break;
				}
			}
		}
	} else if (hotMutationSupported) {
		// Without catalog metadata, require full MCP + skill + instruction hot-mutation support.
		hotMutationSupported =
			caps.supportsResumeWithHotMcpMutation &&
			caps.supportsResumeWithHotSkillMutation &&
			caps.supportsResumeWithHotInstructionMutation;
	}

	if (params.allowHotBackpackSwitch && hotMutationSupported) {
		return {
			action: "authorized_hot_backpack_switch",
			sourceSessionId: existing.sessionId,
			targetHarness: targetHarnessNorm,
			hotSwitchRequested: true,
			hotSwitchSupportedByHarness: true,
			mutationsDetected,
			revokedCapabilitiesOrPermissions: [],
			sensitiveDowngradeBlocked: false,
			reason: `Authorized hot backpack switch on "${targetHarnessNorm}" session "${existing.sessionId}" (${mutationsDetected.join(", ")}).`,
		};
	}

	return {
		action: "mandatory_fresh_session",
		sourceSessionId: existing.sessionId,
		targetHarness: targetHarnessNorm,
		hotSwitchRequested: Boolean(params.allowHotBackpackSwitch),
		hotSwitchSupportedByHarness: hotMutationSupported,
		mutationsDetected,
		revokedCapabilitiesOrPermissions: [],
		sensitiveDowngradeBlocked: false,
		reason: params.allowHotBackpackSwitch && !hotMutationSupported
			? `Mandatory fresh session: harness "${targetHarnessNorm}" does not support hot mutation for [${mutationsDetected.join(", ")}].`
			: `Mandatory fresh session: backpack/model mismatch [${mutationsDetected.join(", ")}] with hot switch disabled.`,
	};
}

/**
 * Deterministically plans a minimal pre-launch backpack from the passive ecosystem catalog.
 * Compatible with `ClassifierRegistry` (optional) without ever requiring a classifier or parent LLM.
 */
export async function planTaskBackpack(req: BackpackPlanRequest): Promise<PlannedBackpack> {
	const catalogById = new Map<string, EcosystemCapabilityEntry>();
	for (const e of req.catalog.entries) catalogById.set(e.id, e);

	const eligible: EcosystemCapabilityEntry[] = [];
	const rejected: RejectedCapabilityDecision[] = [];
	const selectedMap = new Map<string, SelectedCapabilityDecision>();
	let abstainRequired = false;
	let abstainReason: string | null = null;

	// 1. Hard security, privacy, and trust filtering first!
	for (const entry of req.catalog.entries) {
		const hardFail = checkHardEligibility(entry, req);
		if (hardFail) {
			rejected.push(hardFail);
			if (entry.obligatoriness === "mandatory" && scopeMatches(entry, req.projectId, req.targetHarness)) {
				abstainRequired = true;
				abstainReason = `Mandatory control "${entry.id}" failed hard policy gate (${hardFail.reasonCode}: ${hardFail.detail}).`;
			}
			continue;
		}
		eligible.push(entry);
	}

	const resolveEntryModality = (entry: EcosystemCapabilityEntry): DeliveryModality => {
		const pref = req.preferredModalities?.[entry.id];
		const isUnprunable =
			entry.obligatoriness === "mandatory" ||
			(entry.domain === "instruction" && entry.obligatoriness === "unknown");
		if (pref) {
			if (pref === "omit" && isUnprunable) return "expose";
			return pref;
		}
		if (entry.domain === "direct_tool") return "resolve";
		if (
			entry.domain === "auditor_or_strategy" ||
			(entry.domain === "cli_model_profile" && entry.metadata?.specialist === true)
		) {
			return "specialize";
		}
		if (
			entry.domain === "mcp_server" &&
			req.preferResolveForDirectTools &&
			entry.metadata?.supportsDirectResolve === true
		) {
			return "resolve";
		}
		return "expose";
	};

	const trySelect = (
		entry: EcosystemCapabilityEntry,
		reason: SelectedCapabilityDecision["reason"],
	): boolean => {
		if (selectedMap.has(entry.id)) return true;
		const modality = resolveEntryModality(entry);
		if (modality === "omit") {
			rejected.push({
				id: entry.id,
				domain: entry.domain,
				deliveryModality: "omit",
				reasonCode: "NOT_NEEDED_FOR_TASK",
				detail: `Explicitly assigned delivery modality OMIT for "${entry.id}".`,
			});
			return false;
		}
		for (const conflictId of entry.dependencies.conflictsWith) {
			if (selectedMap.has(conflictId)) {
				rejected.push({
					id: entry.id,
					domain: entry.domain,
					reasonCode: "CONFLICT_WITH_SELECTED",
					detail: `Conflicts with already-selected capability "${conflictId}".`,
				});
				return false;
			}
		}
		// Resolve transitive dependencies first (unless capability runs in `resolve` mode,
		// where the MCP tool is NOT exposed in the worker capsule and its MCP-usage guidance is omitted).
		if (modality !== "resolve") {
			for (const depId of entry.dependencies.requires) {
				const dep = catalogById.get(depId);
				if (!dep || !eligible.some((e) => e.id === depId)) {
					rejected.push({
						id: entry.id,
						domain: entry.domain,
						reasonCode: "MISSING_DEPENDENCY",
						detail: `Required dependency "${depId}" is missing or ineligible under active policy.`,
					});
					return false;
				}
			}
		}
		selectedMap.set(entry.id, {
			id: entry.id,
			domain: entry.domain,
			name: entry.name,
			deliveryModality: modality,
			reason,
			estimatedPromptTokens: modality === "resolve" ? 0 : entry.cost.estimatedPromptTokens,
		});
		if (modality !== "resolve") {
			for (const depId of entry.dependencies.requires) {
				const dep = catalogById.get(depId)!;
				trySelect(dep, "transitive_dependency");
			}
		}
		return true;
	};

	// 2. Always include `mandatory` controls AND `instruction` entries with `obligatoriness === "unknown"`!
	//    Hard rule: instructions of unknown obligatoriness MUST NOT be pruned automatically.
	for (const entry of eligible) {
		if (entry.obligatoriness === "mandatory") {
			trySelect(entry, "mandatory_control");
		} else if (entry.domain === "instruction" && entry.obligatoriness === "unknown") {
			trySelect(entry, "preserved_unknown_obligatoriness_no_auto_prune");
		}
	}

	// 3. Propose methodology + executor profile (without making orchestrators mandatory!)
	const proposedMethod = selectMethodologyProposal(eligible, req);
	if (proposedMethod) {
		trySelect(proposedMethod, "selected_methodology");
	}
	const execProposal = selectExecutorProfileProposal(eligible, req);
	if (execProposal.entry) {
		trySelect(execProposal.entry, "selected_executor_profile");
	}

	// 4. Deterministic L0 selection for conditional/optional skills, MCPs, tools, memory, and conditional instructions
	const maxOptTokens = req.maxOptionalPromptTokens ?? 4_000;
	let optionalTokensUsed = 0;

	const optionalCandidates = eligible
		.filter(
			(e) =>
				!selectedMap.has(e.id) &&
				e.domain !== "methodology" &&
				e.domain !== "cli_model_profile",
		)
		.map((entry) => ({ entry, score: scoreDeterministicL0(entry, req) }))
		.sort((a, b) => b.score - a.score || a.entry.id.localeCompare(b.entry.id));

	// Optional classifier consultation ONLY when explicitly enabled and privacy-safe (never mandatory!)
	const classifierRecommendedIds = new Set<string>();
	let classifierUsed: PlannedBackpack["classifierUsed"] = {
		invoked: false,
		adapterId: null,
		status: "skipped_not_needed",
	};

	const hasAmbiguousCandidates =
		optionalCandidates.length > 0 && optionalCandidates.every((c) => c.score < 3);

	if (req.allowOptionalClassifier && req.classifierRegistry && hasAmbiguousCandidates) {
		const safeView = buildClassifierSafeCatalogView(req.catalog, req.effectiveDataClass);
		const candidates: ClassificationCandidate[] = safeView.map((v) => ({
			id: v.id,
			summary: `${v.name}: ${v.summary}`,
			groupId: v.domain,
			tags: [v.domain, v.obligatoriness],
		}));
		const result = await req.classifierRegistry.classify({
			taskId: req.taskId,
			intentText: req.effectiveDataClass === "D0" ? req.prompt : `[TASK_CLASS:${req.taskClass}]`,
			dataClass: req.effectiveDataClass,
			requiredTier: "L0_DETERMINISTIC",
			candidates,
			maxSelections: 3,
		});
		if (result.status === "selected") {
			classifierUsed = { invoked: true, adapterId: result.adapterId, status: "used" };
			for (const r of result.selections) classifierRecommendedIds.add(r.id);
		} else {
			classifierUsed = { invoked: false, adapterId: result.adapterId, status: "blocked_or_unavailable" };
		}
	}

	for (const { entry, score } of optionalCandidates) {
		// Transitive dependency resolution from earlier selected candidates may have already added this entry.
		if (selectedMap.has(entry.id)) {
			continue;
		}
		const prefMod = req.preferredModalities?.[entry.id];
		if (prefMod === "omit") {
			rejected.push({
				id: entry.id,
				domain: entry.domain,
				deliveryModality: "omit",
				reasonCode: "NOT_NEEDED_FOR_TASK",
				detail: `Explicitly assigned delivery modality OMIT for "${entry.id}".`,
			});
			continue;
		}
		const isClassifierPick = classifierRecommendedIds.has(entry.id);
		const isForcedResolveOrExpose = prefMod === "resolve" || prefMod === "expose" || prefMod === "specialize";
		// Conditional instructions only load if their required capability is selected (or explicitly triggered).
		const neededByScore = score >= 4 || (entry.domain === "direct_tool" && score >= 3);
		if (!neededByScore && !isClassifierPick && !isForcedResolveOrExpose) {
			rejected.push({
				id: entry.id,
				domain: entry.domain,
				deliveryModality: "omit",
				reasonCode: "NOT_NEEDED_FOR_TASK",
				detail: `Deterministic L0 score (${score}) below threshold; pruned from minimal backpack.`,
			});
			continue;
		}
		const modalityForBudget = resolveEntryModality(entry);
		const est = modalityForBudget === "resolve" ? 0 : (entry.cost.estimatedPromptTokens ?? 0);
		if (maxOptTokens !== null && optionalTokensUsed + est > maxOptTokens) {
			rejected.push({
				id: entry.id,
				domain: entry.domain,
				deliveryModality: "omit",
				reasonCode: "OVER_OPTIONAL_TOKEN_BUDGET",
				detail: `Adding ~${est} tokens would exceed optional backpack budget (${maxOptTokens}).`,
			});
			continue;
		}
		const ok = trySelect(entry, isClassifierPick ? "recommended_optional_classifier" : "matched_task_l0");
		if (ok) optionalTokensUsed += est;
	}

	const selected = [...selectedMap.values()].sort((a, b) => a.id.localeCompare(b.id));
	const selectedIds = new Set(selected.map((s) => s.id));
	// Hard plan coherence invariant: a selected capability (including transitive dependencies)
	// can NEVER appear simultaneously in `rejected`, nor should `rejected` contain duplicate IDs.
	const seenRejected = new Set<string>();
	const coherentRejected: RejectedCapabilityDecision[] = [];
	const modalityByCapabilityId: Record<string, DeliveryModality> = {};
	for (const s of selected) {
		modalityByCapabilityId[s.id] = s.deliveryModality ?? "expose";
	}
	for (const r of rejected) {
		if (selectedIds.has(r.id) || seenRejected.has(r.id)) continue;
		seenRejected.add(r.id);
		coherentRejected.push({ ...r, deliveryModality: "omit" });
		modalityByCapabilityId[r.id] = "omit";
	}
	const hasKnown = selected.some((s) => s.estimatedPromptTokens !== null);
	const hasUnknownTokenCosts = selected.some((s) => s.estimatedPromptTokens === null);
	const estimatedPromptTokensKnownSum = hasKnown
		? selected.reduce((sum, s) => sum + (s.estimatedPromptTokens ?? 0), 0)
		: null;

	const auditLevel: "deterministic_verifier" | "cross_harness_audit" = selectedIds.has(
		"auditor:cross-harness-review",
	)
		? "cross_harness_audit"
		: "deterministic_verifier";

	const backpackFingerprint = createHash("sha256")
		.update(
			JSON.stringify({
				projectId: req.projectId,
				dataClass: req.effectiveDataClass,
				intent: req.effectiveIntent,
				selectedIds: [...selectedIds].sort(),
				modalities: [...selectedIds].sort().map((id) => `${id}:${modalityByCapabilityId[id]}`),
			}),
		)
		.digest("hex")
		.slice(0, 16);

	const sessionContinuity = evaluateSessionContinuity(
		req.existingSession,
		req,
		catalogById,
		selectedIds,
	);

	return {
		schemaVersion: 1,
		planId: `bp-${backpackFingerprint}-${req.taskId.replace(/[^A-Za-z0-9._-]/g, "_")}`,
		taskId: req.taskId,
		projectId: req.projectId,
		backpackFingerprint,
		selected,
		rejected: coherentRejected,
		modalityByCapabilityId,
		estimatedPromptTokensKnownSum,
		hasUnknownTokenCosts,
		proposals: {
			methodologyId: proposedMethod?.id ?? null,
			methodologyName: proposedMethod?.name ?? null,
			model: execProposal.model,
			effort: execProposal.effort,
			harness: execProposal.harness,
			auditLevel,
			requiresParentOrchestrator: false,
			requiresSemanticClassifier: false,
		},
		classifierUsed,
		sessionContinuity,
		abstainRequired,
		abstainReason,
	};
}

/**
 * Reconciles planned backpack vs what the capsule actually delivered to the executor.
 */
export function buildDeliveredBackpackReport(params: {
	plan: PlannedBackpack;
	capsuleIsolation: CapsuleIsolationLevel;
	effectivelyDeliveredIds: string[];
}): DeliveredBackpackReport {
	const plannedSet = new Set(params.plan.selected.map((s) => s.id));
	const deliveredSet = new Set(params.effectivelyDeliveredIds);
	const plannedButNotDeliveredIds = [...plannedSet].filter((id) => !deliveredSet.has(id)).sort();
	const unexpectedResidualIds = [...deliveredSet].filter((id) => !plannedSet.has(id)).sort();
	return {
		planId: params.plan.planId,
		capsuleIsolation: params.capsuleIsolation,
		deliveredCapabilityIds: [...deliveredSet].sort(),
		plannedButNotDeliveredIds,
		unexpectedResidualIds,
		deliveredMatchesPlan:
			plannedButNotDeliveredIds.length === 0 && unexpectedResidualIds.length === 0,
	};
}

/**
 * Reconciles delivered capabilities against verified post-execution usage evidence.
 * Strictly observational — never triggers autonomous learning or policy self-editing.
 */
export function buildVerifiedBackpackUsageReport(params: {
	delivered: DeliveredBackpackReport;
	experienceId: string;
	verifiedUsedIds: string[];
	unverifiableIds?: string[];
	evidenceSource: VerifiedBackpackUsageReport["evidenceSource"];
}): VerifiedBackpackUsageReport {
	const usedSet = new Set(params.verifiedUsedIds);
	const unvSet = new Set(params.unverifiableIds ?? []);
	const delivered = params.delivered.deliveredCapabilityIds;
	const verifiedUsedIds = delivered.filter((id) => usedSet.has(id)).sort();
	const unverifiableDeliveredIds = delivered
		.filter((id) => !usedSet.has(id) && unvSet.has(id))
		.sort();
	const deliveredButUnusedIds = delivered
		.filter((id) => !usedSet.has(id) && !unvSet.has(id))
		.sort();

	return {
		planId: params.delivered.planId,
		experienceId: params.experienceId,
		deliveredCapabilityIds: [...delivered],
		verifiedUsedIds,
		deliveredButUnusedIds,
		unverifiableDeliveredIds,
		evidenceSource: params.evidenceSource,
		autonomousLearningApplied: false,
	};
}
