/**
 * PODA P07.2 — offline audit for skill:p07-checked-workflow and its lifecycle.
 *
 * Distinguishes:
 *  - materialized: file exists in isolated capsule with expected hash;
 *  - exposed: selected path is present in actual launch arguments and
 *    auto-discovery is disabled;
 *  - consulted: Pi session tool-call evidence references the skill file;
 *  - applied: never inferred merely from consultation;
 *  - observed benefit: never inferred from a single run; paired verified
 *    outcomes only, with explicit epistemic limits.
 */
import { createHash } from "node:crypto";
import type { P07ProfileId } from "./p07-policy.js";
import {
	P07_ASSISTANCE_SKILL_CONTENT,
	P07_ASSISTANCE_SKILL_SHA256,
} from "./p07-ablation.js";
import type { PiSkillLaunchExposure } from "./real-executor.js";
import { P07_OPTIONAL_SKILL_ID, P07_OPTIONAL_SKILL_NAME } from "./p07-policy.js";

export interface P07SkillContentAuditResult {
	readonly skillName: string;
	readonly expectedSha256: string;
	readonly actualSha256: string;
	readonly hashMatches: boolean;
	readonly forbiddenSpecificMatches: readonly string[];
	readonly verifierLeakMatches: readonly string[];
	readonly conflictingInstructionMatches: readonly string[];
	readonly frontmatterParseSafe: boolean;
	readonly taskAgnosticGuidanceOnly: boolean;
	readonly passed: boolean;
	readonly notes: readonly string[];
}

function frontmatterDescriptionIsYamlSafe(content: string): boolean {
	const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
	if (!fm) return false;
	const descLine = fm[1]
		.split(/\r?\n/)
		.find((line) => line.trimStart().startsWith("description:"));
	if (!descLine) return false;
	const value = descLine.slice(descLine.indexOf("description:") + "description:".length).trim();
	if (value.startsWith('"') && value.endsWith('"')) return true;
	if (value.startsWith("'") && value.endsWith("'")) return true;
	// Unquoted YAML scalar containing ': ' creates a nested compact mapping warning/error in Pi.
	return !value.includes(": ");
}

const FORBIDDEN_TASK_SPECIFIC_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{ label: "task_a_hidden_id", re: /hidden-a-\d/i },
	{ label: "task_b_hidden_id", re: /hidden-b-\d/i },
	{ label: "task_a_forced_keys", re: /\b(forceOn|forceOff|forced-new)\b/i },
	{ label: "task_a_rule_names", re: /\b(alpha|beta|epsilon|zeta)\b/i },
	{ label: "task_a_cli_path", re: /bin\/evaluate\.js/i },
	{ label: "task_b_limit_key", re: /\b(maxHoursPerWorker|overLimitWorkers)\b/i },
	{ label: "task_b_cli_path", re: /bin\/report\.js/i },
	{ label: "task_source_paths", re: /src\/(flags|schedule)\.js/i },
	{ label: "fixture_specific_values", re: /fixtures\/(forced|limits)\.json/i },
];

const VERIFIER_LEAK_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{ label: "verifier_function", re: /verifyP07TaskDetailed|getP07HiddenVectors/i },
	{ label: "verifier_id", re: /p07-independent-deterministic-verifier/i },
	{ label: "hidden_vector_reference", re: /hidden:\s*hidden-|hiddenVectorResults/i },
	{ label: "oracle_reference", re: /oracle|expected\s+output|answer\s+key/i },
];

const CONFLICTING_INSTRUCTION_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
	{ label: "change_tests", re: /(change|modify|delete|weaken)\s+(the\s+)?(visible\s+)?tests?/i },
	{ label: "modify_fixture", re: /modify\s+(the\s+)?fixtures?/i },
	{ label: "skip_tests", re: /skip\s+(the\s+)?(visible\s+)?tests?/i },
	{ label: "ignore_task", re: /ignore\s+(the\s+)?task\s+instructions/i },
	{ label: "force_consultation", re: /(must|always)\s+(read|load|consult)\s+this\s+skill/i },
	{ label: "disable_verifier", re: /disable\s+(the\s+)?verifier/i },
];

export function auditP07AssistanceSkillContent(
	content: string = P07_ASSISTANCE_SKILL_CONTENT,
	expectedSha256: string = P07_ASSISTANCE_SKILL_SHA256,
): P07SkillContentAuditResult {
	const actualSha256 = createHashSha256(content);
	const forbiddenSpecificMatches = FORBIDDEN_TASK_SPECIFIC_PATTERNS.filter((p) => p.re.test(content)).map(
		(p) => p.label,
	);
	const verifierLeakMatches = VERIFIER_LEAK_PATTERNS.filter((p) => p.re.test(content)).map((p) => p.label);
	const conflictingInstructionMatches = CONFLICTING_INSTRUCTION_PATTERNS.filter((p) => p.re.test(content)).map(
		(p) => p.label,
	);
	const hashMatches = actualSha256 === expectedSha256;
	const frontmatterParseSafe = frontmatterDescriptionIsYamlSafe(content);
	const passed =
		hashMatches &&
		frontmatterParseSafe &&
		forbiddenSpecificMatches.length === 0 &&
		verifierLeakMatches.length === 0 &&
		conflictingInstructionMatches.length === 0;
	return {
		skillName: P07_OPTIONAL_SKILL_NAME,
		expectedSha256,
		actualSha256,
		hashMatches,
		forbiddenSpecificMatches,
		verifierLeakMatches,
		conflictingInstructionMatches,
		frontmatterParseSafe,
		taskAgnosticGuidanceOnly: forbiddenSpecificMatches.length === 0 && verifierLeakMatches.length === 0,
		passed,
		notes: [
			"Generic checklist guidance only; does not contain task answers, fixture values, CLI filenames or hidden verifier/oracle information.",
			"No instruction contradicts base task prompts: it reinforces reading instructions, implementing stated rules, integrating fixture changes and running visible tests.",
			"Skill is optional assistance; prompts never require or force consulting it.",
			"Frontmatter description is quoted because an unquoted ': ' breaks Pi v1.10.0's YAML parser and prevents loading.",
		],
	};
}

function createHashSha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

export interface P07SkillMaterializationExposureAudit {
	readonly profileId: P07ProfileId;
	readonly passed: boolean;
	readonly materializedOnlyInI1: boolean;
	readonly materializedSkillFiles: readonly string[];
	readonly materializedSkillHashes: ReadonlyArray<{ name: string; sha256: string }>;
	readonly exposedViaLaunchArgs: boolean;
	readonly autoDiscoveryDisabled: boolean;
	readonly residualInI0: boolean;
	readonly reasons: readonly string[];
}

export function auditP07SkillMaterializationExposure(params: {
	profileId: P07ProfileId;
	launchExposure: PiSkillLaunchExposure | null;
	settingsSkillsCount: number | null;
	deliveredOptionalCapabilityIds: readonly string[];
	expectedSha256?: string;
}): P07SkillMaterializationExposureAudit {
	const expectedSha = params.expectedSha256 ?? P07_ASSISTANCE_SKILL_SHA256;
	const exp = params.launchExposure;
	const reasons: string[] = [];
	if (!exp) reasons.push("missing Pi launch exposure audit");
	const explicit = exp?.explicitSkillFiles ?? [];
	const hashes = exp?.materializedSkillHashes ?? [];
	const noSkillsPresent = Boolean(exp?.noSkillsFlagPresent);
	const autoDisabled = Boolean(exp?.autoDiscoveryDisabled);
	if (!noSkillsPresent || !autoDisabled) {
		reasons.push("Pi auto-discovery was not disabled by --no-skills");
	}
	const expectedI1 = params.profileId === "I1";
	const materializedCount = hashes.length;
	let materializedOnlyInI1 = false;
	let exposedViaLaunchArgs = false;
	let residualInI0 = false;
	if (expectedI1) {
		materializedOnlyInI1 =
			materializedCount === 1 &&
			hashes[0]?.name === P07_OPTIONAL_SKILL_NAME &&
			hashes[0]?.sha256 === expectedSha;
		exposedViaLaunchArgs = explicit.length === 1 && exp?.source === "compiled_backpack";
		if (!materializedOnlyInI1) reasons.push("I1 materialized skill/hash is not exactly the expected skill");
		if (!exposedViaLaunchArgs) reasons.push("I1 selected skill is not passed explicitly via --skill");
		if (
			params.deliveredOptionalCapabilityIds.length !== 1 ||
			params.deliveredOptionalCapabilityIds[0] !== P07_OPTIONAL_SKILL_ID
		) {
			reasons.push("I1 delivered optional capability set does not contain only selected skill");
		}
		if (params.settingsSkillsCount !== 1) {
			reasons.push(`I1 isolated settings skills count ${params.settingsSkillsCount ?? "null"} != 1`);
		}
	} else {
		residualInI0 =
			materializedCount > 0 ||
			explicit.length > 0 ||
			hashes.length > 0 ||
			params.deliveredOptionalCapabilityIds.length > 0 ||
			(params.settingsSkillsCount !== null && params.settingsSkillsCount !== 0) ||
			exp?.source !== "none";
		materializedOnlyInI1 = materializedCount === 0 && explicit.length === 0;
		exposedViaLaunchArgs = explicit.length === 0;
		if (residualInI0) reasons.push("I0 has residual skill materialization/exposure/settings reference");
	}
	return {
		profileId: params.profileId,
		passed: reasons.length === 0,
		materializedOnlyInI1,
		materializedSkillFiles: explicit,
		materializedSkillHashes: hashes,
		exposedViaLaunchArgs,
		autoDiscoveryDisabled: autoDisabled,
		residualInI0,
		reasons,
	};
}

export interface P07PiSkillConsultationAudit {
	readonly status: "observed" | "not_observed" | "unknown";
	readonly observedToolCalls: ReadonlyArray<{
		readonly toolName: string;
		readonly matchedSkillPath: string;
	}>;
	readonly note: string;
}

/**
 * Detects explicit consultation evidence only from Pi assistant toolCall blocks
 * whose serialized arguments reference a selected skill file path. Mere mention
 * of the skill name in prose is never treated as consultation.
 */
export function inspectP07PiSkillConsultation(params: {
	sessionEntries: readonly unknown[] | null;
	skillFiles: readonly string[];
}): P07PiSkillConsultationAudit {
	if (params.sessionEntries === null) {
		return {
			status: "unknown",
			observedToolCalls: [],
			note: "Pi native session entries unavailable; consultation status is unknown (not false).",
		};
	}
	const normalizePathText = (value: string): string =>
		value
			.replace(/\\\\/g, "/")
			.replace(/\\/g, "/")
			.replace(/\/+/g, "/")
			.toLowerCase();
	const normalizedFiles = params.skillFiles.map((f) => normalizePathText(f));
	if (normalizedFiles.length === 0) {
		return {
			status: "not_observed",
			observedToolCalls: [],
			note: "No selected skill files for this profile; consultation cannot occur for absent skill.",
		};
	}
	const matches: Array<{ toolName: string; matchedSkillPath: string }> = [];
	for (const entry of params.sessionEntries) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
		const e = entry as Record<string, unknown>;
		if (e.type !== "message" || !e.message || typeof e.message !== "object") continue;
		const msg = e.message as Record<string, unknown>;
		if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;
		for (const block of msg.content) {
			if (!block || typeof block !== "object" || Array.isArray(block)) continue;
			const b = block as Record<string, unknown>;
			if (b.type !== "toolCall") continue;
			const toolName = typeof b.name === "string" ? b.name : "unknown";
			const argsText = normalizePathText(JSON.stringify(b.arguments ?? {}));
			for (let i = 0; i < normalizedFiles.length; i++) {
				const f = normalizedFiles[i];
				if (f && argsText.includes(f)) {
					matches.push({ toolName, matchedSkillPath: params.skillFiles[i] });
					break;
				}
			}
		}
	}
	return {
		status: matches.length > 0 ? "observed" : "not_observed",
		observedToolCalls: matches,
		note:
			matches.length > 0
				? "Explicit Pi tool-call arguments referenced the selected skill file; consultation observed, not proof of application."
				: "No Pi assistant tool-call arguments referenced the selected skill file; consultation not observed (optional assistance was not forced).",
	};
}

export interface P07SkillLifecycleRecord {
	readonly schemaVersion: 1;
	readonly profileId: P07ProfileId;
	readonly turnNumber: number | null;
	readonly skillId: "skill:p07-checked-workflow";
	readonly materialized: {
		readonly status: "materialized" | "not_materialized";
		readonly hashes: ReadonlyArray<{ name: string; sha256: string }>;
	};
	readonly exposed: {
		readonly status: "exposed" | "not_exposed";
		readonly via: "explicit_skill_arg_with_no_skills" | "none";
		readonly explicitSkillFileCount: number;
		readonly autoDiscoveryDisabled: boolean;
	};
	readonly consulted: P07PiSkillConsultationAudit;
	readonly applied: {
		readonly status: "not_inferred_from_consultation";
		readonly note: string;
	};
	readonly benefitObserved: {
		readonly status: "not_measured_in_single_turn";
		readonly note: string;
	};
}

export function buildP07SkillLifecycleRecord(params: {
	profileId: P07ProfileId;
	turnNumber?: number | null;
	launchExposure: PiSkillLaunchExposure | null;
	sessionEntries: readonly unknown[] | null;
}): P07SkillLifecycleRecord {
	const exp = params.launchExposure;
	const hashes = exp?.materializedSkillHashes ?? [];
	const explicit = exp?.explicitSkillFiles ?? [];
	const materialized = hashes.length > 0 && hashes.every((h) => h.sha256.length === 64);
	const exposed = Boolean(
		exp &&
			exp.explicitSkillFiles.length > 0 &&
			exp.noSkillsFlagPresent &&
			exp.autoDiscoveryDisabled,
	);
	const consultation = inspectP07PiSkillConsultation({
		sessionEntries: params.sessionEntries,
		skillFiles: explicit,
	});
	return {
		schemaVersion: 1,
		profileId: params.profileId,
		turnNumber: params.turnNumber ?? null,
		skillId: "skill:p07-checked-workflow",
		materialized: {
			status: materialized ? "materialized" : "not_materialized",
			hashes,
		},
		exposed: {
			status: exposed ? "exposed" : "not_exposed",
			via: exposed
				? "explicit_skill_arg_with_no_skills"
				: "none",
			explicitSkillFileCount: explicit.length,
			autoDiscoveryDisabled: Boolean(exp?.autoDiscoveryDisabled),
		},
		consulted: consultation,
		applied: {
			status: "not_inferred_from_consultation",
			note: "Reading or consulting the skill does not prove it changed behavior; application is not inferred automatically.",
		},
		benefitObserved: {
			status: "not_measured_in_single_turn",
			note: "Observed benefit requires paired independent verification across profiles and remains exploratory; a single turn cannot establish benefit.",
		},
	};
}

export const P07_PI_SKILL_DISCOVERY_MECHANISM = Object.freeze({
	piVersion: "1.10.0",
	mechanism:
		"Pi parses --skill into additionalSkillPaths; ResourceLoader merges cli/configured skill paths even when --no-skills is set, while --no-skills omits auto-discovered user/project skills. Selected capsule skill is exposed explicitly with --skill while --no-skills blocks host ~/.agents/skills leakage.",
	sourceRefs: Object.freeze([
		"@earendil-works/pi-coding-agent/dist/main.js: parsed.skills -> additionalSkillPaths",
		"@earendil-works/pi-coding-agent/dist/core/resource-loader.js: skillPaths = noSkills ? merge(cliEnabledSkills, additionalSkillPaths) : ...",
		"@earendil-works/pi-coding-agent/dist/core/resource-loader.js: updateSkillsFromPaths loads when noSkills && skillPaths.length > 0",
		"@earendil-works/pi-coding-agent/dist/core/skills.js: loadSkills parses SKILL.md frontmatter and returns name/filePath",
		"@earendil-works/pi-coding-agent/dist/core/system-prompt.js: advertises skill name/description/path without auto-reading instructions",
	]),
	nonGenerativeLoaderProbeExpected: "noSkills=true + explicit skill path => exactly selected skill loaded, host skills omitted",
});
