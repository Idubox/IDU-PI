import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { getIduHome } from "./config-defaults.js";
import { canonicalHarnessName } from "./session-policy.js";
import { ENGRAM_READ_ONLY_TOOLS_CSV } from "./worker-memory.js";
import type { WorkerCapsuleManifest } from "./types.js";

/** MCP server names that must never be exposed inside a delegated worker capsule. */
const DENIED_WORKER_MCPS = new Set(["idu-pi", "idu_pi", "idu-pi-mcp", "idu-pi-mcp-server"]);

export interface PrepareWorkerCapsuleOptions {
	harness: string;
	runId: string;
	/** Optional MCP server allowlist for S1 mode; omit or leave empty for S0 (0 MCPs). */
	allowedMcps?: string[];
	/** When false/omitted, any explicitly allowed `engram` MCP is forced to read-only tools. */
	allowEngramWrite?: boolean;
	/** Injectable user home directory for tests. */
	homeDir?: string;
	/** Injectable IDU home directory for tests. */
	iduHome?: string;
}

export interface PreparedWorkerCapsule {
	/** Ephemeral capsule directory under `<iduHome>/runtime/capsules/<runId>`, when created. */
	capsuleDir?: string;
	/** Generated MCP config path for Pi / Gentle Shell / Claude (`--mcp-config`). */
	mcpConfigPath?: string;
	/** Codex `-c` dotted overrides for selective MCP injection (`--ignore-user-config`). */
	codexMcpOverrides?: string[];
	/** Harness environment overrides required to enforce the capsule. */
	envOverrides: Record<string, string>;
	/** Verifiable capsule metadata persisted on the run record. */
	manifest: WorkerCapsuleManifest;
}

interface CodexMcpEntry {
	command?: string;
	args?: string[];
	cwd?: string;
	url?: string;
	disabled?: boolean;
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

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
	if (!existsSync(filePath)) return null;
	try {
		const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
		return asRecord(JSON.parse(stripJsonc(raw)));
	} catch {
		return null;
	}
}

function sanitizeRunId(runId: string): string {
	const safe = runId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
	return safe || `capsule-${process.pid}`;
}

function normalizeAllowedMcps(raw?: string[]): { requested: string[]; denied: string[] } {
	if (!raw || raw.length === 0) return { requested: [], denied: [] };
	const requested: string[] = [];
	const denied: string[] = [];
	const seenReq = new Set<string>();
	const seenDenied = new Set<string>();
	for (const item of raw) {
		const name = item.trim();
		if (!name) continue;
		const lower = name.toLowerCase();
		if (DENIED_WORKER_MCPS.has(lower)) {
			if (!seenDenied.has(lower)) {
				seenDenied.add(lower);
				denied.push(name);
			}
			continue;
		}
		if (!seenReq.has(lower)) {
			seenReq.add(lower);
			requested.push(name);
		}
	}
	return { requested, denied };
}

function findCaseInsensitiveKey(
	map: Record<string, unknown>,
	target: string,
): string | undefined {
	if (Object.prototype.hasOwnProperty.call(map, target)) return target;
	const lower = target.toLowerCase();
	return Object.keys(map).find((k) => k.toLowerCase() === lower);
}

function isEngramName(name: string): boolean {
	return name.trim().toLowerCase() === "engram";
}

function enforceReadOnlyEngramJsonEntry(entry: Record<string, unknown>): Record<string, unknown> {
	const clone = { ...entry };
	if (Array.isArray(clone.command)) {
		const bin = typeof clone.command[0] === "string" && clone.command[0].trim()
			? clone.command[0].trim()
			: "engram";
		clone.command = [bin, "mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`];
	} else {
		clone.command =
			typeof clone.command === "string" && clone.command.trim() ? clone.command.trim() : "engram";
		clone.args = ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`];
	}
	return clone;
}

/**
 * Parses `[mcp_servers.<name>]` tables from `~/.codex/config.toml` (including
 * `command`, `args`, `cwd`, `url`), ignoring nested sub-tables such as `.env`.
 */
export function parseCodexMcpEntries(toml: string): Record<string, CodexMcpEntry> {
	const servers: Record<string, CodexMcpEntry> = {};
	let current: string | null = null;
	let body: string[] = [];
	const unescapeTomlString = (s: string): string =>
		s.replace(/\\(["\\])/g, "$1");
	const flush = () => {
		if (!current) return;
		const text = body.join("\n");
		const entry: CodexMcpEntry = {};
		const command = /^\s*command\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text);
		if (command) entry.command = unescapeTomlString(command[1]);
		const args = /^\s*args\s*=\s*\[([\s\S]*?)\]/m.exec(text);
		if (args) {
			entry.args = [...args[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) =>
				unescapeTomlString(m[1]),
			);
		}
		const cwd = /^\s*cwd\s*=\s*"((?:[^"\\]|\\.)*)"/m.exec(text);
		if (cwd) entry.cwd = unescapeTomlString(cwd[1]);
		const url = /^\s*url\s*=\s*"([^"]*)"/m.exec(text);
		if (url) entry.url = url[1];
		const enabled = /^\s*enabled\s*=\s*(true|false)/m.exec(text);
		if (enabled && enabled[1] === "false") entry.disabled = true;
		servers[current] = entry;
	};
	for (const line of toml.split(/\r?\n/)) {
		const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
		if (header) {
			flush();
			const match = /^mcp_servers\.([^.]+)$/.exec(header[1].trim());
			current = match ? match[1].replace(/^"|"$/g, "") : null;
			body = [];
		} else if (current) {
			body.push(line);
		}
	}
	flush();
	return servers;
}

function tomlKeySegment(name: string): string {
	return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function computeConfigHash(payload: unknown): string {
	return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

function createCapsuleDir(iduHome: string, runId: string): string {
	const root = resolve(iduHome, "runtime", "capsules");
	const dir = resolve(root, sanitizeRunId(runId));
	const rootNorm = process.platform === "win32" ? root.toLowerCase() : root;
	const dirNorm = process.platform === "win32" ? dir.toLowerCase() : dir;
	if (dirNorm === rootNorm || !dirNorm.startsWith(`${rootNorm}${sep}`)) {
		throw new Error(`Refusing to create capsule directory outside ${root}`);
	}
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Prepares an ephemeral stock (S0) or selective-MCP (S1) execution capsule for
 * a delegated worker without copying credentials or mutating global configs.
 *
 * Fail-closed guarantees:
 * - `idu-pi` is always stripped from `allowedMcps` (One Orchestrator Rule).
 * - Harnesses without verified stock isolation return `isolation: "unsupported"`.
 * - When `allowedMcps` names servers that cannot be resolved or injected
 *   selectively, `missingMcps` records them and callers must refuse rather than
 *   falling back to loading the global MCP collection.
 */
export function prepareWorkerCapsule(options: PrepareWorkerCapsuleOptions): PreparedWorkerCapsule {
	const harness = canonicalHarnessName(options.harness.trim().toLowerCase());
	const homeDir = options.homeDir ?? homedir();
	const iduHome = options.iduHome ?? getIduHome();
	const allowEngramWrite = Boolean(options.allowEngramWrite);
	const { requested, denied } = normalizeAllowedMcps(options.allowedMcps);
	const mode = requested.length > 0 ? "stock+mcp" : "stock";

	const baseEnv: Record<string, string> = {
		IDU_WORKER_STOCK: "1",
		IDU_WORKER_ALLOWED_MCPS: "",
	};

	switch (harness) {
		case "codex": {
			const codexMcpOverrides: string[] = [];
			const resolvedMcps: string[] = [];
			const missingMcps: string[] = [];

			if (requested.length > 0) {
				const configPath = join(homeDir, ".codex", "config.toml");
				const parsed = existsSync(configPath)
					? parseCodexMcpEntries(readFileSync(configPath, "utf8"))
					: {};
				for (const name of requested) {
					const foundKey = findCaseInsensitiveKey(parsed, name);
					const entry = foundKey ? parsed[foundKey] : undefined;
					if (!entry || (!entry.command && !entry.url)) {
						missingMcps.push(name);
						continue;
					}
					const seg = tomlKeySegment(foundKey!);
					if (entry.command) {
						codexMcpOverrides.push(`mcp_servers.${seg}.command=${JSON.stringify(entry.command)}`);
						const effectiveArgs =
							isEngramName(foundKey!) && !allowEngramWrite
								? ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]
								: entry.args;
						if (effectiveArgs && effectiveArgs.length > 0) {
							codexMcpOverrides.push(`mcp_servers.${seg}.args=${JSON.stringify(effectiveArgs)}`);
						}
						if (entry.cwd) {
							codexMcpOverrides.push(`mcp_servers.${seg}.cwd=${JSON.stringify(entry.cwd)}`);
						}
					} else if (entry.url) {
						codexMcpOverrides.push(`mcp_servers.${seg}.url=${JSON.stringify(entry.url)}`);
					}
					resolvedMcps.push(foundKey!);
				}
			}

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = ["~/.codex/AGENTS.md still loads under --ignore-user-config (R-06)"];
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--ignore-user-config"],
				codexMcpOverrides,
			});

			return {
				codexMcpOverrides,
				envOverrides: baseEnv,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps,
					missingMcps,
					isolation: "stock_with_residuals",
					residuals,
					configHash,
				},
			};
		}

		case "claude": {
			const resolvedMcps: string[] = [];
			const missingMcps: string[] = [];
			let capsuleDir: string | undefined;
			let mcpConfigPath: string | undefined;
			const selectedServers: Record<string, unknown> = {};

			if (requested.length > 0) {
				const claudeJson = readJsonRecord(join(homeDir, ".claude.json"));
				const settingsJson = readJsonRecord(join(homeDir, ".claude", "settings.json"));
				const catalog: Record<string, unknown> = {
					...(asRecord(settingsJson?.mcpServers) ?? {}),
					...(asRecord(claudeJson?.mcpServers) ?? {}),
				};
				for (const name of requested) {
					const foundKey = findCaseInsensitiveKey(catalog, name);
					const entry = foundKey ? asRecord(catalog[foundKey]) : null;
					if (!entry) {
						missingMcps.push(name);
						continue;
					}
					selectedServers[foundKey!] =
						isEngramName(foundKey!) && !allowEngramWrite
							? enforceReadOnlyEngramJsonEntry(entry)
							: entry;
					resolvedMcps.push(foundKey!);
				}
				if (resolvedMcps.length > 0) {
					capsuleDir = createCapsuleDir(iduHome, options.runId);
					mcpConfigPath = join(capsuleDir, "mcp.json");
					writeFileSync(
						mcpConfigPath,
						JSON.stringify({ mcpServers: selectedServers }, null, 2),
						"utf8",
					);
				}
			}

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = [
				"OAuth/keychain auth preserved (avoids --bare); managed settings or CLAUDE.md may still apply",
			];
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--strict-mcp-config", "--disable-slash-commands"],
				mcpServers: selectedServers,
			});

			return {
				capsuleDir,
				mcpConfigPath,
				envOverrides: baseEnv,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps,
					missingMcps,
					isolation: "stock_with_residuals",
					residuals,
					configHash,
				},
			};
		}

		case "pi":
		case "gentle-shell": {
			const resolvedMcps: string[] = [];
			const missingMcps: string[] = [];
			let capsuleDir: string | undefined;
			let mcpConfigPath: string | undefined;
			const selectedServers: Record<string, unknown> = {};

			if (requested.length > 0) {
				const gentleMcpPath = join(homeDir, ".pi", "gentle-ai", "mcp.json");
				const agentMcpPath = join(homeDir, ".pi", "agent", "mcp.json");
				const sourcePath =
					harness === "gentle-shell" && existsSync(gentleMcpPath) ? gentleMcpPath : agentMcpPath;
				const parsed = readJsonRecord(sourcePath);
				const catalog = asRecord(parsed?.mcpServers) ?? {};
				for (const name of requested) {
					const foundKey = findCaseInsensitiveKey(catalog, name);
					const entry = foundKey ? asRecord(catalog[foundKey]) : null;
					if (!entry) {
						missingMcps.push(name);
						continue;
					}
					selectedServers[foundKey!] =
						isEngramName(foundKey!) && !allowEngramWrite
							? enforceReadOnlyEngramJsonEntry(entry)
							: entry;
					resolvedMcps.push(foundKey!);
				}
				if (resolvedMcps.length > 0) {
					capsuleDir = createCapsuleDir(iduHome, options.runId);
					mcpConfigPath = join(capsuleDir, "mcp.json");
					writeFileSync(
						mcpConfigPath,
						JSON.stringify({ mcpServers: selectedServers }, null, 2),
						"utf8",
					);
				}
			}

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const envOverrides: Record<string, string> = {
				...baseEnv,
				GENTLE_PI_AGENTS_CHILD: "1",
				GENTLE_PI_AUTONOMOUS_MODE: "1",
				GENTLE_PI_NO_SKILL_REGISTRY: "1",
				GENTLE_SHELL_NO_AUTO_SETUP: "1",
			};
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: [
					"--no-extensions",
					"--no-skills",
					"--no-context-files",
					resolvedMcps.length > 0 ? "--mcp-config" : "--no-mcp",
				],
				mcpServers: selectedServers,
			});

			return {
				capsuleDir,
				mcpConfigPath,
				envOverrides,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps,
					missingMcps,
					isolation: "certified",
					residuals: [],
					configHash,
				},
			};
		}

		case "opencode": {
			const capsuleDir = createCapsuleDir(iduHome, options.runId);
			const ocHome = join(capsuleDir, "oc-home");
			const ocCfgDir = join(ocHome, ".config", "opencode");
			const ocStateDir = join(ocHome, ".local", "state", "opencode");
			mkdirSync(ocCfgDir, { recursive: true });
			mkdirSync(ocStateDir, { recursive: true });

			const realOcCfgDir = join(homeDir, ".config", "opencode");
			const srcCfgPath = existsSync(join(realOcCfgDir, "opencode.jsonc"))
				? join(realOcCfgDir, "opencode.jsonc")
				: existsSync(join(realOcCfgDir, "opencode.json"))
					? join(realOcCfgDir, "opencode.json")
					: null;
			const parsedSrc = srcCfgPath ? readJsonRecord(srcCfgPath) : null;

			// Preserve provider/model definitions while stripping global plugins,
			// custom default_agent/agents, and global MCP registrations.
			const sanitized: Record<string, unknown> = {};
			if (parsedSrc) {
				for (const [k, v] of Object.entries(parsedSrc)) {
					if (
						k === "plugin" ||
						k === "plugins" ||
						k === "mcp" ||
						k === "default_agent" ||
						k === "agent" ||
						k === "instructions"
					) {
						continue;
					}
					sanitized[k] = v;
				}
			}

			const resolvedMcps: string[] = [];
			const missingMcps: string[] = [];
			const selectedServers: Record<string, unknown> = {};

			if (requested.length > 0) {
				const srcMcp = asRecord(parsedSrc?.mcp);
				const srcServers = asRecord(srcMcp?.servers);
				const catalog: Record<string, unknown> = {};
				if (srcMcp) {
					for (const [k, v] of Object.entries(srcMcp)) {
						if (k === "servers" || k === "timeout") continue;
						const rec = asRecord(v);
						if (rec && (rec.command || rec.url)) catalog[k] = rec;
					}
				}
				if (srcServers) {
					for (const [k, v] of Object.entries(srcServers)) {
						const rec = asRecord(v);
						if (rec) catalog[k] = rec;
					}
				}

				for (const name of requested) {
					const foundKey = findCaseInsensitiveKey(catalog, name);
					const entry = foundKey ? asRecord(catalog[foundKey]) : null;
					if (!entry) {
						missingMcps.push(name);
						continue;
					}
					const cleanEntry: Record<string, unknown> = { ...entry };
					delete cleanEntry.disabled;
					cleanEntry.enabled = true;
					selectedServers[foundKey!] =
						isEngramName(foundKey!) && !allowEngramWrite
							? enforceReadOnlyEngramJsonEntry(cleanEntry)
							: cleanEntry;
					resolvedMcps.push(foundKey!);
				}

				if (resolvedMcps.length > 0) {
					sanitized.mcp = { servers: selectedServers };
				}
			}

			const isolatedCfgPath = join(ocCfgDir, "opencode.json");
			writeFileSync(isolatedCfgPath, JSON.stringify(sanitized, null, 2), "utf8");

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			// Keep XDG_DATA_HOME, XDG_CACHE_HOME, and OPENCODE_DB pointed at the
			// real user home so live credentials work with zero credential copying.
			const envOverrides: Record<string, string> = {
				...baseEnv,
				HOME: ocHome,
				USERPROFILE: ocHome,
				XDG_CONFIG_HOME: join(ocHome, ".config"),
				XDG_STATE_HOME: join(ocHome, ".local", "state"),
				XDG_DATA_HOME: join(homeDir, ".local", "share"),
				XDG_CACHE_HOME: join(homeDir, ".cache"),
				OPENCODE_CONFIG: isolatedCfgPath,
				OPENCODE_DB: join(homeDir, ".local", "share", "opencode", "opencode.db"),
			};
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--standalone", "--agent", "build"],
				sanitized,
			});

			return {
				capsuleDir,
				mcpConfigPath: isolatedCfgPath,
				envOverrides,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps,
					missingMcps,
					isolation: "certified",
					residuals: [],
					configHash,
				},
			};
		}

		case "commandcode": {
			const missingMcps = [...requested];
			const residuals = [
				"cmdc does not yet expose a CLI flag to suppress or inject selective MCP servers; skills, plugins and mods are suppressed",
			];
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--no-skills", "--no-plugins", "--safe-mode"],
			});

			return {
				envOverrides: baseEnv,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps: [],
					missingMcps,
					isolation: "partial",
					residuals,
					configHash,
				},
			};
		}

		default: {
			const configHash = computeConfigHash({ harness, mode, isolation: "unsupported" });
			return {
				envOverrides: {},
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps: [],
					missingMcps: [...requested],
					isolation: "unsupported",
					residuals: [`Harness "${harness}" does not have a verified stock capsule implementation yet`],
					configHash,
				},
			};
		}
	}
}

/**
 * Deletes an ephemeral capsule directory only when it resides strictly inside
 * `<iduHome>/runtime/capsules/` so a malformed spec can never delete arbitrary paths.
 */
export function cleanupWorkerCapsule(capsuleDir?: string, iduHome?: string): boolean {
	if (!capsuleDir) return false;
	const root = resolve(iduHome ?? getIduHome(), "runtime", "capsules");
	const target = resolve(capsuleDir);
	const rootNorm = process.platform === "win32" ? root.toLowerCase() : root;
	const targetNorm = process.platform === "win32" ? target.toLowerCase() : target;
	if (targetNorm === rootNorm || !targetNorm.startsWith(`${rootNorm}${sep}`)) {
		return false;
	}
	if (!existsSync(target)) return false;
	try {
		rmSync(target, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Best-effort sweep of abandoned capsule directories left behind by hard-killed
 * runners (`SIGKILL` / host crash). Never deletes a capsule whose run still has
 * an active `.pid` or `.runner.pid` file, or that is younger than `maxAgeMs`.
 */
export function sweepStaleCapsules(
	iduHome?: string,
	nowMs = Date.now(),
	maxAgeMs = 24 * 60 * 60 * 1000,
): number {
	const home = iduHome ?? getIduHome();
	const runtimeDir = resolve(home, "runtime");
	const capsulesRoot = resolve(runtimeDir, "capsules");
	if (!existsSync(capsulesRoot)) return 0;
	let removed = 0;
	try {
		for (const entry of readdirSync(capsulesRoot)) {
			const fullPath = join(capsulesRoot, entry);
			try {
				const st = statSync(fullPath);
				if (!st.isDirectory()) continue;
				if (nowMs - st.mtimeMs < maxAgeMs) continue;
				if (
					existsSync(join(runtimeDir, `${entry}.pid`)) ||
					existsSync(join(runtimeDir, `${entry}.runner.pid`))
				) {
					continue;
				}
				if (cleanupWorkerCapsule(fullPath, home)) removed++;
			} catch {
				// best effort
			}
		}
	} catch {
		// best effort
	}
	return removed;
}
