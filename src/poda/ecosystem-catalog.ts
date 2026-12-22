/**
 * PODA P03.0 — Passive External Ecosystem Capability Catalog
 *
 * Indexes the full installed ecosystem on the host and inside a project into an
 * external passive catalog WITHOUT loading it into model context, WITHOUT
 * executing or installing any discovered item, and WITHOUT ever indexing
 * credentials or secrets.
 *
 * Covers all 7 capability domains:
 *  1. `cli_model_profile`   — CLIs, models, and reasoning effort configurations
 *  2. `mcp_server`          — Declared MCP servers (credentials/env values stripped)
 *  3. `direct_tool`         — Deterministic non-LLM local tools & resolvers
 *  4. `skill`               — `SKILL.md` skills across project and harness roots
 *  5. `instruction`         — `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` and equivalents
 *  6. `memory`              — Persistent memory capabilities (e.g. Engram RO / coordinated write)
 *  7. `methodology`         — SDD, ODD, RDD, direct-minimal (extensible contracts)
 *  8. `auditor_or_strategy` — Independent verifiers, cross-auditors, optional orchestrators
 *
 * Reuses existing IDU-PI parsers/validators (`parseCodexMcpEntries`, `assertValidSecretRefs`,
 * `writeJsonAtomic`, `readJsonAtomicWithIntegrity`) without duplicating infrastructure.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import {
	assertValidSecretRefs,
	type CapabilityCatalogSnapshot,
	type OperationIntent,
	type PermissionProfile,
	type TrustState,
} from "../capability-catalog.js";
import type {
	BillingKind,
	DataClass,
	EgressKind,
	RetentionPolicy,
	TaskClass,
	TrainingPolicy,
} from "../routing-advisor.js";
import { parseCodexMcpEntries } from "../worker-capsule.js";
import { readPackageVersion } from "../version.js";
import { readJsonAtomicWithIntegrity, writeJsonAtomic } from "./stores.js";

export type EcosystemCapabilityDomain =
	| "cli_model_profile"
	| "mcp_server"
	| "direct_tool"
	| "skill"
	| "instruction"
	| "memory"
	| "methodology"
	| "auditor_or_strategy";

/**
 * Obligatoriness classification:
 * - `mandatory`: security/project invariant; NEVER pruned.
 * - `conditional`: included when matching tool/domain/project requires it.
 * - `optional`: included only when utility outweighs cost and budget allows.
 * - `unknown`: obligatoriness could not be proven; MUST NOT be auto-pruned!
 */
export type CapabilityObligatoriness = "mandatory" | "conditional" | "optional" | "unknown";

export interface EcosystemCapabilityCost {
	promptChars: number | null;
	/** Explicit token estimate only when computed; `null` = unknown, NEVER 0. */
	estimatedPromptTokens: number | null;
	tokenEstimator: string | null;
	startupLatencyMs: number | null;
	invokesModelInference: boolean;
	billingKind: BillingKind;
}

export interface EcosystemCapabilityPrivacy {
	maxAllowedDataClass: DataClass;
	egress: EgressKind;
	training: TrainingPolicy;
	retention: RetentionPolicy;
	policyVerified: boolean;
	/** Hard guarantee: credential values are never stored inside catalog entries. */
	credentialsExcluded: true;
}

export interface EcosystemCapabilityEntry {
	id: string;
	domain: EcosystemCapabilityDomain;
	name: string;
	projectScopes: string[];
	applicableHarnesses: string[];
	provenance: {
		sourceKind:
			| "project_file"
			| "user_harness_config"
			| "idu_pi_catalog_snapshot"
			| "builtin_contract"
			| "operator_declared";
		sourcePathOrUri: string;
		discoveredAt: string;
		contentSha256: string | null;
	};
	version: string | null;
	utility: {
		description: string;
		taskClasses: TaskClass[];
		triggerKeywords: string[];
		fileExtensions: string[];
	};
	cost: EcosystemCapabilityCost;
	permissions: PermissionProfile;
	intent: OperationIntent;
	privacy: EcosystemCapabilityPrivacy;
	trustState: TrustState;
	dependencies: {
		requires: string[];
		conflictsWith: string[];
		replaces?: string[];
	};
	obligatoriness: CapabilityObligatoriness;
	/** True for capabilities that workers (`IDU_WORKER=true`) must never receive (e.g. `idu-pi`, `engram-write`). */
	deniedForWorkers: boolean;
	/** Symbolic env var / secret reference names ONLY (never plaintext values). */
	secretRefs: string[];
	/** Optional structured metadata for domain-specific planners (e.g. model/effort or methodology ID). */
	metadata?: Record<string, unknown>;
}

export interface EcosystemCatalogSnapshot {
	schemaVersion: 1;
	generatedAt: string;
	projectId: string;
	workspacePath: string;
	catalogHashSha256: string;
	/** Hard invariants enforced by the indexer. */
	guarantees: {
		passiveOnly: true;
		autoExecuteDiscovered: false;
		autoInstallDiscovered: false;
		credentialsIndexed: false;
		unknownObligatorinessAutoPruned: false;
	};
	entries: EcosystemCapabilityEntry[];
	skippedCredentialPaths: string[];
	warnings: string[];
}

export interface DiscoverEcosystemCatalogOptions {
	projectId: string;
	workspacePath: string;
	homeDir?: string;
	iduHome?: string;
	/** Optional existing Phase 3A passive `CapabilityCatalogSnapshot` to import without duplication. */
	existingCapabilityCatalog?: CapabilityCatalogSnapshot | null;
	/** Optional additional entries registered by callers or tests (never auto-executed). */
	additionalEntries?: EcosystemCapabilityEntry[];
	/** Optional clock override for deterministic tests. */
	nowFn?: () => string;
}

const SENSITIVE_FILENAME_RE =
	/(?:^|\.)(?:env|auth\.json|credentials\.json|secrets?\.json|pem|key|p12|pfx|keystore|netrc|npmrc|pypirc|token)$/i;
const DENIED_WORKER_MCP_RE = /^(?:idu[-_]pi(?:[-_]mcp(?:[-_]server)?)?)$/i;
const INSTRUCTION_FILENAMES = [
	"AGENTS.md",
	"CLAUDE.md",
	"GEMINI.md",
	"CODEX.md",
	"COPILOT-INSTRUCTIONS.md",
	".cursorrules",
];
const MAX_READ_BYTES = 512 * 1024;

function sha256Text(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function estimateTokensChar4(chars: number): number {
	return Math.max(1, Math.ceil(chars / 4));
}

function isSensitiveCredentialPath(filePath: string): boolean {
	const name = basename(filePath).toLowerCase();
	if (SENSITIVE_FILENAME_RE.test(name)) return true;
	if (name.startsWith(".env")) return true;
	if (name.includes("auth") && extname(name) === ".json") return true;
	if (name.includes("secret") || name.includes("credential")) return true;
	return false;
}

function safeReadTextIfNonSecret(
	filePath: string,
	skippedCredentialPaths: string[],
): string | null {
	if (isSensitiveCredentialPath(filePath)) {
		skippedCredentialPaths.push(filePath);
		return null;
	}
	if (!existsSync(filePath)) return null;
	try {
		const st = statSync(filePath);
		if (!st.isFile() || st.size > MAX_READ_BYTES) return null;
		return readFileSync(filePath, "utf8");
	} catch {
		return null;
	}
}

function stripJsonc(input: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		const next = input[i + 1];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < input.length && input[i] !== "\n") i++;
			if (i < input.length) out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
			i += 1;
			continue;
		}
		out += ch;
	}
	return out.replace(/,\s*([}\]])/g, "$1");
}

function parseSkillFrontmatter(text: string): { name: string | null; description: string | null } {
	const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
	if (!m) return { name: null, description: null };
	const block = m[1];
	const nameMatch = /^\s*name\s*:\s*["']?([^"'\r\n]+)["']?/m.exec(block);
	const descMatch = /^\s*description\s*:\s*["']?([^"'\r\n]+)["']?/m.exec(block);
	return {
		name: nameMatch ? nameMatch[1].trim() : null,
		description: descMatch ? descMatch[1].trim() : null,
	};
}

function extractKeywordsFromText(name: string, description: string): string[] {
	const tokens = `${name} ${description}`
		.toLowerCase()
		.replace(/[^a-z0-9_/-]+/g, " ")
		.split(/\s+/)
		.filter((w) => w.length >= 3 && w.length <= 32);
	return [...new Set(tokens)].slice(0, 16);
}

/**
 * Classifies an instruction block's obligatoriness conservatively:
 * - Only explicitly recognized security/governance blocks are `mandatory`.
 * - Only explicitly recognized tool-bound blocks (e.g. `codegraph-guidance`, `engram-protocol`)
 *   are `conditional` (bound via `dependencies.requires`).
 * - Only explicitly recognized chat persona blocks are `optional`.
 * - ANY unrecognized/unmarked instruction block stays `"unknown"` so it is NEVER auto-pruned!
 */
function classifyInstructionBlock(
	blockTag: string | null,
	content: string,
): {
	obligatoriness: CapabilityObligatoriness;
	requires: string[];
	taskClasses: TaskClass[];
} {
	const tag = (blockTag ?? "").toLowerCase();
	if (tag.includes("security") || tag.includes("mandatory")) {
		return { obligatoriness: "mandatory", requires: [], taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"] };
	}
	if (tag.includes("codegraph")) {
		return {
			obligatoriness: "conditional",
			requires: ["mcp:codegraph"],
			taskClasses: ["lookup", "multi_module", "large_impl", "architecture"],
		};
	}
	if (tag.includes("engram")) {
		return {
			obligatoriness: "conditional",
			requires: ["memory:engram-readonly"],
			taskClasses: ["lookup", "architecture", "small_edit", "multi_module"],
		};
	}
	if (tag.includes("persona")) {
		return {
			obligatoriness: "optional",
			requires: [],
			taskClasses: ["lookup"],
		};
	}
	if (tag.includes("sdd") || tag.includes("odd")) {
		return {
			obligatoriness: "conditional",
			requires: [tag.includes("sdd") ? "methodology:sdd" : "methodology:odd"],
			taskClasses: ["multi_module", "large_impl", "architecture"],
		};
	}
	// If content explicitly declares mandatory/security rules without a recognized tag, still keep `unknown`
	// (never auto-pruned!) rather than guessing `optional`.
	void content;
	return {
		obligatoriness: "unknown",
		requires: [],
		taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
	};
}

function segmentInstructionDocument(
	filePath: string,
	content: string,
	projectScopes: string[],
	now: string,
	sourceKind: "project_file" | "user_harness_config",
): EcosystemCapabilityEntry[] {
	const markerRe = /<!--\s*([a-z0-9_:-]+)\s*-->([\s\S]*?)<!--\s*\/\1\s*-->/gi;
	const entries: EcosystemCapabilityEntry[] = [];
	let matchedAny = false;
	let lastIdx = 0;
	let unmarkedChars = 0;
	let unmarkedText = "";

	for (const match of content.matchAll(markerRe)) {
		matchedAny = true;
		const start = match.index ?? 0;
		if (start > lastIdx) {
			const gap = content.slice(lastIdx, start).trim();
			if (gap.length > 0) {
				unmarkedChars += gap.length;
				unmarkedText += `\n${gap}`;
			}
		}
		lastIdx = start + match[0].length;
		const tag = match[1].trim();
		const body = match[0];
		const cls = classifyInstructionBlock(tag, body);
		entries.push({
			id: `instruction:${basename(filePath).toLowerCase()}:${tag.toLowerCase()}`,
			domain: "instruction",
			name: `${basename(filePath)} [${tag}]`,
			projectScopes,
			applicableHarnesses: ["*"],
			provenance: {
				sourceKind,
				sourcePathOrUri: filePath,
				discoveredAt: now,
				contentSha256: sha256Text(body),
			},
			version: null,
			utility: {
				description: `Segmented instruction block "${tag}" from ${basename(filePath)}.`,
				taskClasses: cls.taskClasses,
				triggerKeywords: extractKeywordsFromText(tag, basename(filePath)),
				fileExtensions: [],
			},
			cost: {
				promptChars: body.length,
				estimatedPromptTokens: estimateTokensChar4(body.length),
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: null,
				invokesModelInference: false,
				billingKind: "none",
			},
			permissions: { filesystem: "none", network: "none", subprocess: false },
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
			dependencies: {
				requires: cls.requires,
				conflictsWith: [],
			},
			obligatoriness: cls.obligatoriness,
			deniedForWorkers: tag.toLowerCase().includes("idu-pi:fleet"),
			secretRefs: [],
			metadata: { blockTag: tag, fileName: basename(filePath) },
		});
	}

	if (matchedAny && lastIdx < content.length) {
		const tail = content.slice(lastIdx).trim();
		if (tail.length > 0) {
			unmarkedChars += tail.length;
			unmarkedText += `\n${tail}`;
		}
	}

	if (!matchedAny) {
		// Unmarked instruction document -> obligatoriness MUST stay `"unknown"` (NEVER auto-pruned!).
		entries.push({
			id: `instruction:${sourceKind}:${basename(filePath).toLowerCase()}`,
			domain: "instruction",
			name: basename(filePath),
			projectScopes,
			applicableHarnesses: ["*"],
			provenance: {
				sourceKind,
				sourcePathOrUri: filePath,
				discoveredAt: now,
				contentSha256: sha256Text(content),
			},
			version: null,
			utility: {
				description: `Unsegmented instruction file ${basename(filePath)} (obligatoriness unknown; must not be auto-pruned).`,
				taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
				triggerKeywords: [basename(filePath).toLowerCase()],
				fileExtensions: [],
			},
			cost: {
				promptChars: content.length,
				estimatedPromptTokens: estimateTokensChar4(content.length),
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: null,
				invokesModelInference: false,
				billingKind: "none",
			},
			permissions: { filesystem: "none", network: "none", subprocess: false },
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
			obligatoriness: "unknown",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { fileName: basename(filePath), unsegmented: true },
		});
	} else if (unmarkedChars > 0) {
		entries.push({
			id: `instruction:${sourceKind}:${basename(filePath).toLowerCase()}:unmarked`,
			domain: "instruction",
			name: `${basename(filePath)} [unmarked]`,
			projectScopes,
			applicableHarnesses: ["*"],
			provenance: {
				sourceKind,
				sourcePathOrUri: filePath,
				discoveredAt: now,
				contentSha256: sha256Text(unmarkedText),
			},
			version: null,
			utility: {
				description: `Unmarked prose sections in ${basename(filePath)} (obligatoriness unknown; must not be auto-pruned).`,
				taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
				triggerKeywords: [basename(filePath).toLowerCase()],
				fileExtensions: [],
			},
			cost: {
				promptChars: unmarkedChars,
				estimatedPromptTokens: estimateTokensChar4(unmarkedChars),
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: null,
				invokesModelInference: false,
				billingKind: "none",
			},
			permissions: { filesystem: "none", network: "none", subprocess: false },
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
			obligatoriness: "unknown",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { fileName: basename(filePath), unmarkedRemainder: true },
		});
	}

	return entries;
}

function discoverSkillsUnderDir(
	skillsRoot: string,
	projectScopes: string[],
	applicableHarnesses: string[],
	sourceKind: "project_file" | "user_harness_config",
	now: string,
	skippedCredentialPaths: string[],
): EcosystemCapabilityEntry[] {
	if (!existsSync(skillsRoot)) return [];
	const out: EcosystemCapabilityEntry[] = [];
	let dirs;
	try {
		dirs = readdirSync(skillsRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const d of dirs) {
		if (!d.isDirectory()) continue;
		const skillFile = join(skillsRoot, d.name, "SKILL.md");
		const content = safeReadTextIfNonSecret(skillFile, skippedCredentialPaths);
		if (!content) continue;
		const fm = parseSkillFrontmatter(content);
		const skillName = fm.name || d.name;
		const desc = fm.description || `Skill "${skillName}"`;
		out.push({
			id: `skill:${skillName.toLowerCase().replace(/[^a-z0-9._-]+/g, "-")}`,
			domain: "skill",
			name: skillName,
			projectScopes,
			applicableHarnesses,
			provenance: {
				sourceKind,
				sourcePathOrUri: skillFile,
				discoveredAt: now,
				contentSha256: sha256Text(content),
			},
			version: null,
			utility: {
				description: desc,
				taskClasses: ["small_edit", "multi_module", "large_impl", "architecture"],
				triggerKeywords: extractKeywordsFromText(skillName, desc),
				fileExtensions: [],
			},
			cost: {
				promptChars: content.length,
				estimatedPromptTokens: estimateTokensChar4(content.length),
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: null,
				invokesModelInference: false,
				billingKind: "none",
			},
			permissions: { filesystem: "read_workspace", network: "none", subprocess: false },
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
		});
	}
	return out;
}

function buildBuiltinExtensibleContracts(now: string): EcosystemCapabilityEntry[] {
	const baseProvenance = {
		sourceKind: "builtin_contract" as const,
		sourcePathOrUri: "poda://builtin-contracts/p03.0",
		discoveredAt: now,
		contentSha256: null,
	};
	const localPrivacy: EcosystemCapabilityPrivacy = {
		maxAllowedDataClass: "D3",
		egress: "local_only",
		training: "deny",
		retention: "zero",
		policyVerified: true,
		credentialsExcluded: true,
	};
	const zeroPromptCost: EcosystemCapabilityCost = {
		promptChars: 0,
		estimatedPromptTokens: null,
		tokenEstimator: null,
		startupLatencyMs: null,
		invokesModelInference: false,
		billingKind: "none",
	};

	return [
		// Methodologies (extensible declarative contracts — none forced universally)
		{
			id: "methodology:direct-minimal",
			domain: "methodology",
			name: "Direct Minimal Execution",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Minimal direct execution for small well-scoped tasks without multi-phase ceremony.",
				taskClasses: ["lookup", "small_edit"],
				triggerKeywords: ["fix", "small", "bug", "test", "status"],
				fileExtensions: [],
			},
			cost: zeroPromptCost,
			permissions: { filesystem: "none", network: "none", subprocess: false },
			intent: "read",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: ["methodology:sdd"] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { methodologyCode: "DIRECT_MINIMAL" },
		},
		{
			id: "methodology:odd",
			domain: "methodology",
			name: "Organic Driven Development (ODD)",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Lightweight iterative task discipline with explicit verification and bounded scope.",
				taskClasses: ["small_edit", "multi_module", "large_impl"],
				triggerKeywords: ["odd", "task", "iterative", "refactor", "verify"],
				fileExtensions: [],
			},
			cost: { ...zeroPromptCost, promptChars: 1200, estimatedPromptTokens: 300, tokenEstimator: "heuristic_char_div_4" },
			permissions: { filesystem: "read_workspace", network: "none", subprocess: false },
			intent: "read",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: ["auditor:independent-verifier"], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { methodologyCode: "ODD" },
		},
		{
			id: "methodology:sdd",
			domain: "methodology",
			name: "Spec-Driven Development (SDD)",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Multi-phase specification, design, tasks, apply, and verify workflow for large architecture changes.",
				taskClasses: ["architecture", "large_impl", "multi_module"],
				triggerKeywords: ["sdd", "spec", "openspec", "architecture", "migration", "proposal"],
				fileExtensions: [],
			},
			cost: { ...zeroPromptCost, promptChars: 3600, estimatedPromptTokens: 900, tokenEstimator: "heuristic_char_div_4" },
			permissions: { filesystem: "write_workspace", network: "none", subprocess: false },
			intent: "write",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: ["auditor:independent-verifier"], conflictsWith: ["methodology:direct-minimal"] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { methodologyCode: "SDD" },
		},
		{
			id: "methodology:rdd",
			domain: "methodology",
			name: "Research-Driven Development (RDD)",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Hypothesis-first experimental evaluation with frozen controls and independent verification.",
				taskClasses: ["lookup", "multi_module", "architecture"],
				triggerKeywords: ["rdd", "benchmark", "ablation", "experiment", "hypothesis", "canary"],
				fileExtensions: [],
			},
			cost: { ...zeroPromptCost, promptChars: 1600, estimatedPromptTokens: 400, tokenEstimator: "heuristic_char_div_4" },
			permissions: { filesystem: "read_workspace", network: "none", subprocess: false },
			intent: "read",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: ["auditor:independent-verifier"], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { methodologyCode: "RDD" },
		},
		// Persistent memory capabilities (optional — never mandatory in worker context)
		{
			id: "memory:engram-readonly",
			domain: "memory",
			name: "Engram Persistent Memory (Read-Only)",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: null,
			utility: {
				description: "Read-only semantic recall from Engram (10 read tools; write tools stripped for workers).",
				taskClasses: ["lookup", "architecture", "multi_module", "large_impl"],
				triggerKeywords: ["remember", "recall", "history", "prior", "engram", "memory", "decision"],
				fileExtensions: [],
			},
			cost: {
				promptChars: 6400,
				estimatedPromptTokens: 1600,
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: 250,
				invokesModelInference: false,
				billingKind: "none",
			},
			permissions: { filesystem: "none", network: "loopback_only", subprocess: true },
			intent: "read",
			privacy: {
				maxAllowedDataClass: "D2",
				egress: "local_only",
				training: "deny",
				retention: "bounded",
				policyVerified: true,
				credentialsExcluded: true,
			},
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
		},
		{
			id: "memory:engram-coordinated-write",
			domain: "memory",
			name: "Engram Coordinated Controller Write",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: null,
			utility: {
				description: "Controller-owned coordinated memory writes after D0-D3 scrubbing (never exposed to workers).",
				taskClasses: ["architecture", "multi_module", "large_impl"],
				triggerKeywords: ["persist", "memory", "summary", "engram"],
				fileExtensions: [],
			},
			cost: zeroPromptCost,
			permissions: { filesystem: "none", network: "loopback_only", subprocess: true },
			intent: "write",
			privacy: {
				maxAllowedDataClass: "D2",
				egress: "local_only",
				training: "deny",
				retention: "bounded",
				policyVerified: true,
				credentialsExcluded: true,
			},
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: true,
			secretRefs: [],
		},
		// Mandatory independent deterministic verifier + optional cross-audit & orchestrator
		{
			id: "auditor:independent-verifier",
			domain: "auditor_or_strategy",
			name: "Independent Deterministic Verifier",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "External deterministic test/diff verifier; mandatory control that cannot be pruned.",
				taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
				triggerKeywords: ["verify", "test", "check"],
				fileExtensions: [],
			},
			cost: zeroPromptCost,
			permissions: { filesystem: "read_workspace", network: "none", subprocess: true },
			intent: "read",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: [] },
			obligatoriness: "mandatory",
			deniedForWorkers: false,
			secretRefs: [],
			metadata: { auditLevel: "deterministic_verifier" },
		},
		{
			id: "auditor:cross-harness-review",
			domain: "auditor_or_strategy",
			name: "Cross-Harness Secondary Auditor",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Optional secondary model audit on an independent harness for high-risk or security changes.",
				taskClasses: ["multi_module", "large_impl", "architecture"],
				triggerKeywords: ["security", "audit", "review", "critical", "tcb"],
				fileExtensions: [],
			},
			cost: {
				promptChars: null,
				estimatedPromptTokens: null,
				tokenEstimator: null,
				startupLatencyMs: null,
				invokesModelInference: true,
				billingKind: "subscription",
			},
			permissions: { filesystem: "read_workspace", network: "remote_declared", subprocess: true },
			intent: "read",
			privacy: {
				maxAllowedDataClass: "D1",
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: false,
				credentialsExcluded: true,
			},
			trustState: "approved",
			dependencies: { requires: ["auditor:independent-verifier"], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: true,
			secretRefs: [],
			metadata: { auditLevel: "cross_harness_audit" },
		},
		{
			id: "strategy:traditional-idu-pi-orchestrator",
			domain: "auditor_or_strategy",
			name: "Traditional IDU-PI Orchestrator (Optional Competitive Reference)",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: readPackageVersion(),
			utility: {
				description: "Optional parent orchestrator with persistent worker sessions and coordinated Engram writes.",
				taskClasses: ["architecture", "large_impl", "multi_module"],
				triggerKeywords: ["orchestrate", "delegate", "parallel", "fleet", "multi-agent"],
				fileExtensions: [],
			},
			cost: {
				promptChars: 9200,
				estimatedPromptTokens: 2300,
				tokenEstimator: "heuristic_char_div_4",
				startupLatencyMs: null,
				invokesModelInference: true,
				billingKind: "subscription",
			},
			permissions: { filesystem: "write_workspace", network: "remote_declared", subprocess: true },
			intent: "write",
			privacy: {
				maxAllowedDataClass: "D2",
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: false,
				credentialsExcluded: true,
			},
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: true,
			secretRefs: [],
			metadata: { orchestrationStrategy: "traditional_idu_pi" },
		},
		// Direct deterministic non-LLM local tool
		{
			id: "tool:local-git-status",
			domain: "direct_tool",
			name: "Local Git Status / Diff Inspector",
			projectScopes: ["*"],
			applicableHarnesses: ["*"],
			provenance: baseProvenance,
			version: "1.0.0",
			utility: {
				description: "Resolves local git status/branch/diff queries deterministically with 0 model inferences.",
				taskClasses: ["lookup"],
				triggerKeywords: ["git", "status", "branch", "diff"],
				fileExtensions: [],
			},
			cost: { ...zeroPromptCost, startupLatencyMs: 40 },
			permissions: { filesystem: "read_workspace", network: "none", subprocess: true },
			intent: "read",
			privacy: localPrivacy,
			trustState: "approved",
			dependencies: { requires: [], conflictsWith: [] },
			obligatoriness: "optional",
			deniedForWorkers: false,
			secretRefs: [],
		},
	];
}

/**
 * Passively discovers and indexes all 7 capability domains from project files,
 * user harness configs, and existing IDU-PI snapshots.
 *
 * Guarantees:
 * - Zero subprocess execution or installation of discovered items.
 * - Zero credential files or secret env values indexed (`skippedCredentialPaths` logged).
 * - Unmarked instruction files receive `obligatoriness: "unknown"` (never auto-pruned).
 */
export function discoverEcosystemCatalog(
	options: DiscoverEcosystemCatalogOptions,
): EcosystemCatalogSnapshot {
	const now = options.nowFn ? options.nowFn() : new Date().toISOString();
	const workspacePath = resolve(options.workspacePath);
	const skippedCredentialPaths: string[] = [];
	const warnings: string[] = [];
	const entryMap = new Map<string, EcosystemCapabilityEntry>();
	const addEntry = (entry: EcosystemCapabilityEntry) => {
		assertValidSecretRefs(entry.secretRefs);
		if (!entryMap.has(entry.id)) {
			entryMap.set(entry.id, entry);
		}
	};

	// 1. Extensible built-in contracts (methodologies, memory, auditors, direct tools)
	for (const e of buildBuiltinExtensibleContracts(now)) {
		addEntry(e);
	}

	// 2. Project instruction files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, etc.)
	for (const fname of INSTRUCTION_FILENAMES) {
		const fp = join(workspacePath, fname);
		const text = safeReadTextIfNonSecret(fp, skippedCredentialPaths);
		if (text) {
			for (const e of segmentInstructionDocument(fp, text, [options.projectId], now, "project_file")) {
				addEntry(e);
			}
		}
	}

	// 3. Project skills (`.agents/skills`, `.pi/skills`, `.codex/skills`, `.claude/skills`)
	for (const rel of [
		join(".agents", "skills"),
		join(".pi", "skills"),
		join(".codex", "skills"),
		join(".claude", "skills"),
	]) {
		for (const e of discoverSkillsUnderDir(
			join(workspacePath, rel),
			[options.projectId],
			["*"],
			"project_file",
			now,
			skippedCredentialPaths,
		)) {
			addEntry(e);
		}
	}

	// 4. User harness configs (read-only, strictly skipping credential files!)
	if (options.homeDir) {
		const homeDir = resolve(options.homeDir);

		// Explicitly check and skip known credential files so audit trail records their exclusion
		for (const credCandidate of [
			join(homeDir, ".codex", "auth.json"),
			join(homeDir, ".local", "share", "opencode", "auth.json"),
			join(workspacePath, ".env"),
		]) {
			if (existsSync(credCandidate)) {
				safeReadTextIfNonSecret(credCandidate, skippedCredentialPaths);
			}
		}

		// User global instruction files (`~/.codex/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`)
		for (const [subPath, harnessTag] of [
			[join(".codex", "AGENTS.md"), "codex"],
			[join(".claude", "CLAUDE.md"), "claude"],
			[join(".gemini", "GEMINI.md"), "gemini"],
		] as const) {
			const fp = join(homeDir, subPath);
			const text = safeReadTextIfNonSecret(fp, skippedCredentialPaths);
			if (text) {
				for (const e of segmentInstructionDocument(fp, text, ["*"], now, "user_harness_config")) {
					addEntry({ ...e, applicableHarnesses: [harnessTag] });
				}
			}
		}

		// User skills (`~/.codex/skills`, `~/.pi/agent/skills`)
		for (const [rel, harnesses] of [
			[join(".codex", "skills"), ["codex"]],
			[join(".pi", "agent", "skills"), ["pi", "gentle-shell"]],
		] as const) {
			for (const e of discoverSkillsUnderDir(
				join(homeDir, rel),
				["*"],
				[...harnesses],
				"user_harness_config",
				now,
				skippedCredentialPaths,
			)) {
				addEntry(e);
			}
		}

		// Codex MCP servers + model/effort profile from `~/.codex/config.toml` (reusing `parseCodexMcpEntries`!)
		const codexCfgPath = join(homeDir, ".codex", "config.toml");
		const codexToml = safeReadTextIfNonSecret(codexCfgPath, skippedCredentialPaths);
		if (codexToml) {
			const modelM = /^\s*model\s*=\s*"([^"]+)"/m.exec(codexToml);
			const effortM = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(codexToml);
			const tierM = /^\s*service_tier\s*=\s*"([^"]+)"/m.exec(codexToml);
			if (modelM) {
				addEntry({
					id: `cli:codex:${modelM[1].toLowerCase()}:${(effortM?.[1] ?? "default").toLowerCase()}`,
					domain: "cli_model_profile",
					name: `Codex (${modelM[1]} / ${effortM?.[1] ?? "default"})`,
					projectScopes: ["*"],
					applicableHarnesses: ["codex"],
					provenance: {
						sourceKind: "user_harness_config",
						sourcePathOrUri: codexCfgPath,
						discoveredAt: now,
						contentSha256: sha256Text(codexToml),
					},
					version: null,
					utility: {
						description: `Codex CLI profile model=${modelM[1]}, effort=${effortM?.[1] ?? "default"}, requestedServiceTier=${tierM?.[1] ?? "default"}.`,
						taskClasses: ["small_edit", "multi_module", "large_impl", "architecture"],
						triggerKeywords: ["codex", modelM[1].toLowerCase()],
						fileExtensions: [],
					},
					cost: {
						promptChars: null,
						estimatedPromptTokens: null,
						tokenEstimator: null,
						startupLatencyMs: null,
						invokesModelInference: true,
						billingKind: "subscription",
					},
					permissions: { filesystem: "write_workspace", network: "remote_declared", subprocess: true },
					intent: "write",
					privacy: {
						maxAllowedDataClass: "D1",
						egress: "remote_endpoint",
						training: "unknown",
						retention: "unknown",
						policyVerified: false,
						credentialsExcluded: true,
					},
					trustState: "approved",
					dependencies: { requires: [], conflictsWith: [] },
					obligatoriness: "optional",
					deniedForWorkers: false,
					secretRefs: [],
					metadata: {
						harness: "codex",
						model: modelM[1],
						effort: effortM?.[1] ?? null,
						requestedServiceTier: tierM?.[1] ?? null,
					},
				});
			}

			const codexMcps = parseCodexMcpEntries(codexToml);
			for (const [name, spec] of Object.entries(codexMcps)) {
				if (spec.disabled) continue;
				const denied = DENIED_WORKER_MCP_RE.test(name);
				const isRemote = Boolean(spec.url);
				addEntry({
					id: `mcp:${name.toLowerCase()}`,
					domain: "mcp_server",
					name,
					projectScopes: ["*"],
					applicableHarnesses: ["codex"],
					provenance: {
						sourceKind: "user_harness_config",
						sourcePathOrUri: codexCfgPath,
						discoveredAt: now,
						contentSha256: sha256Text(JSON.stringify({ name, command: spec.command ?? null, url: spec.url ?? null })),
					},
					version: null,
					utility: {
						description: `Declared Codex MCP server "${name}" (${isRemote ? "remote" : "stdio"}, passive discovery only).`,
						taskClasses: ["lookup", "small_edit", "multi_module", "large_impl", "architecture"],
						triggerKeywords: [name.toLowerCase()],
						fileExtensions: [],
					},
					cost: {
						promptChars: null,
						estimatedPromptTokens: null,
						tokenEstimator: null,
						startupLatencyMs: null,
						invokesModelInference: false,
						billingKind: "none",
					},
					permissions: {
						filesystem: "read_workspace",
						network: isRemote ? "remote_declared" : "loopback_only",
						subprocess: !isRemote,
					},
					intent: "read",
					privacy: {
						maxAllowedDataClass: isRemote ? "D0" : "D2",
						egress: isRemote ? "remote_endpoint" : "local_only",
						training: isRemote ? "unknown" : "deny",
						retention: isRemote ? "unknown" : "bounded",
						policyVerified: false,
						credentialsExcluded: true,
					},
					trustState: denied ? "revoked" : "pending_quarantine",
					dependencies: { requires: [], conflictsWith: [] },
					obligatoriness: "optional",
					deniedForWorkers: denied,
					secretRefs: [],
				});
			}
		}

		// IDU-PI profiles from `<iduHome>/profiles.json` (read-only!)
		const iduHome = options.iduHome ?? join(homeDir, ".idu");
		const profilesPath = join(iduHome, "profiles.json");
		const profilesRaw = safeReadTextIfNonSecret(profilesPath, skippedCredentialPaths);
		if (profilesRaw) {
			try {
				const parsed = JSON.parse(stripJsonc(profilesRaw)) as Record<string, unknown>;
				const profilesObj =
					(parsed.profiles as Record<string, Record<string, unknown>> | undefined) ??
					(parsed as Record<string, Record<string, unknown>>);
				for (const [profileName, p] of Object.entries(profilesObj)) {
					if (!p || typeof p !== "object" || typeof p.harness !== "string") continue;
					const modelStr = typeof p.model === "string" ? p.model : "default";
					const effortStr = typeof p.effort === "string" ? p.effort : null;
					addEntry({
						id: `cli:${String(p.harness).toLowerCase()}:profile:${profileName.toLowerCase()}`,
						domain: "cli_model_profile",
						name: `${profileName} (${p.harness}/${modelStr})`,
						projectScopes: ["*"],
						applicableHarnesses: [String(p.harness).toLowerCase()],
						provenance: {
							sourceKind: "user_harness_config",
							sourcePathOrUri: profilesPath,
							discoveredAt: now,
							contentSha256: sha256Text(JSON.stringify({ harness: p.harness, model: modelStr, effort: effortStr })),
						},
						version: null,
						utility: {
							description: `IDU-PI configured profile "${profileName}" on harness "${p.harness}" model="${modelStr}".`,
							taskClasses: ["small_edit", "multi_module", "large_impl", "architecture"],
							triggerKeywords: [profileName.toLowerCase(), String(p.harness).toLowerCase(), modelStr.toLowerCase()],
							fileExtensions: [],
						},
						cost: {
							promptChars: null,
							estimatedPromptTokens: null,
							tokenEstimator: null,
							startupLatencyMs: null,
							invokesModelInference: true,
							billingKind: "subscription",
						},
						permissions: {
							filesystem: p.permissions === "read-only" ? "read_workspace" : "write_workspace",
							network: "remote_declared",
							subprocess: true,
						},
						intent: p.permissions === "read-only" ? "read" : "write",
						privacy: {
							maxAllowedDataClass: "D1",
							egress: "remote_endpoint",
							training: "unknown",
							retention: "unknown",
							policyVerified: false,
							credentialsExcluded: true,
						},
						trustState: "approved",
						dependencies: { requires: [], conflictsWith: [] },
						obligatoriness: "optional",
						deniedForWorkers: false,
						secretRefs: [],
						metadata: { profileName, harness: p.harness, model: modelStr, effort: effortStr },
					});
				}
			} catch {
				warnings.push(`Could not parse ${profilesPath}; skipped cleanly.`);
			}
		}
	}

	// 5. Import existing Phase 3A passive `CapabilityCatalogSnapshot` without duplicating schemas!
	if (options.existingCapabilityCatalog) {
		for (const cap of options.existingCapabilityCatalog.capabilities) {
			const domain: EcosystemCapabilityDomain =
				cap.kind === "mcp_tool"
					? "mcp_server"
					: cap.kind === "local_cli" || cap.kind === "verified_artifact"
						? "direct_tool"
						: "cli_model_profile";
			addEntry({
				id: `cap:${cap.id}`,
				domain,
				name: cap.name,
				projectScopes: [options.projectId],
				applicableHarnesses: ["*"],
				provenance: {
					sourceKind: "idu_pi_catalog_snapshot",
					sourcePathOrUri: `catalog://${cap.providerId}/${cap.id}`,
					discoveredAt: now,
					contentSha256: cap.definitionHashSha256,
				},
				version: cap.pinnedVersion,
				utility: {
					description: cap.routingHint ?? cap.description,
					taskClasses: ["lookup", "small_edit", "multi_module", "large_impl"],
					triggerKeywords: extractKeywordsFromText(cap.name, cap.routingHint ?? cap.description),
					fileExtensions: [],
				},
				cost: {
					promptChars: cap.schemaMetrics.serializedChars,
					estimatedPromptTokens: cap.schemaMetrics.estimatedTokens,
					tokenEstimator: cap.schemaMetrics.tokenEstimator,
					startupLatencyMs: null,
					invokesModelInference: false,
					billingKind: "none",
				},
				permissions: cap.declaredPermissions,
				intent: cap.intent,
				privacy: {
					maxAllowedDataClass: cap.endpointPolicy.egress === "local_only" ? "D2" : "D0",
					egress: cap.endpointPolicy.egress,
					training: cap.endpointPolicy.training,
					retention: cap.endpointPolicy.retention,
					policyVerified: cap.endpointPolicy.policyVerified,
					credentialsExcluded: true,
				},
				trustState: cap.trustState,
				dependencies: { requires: [], conflictsWith: [] },
				obligatoriness: cap.endpointPolicy.mandatory ? "mandatory" : "optional",
				deniedForWorkers: DENIED_WORKER_MCP_RE.test(cap.providerId) || DENIED_WORKER_MCP_RE.test(cap.name),
				secretRefs: cap.secretRefs,
			});
		}
	}

	// 6. Additional operator/test entries
	if (options.additionalEntries) {
		for (const e of options.additionalEntries) {
			addEntry(e);
		}
	}

	const entries = [...entryMap.values()].sort((a, b) => a.id.localeCompare(b.id));
	const catalogHashSha256 = sha256Text(JSON.stringify(entries));

	return {
		schemaVersion: 1,
		generatedAt: now,
		projectId: options.projectId,
		workspacePath,
		catalogHashSha256,
		guarantees: {
			passiveOnly: true,
			autoExecuteDiscovered: false,
			autoInstallDiscovered: false,
			credentialsIndexed: false,
			unknownObligatorinessAutoPruned: false,
		},
		entries,
		skippedCredentialPaths: [...new Set(skippedCredentialPaths)].sort(),
		warnings,
	};
}

/**
 * Produces a privacy-minimized catalog view safe to hand to an optional external classifier:
 * strips local absolute paths, omits entries carrying private project data beyond `maxDataClass`,
 * and never exposes raw file contents or credentials.
 */
export function buildClassifierSafeCatalogView(
	catalog: EcosystemCatalogSnapshot,
	maxAllowedDataClass: DataClass,
): Array<{
	id: string;
	domain: EcosystemCapabilityDomain;
	name: string;
	summary: string;
	obligatoriness: CapabilityObligatoriness;
	estimatedPromptTokens: number | null;
}> {
	const rank: Record<DataClass, number> = { D0: 0, D1: 1, D2: 2, D3: 3 };
	return catalog.entries
		.filter((e) => rank[e.privacy.maxAllowedDataClass] >= rank[maxAllowedDataClass])
		.map((e) => ({
			id: e.id,
			domain: e.domain,
			name: e.name,
			summary: e.utility.description.slice(0, 160),
			obligatoriness: e.obligatoriness,
			estimatedPromptTokens: e.cost.estimatedPromptTokens,
		}));
}

export function saveEcosystemCatalog(filePath: string, catalog: EcosystemCatalogSnapshot): void {
	writeJsonAtomic(filePath, catalog);
}

export function loadEcosystemCatalog(filePath: string): {
	catalog: EcosystemCatalogSnapshot | null;
	corrupted: boolean;
	error: string | null;
} {
	const res = readJsonAtomicWithIntegrity<EcosystemCatalogSnapshot>(filePath);
	return { catalog: res.data, corrupted: res.corrupted, error: res.error ?? null };
}
