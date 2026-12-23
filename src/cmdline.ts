import "./git-safe.js";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatModelForOpenCode, resolveHarnessEffortArg, stripEffortVariantSuffix } from "./effort.js";
import { NAN_BASE_URL } from "./nan-auth.js";
import type { CliDefinition, IduConfig, IduProfile } from "./types.js";
import { isUuid } from "./session-ids.js";
import { canonicalHarnessName, SUPPORTED_HARNESSES } from "./session-policy.js";
import {
	buildClaudeDisallowedEngramTools,
	buildCodexReadOnlyEngramConfigArg,
	buildPiExcludedEngramTools,
	buildPiReadOnlyToolsAllowlist,
	ENGRAM_WRITE_TOOLS,
} from "./worker-memory.js";

export interface ResolvedCommand {
	command: string;
	args: string[];
	/**
	 * Always false. A shell would interpret task text and config-supplied values,
	 * which are never escaped. A .cmd/.bat shim is resolved to a real executable
	 * or refused instead of being handed to a shell.
	 */
	isShell: false;
}

/**
 * Locate a bare Windows command name on PATH, preferring the .cmd shim that
 * npm installs. Returns null when nothing is found, so callers can fall back
 * to their previous behaviour. Never throws.
 */
export function resolveWindowsShim(cmdPath: string): string | null {
	if (process.platform !== "win32" || cmdPath.includes("/") || cmdPath.includes("\\")) {
		return null;
	}
	// Each lookup has to tolerate "not found" on its own. `where` exits non-zero
	// for a missing name, and letting that propagate skipped the .bat fallback
	// entirely, so a .bat-only install was never resolved.
	const lookup = (fileName: string): string | null => {
		try {
			const out = execFileSync("where", [`$PATH:${fileName}`], {
				stdio: ["ignore", "pipe", "ignore"],
				windowsHide: true,
			})
				.toString()
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter(Boolean);
			return out.length > 0 && existsSync(out[0]) ? out[0] : null;
		} catch {
			return null;
		}
	};
	return lookup(`${cmdPath}.cmd`) ?? lookup(`${cmdPath}.bat`);
}

export function unwrapCmdExecutable(cmdPath: string, args: string[]): ResolvedCommand {
	if (process.platform !== "win32") {
		return { command: cmdPath, args, isShell: false };
	}

	// A bare command name ("mcode", "claude") is not spawnable on Windows:
	// npm installs these as .cmd shims, and spawn without a shell fails with
	// ENOENT. If the bare name has no extension and is not directly
	// executable, try the PATH shims before giving up. This keeps a default
	// config working out of the box instead of requiring every user to
	// hand-write absolute .cmd paths into ~/.idu/config.json.
	const hasExtension = /\.[a-z0-9]+$/i.test(cmdPath);
	if (!hasExtension && !existsSync(cmdPath)) {
		const resolved = resolveWindowsShim(cmdPath);
		if (resolved) {
			return unwrapCmdExecutable(resolved, args);
		}
	}

	const isCmd = cmdPath.toLowerCase().endsWith(".cmd") || cmdPath.toLowerCase().endsWith(".bat");
	if (!isCmd) {
		return { command: cmdPath, args, isShell: false };
	}

	if (!existsSync(cmdPath)) {
		// Nothing to execute. Let the spawn fail with ENOENT instead of handing
		// the missing name and its arguments to a shell.
		return { command: cmdPath, args, isShell: false };
	}

	try {
		const content = readFileSync(cmdPath, "utf8");
		const dp0 = dirname(cmdPath);

		// 1. Check for nested .cmd or .bat calls (e.g. wrapper calling npm .cmd)
		const nestedMatch = content.match(/"([^"\r\n]+\.(?:cmd|bat))"/i);
		if (nestedMatch && existsSync(nestedMatch[1])) {
			return unwrapCmdExecutable(nestedMatch[1], args);
		}

		// 2. Scan lines in reverse for the actual invocation line (ignoring IF/SET/REM guard lines)
		for (const line of content.split(/\r?\n/).reverse()) {
			const trimmedLine = line.trim();
			if (/^(?:IF|SET|REM|::|@|GOTO)/i.test(trimmedLine)) continue;

			// Direct binary .exe call with optional prefix arguments (e.g. "path\to.exe" agentapi %*)
			const exeMatch = trimmedLine.match(/"(?:%dp0%|%~dp0)?\\?([^"\r\n]+\.exe)"(?:\s+([^%\r\n]+))?/i);
			if (exeMatch) {
				const target = resolve(dp0, exeMatch[1]);
				if (existsSync(target)) {
					const extraArgs = exeMatch[2] ? exeMatch[2].trim().split(/\s+/).filter(Boolean) : [];
					return { command: target, args: [...extraArgs, ...args], isShell: false };
				}
			}

			// Node script call (e.g. "%_prog%" "%dp0%\node_modules\...bundle\cli.js"), including ES
			// module entry points (`.mjs`/`.cjs`, e.g. Command Code's `dist\index.mjs`).
			const jsMatch = trimmedLine.match(/"(?:%dp0%|%~dp0)?\\?([^"\r\n]+\.[cm]?js)"/i);
			if (jsMatch) {
				const target = resolve(dp0, jsMatch[1]);
				if (existsSync(target)) {
					return { command: process.execPath, args: [target, ...args], isShell: false };
				}
			}

			// npm-style variable invocation (e.g. npx.cmd: "%NODE_EXE%" "%NPX_CLI_JS%" %*).
			// Only a literal SET "OTHER=%~dp0\...\x.js" (or %dp0%) in the same file is trusted.
			const variableCall = trimmedLine.match(/^"%([A-Za-z_][A-Za-z0-9_]*)%"\s+"%([A-Za-z_][A-Za-z0-9_]*)%"\s+%\*$/i);
			if (variableCall) {
				const other = variableCall[2]!.toLowerCase();
				for (const setLine of content.split(/\r?\n/)) {
					const setMatch = setLine.trim().match(/^SET\s+"([A-Za-z_][A-Za-z0-9_]*)=(?:%~dp0|%dp0%)(?:[\\/]+)?([^"%\r\n]+)"/i);
					if (!setMatch || setMatch[1]!.toLowerCase() !== other) continue;
					const relative = setMatch[2]!;
					if (relative.includes("%") || !/\.[cm]?js$/i.test(relative)) continue;
					const target = resolve(dp0, relative);
					if (existsSync(target)) return { command: process.execPath, args: [target, ...args], isShell: false };
				}
			}
		}
	} catch {
		// Fallback to spawning via shell
	}

	throw new Error(
		`Cannot safely execute "${cmdPath}": it is a .cmd/.bat shim whose target could not be resolved. ` +
			`Running it through a shell would let task text and config values be interpreted as commands. ` +
			`Point the CLI entry in ~/.idu/config.json at a real executable, or at a script it can run directly.`,
	);
}

export interface BuiltCommandLine {
	command: string;
	args: string[];
}

export interface BuildWorkerArgsOptions {
	sessionId?: string;
	parentSessionId?: string;
	nativeSessionId?: string;
	parentNativeSessionId?: string;
	isResumed?: boolean;
	fork?: boolean;
	homeDir?: string;
	/** When false/omitted, block Engram write tools at the harness level where supported. */
	allowEngramWrite?: boolean;
	/** Generated read-only Engram MCP config path for Pi / Gentle Shell (`--mcp-config`). */
	readOnlyEngramMcpPath?: string;
	/** When true, pass Codex `-c mcp_servers.engram.args=[...]` read-only override. */
	enforceCodexEngramReadOnly?: boolean;
	/** Opt-in stock worker capsule mode (S0/S1). */
	stock?: boolean;
	/** Ephemeral capsule MCP config path (Pi / Gentle Shell / Claude / Antigravity `--mcp-config`). */
	capsuleMcpConfigPath?: string;
	/** Generated harness config path for mcode (`--config`). */
	capsuleConfigPath?: string;
	/** Generated empty skills dir for kimi (`--skills-dir`). */
	capsuleSkillsDir?: string;
	/** Isolated Gemini dir for Antigravity ACP workers (`--gemini-dir`). */
	capsuleAgyGeminiDir?: string;
	/** Allowed MCP server names resolved for Qwen (`--allowed-mcp-server-names`). */
	capsuleAllowedMcps?: string[];
	/** Worker workspace directory passed to bridge wrappers (e.g. Antigravity ACP `--cwd`). */
	workingDir?: string;
	/** Codex `-c` dotted overrides for selective MCP injection under `--ignore-user-config`. */
	capsuleCodexMcpOverrides?: string[];
	/** Tools of extra capsule servers that a read-only Pi worker may also use. */
	extraReadOnlyTools?: string[];
}

function hasWorkspacePermissions(profile: IduProfile): boolean {
	return profile.permissions === "workspace";
}

/**
 * Pi 1.10 has no `--mcp-config` flag of its own: the flag is registered by the
 * pi-mcp-adapter extension. It is installed beside the user's Pi agent config,
 * so tests can point this at a sandbox home.
 */
export function findPiMcpAdapterPath(homeDir: string = homedir()): string | null {
	const entry = join(homeDir, ".pi", "agent", "npm", "node_modules", "pi-mcp-adapter", "index.ts");
	return existsSync(entry) ? entry : null;
}
export function buildWorkerArgs(
	profile: IduProfile,
	task: string,
	contextFiles: string[] = [],
	config: IduConfig,
	sessionOptions: BuildWorkerArgsOptions = {},
): BuiltCommandLine {
	const rawHarness = profile.harness.trim().toLowerCase();
	const harness = canonicalHarnessName(rawHarness);
	const ownCli = (name: string): CliDefinition | undefined => (Object.hasOwn(config.clis, name) ? config.clis[name] : undefined);
	const cliDef =
		ownCli(harness) ??
		ownCli(rawHarness) ??
		(harness === "antigravity" ? ownCli("agy") : undefined) ??
		(harness === "commandcode" ? ownCli("cmdc") : undefined);
	// A project may bring its own profiles, so the name must never be taken as a program to run.
	if (!cliDef && !(SUPPORTED_HARNESSES as readonly string[]).includes(harness)) {
		throw new Error(`"${profile.harness}" no es una CLI conocida. Usa una de: ${SUPPORTED_HARNESSES.join(", ")}; o agrégala en "clis" de ~/.idu/config.json.`);
	}
	let command =
		cliDef?.command ||
		(harness === "antigravity" ? "agy" : harness === "commandcode" ? "cmdc" : harness);

	if ((command === "agy" || command === "antigravity") && !checkCliAvailable(command)) {
		const localAgy = join(process.env.LOCALAPPDATA || "", "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy");
		if (existsSync(localAgy)) {
			command = localAgy;
		}
	}

	let fullMessage = task;
	if (contextFiles.length > 0) {
		fullMessage += `\n\nContext Files to review:\n${contextFiles.map((f) => `- ${f}`).join("\n")}`;
	}

	const args: string[] = [];
	const sessionId = sessionOptions.sessionId?.trim();
	const parentSessionId = sessionOptions.parentSessionId?.trim();
	const effortRes = resolveHarnessEffortArg(
		harness,
		profile.effort,
		harness === "commandcode" ? { model: profile.model, homeDir: sessionOptions.homeDir ?? homedir() } : undefined,
	);
	const normalizeNonOpenCodeModel = (rawModel: string): string =>
		profile.effort ? stripEffortVariantSuffix(rawModel).model : rawModel;

	switch (harness) {
		case "claude":
		case "claude-code": {
			if (profile.model) {
				args.push("--model", normalizeNonOpenCodeModel(profile.model));
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}
			args.push(
				"--output-format", "stream-json",
				"--verbose",
			);
			if (hasWorkspacePermissions(profile)) {
				args.push("--permission-mode", "bypassPermissions");
			} else {
				args.push("--permission-mode", "plan");
			}
			if (!sessionOptions.allowEngramWrite) {
				args.push("--disallowedTools", buildClaudeDisallowedEngramTools());
			}
			if (sessionOptions.stock) {
				args.push("--strict-mcp-config", "--disable-slash-commands");
				if (sessionOptions.capsuleMcpConfigPath) {
					args.push("--mcp-config", sessionOptions.capsuleMcpConfigPath);
				}
			}

			// Claude Code Session Handling:
			// Turn 1 (new): --session-id <uuid>
			// Turn 2+ (resume): --resume <uuid>
			// Fork: --resume <parentSessionId> --fork-session --session-id <newSessionId>
			if (sessionOptions.fork && parentSessionId) {
				args.push("--resume", parentSessionId, "--fork-session");
				if (sessionId) {
					args.push("--session-id", sessionId);
				}
			} else if (sessionId) {
				if (sessionOptions.isResumed) {
					args.push("--resume", sessionId);
				} else {
					args.push("--session-id", sessionId);
				}
			}

			args.push("-p", fullMessage);
			break;
		}

		case "opencode": {
			const readOnly = !hasWorkspacePermissions(profile);
			const autoArgs = hasWorkspacePermissions(profile) ? ["--auto"] : [];
			args.push("run", "--format", "json", ...autoArgs);
			if (!sessionOptions.allowEngramWrite || sessionOptions.stock || readOnly) {
				// OpenCode v2 defaults to attaching to the shared background service
				// (`opencode service`), which ignores worker-scoped OPENCODE_CONFIG_CONTENT,
				// OPENCODE_CONFIG, and PATH overrides. `--standalone` isolates the worker's private server.
				args.push("--standalone");
			}
			if (sessionOptions.stock || readOnly) {
				args.push("--agent", "build");
			}
			if (profile.model) {
				const fullModel = profile.provider ? `${profile.provider}/${profile.model}` : profile.model;
				args.push("--model", formatModelForOpenCode(fullModel, profile.effort));
			}

			// OpenCode Session Handling:
			// Turn 1: do NOT pass --session (prevents "Session not found" error)
			// Fork: --session <parentNativeSessionId || parentSessionId> --fork
			// Turn 2+ (resume): --session <nativeSessionId || sessionId>
			// OpenCode v2.3+ rejects `--session` IDs not starting with "ses" via Zod.
			const rawParent = sessionOptions.parentNativeSessionId || parentSessionId;
			const targetParent = rawParent && rawParent.startsWith("ses") ? rawParent : undefined;
			const rawSession = sessionOptions.nativeSessionId || sessionId;
			const targetSession = rawSession && rawSession.startsWith("ses") ? rawSession : undefined;
			if (sessionOptions.fork && targetParent) {
				args.push("--session", targetParent, "--fork");
			} else if (targetSession && sessionOptions.isResumed) {
				args.push("--session", targetSession);
			}

			args.push(fullMessage);
			break;
		}

		case "pi":
		case "pi-cli":
		case "gentle-shell": {
			args.push("--mode", "json");
			if (!hasWorkspacePermissions(profile)) {
				const extra = sessionOptions.stock ? (sessionOptions.extraReadOnlyTools ?? []) : [];
				args.push("--tools", [buildPiReadOnlyToolsAllowlist(), ...extra].join(","));
			}
			if (profile.provider) {
				args.push("--provider", profile.provider);
			}
			if (profile.model) {
				args.push("--model", normalizeNonOpenCodeModel(profile.model));
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}
			const piMcpAdapterPath = findPiMcpAdapterPath(sessionOptions.homeDir ?? homedir());
			const addPiMcpConfig = (configPath: string): void => {
				if (piMcpAdapterPath) {
					// --no-extensions still loads explicit -e paths, so the adapter registers --mcp-config.
					args.push("-e", piMcpAdapterPath, "--mcp-config", configPath);
				} else {
					// Pi 1.10 rejects --mcp-config without the adapter; start without MCP rather than fail.
					args.push("--no-mcp");
				}
			};
			if (sessionOptions.stock) {
				args.push("--no-extensions", "--no-skills", "--no-context-files");
				if (sessionOptions.capsuleMcpConfigPath) {
					addPiMcpConfig(sessionOptions.capsuleMcpConfigPath);
				} else {
					args.push("--no-mcp");
				}
				if (!sessionOptions.allowEngramWrite) {
					args.push("--exclude-tools", buildPiExcludedEngramTools());
				}
			} else if (!sessionOptions.allowEngramWrite) {
				if (sessionOptions.readOnlyEngramMcpPath) {
					addPiMcpConfig(sessionOptions.readOnlyEngramMcpPath);
				}
				args.push("--exclude-tools", buildPiExcludedEngramTools());
			}

			// Pi Session Handling:
			// Fork: --fork <targetParent>
			// Turn 1 (new): --session-id <sessionId>
			// Turn 2+ (resume): --session <targetSession>
			const targetParent = sessionOptions.parentNativeSessionId || parentSessionId;
			const targetSession = sessionOptions.nativeSessionId || sessionId;
			if (sessionOptions.fork && targetParent) {
				args.push("--fork", targetParent);
			} else if (sessionOptions.isResumed && targetSession) {
				args.push("--session", targetSession);
			} else if (sessionId) {
				args.push("--session-id", sessionId);
			}

			args.push("-p", fullMessage);
			break;
		}

		case "codex": {
			const targetParent = sessionOptions.parentNativeSessionId || parentSessionId;
			const targetSession = sessionOptions.nativeSessionId || sessionId;
			const isFork = Boolean(sessionOptions.fork && targetParent);
			const isResume = !isFork && Boolean(sessionOptions.isResumed && targetSession);
			args.push("exec");
			if (isFork) {
				args.push("fork", targetParent!);
			} else if (isResume) {
				args.push("resume", targetSession!);
			}
			args.push("--json", "--skip-git-repo-check");
			if (hasWorkspacePermissions(profile)) {
				args.push("--dangerously-bypass-approvals-and-sandbox");
			} else {
				if (!isFork && !isResume) {
					// `codex exec resume/fork` do not accept `-s`; only initial `exec` takes it.
					args.push("-s", "read-only");
				} else {
					args.push("-c", 'sandbox_mode="read-only"');
				}
				// Codex 0.180 asks a human or rejects reads when approval/windows sandbox config is missing;
				// --ignore-user-config drops the user's `windows.sandbox = "mxc"`.
				args.push("-c", 'approval_policy="never"');
				if (process.platform === "win32") {
					args.push("-c", 'windows.sandbox="mxc"');
				}
			}
			if (profile.provider === "nan") {
				args.push(
					"-c",
					`model_providers.nan={name="Nan",base_url="${NAN_BASE_URL}",env_key="NAN_API_KEY",wire_api="responses"}`,
					"-c",
					'model_provider="nan"',
				);
			}
			if (sessionOptions.stock) {
				args.push("--ignore-user-config");
				for (const override of sessionOptions.capsuleCodexMcpOverrides ?? []) {
					args.push("-c", override);
				}
			} else if (!sessionOptions.allowEngramWrite && sessionOptions.enforceCodexEngramReadOnly) {
				args.push("-c", buildCodexReadOnlyEngramConfigArg());
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}
			if (profile.model) {
				args.push("-m", normalizeNonOpenCodeModel(profile.model));
			}
			args.push(fullMessage);
			break;
		}

		case "kimi":
		case "kimi-code": {
			if (profile.model) {
				args.push("-m", normalizeNonOpenCodeModel(profile.model));
			}
			if (sessionOptions.stock && sessionOptions.capsuleSkillsDir) {
				args.push("--skills-dir", sessionOptions.capsuleSkillsDir);
			}
			// `kimi 0.29.x` rejects combining `-p` with `--auto`, `--plan`, or `--yolo`.
			args.push("--output-format", "stream-json");
			// `-S <id>` fails on Turn 1 if the session does not already exist; only
			// pass it on resume using the verified native session ID from `session.resume_hint`.
			const targetSession = sessionOptions.nativeSessionId;
			if (!sessionOptions.fork && sessionOptions.isResumed && targetSession) {
				args.push("-S", targetSession);
			}
			args.push("-p", fullMessage);
			break;
		}

		case "qwen":
		case "qwen-code": {
			if (sessionOptions.stock) {
				// Place `-p` before yargs array flags (`--exclude-tools`, `--extensions`, `--allowed-mcp-server-names`) so prompts are never swallowed.
				args.push("-p", fullMessage);
			}
			args.push("-o", "stream-json");
			if (profile.provider === "nan") {
				args.push("--auth-type", "openai", "--openai-base-url", "https://api.nan.builders/v1");
			}
			if (profile.model) {
				args.push("-m", normalizeNonOpenCodeModel(profile.model));
			}
			if (hasWorkspacePermissions(profile)) {
				args.push("-y");
			} else {
				args.push("--approval-mode", "plan");
			}
			if (sessionOptions.stock) {
				args.push("--extensions", "__none__");
				if (sessionOptions.capsuleAllowedMcps && sessionOptions.capsuleAllowedMcps.length > 0) {
					args.push("--allowed-mcp-server-names", ...sessionOptions.capsuleAllowedMcps);
				}
			}
			if (!sessionOptions.allowEngramWrite) {
				args.push("--exclude-tools", ...ENGRAM_WRITE_TOOLS);
			}
			const targetSession = sessionOptions.nativeSessionId || sessionId;
			if (!sessionOptions.fork && sessionOptions.isResumed && targetSession) {
				args.push("-r", targetSession);
			} else if (sessionId && isUuid(sessionId)) {
				args.push("--session-id", sessionId);
			}
			if (!sessionOptions.stock) {
				args.push("-p", fullMessage);
			}
			break;
		}

		case "antigravity":
		case "agy": {
			let mappedModel = profile.model ? normalizeNonOpenCodeModel(profile.model) : "";
			if (mappedModel === "flash") mappedModel = "gemini-3.8-flash-high";
			else if (mappedModel === "pro" || mappedModel === "argon" || mappedModel === "gemini-3.1-pro-high") mappedModel = "gemini-4-argon-high";
			const targetSession = sessionOptions.nativeSessionId || sessionId;
			if (sessionOptions.stock) {
				const agyCommand = command;
				const bridgePath = join(dirname(fileURLToPath(import.meta.url)), "poda", "terminal", "agy-acp-bridge.js");
				command = process.execPath;
				args.push(
					bridgePath,
					"--worker",
					"--agy", agyCommand,
					"--app-data-dir", ".poda-agy-w",
					...(sessionOptions.capsuleAgyGeminiDir ? ["--gemini-dir", sessionOptions.capsuleAgyGeminiDir] : []),
					"--cwd", sessionOptions.workingDir || process.cwd(),
					"--mode", hasWorkspacePermissions(profile) ? "accept-edits" : "plan",
					...(sessionOptions.capsuleMcpConfigPath ? ["--mcp-config", sessionOptions.capsuleMcpConfigPath] : []),
					...(mappedModel ? ["--model", mappedModel] : []),
					...(sessionOptions.isResumed && targetSession ? ["--session", targetSession] : []),
					"--prompt", fullMessage,
				);
				break;
			}
			if (mappedModel) {
				args.push("--model", mappedModel);
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}
			args.push("--output-format", "stream-json");
			if (hasWorkspacePermissions(profile)) {
				args.push("--dangerously-skip-permissions");
			}
			if (sessionOptions.isResumed && targetSession) {
				args.push("--conversation", targetSession);
			}
			args.push("-p", fullMessage);
			break;
		}

		case "commandcode":
		case "cmdc": {
			if (profile.model) {
				args.push("-m", normalizeNonOpenCodeModel(profile.model));
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}
			args.push("--output-format", "json");
			// cmdc in print mode blocks shell_command unless --yolo is passed, and a
			// blocked tool aborts the whole run (stopReason "permission_denied"). Read-only
			// workers still need shell for inspection (wc, git, grep, tsc), while `--permission-mode plan`
			// blocks commands like `git --version`. So --yolo is required here; read-only is
			// enforced by the worker's prompt (isolated benchmarks configure `--permission-mode` explicitly).
			args.push("--yolo");
			args.push("--skip-onboarding");
			args.push("--no-auto-update");
			if (sessionOptions.stock) {
				args.push("--no-skills", "--no-plugins", "--safe-mode");
			}

			// Command Code Session Handling:
			// Turn 1: do not pass --session (starts fresh session)
			// Fork: --session <targetParent> --fork-session
			// Turn 2+ (resume): --session <targetSession>
			// Note: cmdc throws if passed an unknown session ID (requires real transcript/id prefix).
			// If nativeSessionId is not available, we do NOT pass --session (safe degraded fresh session).
			const targetParent = sessionOptions.parentNativeSessionId;
			const targetSession = sessionOptions.nativeSessionId;
			if (sessionOptions.fork && targetParent) {
				args.push("--session", targetParent, "--fork-session");
			} else if (sessionOptions.isResumed && targetSession) {
				args.push("--session", targetSession);
			}

			args.push("-p", fullMessage);
			break;
		}

		case "mcode":
		case "minimax-code": {
			args.push("exec");
			args.push("--output-format", "stream-json");

			// mcode --permission accepts smart | full | off. The default is
			// "smart", which asks for interactive confirmation and therefore
			// HANGS a detached worker until the harness kills it. Always pass
			// the policy explicitly: full for implementers, off for readers.
			args.push("--permission", hasWorkspacePermissions(profile) ? "full" : "off");
			if (sessionOptions.stock && sessionOptions.capsuleConfigPath) {
				args.push("--config", sessionOptions.capsuleConfigPath);
			}

			if (profile.model) {
				const cleanModel = normalizeNonOpenCodeModel(profile.model);
				let fullModel = cleanModel;
				if (profile.provider) {
					const prefix =
						profile.provider === "minimax" || profile.provider.startsWith("custom_provider:")
							? profile.provider
							: `custom_provider:${profile.provider}`;
					if (!cleanModel.startsWith(`${profile.provider}/`) && !cleanModel.startsWith(`${prefix}/`)) {
						fullModel = `${prefix}/${cleanModel}`;
					} else if (profile.provider !== "minimax" && !profile.provider.startsWith("custom_provider:") && !cleanModel.startsWith("custom_provider:")) {
						fullModel = `custom_provider:${cleanModel}`;
					}
				}
				args.push("--model", fullModel);
			}
			if (effortRes.args.length > 0) {
				args.push(...effortRes.args);
			}

			// minimax Code Session Handling:
			// Turn 1: do NOT pass --session (lets the CLI mint a fresh session).
			// Turn 2+ (resume): --session <targetSession>
			// Fork: mcode exec has no fork flag, so a fork degrades to a
			// fresh session rather than branching the parent's history.
			const targetSession = sessionOptions.nativeSessionId || sessionId;
			if (!sessionOptions.fork && sessionOptions.isResumed && targetSession) {
				args.push("--session", targetSession);
			}

			args.push(fullMessage);
			break;
		}

		default: {
			// Generic CLI template fallback
			if (cliDef?.argsTemplate) {
				for (const t of cliDef.argsTemplate) {
					if (t === "{task}") {
						args.push(fullMessage);
					} else {
						args.push(t);
					}
				}
			} else {
				args.push(fullMessage);
			}
			break;
		}
	}

	return { command, args };
}

export function checkCliAvailable(command: string): boolean {
	if (!command) return false;
	if (existsSync(command)) return true;
	try {
		const windows = process.platform === "win32";
		// Without `$PATH:`, `where` also counts a file of the current folder.
		execFileSync(windows ? "where" : "which", [windows ? `$PATH:${command}` : command], { stdio: "ignore", windowsHide: true });
		return true;
	} catch {
		return false;
	}
}
