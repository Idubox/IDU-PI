/**
 * PODA terminal — how other CLIs are opened clean, measured one by one.
 *
 * What each CLI sends to the model was read with a local fake provider (no key involved), and only a recipe whose request carried
 * `idu_do` alone, without the user's instructions, skills, plugins or MCP servers, is here. The CLI keeps its own system prompt, which
 * says nothing about the user.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { getIduHome } from "../../config-defaults.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatModelForOpenCode } from "../../effort.js";
import type { ReasoningEffort } from "../../types.js";
import { PODA_PARENT_ENV, parentEnvNote } from "./parent-env.js";

export interface CleanLaunch {
	readonly args: string[];
	readonly env: Record<string, string>;
	/** An empty folder: no instructions of a project are read from it. */
	readonly cwd: string;
	/** The name of the one tool, as this CLI calls it. */
	readonly toolName: string;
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
	/** Where the CLI is started. Default: a folder of PODA's own, the same each time, that must stay empty. */
	readonly cwdRoot?: string;
}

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

/** The CLIs that have a recipe, and where the user's message goes. */
export const CLEAN_RECIPES: Readonly<Record<string, (params: CleanRecipeParams) => CleanLaunch>> = {
	opencode: opencodeCleanLaunch,
};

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
	const part = record.part && typeof record.part === "object" ? (record.part as Record<string, unknown>) : null;
	if (part && typeof part.tool === "string") return part.tool;
	if (typeof record.type === "string" && /tool/i.test(record.type)) return typeof record.name === "string" ? record.name : typeof record.tool === "string" ? record.tool : "?";
	if (part && typeof part.type === "string" && /tool/i.test(part.type)) return "?";
	return null;
}

/** The context of the last request of a run: opencode reports each step, and only the last one is the size of the conversation now. */
export function lastStepTokens(line: string): number | null {
	try {
		const record = JSON.parse(line) as { part?: { type?: unknown; tokens?: { input?: unknown; cache?: { read?: unknown } } } };
		const tokens = record.part?.type === "step-finish" ? record.part.tokens : undefined;
		if (!tokens) return null;
		const n = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
		return n(tokens.input) + n(tokens.cache?.read);
	} catch {
		return null;
	}
}
