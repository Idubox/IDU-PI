import { readPackageVersion } from "./version.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { IduConfig, ProfilesConfig } from "./types.js";

export const IDU_HOME = process.env.IDU_HOME || join(homedir(), ".idu");
export const IDU_CONFIG_PATH = join(IDU_HOME, "config.json");

/**
 * Runtime-resolvable home path: unlike IDU_HOME (fixed at import time),
 * this re-reads IDU_HOME from the environment on every call, so tests and
 * embedded callers can isolate the home directory per invocation.
 */
export function getIduHome(): string {
	return process.env.IDU_HOME || IDU_HOME;
}

/** Runtime-resolvable config path honoring live `IDU_HOME` overrides. */
export function getIduConfigPath(): string {
	return join(getIduHome(), "config.json");
}

/** Runtime-resolvable profiles path honoring live `IDU_HOME` overrides. */
export function getIduProfilesPath(): string {
	return join(getIduHome(), "profiles.json");
}

export const IDU_PROFILES_PATH = join(IDU_HOME, "profiles.json");
export const IDU_RUNTIME_DIR = join(IDU_HOME, "runtime");
export const IDU_SESSIONS_DIR = join(IDU_HOME, "sessions");
export const IDU_LOCKS_DIR = join(IDU_HOME, "locks");
export const IDU_LOGS_DIR = join(IDU_HOME, "logs");

export function ensureIduDirectories(): void {
	const home = getIduHome();
	const dirs = [
		home,
		join(home, "runtime"),
		join(home, "sessions"),
		join(home, "locks"),
		join(home, "logs"),
	];
	for (const dir of dirs) {
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
	}
}

export const DEFAULT_PROFILES: ProfilesConfig = {
	replaceDefaults: true,
	profiles: {
		"work-1": {
			harness: "opencode",
			model: "opencode-go/deepseek-v4.1-flash",
			permissions: "workspace",
			description: "ROL TRABAJO (1º): implementación de código, fixes y refactors (effort max). opencode + opencode-go/deepseek-v4.1-flash · effort: max.",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
			effort: "max",
		},
		"work-2": {
			harness: "commandcode",
			model: "command-code/deepseek/deepseek-v4.1-flash",
			permissions: "workspace",
			description: "ROL TRABAJO (2º): implementación rápida en código y terminal (slot desacoplado de modelo) (tb-01-log-forensics: 100%, 56.8s, 145k tok, score 95.38, recomendada entre 3 terminales). commandcode + command-code/deepseek/deepseek-v4.1-flash · effort: high.",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
			effort: "high",
		},
		"work-3": {
			harness: "opencode",
			model: "opencode-go/deepseek-v4.1-flash",
			permissions: "workspace",
			description: "ROL TRABAJO (3º): implementación de código, fixes y refactors (slot desacoplado de modelo) (effort high). opencode + opencode-go/deepseek-v4.1-flash · effort: high.",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
			effort: "high",
		},
		"audit-1": {
			harness: "antigravity",
			model: "gemini-4-argon-high",
			permissions: "read-only",
			description: "ROL AUDITORÍA (1º): auditoría cruzada multimodal independiente (slot desacoplado de modelo). antigravity + gemini-4-argon-high (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"audit-2": {
			harness: "antigravity",
			model: "claude-opus-5-5-high",
			permissions: "read-only",
			description: "ROL AUDITORÍA (2º): revisión adversarial de bugs, seguridad y concurrencia (slot desacoplado de modelo). antigravity + claude-opus-5-5-high (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"audit-3": {
			harness: "commandcode",
			model: "xiaomi/mimo-v2.6-pro",
			permissions: "read-only",
			description: "ROL AUDITORÍA (3º): auditoría rápida y económica (slot desacoplado de modelo) (audit-01-security-race: 100%, 106.9s, 57k tok, score 86.1, terminal recomendada). commandcode + xiaomi/mimo-v2.6-pro.",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"audit-4": {
			harness: "pi",
			provider: "nan",
			model: "hy4",
			permissions: "read-only",
			description: "ROL AUDITORÍA (4º): revisión adversarial de bugs, seguridad y concurrencia (slot desacoplado de modelo). pi + hy4 (nan).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"audit-5": {
			harness: "pi",
			provider: "nan",
			model: "kimi-k3.1-pro",
			permissions: "read-only",
			description: "ROL AUDITORÍA (5º): revisión adversarial de bugs, seguridad y concurrencia (slot desacoplado de modelo). pi + kimi-k3.1-pro (nan).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"design-1": {
			harness: "antigravity",
			model: "gemini-4-hydrogen-xhigh",
			permissions: "workspace",
			description: "ROL DISEÑO (1º): diseñador IDUPI — interfaces HTML/3D, UI, motion y composición (slot desacoplado de modelo). antigravity + gemini-4-hydrogen-xhigh (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"design-2": {
			harness: "antigravity",
			model: "gemini-4-neon-xhigh",
			permissions: "workspace",
			description: "ROL DISEÑO (2º): diseñador de video — storyboard, motion, composición y render de video (slot desacoplado de modelo). antigravity + gemini-4-neon-xhigh (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"arch-1": {
			harness: "antigravity",
			model: "gemini-4-argon-high",
			permissions: "read-only",
			description: "ROL ARQUITECTURA (1º): revisión arquitectónica multimodal (slot desacoplado de modelo). antigravity + gemini-4-argon-high (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"arch-2": {
			harness: "antigravity",
			model: "claude-opus-5-5-high",
			permissions: "read-only",
			description: "ROL ARQUITECTURA (2º): diseño arquitectónico, revisión de contratos y blast radius (slot desacoplado de modelo). antigravity + claude-opus-5-5-high (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"arch-3": {
			harness: "opencode",
			model: "openai/gpt-6.1-sol",
			permissions: "read-only",
			description: "ROL ARQUITECTURA (3º): diseño arquitectónico, revisión de contratos y blast radius (slot desacoplado de modelo). opencode + gpt-6.1-sol (openai).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"arch-4": {
			harness: "pi",
			provider: "nan",
			model: "kimi-k3.1-pro",
			permissions: "read-only",
			description: "ROL ARQUITECTURA (4º): análisis estructural y contratos (slot desacoplado de modelo). pi + kimi-k3.1-pro (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 300000,
			hardCapMs: 7200000,
		},
		"consult-1": {
			harness: "opencode",
			model: "openai/gpt-6.1-terra",
			permissions: "read-only",
			description: "ROL CONSULTAS (1º): consultas técnicas complejas y dictámenes de tradeoffs (slot desacoplado de modelo). opencode + gpt-6.1-terra (openai).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"consult-2": {
			harness: "commandcode",
			model: "xiaomi/mimo-v2.6-pro",
			permissions: "read-only",
			description: "ROL CONSULTAS (2º): consultas técnicas complejas y dictámenes de tradeoffs (slot desacoplado de modelo). commandcode + mimo-v2.6-pro (xiaomi).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"consult-3": {
			harness: "antigravity",
			model: "claude-opus-5-5-high",
			permissions: "read-only",
			description: "ROL CONSULTAS (3º): consultas técnicas complejas y dictámenes de tradeoffs (slot desacoplado de modelo). antigravity + claude-opus-5-5-high (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"consult-4": {
			harness: "antigravity",
			model: "gemini-4-hydrogen-xhigh",
			permissions: "read-only",
			description: "ROL CONSULTAS (4º): consultas técnicas complejas y dictámenes de tradeoffs (slot desacoplado de modelo). antigravity + gemini-4-hydrogen-xhigh (antigravity).",
			streams: true,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"explore-1": {
			harness: "pi",
			provider: "nan",
			model: "deepseek-v4-flash",
			permissions: "read-only",
			description: "ROL EXPLORACIÓN (1º): mapeo de repo, localización de símbolos, comprensión de módulos (slot desacoplado de modelo). pi + deepseek-v4-flash (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 300000,
			hardCapMs: 7200000,
		},
		"explore-2": {
			harness: "gentle-shell",
			provider: "nan",
			model: "glm5.3-flash",
			permissions: "read-only",
			description: "ROL EXPLORACIÓN (2º): análisis técnico paralelo y contraste de hallazgos (slot desacoplado de modelo). gentle-shell + glm5.3-flash (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 300000,
			hardCapMs: 7200000,
		},
		"explore-3": {
			harness: "opencode",
			provider: "nan",
			model: "mimo-v2.6-flash",
			permissions: "read-only",
			description: "ROL EXPLORACIÓN (3º): mapeo de repositorio, localización de símbolos y lectura paralela (slot desacoplado de modelo). opencode + mimo-v2.6-flash (nan, sin variante: OpenCode v2 no expone variantes para este modelo).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 300000,
			hardCapMs: 7200000,
		},
		"icon-1": {
			harness: "mcode",
			model: "custom_provider:nan/kimi-k3.1-pro",
			permissions: "workspace",
			description: "ROL ICONOGRAFÍA (1º): sets de iconos SVG originales con la identidad del proyecto (slot desacoplado de modelo). mcode + kimi-k3.1-pro (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 600000,
			hardCapMs: 7200000,
		},
		"icon-2": {
			harness: "opencode",
			provider: "nan",
			model: "mimo-v2.6-flash#max",
			permissions: "workspace",
			description: "ROL ICONOGRAFÍA (2º): sets de iconos SVG originales con la identidad del proyecto (slot desacoplado de modelo). opencode + mimo-v2.6-flash#max (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 600000,
			hardCapMs: 7200000,
		},
		"voice-1": {
			harness: "commandcode",
			model: "nan/deepseek-v4-flash",
			permissions: "workspace",
			description: "ROL VOZ (1º): narraciones WAV por escena con Voicebox (slot desacoplado de modelo). commandcode + deepseek-v4-flash (nan).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"music-1": {
			harness: "commandcode",
			model: "nan/deepseek-v4-flash",
			permissions: "workspace",
			description: "ROL MÚSICA (1º): banda sonora con el motor Lofi Live AI (slot desacoplado de modelo). commandcode + deepseek-v4-flash (nan).",
			streams: false,
			timeoutMs: 3600000,
			idleTimeoutMs: 600000,
			hardCapMs: 14400000,
		},
		"eco-1": {
			harness: "pi",
			provider: "nan",
			model: "deepseek-v4-flash",
			permissions: "read-only",
			description: "ROL ECOSISTEMA (1º): diagnóstico, optimización y organización de recursos de máquina, disco y procesos en segundo plano bajo demanda (solo lectura, slot desacoplado de modelo). pi + deepseek-v4-flash (nan).",
			streams: false,
			timeoutMs: 1800000,
			idleTimeoutMs: 300000,
			hardCapMs: 7200000,
		},
	},
};

export const DEFAULT_CONFIG: IduConfig = {
	version: readPackageVersion(),
	oneOrchestratorRule: {
		enabled: true,
		allowRecursiveDelegation: false,
	},
	clis: {
		claude: { command: "claude", argsTemplate: ["-p", "{task}"] },
		opencode: { command: "opencode", argsTemplate: ["run", "--auto", "{task}"] },
		codex: { command: "codex", argsTemplate: ["exec", "--json", "--skip-git-repo-check", "{task}"] },
		pi: { command: "pi", argsTemplate: ["--mode", "json", "-p", "{task}"] },
		"gentle-shell": { command: "gentle-shell", argsTemplate: ["--mode", "json", "-p", "{task}"] },
		kimi: { command: "kimi", argsTemplate: ["--output-format", "stream-json", "-p", "{task}"] },
		qwen: { command: "qwen", argsTemplate: ["-o", "stream-json", "-p", "{task}"] },
		antigravity: { command: "agy", argsTemplate: ["-p", "{task}"] },
		commandcode: {
			command: "cmdc",
			argsTemplate: ["--output-format", "json", "--yolo", "--skip-onboarding", "--no-auto-update", "-p", "{task}"],
		},
		mcode: { command: "mcode", argsTemplate: ["exec", "--output-format", "stream-json", "{task}"] },
	},
	defaultTimeoutMs: 300_000,
	maxConcurrentWorkers: 4,
	verifiedModelRoutes: [],
};

/**
 * Default slots a `replaceDefaults: true` config hides because the file predates them (#730).
 * Without `replaceDefaults` the defaults are merged at load time, so nothing is hidden.
 */
export function missingDefaultProfiles(config: ProfilesConfig): string[] {
	if (config.replaceDefaults !== true) return [];
	const present = config.profiles ?? {};
	return Object.keys(DEFAULT_PROFILES.profiles).filter((name) => !Object.prototype.hasOwnProperty.call(present, name));
}

/** One-line warning for hidden default slots, or null when none are missing. */
export function missingDefaultProfilesWarning(missing: string[], filePath: string): string | null {
	if (missing.length === 0) return null;
	const fix =
		resolve(filePath) === resolve(getIduProfilesPath())
			? "Agrégalos sin tocar los tuyos: idu-pi setup profiles-init --merge"
			: `Agrégalos a mano en ${filePath} (profiles-init --merge solo actualiza ${getIduProfilesPath()}).`;
	return `[aviso] ${filePath} usa replaceDefaults y oculta ${missing.length} perfil(es) nuevo(s): ${missing.join(", ")}. ${fix}`;
}

/**
 * Reads one of the user's JSON settings files. A damaged one throws a single
 * line that names the file and the place, never its text: it may hold a key.
 */
export function readSettingsFile(filePath: string): Record<string, unknown> {
	// Windows editors may write a byte order mark, which JSON.parse refuses.
	const text = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
	let parsed: unknown;
	let reason = text.trim() ? "no es JSON válido" : "está vacío";
	try {
		parsed = JSON.parse(text);
		reason = "no contiene un objeto JSON";
	} catch (err) {
		const at = /line (\d+) column (\d+)/.exec(String(err));
		if (at) reason += ` en la línea ${at[1]}, columna ${at[2]}`;
	}
	if (isRecord(parsed)) return parsed;
	throw new Error(`El archivo ${filePath} está dañado: ${reason}. Corrígelo o restaura una copia.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const warned = new Set<string>();
/** One line on stderr, once per process: the same file is read many times in one command. */
export function warnOnce(line: string): void {
	if (warned.has(line)) return;
	warned.add(line);
	console.error(line);
}

const TEXT_FIELDS = ["provider", "model", "effort", "permissions", "description"] as const;

/** Why a slot of a fleet file cannot be used, or null. */
function slotProblem(slot: unknown): string | null {
	if (!isRecord(slot)) return "no es un objeto";
	if (typeof slot.harness !== "string" || !slot.harness.trim()) return 'le falta "harness"';
	const wrong = TEXT_FIELDS.find((key) => slot[key] !== undefined && slot[key] !== null && typeof slot[key] !== "string");
	return wrong ? `"${wrong}" debe ser un texto` : null;
}

/**
 * Parses one fleet file, merging `DEFAULT_PROFILES` unless `replaceDefaults === true`.
 *
 * A damaged file yields the default slots only so that they can be shown:
 * `damaged` says why, and nothing may be delegated with them. A slot that cannot
 * be used is left out, also when a default one has its name.
 */
export function parseProfilesConfigFile(filePath: string): ProfilesConfig {
	if (!existsSync(filePath)) {
		return {
			profiles: { ...DEFAULT_PROFILES.profiles },
		};
	}
	try {
		const parsed = readSettingsFile(filePath);
		const own = parsed.profiles ?? {};
		if (!isRecord(own)) throw new Error(`El archivo ${filePath} está dañado: "profiles" debe ser un objeto. Corrígelo o restaura una copia.`);
		const profiles = { ...(parsed.replaceDefaults === true ? {} : DEFAULT_PROFILES.profiles), ...own } as ProfilesConfig["profiles"];
		for (const [name, slot] of Object.entries(own)) {
			const problem = slotProblem(slot);
			if (!problem) continue;
			delete profiles[name];
			warnOnce(`[aviso] ${filePath}: no uso el perfil "${name}" porque ${problem}.`);
		}
		// Only this function may say that a file is damaged.
		const { damaged: _ignored, ...rest } = parsed;
		return { ...rest, profiles };
	} catch (err) {
		const damaged = err instanceof Error ? err.message : String(err);
		warnOnce(`[aviso] ${damaged} Mientras tanto no delego con esta flota y muestro los perfiles de fábrica.`);
		return {
			profiles: { ...DEFAULT_PROFILES.profiles },
			damaged,
		};
	}
}
