import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { findPiMcpAdapterPath } from "./cmdline.js";
import { getIduHome } from "./config-defaults.js";
import { canonicalHarnessName } from "./session-policy.js";
import { linkDirWithoutReading, linkFileWithoutReading } from "./poda/terminal/clean-clis.js";
import { ENGRAM_READ_ONLY_TOOLS_CSV, ENGRAM_WRITE_TOOLS } from "./worker-memory.js";
import type { WorkerCapsuleManifest } from "./types.js";

/** MCP server names that must never be exposed inside a delegated worker capsule. */
const DENIED_WORKER_MCPS = new Set(["idu-pi", "idu_pi", "idu-pi-mcp", "idu-pi-mcp-server"]);

export type CodexCapsuleProfile = "stock_with_residuals" | "isolated_codex_home";

export interface PrepareWorkerCapsuleOptions {
	harness: string;
	runId: string;
	/** Optional MCP server allowlist for S1 mode; omit or leave empty for S0 (0 MCPs). */
	allowedMcps?: string[];
	/** When false/omitted, any explicitly allowed `engram` MCP is forced to read-only tools. */
	allowEngramWrite?: boolean;
	/**
	 * Servers that are not the user's, such as PODA's armario, added to the capsule of a harness that takes MCP servers
	 * (Codex, Claude, Pi, Gentle Shell, OpenCode). Not listed in `resolvedMcps`.
	 */
	extraMcps?: Record<string, WorkerMcpLaunch>;
	/** Injectable user home directory for tests. */
	homeDir?: string;
	/** Injectable IDU home directory for tests. */
	iduHome?: string;
	/**
	 * Optional Codex capsule profile (P02.1.2):
	 * - `"stock_with_residuals"` (default): traditional `--ignore-user-config` over `~/.codex` (preserved for comparisons).
	 * - `"isolated_codex_home"`: minimal persistent `CODEX_HOME` capsule outside `%TEMP%` with hardlinked `auth.json`,
	 *   `sandbox_mode = "workspace-write"`, `approval_policy = "never"`, `[windows] sandbox`, and optional connectors disabled.
	 */
	codexCapsuleProfile?: CodexCapsuleProfile;
	/** Optional stable session key for `isolated_codex_home` so resume turns share the same `CODEX_HOME/sessions/`. */
	codexCapsuleSessionKey?: string;
	/** Optional Codex model/effort/serviceTier values written to isolated `CODEX_HOME/config.toml`. */
	codexModelConfig?: {
		model?: string;
		effort?: string | null;
		serviceTier?: string | null;
	};
	/** Windows sandbox backend (`"unelevated"` | `"elevated"`) for isolated `CODEX_HOME`; auto-read from `~/.codex/config.toml` on win32 when omitted. */
	codexWindowsSandboxMode?: "unelevated" | "elevated" | null;
	/** Disable optional built-in connectors (`apps`, `plugins`, `remote_plugin`, `[agents].enabled=false`) in isolated `CODEX_HOME` (default: true). */
	codexDisableOptionalConnectors?: boolean;
	/** Require `CODEX_HOME` to resolve outside `os.tmpdir()` (Codex CLI refuses PATH helpers under `%TEMP%`). */
	requireCodexHomeOutsideTemp?: boolean;
	/** Require hardlinking `~/.codex/auth.json` without duplicating credential bytes on disk. */
	requireCodexAuthLink?: boolean;
	/** Keep isolated `CODEX_HOME` directory intact after a turn so `exec resume <UUID>` can access `sessions/`. */
	preserveForResume?: boolean;
	/** Isolate OpenCode `XDG_DATA_HOME` & `OPENCODE_DB` inside capsule dir so host `auth.json`/`opencode.db` are bypassed. */
	isolateOpenCodeDataHome?: boolean;
	/** Profile is read-only: deny every tool that writes or runs commands (currently OpenCode). */
	readOnly?: boolean;
	/** Isolate Pi `PI_CODING_AGENT_DIR` inside capsule dir (minimal `settings.json` + sanitized `models.json`, zero `auth.json`/`mcp.json`/`AGENTS.md`). */
	isolatePiAgentDir?: boolean;
	/** Dedicated authorized Pi `--session-dir` / `PI_CODING_AGENT_SESSION_DIR` kept separate from temporary `PI_CODING_AGENT_DIR` capsule. */
	piSessionDir?: string;
	/** Optional active Pi cockpit agent dir that MUST NEVER be reused as a worker capsule dir (fail-closed). */
	cockpitPiAgentDir?: string;
	/** Optional sanitized provider definition written into isolated `PI_CODING_AGENT_DIR/models.json` referencing an env var name (NEVER raw secrets). */
	piAgentProviderConfig?: {
		providerId: string;
		baseUrl: string;
		api: string;
		apiKeyEnvVar: string;
		models: Array<{
			id: string;
			name?: string;
			reasoning?: boolean;
			input?: string[];
			contextWindow?: number;
			maxTokens?: number;
		}>;
	};
}

function isCommandCodeUrl(url: string): boolean {
	try {
		return new URL(url).hostname === "api.commandcode.ai";
	} catch {
		return false;
	}
}

export interface PreparedWorkerCapsule {
	/** Ephemeral or session-scoped capsule directory under `<iduHome>/runtime/capsules/<id>`, when created. */
	capsuleDir?: string;
	/** Generated MCP config path for Pi / Gentle Shell / Claude / Antigravity (`--mcp-config`). */
	mcpConfigPath?: string;
	/** Generated harness config file path (e.g. mcode `--config`). */
	capsuleConfigPath?: string;
	/** Generated empty skills directory path (e.g. kimi `--skills-dir`). */
	capsuleSkillsDir?: string;
	/** Isolated Gemini auth/config dir for Antigravity ACP workers (`--gemini-dir`). */
	capsuleAgyGeminiDir?: string;
	/** Exact MCP server names written into the stock capsule (e.g. qwen `--allowed-mcp-server-names`). */
	capsuleAllowedMcps?: string[];
	/** Codex `-c` dotted overrides for selective MCP injection (`--ignore-user-config`). */
	codexMcpOverrides?: string[];
	/** Active Codex capsule profile when `harness === "codex"`. */
	codexCapsuleProfile?: CodexCapsuleProfile;
	/** When true, caller MUST NOT delete `capsuleDir` at turn end so session resume remains functional. */
	preserveCapsuleForResume?: boolean;
	/** How auth was wired into `isolated_codex_home` (`"scoped_readonly_no_refresh_token"` | `"absent"` | `"not_applicable"`). */
	codexAuthLinkMode?: "scoped_readonly_no_refresh_token" | "absent" | "not_applicable";
	/** Dedicated persisted session store dir separated from temporary credentials/configs (P05.0). */
	authorizedSessionDir?: string;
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

const OPENCODE_READ_TOOLS = ["read", "glob", "grep", "list"] as const;

/**
 * OpenCode checks each command of a line apart, so these match the command that runs, not one that only mentions it (`grep taskkill`).
 * The shell's own `kill` stays: with `kill $!` or `kill %1` a worker ends the server that it started. What it leaves, PODA ends.
 */
export const OPENCODE_SHELL_PROCESS_KILL_DENY_RULES: readonly { action: string; resource: string; effect: "deny" }[] = [
	{ action: "shell", resource: "taskkill*", effect: "deny" },
	{ action: "shell", resource: "stop-process*", effect: "deny" },
	{ action: "shell", resource: "pkill*", effect: "deny" },
	{ action: "shell", resource: "killall*", effect: "deny" },
	{ action: "shell", resource: "tskill*", effect: "deny" },
	{ action: "shell", resource: "wmic*delete*", effect: "deny" },
	{ action: "shell", resource: "wmic*terminate*", effect: "deny" },
];

/**
 * Deny-by-default permission map for a read-only OpenCode worker. OpenCode
 * evaluates the last matching rule, so read tools and handed-over MCP servers
 * are allowed after the default deny, and Engram writes stay denied last.
 */
function openCodeReadOnlyPermission(serverNames: readonly string[], allowEngramWrite: boolean): Record<string, string> {
	const permission: Record<string, string> = {
		"*": "deny",
		edit: "deny",
		write: "deny",
		patch: "deny",
		apply_patch: "deny",
		multiedit: "deny",
		bash: "deny",
		shell: "deny",
		execute: "deny",
		subagent: "deny",
		task: "deny",
		webfetch: "deny",
		websearch: "deny",
		skill: "deny",
		question: "deny",
	};
	for (const tool of OPENCODE_READ_TOOLS) permission[tool] = "allow";
	for (const name of serverNames) permission[`${name}_*`] = "allow";
	if (!allowEngramWrite && serverNames.some((name) => name.toLowerCase() === "engram")) {
		for (const tool of ENGRAM_WRITE_TOOLS) permission[`engram_${tool}`] = "deny";
	}
	return permission;
}

/**
 * What makes a read-only OpenCode worker unable to write, with or without a capsule: the content loads after the config of
 * the user, and that of the project, which could redefine the agent, is not loaded.
 */
export function openCodeReadOnlyEnv(serverNames: readonly string[], allowEngramWrite: boolean): Record<string, string> {
	const permission = openCodeReadOnlyPermission(serverNames, allowEngramWrite);
	return {
		OPENCODE_DISABLE_PROJECT_CONFIG: "1",
		OPENCODE_CONFIG_CONTENT: JSON.stringify({ permission, agent: { build: { permission } } }),
	};
}

function isEngramName(name: string): boolean {
	return name.trim().toLowerCase() === "engram";
}

/**
 * The program to start read-only Engram with: the configured one when it is Engram itself, otherwise `engram`. A
 * configuration may start Engram through a wrapper (`node -e "...spawn('engram', ...)"`), and the wrapper's own
 * arguments are what the read-only rewrite replaces, so the wrapper cannot be kept.
 */
function engramBinary(command: unknown): string {
	const configured = typeof command === "string" ? command.trim() : "";
	const base = configured.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat)$/, "") ?? "";
	return configured && base === "engram" ? configured : "engram";
}

function enforceReadOnlyEngramJsonEntry(entry: Record<string, unknown>): Record<string, unknown> {
	const clone = { ...entry };
	if (Array.isArray(clone.command)) {
		clone.command = [engramBinary(clone.command[0]), "mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`];
	} else {
		clone.command = engramBinary(clone.command);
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

/**
 * Reads `[windows] sandbox = "unelevated" | "elevated"` from the user's `~/.codex/config.toml`
 * so Windows isolated/stock Codex runs preserve native restricted-token `workspace-write`
 * instead of silently downgrading to `read-only` (NEVER returns `danger-full-access`).
 */
export function detectCodexWindowsSandboxMode(
	homeDir = homedir(),
): "unelevated" | "elevated" | null {
	const configPath = join(homeDir, ".codex", "config.toml");
	if (!existsSync(configPath)) return null;
	try {
		const raw = readFileSync(configPath, "utf8");
		let inWindows = false;
		for (const line of raw.split(/\r?\n/)) {
			const header = /^\s*\[([^\]]+)\]\s*$/.exec(line);
			if (header) {
				inWindows = header[1].trim() === "windows";
				continue;
			}
			if (!inWindows) continue;
			const m = /^\s*sandbox\s*=\s*"(unelevated|elevated)"\s*(?:#.*)?$/.exec(line);
			if (m) return m[1] as "unelevated" | "elevated";
		}
	} catch {
		return null;
	}
	return null;
}

function isPathInsideDir(candidate: string, parentDir: string): boolean {
	const p = resolve(parentDir);
	const c = resolve(candidate);
	const pNorm = process.platform === "win32" ? p.toLowerCase() : p;
	const cNorm = process.platform === "win32" ? c.toLowerCase() : c;
	return cNorm === pNorm || cNorm.startsWith(`${pNorm}${sep}`);
}

function renderCodexMcpServerTomlBlock(name: string, entry: CodexMcpEntry, allowEngramWrite: boolean): string {
	const lines: string[] = [`[mcp_servers.${tomlKeySegment(name)}]`];
	if (entry.command) {
		lines.push(`command = ${JSON.stringify(isEngramName(name) && !allowEngramWrite ? engramBinary(entry.command) : entry.command)}`);
		const effectiveArgs =
			isEngramName(name) && !allowEngramWrite
				? ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`]
				: entry.args;
		if (effectiveArgs && effectiveArgs.length > 0) {
			lines.push(`args = [${effectiveArgs.map((a) => JSON.stringify(a)).join(", ")}]`);
		}
		if (entry.cwd) {
			lines.push(`cwd = ${JSON.stringify(entry.cwd)}`);
		}
	} else if (entry.url) {
		lines.push(`url = ${JSON.stringify(entry.url)}`);
	}
	return lines.join("\n");
}

function parseJwtExpMs(jwt: unknown): number | null {
	if (typeof jwt !== "string") return null;
	const parts = jwt.split(".");
	if (parts.length !== 3) return null;
	try {
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
		return typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
	} catch {
		return null;
	}
}

function mirrorMandatoryRestrictiveCodexRules(homeDir: string, capsuleDir: string): number {
	const srcRulesDir = join(homeDir, ".codex", "rules");
	if (!existsSync(srcRulesDir)) return 0;
	const restrictiveLines: string[] = [];
	try {
		for (const name of readdirSync(srcRulesDir)) {
			if (!name.endsWith(".rules")) continue;
			const content = readFileSync(join(srcRulesDir, name), "utf8");
			for (const line of content.split(/\r?\n/)) {
				const m = /decision\s*=\s*"([^"]+)"/.exec(line);
				if (m && m[1].toLowerCase() !== "allow") {
					restrictiveLines.push(line);
				}
			}
		}
	} catch {
		return 0;
	}
	if (restrictiveLines.length === 0) return 0;
	const dstRulesDir = join(capsuleDir, "rules");
	mkdirSync(dstRulesDir, { recursive: true });
	const dstPath = join(dstRulesDir, "mandatory-restrictive.rules");
	const desiredContent = `${restrictiveLines.join("\n")}\n`;

	// Idempotent fast-path: if existing rules mirror already matches byte-for-byte,
	// never unlock or touch the file — just ensure read-only permissions remain intact.
	if (existsSync(dstPath)) {
		try {
			if (readFileSync(dstPath, "utf8") === desiredContent) {
				try {
					chmodSync(dstPath, 0o444);
				} catch {
					// best effort on restricted FS
				}
				return restrictiveLines.length;
			}
		} catch {
			// proceed to atomic temp-file replacement
		}
	}

	// Atomic update: stage full rules in sibling temp file first so `dstPath` is never
	// truncated, empty, or absent, and unconditionally restore read-only mode in `finally`.
	const tmpPath = join(
		dstRulesDir,
		`.mandatory-restrictive.rules.${process.pid}.${Date.now()}.tmp`,
	);
	try {
		writeFileSync(tmpPath, desiredContent, "utf8");
		try {
			chmodSync(tmpPath, 0o444);
		} catch {
			// best effort on restricted FS
		}
		if (existsSync(dstPath)) {
			try {
				chmodSync(dstPath, 0o600);
			} catch {
				// Windows requires writable target for atomic rename overwrite
			}
		}
		renameSync(tmpPath, dstPath);
	} finally {
		if (existsSync(dstPath)) {
			try {
				chmodSync(dstPath, 0o444);
			} catch {
				// best effort on restricted FS
			}
		}
		if (existsSync(tmpPath)) {
			try {
				chmodSync(tmpPath, 0o600);
			} catch {
				// best effort
			}
			try {
				unlinkSync(tmpPath);
			} catch {
				// best effort
			}
		}
	}
	return restrictiveLines.length;
}

function currentWindowsPrincipal(): string | null {
	const user = process.env.USERNAME?.trim();
	if (!user) return null;
	const domain = process.env.USERDOMAIN?.trim();
	return domain ? `${domain}\\${user}` : user;
}

/**
 * Applies OS-enforced read-only protection on a scoped auth file:
 * - POSIX: `chmod 0o400`
 * - Windows: `chmod 0o400` PLUS explicit NTFS DACL via `icacls /inheritance:r /grant:r "<user>:(R)"`
 *   (because `chmod 0o400` alone only sets the DOS read-only bit and does not restrict NTFS ACLs).
 * Note: Same-user processes retain the OS right to modify ACLs of files they own; this provides
 * write-isolation against accidental in-place mutation and cross-user reads, not an OS user boundary.
 */
function applyReadOnlyFileAcl(filePath: string): boolean {
	try {
		chmodSync(filePath, 0o400);
	} catch {
		// best effort
	}
	if (process.platform !== "win32") return true;
	const principal = currentWindowsPrincipal();
	if (!principal) return false;
	try {
		execFileSync("icacls", [filePath, "/inheritance:r", "/grant:r", `${principal}:(R)`], {
			stdio: "ignore",
			windowsHide: true,
		});
		return true;
	} catch {
		return false;
	}
}

function unlockFileAclForCleanup(filePath: string): void {
	if (process.platform === "win32") {
		const principal = currentWindowsPrincipal();
		if (principal) {
			try {
				execFileSync("icacls", [filePath, "/grant:r", `${principal}:(F)`], {
					stdio: "ignore",
					windowsHide: true,
				});
			} catch {
				// best effort
			}
		}
	}
	try {
		chmodSync(filePath, 0o600);
	} catch {
		// best effort
	}
}

/**
 * Best-effort logical overwrite + unlink for ephemeral scoped auth files.
 * Explicitly NOT presented as an absolute physical erasure guarantee on SSD/NVMe/COW/NTFS filesystems.
 */
function bestEffortOverwriteAndUnlink(filePath: string): void {
	if (!existsSync(filePath)) return;
	unlockFileAclForCleanup(filePath);
	try {
		const len = statSync(filePath).size;
		if (len > 0) {
			writeFileSync(filePath, Buffer.alloc(len, 0));
		}
	} catch {
		// best effort
	}
	try {
		unlinkSync(filePath);
	} catch {
		// best effort
	}
}

/**
 * The MCP servers a capsule of this harness could receive: the ones `prepareWorkerCapsule` resolves from the same
 * user configuration, without the denied ones. Command Code cannot receive any. Reads names only, never values.
 */
export function listWorkerMcpOffer(harnessRaw: string, options: { homeDir?: string } = {}): string[] {
	const harness = canonicalHarnessName(harnessRaw.trim().toLowerCase());
	const homeDir = options.homeDir ?? homedir();
	let names: string[] = [];
	switch (harness) {
		case "codex": {
			const configPath = join(homeDir, ".codex", "config.toml");
			if (!existsSync(configPath)) break;
			names = Object.entries(parseCodexMcpEntries(readFileSync(configPath, "utf8")))
				.filter(([, entry]) => !entry.disabled && Boolean(entry.command || entry.url))
				.map(([name]) => name);
			break;
		}
		case "claude": {
			const claudeJson = readJsonRecord(join(homeDir, ".claude.json"));
			const settingsJson = readJsonRecord(join(homeDir, ".claude", "settings.json"));
			names = Object.entries({ ...(asRecord(settingsJson?.mcpServers) ?? {}), ...(asRecord(claudeJson?.mcpServers) ?? {}) })
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		}
		case "pi":
		case "gentle-shell": {
			const gentleMcpPath = join(homeDir, ".pi", "gentle-ai", "mcp.json");
			const sourcePath = harness === "gentle-shell" && existsSync(gentleMcpPath) ? gentleMcpPath : join(homeDir, ".pi", "agent", "mcp.json");
			names = Object.entries(asRecord(readJsonRecord(sourcePath)?.mcpServers) ?? {})
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		}
		case "opencode": {
			const dir = join(homeDir, ".config", "opencode");
			const path = existsSync(join(dir, "opencode.jsonc")) ? join(dir, "opencode.jsonc") : join(dir, "opencode.json");
			const mcp = asRecord(readJsonRecord(path)?.mcp);
			if (!mcp) break;
			for (const [name, value] of Object.entries(mcp)) {
				if (name === "servers" || name === "timeout") continue;
				const entry = asRecord(value);
				if (entry && (entry.command || entry.url) && isEnabledJsonEntry(entry)) names.push(name);
			}
			for (const [name, value] of Object.entries(asRecord(mcp.servers) ?? {})) if (isEnabledJsonEntry(value)) names.push(name);
			break;
		}
		case "antigravity":
			names = Object.entries(asRecord(readJsonRecord(join(homeDir, ".gemini", "antigravity", "mcp_config.json"))?.mcpServers) ?? {})
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		case "mcode":
			names = Object.entries(asRecord(readJsonRecord(join(homeDir, ".minimax", "mcp.json"))?.mcpServers) ?? {})
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		case "kimi":
			names = Object.entries(asRecord(readJsonRecord(join(homeDir, ".kimi-code", "mcp.json"))?.mcpServers) ?? {})
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		case "qwen":
			names = Object.entries(asRecord(readJsonRecord(join(homeDir, ".qwen", "settings.json"))?.mcpServers) ?? {})
				.filter(([, entry]) => isEnabledJsonEntry(entry))
				.map(([name]) => name);
			break;
		default:
			return [];
	}
	return normalizeAllowedMcps(names).requested.sort((a, b) => a.localeCompare(b));
}

/** A server entry the user has not turned off (`disabled: true` or `enabled: false`). */
function isEnabledJsonEntry(value: unknown): boolean {
	const entry = asRecord(value);
	return entry !== null && entry.disabled !== true && entry.enabled !== false;
}

/** How to start one MCP server over stdio. */
export interface WorkerMcpLaunch {
	command: string;
	args: string[];
	env?: Record<string, string>;
	cwd?: string;
	/**
	 * Codex: its tools run without asking. Only for a server that enforces its own limits, such as the armario of a
	 * read-only agent; a run that nobody watches cancels every call that waits for approval.
	 */
	preapproved?: boolean;
}

/**
 * How to start the MCP server `name` of this harness's user configuration, read from the same sources as
 * `prepareWorkerCapsule`. Null for a server reached by URL, a denied or unknown one, and Command Code. Engram starts
 * with its read-only tools unless `allowEngramWrite`.
 */
export function resolveWorkerMcpLaunch(harnessRaw: string, name: string, options: { homeDir?: string; allowEngramWrite?: boolean } = {}): WorkerMcpLaunch | null {
	const harness = canonicalHarnessName(harnessRaw.trim().toLowerCase());
	const homeDir = options.homeDir ?? homedir();
	if (normalizeAllowedMcps([name]).requested.length === 0) return null;
	const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);
	const envOf = (value: unknown): Record<string, string> | undefined => {
		const record = asRecord(value);
		if (!record) return undefined;
		const env = Object.fromEntries(Object.entries(record).filter((pair): pair is [string, string] => typeof pair[1] === "string"));
		return Object.keys(env).length ? env : undefined;
	};
	let launch: WorkerMcpLaunch | null = null;
	let key = name;
	const fromJson = (catalog: Record<string, unknown>): void => {
		const found = findCaseInsensitiveKey(catalog, name);
		const entry = found ? asRecord(catalog[found]) : null;
		if (!found || !entry || !isEnabledJsonEntry(entry)) return;
		key = found;
		if (Array.isArray(entry.command)) {
			const [command, ...args] = strings(entry.command);
			if (command) launch = { command, args, ...(envOf(entry.environment ?? entry.env) ? { env: envOf(entry.environment ?? entry.env) } : {}) };
		} else if (typeof entry.command === "string" && entry.command.trim()) {
			launch = { command: entry.command.trim(), args: strings(entry.args), ...(envOf(entry.env) ? { env: envOf(entry.env) } : {}), ...(typeof entry.cwd === "string" ? { cwd: entry.cwd } : {}) };
		}
	};
	switch (harness) {
		case "codex": {
			const configPath = join(homeDir, ".codex", "config.toml");
			if (!existsSync(configPath)) return null;
			const parsed = parseCodexMcpEntries(readFileSync(configPath, "utf8"));
			const found = findCaseInsensitiveKey(parsed, name);
			const entry = found ? parsed[found] : undefined;
			if (!found || !entry?.command || entry.disabled) return null;
			key = found;
			launch = { command: entry.command, args: entry.args ?? [], ...(entry.cwd ? { cwd: entry.cwd } : {}) };
			break;
		}
		case "claude":
			fromJson({ ...(asRecord(readJsonRecord(join(homeDir, ".claude", "settings.json"))?.mcpServers) ?? {}), ...(asRecord(readJsonRecord(join(homeDir, ".claude.json"))?.mcpServers) ?? {}) });
			break;
		case "pi":
		case "gentle-shell": {
			const gentleMcpPath = join(homeDir, ".pi", "gentle-ai", "mcp.json");
			const sourcePath = harness === "gentle-shell" && existsSync(gentleMcpPath) ? gentleMcpPath : join(homeDir, ".pi", "agent", "mcp.json");
			fromJson(asRecord(readJsonRecord(sourcePath)?.mcpServers) ?? {});
			break;
		}
		case "opencode": {
			const dir = join(homeDir, ".config", "opencode");
			const mcp = asRecord(readJsonRecord(existsSync(join(dir, "opencode.jsonc")) ? join(dir, "opencode.jsonc") : join(dir, "opencode.json"))?.mcp);
			if (!mcp) return null;
			const catalog: Record<string, unknown> = {};
			for (const [entryName, value] of Object.entries(mcp)) if (entryName !== "servers" && entryName !== "timeout" && asRecord(value)) catalog[entryName] = value;
			Object.assign(catalog, asRecord(mcp.servers) ?? {});
			fromJson(catalog);
			break;
		}
		case "antigravity":
			fromJson(asRecord(readJsonRecord(join(homeDir, ".gemini", "antigravity", "mcp_config.json"))?.mcpServers) ?? {});
			break;
		case "mcode":
			fromJson(asRecord(readJsonRecord(join(homeDir, ".minimax", "mcp.json"))?.mcpServers) ?? {});
			break;
		case "kimi":
			fromJson(asRecord(readJsonRecord(join(homeDir, ".kimi-code", "mcp.json"))?.mcpServers) ?? {});
			break;
		case "qwen":
			fromJson(asRecord(readJsonRecord(join(homeDir, ".qwen", "settings.json"))?.mcpServers) ?? {});
			break;
		default:
			return null;
	}
	const found: WorkerMcpLaunch | null = launch;
	if (!found) return null;
	// The name is the user's: what the server is comes from what it starts. idu-pi under another name is never started,
	// and Engram under another name still starts with its read-only tools.
	const started = [found.command, ...found.args].join(" ");
	if (/idu[-_]?pi/i.test(started)) return null;
	const engram = isEngramName(key) || /(^|[\\/\s'"])engram(\.exe|\.cmd|\.bat)?(['"\s]|$)/i.test(started);
	if (engram && !options.allowEngramWrite) return { ...found, command: engramBinary(found.command), args: ["mcp", `--tools=${ENGRAM_READ_ONLY_TOOLS_CSV}`] };
	return found;
}

/** Whether a clean capsule of this harness takes `extraMcps`. Command Code takes no MCP server at all. */
export function takesExtraMcps(harnessRaw: string): boolean {
	return ["codex", "claude", "pi", "gentle-shell", "opencode", "antigravity", "mcode", "kimi", "qwen"].includes(
		canonicalHarnessName(harnessRaw.trim().toLowerCase()),
	);
}

function selectJsonMcpServers(params: {
	requested: readonly string[];
	catalog: Record<string, unknown>;
	allowEngramWrite: boolean;
	extraMcps?: Record<string, WorkerMcpLaunch>;
}): {
	resolvedMcps: string[];
	missingMcps: string[];
	selectedServers: Record<string, unknown>;
} {
	const resolvedMcps: string[] = [];
	const missingMcps: string[] = [];
	const selectedServers: Record<string, unknown> = {};
	for (const name of params.requested) {
		const foundKey = findCaseInsensitiveKey(params.catalog, name);
		const entry = foundKey ? asRecord(params.catalog[foundKey]) : null;
		if (!entry || !isEnabledJsonEntry(entry)) {
			missingMcps.push(name);
			continue;
		}
		selectedServers[foundKey!] =
			isEngramName(foundKey!) && !params.allowEngramWrite
				? enforceReadOnlyEngramJsonEntry(entry)
				: entry;
		resolvedMcps.push(foundKey!);
	}
	for (const [name, launch] of Object.entries(params.extraMcps ?? {})) {
		selectedServers[name] = extraMcpEntry(launch, "json");
	}
	return { resolvedMcps, missingMcps, selectedServers };
}

/** An extra server in the shape each harness's capsule config takes. */
function extraMcpEntry(launch: WorkerMcpLaunch, shape: "json" | "opencode"): Record<string, unknown> {
	return shape === "opencode"
		? { type: "local", command: [launch.command, ...launch.args], enabled: true, ...(launch.env ? { environment: launch.env } : {}) }
		: { command: launch.command, args: launch.args, ...(launch.env ? { env: launch.env } : {}) };
}

/**
 * Preserves user-level `gh` and `git` configuration paths before an isolated capsule
 * overrides `HOME`, `USERPROFILE`, or `XDG_CONFIG_HOME` (especially on Windows, where `gh`
 * prioritizes `XDG_CONFIG_HOME` over `%APPDATA%\\GitHub CLI` and `git` reads `HOME\\.gitconfig`).
 */
function preserveHostGitAndGhEnv(homeDir: string, useHostAppData: boolean): Record<string, string> {
	const out: Record<string, string> = {};
	if (!process.env.GH_CONFIG_DIR) {
		const appData = useHostAppData && process.env.APPDATA ? process.env.APPDATA : join(homeDir, "AppData", "Roaming");
		const ghDir = process.platform === "win32" ? join(appData, "GitHub CLI") : join(homeDir, ".config", "gh");
		if (existsSync(ghDir)) out.GH_CONFIG_DIR = ghDir;
	}
	if (!process.env.GIT_CONFIG_GLOBAL) {
		const gitCfg = existsSync(join(homeDir, ".gitconfig"))
			? join(homeDir, ".gitconfig")
			: existsSync(join(homeDir, ".config", "git", "config"))
				? join(homeDir, ".config", "git", "config")
				: null;
		if (gitCfg) out.GIT_CONFIG_GLOBAL = gitCfg;
	}
	if (!process.env.GIT_TERMINAL_PROMPT) out.GIT_TERMINAL_PROMPT = "0";
	return out;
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
		...preserveHostGitAndGhEnv(homeDir, options.homeDir === undefined),
	};

	switch (harness) {
		case "codex": {
			const codexProfile: CodexCapsuleProfile = options.codexCapsuleProfile ?? "stock_with_residuals";
			const codexMcpOverrides: string[] = [];
			const resolvedMcps: string[] = [];
			const missingMcps: string[] = [];
			const resolvedEntries: Array<{ name: string; entry: CodexMcpEntry }> = [];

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
					resolvedEntries.push({ name: foundKey!, entry });
					const seg = tomlKeySegment(foundKey!);
					if (entry.command) {
						codexMcpOverrides.push(`mcp_servers.${seg}.command=${JSON.stringify(isEngramName(foundKey!) && !allowEngramWrite ? engramBinary(entry.command) : entry.command)}`);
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
			// Extra servers go in the overrides of the default profile; the isolated CODEX_HOME profile does not take them.
			for (const [name, launch] of Object.entries(options.extraMcps ?? {})) {
				const seg = tomlKeySegment(name);
				codexMcpOverrides.push(`mcp_servers.${seg}.command=${JSON.stringify(launch.command)}`);
				codexMcpOverrides.push(`mcp_servers.${seg}.args=${JSON.stringify(launch.args)}`);
				if (launch.preapproved) codexMcpOverrides.push(`mcp_servers.${seg}.default_tools_approval_mode="approve"`);
			}

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");

			if (codexProfile === "isolated_codex_home") {
				const sessionKey = options.codexCapsuleSessionKey?.trim() || options.runId;
				const capsuleDir = createCapsuleDir(iduHome, `codex-home-${sessionKey}`);
				const residuals: string[] = [];

				if (isPathInsideDir(capsuleDir, tmpdir())) {
					if (options.requireCodexHomeOutsideTemp) {
						cleanupWorkerCapsule(capsuleDir, iduHome);
						return {
							codexCapsuleProfile: codexProfile,
							codexAuthLinkMode: "absent",
							envOverrides: baseEnv,
							manifest: {
								mode,
								harness,
								requestedMcps: requested,
								deniedMcps: denied,
								resolvedMcps,
								missingMcps,
								isolation: "unsupported",
								residuals: [
									`Refused isolated CODEX_HOME inside system temp directory ("${capsuleDir}"); codex-cli cannot create helper binaries under %TEMP%.`,
								],
								configHash: computeConfigHash({ harness, mode, codexProfile, rejected: "under_temp" }),
							},
						};
					}
					residuals.push(
						"CODEX_HOME resides under system temp (acceptable for offline tests only; live codex-cli requires a directory outside %TEMP%).",
					);
				}

				// Wire auth.json using a write-isolated, refresh-token-stripped, read-only (0o400)
				// scoped credential file (NEVER hardlinked to `~/.codex/auth.json`!).
				// Security guarantees:
				//   1. Separate inode -> zero risk of mutating `~/.codex/auth.json` in place.
				//   2. `refresh_token` is stripped (`""`) -> capsule CANNOT rotate or invalidate the
				//      operator's global refresh token on the auth server.
				//   3. `OPENAI_API_KEY` is forced to `null` -> prevents metered API fallback.
				//   4. Fail-closed if JWT `access_token` expires in <30 min (operator refreshes via global `codex login`).
				//   5. Zero-overwritten and unlinked on `cleanupWorkerCapsule`.
				const sourceAuthPath = join(homeDir, ".codex", "auth.json");
				const targetAuthPath = join(capsuleDir, "auth.json");
				let codexAuthLinkMode: "scoped_readonly_no_refresh_token" | "absent" = "absent";
				if (existsSync(sourceAuthPath)) {
					try {
						const srcAuth = JSON.parse(readFileSync(sourceAuthPath, "utf8")) as Record<string, unknown>;
						const tokens = asRecord(srcAuth.tokens);
						const accessToken = typeof tokens?.access_token === "string" ? tokens.access_token : null;
						const expMs = parseJwtExpMs(accessToken);
						const minRemainingMs = 30 * 60 * 1000;
						if (expMs !== null && expMs - Date.now() < minRemainingMs) {
							const remMin = Math.round((expMs - Date.now()) / 60000);
							if (options.requireCodexAuthLink) {
								cleanupWorkerCapsule(capsuleDir, iduHome);
								return {
									codexCapsuleProfile: codexProfile,
									codexAuthLinkMode: "absent",
									envOverrides: baseEnv,
									manifest: {
										mode,
										harness,
										requestedMcps: requested,
										deniedMcps: denied,
										resolvedMcps,
										missingMcps,
										isolation: "unsupported",
										residuals: [
											`Codex access_token expires in ${remMin}m (<30m threshold); refresh via global codex login rather than inside isolated capsule.`,
										],
										configHash: computeConfigHash({ harness, mode, codexProfile, rejected: "access_token_expiring" }),
									},
								};
							}
							residuals.push(`Codex access_token expires in ${remMin}m (<30m threshold).`);
						} else {
							const scopedAuth = {
								auth_mode: srcAuth.auth_mode ?? "chatgpt",
								OPENAI_API_KEY: null,
								tokens: tokens
									? {
											id_token: tokens.id_token ?? null,
											access_token: accessToken,
											refresh_token: "",
											account_id: tokens.account_id ?? null,
										}
									: null,
								last_refresh: srcAuth.last_refresh ?? new Date().toISOString(),
							};
							if (existsSync(targetAuthPath)) {
								unlockFileAclForCleanup(targetAuthPath);
							}
							writeFileSync(targetAuthPath, JSON.stringify(scopedAuth, null, 2), {
								encoding: "utf8",
								mode: 0o600,
							});
							const aclApplied = applyReadOnlyFileAcl(targetAuthPath);
							if (!aclApplied && process.platform === "win32") {
								residuals.push(
									"Windows NTFS read-only DACL via icacls could not be confirmed on scoped auth.json (DOS read-only attribute only).",
								);
							}
							codexAuthLinkMode = "scoped_readonly_no_refresh_token";
						}
					} catch (err) {
						if (options.requireCodexAuthLink) {
							cleanupWorkerCapsule(capsuleDir, iduHome);
							return {
								codexCapsuleProfile: codexProfile,
								codexAuthLinkMode: "absent",
								envOverrides: baseEnv,
								manifest: {
									mode,
									harness,
									requestedMcps: requested,
									deniedMcps: denied,
									resolvedMcps,
									missingMcps,
									isolation: "unsupported",
									residuals: [
										`Failed to prepare write-isolated refresh-stripped auth.json: ${(err as Error).message}`,
									],
									configHash: computeConfigHash({ harness, mode, codexProfile, rejected: "auth_scope_failed" }),
								},
							};
						}
						residuals.push(`Could not prepare scoped auth.json (${(err as Error).message}).`);
					}
				} else if (options.requireCodexAuthLink) {
					cleanupWorkerCapsule(capsuleDir, iduHome);
					return {
						codexCapsuleProfile: codexProfile,
						codexAuthLinkMode: "absent",
						envOverrides: baseEnv,
						manifest: {
							mode,
							harness,
							requestedMcps: requested,
							deniedMcps: denied,
							resolvedMcps,
							missingMcps,
							isolation: "unsupported",
							residuals: ["Missing ~/.codex/auth.json required for isolated CODEX_HOME scoped auth."],
							configHash: computeConfigHash({ harness, mode, codexProfile, rejected: "auth_missing" }),
						},
					};
				}

				// Mirror ONLY mandatory restrictive (non-"allow") user rules into the isolated capsule,
				// never copying permissive "allow" shortcuts; project `.rules` stay active via `--ignore-rules` off.
				const restrictiveRulesMirrored = mirrorMandatoryRestrictiveCodexRules(homeDir, capsuleDir);
				if (restrictiveRulesMirrored > 0) {
					residuals.push(
						`Mirrored ${restrictiveRulesMirrored} mandatory restrictive (non-allow) execpolicy rule(s) into isolated CODEX_HOME/rules/mandatory-restrictive.rules.`,
					);
				}

				const winSandbox =
					options.codexWindowsSandboxMode !== undefined
						? options.codexWindowsSandboxMode
						: process.platform === "win32"
							? detectCodexWindowsSandboxMode(homeDir)
							: null;
				const disableOptional = options.codexDisableOptionalConnectors !== false;

				const tomlLines: string[] = [
					"# Managed by PODA/IDU-PI isolated CODEX_HOME capsule (global ~/.codex untouched).",
				];
				if (options.codexModelConfig?.model?.trim()) {
					tomlLines.push(`model = ${JSON.stringify(options.codexModelConfig.model.trim())}`);
				}
				if (options.codexModelConfig?.effort?.trim()) {
					tomlLines.push(
						`model_reasoning_effort = ${JSON.stringify(options.codexModelConfig.effort.trim())}`,
					);
				}
				if (options.codexModelConfig?.serviceTier?.trim()) {
					tomlLines.push(
						`service_tier = ${JSON.stringify(options.codexModelConfig.serviceTier.trim())}`,
					);
				}
				tomlLines.push('sandbox_mode = "workspace-write"');
				tomlLines.push('approval_policy = "never"');

				if (winSandbox === "unelevated" || winSandbox === "elevated") {
					tomlLines.push("", "[windows]", `sandbox = ${JSON.stringify(winSandbox)}`);
				}

				if (disableOptional) {
					tomlLines.push(
						"",
						"[agents]",
						"enabled = false",
						"",
						"[features]",
						"apps = false",
						"plugins = false",
						"remote_plugin = false",
					);
				}

				for (const item of resolvedEntries) {
					tomlLines.push("", renderCodexMcpServerTomlBlock(item.name, item.entry, allowEngramWrite));
				}

				writeFileSync(join(capsuleDir, "config.toml"), `${tomlLines.join("\n")}\n`, "utf8");

				// Honest classification: NEVER declare "certified" until live effective exposure is verified!
				residuals.push(
					"isolated_codex_home (unverified live; excludes ~/.codex/AGENTS.md, ~/.codex/skills, codex_apps & plugins, while 4 built-in Codex system skills remain and --ignore-rules stays disabled to preserve project .rules)",
				);

				const configHash = computeConfigHash({
					harness,
					mode,
					codexProfile,
					winSandbox,
					disableOptional,
					resolvedMcps,
					modelConfig: options.codexModelConfig ?? null,
				});

				return {
					capsuleDir,
					codexMcpOverrides: [],
					codexCapsuleProfile: codexProfile,
					preserveCapsuleForResume: options.preserveForResume ?? true,
					codexAuthLinkMode,
					envOverrides: {
						...baseEnv,
						CODEX_HOME: capsuleDir,
					},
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

			const residuals = ["~/.codex/AGENTS.md still loads under --ignore-user-config (R-06)"];
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--ignore-user-config"],
				codexMcpOverrides,
			});

			return {
				codexMcpOverrides,
				codexCapsuleProfile: "stock_with_residuals",
				preserveCapsuleForResume: false,
				codexAuthLinkMode: "not_applicable",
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
			}
			for (const [name, launch] of Object.entries(options.extraMcps ?? {})) selectedServers[name] = extraMcpEntry(launch, "json");
			if (Object.keys(selectedServers).length > 0) {
				capsuleDir = createCapsuleDir(iduHome, options.runId);
				mcpConfigPath = join(capsuleDir, "mcp.json");
				writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2), "utf8");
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
			}
			for (const [name, launch] of Object.entries(options.extraMcps ?? {})) selectedServers[name] = extraMcpEntry(launch, "json");
			if (Object.keys(selectedServers).length > 0) {
				capsuleDir = createCapsuleDir(iduHome, options.runId);
				mcpConfigPath = join(capsuleDir, "mcp.json");
				writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2), "utf8");
			}

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const envOverrides: Record<string, string> = {
				...baseEnv,
				GENTLE_PI_AGENTS_CHILD: "1",
				GENTLE_PI_AUTONOMOUS_MODE: "1",
				GENTLE_PI_NO_SKILL_REGISTRY: "1",
				GENTLE_SHELL_NO_AUTO_SETUP: "1",
				// The adapter keeps normal file merge behavior with --mcp-config; exclusive mode reads only that file.
				PI_MCP_CONFIG_MODE: "exclusive",
			};

			const piResiduals: string[] = [];
			const piMcpAdapterAvailable = findPiMcpAdapterPath(homeDir) !== null;
			if (mcpConfigPath && !piMcpAdapterAvailable) {
				const names = Object.keys(selectedServers);
				piResiduals.push(
					`pi-mcp-adapter is not installed under ${join(homeDir, ".pi", "agent")}; ${harness} starts with --no-mcp without ${names.length ? names.join(", ") : "capsule MCP servers"}.`,
				);
			}
			let isolatedPiAgentDir: string | undefined;
			if (options.isolatePiAgentDir) {
				if (!capsuleDir) capsuleDir = createCapsuleDir(iduHome, options.runId);
				isolatedPiAgentDir = join(capsuleDir, "pi-agent-dir");
				mkdirSync(isolatedPiAgentDir, { recursive: true });
				writeFileSync(
					join(isolatedPiAgentDir, "settings.json"),
					JSON.stringify(
						{
							quietStartup: true,
							compaction: { enabled: true },
							packages: [],
							extensions: [],
							skills: [],
							prompts: [],
							themes: [],
						},
						null,
						2,
					),
					"utf8",
				);
				const providersObj: Record<string, unknown> = {};
				if (options.piAgentProviderConfig) {
					const pCfg = options.piAgentProviderConfig;
					providersObj[pCfg.providerId] = {
						baseUrl: pCfg.baseUrl,
						api: pCfg.api,
						apiKey: `$${pCfg.apiKeyEnvVar}`,
						// Command Code answers 400 session_id_required without a session header since 2026-12-23; Pi sends its own only when told to.
						...(isCommandCodeUrl(pCfg.baseUrl) ? { compat: { sendSessionAffinityHeaders: true } } : {}),
						models: pCfg.models,
					};
				}
				writeFileSync(
					join(isolatedPiAgentDir, "models.json"),
					JSON.stringify({ providers: providersObj }, null, 2),
					"utf8",
				);
				if (options.cockpitPiAgentDir) {
					const cockpitNorm = resolve(options.cockpitPiAgentDir).toLowerCase();
					const workerNorm = resolve(isolatedPiAgentDir).toLowerCase();
					const homePiNorm = resolve(homeDir, ".pi", "agent").toLowerCase();
					if (workerNorm === cockpitNorm || workerNorm === homePiNorm) {
						throw new Error(
							`Pi capsule isolation violation: worker PI_CODING_AGENT_DIR ("${isolatedPiAgentDir}") MUST stay strictly separate from cockpit/global agent dir.`,
						);
					}
				}
				envOverrides.PI_CODING_AGENT_DIR = isolatedPiAgentDir;
				if (options.piSessionDir) {
					const resolvedSessionDir = resolve(options.piSessionDir);
					if (
						isolatedPiAgentDir &&
						resolvedSessionDir.toLowerCase() === resolve(isolatedPiAgentDir).toLowerCase()
					) {
						throw new Error(
							`Pi session storage violation: PI_CODING_AGENT_SESSION_DIR ("${resolvedSessionDir}") must stay separated from disposable PI_CODING_AGENT_DIR ("${isolatedPiAgentDir}").`,
						);
					}
					if (existsSync(resolvedSessionDir) && lstatSync(resolvedSessionDir).isSymbolicLink()) {
						throw new Error(
							`Pi session storage violation: PI_CODING_AGENT_SESSION_DIR ("${resolvedSessionDir}") must not be a symlink/junction.`,
						);
					}
					mkdirSync(resolvedSessionDir, { recursive: true });
					try {
						chmodSync(resolvedSessionDir, 0o700);
						chmodSync(isolatedPiAgentDir, 0o700);
					} catch {
						// Best effort on win32
					}
					envOverrides.PI_CODING_AGENT_SESSION_DIR = resolvedSessionDir;
				}
				piResiduals.push(
					"Pi built-in coding tools (read, bash, edit, write) remain active for workspace permissions; future PODA Pi cockpit stays strictly decoupled via isolated PI_CODING_AGENT_DIR.",
				);
				piResiduals.push(
					"Pi binary retains compiled built-in provider names internally; enforced via explicit --provider/--model, stripped foreign API keys, and stream provider assertion.",
				);
			} else if (options.piSessionDir) {
				const resolvedSessionDir = resolve(options.piSessionDir);
				mkdirSync(resolvedSessionDir, { recursive: true });
				envOverrides.PI_CODING_AGENT_SESSION_DIR = resolvedSessionDir;
			}

			const configHash = computeConfigHash({
				harness,
				mode,
				flags: [
					"--no-extensions",
					"--no-skills",
					...(options.isolatePiAgentDir ? ["--no-prompt-templates", "--no-themes", "--no-approve", "--agent-dir"] : []),
					...(options.piSessionDir ? ["--session-dir"] : []),
					"--no-context-files",
					mcpConfigPath && piMcpAdapterAvailable ? "-e" : "",
					mcpConfigPath && piMcpAdapterAvailable ? "--mcp-config" : "--no-mcp",
				].filter(Boolean),
				mcpServers: selectedServers,
				...(options.isolatePiAgentDir ? { isolatedPiAgentDir: Boolean(isolatedPiAgentDir) } : {}),
				...(options.piSessionDir ? { piSessionDirConfigured: true } : {}),
			});

			return {
				capsuleDir,
				mcpConfigPath,
				...(options.piSessionDir ? { authorizedSessionDir: resolve(options.piSessionDir) } : {}),
				envOverrides,
				manifest: {
					mode,
					harness,
					requestedMcps: requested,
					deniedMcps: denied,
					resolvedMcps,
					missingMcps,
					isolation: options.isolatePiAgentDir ? "stock_with_residuals" : "certified",
					residuals: piResiduals,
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
			}
			for (const [name, launch] of Object.entries(options.extraMcps ?? {})) selectedServers[name] = extraMcpEntry(launch, "opencode");
			if (Object.keys(selectedServers).length > 0) {
				sanitized.mcp = { servers: selectedServers };
			}

			const readOnlyPermission = options.readOnly ? openCodeReadOnlyPermission(Object.keys(selectedServers), allowEngramWrite) : null;
			if (readOnlyPermission) {
				// Overwrite any permission/agent key copied from the user's global config.
				sanitized.permission = readOnlyPermission;
				sanitized.agent = { build: { permission: readOnlyPermission } };
			} else {
				// Append after the user's rules (last matching wins); a user `permissions` array or legacy `permission` is left intact.
				const existing = sanitized.permissions;
				if (existing === undefined || Array.isArray(existing)) {
					sanitized.permissions = [...(Array.isArray(existing) ? existing : []), ...OPENCODE_SHELL_PROCESS_KILL_DENY_RULES];
				}
			}

			const isolatedCfgPath = join(ocCfgDir, "opencode.json");
			writeFileSync(isolatedCfgPath, JSON.stringify(sanitized, null, 2), "utf8");

			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const isolateDataHome = Boolean(options.isolateOpenCodeDataHome);
			const isolatedDataHome = join(ocHome, ".local", "share");
			const isolatedOpenCodeDataDir = join(isolatedDataHome, "opencode");
			if (isolateDataHome) {
				mkdirSync(isolatedOpenCodeDataDir, { recursive: true });
			}
			// Keep XDG_DATA_HOME, XDG_CACHE_HOME, and OPENCODE_DB pointed at the
			// real user home unless `isolateOpenCodeDataHome` isolates auth/db inside capsule.
			const envOverrides: Record<string, string> = {
				...baseEnv,
				HOME: ocHome,
				USERPROFILE: ocHome,
				XDG_CONFIG_HOME: join(ocHome, ".config"),
				XDG_STATE_HOME: join(ocHome, ".local", "state"),
				XDG_DATA_HOME: isolateDataHome ? isolatedDataHome : join(homeDir, ".local", "share"),
				XDG_CACHE_HOME: join(homeDir, ".cache"),
				OPENCODE_CONFIG: isolatedCfgPath,
				OPENCODE_DB: isolateDataHome
					? join(isolatedOpenCodeDataDir, "opencode.db")
					: join(homeDir, ".local", "share", "opencode", "opencode.db"),
				...(options.readOnly ? openCodeReadOnlyEnv(Object.keys(selectedServers), allowEngramWrite) : {}),
			};
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["--standalone", "--agent", "build", ...(options.readOnly ? ["read-only"] : [])],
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

		case "antigravity": {
			const capsuleDir = createCapsuleDir(iduHome, options.runId);
			const geminiDir = join(capsuleDir, "gemini");
			mkdirSync(geminiDir, { recursive: true });
			for (const authFile of ["antigravity-unified-session", "oauth_creds.json", "google_accounts.json"]) {
				linkFileWithoutReading(join(homeDir, ".gemini", authFile), join(geminiDir, authFile));
			}
			const catalog = asRecord(readJsonRecord(join(homeDir, ".gemini", "antigravity", "mcp_config.json"))?.mcpServers) ?? {};
			const { resolvedMcps, missingMcps, selectedServers } = selectJsonMcpServers({
				requested,
				catalog,
				allowEngramWrite,
				extraMcps: options.extraMcps,
			});
			let mcpConfigPath: string | undefined;
			if (Object.keys(selectedServers).length > 0) {
				mcpConfigPath = join(capsuleDir, "mcp.json");
				writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2), "utf8");
			}
			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = [
				"ACP stock worker keeps Antigravity workspace tools; global GEMINI.md, skills, hooks and user MCPs are excluded",
			];
			const configHash = computeConfigHash({
				harness,
				mode,
				flags: ["acp", "--include-default-customizations=false"],
				mcpServers: selectedServers,
			});
			return {
				capsuleDir,
				mcpConfigPath,
				capsuleAgyGeminiDir: geminiDir,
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

		case "mcode": {
			const capsuleDir = createCapsuleDir(iduHome, options.runId);
			const mcodeDataDir = join(capsuleDir, "mcode-data");
			mkdirSync(mcodeDataDir, { recursive: true });
			linkDirWithoutReading(join(homeDir, ".minimax", "auth"), join(mcodeDataDir, "auth"));
			const catalog = asRecord(readJsonRecord(join(homeDir, ".minimax", "mcp.json"))?.mcpServers) ?? {};
			const { resolvedMcps, missingMcps, selectedServers } = selectJsonMcpServers({
				requested,
				catalog,
				allowEngramWrite,
				extraMcps: options.extraMcps,
			});
			const mcpConfigPath = join(mcodeDataDir, "mcp.json");
			writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2), "utf8");
			const capsuleConfigPath = join(capsuleDir, "mcode-capsule.yaml");
			const capsuleYaml = [
				"agents:",
				"  default:",
				"    persona:",
				"      enabled: false",
				"    builtinTools: []",
				"    skills: []",
				"    features:",
				"      mavis: false",
				"      delegation: false",
				"      webSearch: false",
				"memory:",
				"  enabled: false",
				"  proactive: false",
				"askUser:",
				"  enabled: false",
				"skills:",
				"  external:",
				"    enabled: false",
				"skillEvolve:",
				"  enabled: false",
				"beta:",
				"  autoMemory: false",
				"  skillEvolve: false",
				"  threadGoal: false",
				"  mcodeTools: false",
				"  ptc: false",
				"  ptcScripts: false",
				"  ptcStore: false",
				"  pluginMarketplaces: false",
			].join("\n");
			writeFileSync(capsuleConfigPath, `${capsuleYaml}\n`, "utf8");
			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = [
				"Isolated MINIMAX_DATA_DIR with minimal YAML keeps built-in workspace tools; user skills, persona, memory and foreign MCPs are excluded",
			];
			const configHash = computeConfigHash({ harness, mode, mcpServers: selectedServers });
			return {
				capsuleDir,
				mcpConfigPath,
				capsuleConfigPath,
				envOverrides: { ...baseEnv, MINIMAX_DATA_DIR: mcodeDataDir },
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

		case "kimi": {
			const capsuleDir = createCapsuleDir(iduHome, options.runId);
			const kimiHome = join(capsuleDir, "kimi-home");
			const skillsDir = join(capsuleDir, "empty-skills");
			mkdirSync(kimiHome, { recursive: true });
			mkdirSync(skillsDir, { recursive: true });
			linkDirWithoutReading(join(homeDir, ".kimi-code", "credentials"), join(kimiHome, "credentials"));
			linkFileWithoutReading(join(homeDir, ".kimi-code", "config.toml"), join(kimiHome, "config.toml"));
			const catalog = asRecord(readJsonRecord(join(homeDir, ".kimi-code", "mcp.json"))?.mcpServers) ?? {};
			const { resolvedMcps, missingMcps, selectedServers } = selectJsonMcpServers({
				requested,
				catalog,
				allowEngramWrite,
				extraMcps: options.extraMcps,
			});
			const mcpConfigPath = join(kimiHome, "mcp.json");
			writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: selectedServers }, null, 2), "utf8");
			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = [
				"Isolated KIMI_CODE_HOME with empty --skills-dir and selective mcp.json; built-in workspace tools remain active",
			];
			const configHash = computeConfigHash({ harness, mode, mcpServers: selectedServers });
			return {
				capsuleDir,
				mcpConfigPath,
				capsuleSkillsDir: skillsDir,
				envOverrides: {
					...baseEnv,
					KIMI_CODE_HOME: kimiHome,
					KIMI_DISABLE_CRON: "1",
					KIMI_DISABLE_TELEMETRY: "1",
				},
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

		case "qwen": {
			const capsuleDir = createCapsuleDir(iduHome, options.runId);
			const qwenHome = join(capsuleDir, "qwen-home");
			const qwenDir = join(qwenHome, ".qwen");
			const qwenRuntime = join(capsuleDir, "qwen-runtime");
			mkdirSync(qwenDir, { recursive: true });
			mkdirSync(qwenRuntime, { recursive: true });
			const hasOauth = linkFileWithoutReading(join(homeDir, ".qwen", "oauth_creds.json"), join(qwenDir, "oauth_creds.json"));
			linkFileWithoutReading(join(homeDir, ".qwen", "google_accounts.json"), join(qwenDir, "google_accounts.json"));
			const catalog = asRecord(readJsonRecord(join(homeDir, ".qwen", "settings.json"))?.mcpServers) ?? {};
			const { resolvedMcps, missingMcps, selectedServers } = selectJsonMcpServers({
				requested,
				catalog,
				allowEngramWrite,
				extraMcps: options.extraMcps,
			});
			const settings: Record<string, unknown> = { mcpServers: selectedServers };
			if (hasOauth && !process.env.OPENAI_API_KEY && !process.env.DASHSCOPE_API_KEY && !process.env.GEMINI_API_KEY) {
				settings.security = { auth: { selectedType: "qwen-oauth" } };
			}
			const mcpConfigPath = join(qwenDir, "settings.json");
			writeFileSync(mcpConfigPath, JSON.stringify(settings, null, 2), "utf8");
			baseEnv.IDU_WORKER_ALLOWED_MCPS = resolvedMcps.join(",");
			const residuals = [
				"Isolated Qwen HOME with --extensions __none__ and selective mcpServers; built-in workspace tools remain active",
			];
			const configHash = computeConfigHash({ harness, mode, mcpServers: selectedServers });
			return {
				capsuleDir,
				mcpConfigPath,
				capsuleAllowedMcps: Object.keys(selectedServers),
				envOverrides: {
					...baseEnv,
					HOME: qwenHome,
					USERPROFILE: qwenHome,
					QWEN_RUNTIME_DIR: qwenRuntime,
				},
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
		if (existsSync(root) && lstatSync(target).isSymbolicLink()) {
			// Refuse recursive deletion across symlinks/junctions: unlink the link entry itself ONLY if inside root.
			unlinkSync(target);
			return true;
		}
		if (existsSync(root)) {
			const realRoot = realpathSync(root);
			const realTarget = realpathSync(target);
			const rrNorm = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
			const rtNorm = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
			if (rtNorm === rrNorm || !rtNorm.startsWith(`${rrNorm}${sep}`)) {
				return false;
			}
		}
		// Unlock NTFS/POSIX read-only ACL and perform best-effort logical overwrite + unlink
		// (not an absolute physical erasure guarantee on SSD/NTFS) before directory removal.
		// Unlink nested directory junctions first so rmSync never walks outside capsuleDir.
		const unlinkNestedJunctions = (dir: string, depth: number): void => {
			if (depth > 3) return;
			try {
				for (const entry of readdirSync(dir)) {
					const full = join(dir, entry);
					try {
						const st = lstatSync(full);
						if (st.isSymbolicLink()) unlinkSync(full);
						else if (st.isDirectory()) unlinkNestedJunctions(full, depth + 1);
					} catch {
						// best effort
					}
				}
			} catch {
				// best effort
			}
		};
		unlinkNestedJunctions(target, 0);
		bestEffortOverwriteAndUnlink(join(target, "auth.json"));
		rmSync(target, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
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
