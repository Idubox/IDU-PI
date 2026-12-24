import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
	DEFAULT_PROFILES,
	ensureIduDirectories,
	getIduHome,
	getIduProfilesPath,
	parseProfilesConfigFile,
	readSettingsFile,
} from "./config-defaults.js";
import { withHomeLock } from "./home-lock.js";
import { writeJsonAtomic, writeTextAtomic } from "./json-file.js";
import { assertStaysInside } from "./project-paths.js";
import { stripEffortVariantSuffix } from "./effort.js";
import { canonicalHarnessName, SUPPORTED_HARNESSES } from "./session-policy.js";
import { isDataTier, tierModelRefusal } from "./data-tiers.js";
import { readPingEvidence } from "./harness-ping-cache.js";
import type {
	FleetRegistry,
	FleetSummary,
	IduProfile,
	ProfilesConfig,
	ReasoningEffort,
	ResolveProfilesOptions,
	DataTier,
} from "./types.js";

export {
	getHarnessEffortSpec,
	inspectProfileEffort,
	parseReasoningEffortInput,
	readCommandCodeModelEffortCaps,
	REASONING_EFFORT_LEVELS,
	resolveHarnessEffortArg,
	stripEffortVariantSuffix,
	type CommandCodeModelEffortCaps,
	type EffortInspection,
	type ResolveHarnessEffortOptions,
} from "./effort.js";

export const DEFAULT_FLEET_NAME = "default";

export const CANONICAL_ROLES = [
	"Trabajo",
	"Auditoría",
	"Diseño",
	"Arquitectura",
	"Consultas",
	"Exploración",
	"Iconografía",
	"Voz",
	"Música",
	"Ecosistema",
] as const;

export interface RoleSlotDefaults {
	role: string;
	prefix: string;
	permissions: "read-only" | "workspace";
	concept: string;
	timeoutMs: number;
	idleTimeoutMs: number;
	hardCapMs: number;
}

export const ROLE_SLOT_DEFAULTS: Record<string, RoleSlotDefaults> = {
	Trabajo: {
		role: "Trabajo",
		prefix: "work",
		permissions: "workspace",
		concept: "implementación de código, fixes y refactors",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Auditoría: {
		role: "Auditoría",
		prefix: "audit",
		permissions: "read-only",
		concept: "revisión adversarial de bugs, seguridad y concurrencia",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Consultas: {
		role: "Consultas",
		prefix: "consult",
		permissions: "read-only",
		concept: "consultas técnicas complejas y dictámenes de tradeoffs",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Arquitectura: {
		role: "Arquitectura",
		prefix: "arch",
		permissions: "read-only",
		concept: "diseño arquitectónico, revisión de contratos y blast radius",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Exploración: {
		role: "Exploración",
		prefix: "explore",
		permissions: "read-only",
		concept: "mapeo de repositorio, localización de símbolos y lectura paralela",
		timeoutMs: 1800000,
		idleTimeoutMs: 300000,
		hardCapMs: 7200000,
	},
	Diseño: {
		role: "Diseño",
		prefix: "design",
		permissions: "workspace",
		concept: "interfaces HTML/3D, motion, composición y video",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Iconografía: {
		role: "Iconografía",
		prefix: "icon",
		permissions: "workspace",
		concept: "sets de iconos SVG originales con la identidad del proyecto",
		timeoutMs: 1800000,
		idleTimeoutMs: 600000,
		hardCapMs: 7200000,
	},
	Voz: {
		role: "Voz",
		prefix: "voice",
		permissions: "workspace",
		concept: "narraciones WAV por escena con Voicebox",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Música: {
		role: "Música",
		prefix: "music",
		permissions: "workspace",
		concept: "banda sonora con el motor Lofi Live AI",
		timeoutMs: 3600000,
		idleTimeoutMs: 600000,
		hardCapMs: 14400000,
	},
	Ecosistema: {
		role: "Ecosistema",
		prefix: "eco",
		permissions: "read-only",
		concept: "diagnóstico, optimización y organización de recursos de máquina, disco y procesos en segundo plano bajo demanda",
		timeoutMs: 1800000,
		idleTimeoutMs: 300000,
		hardCapMs: 7200000,
	},
};

/** Legacy model-anchored agent keys mapped to role-slot names (Option 1). */
export const LEGACY_AGENT_ALIASES: Record<string, string> = {
	"work-glm": "work-1",
	"work-deepseek": "work-2",
	"work-mimo": "work-3",
	"explore-deepseek": "explore-1",
	"explore-glm": "explore-2",
	"explore-mimo": "explore-3",
	"consult-openai": "consult-1",
	"consult-mimo": "consult-2",
	"consult-claude": "consult-3",
	"consult-gemini38": "consult-4",
	"arch-gemini": "arch-1",
	"arch-claude": "arch-2",
	"arch-sol": "arch-3",
	"arch-deepseek": "arch-4",
	"audit-gemini": "audit-1",
	"audit-claude": "audit-2",
	"audit-deepseek": "audit-3",
	"audit-mimo": "audit-4",
	"audit-minimax": "audit-5",
	"design-opencode": "design-1",
	"design-gentle": "design-2",
	iconographer: "icon-1",
	"iconographer-mimo": "icon-2",
	"voice-narrator": "voice-1",
	"music-composer": "music-1",
};

const REVERSE_AGENT_ALIASES: Record<string, string[]> = Object.entries(LEGACY_AGENT_ALIASES).reduce(
	(acc, [legacy, canonical]) => {
		if (!acc[canonical]) acc[canonical] = [];
		acc[canonical].push(legacy);
		return acc;
	},
	{} as Record<string, string[]>,
);

export const ALL_SUPPORTED_HARNESSES = SUPPORTED_HARNESSES;

export function getIduFleetsDir(): string {
	return join(getIduHome(), "fleets");
}

export function getIduFleetsRegistryPath(): string {
	return join(getIduHome(), "fleets.json");
}

export function normalizeFleetSlug(rawName: string): string {
	const cleaned = rawName
		.trim()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/\s+/g, "-")
		.replace(/[^a-z0-9._-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[-.]+|[-.]+$/g, "");
	if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.length > 64) {
		throw new Error(
			`Nombre de perfil inválido "${rawName}". Usa letras, números, guiones o puntos (1-64 caracteres).`,
		);
	}
	return cleaned;
}

export function getFleetFilePath(fleetName: string): string {
	const slug = normalizeFleetSlug(fleetName);
	if (slug === DEFAULT_FLEET_NAME) {
		return getIduProfilesPath();
	}
	return join(getIduFleetsDir(), `${slug}.json`);
}

export function normalizeRoleLabel(raw: string): string {
	const key = raw
		.trim()
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "");
	if (key.startsWith("trabajo") || key.startsWith("work")) return "Trabajo";
	if (key.startsWith("auditoria") || key.startsWith("audit")) return "Auditoría";
	if (key.startsWith("diseno") || key.startsWith("design")) return "Diseño";
	if (key.startsWith("arquitectura") || key.startsWith("arch")) return "Arquitectura";
	if (key.startsWith("consult")) return "Consultas";
	if (key.startsWith("explor")) return "Exploración";
	if (key.startsWith("icon")) return "Iconografía";
	if (key.startsWith("voz") || key.startsWith("voice")) return "Voz";
	if (key.startsWith("musica") || key.startsWith("music")) return "Música";
	if (key.startsWith("eco")) return "Ecosistema";
	return raw.trim() || "Otros";
}

/** Infers canonical role name from explicit `ROL ...` description header or slot naming convention. */
export function inferProfileRole(name: string, profile: Pick<IduProfile, "description">): string {
	const desc = profile.description ?? "";
	const match = desc.match(/^ROL\s+([^:(\r\n]+)/i);
	if (match?.[1]) {
		return normalizeRoleLabel(match[1]);
	}
	const lower = name.toLowerCase();
	if (lower.startsWith("work")) return "Trabajo";
	if (lower.startsWith("audit")) return "Auditoría";
	if (lower.startsWith("design")) return "Diseño";
	if (lower.startsWith("arch")) return "Arquitectura";
	if (lower.startsWith("consult")) return "Consultas";
	if (lower.startsWith("explore")) return "Exploración";
	if (lower.startsWith("icon")) return "Iconografía";
	if (lower.startsWith("voice")) return "Voz";
	if (lower.startsWith("music")) return "Música";
	if (lower.startsWith("eco")) return "Ecosistema";
	return "Otros";
}

/** Extracts priority ordinal `(1)`, `(2º)`, or numeric slot suffix (`work-2` -> 2). */
export function extractRoleRank(description = "", slotName = ""): number {
	const match = description.match(/ROL\s+[^:(\r\n]+\(\s*(\d+)/i);
	if (match?.[1]) {
		const n = Number.parseInt(match[1], 10);
		if (Number.isFinite(n) && n > 0) return n;
	}
	if (/\(principal\)/i.test(description)) return 1;
	const suffixMatch = slotName.match(/-(\d+)$/);
	if (suffixMatch?.[1]) {
		const n = Number.parseInt(suffixMatch[1], 10);
		if (Number.isFinite(n) && n > 0) return n;
	}
	if (/^ROL\s+[^:(\r\n]+:/i.test(description)) return 1;
	return 999;
}

export function nextAvailableSlotName(role: string, profiles: Record<string, IduProfile>): string {
	const canonicalRole = normalizeRoleLabel(role);
	const prefix = ROLE_SLOT_DEFAULTS[canonicalRole]?.prefix ?? "agent";
	let n = 1;
	// Also the names by which a slot with an older name is still found.
	while (resolveAgentProfile(profiles, `${prefix}-${n}`)) {
		n++;
	}
	return `${prefix}-${n}`;
}

export function normalizeProjectPathKey(dir: string): string {
	const resolved = resolve(dir);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function readFleetRegistry(): FleetRegistry {
	const regPath = getIduFleetsRegistryPath();
	if (!existsSync(regPath)) return {};
	// A damaged registry must stop: read as empty, it would drop the fleet a
	// project is pinned to, and the next change would erase every pin.
	const parsed = readSettingsFile(regPath);
	const bindings = parsed.projectBindings ?? {};
	if (typeof bindings !== "object" || Array.isArray(bindings) || Object.values(bindings).some((name) => typeof name !== "string")) {
		throw new Error(`El archivo ${regPath} está dañado: "projectBindings" debe unir carpetas con nombres de flota. Corrígelo o restaura una copia.`);
	}
	if (typeof (parsed.activeFleet ?? "") !== "string") {
		throw new Error(`El archivo ${regPath} está dañado: "activeFleet" debe ser un nombre de flota. Corrígelo o restaura una copia.`);
	}
	return {
		...(typeof parsed.activeFleet === "string" && parsed.activeFleet.trim() ? { activeFleet: parsed.activeFleet.trim() } : {}),
		...(parsed.projectBindings ? { projectBindings: { ...(bindings as Record<string, string>) } } : {}),
	};
}

export function writeFleetRegistry(registry: FleetRegistry): void {
	ensureIduDirectories();
	writeJsonAtomic(getIduFleetsRegistryPath(), registry);
}

export interface EffectiveFleetResolution {
	fleetName: string;
	source: "explicit" | "env" | "project-local" | "project-binding" | "active" | "default";
	filePath: string;
	config: ProfilesConfig;
}

export function listFleets(): FleetSummary[] {
	ensureIduDirectories();
	const registry = readFleetRegistry();
	const activeName = registry.activeFleet ? normalizeFleetSlug(registry.activeFleet) : DEFAULT_FLEET_NAME;
	const defaultPath = getIduProfilesPath();
	const defaultCfg = parseProfilesConfigFile(defaultPath);
	const summaries: FleetSummary[] = [
		{
			name: DEFAULT_FLEET_NAME,
			path: defaultPath,
			isActive: activeName === DEFAULT_FLEET_NAME,
			isDefault: true,
			agentCount: Object.keys(defaultCfg.profiles).length,
			replaceDefaults: Boolean(defaultCfg.replaceDefaults),
			description: defaultCfg.description ?? "Perfil base global (~/.idu/profiles.json)",
			...(defaultCfg.tier !== undefined ? { tier: defaultCfg.tier } : {}),
			updatedAt: defaultCfg.updatedAt,
		},
	];

	const fleetsDir = getIduFleetsDir();
	if (existsSync(fleetsDir)) {
		const files = readdirSync(fleetsDir)
			.filter((f) => f.endsWith(".json"))
			.sort();
		for (const file of files) {
			const slug = file.slice(0, -5);
			if (slug === DEFAULT_FLEET_NAME) continue;
			const fullPath = join(fleetsDir, file);
			const cfg = parseProfilesConfigFile(fullPath);
			summaries.push({
				name: slug,
				path: fullPath,
				isActive: activeName === slug,
				isDefault: false,
				agentCount: Object.keys(cfg.profiles).length,
				replaceDefaults: Boolean(cfg.replaceDefaults),
				description: cfg.description,
				...(cfg.tier !== undefined ? { tier: cfg.tier } : {}),
				updatedAt: cfg.updatedAt,
			});
		}
	}

	return summaries;
}

function readNamedFleetOrThrow(rawName: string): { slug: string; filePath: string; config: ProfilesConfig } {
	const slug = normalizeFleetSlug(rawName);
	const filePath = getFleetFilePath(slug);
	if (slug !== DEFAULT_FLEET_NAME && !existsSync(filePath)) {
		const available = listFleets().map((f) => f.name).join(", ");
		throw new Error(`Perfil de flota "${rawName}" no encontrado en ${getIduFleetsDir()}. Disponibles: ${available}`);
	}
	const config = parseProfilesConfigFile(filePath);
	if (config.damaged) throw new Error(config.damaged);
	return { slug, filePath, config };
}

/**
 * Resolves the effective fleet config following deterministic precedence:
 * 1. Explicit `options.fleet`
 * 2. `process.env.IDU_FLEET`
 * 3. `<workingDir>/.idu/profiles.json` or `<workingDir>/.idu/fleet`
 * 4. Registered project binding in `~/.idu/fleets.json`
 * 5. Global `activeFleet` in `~/.idu/fleets.json`
 * 6. Default `~/.idu/profiles.json` (merged with `DEFAULT_PROFILES` unless `replaceDefaults: true`)
 */
export function resolveEffectiveFleet(options: ResolveProfilesOptions = {}): EffectiveFleetResolution {
	ensureIduDirectories();

	const explicitFleet = options.fleet?.trim();
	if (explicitFleet && !explicitFleet.startsWith("local:")) {
		const loaded = readNamedFleetOrThrow(explicitFleet);
		return {
			fleetName: loaded.slug,
			source: "explicit",
			filePath: loaded.filePath,
			config: loaded.config,
		};
	}

	const envFleet = process.env.IDU_FLEET?.trim();
	if (envFleet) {
		const loaded = readNamedFleetOrThrow(envFleet);
		return {
			fleetName: loaded.slug,
			source: "env",
			filePath: loaded.filePath,
			config: loaded.config,
		};
	}

	const workingDir = options.workingDir?.trim();
	const pinned = workingDir ? projectFleet(workingDir) : null;
	if (pinned) return pinned;

	const registry = readFleetRegistry();
	if (registry.activeFleet) {
		const slug = normalizeFleetSlug(registry.activeFleet);
		return chosenFleet(slug, slug === DEFAULT_FLEET_NAME ? "default" : "active", "La flota activa es", "elige otra con: idu-pi fleet use <flota>");
	}

	const defaultPath = getIduProfilesPath();
	return {
		fleetName: DEFAULT_FLEET_NAME,
		source: "default",
		filePath: defaultPath,
		config: parseProfilesConfigFile(defaultPath),
	};
}

/** `resolveEffectiveFleet` for whoever runs or rewrites its slots: refuses when they are not the user's. */
export function resolveUsableFleet(options: ResolveProfilesOptions = {}): EffectiveFleetResolution {
	const effective = resolveEffectiveFleet(options);
	if (effective.config.damaged) throw new Error(effective.config.damaged);
	return effective;
}

/**
 * A fleet the user chose by a pin or as the active one. Without its file it
 * counts as damaged: any other fleet might show the project to models the user ruled out.
 */
function chosenFleet(slug: string, source: EffectiveFleetResolution["source"], who: string, wayOut: string): EffectiveFleetResolution {
	const filePath = getFleetFilePath(slug);
	const config = parseProfilesConfigFile(filePath);
	if (slug !== DEFAULT_FLEET_NAME && !existsSync(filePath)) {
		config.damaged = `${who} "${slug}", pero falta su archivo ${filePath}. Restáuralo o ${wayOut}.`;
	}
	return { fleetName: slug, source, filePath, config };
}

/** The fleet a folder is pinned to, by a file in it or by a binding, whatever the caller or the environment ask for. */
export function projectFleet(workingDir: string): EffectiveFleetResolution | null {
	// Never treat the user's global IDU_HOME (for example `~\\.idu` when CWD is `~`)
	// as a project-local fleet override.
	const localIduDir = join(workingDir, ".idu");
	const isGlobalIduHome = normalizeProjectPathKey(localIduDir) === normalizeProjectPathKey(getIduHome());
	const localProfilesPath = join(localIduDir, "profiles.json");
	if (!isGlobalIduHome && existsSync(localProfilesPath)) {
		return {
			fleetName: `local:${basename(resolve(workingDir))}`,
			source: "project-local",
			filePath: localProfilesPath,
			config: parseProfilesConfigFile(localProfilesPath),
		};
	}
	const localFleetMarker = join(localIduDir, "fleet");
	if (!isGlobalIduHome && existsSync(localFleetMarker)) {
		const markerName = readFileSync(localFleetMarker, "utf8").trim();
		if (markerName) return chosenFleet(normalizeFleetSlug(markerName), "project-local", "Este proyecto está fijado a la flota", `cambia o borra ${localFleetMarker}`);
	}

	const registry = readFleetRegistry();
	if (registry.projectBindings) {
		const boundName = registry.projectBindings[normalizeProjectPathKey(workingDir)];
		if (boundName) {
			const where = `--cwd "${resolve(workingDir)}"`;
			return chosenFleet(normalizeFleetSlug(boundName), "project-binding", "Este proyecto está fijado a la flota", `cambia la fijación con: idu-pi fleet bind <flota> ${where}, o idu-pi fleet unbind ${where}`);
		}
	}
	return null;
}

/** Looks up an agent slot in a fleet, falling back to legacy/canonical aliases when needed. */
export function resolveAgentProfile<T>(
	profiles: Record<string, T>,
	requestedName: string,
): { resolvedName: string; profile: T; aliasedFrom?: string } | null {
	// `constructor` and the like exist on every object, but they are not slots.
	if (Object.hasOwn(profiles, requestedName) && profiles[requestedName]) {
		return { resolvedName: requestedName, profile: profiles[requestedName] };
	}
	const canonical = Object.hasOwn(LEGACY_AGENT_ALIASES, requestedName) ? LEGACY_AGENT_ALIASES[requestedName] : undefined;
	if (canonical && profiles[canonical]) {
		return { resolvedName: canonical, profile: profiles[canonical], aliasedFrom: requestedName };
	}
	const reverseCandidates = Object.hasOwn(REVERSE_AGENT_ALIASES, requestedName) ? REVERSE_AGENT_ALIASES[requestedName] : [];
	for (const legacyKey of reverseCandidates) {
		if (profiles[legacyKey]) {
			return { resolvedName: legacyKey, profile: profiles[legacyKey], aliasedFrom: requestedName };
		}
	}
	return null;
}

/** The names a caller can use without knowing any slot: explore, audit, work... */
export const ROLE_NAMES: readonly string[] = Object.values(ROLE_SLOT_DEFAULTS).map((r) => r.prefix);

/** Every slot a name can mean, best first: the exact one, or all the slots of a role. */
export function slotsNamed(profiles: Record<string, unknown>, requestedName: string): string[] {
	const exact = resolveAgentProfile(profiles, requestedName);
	if (exact) return [exact.resolvedName];
	const role = requestedName.trim().toLowerCase();
	if (!ROLE_NAMES.includes(role)) return [];
	const rank = (name: string): number => Number(name.slice(role.length + 1));
	return Object.keys(profiles)
		.filter((name) => name.startsWith(`${role}-`) && /^\d+$/.test(name.slice(role.length + 1)))
		.sort((a, b) => rank(a) - rank(b));
}

/**
 * The slot a delegation means. A bare role takes its first slot, so a caller
 * does not need to know the fleet. Only for running: editing needs the exact name.
 */
export function resolveDelegationSlot<T>(profiles: Record<string, T>, requestedName: string): ReturnType<typeof resolveAgentProfile<T>> {
	const exact = resolveAgentProfile(profiles, requestedName);
	if (exact) return exact;
	const [first] = slotsNamed(profiles, requestedName);
	return first ? { resolvedName: first, profile: profiles[first], aliasedFrom: requestedName } : null;
}

export function createFleet(options: {
	name: string;
	fromFleet?: string;
	empty?: boolean;
	description?: string;
	migrateAliases?: boolean;
	activate?: boolean;
}): FleetSummary {
	return withHomeLock(() => {
		ensureIduDirectories();
		const slug = normalizeFleetSlug(options.name);
		if (slug === DEFAULT_FLEET_NAME) {
			throw new Error(`"${DEFAULT_FLEET_NAME}" es el perfil base del sistema y ya existe.`);
		}
		const filePath = getFleetFilePath(slug);
		if (existsSync(filePath)) {
			throw new Error(`El perfil "${slug}" ya existe en ${filePath}.`);
		}

		let baseConfig: ProfilesConfig;
		if (options.empty) {
			baseConfig = {
				name: slug,
				...(options.description ? { description: options.description } : {}),
				replaceDefaults: true,
				profiles: {},
				updatedAt: new Date().toISOString(),
			};
		} else {
			const source = resolveUsableFleet({ fleet: options.fromFleet });
			const clonedProfiles: Record<string, IduProfile> = {};
			for (const [k, v] of Object.entries(source.config.profiles)) {
				clonedProfiles[k] = { ...v };
			}
			const rawCfg: ProfilesConfig = {
				name: slug,
				description: options.description ?? `Copia de ${source.fleetName}`,
				replaceDefaults: source.config.replaceDefaults ?? true,
				profiles: clonedProfiles,
				updatedAt: new Date().toISOString(),
			};
			baseConfig = options.migrateAliases ? migrateProfilesToCanonicalSlots(rawCfg).migrated : rawCfg;
		}

		mkdirSync(getIduFleetsDir(), { recursive: true });
		writeJsonAtomic(filePath, baseConfig);

		if (options.activate) {
			useFleet(slug);
		}

		const registry = readFleetRegistry();
		return {
			name: slug,
			path: filePath,
			isActive: (registry.activeFleet ?? DEFAULT_FLEET_NAME) === slug,
			isDefault: false,
			agentCount: Object.keys(baseConfig.profiles).length,
			replaceDefaults: Boolean(baseConfig.replaceDefaults),
			description: baseConfig.description,
			updatedAt: baseConfig.updatedAt,
		};
	});
}

/**
 * Sets or clears (`null`) a fleet's data tier. Returns the slots whose model the
 * tier forbids: they stay in the file, and dispatch refuses them until changed.
 */
export function setFleetTier(
	name: string,
	tier: DataTier | null,
): { fleetName: string; tier: DataTier | null; blockedSlots: Array<{ slot: string; reason: string }> } {
	return withHomeLock(() => {
		const { slug, filePath, config } = readNamedFleetOrThrow(name);
		if (!existsSync(filePath)) throw new Error(`La flota "${slug}" todavía no tiene archivo en ${filePath}. Créalo con: idu-pi setup profiles-init`);
		const raw = readSettingsFile(filePath) as unknown as ProfilesConfig;
		delete raw.tier;
		writeJsonAtomic(filePath, { ...raw, ...(tier ? { tier } : {}), updatedAt: new Date().toISOString() });
		return { fleetName: slug, tier, blockedSlots: tier ? listBlockedSlots(config, tier) : [] };
	});
}

/**
 * The tier a fleet file declares, read apart from its slots: a damaged file
 * falls back to the default slots, and its tier must not vanish with them.
 */
export function readDeclaredTier(filePath: string): { tier?: unknown; damaged?: boolean } {
	if (!existsSync(filePath)) return {};
	try {
		return { tier: readSettingsFile(filePath).tier };
	} catch {
		return /"tier"\s*:/.test(readFileSync(filePath, "utf8")) ? { damaged: true } : {};
	}
}

/** Every global fleet with the tier its file declares. */
export function listDeclaredTiers(): Array<{ name: string; path: string; tier?: unknown; damaged?: boolean }> {
	const dir = getIduFleetsDir();
	const named = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
	return [
		{ name: DEFAULT_FLEET_NAME, path: getIduProfilesPath() },
		...named.map((f) => ({ name: f.slice(0, -5), path: join(dir, f) })).filter((f) => f.name !== DEFAULT_FLEET_NAME),
	].map((fleet) => ({ ...fleet, ...readDeclaredTier(fleet.path) }));
}

/** Slots whose model the tier forbids. */
export function listBlockedSlots(config: ProfilesConfig, tier: DataTier): Array<{ slot: string; reason: string }> {
	return Object.entries(config.profiles).flatMap(([slot, profile]) => {
		const reason = tierModelRefusal(profile, tier);
		return reason ? [{ slot, reason }] : [];
	});
}

export function useFleet(name: string): { activeFleet: string; summary: FleetSummary } {
	return withHomeLock(() => {
		const loaded = readNamedFleetOrThrow(name);
		const registry = readFleetRegistry();
		if (loaded.slug === DEFAULT_FLEET_NAME) {
			delete registry.activeFleet;
		} else {
			registry.activeFleet = loaded.slug;
		}
		writeFleetRegistry(registry);
		return {
			activeFleet: loaded.slug,
			summary: {
				name: loaded.slug,
				path: loaded.filePath,
				isActive: true,
				isDefault: loaded.slug === DEFAULT_FLEET_NAME,
				agentCount: Object.keys(loaded.config.profiles).length,
				replaceDefaults: Boolean(loaded.config.replaceDefaults),
				description: loaded.config.description,
				updatedAt: loaded.config.updatedAt,
			},
		};
	});
}

export function bindProjectFleet(name: string, workingDir: string): { fleetName: string; projectPath: string } {
	return withHomeLock(() => {
		const loaded = readNamedFleetOrThrow(name);
		const key = normalizeProjectPathKey(workingDir);
		const registry = readFleetRegistry();
		registry.projectBindings = { ...(registry.projectBindings ?? {}), [key]: loaded.slug };
		writeFleetRegistry(registry);
		return { fleetName: loaded.slug, projectPath: resolve(workingDir) };
	});
}

export function unbindProjectFleet(workingDir: string): { removed: boolean; projectPath: string } {
	return withHomeLock(() => {
		const key = normalizeProjectPathKey(workingDir);
		const registry = readFleetRegistry();
		const had = Boolean(registry.projectBindings && key in registry.projectBindings);
		if (registry.projectBindings) {
			delete registry.projectBindings[key];
			if (Object.keys(registry.projectBindings).length === 0) {
				delete registry.projectBindings;
			}
		}
		writeFleetRegistry(registry);
		return { removed: had, projectPath: resolve(workingDir) };
	});
}

export function renameFleet(oldName: string, newName: string): FleetSummary {
	return withHomeLock(() => {
		const oldSlug = normalizeFleetSlug(oldName);
		const newSlug = normalizeFleetSlug(newName);
		if (oldSlug === DEFAULT_FLEET_NAME || newSlug === DEFAULT_FLEET_NAME) {
			throw new Error(`No se puede renombrar hacia o desde "${DEFAULT_FLEET_NAME}".`);
		}
		const oldPath = getFleetFilePath(oldSlug);
		const newPath = getFleetFilePath(newSlug);
		if (!existsSync(oldPath)) {
			throw new Error(`El perfil "${oldSlug}" no existe.`);
		}
		if (existsSync(newPath)) {
			throw new Error(`Ya existe un perfil llamado "${newSlug}".`);
		}
		// Everything that can refuse goes before the first write.
		const registry = readFleetRegistry();
		const { config: cfg } = readNamedFleetOrThrow(oldSlug);
		cfg.updatedAt = new Date().toISOString();
		// The file is kept as the user wrote it, without the slots that were only read from the defaults.
		writeJsonAtomic(newPath, { ...readSettingsFile(oldPath), name: newSlug, updatedAt: cfg.updatedAt });
		rmSync(oldPath, { force: true });

		if (registry.activeFleet === oldSlug) {
			registry.activeFleet = newSlug;
		}
		if (registry.projectBindings) {
			for (const [k, v] of Object.entries(registry.projectBindings)) {
				if (v === oldSlug) registry.projectBindings[k] = newSlug;
			}
		}
		writeFleetRegistry(registry);

		return {
			name: newSlug,
			path: newPath,
			isActive: (registry.activeFleet ?? DEFAULT_FLEET_NAME) === newSlug,
			isDefault: false,
			agentCount: Object.keys(cfg.profiles).length,
			replaceDefaults: Boolean(cfg.replaceDefaults),
			description: cfg.description,
			updatedAt: cfg.updatedAt,
		};
	});
}

export function deleteFleet(name: string): { deleted: string; activeFleet: string } {
	return withHomeLock(() => {
		const slug = normalizeFleetSlug(name);
		if (slug === DEFAULT_FLEET_NAME) {
			throw new Error(`No se puede eliminar el perfil base "${DEFAULT_FLEET_NAME}".`);
		}
		const filePath = getFleetFilePath(slug);
		if (!existsSync(filePath)) {
			throw new Error(`El perfil "${slug}" no existe.`);
		}
		// Read first: a damaged registry stops before the file is gone.
		const registry = readFleetRegistry();
		rmSync(filePath, { force: true });

		if (registry.activeFleet === slug) {
			delete registry.activeFleet;
		}
		if (registry.projectBindings) {
			for (const [k, v] of Object.entries(registry.projectBindings)) {
				if (v === slug) delete registry.projectBindings[k];
			}
			if (Object.keys(registry.projectBindings).length === 0) {
				delete registry.projectBindings;
			}
		}
		writeFleetRegistry(registry);

		return {
			deleted: slug,
			activeFleet: registry.activeFleet ?? DEFAULT_FLEET_NAME,
		};
	});
}

export interface ParsedModelSpec {
	raw: string;
	provider: string | null;
	modelId: string;
	display: string;
	effortSuffix?: ReasoningEffort;
}

/**
 * Parses manual or catalog model specs such as:
 * - `nan/kimi-k3.1-pro`
 * - `custom_provider:nan/kimi-k3.1-pro`
 * - `openai/gpt-6.1-terra`
 * - `anthropic/opus` or `opus`
 * - `openrouter/qwen/qwen3-coder:free`
 * - `opencode-go/deepseek-v4.1-flash#max`
 */
export function parseModelSpec(rawInput: string, fallbackProvider?: string | null): ParsedModelSpec {
	const trimmed = rawInput.trim();
	if (!trimmed) {
		throw new Error("El modelo no puede estar vacío.");
	}
	const stripped = stripEffortVariantSuffix(trimmed);
	const effortSuffix = stripped.effortSuffix;
	const unwrapped = stripped.model.replace(/^custom_provider:/i, "");
	const slashIdx = unwrapped.indexOf("/");
	if (slashIdx !== -1) {
		const provider = unwrapped.slice(0, slashIdx).trim().toLowerCase();
		const modelId = unwrapped.slice(slashIdx + 1).trim();
		if (!modelId) {
			throw new Error(`Formato de modelo inválido: "${rawInput}".`);
		}
		return {
			raw: trimmed,
			provider,
			modelId,
			display: `${provider}/${modelId}`,
			...(effortSuffix ? { effortSuffix } : {}),
		};
	}

	const lower = unwrapped.toLowerCase();
	let inferredProvider = fallbackProvider?.trim().toLowerCase() || null;
	if (!inferredProvider) {
		if (lower === "opus" || lower === "sonnet" || lower === "haiku" || lower.startsWith("claude-")) {
			inferredProvider = "anthropic";
		} else if (lower.startsWith("gemini-")) {
			inferredProvider = "antigravity";
		} else if (lower.startsWith("gpt-")) {
			inferredProvider = "openai";
		}
	}

	return {
		raw: trimmed,
		provider: inferredProvider,
		modelId: unwrapped,
		display: inferredProvider ? `${inferredProvider}/${unwrapped}` : unwrapped,
		...(effortSuffix ? { effortSuffix } : {}),
	};
}

export interface HarnessCompatibilityOptions {
	homeDir?: string;
	env?: NodeJS.ProcessEnv;
	/** Where the ping cache lives; defaults to IDU_HOME. */
	iduHome?: string;
	/** Clock for the ping cache TTL; tests inject it. */
	now?: number;
	/** Set false to ignore ping evidence and apply only the static rules. */
	useEvidence?: boolean;
}

export interface FormattedHarnessProfileFields {
	harness: string;
	provider?: string;
	model: string;
	streams: boolean;
}

const GATEWAY_PROVIDER_SET = new Set(["xiaomi", "deepseek", "command-code", "commandcode"]);

function stripJsonCommentsAndCommas(input: string): string {
	let out = "";
	let inString = false;
	let escaped = false;
	let i = 0;
	while (i < input.length) {
		const ch = input[i];
		const next = input[i + 1];
		if (inString) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inString = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === "/" && next === "/") {
			while (i < input.length && input[i] !== "\n") i++;
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out.replace(/,\s*([}\]])/g, "$1");
}

function readJsoncObject(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		const parsed = JSON.parse(stripJsonCommentsAndCommas(readFileSync(filePath, "utf8")));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function extractAuthSecret(entry: unknown, env: NodeJS.ProcessEnv): string | null {
	if (typeof entry === "string" && entry.trim()) {
		const raw = entry.trim();
		const curlyEnv = raw.match(/^\{env:([A-Z0-9_]+)\}$/i);
		if (curlyEnv) return env[curlyEnv[1]]?.trim() || null;
		if (raw.startsWith("env:") || /^\$\{?[A-Z0-9_]+\}?$/.test(raw)) {
			const envName = raw.replace(/^env:/, "").replace(/^\$\{?|\}?$/g, "");
			return env[envName]?.trim() || null;
		}
		return raw;
	}
	if (entry && typeof entry === "object") {
		const rec = entry as Record<string, unknown>;
		for (const field of ["key", "apiKey", "token", "access", "api_key"]) {
			const resolved = extractAuthSecret(rec[field], env);
			if (resolved) return resolved;
		}
	}
	return null;
}

function resolveOpenCodeGatewayRoute(
	prov: string,
	modelId: string,
	homeDir: string,
	env: NodeJS.ProcessEnv,
): { compatible: boolean; reason?: string; formattedModel?: string } {
	const ocCfg =
		readJsoncObject(join(homeDir, ".config", "opencode", "opencode.jsonc")) ??
		readJsoncObject(join(homeDir, ".config", "opencode", "opencode.json"));
	const ocAuth = readJsoncObject(join(homeDir, ".local", "share", "opencode", "auth.json"));
	const cfgProviders = (ocCfg?.provider as Record<string, unknown> | undefined) ?? {};
	const isWrapperProv = prov === "command-code" || prov === "commandcode";
	const gatewayId = isWrapperProv ? modelId : `${prov}/${modelId}`;

	// 1. Direct provider configured in OpenCode (when caller named e.g. deepseek/* or xiaomi/* directly).
	if (!isWrapperProv) {
		const directAuth = ocAuth?.[prov];
		const directRec = directAuth && typeof directAuth === "object" ? (directAuth as Record<string, unknown>) : null;
		const expires = typeof directRec?.expires === "number" ? directRec.expires : null;
		const expired = expires !== null && expires < Date.now();
		const directDef = cfgProviders[prov] as Record<string, unknown> | undefined;
		const directOpts = (directDef?.options as Record<string, unknown> | undefined) ?? {};
		const directKey = !expired ? (extractAuthSecret(directAuth, env) ?? extractAuthSecret(directOpts, env)) : null;
		if (directKey || (!expired && Boolean(directDef?.options && typeof directOpts.baseURL === "string" && /^https?:\/\/(?:127\.0\.0\.1|localhost)/i.test(directOpts.baseURL)))) {
			const modelsMap = directDef?.models as Record<string, unknown> | undefined;
			const keys = modelsMap && typeof modelsMap === "object" ? Object.keys(modelsMap) : [];
			if (keys.length === 0 || keys.includes(modelId)) {
				return { compatible: true, formattedModel: `${prov}/${modelId}` };
			}
		}
	}

	// 2. Command Code gateway provider inside OpenCode (`provider.commandcode`).
	const ccDef = cfgProviders.commandcode as Record<string, unknown> | undefined;
	if (!ccDef || typeof ccDef !== "object") {
		return {
			compatible: false,
			reason: `opencode no tiene proveedor "${prov}" ni gateway "commandcode" configurado (usa CLI cmdc).`,
		};
	}

	const opts = (ccDef.options as Record<string, unknown> | undefined) ?? {};
	const npmPkg = typeof ccDef.npm === "string" ? ccDef.npm : "";
	const baseUrl = typeof opts.baseURL === "string" ? opts.baseURL : "";
	if (npmPkg === "@ai-sdk/anthropic" && /commandcode\.ai/i.test(baseUrl)) {
		return {
			compatible: false,
			reason: "opencode/commandcode usa @ai-sdk/anthropic incompatible con gateway commandcode (usa CLI cmdc).",
		};
	}

	// A key that differs from ~/.commandcode/auth.json is not stale: each Command Code
	// login creates its own named key and older keys stay valid. Only a missing key blocks.
	const ocCcKey = extractAuthSecret(opts, env) ?? extractAuthSecret(ocAuth?.commandcode, env);
	if (!ocCcKey && !ocAuth?.commandcode) {
		return {
			compatible: false,
			reason: `opencode/commandcode sin token activo; usa CLI cmdc.`,
		};
	}

	const modelsMap = ccDef.models as Record<string, unknown> | undefined;
	if (modelsMap && typeof modelsMap === "object" && Object.keys(modelsMap).length > 0) {
		if (!(gatewayId in modelsMap)) {
			return {
				compatible: false,
				reason: `opencode/commandcode no declara "${gatewayId}" en opencode.jsonc (usa CLI cmdc).`,
			};
		}
	}

	return { compatible: true, formattedModel: `commandcode/${gatewayId}` };
}

function resolvePiGatewayRoute(
	prov: string,
	modelId: string,
	homeDir: string,
	env: NodeJS.ProcessEnv,
): { compatible: boolean; reason?: string; provider?: string; formattedModel?: string } {
	const piModels = readJsoncObject(join(homeDir, ".pi", "agent", "models.json"));
	const piAuth = readJsoncObject(join(homeDir, ".pi", "agent", "auth.json"));
	const providersRoot = (piModels?.providers as Record<string, unknown> | undefined) ?? {};
	const isWrapperProv = prov === "command-code" || prov === "commandcode";
	const gatewayId = isWrapperProv ? modelId : `${prov}/${modelId}`;

	// 1. Direct provider configured in Pi (`models.json` + auth).
	if (!isWrapperProv) {
		const directDef = providersRoot[prov] as { apiKey?: unknown; models?: Array<{ id?: string }> } | undefined;
		const directKey = extractAuthSecret(piAuth?.[prov], env) ?? extractAuthSecret(directDef?.apiKey, env);
		if (directDef && directKey) {
			const hasModel = !Array.isArray(directDef.models) || directDef.models.length === 0 || directDef.models.some((m) => m?.id === modelId);
			if (hasModel) {
				return { compatible: true, provider: prov, formattedModel: modelId };
			}
		}
	}

	// 2. Command Code gateway provider inside Pi (`providers.commandcode`).
	const ccDef = providersRoot.commandcode as { apiKey?: unknown; models?: Array<{ id?: string }> } | undefined;
	if (!ccDef || typeof ccDef !== "object") {
		return {
			compatible: false,
			reason: `pi no tiene proveedor "${prov}" ni gateway "commandcode" configurado (usa CLI cmdc).`,
		};
	}

	// A different key is not a stale key (see resolveOpenCodeGatewayRoute); only a missing key blocks.
	const piCcKey = extractAuthSecret(piAuth?.commandcode, env) ?? extractAuthSecret(ccDef.apiKey, env);
	if (!piCcKey && !piAuth?.commandcode) {
		return {
			compatible: false,
			reason: "pi/commandcode sin credenciales activas; usa CLI cmdc.",
		};
	}

	if (Array.isArray(ccDef.models) && !ccDef.models.some((m) => m?.id === gatewayId)) {
		return {
			compatible: false,
			reason: `pi/commandcode no declara "${gatewayId}" en ~/.pi/agent/models.json (usa CLI cmdc).`,
		};
	}

	return { compatible: true, provider: "commandcode", formattedModel: gatewayId };
}

/** Converts canonical `{ provider, modelId }` into exact CLI-specific `{ provider?, model, streams }` fields. */
export function formatProfileFieldsForHarness(
	rawHarness: string,
	spec: ParsedModelSpec,
	options?: HarnessCompatibilityOptions,
): FormattedHarnessProfileFields {
	const harness = canonicalHarnessName(rawHarness.trim().toLowerCase());
	const prov = spec.provider?.toLowerCase() ?? null;
	const id = spec.modelId;
	const env = options?.env ?? process.env;

	switch (harness) {
		case "claude":
			return { harness: "claude", provider: "anthropic", model: id, streams: true };
		case "antigravity":
			return { harness: "antigravity", model: id, streams: true };
		case "pi":
		case "gentle-shell":
		case "qwen":
			if (harness === "pi" && prov && GATEWAY_PROVIDER_SET.has(prov)) {
				if (options?.homeDir) {
					const route = resolvePiGatewayRoute(prov, id, options.homeDir, env);
					if (route.compatible && route.provider && route.formattedModel) {
						return { harness: "pi", provider: route.provider, model: route.formattedModel, streams: false };
					}
				}
				if (prov === "command-code" || prov === "commandcode") {
					return { harness: "pi", provider: "commandcode", model: id, streams: false };
				}
			}
			return {
				harness,
				...(prov ? { provider: prov } : {}),
				model: id,
				streams: false,
			};
		case "opencode":
			if (prov === "nan") {
				return { harness: "opencode", provider: "nan", model: id, streams: false };
			}
			if (prov && GATEWAY_PROVIDER_SET.has(prov)) {
				if (options?.homeDir) {
					const route = resolveOpenCodeGatewayRoute(prov, id, options.homeDir, env);
					if (route.compatible && route.formattedModel) {
						return { harness: "opencode", model: route.formattedModel, streams: false };
					}
				}
				if (prov === "command-code" || prov === "commandcode") {
					return { harness: "opencode", model: `commandcode/${id}`, streams: false };
				}
			}
			return {
				harness: "opencode",
				model: prov ? `${prov}/${id}` : id,
				streams: false,
			};
		case "mcode":
			if (!prov) {
				return { harness: "mcode", model: id, streams: false };
			}
			if (prov === "minimax") {
				return { harness: "mcode", model: `minimax/${id}`, streams: false };
			}
			return {
				harness: "mcode",
				model: `custom_provider:${prov}/${id}`,
				streams: false,
			};
		case "kimi":
			return {
				harness,
				model: prov ? `${prov}/${id}` : id,
				streams: false,
			};
		case "commandcode":
			if (prov === "commandcode" || prov === "command-code") {
				return { harness, model: id, streams: false };
			}
			return {
				harness,
				model: prov ? `${prov}/${id}` : id,
				streams: false,
			};
		case "codex":
			return {
				harness: "codex",
				...(prov ? { provider: prov } : {}),
				model: id,
				streams: false,
			};
		default:
			return {
				harness,
				...(prov ? { provider: prov } : {}),
				model: id,
				streams: false,
			};
	}
}

export interface HarnessCompatibilityInfo {
	harness: string;
	compatible: boolean;
	available: boolean;
	reason?: string;
	/** ping: a real call decided it (see harness-ping-cache); rules: the static rules did. */
	evidence?: "ping" | "rules";
	/** When the deciding ping ran. */
	checkedAt?: string;
	/** The static rules rejected the pair and no ping has confirmed it either way. */
	unverified?: boolean;
}

/**
 * Fresh ping evidence wins over the static rules in both directions: a real
 * call that worked proves the route, and one that failed disproves it. Without
 * evidence the static rules decide, and a rejection is marked unverified so
 * readers can offer `idu-pi fleet ping` instead of a flat INCOMPATIBLE.
 */
export function checkHarnessModelCompatibility(
	rawHarness: string,
	spec: ParsedModelSpec,
	available = true,
	options?: HarnessCompatibilityOptions,
): HarnessCompatibilityInfo {
	const byRules = checkHarnessModelCompatibilityByRules(rawHarness, spec, available, options);
	if (options?.useEvidence !== false) {
		const hit = readPingEvidence(byRules.harness, spec, { iduHome: options?.iduHome, now: options?.now });
		if (hit) {
			return hit.ok
				? { harness: byRules.harness, compatible: true, available, evidence: "ping", checkedAt: hit.checkedAt }
				: {
						harness: byRules.harness,
						compatible: false,
						available,
						reason: `el ping real falló: ${hit.reason ?? "sin detalle"}`,
						evidence: "ping",
						checkedAt: hit.checkedAt,
					};
		}
	}
	return byRules.compatible
		? { ...byRules, evidence: "rules" }
		: { ...byRules, evidence: "rules", unverified: true };
}

function checkHarnessModelCompatibilityByRules(
	rawHarness: string,
	spec: ParsedModelSpec,
	available: boolean,
	options?: HarnessCompatibilityOptions,
): HarnessCompatibilityInfo {
	const harness = canonicalHarnessName(rawHarness.trim().toLowerCase());
	const prov = spec.provider?.toLowerCase() ?? null;
	const modelLower = spec.modelId.toLowerCase();
	const env = options?.env ?? process.env;

	if (prov === "nan") {
		if (harness === "claude") {
			return {
				harness,
				compatible: false,
				available,
				reason: "Claude Code solo habla Anthropic /v1/messages; no soporta Nan.",
			};
		}
		if (harness === "antigravity") {
			return {
				harness,
				compatible: false,
				available,
				reason: "Antigravity (agy) usa OAuth propio; no acepta BYOK Nan.",
			};
		}
		return { harness, compatible: true, available };
	}

	if (prov === "anthropic") {
		if (harness === "claude" || harness === "opencode") {
			return { harness, compatible: true, available };
		}
		return {
			harness,
			compatible: false,
			available,
			reason: `${harness} no enruta proveedor anthropic nativo.`,
		};
	}

	if (prov === "antigravity") {
		return harness === "antigravity"
			? { harness, compatible: true, available }
			: { harness, compatible: false, available, reason: "Los modelos antigravity corren solo en agy." };
	}

	if (prov === "openai" || prov === "openai-codex") {
		if (harness === "opencode" || harness === "codex" || harness === "pi" || harness === "commandcode") {
			return { harness, compatible: true, available };
		}
		return {
			harness,
			compatible: false,
			available,
			reason: `${harness} no soporta proveedor ${prov}.`,
		};
	}

	if (prov === "minimax") {
		if (harness === "mcode" && /minimax-m3\.1-flash/i.test(modelLower)) {
			return {
				harness,
				compatible: false,
				available,
				reason: "mcode restringe la ruta nativa minimax-m3.1-flash; usá cmdc.",
			};
		}
		if (harness === "mcode" || harness === "commandcode" || harness === "pi" || harness === "opencode") {
			return { harness, compatible: true, available };
		}
		return { harness, compatible: false, available, reason: `${harness} no enruta minimax nativo.` };
	}

	if (prov && GATEWAY_PROVIDER_SET.has(prov)) {
		if (harness === "commandcode") {
			return { harness, compatible: true, available };
		}
		if (harness === "opencode") {
			if (!options?.homeDir) {
				return {
					harness,
					compatible: false,
					available,
					reason: `opencode requiere proveedor "${prov}" o gateway "commandcode" activo (usá CLI cmdc).`,
				};
			}
			const route = resolveOpenCodeGatewayRoute(prov, spec.modelId, options.homeDir, env);
			return route.compatible
				? { harness, compatible: true, available }
				: { harness, compatible: false, available, reason: route.reason };
		}
		if (harness === "pi") {
			if (!options?.homeDir) {
				return {
					harness,
					compatible: false,
					available,
					reason: `pi requiere proveedor "${prov}" o gateway "commandcode" activo (usá CLI cmdc).`,
				};
			}
			const route = resolvePiGatewayRoute(prov, spec.modelId, options.homeDir, env);
			return route.compatible
				? { harness, compatible: true, available }
				: { harness, compatible: false, available, reason: route.reason };
		}
		return { harness, compatible: false, available, reason: `${harness} no enruta gateway ${prov}.` };
	}

	if (prov === "openrouter" || prov === "groq" || prov === "nvidia") {
		if (harness === "pi" || (prov === "openrouter" && harness === "opencode")) {
			return { harness, compatible: true, available };
		}
		return { harness, compatible: false, available, reason: `${harness} no tiene soporte directo para ${prov}.` };
	}

	return { harness, compatible: true, available };
}

export function listCompatibleHarnessesForModel(
	spec: ParsedModelSpec,
	installedClis: Array<{ name: string; available: boolean }>,
	options?: HarnessCompatibilityOptions,
): HarnessCompatibilityInfo[] {
	const byName = new Map(installedClis.map((c) => [canonicalHarnessName(c.name), c.available]));
	return ALL_SUPPORTED_HARNESSES.map((harness) =>
		checkHarnessModelCompatibility(harness, spec, byName.get(harness) ?? false, options),
	);
}

const STALE_MODEL_RE =
	/\b(?:hy4|glm[\s-]?5\.3|deepseek|mimo|kimi[\s-]?k3|opus|sonnet|haiku|gemini|gpt-[0-9]|terra|sol|minimax)\b/i;

function formatOrdinalLabel(rank: number): string {
	if (rank <= 1) return "1º";
	return `${rank}º`;
}

function extractCleanCapabilityPhrase(role: string, existingDescription?: string): string {
	const fallback = ROLE_SLOT_DEFAULTS[role]?.concept ?? "ejecución especializada";
	if (!existingDescription?.trim()) return fallback;

	let body = existingDescription.replace(/^ROL\s+[^:(\r\n]+(?:\([^)]*\))?:\s*/i, "").trim();
	// Strip trailing runtime sentence like `pi + DeepSeek V4 Flash (nan)` or `opencode + deepseek-v4.1-flash · effort: max.`
	body = body
		.replace(/\s+(?:pi|opencode|mcode|kimi|qwen|gentle-shell|cmdc|commandcode|claude|codex|antigravity|agy)\s*\+\s+.+\.?\s*$/i, "")
		.trim();
	// Strip trailing parenthetical containing metrics, benchmark tags, or migration notes.
	body = body
		.replace(/\s*\((?:[^)]*(?:\d+%|\d+\.\d+s|tok|score|bench|migrado|test|manual|auto-optimize|effort|lane|suscripci)[^)]*)\)\.?\s*$/i, "")
		.trim()
		.replace(/\.+$/, "");

	if (!body || STALE_MODEL_RE.test(body)) {
		return fallback;
	}
	return body;
}

export interface DescriptionBenchmarkSummary {
	taskId: string;
	resolved: boolean;
	regressionsClean: boolean;
	durationMs: number;
	totalTokens: number | null;
	score: number;
	testedCount?: number;
	recommended?: boolean;
}

export function buildDynamicProfileDescription(params: {
	slotName: string;
	role: string;
	rank?: number;
	existingDescription?: string;
	harness: string;
	provider?: string;
	model?: string;
	effort?: ReasoningEffort;
	benchmark?: DescriptionBenchmarkSummary;
	manualNote?: string;
}): string {
	const canonicalRole = normalizeRoleLabel(params.role);
	const rank = params.rank && params.rank < 999 ? params.rank : extractRoleRank(params.existingDescription, params.slotName);
	const headerRank = rank < 999 ? ` (${formatOrdinalLabel(rank)})` : "";
	const header = `ROL ${canonicalRole.toUpperCase()}${headerRank}:`;
	const capability = extractCleanCapabilityPhrase(canonicalRole, params.existingDescription);

	const rawModel = (params.model ?? "default").replace(/^custom_provider:/, "");
	const modelDisplay =
		params.provider && !rawModel.startsWith(`${params.provider}/`)
			? `${rawModel} (${params.provider})`
			: rawModel;
	const effortTag =
		params.effort && !rawModel.toLowerCase().includes(`#${params.effort}`)
			? ` · effort: ${params.effort}`
			: "";
	const runtimeTag = `${params.harness} + ${modelDisplay}${effortTag}`;

	if (params.benchmark) {
		const b = params.benchmark;
		const statusLabel = b.resolved && b.regressionsClean ? "100%" : b.resolved ? "resuelto c/regresión" : "parcial";
		const sec = `${(b.durationMs / 1000).toFixed(1)}s`;
		const tok = b.totalTokens !== null ? `, ${Math.round(b.totalTokens / 1000)}k tok` : "";
		const rec =
			b.recommended && b.testedCount && b.testedCount > 1
				? `, recomendada entre ${b.testedCount} terminales`
				: b.recommended
					? ", terminal recomendada"
					: "";
		return `${header} ${capability} (${b.taskId}: ${statusLabel}, ${sec}${tok}, score ${b.score}${rec}). ${runtimeTag}.`;
	}

	const note = params.manualNote?.trim() || "configuración manual";
	return `${header} ${capability} (${note}). ${runtimeTag}.`;
}

/** Renames legacy model-anchored keys (`work-mimo`, etc.) to clean role-slot keys (`work-3`, etc.). */
export function migrateProfilesToCanonicalSlots(
	config: ProfilesConfig,
	options: { refreshDescriptions?: boolean } = {},
): { migrated: ProfilesConfig; renamed: Array<{ from: string; to: string }> } {
	const nextProfiles: Record<string, IduProfile> = {};
	const renamed: Array<{ from: string; to: string }> = [];

	for (const [key, prof] of Object.entries(config.profiles)) {
		const targetKey = LEGACY_AGENT_ALIASES[key] ?? key;
		if (targetKey !== key) {
			if (!nextProfiles[targetKey] && !config.profiles[targetKey]) {
				renamed.push({ from: key, to: targetKey });
			} else {
				// Avoid clobbering an already-present canonical key.
				nextProfiles[key] = { ...prof };
				continue;
			}
		}

		const copy: IduProfile = { ...prof };
		if (options.refreshDescriptions) {
			const role = inferProfileRole(targetKey, copy);
			const rank = extractRoleRank(copy.description, targetKey);
			const parsed = parseModelSpec(copy.model ?? "default", copy.provider);
			copy.description = buildDynamicProfileDescription({
				slotName: targetKey,
				role,
				rank,
				existingDescription: copy.description,
				harness: canonicalHarnessName(copy.harness),
				provider: parsed.provider ?? copy.provider,
				model: parsed.modelId,
				effort: copy.effort ?? parsed.effortSuffix,
				manualNote: "slot desacoplado de modelo",
			});
		}
		nextProfiles[targetKey] = copy;
	}

	return {
		migrated: {
			...config,
			profiles: nextProfiles,
			updatedAt: new Date().toISOString(),
		},
		renamed,
	};
}

/** Updates or creates one agent slot in a fleet file atomically, creating a timestamped backup first. */
export function upsertFleetAgent(params: {
	fleet?: string;
	workingDir?: string;
	slotName: string;
	profile: IduProfile;
	/** The slot this one takes the place of: both changes are one save, so the agent is never there twice nor missing. */
	replaces?: string;
	/** The change is of a slot that was there: if another window moved it meanwhile, it is not brought back. */
	mustExist?: boolean;
	backup?: boolean;
}): { fleetName: string; filePath: string; backupPath: string | null; slotName: string; profile: IduProfile } {
	return withHomeLock(() => {
		ensureIduDirectories();
		const resolved = resolveUsableFleet({ fleet: params.fleet, workingDir: params.workingDir });
		const rawOnDisk: ProfilesConfig = existsSync(resolved.filePath)
			? (readSettingsFile(resolved.filePath) as unknown as ProfilesConfig)
			: {
					...(resolved.fleetName !== DEFAULT_FLEET_NAME ? { name: resolved.fleetName } : {}),
					replaceDefaults: resolved.config.replaceDefaults ?? false,
					profiles: {},
				};

		// The tier gate also runs at dispatch; refusing here keeps a forbidden model
		// from being configured by mistake and only discovered later.
		if (isDataTier(rawOnDisk.tier)) {
			const refusal = tierModelRefusal(params.profile, rawOnDisk.tier);
			if (refusal) throw new Error(`No guardé "${params.slotName}" en la flota "${resolved.fleetName}": ${refusal}.`);
		}

		const kept = { ...(rawOnDisk.profiles ?? {}) };
		const comesWithIdupi = (slot: string): boolean => rawOnDisk.replaceDefaults !== true && DEFAULT_PROFILES.profiles[slot] !== undefined;
		if (params.mustExist && !kept[params.slotName] && !comesWithIdupi(params.slotName)) {
			throw new Error(`"${params.slotName}" ya no está en la flota "${resolved.fleetName}": no cambié nada.`);
		}
		if (params.replaces !== undefined && params.replaces !== params.slotName) {
			if (kept[params.slotName]) throw new Error(`"${params.slotName}" ya existe en la flota "${resolved.fleetName}": no lo reemplacé.`);
			// Without its entry, a slot that comes with idu-pi would be back with its factory settings.
			if (comesWithIdupi(params.replaces)) {
				throw new Error(`"${params.replaces}" viene de fábrica en la flota "${resolved.fleetName}" y volvería a aparecer: usa una flota propia (idu-pi fleet create <nombre>).`);
			}
			if (!kept[params.replaces]) throw new Error(`"${params.replaces}" ya no está en el archivo de la flota "${resolved.fleetName}": no cambié nada.`);
			delete kept[params.replaces];
		}

		let backupPath: string | null = null;
		if (params.backup !== false && existsSync(resolved.filePath)) {
			backupPath = `${resolved.filePath}.bak-${Date.now()}`;
			copyFileSync(resolved.filePath, backupPath);
		}

		const nextCfg: ProfilesConfig = {
			...rawOnDisk,
			profiles: {
				...kept,
				[params.slotName]: params.profile,
			},
			updatedAt: new Date().toISOString(),
		};
		writeJsonAtomic(resolved.filePath, nextCfg);
		return {
			fleetName: resolved.fleetName,
			filePath: resolved.filePath,
			backupPath,
			slotName: params.slotName,
			profile: params.profile,
		};
	});
}

export function deleteFleetAgent(params: {
	fleet?: string;
	workingDir?: string;
	slotName: string;
	backup?: boolean;
}): { fleetName: string; filePath: string; backupPath: string | null; removed: boolean } {
	return withHomeLock(() => {
		ensureIduDirectories();
		const resolved = resolveUsableFleet({ fleet: params.fleet, workingDir: params.workingDir });
		if (!existsSync(resolved.filePath)) {
			return { fleetName: resolved.fleetName, filePath: resolved.filePath, backupPath: null, removed: false };
		}
		const rawOnDisk = readSettingsFile(resolved.filePath) as unknown as ProfilesConfig;
		if (!rawOnDisk.profiles || !(params.slotName in rawOnDisk.profiles)) {
			return { fleetName: resolved.fleetName, filePath: resolved.filePath, backupPath: null, removed: false };
		}

		let backupPath: string | null = null;
		if (params.backup !== false) {
			backupPath = `${resolved.filePath}.bak-${Date.now()}`;
			copyFileSync(resolved.filePath, backupPath);
		}

		delete rawOnDisk.profiles[params.slotName];
		rawOnDisk.updatedAt = new Date().toISOString();
		writeJsonAtomic(resolved.filePath, rawOnDisk);
		return { fleetName: resolved.fleetName, filePath: resolved.filePath, backupPath, removed: true };
	});
}

/** Writes a project-local `.idu/fleet` pointer file in `workingDir`. */
export function writeLocalFleetMarker(fleetName: string, workingDir: string): string {
	const loaded = readNamedFleetOrThrow(fleetName);
	const marker = join(resolve(workingDir), ".idu", "fleet");
	assertStaysInside(workingDir, marker);
	writeTextAtomic(marker, `${loaded.slug}\n`);
	return marker;
}

export function getCanonicalDefaultFallbackProfiles(): Record<string, IduProfile> {
	return { ...DEFAULT_PROFILES.profiles };
}

/** Migrates a fleet file on disk from legacy model-anchored keys (`work-mimo`, etc.) to canonical role slots (`work-3`, etc.) with backup. */
export function migrateFleetFile(options: {
	fleet?: string;
	workingDir?: string;
	refreshDescriptions?: boolean;
} = {}): {
	fleetName: string;
	filePath: string;
	backupPath: string | null;
	renamed: Array<{ from: string; to: string }>;
} {
	return withHomeLock(() => {
		ensureIduDirectories();
		const resolved = resolveUsableFleet({ fleet: options.fleet, workingDir: options.workingDir });
		const rawOnDisk: ProfilesConfig = existsSync(resolved.filePath)
			? (readSettingsFile(resolved.filePath) as unknown as ProfilesConfig)
			: resolved.config;

		const { migrated, renamed } = migrateProfilesToCanonicalSlots(rawOnDisk, {
			refreshDescriptions: options.refreshDescriptions,
		});
		if (renamed.length === 0 && !options.refreshDescriptions) {
			return {
				fleetName: resolved.fleetName,
				filePath: resolved.filePath,
				backupPath: null,
				renamed: [],
			};
		}

		let backupPath: string | null = null;
		if (existsSync(resolved.filePath)) {
			backupPath = `${resolved.filePath}.bak-${Date.now()}`;
			copyFileSync(resolved.filePath, backupPath);
		}
		writeJsonAtomic(resolved.filePath, migrated);
		return {
			fleetName: resolved.fleetName,
			filePath: resolved.filePath,
			backupPath,
			renamed,
		};
	});
}
