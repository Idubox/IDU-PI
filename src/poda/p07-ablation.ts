/**
 * PODA P07-A — intervention profile manifests, frozen material difference
 * validation, controlled optional-capability transition/restoration ledger and
 * capsule materialization verification.
 *
 * Reuses existing `planTaskBackpack`, `DEFAULT_BACKPACK_COMPILER_REGISTRY`,
 * `EcosystemCatalogSnapshot`, `PlannedBackpack`, `DeliveredBackpackReport` and
 * `writeJsonAtomic`/`readJsonAtomicWithIntegrity`. No autonomous config editing.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DeliveredBackpackReport, DeliveryModality, PlannedBackpack } from "./backpack-planner.js";
import { planTaskBackpack } from "./backpack-planner.js";
import { DEFAULT_BACKPACK_COMPILER_REGISTRY, type CompiledBackpackCapsule } from "./backpack-compiler.js";
import { discoverEcosystemCatalog, type EcosystemCapabilityEntry, type EcosystemCatalogSnapshot } from "./ecosystem-catalog.js";
import { readJsonAtomicWithIntegrity, writeJsonAtomic } from "./stores.js";
import { cleanupWorkerCapsule } from "../worker-capsule.js";
import type { TaskClass } from "../routing-advisor.js";
import {
	P07_MANDATORY_CAPABILITY_ID,
	P07_MANDATORY_CONTROLS,
	P07_OPTIONAL_SKILL_ID,
	P07_OPTIONAL_SKILL_NAME,
	P07_POLICY_VERSION,
	P07_PROFILES,
	P07_PROFILE_IDS,
	P07_TASK_IDS,
	deepFreezeP07,
	sha256P07Canonical,
	sha256P07Text,
	type P07InterventionAxes,
	type P07ProfileId,
	type P07TaskId,
} from "./p07-policy.js";
import { P07_TASKS, createP07TaskFixture } from "./p07-tasks.js";

export const P07_FIXED_DISCOVERY_TIMESTAMP = "2026-12-14T00:00:00.000Z" as const;

export const P07_ASSISTANCE_SKILL_CONTENT = [
	"---",
	`name: ${P07_OPTIONAL_SKILL_NAME}`,
	'description: "Apply the P07 checked workflow: cover boundary cases, integrate task-local fixture changes, and verify before completion."',
	"---",
	"",
	"# P07 Checked Workflow",
	"",
	"1. Read the complete task instructions before editing.",
	"2. Implement every stated rule and preserve the CLI interface and JSON schema.",
	"3. If a task-local fixture file is added between turns, read it and integrate it explicitly.",
	"4. Run the visible tests and check boundary cases before reporting completion.",
	"",
].join("\n");

export const P07_ASSISTANCE_SKILL_SHA256 = sha256P07Text(P07_ASSISTANCE_SKILL_CONTENT);

export function buildP07OptionalSkillEntry(params: {
	projectId: string;
	sourcePath: string;
	discoveredAt?: string;
}): EcosystemCapabilityEntry {
	const costChars = P07_ASSISTANCE_SKILL_CONTENT.length;
	const entry: EcosystemCapabilityEntry = {
		id: P07_OPTIONAL_SKILL_ID,
		domain: "skill",
		name: P07_OPTIONAL_SKILL_NAME,
		projectScopes: [params.projectId],
		applicableHarnesses: ["pi"],
		provenance: {
			sourceKind: "operator_declared",
			sourcePathOrUri: params.sourcePath,
			discoveredAt: params.discoveredAt ?? P07_FIXED_DISCOVERY_TIMESTAMP,
			contentSha256: P07_ASSISTANCE_SKILL_SHA256,
		},
		version: "1.0.0",
		utility: {
			description:
				"Selective checked-workflow skill: boundary-case discipline and explicit integration of task-local fixture changes.",
			taskClasses: ["small_edit"],
			triggerKeywords: ["flags", "feature", "schedule", "fixture", "boundary"],
			fileExtensions: [".js"],
		},
		cost: {
			promptChars: costChars,
			estimatedPromptTokens: Math.max(1, Math.ceil(costChars / 4)),
			tokenEstimator: "heuristic_char_div_4",
			startupLatencyMs: 0,
			invokesModelInference: false,
			billingKind: "none",
		},
		permissions: {
			filesystem: "read_workspace",
			network: "none",
			subprocess: false,
		},
		intent: "read",
		privacy: {
			maxAllowedDataClass: "D2",
			egress: "local_only",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			credentialsExcluded: true,
		},
		trustState: "approved",
		dependencies: { requires: [], conflictsWith: [] },
		obligatoriness: "optional",
		deniedForWorkers: false,
		secretRefs: [],
		metadata: { profileImpact: "single_selective_checklist_skill" },
	};
	return Object.freeze(entry);
}

export function writeP07AssistanceSkillSource(params: {
	projectId: string;
	controlDir: string;
}): { entry: EcosystemCapabilityEntry; filePath: string; contentSha256: string } {
	const skillDir = join(params.controlDir, "p07-skill-source", P07_OPTIONAL_SKILL_NAME);
	mkdirSync(skillDir, { recursive: true });
	const filePath = join(skillDir, "SKILL.md");
	writeFileSync(filePath, P07_ASSISTANCE_SKILL_CONTENT, "utf8");
	return {
		entry: buildP07OptionalSkillEntry({ projectId: params.projectId, sourcePath: filePath }),
		filePath,
		contentSha256: P07_ASSISTANCE_SKILL_SHA256,
	};
}

/**
 * Passive catalog with only the mandatory independent verifier and the one
 * profile-addressable optional skill. Both I0 and I1 share the same catalog;
 * profile modality preference (`omit` vs `expose`) determines the treatment.
 */
export function buildP07CatalogForRun(params: {
	projectId: string;
	workspacePath: string;
	fakeHomeDir: string;
	controlDir: string;
}): { catalog: EcosystemCatalogSnapshot; skillEntry: EcosystemCapabilityEntry; skillSourcePath: string } {
	const skill = writeP07AssistanceSkillSource({
		projectId: params.projectId,
		controlDir: params.controlDir,
	});
	const discovered = discoverEcosystemCatalog({
		projectId: params.projectId,
		workspacePath: params.workspacePath,
		homeDir: params.fakeHomeDir,
		nowFn: () => P07_FIXED_DISCOVERY_TIMESTAMP,
	});
	const mandatory = discovered.entries.filter((e) => e.obligatoriness === "mandatory");
	const entries = [...mandatory, skill.entry]
		.filter((e, idx, arr) => arr.findIndex((x) => x.id === e.id) === idx)
		.sort((a, b) => a.id.localeCompare(b.id));
	const catalogHashSha256 = sha256P07Canonical({
		projectId: params.projectId,
		entries: entries.map((e) => ({
			id: e.id,
			domain: e.domain,
			obligatoriness: e.obligatoriness,
			contentSha256: e.provenance.contentSha256,
			estimatedPromptTokens: e.cost.estimatedPromptTokens,
		})),
	});
	const catalog: EcosystemCatalogSnapshot = {
		...discovered,
		generatedAt: P07_FIXED_DISCOVERY_TIMESTAMP,
		entries,
		catalogHashSha256,
		warnings: [...discovered.warnings],
	};
	return { catalog, skillEntry: skill.entry, skillSourcePath: skill.filePath };
}

export async function planP07ProfileForTask(params: {
	profileId: P07ProfileId;
	taskId: P07TaskId;
	projectId: string;
	prompt: string;
	taskClass?: TaskClass;
	catalog: EcosystemCatalogSnapshot;
	existingSession?: Parameters<typeof planTaskBackpack>[0]["existingSession"];
	maxOptionalPromptTokens?: number | null;
}): Promise<PlannedBackpack> {
	const profile = P07_PROFILES[params.profileId];
	return planTaskBackpack({
		taskId: params.taskId,
		projectId: params.projectId,
		prompt: params.prompt,
		taskClass: params.taskClass ?? "small_edit",
		effectiveDataClass: "D0",
		effectiveIntent: "write",
		targetHarness: "pi",
		isWorkerExecution: true,
		catalog: params.catalog,
		existingSession: params.existingSession ?? null,
		maxOptionalPromptTokens: params.maxOptionalPromptTokens ?? 600,
		allowOptionalClassifier: false,
		preferredModalities: profile.preferredModalities,
	});
}

export interface P07FrozenProfileManifest {
	readonly schemaVersion: 1;
	readonly policyVersion: string;
	readonly profileId: P07ProfileId;
	readonly conceptualLevel: P07ProfileId;
	readonly label: string;
	readonly status: "active_pilot";
	readonly mandatoryControls: readonly string[];
	readonly mandatoryCapabilityIds: readonly string[];
	readonly optionalCapabilityIds: readonly string[];
	readonly expectedSelectedCapabilityIds: readonly string[];
	readonly expectedModalitiesByCapabilityId: Readonly<Record<string, DeliveryModality>>;
	readonly optionalCapabilityContentHashes: Readonly<Record<string, string>>;
	readonly effectiveAxes: P07InterventionAxes;
	readonly autoApplyForbidden: true;
	readonly frozenBeforeExecution: true;
	readonly manifestFingerprintSha256: string;
}

export type P07FrozenProfileManifestUnsigned = Omit<P07FrozenProfileManifest, "manifestFingerprintSha256">;

export function computeP07ProfileManifestFingerprint(
	manifest: Omit<P07FrozenProfileManifest, "manifestFingerprintSha256"> | P07FrozenProfileManifest,
): string {
	const { manifestFingerprintSha256: _ignored, ...unsigned } = manifest as P07FrozenProfileManifest;
	return sha256P07Canonical(unsigned);
}

export function sealP07FrozenProfileManifest(
	unsigned: Omit<P07FrozenProfileManifest, "manifestFingerprintSha256">,
): P07FrozenProfileManifest {
	const body = {
		...unsigned,
		manifestFingerprintSha256: computeP07ProfileManifestFingerprint(unsigned),
	};
	return deepFreezeP07(body);
}

export function buildP07FrozenProfileManifest(profileId: P07ProfileId): P07FrozenProfileManifest {
	const profile = P07_PROFILES[profileId];
	const mandatory = [P07_MANDATORY_CAPABILITY_ID];
	const optional = [...profile.optionalCapabilityIds].sort();
	const selected = [...mandatory, ...optional].sort();
	const modalities: Record<string, DeliveryModality> = {
		[P07_MANDATORY_CAPABILITY_ID]: "specialize",
		[P07_OPTIONAL_SKILL_ID]: profileId === "I1" ? "expose" : "omit",
	};
	const hashes: Record<string, string> = {};
	if (profileId === "I1") hashes[P07_OPTIONAL_SKILL_ID] = P07_ASSISTANCE_SKILL_SHA256;
	const unsigned: P07FrozenProfileManifestUnsigned = {
		schemaVersion: 1,
		policyVersion: P07_POLICY_VERSION,
		profileId,
		conceptualLevel: profileId,
		label: profile.label,
		status: "active_pilot",
		mandatoryControls: [...P07_MANDATORY_CONTROLS],
		mandatoryCapabilityIds: mandatory,
		optionalCapabilityIds: optional,
		expectedSelectedCapabilityIds: selected,
		expectedModalitiesByCapabilityId: modalities,
		optionalCapabilityContentHashes: hashes,
		effectiveAxes: profile.axes,
		autoApplyForbidden: true,
		frozenBeforeExecution: true,
	};
	return sealP07FrozenProfileManifest(unsigned);
}

export const P07_FROZEN_PROFILE_MANIFESTS: Readonly<Record<P07ProfileId, P07FrozenProfileManifest>> =
	Object.freeze({
		I0: buildP07FrozenProfileManifest("I0"),
		I1: buildP07FrozenProfileManifest("I1"),
	});

export function verifyP07FrozenProfileManifestIntegrity(
	manifest: P07FrozenProfileManifest,
): { valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	if (!manifest || manifest.schemaVersion !== 1) reasons.push("unsupported manifest schemaVersion");
	if (manifest?.policyVersion !== P07_POLICY_VERSION) {
		reasons.push(`manifest policyVersion ${manifest?.policyVersion ?? "missing"} != ${P07_POLICY_VERSION}`);
	}
	if (manifest?.autoApplyForbidden !== true) reasons.push("autoApplyForbidden must remain true");
	if (manifest?.frozenBeforeExecution !== true) reasons.push("frozenBeforeExecution must remain true");
	if (manifest && computeP07ProfileManifestFingerprint(manifest) !== manifest.manifestFingerprintSha256) {
		reasons.push("manifest fingerprint mismatch");
	}
	if (manifest && JSON.stringify([...manifest.mandatoryControls].sort()) !== JSON.stringify([...P07_MANDATORY_CONTROLS].sort())) {
		reasons.push("manifest mandatory controls differ from frozen P07-A mandatory controls");
	}
	if (
		manifest &&
		!manifest.mandatoryCapabilityIds.includes(P07_MANDATORY_CAPABILITY_ID)
	) {
		reasons.push(`mandatory capability ${P07_MANDATORY_CAPABILITY_ID} missing from manifest`);
	}
	return { valid: reasons.length === 0, reasons };
}

export function verifyP07PlanAgainstProfileManifest(params: {
	plan: PlannedBackpack;
	manifest: P07FrozenProfileManifest;
	catalog?: EcosystemCatalogSnapshot;
}): {
	matches: boolean;
	reasons: string[];
	selectedIds: string[];
	optionalSelectedIds: string[];
	mandatorySelectedIds: string[];
} {
	const { plan, manifest } = params;
	const reasons: string[] = [];
	const selectedIds = plan.selected.map((s) => s.id).sort();
	const expectedIds = [...manifest.expectedSelectedCapabilityIds].sort();
	const optionalSet = new Set(manifest.optionalCapabilityIds);
	const mandatorySet = new Set(manifest.mandatoryCapabilityIds);
	const optionalSelectedIds = selectedIds.filter((id) => optionalSet.has(id));
	const mandatorySelectedIds = selectedIds.filter((id) => mandatorySet.has(id));
	if (plan.abstainRequired) {
		reasons.push(`plan requires abstention: ${plan.abstainReason ?? "unknown reason"}`);
	}
	if (JSON.stringify(selectedIds) !== JSON.stringify(expectedIds)) {
		reasons.push(
			`planned selected capabilities [${selectedIds.join(",")}] differ from frozen profile [${expectedIds.join(",")}]`,
		);
	}
	for (const mandatoryId of manifest.mandatoryCapabilityIds) {
		if (!selectedIds.includes(mandatoryId)) {
			reasons.push(`mandatory capability ${mandatoryId} missing from planned selection`);
		}
	}
	for (const [capId, expectedModality] of Object.entries(manifest.expectedModalitiesByCapabilityId)) {
		const actualModality = plan.modalityByCapabilityId?.[capId];
		if (actualModality !== expectedModality) {
			reasons.push(
				`capability ${capId} modality ${actualModality ?? "undefined"} != frozen ${expectedModality}`,
			);
		}
	}
	const selectedOptionalOutsideProfile = optionalSelectedIds.filter(
		(id) => !manifest.optionalCapabilityIds.includes(id),
	);
	if (selectedOptionalOutsideProfile.length > 0) {
		reasons.push(`unexpected optional capabilities selected: ${selectedOptionalOutsideProfile.join(",")}`);
	}
	for (const rejected of plan.rejected) {
		if (manifest.mandatoryCapabilityIds.includes(rejected.id)) {
			reasons.push(`mandatory capability ${rejected.id} was rejected by planner (${rejected.reasonCode})`);
		}
	}
	if (params.catalog) {
		const catalogIds = new Set(params.catalog.entries.map((e) => e.id));
		for (const capId of expectedIds) {
			if (!catalogIds.has(capId)) reasons.push(`catalog is missing planned capability ${capId}`);
		}
	}
	return {
		matches: reasons.length === 0,
		reasons,
		selectedIds,
		optionalSelectedIds,
		mandatorySelectedIds,
	};
}

export interface P07EffectiveInterventionManifest {
	readonly schemaVersion: 1;
	readonly policyVersion: string;
	readonly taskId: P07TaskId;
	readonly profileId: P07ProfileId;
	readonly profileManifestFingerprintSha256: string;
	readonly planId: string;
	readonly backpackFingerprint: string;
	readonly selectedCapabilityIds: readonly string[];
	readonly mandatoryControlIds: readonly string[];
	readonly mandatoryCapabilityIds: readonly string[];
	readonly optionalCapabilityIds: readonly string[];
	readonly deliveredCapabilityIds: readonly string[];
	readonly deliveredOptionalCapabilityIds: readonly string[];
	readonly deliveredMatchesPlan: boolean;
	readonly unexpectedResidualIds: readonly string[];
	readonly materializedOptionalCapabilityHashes: Readonly<Record<string, string>>;
	readonly effectiveAxes: P07InterventionAxes;
	readonly manifestFingerprintSha256: string;
}

export function buildP07EffectiveInterventionManifest(params: {
	taskId: P07TaskId;
	manifest: P07FrozenProfileManifest;
	plan: PlannedBackpack;
	delivered: DeliveredBackpackReport | null;
	catalog?: EcosystemCatalogSnapshot;
}): { manifest: P07EffectiveInterventionManifest; valid: boolean; reasons: string[] } {
	const reasons: string[] = [];
	const planCheck = verifyP07PlanAgainstProfileManifest({
		plan: params.plan,
		manifest: params.manifest,
		catalog: params.catalog,
	});
	reasons.push(...planCheck.reasons);
	const optionalSet = new Set(params.manifest.optionalCapabilityIds);
	let deliveredOptional: string[] = [];
	let deliveredIds: string[] = [];
	let deliveredMatchesPlan = false;
	let unexpectedResidualIds: string[] = [];
	if (!params.delivered) {
		reasons.push("delivered backpack report is missing");
	} else {
		deliveredIds = [...params.delivered.deliveredCapabilityIds].sort();
		deliveredOptional = deliveredIds.filter((id) => optionalSet.has(id));
		deliveredMatchesPlan = params.delivered.deliveredMatchesPlan;
		unexpectedResidualIds = [...params.delivered.unexpectedResidualIds].sort();
		if (!params.delivered.deliveredMatchesPlan) {
			reasons.push("delivered backpack does not match planned backpack");
		}
		if (params.delivered.plannedButNotDeliveredIds.length > 0) {
			reasons.push(
				`planned capabilities not delivered: ${params.delivered.plannedButNotDeliveredIds.join(",")}`,
			);
		}
		if (unexpectedResidualIds.length > 0) {
			reasons.push(`unexpected capsule residuals: ${unexpectedResidualIds.join(",")}`);
		}
		for (const mandatoryId of params.manifest.mandatoryCapabilityIds) {
			if (!deliveredIds.includes(mandatoryId)) {
				reasons.push(`mandatory capability ${mandatoryId} missing from delivered backpack`);
			}
		}
		if (JSON.stringify(deliveredOptional) !== JSON.stringify([...params.manifest.optionalCapabilityIds].sort())) {
			reasons.push(
				`delivered optional capabilities [${deliveredOptional.join(",")}] differ from frozen profile [${params.manifest.optionalCapabilityIds.join(",")}]`,
			);
		}
	}
	const materializedOptionalHashes: Record<string, string> = {};
	for (const capId of deliveredOptional) {
		const h = params.manifest.optionalCapabilityContentHashes[capId];
		if (h) materializedOptionalHashes[capId] = h;
	}
	const unsignedBody = {
		schemaVersion: 1 as const,
		policyVersion: P07_POLICY_VERSION,
		taskId: params.taskId,
		profileId: params.manifest.profileId,
		profileManifestFingerprintSha256: params.manifest.manifestFingerprintSha256,
		planId: params.plan.planId,
		backpackFingerprint: params.plan.backpackFingerprint,
		selectedCapabilityIds: planCheck.selectedIds,
		mandatoryControlIds: [...params.manifest.mandatoryControls],
		mandatoryCapabilityIds: [...params.manifest.mandatoryCapabilityIds],
		optionalCapabilityIds: [...params.manifest.optionalCapabilityIds],
		deliveredCapabilityIds: deliveredIds,
		deliveredOptionalCapabilityIds: deliveredOptional,
		deliveredMatchesPlan,
		unexpectedResidualIds,
		materializedOptionalCapabilityHashes: materializedOptionalHashes,
		effectiveAxes: params.manifest.effectiveAxes,
	};
	const manifest: P07EffectiveInterventionManifest = deepFreezeP07({
		...unsignedBody,
		manifestFingerprintSha256: sha256P07Canonical(unsignedBody),
	});
	return { manifest, valid: reasons.length === 0, reasons };
}

export function verifyP07MaterialDifference(
	a: P07FrozenProfileManifest,
	b: P07FrozenProfileManifest,
): {
	material: boolean;
	reasons: string[];
	addedOptionalCapabilityIds: string[];
	removedOptionalCapabilityIds: string[];
	mandatoryControlsIdentical: boolean;
	effectiveAxesDiffer: boolean;
} {
	const reasons: string[] = [];
	const aOpt = [...a.optionalCapabilityIds].sort();
	const bOpt = [...b.optionalCapabilityIds].sort();
	const added = bOpt.filter((id) => !aOpt.includes(id));
	const removed = aOpt.filter((id) => !bOpt.includes(id));
	const mandatoryControlsIdentical =
		JSON.stringify([...a.mandatoryControls].sort()) === JSON.stringify([...b.mandatoryControls].sort()) &&
		JSON.stringify([...a.mandatoryCapabilityIds].sort()) === JSON.stringify([...b.mandatoryCapabilityIds].sort());
	const axesA = sha256P07Canonical(a.effectiveAxes);
	const axesB = sha256P07Canonical(b.effectiveAxes);
	const effectiveAxesDiffer = axesA !== axesB;
	if (!mandatoryControlsIdentical) {
		reasons.push("mandatory controls/capabilities differ between profiles");
	}
	if (a.profileId === b.profileId) {
		reasons.push(`both manifests declare identical profileId ${a.profileId}`);
	}
	if (a.manifestFingerprintSha256 === b.manifestFingerprintSha256) {
		reasons.push("profile manifest fingerprints are identical");
	}
	if (added.length === 0 && removed.length === 0) {
		reasons.push("optional capability sets are identical; no material optional intervention difference");
	}
	if (!effectiveAxesDiffer) {
		reasons.push("effective intervention axes are identical");
	}
	if (
		JSON.stringify([...a.expectedSelectedCapabilityIds].sort()) ===
		JSON.stringify([...b.expectedSelectedCapabilityIds].sort())
	) {
		reasons.push("expected selected capability sets are identical");
	}
	return {
		material: reasons.length === 0,
		reasons,
		addedOptionalCapabilityIds: added,
		removedOptionalCapabilityIds: removed,
		mandatoryControlsIdentical,
		effectiveAxesDiffer,
	};
}

export function verifyP07CompiledCapsuleAgainstManifest(params: {
	compiled: CompiledBackpackCapsule;
	manifest: P07FrozenProfileManifest;
}): {
	matches: boolean;
	reasons: string[];
	deliveredCapabilityIds: string[];
	deliveredOptionalCapabilityIds: string[];
	residualOptionalCapabilityIds: string[];
	materializedSkillFiles: string[];
} {
	const { compiled, manifest } = params;
	const reasons: string[] = [];
	const delivered = [...compiled.deliveredReport.deliveredCapabilityIds].sort();
	const optionalSet = new Set(manifest.optionalCapabilityIds);
	const deliveredOptional = delivered.filter((id) => optionalSet.has(id));
	const residual = delivered.filter(
		(id) =>
			!manifest.mandatoryCapabilityIds.includes(id) &&
			!manifest.optionalCapabilityIds.includes(id),
	);
	if (!compiled.deliveredReport.deliveredMatchesPlan) {
		reasons.push("compiled capsule delivered report does not match plan");
	}
	if (compiled.deliveredReport.unexpectedResidualIds.length > 0) {
		reasons.push(`unexpected delivered residuals: ${compiled.deliveredReport.unexpectedResidualIds.join(",")}`);
	}
	for (const mandatoryId of manifest.mandatoryCapabilityIds) {
		if (!delivered.includes(mandatoryId)) reasons.push(`mandatory capability ${mandatoryId} not delivered`);
	}
	if (JSON.stringify(deliveredOptional) !== JSON.stringify([...manifest.optionalCapabilityIds].sort())) {
		reasons.push(
			`compiled optional capabilities [${deliveredOptional.join(",")}] differ from manifest [${manifest.optionalCapabilityIds.join(",")}]`,
		);
	}
	if (residual.length > 0) reasons.push(`residual capabilities detected: ${residual.join(",")}`);
	const piAgentDir = compiled.capsule.envOverrides.PI_CODING_AGENT_DIR ?? "";
	const capsuleDir = compiled.capsule.capsuleDir ?? "";
	const agentDirLower = piAgentDir.toLowerCase();
	const capsuleDirLower = capsuleDir.toLowerCase();
	const agentInsideCapsule =
		agentDirLower === capsuleDirLower ||
		agentDirLower.startsWith(`${capsuleDirLower}\\`) ||
		agentDirLower.startsWith(`${capsuleDirLower}/`);
	if (!piAgentDir || !capsuleDir || !agentInsideCapsule) {
		reasons.push("Pi isolated agent dir is not contained inside the compiled capsule");
	}
	if (compiled.materializedFiles.instructionsFile) {
		reasons.push("unexpected materialized instructions file for P07-A profiles");
	}
	const skillFiles = [...compiled.materializedFiles.skillFiles];
	if (manifest.optionalCapabilityIds.length === 0 && skillFiles.length > 0) {
		reasons.push(`unexpected materialized skill files in stock profile: ${skillFiles.length}`);
	}
	if (manifest.optionalCapabilityIds.length > 0) {
		if (skillFiles.length !== manifest.optionalCapabilityIds.length) {
			reasons.push(`expected ${manifest.optionalCapabilityIds.length} materialized skill file(s), got ${skillFiles.length}`);
		}
		for (const [capId, expectedHash] of Object.entries(manifest.optionalCapabilityContentHashes)) {
			const found = skillFiles.some((file) => {
				try {
					return sha256P07Text(readFileSync(file, "utf8")) === expectedHash;
				} catch {
					return false;
				}
			});
			if (!found) reasons.push(`materialized skill for ${capId} missing or hash mismatch`);
		}
	}
	return {
		matches: reasons.length === 0,
		reasons,
		deliveredCapabilityIds: delivered,
		deliveredOptionalCapabilityIds: deliveredOptional,
		residualOptionalCapabilityIds: residual,
		materializedSkillFiles: skillFiles,
	};
}

export interface P07CapsuleInspectionResult {
	compiled: CompiledBackpackCapsule;
	plan: PlannedBackpack;
	deliveredReport: DeliveredBackpackReport;
	verification: ReturnType<typeof verifyP07CompiledCapsuleAgainstManifest>;
	catalog: EcosystemCatalogSnapshot;
	cleanup: () => boolean;
}

/**
 * Compiles one profile into an isolated temporary capsule for offline material
 * verification and cleans it up explicitly after inspection. Never touches
 * global user configuration.
 */
export async function compileP07InspectionCapsule(params: {
	taskId: P07TaskId;
	profileId: P07ProfileId;
	workRoot: string;
	manifest?: P07FrozenProfileManifest;
}): Promise<P07CapsuleInspectionResult> {
	const manifest = params.manifest ?? P07_FROZEN_PROFILE_MANIFESTS[params.profileId];
	const workspaceDir = join(params.workRoot, "workspace");
	const fakeHome = join(params.workRoot, "home");
	const iduHome = join(params.workRoot, "idu-home");
	const controlDir = join(params.workRoot, "control");
	const sessionDir = join(params.workRoot, "pi-sessions");
	mkdirSync(fakeHome, { recursive: true });
	mkdirSync(iduHome, { recursive: true });
	mkdirSync(controlDir, { recursive: true });
	mkdirSync(sessionDir, { recursive: true });
	createP07TaskFixture(params.taskId, workspaceDir);
	const projectId = `p07-inspect-${params.taskId}-${params.profileId}`;
	const { catalog } = buildP07CatalogForRun({
		projectId,
		workspacePath: workspaceDir,
		fakeHomeDir: fakeHome,
		controlDir,
	});
	const plan = await planP07ProfileForTask({
		profileId: params.profileId,
		taskId: params.taskId,
		projectId,
		prompt: P07_TASKS[params.taskId].turnPrompts[0],
		catalog,
	});
	const compiled = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
		harness: "pi",
		runId: `p07-inspect-${params.taskId}-${params.profileId}`,
		sessionId: `p07-inspect-${params.taskId}-${params.profileId}`,
		plan,
		catalog,
		homeDir: fakeHome,
		iduHome,
		isolatePiAgentDir: true,
		piSessionDir: sessionDir,
	});
	const verification = verifyP07CompiledCapsuleAgainstManifest({ compiled, manifest });
	return {
		compiled,
		plan,
		deliveredReport: compiled.deliveredReport,
		verification,
		catalog,
		cleanup: () => cleanupWorkerCapsule(compiled.capsule.capsuleDir, iduHome),
	};
}

export interface P07ManifestHistoryEntry {
	readonly action: "install_initial" | "transition" | "restore_previous";
	readonly recordedAt: string;
	readonly authorizationRef: string;
	readonly fromFingerprintSha256: string | null;
	readonly toFingerprintSha256: string;
	readonly addedOptionalCapabilityIds: readonly string[];
	readonly removedOptionalCapabilityIds: readonly string[];
}

export interface P07ArmManifestState {
	schemaVersion: 1;
	armId: string;
	revision: number;
	updatedAt: string;
	active: P07FrozenProfileManifest;
	previous: P07FrozenProfileManifest | null;
	history: P07ManifestHistoryEntry[];
}

export interface P07ManifestTransitionAuthorization {
	readonly authorizationRef: string;
	readonly authorizedAdds: readonly string[];
	readonly authorizedRemoves: readonly string[];
}

export interface P07ManifestMutationEvidence {
	readonly schemaVersion: 1;
	readonly armId: string;
	readonly action: "install_initial" | "transition" | "restore_previous";
	readonly recordedAt: string;
	readonly authorizationRef: string;
	readonly fromFingerprintSha256: string | null;
	readonly afterFingerprintSha256: string;
	readonly previousFingerprintSha256: string | null;
	readonly addedOptionalCapabilityIds: readonly string[];
	readonly removedOptionalCapabilityIds: readonly string[];
	readonly mandatoryControlsPreserved: true;
	readonly configReadBackVerified: boolean;
}

export interface P07ManifestMutationResult {
	readonly applied: boolean;
	readonly reasons: string[];
	readonly state: P07ArmManifestState | null;
	readonly evidence?: P07ManifestMutationEvidence;
}

export function validateP07ManifestTransition(
	from: P07FrozenProfileManifest,
	to: P07FrozenProfileManifest,
	authorization: P07ManifestTransitionAuthorization,
): {
	allowed: boolean;
	reasons: string[];
	addedOptionalCapabilityIds: string[];
	removedOptionalCapabilityIds: string[];
} {
	const reasons: string[] = [];
	const authRef = authorization.authorizationRef.trim();
	if (!authRef) reasons.push("authorizationRef is required for any manifest transition");
	const fromIntegrity = verifyP07FrozenProfileManifestIntegrity(from);
	if (!fromIntegrity.valid) reasons.push(...fromIntegrity.reasons.map((r) => `from: ${r}`));
	const toIntegrity = verifyP07FrozenProfileManifestIntegrity(to);
	if (!toIntegrity.valid) reasons.push(...toIntegrity.reasons.map((r) => `to: ${r}`));
	const sameMandatoryControls =
		JSON.stringify([...from.mandatoryControls].sort()) === JSON.stringify([...to.mandatoryControls].sort());
	const sameMandatoryCaps =
		JSON.stringify([...from.mandatoryCapabilityIds].sort()) ===
		JSON.stringify([...to.mandatoryCapabilityIds].sort());
	if (!sameMandatoryControls || !sameMandatoryCaps) {
		reasons.push("mandatory controls and mandatory capabilities cannot be modified or removed");
	}
	if (
		[...from.optionalCapabilityIds, ...to.optionalCapabilityIds].includes(P07_MANDATORY_CAPABILITY_ID) ||
		[...authorization.authorizedAdds, ...authorization.authorizedRemoves].includes(P07_MANDATORY_CAPABILITY_ID)
	) {
		reasons.push(`mandatory capability ${P07_MANDATORY_CAPABILITY_ID} is not eligible for ablation or addition`);
	}
	const fromOpt = [...from.optionalCapabilityIds].sort();
	const toOpt = [...to.optionalCapabilityIds].sort();
	const actualAdded = toOpt.filter((id) => !fromOpt.includes(id));
	const actualRemoved = fromOpt.filter((id) => !toOpt.includes(id));
	const allowedOptionalIds = new Set(
		P07_PROFILE_IDS.flatMap((pid) => [...P07_PROFILES[pid].optionalCapabilityIds]),
	);
	for (const capId of [...actualAdded, ...actualRemoved]) {
		if (!allowedOptionalIds.has(capId)) {
			reasons.push(`optional capability ${capId} is not in the authorized P07-A ablation scope`);
		}
	}
	const authAdds = [...authorization.authorizedAdds].sort();
	const authRemoves = [...authorization.authorizedRemoves].sort();
	if (JSON.stringify(actualAdded) !== JSON.stringify(authAdds)) {
		reasons.push(
			`additions [${actualAdded.join(",")}] do not exactly match authorized adds [${authAdds.join(",")}]`,
		);
	}
	if (JSON.stringify(actualRemoved) !== JSON.stringify(authRemoves)) {
		reasons.push(
			`removals [${actualRemoved.join(",")}] do not exactly match authorized removes [${authRemoves.join(",")}]`,
		);
	}
	// Only the optional optional-capability context axis may differ between I0 and I1.
	const axesA = from.effectiveAxes;
	const axesB = to.effectiveAxes;
	if (
		sha256P07Canonical(axesA.tools) !== sha256P07Canonical(axesB.tools) ||
		sha256P07Canonical(axesA.resolution) !== sha256P07Canonical(axesB.resolution) ||
		sha256P07Canonical(axesA.specialization) !== sha256P07Canonical(axesB.specialization) ||
		sha256P07Canonical(axesA.coordination) !== sha256P07Canonical(axesB.coordination) ||
		sha256P07Canonical(axesA.continuity) !== sha256P07Canonical(axesB.continuity)
	) {
		reasons.push("only the optional context capability axis may change in P07-A transitions");
	}
	// Transition targets must be one of the frozen policy manifests; modifications that
	// re-seal a fabricated manifest are rejected even if its own checksum is valid.
	const expectedPolicyFingerprint = P07_FROZEN_PROFILE_MANIFESTS[to.profileId]?.manifestFingerprintSha256;
	if (!expectedPolicyFingerprint || expectedPolicyFingerprint !== to.manifestFingerprintSha256) {
		reasons.push(`target manifest is not the frozen P07-A profile manifest for ${to.profileId}`);
	}
	return {
		allowed: reasons.length === 0,
		reasons,
		addedOptionalCapabilityIds: actualAdded,
		removedOptionalCapabilityIds: actualRemoved,
	};
}

export class P07ArmManifestLedger {
	private readonly statePath: string;
	constructor(
		public readonly armDir: string,
		public readonly armId: string,
		private readonly nowFn: () => string = () => new Date().toISOString(),
	) {
		this.statePath = join(armDir, "p07-arm-manifest-state.json");
	}

	public getStatePath(): string {
		return this.statePath;
	}

	public readState(): { state: P07ArmManifestState | null; corrupted: boolean; error?: string } {
		const res = readJsonAtomicWithIntegrity<P07ArmManifestState>(this.statePath);
		return {
			state: res.data,
			corrupted: res.corrupted,
			...(res.error !== undefined ? { error: res.error } : {}),
		};
	}

	private assertReadableState(): { state: P07ArmManifestState | null; reasons: string[] } {
		const res = this.readState();
		if (res.corrupted) {
			return { state: null, reasons: [`arm manifest state corrupted: ${res.error ?? "unknown"}`] };
		}
		return { state: res.state, reasons: [] };
	}

	private writeState(state: P07ArmManifestState): boolean {
		writeJsonAtomic(this.statePath, state);
		const readBack = this.readState();
		return (
			!readBack.corrupted &&
			readBack.state?.active.manifestFingerprintSha256 === state.active.manifestFingerprintSha256 &&
			readBack.state?.revision === state.revision
		);
	}

	public installInitial(
		manifest: P07FrozenProfileManifest,
		authorizationRef = "p07-a-initial-arm-install",
	): P07ManifestMutationResult {
		const existing = this.assertReadableState();
		if (existing.reasons.length > 0) {
			return { applied: false, reasons: existing.reasons, state: null };
		}
		if (existing.state) {
			return {
				applied: false,
				reasons: ["arm already has an installed manifest; use transitionTo/restorePrevious"],
				state: existing.state,
			};
		}
		const integrity = verifyP07FrozenProfileManifestIntegrity(manifest);
		const known = P07_FROZEN_PROFILE_MANIFESTS[manifest.profileId];
		const reasons = [...integrity.reasons];
		if (!known || known.manifestFingerprintSha256 !== manifest.manifestFingerprintSha256) {
			reasons.push("initial manifest is not a frozen P07-A profile manifest");
		}
		const authRef = authorizationRef.trim();
		if (!authRef) reasons.push("authorizationRef is required");
		if (reasons.length > 0) return { applied: false, reasons, state: null };
		const now = this.nowFn();
		const state: P07ArmManifestState = {
			schemaVersion: 1,
			armId: this.armId,
			revision: 1,
			updatedAt: now,
			active: manifest,
			previous: null,
			history: [
				{
					action: "install_initial",
					recordedAt: now,
					authorizationRef: authRef,
					fromFingerprintSha256: null,
					toFingerprintSha256: manifest.manifestFingerprintSha256,
					addedOptionalCapabilityIds: [...manifest.optionalCapabilityIds],
					removedOptionalCapabilityIds: [],
				},
			],
		};
		const readBackOk = this.writeState(state);
		if (!readBackOk) return { applied: false, reasons: ["config read-back verification failed"], state };
		return {
			applied: true,
			reasons: [],
			state,
			evidence: {
				schemaVersion: 1,
				armId: this.armId,
				action: "install_initial",
				recordedAt: now,
				authorizationRef: authRef,
				fromFingerprintSha256: null,
				afterFingerprintSha256: manifest.manifestFingerprintSha256,
				previousFingerprintSha256: null,
				addedOptionalCapabilityIds: [...manifest.optionalCapabilityIds],
				removedOptionalCapabilityIds: [],
				mandatoryControlsPreserved: true,
				configReadBackVerified: true,
			},
		};
	}

	public transitionTo(
		next: P07FrozenProfileManifest,
		authorization: P07ManifestTransitionAuthorization,
	): P07ManifestMutationResult {
		const current = this.assertReadableState();
		if (current.reasons.length > 0) return { applied: false, reasons: current.reasons, state: null };
		if (!current.state) {
			return { applied: false, reasons: ["no active manifest installed in arm"], state: null };
		}
		const validation = validateP07ManifestTransition(current.state.active, next, authorization);
		if (!validation.allowed) {
			return { applied: false, reasons: validation.reasons, state: current.state };
		}
		const now = this.nowFn();
		const authRef = authorization.authorizationRef.trim();
		const nextState: P07ArmManifestState = {
			...current.state,
			revision: current.state.revision + 1,
			updatedAt: now,
			active: next,
			previous: current.state.active,
			history: [
				...current.state.history,
				{
					action: "transition",
					recordedAt: now,
					authorizationRef: authRef,
					fromFingerprintSha256: current.state.active.manifestFingerprintSha256,
					toFingerprintSha256: next.manifestFingerprintSha256,
					addedOptionalCapabilityIds: validation.addedOptionalCapabilityIds,
					removedOptionalCapabilityIds: validation.removedOptionalCapabilityIds,
				},
			],
		};
		const readBackOk = this.writeState(nextState);
		if (!readBackOk) return { applied: false, reasons: ["config read-back verification failed"], state: current.state };
		return {
			applied: true,
			reasons: [],
			state: nextState,
			evidence: {
				schemaVersion: 1,
				armId: this.armId,
				action: "transition",
				recordedAt: now,
				authorizationRef: authRef,
				fromFingerprintSha256: current.state.active.manifestFingerprintSha256,
				afterFingerprintSha256: next.manifestFingerprintSha256,
				previousFingerprintSha256: current.state.active.manifestFingerprintSha256,
				addedOptionalCapabilityIds: validation.addedOptionalCapabilityIds,
				removedOptionalCapabilityIds: validation.removedOptionalCapabilityIds,
				mandatoryControlsPreserved: true,
				configReadBackVerified: true,
			},
		};
	}

	public restorePrevious(authorization: { authorizationRef: string }): P07ManifestMutationResult {
		const current = this.assertReadableState();
		if (current.reasons.length > 0) return { applied: false, reasons: current.reasons, state: null };
		const active = current.state;
		if (!active) {
			return { applied: false, reasons: ["no active manifest installed in arm"], state: null };
		}
		const authRef = authorization.authorizationRef.trim();
		if (!authRef) {
			return { applied: false, reasons: ["authorizationRef is required for restoration"], state: active };
		}
		const previous = active.previous;
		if (!previous) {
			return { applied: false, reasons: ["no previous manifest available to restore"], state: active };
		}
		const previousIntegrity = verifyP07FrozenProfileManifestIntegrity(previous);
		const currentIntegrity = verifyP07FrozenProfileManifestIntegrity(active.active);
		const reasons = [
			...previousIntegrity.reasons.map((r) => `previous: ${r}`),
			...currentIntegrity.reasons.map((r) => `active: ${r}`),
		];
		const mandatoryPreserved =
			JSON.stringify([...previous.mandatoryControls].sort()) ===
				JSON.stringify([...active.active.mandatoryControls].sort()) &&
			JSON.stringify([...previous.mandatoryCapabilityIds].sort()) ===
				JSON.stringify([...active.active.mandatoryCapabilityIds].sort());
		if (!mandatoryPreserved) reasons.push("cannot restore manifest with different mandatory controls/capabilities");
		if (reasons.length > 0) return { applied: false, reasons, state: active };
		const now = this.nowFn();
		const restoredAdded = previous.optionalCapabilityIds.filter(
			(id) => !active.active.optionalCapabilityIds.includes(id),
		);
		const restoredRemoved = active.active.optionalCapabilityIds.filter(
			(id) => !previous.optionalCapabilityIds.includes(id),
		);
		const nextState: P07ArmManifestState = {
			...active,
			revision: active.revision + 1,
			updatedAt: now,
			active: previous,
			previous: active.active,
			history: [
				...active.history,
				{
					action: "restore_previous",
					recordedAt: now,
					authorizationRef: authRef,
					fromFingerprintSha256: active.active.manifestFingerprintSha256,
					toFingerprintSha256: previous.manifestFingerprintSha256,
					addedOptionalCapabilityIds: restoredAdded,
					removedOptionalCapabilityIds: restoredRemoved,
				},
			],
		};
		const readBackOk = this.writeState(nextState);
		if (!readBackOk) return { applied: false, reasons: ["config read-back verification failed"], state: active };
		return {
			applied: true,
			reasons: [],
			state: nextState,
			evidence: {
				schemaVersion: 1,
				armId: this.armId,
				action: "restore_previous",
				recordedAt: now,
				authorizationRef: authRef,
				fromFingerprintSha256: active.active.manifestFingerprintSha256,
				afterFingerprintSha256: previous.manifestFingerprintSha256,
				previousFingerprintSha256: active.active.manifestFingerprintSha256,
				addedOptionalCapabilityIds: restoredAdded,
				removedOptionalCapabilityIds: restoredRemoved,
				mandatoryControlsPreserved: true,
				configReadBackVerified: true,
			},
		};
	}
}
