/**
 * PODA survival - what a new session needs to continue a mission.
 *
 * It wraps the existing `PodaContinuityCheckpoint` (objective, instructions,
 * files, pending work) and adds what that record does not hold: justified
 * decisions, verified work, capabilities, budget, executor identity and the
 * operations that were cut halfway. Only the controller writes it.
 *
 * There is no field for a conversation or for private reasoning, long texts are
 * refused and everything is scanned for secrets before it is written.
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scanFileContent } from "../../security-scan.js";
import { buildPodaContinuityCheckpoint, type PodaContinuityCheckpoint } from "../p07-5-context-administration.js";
import { P07_SERVICE_WINDOW_PROVENANCE, type P07ExperienceProvenance } from "../p07-policy.js";
import type { PodaProviderTarget } from "./provider-health.js";
import type { PodaModelIdentity } from "./provider-router.js";

export type PodaPreservationTrigger =
	| "before_compaction"
	| "session_change"
	| "provider_change"
	| "model_change"
	| "executor_crash"
	| "operator_interruption"
	| "budget_nearly_spent"
	| "unit_finished";

/** True when the budget left does not cover the next work twice: later there may be no turn to save in. */
export function isPodaBudgetNearlySpent(params: {
	readonly remainingNewTokens: number;
	readonly remainingGrossTokens: number;
	readonly nextUnitNewTokens: number;
	readonly nextUnitGrossTokens: number;
}): boolean {
	return (
		params.remainingNewTokens < params.nextUnitNewTokens * 2 ||
		params.remainingGrossTokens < params.nextUnitGrossTokens * 2
	);
}

export type PodaKnowledgeClass =
	| "permanent_knowledge"
	| "mission_memory"
	| "temporary_memory"
	| "worker_proposal"
	| "verified_conclusion";

export interface PodaKnowledgeItem {
	readonly class: PodaKnowledgeClass;
	readonly summary: string;
	/** Required for a verified conclusion. */
	readonly evidenceRef: string | null;
	/** Required for temporary memory. */
	readonly expiresAt: string | null;
}

export interface PodaOperationRecord {
	readonly id: string;
	readonly tool: string;
	readonly effect: "none" | "workspace_write" | "external";
	readonly status: "completed" | "failed" | "unknown";
	/** For a workspace write: the file and its content before and after. */
	readonly path: string | null;
	readonly sha256Before: string | null;
	readonly sha256After: string | null;
}

export interface PodaContinuityCapsuleBody {
	readonly schemaVersion: 2;
	readonly capsuleId: string;
	readonly createdAt: string;
	readonly writtenBy: "controller";
	readonly trigger: PodaPreservationTrigger;
	readonly checkpoint: PodaContinuityCheckpoint;
	readonly decisions: readonly { readonly decision: string; readonly rationale: string; readonly evidenceRef: string | null }[];
	/** Units that an independent check accepted. A new session must not repeat them. */
	readonly verifiedUnits: readonly { readonly id: string; readonly evidenceRef: string }[];
	readonly pendingUnits: readonly { readonly id: string; readonly description: string }[];
	readonly requiredTools: readonly string[];
	readonly requiredCapabilities: readonly string[];
	readonly budget: {
		readonly maxGrossTokens: number;
		readonly maxNewTokens: number;
		readonly usedGrossTokens: number;
		readonly usedNewTokens: number;
	};
	readonly executor: {
		readonly target: PodaProviderTarget;
		readonly requestedIdentity: PodaModelIdentity;
		readonly observedIdentity: PodaModelIdentity | null;
		readonly provenance: P07ExperienceProvenance;
	};
	readonly operations: readonly PodaOperationRecord[];
	readonly knowledge: readonly PodaKnowledgeItem[];
}

export type PodaContinuityCapsule = PodaContinuityCapsuleBody & { readonly sha256: string };

const MAX_TEXT = 2_000;
const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
const isSha = (value: unknown): boolean => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** The new session reads the rendered text, so it must hold what the fields say and nothing more. */
function renderedFromFields(checkpoint: PodaContinuityCheckpoint): boolean {
	const { memoryProvenance, renderedContext, ...fields } = checkpoint;
	return buildPodaContinuityCheckpoint({ ...fields, engramRecovery: memoryProvenance }).renderedContext === renderedContext;
}

function checkpointIsIntact(checkpoint: PodaContinuityCheckpoint): boolean {
	const { artifactSha256, ...payload } = checkpoint;
	return artifactSha256 === sha256(JSON.stringify(payload));
}

export function validatePodaContinuityCapsule(
	body: PodaContinuityCapsuleBody,
	mandatoryInstructions: readonly string[],
): string[] {
	const reasons: string[] = [];
	if (body.schemaVersion !== 2 || body.writtenBy !== "controller") reasons.push("unknown version or author");
	if (!checkpointIsIntact(body.checkpoint)) reasons.push("the checkpoint was changed after it was made");
	if (!renderedFromFields(body.checkpoint)) reasons.push("the text of the checkpoint does not come from its fields");
	if (!body.checkpoint.objective.trim()) reasons.push("the objective is missing");
	for (const instruction of mandatoryInstructions) {
		if (!body.checkpoint.mandatoryInstructions.includes(instruction)) {
			reasons.push(`a mandatory instruction is missing: ${instruction.slice(0, 80)}`);
		}
	}
	for (const decision of body.decisions) {
		if (!decision.rationale.trim()) reasons.push(`a decision has no reason: ${decision.decision.slice(0, 80)}`);
	}
	const verified = new Set(body.verifiedUnits.map((unit) => unit.id));
	if (body.verifiedUnits.some((unit) => !unit.evidenceRef.trim())) reasons.push("a verified unit has no evidence");
	if (body.pendingUnits.some((unit) => verified.has(unit.id))) reasons.push("a unit is verified and pending at once");
	for (const file of body.checkpoint.fileStates) {
		if (file.status !== "deleted" && file.status !== "unknown" && !isSha(file.sha256)) reasons.push(`file without hash: ${file.path}`);
	}
	for (const operation of body.operations) {
		if (operation.effect === "workspace_write" && !operation.path) reasons.push(`write without a path: ${operation.id}`);
	}
	for (const item of body.knowledge) {
		if (item.class === "verified_conclusion" && !item.evidenceRef?.trim()) reasons.push("a verified conclusion has no evidence");
		if (item.class === "temporary_memory" && !Number.isFinite(Date.parse(item.expiresAt ?? ""))) reasons.push("temporary memory needs an expiry");
	}
	const { budget } = body;
	if ([budget.usedGrossTokens, budget.usedNewTokens, budget.maxGrossTokens, budget.maxNewTokens].some((value) => !Number.isSafeInteger(value) || value < 0)) {
		reasons.push("the budget figures must be non-negative integers");
	}
	if (body.executor.provenance === P07_SERVICE_WINDOW_PROVENANCE && body.executor.observedIdentity?.revision) {
		reasons.push("an unpinned service window cannot name a revision");
	}
	const texts = [
		body.checkpoint.objective,
		...body.checkpoint.completedWork,
		...body.checkpoint.pendingWork,
		...body.checkpoint.verifiedDecisions,
		...body.checkpoint.pendingDefects,
		...body.checkpoint.mandatoryInstructions,
		...body.checkpoint.evidenceRefs,
		...body.decisions.flatMap((entry) => [entry.decision, entry.rationale]),
		...body.pendingUnits.map((unit) => unit.description),
		...body.knowledge.map((item) => item.summary),
	];
	if (texts.some((text) => text.length > MAX_TEXT)) reasons.push(`a text is longer than ${MAX_TEXT} characters: keep conclusions, not conversations`);
	const secrets = scanFileContent("capsule.json", JSON.stringify(body, null, 1), { includeTests: true });
	if (secrets.length > 0) reasons.push(`possible secrets: ${[...new Set(secrets.map((entry) => entry.ruleId))].join(", ")}`);
	return reasons;
}

/** Writes the capsule whole or not at all, and never over another one. */
export function savePodaContinuityCapsule(params: {
	readonly path: string;
	readonly body: PodaContinuityCapsuleBody;
	readonly mandatoryInstructions: readonly string[];
}): PodaContinuityCapsule {
	const reasons = validatePodaContinuityCapsule(params.body, params.mandatoryInstructions);
	if (reasons.length > 0) throw new Error(`continuity capsule refused: ${reasons.join("; ")}`);
	if (existsSync(params.path)) throw new Error(`continuity capsule already exists: ${params.path}`);
	const capsule = { ...params.body, sha256: sha256(JSON.stringify(params.body)) };
	mkdirSync(dirname(params.path), { recursive: true });
	writeFileSync(`${params.path}.tmp`, `${JSON.stringify(capsule, null, 2)}\n`, "utf8");
	renameSync(`${params.path}.tmp`, params.path);
	return capsule;
}

export function readPodaContinuityCapsule(params: {
	readonly path: string;
	/** The controller keeps it apart from the file. */
	readonly expectedSha256: string;
	readonly mandatoryInstructions: readonly string[];
}): PodaContinuityCapsule {
	let capsule: PodaContinuityCapsule;
	try {
		capsule = JSON.parse(readFileSync(params.path, "utf8")) as PodaContinuityCapsule;
	} catch {
		throw new Error("continuity capsule cannot be read");
	}
	const { sha256: recorded, ...body } = capsule ?? {};
	if (recorded !== params.expectedSha256 || recorded !== sha256(JSON.stringify(body))) {
		throw new Error("continuity capsule hash does not match");
	}
	const reasons = validatePodaContinuityCapsule(body, params.mandatoryInstructions);
	if (reasons.length > 0) throw new Error(`continuity capsule refused: ${reasons.join("; ")}`);
	return capsule;
}

/** Hash of a workspace file, or null when it does not exist. Links are refused. */
export function hashPodaWorkspaceFile(workspacePath: string, path: string): string | null {
	if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(path) || path.split("/").includes("..")) throw new Error(`not a plain relative path: ${path}`);
	const file = join(workspacePath, path);
	if (!existsSync(file)) return null;
	// The agent owns this folder: a linked directory could lead out of it.
	if (!lstatSync(file).isFile() || realpathSync(file) !== join(realpathSync(workspacePath), path)) {
		throw new Error(`not a regular file: ${path}`);
	}
	return sha256(readFileSync(file));
}

export type PodaOperationVerdict = "done" | "not_done" | "unresolved";

/** Decides from the files whether a cut operation happened. Nothing is repeated on a guess. */
export function reconcilePodaOperation(
	operation: PodaOperationRecord,
	currentSha256: string | null,
): PodaOperationVerdict {
	if (operation.status === "completed") return "done";
	if (operation.effect === "none") return "not_done";
	if (operation.effect === "external") return operation.status === "failed" ? "not_done" : "unresolved";
	if (operation.sha256After !== null && currentSha256 === operation.sha256After) return "done";
	// A new file had no hash before, and it still has none.
	if (currentSha256 === operation.sha256Before) return "not_done";
	return "unresolved";
}

export interface PodaContinuationPlan {
	readonly canContinue: boolean;
	readonly nextUnits: readonly { readonly id: string; readonly description: string }[];
	readonly doNotRepeat: readonly string[];
	/** Operations that did not happen and may run again. */
	readonly repeatable: readonly string[];
	readonly unresolvedOperations: readonly string[];
	readonly changedFiles: readonly string[];
	/** Prompt block for the new session. */
	readonly context: string;
	readonly memorySource: "engram" | "local_checkpoint";
	readonly limitations: readonly string[];
	readonly reasons: readonly string[];
}

/** What a new session does with a capsule. It reads the workspace and writes nothing. */
export function planPodaContinuation(params: {
	readonly capsule: PodaContinuityCapsule;
	readonly workspacePath: string;
	readonly now: string;
	/** Notes that the controller recovered. Null when Engram is not available. */
	readonly engramNotes: readonly string[] | null;
}): PodaContinuationPlan {
	const { capsule } = params;
	const reasons: string[] = [];
	const verdicts = capsule.operations.map((operation) => ({
		operation,
		verdict: reconcilePodaOperation(
			operation,
			operation.path === null ? null : hashPodaWorkspaceFile(params.workspacePath, operation.path),
		),
	}));
	const unresolvedOperations = verdicts.filter((entry) => entry.verdict === "unresolved").map((entry) => entry.operation.id);
	if (unresolvedOperations.length > 0) reasons.push(`operations with an unknown result: ${unresolvedOperations.join(", ")}`);
	// A write that did finish explains why its file is not the one of the checkpoint.
	const explained = new Map(
		verdicts.flatMap(({ operation, verdict }) =>
			verdict === "done" && operation.path !== null ? [[operation.path, operation.sha256After] as const] : [],
		),
	);
	const changedFiles = capsule.checkpoint.fileStates
		.filter((file) => file.status !== "unknown")
		.filter((file) => {
			const current = hashPodaWorkspaceFile(params.workspacePath, file.path);
			return current !== (file.status === "deleted" ? null : file.sha256) && !(explained.has(file.path) && current === explained.get(file.path));
		})
		.map((file) => file.path);
	if (changedFiles.length > 0) reasons.push(`files changed after the checkpoint: ${changedFiles.join(", ")}`);
	const now = Date.parse(params.now);
	const knowledge = capsule.knowledge.filter((item) => item.expiresAt === null || Date.parse(item.expiresAt) > now);
	const list = (title: string, items: readonly string[]): string[] => (items.length > 0 ? [`## ${title}`, ...items.map((item) => `- ${item}`)] : []);
	const context = [
		capsule.checkpoint.renderedContext,
		...list("DONE_AND_VERIFIED_DO_NOT_REPEAT", capsule.verifiedUnits.map((unit) => `${unit.id} (${unit.evidenceRef})`)),
		...list("NEXT_UNITS", capsule.pendingUnits.map((unit) => `${unit.id}: ${unit.description}`)),
		...list("DECISIONS", capsule.decisions.map((entry) => `${entry.decision} Reason: ${entry.rationale}`)),
		...list("VERIFIED_CONCLUSIONS", knowledge.filter((item) => item.class === "verified_conclusion").map((item) => `${item.summary} (${item.evidenceRef})`)),
		...list("UNVERIFIED_NOTES", [
			...knowledge.filter((item) => item.class !== "verified_conclusion").map((item) => `[${item.class}] ${item.summary}`),
			...(params.engramNotes ?? []).map((note) => `[engram] ${note}`),
		]),
	].join("\n");
	return {
		canContinue: reasons.length === 0,
		nextUnits: capsule.pendingUnits,
		doNotRepeat: capsule.verifiedUnits.map((unit) => unit.id),
		repeatable: verdicts.filter((entry) => entry.verdict === "not_done").map((entry) => entry.operation.id),
		unresolvedOperations,
		changedFiles,
		context,
		memorySource: params.engramNotes === null ? "local_checkpoint" : "engram",
		limitations: params.engramNotes === null ? ["Engram is not available: only what the checkpoint holds was recovered"] : [],
		reasons,
	};
}
