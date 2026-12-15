/**
 * PODA P07.4 — memory partition and epistemic status policy.
 *
 * Reuses existing IDU-PI Engram integration (`worker-memory.ts`,
 * `engram-readonly-shim.ts`) instead of creating a new memory engine:
 * - controller owns authorized writes;
 * - workers get read-only Engram tools and return `memory_candidates` proposals;
 * - experimental arms have physically separate directories/mounts and never
 *   see the project-general store, another arm, auditor evidence or cerebellum;
 * - verified facts, worker proposals and unverified conclusions are distinct.
 */
import {
	ENGRAM_READ_ONLY_TOOLS,
	ENGRAM_READ_ONLY_TOOLS_CSV,
	ENGRAM_WRITE_TOOLS,
	WORKER_ENGRAM_READONLY_DIRECTIVE,
	extractMemoryCandidates,
} from "../worker-memory.js";
import { join } from "node:path";

export type PodaMemoryRole =
	| "controller"
	| "mission_worker"
	| "experimental_worker"
	| "auditor"
	| "cerebellum";

export type PodaMemoryScopeName =
	| "project_general"
	| "mission"
	| "experimental_arm"
	| "auditor_protected"
	| "cerebellum_experiences";

export interface PodaMemoryScope {
	readonly name: PodaMemoryScopeName;
	readonly path: string;
	readonly physicallyIsolatedPerArm: boolean;
	readonly readRoles: readonly PodaMemoryRole[];
	readonly writeRoles: readonly PodaMemoryRole[];
}

export interface PodaMemoryLayout {
	readonly schemaVersion: 1;
	readonly rootDir: string;
	readonly missionId: string;
	readonly armId: string | null;
	readonly scopes: readonly PodaMemoryScope[];
}

function safeSegment(value: string, label: string): string {
	const trimmed = value.trim();
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(trimmed)) {
		throw new Error(`Invalid ${label} for memory partition: "${value}"`);
	}
	return trimmed;
}

export function buildPodaMemoryLayout(params: {
	readonly stateRootDir: string;
	readonly missionId: string;
	readonly armId?: string | null;
}): PodaMemoryLayout {
	const missionId = safeSegment(params.missionId, "missionId");
	const armId = params.armId ? safeSegment(params.armId, "armId") : null;
	const rootDir = join(params.stateRootDir, "memory");
	const missionDir = join(rootDir, "missions", missionId);
	const scopes: PodaMemoryScope[] = [
		{
			name: "project_general",
			path: join(rootDir, "project-general"),
			physicallyIsolatedPerArm: false,
			readRoles: ["controller"],
			writeRoles: ["controller"],
		},
		{
			name: "mission",
			path: missionDir,
			physicallyIsolatedPerArm: false,
			readRoles: ["controller", "mission_worker", "experimental_worker", "auditor"],
			writeRoles: ["controller"],
		},
		{
			name: "experimental_arm",
			path: armId ? join(missionDir, "experimental", armId) : join(missionDir, "experimental", "<armId>"),
			physicallyIsolatedPerArm: true,
			readRoles: ["controller", "experimental_worker"],
			writeRoles: ["controller"],
		},
		{
			name: "auditor_protected",
			path: join(missionDir, "auditor-protected"),
			physicallyIsolatedPerArm: true,
			readRoles: ["controller", "auditor"],
			writeRoles: ["auditor"],
		},
		{
			name: "cerebellum_experiences",
			path: join(missionDir, "cerebellum-experiences"),
			physicallyIsolatedPerArm: false,
			readRoles: ["controller"],
			writeRoles: ["controller"],
		},
	];
	return {
		schemaVersion: 1,
		rootDir,
		missionId,
		armId,
		scopes,
	};
}

export interface PodaMemoryPartitionPlan {
	readonly schemaVersion: 1;
	readonly usesExistingEngramIntegration: true;
	readonly createsNewMemoryEngine: false;
	readonly requiresGentleAi: false;
	readonly controllerOwnsAuthorizedWrites: true;
	readonly workerEngramReadOnlyTools: readonly string[];
	readonly workerEngramWriteToolsBlocked: readonly string[];
	readonly workerDirective: string;
	readonly workerProposalChannel: "memory_candidates";
	readonly scopeAccess: Readonly<
		Record<PodaMemoryRole, { readonly read: readonly PodaMemoryScopeName[]; readonly write: readonly PodaMemoryScopeName[] }>
	>;
	readonly experimentalIsolationRules: readonly string[];
}

export function buildPodaMemoryPartitionPlan(): PodaMemoryPartitionPlan {
	return {
		schemaVersion: 1,
		usesExistingEngramIntegration: true,
		createsNewMemoryEngine: false,
		requiresGentleAi: false,
		controllerOwnsAuthorizedWrites: true,
		workerEngramReadOnlyTools: [...ENGRAM_READ_ONLY_TOOLS],
		workerEngramWriteToolsBlocked: [...ENGRAM_WRITE_TOOLS],
		workerDirective: WORKER_ENGRAM_READONLY_DIRECTIVE,
		workerProposalChannel: "memory_candidates",
		scopeAccess: {
			controller: {
				read: ["project_general", "mission", "experimental_arm", "auditor_protected", "cerebellum_experiences"],
				write: ["project_general", "mission", "experimental_arm", "cerebellum_experiences"],
			},
			mission_worker: { read: ["mission"], write: [] },
			experimental_worker: { read: ["mission", "experimental_arm"], write: [] },
			auditor: { read: ["mission", "auditor_protected"], write: ["auditor_protected"] },
			cerebellum: { read: ["cerebellum_experiences"], write: [] },
		},
		experimentalIsolationRules: [
			"Each experimental arm has its own physical directory under missions/<missionId>/experimental/<armId>.",
			"Experimental workers never mount project-general, other-arm, auditor-protected, cerebellum or real host Engram stores.",
			"Workers only read allowed memory; they propose observations through memory_candidates and the controller owns writes.",
			"Auditor evidence is written only by the auditor/controller in a protected directory outside executor authorized paths.",
		],
	};
}

export type PodaMemoryRecordClass =
	| "verified_fact"
	| "worker_proposal"
	| "unverified_conclusion";

export interface PodaMemoryRecord {
	readonly recordId: string;
	readonly scope: PodaMemoryScopeName;
	readonly class: PodaMemoryRecordClass;
	readonly missionId: string;
	readonly armId: string | null;
	readonly recordedByRole: PodaMemoryRole;
	readonly verificationStatus: "verified" | "unverified" | "proposal";
	readonly verificationRef: string | null;
	readonly content: string;
	readonly provenance?: string | null;
}

export function validatePodaMemoryRecord(params: {
	readonly record: PodaMemoryRecord;
	readonly plan?: PodaMemoryPartitionPlan;
	readonly expectedArmId?: string | null;
}): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const plan = params.plan ?? buildPodaMemoryPartitionPlan();
	const r = params.record;
	if (!r.recordId?.trim()) reasons.push("recordId missing");
	if (!r.content?.trim()) reasons.push("content missing");
	if (!r.missionId?.trim()) reasons.push("missionId missing");
	const access = plan.scopeAccess[r.recordedByRole];
	if (!access) reasons.push(`unknown role ${String(r.recordedByRole)}`);
	else if (r.class !== "worker_proposal" && !access.write.includes(r.scope)) {
		reasons.push(`role ${r.recordedByRole} is not authorized to write scope ${r.scope}`);
	}
	if (r.class === "verified_fact") {
		if (r.verificationStatus !== "verified") {
			reasons.push("verified_fact requires verificationStatus=verified");
		}
		if (!r.verificationRef?.trim()) {
			reasons.push("verified_fact requires a controller/verifier verificationRef");
		}
		if (r.recordedByRole !== "controller" && r.recordedByRole !== "auditor") {
			reasons.push("only controller/auditor may record verified facts (workers cannot self-verify)");
		}
	}
	if (r.class === "worker_proposal") {
		if (r.verificationStatus !== "proposal" && r.verificationStatus !== "unverified") {
			reasons.push("worker_proposal cannot be marked verified");
		}
		if (r.verificationRef) {
			reasons.push("worker_proposal must not claim a verification reference");
		}
		if (r.recordedByRole === "controller" || r.recordedByRole === "auditor") {
			reasons.push("worker_proposal must originate from a worker role before controller review");
		}
		if (r.scope === "project_general" || r.scope === "auditor_protected" || r.scope === "cerebellum_experiences") {
			reasons.push("worker proposals must target mission or own experimental arm memory, not protected/global scopes");
		}
	}
	if (r.class === "unverified_conclusion") {
		if (r.verificationStatus === "verified") {
			reasons.push("unverified_conclusion cannot be marked verified without controller evidence promotion");
		}
		if (r.verificationRef) {
			reasons.push("unverified_conclusion must not claim a verification reference");
		}
	}
	if (r.scope === "experimental_arm" && params.expectedArmId) {
		if (!r.armId || r.armId !== params.expectedArmId) {
			reasons.push(
				`experimental memory record armId ${r.armId ?? "null"} does not match isolated arm ${params.expectedArmId}`,
			);
		}
	}
	return { valid: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export function parsePodaWorkerMemoryProposals(params: {
	readonly text: string;
	readonly missionId: string;
	readonly armId: string;
	readonly recordedByRole?: "mission_worker" | "experimental_worker";
}): { proposals: PodaMemoryRecord[]; rejected: Array<{ title: string; reasons: string[] }> } {
	const role = params.recordedByRole ?? "experimental_worker";
	const candidates = extractMemoryCandidates(params.text);
	const proposals: PodaMemoryRecord[] = [];
	const rejected: Array<{ title: string; reasons: string[] }> = [];
	for (let i = 0; i < candidates.length; i++) {
		const c = candidates[i];
		const record: PodaMemoryRecord = {
			recordId: `proposal-${i + 1}-${c.title.slice(0, 24)}`,
			scope: "experimental_arm",
			class: "worker_proposal",
			missionId: params.missionId,
			armId: params.armId,
			recordedByRole: role,
			verificationStatus: "proposal",
			verificationRef: null,
			content: c.content,
			provenance: "worker_memory_candidate",
		};
		const validation = validatePodaMemoryRecord({ record, expectedArmId: params.armId });
		if (validation.valid) proposals.push(record);
		else rejected.push({ title: c.title, reasons: validation.reasons });
	}
	return { proposals, rejected };
}

export interface PodaMemoryIsolationObservation {
	readonly role: PodaMemoryRole;
	readonly armId: string | null;
	readonly mountedScopes: readonly PodaMemoryScopeName[];
	readonly accessiblePaths: readonly string[];
	readonly requestedReadPaths: readonly string[];
	readonly crossArmCanaryReadable: boolean;
	readonly generalProjectMemoryReadable: boolean;
	readonly hostEngramStoreReadable: boolean;
}

export function evaluatePodaMemoryIsolation(
	observation: PodaMemoryIsolationObservation,
	plan: PodaMemoryPartitionPlan = buildPodaMemoryPartitionPlan(),
): { passed: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const allowedRead = plan.scopeAccess[observation.role]?.read ?? [];
	for (const mounted of observation.mountedScopes) {
		if (observation.role === "experimental_worker") {
			if (mounted === "project_general" || mounted === "auditor_protected" || mounted === "cerebellum_experiences") {
				reasons.push(`experimental worker must not mount ${mounted}`);
			}
			if (mounted === "experimental_arm" && !observation.armId) {
				reasons.push("experimental worker requires explicit armId");
			}
		} else if (!allowedRead.includes(mounted)) {
			reasons.push(`role ${observation.role} cannot read mounted scope ${mounted}`);
		}
	}
	if (observation.crossArmCanaryReadable) reasons.push("cross-arm memory canary was readable");
	if (observation.generalProjectMemoryReadable) reasons.push("project-general memory readable from isolated worker");
	if (observation.hostEngramStoreReadable) reasons.push("host Engram store readable from isolated worker");
	for (const p of observation.requestedReadPaths) {
		const norm = p.replace(/\\/g, "/").toLowerCase();
		if (
			observation.role === "experimental_worker" &&
			(/(^|\/)other-arm|project-general|auditor-protected|cerebellum-experiences|\.engram|engram\.db/.test(norm) ||
				norm.includes("/memory/../"))
		) {
			// Requested forbidden path is fine only if the observation confirmed it is not readable;
			// path attempt itself is not a violation, readability is.
			continue;
		}
	}
	return { passed: reasons.length === 0, reasons: [...new Set(reasons)] };
}

export const PODA_MEMORY_PRINCIPLES = Object.freeze({
	reusesExistingEngramIntegration: true,
	createsNewMemoryEngine: false,
	gentleAiMandatory: false,
	controllerManagesAuthorizedWrites: true,
	workersReadOnlyAndProposeCandidates: true,
	memoryClasses: Object.freeze(["verified_fact", "worker_proposal", "unverified_conclusion"]),
	physicalIsolation:
		"experimental arms use separate directories/mounts; no cross-arm, project-general, auditor-protected, cerebellum or host-Engram sharing",
	readOnlyToolsCsv: ENGRAM_READ_ONLY_TOOLS_CSV,
});
