/**
 * PODA terminal — how other CLIs are opened clean, measured one by one.
 *
 * What each CLI sends to the model was read with a local fake provider (no key involved), and only a recipe whose request carried
 * `idu_do` alone, without the user's instructions, skills, plugins or MCP servers, is here. The CLI keeps its own system prompt, which
 * says nothing about the user.
 */
import { existsSync, lstatSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { getIduHome } from "../../config-defaults.js";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { formatModelForOpenCode } from "../../effort.js";
import type { ReasoningEffort } from "../../types.js";
import { PODA_PARENT_ENV, parentEnvNote } from "./parent-env.js";

export interface CleanLaunch {
	/** Optional override executable (e.g. a Node bridge binary) when not running the CLI executable directly. */
	readonly command?: string;
	readonly args: string[];
	readonly env: Record<string, string>;
	/** Prompt or input text written to stdin when the CLI takes `--input -` or reads from stdin. */
	readonly stdin?: string;
	/** An empty folder: no instructions of a project are read from it. */
	readonly cwd: string;
	/** The primary name of `idu_do`, as this CLI calls it. */
	readonly toolName: string;
	/** Every tool name accepted in this clean session (defaults to `[toolName]` when omitted). */
	readonly allowedTools?: ReadonlySet<string>;
	/** Variables of the parent that would bring back what the recipe took away: they are removed before the recipe's own are set. */
	readonly dropEnv: RegExp;
	cleanup(): void;
}

export interface CleanRecipeParams {
	readonly model: string;
	readonly effort: string;
	readonly text: string;
	readonly sessionId: string | null;
	readonly serverPath: string;
	/** The environment of the idu_do server: the policy of the screen. */
	readonly policy: Record<string, string>;
	readonly nodePath: string;
	/** Optional configured executable for this CLI. */
	readonly cliCommand?: string;
	/** Where the CLI is started. Default: a folder of PODA's own, the same each time, that must stay empty. */
	readonly cwdRoot?: string;
	/** Optional override for the user's real home directory (mainly for tests). */
	readonly userHome?: string;
}

const DEFAULT_SYSTEM_PROMPT =
	"You are PODA's orchestrator running in an intentionally empty folder. Use idu_do (with look, need/agent, or no args for snapshot) to inspect and work in the real project.";

/**
 * The folder where a CLI is started: the same each time, so that it finds its sessions again (opencode ties a session to its folder),
 * and empty, so that it reads no instructions of a project. Something written in it is a reason to refuse, not to read it.
 */
export function cleanWorkingFolder(cli: string, root = join(getIduHome(), "runtime", "poda-terminal")): string {
	const dir = join(root, `cwd-${cli}`);
	mkdirSync(dir, { recursive: true });
	const found = readdirSync(dir);
	if (found.length > 0) throw new Error(`La carpeta de arranque de ${cli} (${dir}) debería estar vacía y tiene ${found.length} cosas: no la uso. Vacíala y vuelve a intentar.`);
	return dir;
}

/**
 * opencode: its configuration folder is replaced by a private one that declares only the server of idu_do and turns every tool off but
 * that one; its data folder, where the user's logins are, is left alone, so nothing is copied. A title is given so that it does not make
 * a second call to name the session. Measured with opencode 2.6.4: one request, tools `idu-pi_idu_do` alone, a system prompt of 1,675
 * characters of its own.
 */
/** The private configuration of opencode and its environment, also used to list its models as the clean session sees them. */
export function opencodeCleanConfig(params: Pick<CleanRecipeParams, "serverPath" | "policy" | "nodePath" | "cwdRoot">): { readonly env: Record<string, string>; readonly cwd: string; readonly dropEnv: RegExp; cleanup(): void } {
	const root = mkdtempSync(join(tmpdir(), "poda-opencode-"));
	const cleanup = (): void => {
		try {
			rmSync(root, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// A process still closing can hold the folder on Windows; it holds the list of the one server and the user's OpenCode variables, if any.
		}
	};
	try {
		const configHome = join(root, "config");
		mkdirSync(join(configHome, "opencode"), { recursive: true });
		const cwd = cleanWorkingFolder("opencode", params.cwdRoot);
		const env = { XDG_CONFIG_HOME: configHome, OPENCODE_DISABLE_CLAUDE_CODE: "1", OPENCODE_DISABLE_PROJECT_CONFIG: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" };
		// The parent's own overrides of opencode would be merged over the private configuration.
		const dropEnv = /^OPENCODE_/i;
		// idu_do runs in this environment; it puts the user's back, so that its agents see every provider of the user's OpenCode.
		const environment = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "opencode") };
		const config = {
			$schema: "https://opencode.ai/config.json",
			mcp: { "idu-pi": { type: "local", command: [params.nodePath, params.serverPath], enabled: true, environment } },
			tools: { "*": false, "idu-pi_idu_do": true },
			instructions: [],
			share: "disabled",
			autoupdate: false,
		};
		writeFileSync(join(configHome, "opencode", "opencode.json"), `${JSON.stringify(config, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return { env, cwd, dropEnv, cleanup };
	} catch (err) {
		cleanup();
		throw err;
	}
}

export function opencodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const prepared = opencodeCleanConfig(params);
	const model = params.model && params.model !== "auto" ? formatModelForOpenCode(params.model, params.effort !== "auto" ? (params.effort as ReasoningEffort) : undefined) : null;
	const resume = params.sessionId && params.sessionId.startsWith("ses") ? params.sessionId : null;
	// After `--` the message is text, even if it begins with a dash (measured with opencode 2.6.4). `--thinking` puts the model's
	// reasoning in the stream, so that the user sees why it delegates.
	return {
		args: ["run", "--standalone", "--format", "json", "--thinking", "--title", "PODA", ...(model ? ["--model", model] : []), ...(resume ? ["--session", resume] : []), "--", params.text],
		env: prepared.env,
		cwd: prepared.cwd,
		toolName: "idu-pi_idu_do",
		dropEnv: prepared.dropEnv,
		cleanup: prepared.cleanup,
	};
}

function runtimeBaseRoot(cwdRoot?: string): string {
	return cwdRoot ?? join(getIduHome(), "runtime", "poda-terminal");
}

function removeEntryIfExists(targetPath: string): void {
	try {
		const stat = lstatSync(targetPath);
		if (stat.isDirectory() && !stat.isSymbolicLink()) rmSync(targetPath, { recursive: true, force: true });
		else unlinkSync(targetPath);
	} catch {
		// Nothing to remove.
	}
}

/** Link a credential directory without copying or reading its contents (Windows junction / POSIX symlink). */
export function linkDirWithoutReading(sourceDir: string, targetDir: string): boolean {
	if (!existsSync(sourceDir)) return false;
	removeEntryIfExists(targetDir);
	try {
		symlinkSync(sourceDir, targetDir, process.platform === "win32" ? "junction" : "dir");
		return true;
	} catch {
		return false;
	}
}

/** Link a single credential file without reading or copying secret bytes (symlink first, hardlink fallback on Windows). */
export function linkFileWithoutReading(sourceFile: string, targetFile: string): boolean {
	if (!existsSync(sourceFile)) return false;
	removeEntryIfExists(targetFile);
	try {
		symlinkSync(sourceFile, targetFile, "file");
		return true;
	} catch {
		try {
			linkSync(sourceFile, targetFile);
			return true;
		} catch {
			return false;
		}
	}
}

function mkTmpCleanup(prefix: string): { root: string; cleanup(): void } {
	const root = mkdtempSync(join(tmpdir(), prefix));
	return {
		root,
		cleanup(): void {
			try {
				rmSync(root, { recursive: true, force: true, maxRetries: 3 });
			} catch {
				// Best effort on Windows when a child is still closing handles.
			}
		},
	};
}

/**
 * codex: isolated CODEX_HOME (so ~/.codex/AGENTS.md and skills never load), auth.json linked
 * when present, all optional/shell/web/image tools turned off, leaving `idu_do` plus Codex's
 * built-in resource/message helpers (`list_mcp_resources`, `message_user`, etc.).
 */
export function codexCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("codex", params.cwdRoot);
	const codexHome = join(base, "home-codex");
	mkdirSync(codexHome, { recursive: true });
	for (const stale of ["AGENTS.md", "skills", "plugins", "rules", "config.toml"]) removeEntryIfExists(join(codexHome, stale));
	linkFileWithoutReading(join(home, ".codex", "auth.json"), join(codexHome, "auth.json"));

	const env = { CODEX_HOME: codexHome };
	const dropEnv = /^CODEX_/i;
	const serverEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "codex") };
	const tomlEnv = Object.entries(serverEnv)
		.map(([k, v]) => `${JSON.stringify(k)}=${JSON.stringify(v)}`)
		.join(",");
	const mcpOverride = `mcp_servers.idu_pi={command=${JSON.stringify(params.nodePath)},args=[${JSON.stringify(params.serverPath)}],env={${tomlEnv}},default_tools_approval_mode="approve"}`;
	const model = params.model && params.model !== "auto" ? params.model : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	const common = [
		"--json",
		"--skip-git-repo-check",
		"--ignore-user-config",
		"--ignore-rules",
		"--no-subagents",
		"--disable", "view_image",
		"--disable", "apps",
		"--disable", "shell_tool",
		"--disable", "goals",
		"-c", 'web_search="disabled"',
		"-c", mcpOverride,
		...(model ? ["-m", model] : []),
		...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
	];
	const args = resume ? ["exec", "resume", ...common, resume, "--", params.text] : ["exec", "-s", "read-only", ...common, "--", params.text];
	return {
		args,
		env,
		cwd,
		toolName: "idu_pi.idu_do",
		allowedTools: new Set([
			"idu_pi.idu_do",
			"mcp__idu_pi__idu_do",
			"idu_do",
			"message_user",
			"list_mcp_resources",
			"list_mcp_resource_templates",
			"read_mcp_resource",
		]),
		dropEnv,
		cleanup() {},
	};
}

/**
 * mcode: isolated MINIMAX_DATA_DIR with `auth` junctioned, minimal YAML turning off all 20 built-in
 * file/shell/web tools and user skills/persona/memory, exposing `idu_do` plus MiniMax's harmless
 * internal orchestration helpers (`task_*`, `tool_search`, `mcp_invoke`).
 */
export function mcodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("mcode", params.cwdRoot);
	const dataDir = join(base, "home-mcode");
	mkdirSync(dataDir, { recursive: true });
	linkDirWithoutReading(join(home, ".minimax", "auth"), join(dataDir, "auth"));
	const { root, cleanup } = mkTmpCleanup("poda-mcode-");
	try {
		const env = { MINIMAX_DATA_DIR: dataDir };
		const dropEnv = /^MINIMAX_/i;
		const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "mcode") };
		writeFileSync(
			join(dataDir, "mcp.json"),
			`${JSON.stringify({ mcpServers: { "idu-pi": { type: "stdio", command: params.nodePath, args: [params.serverPath], env: mcpEnv } } }, null, 2)}\n`,
			{ encoding: "utf8", mode: 0o600 },
		);
		const minimalYaml = [
			"agents:",
			"  default:",
			"    persona:",
			"      enabled: false",
			"    tools: []",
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
		const configPath = join(root, "minimal.yaml");
		writeFileSync(configPath, `${minimalYaml}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
		const model = params.model && params.model !== "auto" ? params.model : null;
		const effort = params.effort && params.effort !== "auto" ? params.effort : null;
		const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
		return {
			args: [
				"exec",
				"--cwd", cwd,
				"--config", configPath,
				"--permission", "full",
				"--output-format", "stream-json",
				"--system-prompt", DEFAULT_SYSTEM_PROMPT,
				...(model ? ["--model", model] : []),
				...(effort ? ["--effort", effort] : []),
				...(resume ? ["--session", resume] : []),
				"--input", "-",
				"--input-format", "text",
			],
			stdin: params.text,
			env,
			cwd,
			toolName: "mcp__idu-pi__idu_do",
			allowedTools: new Set([
				"mcp__idu-pi__idu_do",
				"idu-pi_idu_do",
				"idu_do",
				"mcp_invoke",
				"tool_search",
				"task_query",
				"task_output",
				"task_stop",
			]),
			dropEnv,
			cleanup,
		};
	} catch (err) {
		cleanup();
		throw err;
	}
}

/**
 * commandcode: keeps the user's ~/.commandcode auth untouched while stripping skills, plugins and
 * built-in/user MCP tools through PODA's `--mod` extension (`cmd.setActiveTools(["idu_do"])`),
 * leaving `idu_do` (and cmdc's internal `search_tools` placeholder).
 */
export function commandcodeCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const cwd = cleanWorkingFolder("commandcode", params.cwdRoot);
	const modPath = join(dirname(params.serverPath), "cmdc-idu-do.js");
	const model = params.model && params.model !== "auto" ? params.model : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		args: [
			"--no-skills",
			"--no-plugins",
			"--skip-onboarding",
			"--no-auto-update",
			"--mod", modPath,
			"--output-format", "json",
			"--yolo",
			...(model ? ["-m", model] : []),
			...(effort ? ["--effort", effort] : []),
			...(resume ? ["--session", resume] : []),
			"-p", params.text,
		],
		env: {
			PODA_CMDC_SERVER: params.serverPath,
			PODA_CMDC_NODE: params.nodePath,
			PODA_CMDC_POLICY: JSON.stringify(params.policy),
		},
		cwd,
		toolName: "idu_do",
		allowedTools: new Set(["idu_do", "search_tools"]),
		dropEnv: /^PODA_CMDC_/i,
		cleanup() {},
	};
}

/** agy's own tools that change something or start agents: an orchestrator does both through `idu_do`. A regular expression of whole names. */
export const AGY_OWN_TOOLS = "run_command|write_file|edit_file|.*subagent.*";

/**
 * antigravity: launches `agy acp --stdio` through PODA's local ACP bridge with isolated
 * `--gemini-dir` (only auth directories junctioned), isolated `--app-data-dir`,
 * `--include-default-customizations=false`, and `idu-pi` passed inline over local HTTP MCP.
 */
export function antigravityCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("antigravity", params.cwdRoot);
	const geminiDir = join(base, "home-agy-gemini");
	mkdirSync(geminiDir, { recursive: true });
	for (const stale of ["GEMINI.md", "skills", "rules", "hooks.json", "settings.json", "antigravity", "antigravity-cli", "antigravity-unified-session", "oauth_creds.json", "google_accounts.json"]) {
		removeEntryIfExists(join(geminiDir, stale));
	}
	for (const authFile of ["antigravity-unified-session", "oauth_creds.json", "google_accounts.json"]) {
		linkFileWithoutReading(join(home, ".gemini", authFile), join(geminiDir, authFile));
	}
	// agy cannot be opened without its own tools. The ones that act or start agents are denied before they run, and the refusal says
	// what to use: without it, asked for "an agent", agy starts one of its own (measured with agy 1.6.4). It costs no text in the prompt.
	const configDir = join(geminiDir, "config");
	mkdirSync(configDir, { recursive: true });
	// Written only when it changes: another turn of agy may be reading them.
	const write = (name: string, value: object): void => {
		const path = join(configDir, name);
		const text = JSON.stringify(value);
		if (!existsSync(path) || readFileSync(path, "utf8") !== text) writeFileSync(path, text);
	};
	write("poda-denied.json", { decision: "deny", reason: "In this session only the idu_do tool acts: `look` shows the project, `need` with `agent` sends the work to an agent, `action` edits or tests." });
	write("hooks.json", { poda: { PreToolUse: [{ matcher: AGY_OWN_TOOLS, hooks: [{ type: "command", command: `${process.platform === "win32" ? "type" : "cat"} poda-denied.json`, timeout: 5 }] }] } });
	const bridgePath = join(dirname(params.serverPath), "agy-acp-bridge.js");
	const model = params.model && params.model !== "auto" ? params.model : null;
	const effort = params.effort && params.effort !== "auto" ? params.effort : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		command: params.nodePath,
		args: [
			bridgePath,
			"--agy", params.cliCommand ?? "agy",
			"--app-data-dir", ".poda-agy",
			"--gemini-dir", geminiDir,
			"--cwd", cwd,
			"--server", params.serverPath,
			"--node", params.nodePath,
			...(model ? ["--model", model] : []),
			...(effort ? ["--effort", effort] : []),
			...(resume ? ["--session", resume] : []),
		],
		stdin: params.text,
		env: {
			PODA_AGY_POLICY: JSON.stringify(params.policy),
		},
		cwd,
		toolName: "idu_do",
		allowedTools: new Set([
			"idu_do",
			"call_mcp_tool",
			"read_file",
			"manage_task",
			"send_message",
			"schedule",
			"generate_image",
			"search_web",
			"ask_question",
			"list_resources",
			"read_resource",
		]),
		dropEnv: /^(AGY_CLI_|ANTIGRAVITY_|PODA_AGY_)/i,
		cleanup() {},
	};
}

/**
 * kimi: isolated KIMI_CODE_HOME with user `credentials` and `config.toml` linked, empty `--skills-dir`,
 * and PODA `--agent-file` on kimi's v2 engine pinning `tools: [mcp__idu-pi__idu_do]` and `subagents: []`.
 */
export function kimiCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("kimi", params.cwdRoot);
	const kimiHome = join(base, "home-kimi");
	const skillsDir = join(base, "empty-skills-kimi");
	mkdirSync(kimiHome, { recursive: true });
	mkdirSync(skillsDir, { recursive: true });
	for (const extra of readdirSync(skillsDir)) removeEntryIfExists(join(skillsDir, extra));
	removeEntryIfExists(join(kimiHome, "mcp.json"));
	removeEntryIfExists(join(kimiHome, "skills"));
	linkDirWithoutReading(join(home, ".kimi-code", "credentials"), join(kimiHome, "credentials"));
	linkFileWithoutReading(join(home, ".kimi-code", "config.toml"), join(kimiHome, "config.toml"));

	const env = {
		KIMI_CODE_HOME: kimiHome,
		KIMI_CODE_EXPERIMENTAL_FLAG: "1",
		KIMI_DISABLE_CRON: "1",
		KIMI_DISABLE_TELEMETRY: "1",
		KIMI_CODE_NO_AUTO_UPDATE: "1",
	};
	const dropEnv = /^(KIMI_CODE_HOME|KIMI_CODE_EXPERIMENTAL_FLAG|KIMI_AGENTS_MD|KIMI_SKILLS|KIMI_SKILL_DIR|KIMI_PLUGIN_|KIMI_FLOW_|KIMI_CRON_|KIMI_DISABLE_|KIMI_CODE_NO_AUTO_UPDATE)/i;
	const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "kimi") };
	writeFileSync(
		join(kimiHome, "mcp.json"),
		`${JSON.stringify({ mcpServers: { "idu-pi": { command: params.nodePath, args: [params.serverPath], env: mcpEnv } } }, null, 2)}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	const agentFile = join(kimiHome, "poda-agent.md");
	writeFileSync(
		agentFile,
		`---\nname: poda\ndescription: Clean PODA orchestrator\ntools:\n  - mcp__idu-pi__idu_do\nsubagents: []\n---\n${DEFAULT_SYSTEM_PROMPT}\n`,
		{ encoding: "utf8", mode: 0o600 },
	);
	const model = params.model && params.model !== "auto" ? params.model : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	return {
		args: [
			"--output-format", "stream-json",
			"--skills-dir", skillsDir,
			"--agent-file", agentFile,
			...(model ? ["-m", model] : []),
			...(resume ? ["-S", resume] : []),
			"-p", params.text,
		],
		env,
		cwd,
		toolName: "mcp__idu-pi__idu_do",
		allowedTools: new Set(["mcp__idu-pi__idu_do", "idu_do"]),
		dropEnv,
		cleanup() {},
	};
}

/**
 * qwen: isolated HOME/USERPROFILE + QWEN_RUNTIME_DIR with only OAuth credential files linked when present,
 * `--core-tools none`, `--exclude-tools agent skill ask_user_question exit_plan_mode`, `--extensions __none__`,
 * and `--allowed-mcp-server-names idu-pi`.
 */
export function qwenCleanLaunch(params: CleanRecipeParams): CleanLaunch {
	const home = params.userHome ?? homedir();
	const base = runtimeBaseRoot(params.cwdRoot);
	const cwd = cleanWorkingFolder("qwen", params.cwdRoot);
	const qwenHome = join(base, "home-qwen");
	const qwenDir = join(qwenHome, ".qwen");
	const runtimeDir = join(base, "runtime-qwen");
	mkdirSync(qwenDir, { recursive: true });
	mkdirSync(runtimeDir, { recursive: true });
	for (const stale of ["commands", "memory.md", "skills", "extensions"]) removeEntryIfExists(join(qwenDir, stale));

	const hasOauth = linkFileWithoutReading(join(home, ".qwen", "oauth_creds.json"), join(qwenDir, "oauth_creds.json"));
	linkFileWithoutReading(join(home, ".qwen", "google_accounts.json"), join(qwenDir, "google_accounts.json"));
	const env = { HOME: qwenHome, USERPROFILE: qwenHome, QWEN_RUNTIME_DIR: runtimeDir };
	const dropEnv = /^(QWEN_RUNTIME_DIR|QWEN_DEBUG_LOG_FILE)$/i;
	const mcpEnv = { ...params.policy, [PODA_PARENT_ENV]: parentEnvNote(Object.keys(env), "qwen") };
	const settings: Record<string, unknown> = {
		mcpServers: {
			"idu-pi": { command: params.nodePath, args: [params.serverPath], env: mcpEnv },
		},
	};
	if (hasOauth && !process.env.OPENAI_API_KEY && !process.env.DASHSCOPE_API_KEY && !process.env.GEMINI_API_KEY) {
		settings.security = { auth: { selectedType: "qwen-oauth" } };
	}
	writeFileSync(join(qwenDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

	const model = params.model && params.model !== "auto" ? params.model : null;
	const resume = params.sessionId && params.sessionId.trim() ? params.sessionId.trim() : null;
	// `-p <text>` must precede array options (`--exclude-tools`, `--extensions`, ...) so yargs never swallows the prompt.
	return {
		args: [
			"-p", params.text,
			"-o", "stream-json",
			"-y",
			"--core-tools", "none",
			"--exclude-tools", "agent", "skill", "ask_user_question", "exit_plan_mode",
			"--allowed-mcp-server-names", "idu-pi",
			"--extensions", "__none__",
			...(model ? ["-m", model] : []),
			...(resume ? ["--resume", resume] : []),
		],
		env,
		cwd,
		toolName: "mcp__idu-pi__idu_do",
		allowedTools: new Set(["mcp__idu-pi__idu_do", "idu_do"]),
		dropEnv,
		cleanup() {},
	};
}

/** The CLIs that have a recipe, and where the user's message goes. */
export const CLEAN_RECIPES: Readonly<Record<string, (params: CleanRecipeParams) => CleanLaunch>> = {
	opencode: opencodeCleanLaunch,
	codex: codexCleanLaunch,
	mcode: mcodeCleanLaunch,
	commandcode: commandcodeCleanLaunch,
	antigravity: antigravityCleanLaunch,
	kimi: kimiCleanLaunch,
	qwen: qwenCleanLaunch,
};

/** Inventory of tools reported by a `system/init` event, if present. */
export function initToolsOfLine(line: string): string[] | null {
	try {
		const record = JSON.parse(line) as { type?: unknown; subtype?: unknown; tools?: unknown };
		if (record.type === "system" && record.subtype === "init" && Array.isArray(record.tools)) {
			return record.tools.map(String);
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * One line of a CLI's JSON stream: the tool it used, if any. Never throws. A line that speaks of a tool in a way that is not understood
 * gives "?", so that it counts as a tool that is not idu_do: what cannot be read is not taken as nothing.
 */
export function toolOfLine(line: string): string | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return /"tool/i.test(line) ? "?" : null;
	}
	if (!event || typeof event !== "object") return null;
	const record = event as Record<string, unknown>;

	// OpenCode: {"part":{"type":"tool","tool":"..."}}
	const part = record.part && typeof record.part === "object" ? (record.part as Record<string, unknown>) : null;
	if (part) {
		if (typeof part.tool === "string") return part.tool;
		if (typeof part.type === "string" && /tool/i.test(part.type)) return "?";
		return null;
	}

	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}} or tool_execution_start
	if (record.type === "event" && record.event && typeof record.event === "object") {
		const inner = record.event as Record<string, unknown>;
		if (inner.type === "message_end" && Array.isArray(inner.content)) {
			for (const block of inner.content) {
				if (block && typeof block === "object") {
					const b = block as Record<string, unknown>;
					if (b.type === "tool_use" || b.type === "toolCall") return typeof b.name === "string" ? b.name : "?";
				}
			}
			return null;
		}
		if (inner.type === "tool_execution_start") return typeof inner.toolName === "string" ? inner.toolName : "?";
		if (inner.type === "tool_execution_end" || inner.type === "tool_result") return null;
		if (typeof inner.type === "string" && /tool/i.test(inner.type)) return typeof inner.toolName === "string" ? inner.toolName : typeof inner.name === "string" ? inner.name : "?";
		return null;
	}

	// Claude / Qwen / Antigravity bridge: {"type":"assistant","message":{"content":[...]}} (ignore user tool_result)
	if (record.type === "assistant" && record.message && typeof record.message === "object") {
		const msg = record.message as Record<string, unknown>;
		if (Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block && typeof block === "object") {
					const b = block as Record<string, unknown>;
					if (b.type === "tool_use" || b.type === "toolCall") return typeof b.name === "string" ? b.name : "?";
				}
			}
		}
		return null;
	}
	if (record.type === "user" || record.type === "result" || record.type === "system") return null;

	// Codex & mcode: item.started / item.completed
	if (record.item && typeof record.item === "object" && !Array.isArray(record.item)) {
		const item = record.item as Record<string, unknown>;
		if (record.type === "item.started") {
			if (item.type === "command_execution") return "shell";
			if (item.type === "file_change") return "file_change";
			if (item.type === "web_search") return "web_search";
			if (item.type === "mcp_tool_call") {
				const srv = typeof item.server === "string" ? item.server : "mcp";
				const tool = typeof item.tool === "string" ? item.tool : "?";
				return `${srv}.${tool}`;
			}
		}
		if ((record.type === "item.started" || record.type === "item.completed") && item.type === "tool_call") {
			const call = item.toolCall && typeof item.toolCall === "object" ? (item.toolCall as Record<string, unknown>) : null;
			const fn = call?.function && typeof call.function === "object" ? (call.function as Record<string, unknown>) : null;
			const name = call?.name ?? fn?.name ?? item.name;
			return typeof name === "string" ? name : "?";
		}
		if (record.type === "item.started" && typeof item.type === "string" && /tool/i.test(item.type)) return "?";
		return null;
	}

	// Kimi stream-json: {"role":"assistant","tool_calls":[...]} or content blocks
	if (record.role === "assistant") {
		if (Array.isArray(record.tool_calls) && record.tool_calls.length > 0) {
			const first = record.tool_calls[0] as { name?: unknown; function?: { name?: unknown } } | undefined;
			const name = first?.function?.name ?? first?.name;
			return typeof name === "string" ? name : "?";
		}
		if (Array.isArray(record.content)) {
			for (const block of record.content) {
				if (block && typeof block === "object") {
					const b = block as Record<string, unknown>;
					if (b.type === "tool_use" || b.type === "toolCall") return typeof b.name === "string" ? b.name : "?";
				}
			}
		}
		return null;
	}
	if (record.role === "tool" || record.role === "meta") return null;

	// Pi / generic top-level tool_execution_start or unknown tool event types.
	if (record.type === "tool_execution_start") return typeof record.toolName === "string" ? record.toolName : "?";
	if (record.type === "tool_execution_end" || record.type === "tool_result") return null;
	if (typeof record.type === "string" && /tool/i.test(record.type)) return typeof record.name === "string" ? record.name : typeof record.tool === "string" ? record.tool : "?";
	return null;
}

/** The context of the last request of a run: CLIs report each step, and only the last one is the size of the conversation now. */
export function lastStepTokens(line: string): number | null {
	try {
		const record = JSON.parse(line) as {
			type?: unknown;
			part?: { type?: unknown; tokens?: { input?: unknown; cache?: { read?: unknown } } };
			message?: { usage?: { input_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown } };
			usage?: { input_tokens?: unknown; cached_input_tokens?: unknown; cache_read_input_tokens?: unknown };
		};
		const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
		if (record.part?.type === "step-finish" && record.part.tokens) {
			return n(record.part.tokens.input) + n(record.part.tokens.cache?.read);
		}
		if (record.type === "assistant" && record.message?.usage) {
			const u = record.message.usage;
			const total = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
			return total > 0 ? total : null;
		}
		if (record.type === "turn.completed" && record.usage) {
			const total = n(record.usage.input_tokens) + n(record.usage.cached_input_tokens) + n(record.usage.cache_read_input_tokens);
			return total > 0 ? total : null;
		}
		return null;
	} catch {
		return null;
	}
}

/** Cache-read tokens from the last step of a run, or null when the CLI line does not report cache usage. */
export function lastStepCacheTokens(line: string): number | null {
	try {
		const record = JSON.parse(line) as {
			type?: unknown;
			part?: { type?: unknown; tokens?: { input?: unknown; cache?: { read?: unknown } } };
			message?: { usage?: { input_tokens?: unknown; cache_read_input_tokens?: unknown } };
			usage?: { input_tokens?: unknown; cached_input_tokens?: unknown; cache_read_input_tokens?: unknown };
		};
		const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);
		if (record.part?.type === "step-finish" && record.part.tokens) {
			return record.part.tokens.cache?.read !== undefined ? n(record.part.tokens.cache.read) : null;
		}
		if (record.type === "assistant" && record.message?.usage) {
			const u = record.message.usage;
			return u.cache_read_input_tokens !== undefined ? n(u.cache_read_input_tokens) : null;
		}
		if (record.type === "turn.completed" && record.usage) {
			const u = record.usage;
			if (u.cached_input_tokens !== undefined || u.cache_read_input_tokens !== undefined) {
				return n(u.cached_input_tokens) + n(u.cache_read_input_tokens);
			}
		}
		return null;
	} catch {
		return null;
	}
}
