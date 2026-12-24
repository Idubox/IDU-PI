// Shared helpers of the PODA measuring lab. Plain Node, no dependencies.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { unwrapCmdExecutable } from "../../dist/src/cmdline.js";
import { readAccountQuota, quotaReadingOf } from "../../dist/src/poda/terminal/limits.js";

export const MODEL = "claude-opus-5-6";
export const EFFORT = "high";
export const CONTEXT_PROMPT = "Responde solo: listo";
export const DEFAULT_LIMIT_MIN = 45;
export const TURN_END_GRACE_MS = 3_000;
export const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const LAB_DIR = dirname(fileURLToPath(import.meta.url));

export function fail(message) {
	process.stderr.write(`${message}\n`);
	process.exitCode = 1;
	throw new Error(message);
}

export function parseArgs(argv, { flags = [], values = [] } = {}) {
	const knownFlags = new Set(flags);
	const knownValues = new Set(values);
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const token = argv[i];
		if (!token.startsWith("--")) fail(`Argumento inesperado: ${token}`);
		const name = token.slice(2);
		if (knownFlags.has(name)) {
			out[name] = true;
		} else if (knownValues.has(name)) {
			const value = argv[++i];
			if (value === undefined) fail(`Falta el valor de --${name}`);
			out[name] = value;
		} else {
			fail(`Opción desconocida: --${name}`);
		}
	}
	return out;
}

export function runsRoot(runs) {
	return resolve(runs ?? join(homedir(), "poda-lab-runs"));
}

export function runDirOf({ taskId, arm, rep, series, runs }) {
	return join(runsRoot(runs), series, `${taskId}-${arm}-${rep}`);
}

export function readTask(taskDir) {
	const dir = resolve(taskDir);
	const file = join(dir, "task.json");
	let task;
	try {
		task = JSON.parse(readFileSync(file, "utf8"));
	} catch (err) {
		fail(`No pude leer ${file}: ${err.message}`);
	}
	if (!task || typeof task.id !== "string" || !task.id.trim()) fail(`${file}: falta id`);
	if (!Array.isArray(task.judge)) fail(`${file}: falta judge`);
	if (task.setup !== undefined && !Array.isArray(task.setup)) fail(`${file}: setup debe ser una lista`);
	const promptFile = join(dir, "prompt.md");
	const prompt = existsSync(promptFile) ? readFileSync(promptFile, "utf8") : null;
	return {
		dir,
		task: {
			id: task.id,
			title: typeof task.title === "string" ? task.title : task.id,
			difficulty: typeof task.difficulty === "string" ? task.difficulty : null,
			source: typeof task.source === "string" ? task.source : null,
			setup: task.setup ?? [],
			judge: task.judge,
		},
		prompt,
	};
}

export function writeJson(path, value) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function readJson(path) {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

/** Replaces "node" with the Node executable that runs the lab, and the shims of Windows (npm.cmd) with what they start. */
export function commandWithNode(cmd) {
	const [name, ...args] = cmd;
	if (name === "node") return [process.execPath, args];
	const real = unwrapCmdExecutable(name, args);
	return [real.command, real.args];
}

export async function runCapture(cmd, args, { cwd, env = process.env, timeoutMs = 0, maxBuffer = 8 * 1024 * 1024 } = {}) {
	return new Promise((done) => {
		let child;
		try {
			child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		} catch (err) {
			return done({ code: 1, out: "", err: err.message, timedOut: false });
		}
		let out = "";
		let err = "";
		let timedOut = false;
		let timer = null;
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				try {
					child.kill();
				} catch {
					// already gone
				}
			}, timeoutMs);
			timer.unref();
		}
		child.stdout.setEncoding("utf8").on("data", (chunk) => {
			out = (out + chunk).slice(-maxBuffer);
		});
		child.stderr.setEncoding("utf8").on("data", (chunk) => {
			err = (err + chunk).slice(-maxBuffer);
		});
		child.once("error", (e) => {
			if (timer) clearTimeout(timer);
			done({ code: 1, out, err: `${err}${e.message}`, timedOut });
		});
		child.once("close", (code) => {
			if (timer) clearTimeout(timer);
			done({ code: code ?? 1, out, err, timedOut });
		});
	});
}

export function git(args, cwd, options = {}) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...options.env },
	});
}

export function isCleanOf(env, drop) {
	const out = {};
	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (drop(name)) continue;
		out[name] = value;
	}
	return out;
}

/** Environment for ARM A: no IDU_*, PODA_*, CLAUDECODE or CLAUDE_CODE_* leftovers of a parent session. */
export function armAEnv(env = process.env) {
	const clean = isCleanOf(env, (name) => {
		const upper = name.toUpperCase();
		return upper.startsWith("IDU_") || upper.startsWith("PODA_") || upper === "CLAUDECODE" || upper.startsWith("CLAUDE_CODE_");
	});
	clean.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
	clean.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
	return clean;
}

/** Environment for the ARM B runner: clean session leftovers, keeps IDU_HOME so the user's fleet is used. */
export function armBEnv(env = process.env) {
	return isCleanOf(env, (name) => {
		const upper = name.toUpperCase();
		return (
			upper === "IDU_WORKER" ||
			upper === "IDU_FLEET" ||
			upper === "IDU_PARENT" ||
			upper === "CLAUDECODE" ||
			upper.startsWith("PODA_") ||
			upper.startsWith("CLAUDE_CODE_")
		);
	});
}

export function shellQuote(value) {
	const text = String(value).replace(/\r?\n/g, "\\n");
	if (/^[A-Za-z0-9_./:=@+-]+$/.test(text)) return text;
	// The backslashes just before a quote, also the closing one, would take away its meaning.
	return `"${text.replace(/(\\*)("|$)/g, (_, slashes, quote) => slashes + slashes + (quote ? '\\"' : ""))}"`;
}

export function formatCommand(command, args = []) {
	return [command, ...args].map(shellQuote).join(" ");
}

export function armAArgs({ prompt, sessionId, resume = false }) {
	return [
		"-p", prompt,
		"--model", MODEL,
		"--effort", EFFORT,
		"--safe-mode",
		"--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
		"--setting-sources", "",
		"--disable-slash-commands",
		"--permission-mode", "bypassPermissions",
		"--output-format", "stream-json", "--verbose",
		...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
	];
}

export function armAEnvMap(env = armAEnv()) {
	return {
		CLAUDE_CODE_DISABLE_CLAUDE_MDS: env.CLAUDE_CODE_DISABLE_CLAUDE_MDS ?? "1",
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? "1",
	};
}

export function claudeCommand(args, fakePath) {
	if (fakePath) return { command: process.execPath, args: [fakePath, ...args] };
	return { command: "claude", args };
}

export function fakeClaudeFromEnv() {
	const value = process.env.PODA_LAB_FAKE_CLAUDE;
	return typeof value === "string" && value.trim() ? resolve(value.trim()) : null;
}

/** Reads the Claude quota percentage without calling a model. Null when it cannot be read. */
export async function readClaudeQuota() {
	if (process.env.NODE_TEST_CONTEXT) return null;
	try {
		let timer = null;
		const timeout = new Promise((resolveNull) => {
			timer = setTimeout(() => resolveNull(null), 4_000);
			timer.unref();
		});
		const snapshot = await Promise.race([readAccountQuota("claude", false), timeout]);
		if (timer) clearTimeout(timer);
		return quotaReadingOf(snapshot);
	} catch {
		return null;
	}
}

/** Inventory read from the init event of a Claude stream-json line. */
export function parseInitEvent(line) {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return null;
	}
	if (!event || typeof event !== "object" || event.type !== "system" || event.subtype !== "init") return null;
	const names = (value, key) =>
		Array.isArray(value) ? value.map((item) => (item && typeof item === "object" ? String(item[key] ?? "?") : String(item))) : [];
	const fields = {};
	for (const field of ["tools", "mcp_servers", "slash_commands", "skills", "plugins"]) {
		fields[field] = Array.isArray(event[field]);
	}
	const plugins = Array.isArray(event.plugins) ? event.plugins.filter((plugin) => !plugin || typeof plugin !== "object" || plugin.path !== "builtin") : [];
	const version = event.claude_code_version ?? event.cli_version ?? event.cliVersion ?? (typeof event.version === "string" ? event.version : null);
	return {
		present: true,
		fields,
		tools: Array.isArray(event.tools) ? names(event.tools, "name").length : 0,
		mcpServers: Array.isArray(event.mcp_servers) ? names(event.mcp_servers, "name").length : 0,
		skills: Array.isArray(event.skills) ? event.skills.length : 0,
		slashCommands: Array.isArray(event.slash_commands) ? event.slash_commands.length : 0,
		plugins: plugins.length,
		mcpNames: names(event.mcp_servers, "name"),
		skillNames: Array.isArray(event.skills) ? event.skills.map(String) : [],
		pluginNames: plugins.map((plugin) => String(plugin?.name ?? plugin?.path ?? "?")),
		claudeVersion: typeof version === "string" && version.trim() ? version.trim() : null,
	};
}

/** Checks the clean inventory of ARM A: no MCP servers, skills, slash commands or non-builtin plugins. */
export function armAInventoryViolations(inventory) {
	if (!inventory?.present) return ["sin inventario"];
	const found = [];
	for (const field of ["tools", "mcp_servers", "slash_commands", "skills", "plugins"]) {
		if (!inventory.fields[field]) found.push(`inventario sin «${field}»`);
	}
	if (inventory.mcpServers > 0) found.push(`servidores MCP: ${inventory.mcpNames.join(", ") || inventory.mcpServers}`);
	if (inventory.skills > 0) found.push(`skills: ${inventory.skills}`);
	if (inventory.slashCommands > 0) found.push(`comandos: ${inventory.slashCommands}`);
	if (inventory.plugins > 0) found.push(`plugins: ${inventory.pluginNames.join(", ") || inventory.plugins}`);
	return found;
}

export function median(values) {
	const known = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
	if (known.length === 0) return null;
	const mid = Math.floor(known.length / 2);
	return known.length % 2 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
}

export function sumKnown(values) {
	const known = values.filter((value) => typeof value === "number" && Number.isFinite(value));
	return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

export function normalizePath(value) {
	return resolve(value).replace(/\//g, "\\").toLowerCase();
}
