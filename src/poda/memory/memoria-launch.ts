/**
 * How to start PODA's memoria and whether there is one, without loading SQLite: the terminal and the armario use this
 * on every task, and they only need the command.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getIduHome } from "../../config-defaults.js";
import { podaLearningDir } from "../learning-dir.js";

export const MEMORIA_SERVER = "memoria";

/** The tools memoria serves, all read-only: Engram's names, so an agent taught to use Engram uses it the same way. */
export const MEMORIA_TOOL_NAMES = ["mem_search", "mem_context", "mem_get_observation", "mem_search_prompts", "mem_current_project", "mem_stats"] as const;

/** Pi names an MCP tool by itself or with its server first: both are allowed. */
export const MEMORIA_PI_TOOLS = [...MEMORIA_TOOL_NAMES, ...MEMORIA_TOOL_NAMES.map((name) => `${MEMORIA_SERVER}_${name}`)] as const;

const MEMORIA_SCRIPT = fileURLToPath(new URL("./memoria-server.js", import.meta.url));

export function memoriaPath(iduHome: string = getIduHome()): string {
	return join(podaLearningDir(iduHome), "memoria.db");
}

export function engramPath(homeDir: string = homedir()): string {
	return join(homeDir, ".engram", "engram.db");
}

/** There is something to remember: memoria was made, or there is an Engram it copies from when it starts. */
export function memoriaAvailable(iduHome: string = getIduHome(), homeDir: string = homedir()): boolean {
	return existsSync(memoriaPath(iduHome)) || existsSync(engramPath(homeDir));
}

/** The command that serves memoria in `workingDir`: to read, for an agent, or also to save, for an orchestrator. */
export function memoriaLaunch(workingDir: string, options: { readonly write?: boolean } = {}): { readonly command: string; readonly args: string[] } {
	return { command: process.execPath, args: [MEMORIA_SCRIPT, "--cwd", workingDir, ...(options.write ? ["--write"] : [])] };
}

/**
 * The servers offered with memoria in place of Engram: an agent of PODA reads PODA's memory, which holds what Engram
 * holds. Without memoria the list stays as it was.
 */
export function withMemoria(servers: readonly string[], available: boolean): string[] {
	if (!available) return [...servers];
	return [...servers.filter((name) => name.toLowerCase() !== "engram" && name.toLowerCase() !== MEMORIA_SERVER), MEMORIA_SERVER];
}
