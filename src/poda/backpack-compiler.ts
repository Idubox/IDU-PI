/**
 * PODA P03.1 — Extensible Dynamic Backpack Compiler
 *
 * Bridges `EcosystemCatalogSnapshot` + `PlannedBackpack` -> `prepareWorkerCapsule()`
 * (`src/worker-capsule.ts`) BEFORE invoking any executor, materializing ONLY the
 * planned capabilities strictly inside the capsule directory (zero global user config
 * mutations!) and verifying effective on-disk delivery against the plan.
 *
 * Concrete compilers implemented for:
 *  - `opencode` (certified isolated `OPENCODE_CONFIG_DIR`)
 *  - `codex` (`isolated_codex_home` & `stock_with_residuals` reference)
 *  - `pi` (isolated `PI_CODING_AGENT_DIR` + separated `PI_CODING_AGENT_SESSION_DIR`)
 *
 * Extensible contract registry reserved for:
 *  - `claude`, `gentle-shell`, `antigravity`, and future CLIs.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
	prepareWorkerCapsule,
	type CodexCapsuleProfile,
	type PrepareWorkerCapsuleOptions,
	type PreparedWorkerCapsule,
} from "../worker-capsule.js";
import {
	buildDeliveredBackpackReport,
	type DeliveredBackpackReport,
	type PlannedBackpack,
} from "./backpack-planner.js";
import type {
	EcosystemCapabilityEntry,
	EcosystemCatalogSnapshot,
} from "./ecosystem-catalog.js";

export interface CompileBackpackOptions {
	harness: string;
	runId: string;
	sessionId: string;
	plan: PlannedBackpack;
	catalog: EcosystemCatalogSnapshot;
	homeDir?: string;
	iduHome?: string;
	codexCapsuleProfile?: CodexCapsuleProfile;
	codexModelConfig?: {
		model?: string;
		effort?: string | null;
		serviceTier?: string | null;
	};
	codexWindowsSandboxMode?: "unelevated" | "elevated" | null;
	requireCodexHomeOutsideTemp?: boolean;
	requireCodexAuthLink?: boolean;
	preserveForResume?: boolean;
	/** Pi isolation options (P05.0). */
	isolatePiAgentDir?: boolean;
	piSessionDir?: string;
	cockpitPiAgentDir?: string;
	piAgentProviderConfig?: PrepareWorkerCapsuleOptions["piAgentProviderConfig"];
}

export interface CompiledBackpackCapsule {
	harness: string;
	compilerId: string;
	capsule: PreparedWorkerCapsule;
	/** Materialized capsule-local paths (strictly inside capsuleDir; NEVER global user paths). */
	materializedFiles: {
		instructionsFile: string | null;
		skillFiles: string[];
	};
	/** On-disk verified delivery report comparing actual materialized files/configs against the plan. */
	deliveredReport: DeliveredBackpackReport;
	globalConfigUntouched: true;
}

export interface BackpackHarnessCompiler {
	readonly harness: string;
	readonly compilerId: string;
	readonly implemented: boolean;
	compile(options: CompileBackpackOptions): CompiledBackpackCapsule;
}

function extractPlannedItemsByDomain(
	plan: PlannedBackpack,
	catalog: EcosystemCatalogSnapshot,
): {
	mcps: EcosystemCapabilityEntry[];
	skills: EcosystemCapabilityEntry[];
	instructions: EcosystemCapabilityEntry[];
	memory: EcosystemCapabilityEntry[];
	nonMaterializedControlIds: string[];
} {
	const byId = new Map(catalog.entries.map((e) => [e.id, e]));
	const mcps: EcosystemCapabilityEntry[] = [];
	const skills: EcosystemCapabilityEntry[] = [];
	const instructions: EcosystemCapabilityEntry[] = [];
	const memory: EcosystemCapabilityEntry[] = [];
	const nonMaterializedControlIds: string[] = [];

	for (const sel of plan.selected) {
		const entry = byId.get(sel.id);
		if (!entry) continue;
		if (sel.deliveryModality === "resolve" || sel.deliveryModality === "omit") {
			// `resolve` capabilities execute deterministically pre-launch and MUST NOT be exposed inside the worker capsule.
			nonMaterializedControlIds.push(entry.id);
			continue;
		}
		if (entry.domain === "mcp_server") {
			mcps.push(entry);
		} else if (entry.domain === "skill") {
			skills.push(entry);
		} else if (entry.domain === "instruction") {
			instructions.push(entry);
		} else if (entry.domain === "memory") {
			memory.push(entry);
		} else {
			// Methodologies, CLI model profiles, direct tools, and auditors are controller/runtime-enforced.
			nonMaterializedControlIds.push(entry.id);
		}
	}
	return { mcps, skills, instructions, memory, nonMaterializedControlIds };
}

function resolveAllowedMcpNames(
	mcps: EcosystemCapabilityEntry[],
	memory: EcosystemCapabilityEntry[],
): string[] {
	const names: string[] = [];
	const seen = new Set<string>();
	for (const m of mcps) {
		if (m.deniedForWorkers) continue;
		const key = m.name.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			names.push(m.name);
		}
	}
	// If read-only Engram memory was explicitly selected, include "engram" (always forced read-only by worker-capsule!).
	if (memory.some((m) => m.id === "memory:engram-readonly") && !seen.has("engram")) {
		names.push("engram");
	}
	return names;
}

function synthesizeInstructionsContent(instructions: EcosystemCapabilityEntry[]): {
	text: string;
	includedIds: string[];
} {
	const chunks: string[] = [];
	const includedIds: string[] = [];
	for (const instr of instructions) {
		const srcPath = instr.provenance.sourcePathOrUri;
		if (!srcPath || !existsSync(srcPath)) continue;
		try {
			const raw = readFileSync(srcPath, "utf8");
			const tag = typeof instr.metadata?.blockTag === "string" ? instr.metadata.blockTag : null;
			if (tag) {
				const re = new RegExp(`<!--\\s*${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-->([\\s\\S]*?)<!--\\s*\\/${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*-->`, "i");
				const m = re.exec(raw);
				if (m) {
					chunks.push(`<!-- poda-backpack-item: ${instr.id} -->\n${m[0].trim()}`);
					includedIds.push(instr.id);
					continue;
				}
			}
			chunks.push(`<!-- poda-backpack-item: ${instr.id} (${basename(srcPath)}) -->\n${raw.trim()}`);
			includedIds.push(instr.id);
		} catch {
			// skip unreadable file cleanly -> will be caught by delivery verification as plannedButNotDelivered!
		}
	}
	return {
		text:
			chunks.length > 0
				? `# PODA Minimal Synthesized Instructions\n\n${chunks.join("\n\n---\n\n")}\n`
				: "",
		includedIds,
	};
}

function materializeSkillsInsideDir(
	targetSkillsRoot: string,
	skills: EcosystemCapabilityEntry[],
): { skillFiles: string[]; deliveredSkillIds: string[] } {
	const skillFiles: string[] = [];
	const deliveredSkillIds: string[] = [];
	if (skills.length === 0) return { skillFiles, deliveredSkillIds };

	mkdirSync(targetSkillsRoot, { recursive: true });
	for (const sk of skills) {
		const srcPath = sk.provenance.sourcePathOrUri;
		if (!srcPath || !existsSync(srcPath)) continue;
		const safeDirName = sk.name.replace(/[^A-Za-z0-9._-]/g, "_") || "skill";
		const dstDir = join(targetSkillsRoot, safeDirName);
		const dstFile = join(dstDir, "SKILL.md");
		try {
			mkdirSync(dstDir, { recursive: true });
			const content = readFileSync(srcPath, "utf8");
			writeFileSync(dstFile, content, "utf8");
			skillFiles.push(dstFile);
			deliveredSkillIds.push(sk.id);
		} catch {
			// Caught honestly by delivery verification
		}
	}
	return { skillFiles, deliveredSkillIds };
}

/**
 * Concrete Codex backpack compiler (`isolated_codex_home` and `stock_with_residuals`).
 * Materializes ONLY selected MCPs, selected skills (`$CODEX_HOME/skills/`), and
 * synthesized mandatory/unknown/selected instructions (`$CODEX_HOME/AGENTS.md`)
 * strictly inside the isolated capsule — NEVER modifying `~/.codex`.
 */
const CODEX_BACKPACK_COMPILER: BackpackHarnessCompiler = {
	harness: "codex",
	compilerId: "poda-backpack-compiler:codex",
	implemented: true,
	compile(options: CompileBackpackOptions): CompiledBackpackCapsule {
		const items = extractPlannedItemsByDomain(options.plan, options.catalog);
		const allowedMcps = resolveAllowedMcpNames(items.mcps, items.memory);
		const profile: CodexCapsuleProfile = options.codexCapsuleProfile ?? "isolated_codex_home";

		const capsule = prepareWorkerCapsule({
			harness: "codex",
			runId: options.runId,
			allowedMcps,
			allowEngramWrite: false,
			homeDir: options.homeDir,
			iduHome: options.iduHome,
			codexCapsuleProfile: profile,
			codexCapsuleSessionKey: profile === "isolated_codex_home" ? options.sessionId : undefined,
			codexModelConfig: options.codexModelConfig,
			codexWindowsSandboxMode: options.codexWindowsSandboxMode,
			codexDisableOptionalConnectors: true,
			requireCodexHomeOutsideTemp: options.requireCodexHomeOutsideTemp,
			requireCodexAuthLink: options.requireCodexAuthLink,
			preserveForResume: options.preserveForResume ?? profile === "isolated_codex_home",
		});

		let instructionsFile: string | null = null;
		let skillFiles: string[] = [];
		const verifiedDeliveredIds: string[] = [...items.nonMaterializedControlIds];

		// Verify MCPs actually resolved in capsule config (on-disk config.toml or -c overrides)!
		const resolvedMcpLower = new Set(capsule.manifest.resolvedMcps.map((m) => m.toLowerCase()));
		if (profile === "isolated_codex_home" && capsule.capsuleDir) {
			const cfgTomlPath = join(capsule.capsuleDir, "config.toml");
			const cfgToml = existsSync(cfgTomlPath) ? readFileSync(cfgTomlPath, "utf8") : "";
			for (const mcp of items.mcps) {
				if (resolvedMcpLower.has(mcp.name.toLowerCase()) && cfgToml.includes(`[mcp_servers.`)) {
					verifiedDeliveredIds.push(mcp.id);
				}
			}
			if (
				items.memory.some((m) => m.id === "memory:engram-readonly") &&
				resolvedMcpLower.has("engram") &&
				cfgToml.includes("--tools=")
			) {
				verifiedDeliveredIds.push("memory:engram-readonly");
			}

			// Materialize ONLY selected skills inside `<capsuleDir>/skills/`
			const skillsDir = join(capsule.capsuleDir, "skills");
			const matSkills = materializeSkillsInsideDir(skillsDir, items.skills);
			skillFiles = matSkills.skillFiles;
			for (const skId of matSkills.deliveredSkillIds) {
				if (existsSync(skillsDir) && readdirSync(skillsDir).length > 0) {
					verifiedDeliveredIds.push(skId);
				}
			}

			// Materialize ONLY mandatory + unknown-obligatoriness + selected conditional instructions inside `<capsuleDir>/AGENTS.md`
			const synth = synthesizeInstructionsContent(items.instructions);
			if (synth.text) {
				instructionsFile = join(capsule.capsuleDir, "AGENTS.md");
				writeFileSync(instructionsFile, synth.text, "utf8");
				const written = readFileSync(instructionsFile, "utf8");
				for (const iid of synth.includedIds) {
					if (written.includes(`poda-backpack-item: ${iid}`)) {
						verifiedDeliveredIds.push(iid);
					}
				}
			}
		} else {
			// stock_with_residuals: verify -c MCP overrides
			for (const mcp of items.mcps) {
				if (resolvedMcpLower.has(mcp.name.toLowerCase())) {
					verifiedDeliveredIds.push(mcp.id);
				}
			}
			if (
				items.memory.some((m) => m.id === "memory:engram-readonly") &&
				resolvedMcpLower.has("engram")
			) {
				verifiedDeliveredIds.push("memory:engram-readonly");
			}
		}

		const deliveredReport = buildDeliveredBackpackReport({
			plan: options.plan,
			capsuleIsolation: capsule.manifest.isolation,
			effectivelyDeliveredIds: verifiedDeliveredIds,
		});

		return {
			harness: "codex",
			compilerId: CODEX_BACKPACK_COMPILER.compilerId,
			capsule,
			materializedFiles: { instructionsFile, skillFiles },
			deliveredReport,
			globalConfigUntouched: true,
		};
	},
};

/**
 * Concrete OpenCode backpack compiler (`OPENCODE_CONFIG_DIR` isolated capsule).
 * Materializes minimal `opencode.json` (only selected MCPs, Engram forced RO),
 * synthesized `INSTRUCTIONS.md`, and selected skills strictly inside `capsuleDir`
 * — NEVER modifying `~/.config/opencode`.
 */
const OPENCODE_BACKPACK_COMPILER: BackpackHarnessCompiler = {
	harness: "opencode",
	compilerId: "poda-backpack-compiler:opencode",
	implemented: true,
	compile(options: CompileBackpackOptions): CompiledBackpackCapsule {
		const items = extractPlannedItemsByDomain(options.plan, options.catalog);
		const allowedMcps = resolveAllowedMcpNames(items.mcps, items.memory);

		const capsule = prepareWorkerCapsule({
			harness: "opencode",
			runId: options.runId,
			allowedMcps,
			allowEngramWrite: false,
			homeDir: options.homeDir,
			iduHome: options.iduHome,
		});

		let instructionsFile: string | null = null;
		let skillFiles: string[] = [];
		const verifiedDeliveredIds: string[] = [...items.nonMaterializedControlIds];

		if (capsule.capsuleDir) {
			const ocJsonPath =
				capsule.envOverrides.OPENCODE_CONFIG ??
				join(capsule.capsuleDir, "oc-home", ".config", "opencode", "opencode.json");
			const ocCfgDir = join(ocJsonPath, "..");
			const ocJsonText = existsSync(ocJsonPath) ? readFileSync(ocJsonPath, "utf8") : "{}";
			let ocParsed: Record<string, unknown> = {};
			try {
				ocParsed = JSON.parse(ocJsonText) as Record<string, unknown>;
			} catch {
				ocParsed = {};
			}
			const rawMcp =
				ocParsed.mcp && typeof ocParsed.mcp === "object"
					? (ocParsed.mcp as Record<string, unknown>)
					: {};
			const nestedServers =
				rawMcp.servers && typeof rawMcp.servers === "object"
					? (rawMcp.servers as Record<string, unknown>)
					: {};
			const mcpKeysLower = new Set(
				[...Object.keys(rawMcp), ...Object.keys(nestedServers)]
					.filter((k) => k !== "servers" && k !== "timeout")
					.map((k) => k.toLowerCase()),
			);

			for (const mcp of items.mcps) {
				if (mcpKeysLower.has(mcp.name.toLowerCase())) {
					verifiedDeliveredIds.push(mcp.id);
				}
			}
			if (
				items.memory.some((m) => m.id === "memory:engram-readonly") &&
				mcpKeysLower.has("engram")
			) {
				verifiedDeliveredIds.push("memory:engram-readonly");
			}

			// Materialize ONLY selected skills inside `<ocCfgDir>/skills/`
			const matSkills = materializeSkillsInsideDir(join(ocCfgDir, "skills"), items.skills);
			skillFiles = matSkills.skillFiles;
			verifiedDeliveredIds.push(...matSkills.deliveredSkillIds);

			// Materialize synthesized instructions and wire them via `instructions` array in capsule-local `opencode.json`
			const synth = synthesizeInstructionsContent(items.instructions);
			if (synth.text) {
				instructionsFile = join(ocCfgDir, "INSTRUCTIONS.md");
				writeFileSync(instructionsFile, synth.text, "utf8");
				ocParsed.instructions = [instructionsFile];
				writeFileSync(ocJsonPath, `${JSON.stringify(ocParsed, null, 2)}\n`, "utf8");
				const written = readFileSync(instructionsFile, "utf8");
				for (const iid of synth.includedIds) {
					if (written.includes(`poda-backpack-item: ${iid}`)) {
						verifiedDeliveredIds.push(iid);
					}
				}
			}
		}

		const deliveredReport = buildDeliveredBackpackReport({
			plan: options.plan,
			capsuleIsolation: capsule.manifest.isolation,
			effectivelyDeliveredIds: verifiedDeliveredIds,
		});

		return {
			harness: "opencode",
			compilerId: OPENCODE_BACKPACK_COMPILER.compilerId,
			capsule,
			materializedFiles: { instructionsFile, skillFiles },
			deliveredReport,
			globalConfigUntouched: true,
		};
	},
};

export const PI_BACKPACK_COMPILER: BackpackHarnessCompiler = {
	harness: "pi",
	compilerId: "poda-backpack-compiler:pi:v1",
	implemented: true,
	compile(options: CompileBackpackOptions): CompiledBackpackCapsule {
		const items = extractPlannedItemsByDomain(options.plan, options.catalog);
		const allowedMcps = resolveAllowedMcpNames(items.mcps, items.memory);
		const isolateAgentDir = options.isolatePiAgentDir ?? true;
		const capsule = prepareWorkerCapsule({
			harness: "pi",
			runId: options.runId,
			allowedMcps,
			allowEngramWrite: false,
			homeDir: options.homeDir,
			iduHome: options.iduHome,
			isolatePiAgentDir: isolateAgentDir,
			piSessionDir: options.piSessionDir,
			cockpitPiAgentDir: options.cockpitPiAgentDir,
			piAgentProviderConfig: options.piAgentProviderConfig,
		});

		const verifiedDeliveredIds: string[] = [...items.nonMaterializedControlIds];
		const resolvedLower = new Set(capsule.manifest.resolvedMcps.map((m) => m.toLowerCase()));
		for (const m of items.mcps) {
			if (resolvedLower.has(m.name.toLowerCase())) {
				verifiedDeliveredIds.push(m.id);
			}
		}
		if (
			items.memory.some((m) => m.id === "memory:engram-readonly") &&
			resolvedLower.has("engram")
		) {
			verifiedDeliveredIds.push("memory:engram-readonly");
		}

		// Pi v1.10.0 does NOT support `--mcp-config` on CLI args: if MCPs were materialized into
		// `capsule.mcpConfigPath`, mirror `mcp.json` cleanly inside isolated `PI_CODING_AGENT_DIR` so
		// Pi's built-in MCP loader reads ONLY the authorized allowlist (never `~/.pi/agent/mcp.json`).
		let instructionsFile: string | null = null;
		let skillFiles: string[] = [];
		const piAgentDir = capsule.envOverrides.PI_CODING_AGENT_DIR;
		if (piAgentDir && existsSync(piAgentDir)) {
			if (capsule.mcpConfigPath && existsSync(capsule.mcpConfigPath) && resolvedLower.size > 0) {
				writeFileSync(join(piAgentDir, "mcp.json"), readFileSync(capsule.mcpConfigPath, "utf8"), "utf8");
			}
			const matSkills = materializeSkillsInsideDir(join(piAgentDir, "skills"), items.skills);
			skillFiles = matSkills.skillFiles;
			verifiedDeliveredIds.push(...matSkills.deliveredSkillIds);

			const synth = synthesizeInstructionsContent(items.instructions);
			if (synth.text) {
				instructionsFile = join(piAgentDir, "INSTRUCTIONS.md");
				writeFileSync(instructionsFile, synth.text, "utf8");
				const written = readFileSync(instructionsFile, "utf8");
				for (const iid of synth.includedIds) {
					if (written.includes(`poda-backpack-item: ${iid}`)) {
						verifiedDeliveredIds.push(iid);
					}
				}
			}

			// Update isolated Pi settings.json to expose strictly materialized skills (never global skills).
			const settingsPath = join(piAgentDir, "settings.json");
			if (existsSync(settingsPath)) {
				const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
				parsed.skills = skillFiles;
				if (instructionsFile) {
					parsed.podaInstructionsFile = instructionsFile;
				}
				writeFileSync(settingsPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
			}
		}

		const deliveredReport = buildDeliveredBackpackReport({
			plan: options.plan,
			capsuleIsolation: capsule.manifest.isolation,
			effectivelyDeliveredIds: verifiedDeliveredIds,
		});

		return {
			harness: "pi",
			compilerId: PI_BACKPACK_COMPILER.compilerId,
			capsule,
			materializedFiles: { instructionsFile, skillFiles },
			deliveredReport,
			globalConfigUntouched: true,
		};
	},
};

function createExtensibleStubCompiler(harness: string): BackpackHarnessCompiler {
	return {
		harness,
		compilerId: `poda-backpack-compiler:${harness}:contract-only`,
		implemented: false,
		compile(options: CompileBackpackOptions): CompiledBackpackCapsule {
			const items = extractPlannedItemsByDomain(options.plan, options.catalog);
			const allowedMcps = resolveAllowedMcpNames(items.mcps, items.memory);
			const capsule = prepareWorkerCapsule({
				harness,
				runId: options.runId,
				allowedMcps,
				allowEngramWrite: false,
				homeDir: options.homeDir,
				iduHome: options.iduHome,
			});
			const resolvedLower = new Set(capsule.manifest.resolvedMcps.map((m) => m.toLowerCase()));
			const deliveredIds = [
				...items.nonMaterializedControlIds,
				...items.mcps
					.filter((m) => resolvedLower.has(m.name.toLowerCase()))
					.map((m) => m.id),
			];
			return {
				harness,
				compilerId: `poda-backpack-compiler:${harness}:contract-only`,
				capsule,
				materializedFiles: { instructionsFile: null, skillFiles: [] },
				deliveredReport: buildDeliveredBackpackReport({
					plan: options.plan,
					capsuleIsolation: capsule.manifest.isolation,
					effectivelyDeliveredIds: deliveredIds,
				}),
				globalConfigUntouched: true,
			};
		},
	};
}

/**
 * Extensible registry of harness backpack compilers:
 * - Concrete in P03.1: `opencode`, `codex`
 * - Extensible contracts ready for future implementation: `pi`, `claude`, `gentle-shell`, `antigravity`
 */
export class BackpackCompilerRegistry {
	private readonly compilers = new Map<string, BackpackHarnessCompiler>();

	constructor() {
		this.register(OPENCODE_BACKPACK_COMPILER);
		this.register(CODEX_BACKPACK_COMPILER);
		this.register(PI_BACKPACK_COMPILER);
		for (const ext of ["claude", "gentle-shell", "antigravity"]) {
			this.register(createExtensibleStubCompiler(ext));
		}
	}

	public register(compiler: BackpackHarnessCompiler): void {
		this.compilers.set(compiler.harness.trim().toLowerCase(), compiler);
	}

	public get(harness: string): BackpackHarnessCompiler | null {
		return this.compilers.get(harness.trim().toLowerCase()) ?? null;
	}

	public listRegisteredHarnesses(): Array<{ harness: string; compilerId: string; implemented: boolean }> {
		return [...this.compilers.values()].map((c) => ({
			harness: c.harness,
			compilerId: c.compilerId,
			implemented: c.implemented,
		}));
	}

	public compile(options: CompileBackpackOptions): CompiledBackpackCapsule {
		const key = options.harness.trim().toLowerCase();
		const compiler = this.compilers.get(key) ?? createExtensibleStubCompiler(key);
		return compiler.compile(options);
	}
}

export const DEFAULT_BACKPACK_COMPILER_REGISTRY = new BackpackCompilerRegistry();
