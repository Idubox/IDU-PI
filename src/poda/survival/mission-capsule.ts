/**
 * PODA survival - capsule of a mission that the existing runtime already ended.
 *
 * It only reads the result, the specification and the workspace, so a mission
 * runs exactly as before. A mission container reaches nothing but the broker and
 * its workspace: there is no external action to reconcile, and a write that was
 * cut shows in the hash of its file and in the check of its unit.
 */
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { buildPodaContinuityCheckpoint } from "../p07-5-context-administration.js";
import type { PodaV01MissionResult, PodaV01MissionSpec } from "../p07-5-mission-runtime.js";
import { P07_SERVICE_WINDOW_PROVENANCE } from "../p07-policy.js";
import {
	hashPodaWorkspaceFile,
	type PodaContinuityCapsuleBody,
	type PodaPreservationTrigger,
} from "./continuity-capsule.js";
import type { PodaProviderTarget } from "./provider-health.js";

function authorizedFiles(workspacePath: string, authorizedPaths: readonly string[], prefix = ""): string[] {
	return readdirSync(join(workspacePath, prefix)).flatMap((name) => {
		const path = prefix ? `${prefix}/${name}` : name;
		const stat = lstatSync(join(workspacePath, path));
		if (stat.isDirectory()) return name === "node_modules" || name === ".git" ? [] : authorizedFiles(workspacePath, authorizedPaths, path);
		const allowed = authorizedPaths.some((entry) => (entry.endsWith("/**") ? path.startsWith(entry.slice(0, -2)) : entry === path));
		return allowed && stat.isFile() ? [path] : [];
	});
}

export function buildPodaCapsuleFromMission(params: {
	readonly result: PodaV01MissionResult;
	readonly spec: PodaV01MissionSpec;
	readonly workspacePath: string;
	readonly target: PodaProviderTarget;
	readonly trigger: PodaPreservationTrigger;
	readonly mandatoryInstructions: readonly string[];
	readonly decisions: PodaContinuityCapsuleBody["decisions"];
	/** Budget of the whole work, not of this mission. */
	readonly budget: PodaContinuityCapsuleBody["budget"];
	readonly now: string;
}): PodaContinuityCapsuleBody {
	const { result, spec } = params;
	// A file that a container may still write is not a checkpoint.
	if (result.isolation.leftoversFound) throw new Error("the mission left containers behind: recover control first");
	const { missionId } = result;
	const outcomes = result.workUnits ?? [];
	const satisfied = new Set(outcomes.filter((unit) => unit.status === "satisfied").map((unit) => unit.workUnitId));
	const turns = spec.turns.map((turn, index) => ({
		id: turn.workUnitId?.trim() || `work-unit-${index + 1}`,
		description: turn.responsibility?.trim() || "pending",
	}));
	const pendingUnits = turns.filter((turn) => !satisfied.has(turn.id));
	const observed = result.broker.requests.filter((record) => record.observedIdentity?.model).at(-1)?.observedIdentity ?? null;
	return {
		schemaVersion: 2,
		capsuleId: `${missionId}-${result.status}`,
		createdAt: params.now,
		writtenBy: "controller",
		trigger: params.trigger,
		checkpoint: buildPodaContinuityCheckpoint({
			missionId,
			workUnitId: pendingUnits[0]?.id ?? "none",
			objective: spec.missionContract.objective,
			completedWork: [...satisfied],
			pendingWork: pendingUnits.map((unit) => `${unit.id}: ${unit.description}`),
			fileStates: authorizedFiles(params.workspacePath, spec.missionContract.authorizedPaths)
				.sort()
				.map((path) => ({
					path,
					status: "modified" as const,
					sha256: hashPodaWorkspaceFile(params.workspacePath, path),
					sizeBytes: lstatSync(join(params.workspacePath, path)).size,
				})),
			pendingDefects: outcomes.flatMap((unit) => (satisfied.has(unit.workUnitId) ? [] : unit.failures.slice(0, 5))),
			mandatoryInstructions: params.mandatoryInstructions,
			evidenceRefs: [`mission ${missionId} ended as ${result.status}`],
			createdAt: params.now,
			checkpointId: `${missionId}-end`,
		}),
		decisions: params.decisions,
		// The next mission checks them again without inference before it trusts them.
		verifiedUnits: turns.filter((turn) => satisfied.has(turn.id)).map(({ id }) => ({ id, evidenceRef: `work unit check of ${missionId}` })),
		pendingUnits,
		requiredTools: spec.executor.tools,
		requiredCapabilities: ["streaming", "tool_calls"],
		budget: params.budget,
		executor: {
			target: params.target,
			requestedIdentity: { provider: params.target.provider, model: params.target.model, revision: null },
			observedIdentity: observed?.model ? { provider: observed.provider ?? "unknown", model: observed.model, revision: null } : null,
			provenance: P07_SERVICE_WINDOW_PROVENANCE,
		},
		operations: [],
		knowledge: [],
	};
}
