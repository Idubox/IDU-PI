/**
 * PODA terminal — the orchestrator of a session.
 *
 * The user picks a CLI, a model and an effort. PODA starts that CLI clean: no
 * MCP server, skill, plugin, hook, slash command, memory or built-in tool of the
 * user, and one single tool, `idu_do`. What the CLI needs beyond that is
 * PODA's to provide, not the CLI's to load.
 *
 * Only the CLIs whose isolation was measured are opened. The others are listed
 * and refused: opening one with all its context would break the promise.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkCliAvailable, unwrapCmdExecutable } from "../../cmdline.js";
import { getIduHome } from "../../config-defaults.js";
import { loadIduConfig } from "../../config.js";
import { askStartTime, type ProcessStart } from "../../process-start.js";
import type { PodaAgentInfo, PodaAgentReply } from "./agents.js";
import { PODA_TERMINAL_REPO } from "./launch.js";
import { killChildTreeAsync, mayExist, PodaLineBuffer } from "./process-kill.js";
import { CLEAN_RECIPES, initToolsOfLine, lastStepCacheTokens, lastStepTokens, opencodeCleanConfig, toolOfLine } from "./clean-clis.js";
import { activityOfLine, describeToolInput, thoughtLine } from "./activity.js";
import { redactSecretsInText } from "../../security-scan.js";
import { extractSummaryOutcome } from "../../summary.js";
import { extractUsage } from "../../usage.js";
import { accountInput, accountOutput, tokenAccount } from "./token-accounting.js";
import { accountOfOrchestrator } from "./limits.js";
import { extractNativeSessionId } from "../../session-ids.js";
import { PODA_PARENT_ENV, parentEnvNote } from "./parent-env.js";
import { claudeLiveMessagesEnabled, inboxEnv, type PodaInboxAddress } from "./user-inbox.js";
import { sweepStaleRunTmp } from "../../run-tmp.js";
import { hasTurnUsage, TurnUsageReader, type TurnUsage } from "./turn-usage.js";

export const PODA_CLIS = Object.freeze(["claude", "opencode", "codex", "pi", "gentle-shell", "kimi", "qwen", "antigravity", "commandcode", "mcode"] as const);

/** CLIs that PODA knows how to open clean, measured with a real run. */
const CLEAN_CLIS: ReadonlySet<string> = new Set(["claude", "pi", "gentle-shell", ...Object.keys(CLEAN_RECIPES)]);
/** CLIs built on Pi: they are opened with the extension of PODA, which checks every request before it leaves. */
const PI_CLIS: ReadonlySet<string> = new Set(["pi", "gentle-shell"]);

/** Why a CLI is not opened, as measured. Every PODA CLI now has a clean or minimal-stock recipe. */
export const PODA_CLI_REFUSALS: Readonly<Record<string, string>> = Object.freeze({});

export interface PodaCliInfo {
	readonly name: string;
	/** Installed on this machine. */
	readonly available: boolean;
	/** PODA knows how to leave it with one tool and nothing else. */
	readonly clean: boolean;
}

export const PODA_EFFORTS = Object.freeze(["auto", "off", "low", "medium", "high", "xhigh", "max"] as const);

export function podaEffortsFor(cli: string): readonly string[] {
	// Pi names its levels like this, gentle-shell too.
	return cli === "claude" ? PODA_EFFORTS.filter((effort) => effort !== "off") : PODA_EFFORTS;
}

const CLAUDE_MODELS = ["opus", "sonnet", "haiku"] as const;

/** Models of a CLI: the ones it is known by, those it listed itself, and those that the fleet already uses with it. */
export function podaModelsFor(cli: string, agents: readonly PodaAgentInfo[], listed: readonly string[] = []): readonly string[] {
	const fromFleet = agents.filter((agent) => agent.harness === cli).map((agent) => agent.model.replace(/^anthropic\//, ""));
	return [...new Set([...(cli === "claude" ? CLAUDE_MODELS : []), ...listed, ...fromFleet])];
}

/** `pi --list-models`: a table of provider and model. The default of the settings of Pi comes first. */
export function parsePiModels(table: string, defaults: { readonly provider?: unknown; readonly model?: unknown } = {}): string[] {
	const models = table
		.split(/\r?\n/)
		.slice(1)
		.map((line) => line.trim().split(/\s+/))
		.filter((cells) => cells.length >= 2 && /^[\w.-]+$/.test(cells[0]!) && cells[1]!.length > 0)
		.map((cells) => `${cells[0]}/${cells[1]}`);
	const first = typeof defaults.provider === "string" && typeof defaults.model === "string" ? `${defaults.provider}/${defaults.model}` : null;
	return [...new Set([...(first ? [first] : []), ...models])];
}

export interface PodaOrchestratorConfig {
	readonly cli: string;
	/** `principal`, or the slot of the fleet whose CLI, model and effort were taken. */
	readonly profile: string;
	readonly model: string;
	readonly effort: string;
}

export const PODA_DEFAULT_ORCHESTRATOR: PodaOrchestratorConfig = Object.freeze({ cli: "claude", profile: "principal", model: "sonnet", effort: "auto" });

export interface PodaOrchestratorReply extends PodaAgentReply {
	/** Size of the context that the last request of the turn carried. */
	readonly contextTokens: number | null;
	/** Context window that the CLI reported for its served model, when it said. */
	readonly contextLimit?: number | null;
	/** Real model id that the CLI said answered (for catalog lookup). */
	readonly modelId?: string | null;
	/** Cache-read tokens in the last request of the turn, when the CLI reported them. */
	readonly cacheTokens?: number | null;
	/** What the CLI reported for the turn, in dollars of the API. Null when it did not say. */
	readonly costUsd?: number | null;
	/** The session did something a clean one does not: its history must not be resumed. */
	readonly violation?: boolean;
	/** What this turn spent, read from the CLI stream; absent when nothing was seen. */
	readonly turnUsage?: TurnUsage;
	/** The version of the CLI that answered, when it said it. */
	readonly cliVersion?: string;
}

export interface PodaOrchestratorCall {
	cancel(): void;
	readonly done: Promise<PodaOrchestratorReply>;
	/** True when this turn delivers the user's messages through the CLI's stdin: fixed when the turn starts. */
	readonly native?: boolean;
	/** Native only: sends one message with its top-level uuid. False when nothing was written to stdin. */
	deliver?(text: string, uuid: string): boolean;
	/** Native only: stops accepting messages and closes stdin. */
	closeInput?(): void;
}

/** With its input lost before it showed its inventory, how long Claude has to show it or to end. */
const NATIVE_START_GRACE_MS = 2_000;

/** A native Claude launch failed here: the rest of this process uses the old path. */
let claudeNativeDown = false;
export function claudeNativeFallbackActive(): boolean {
	return claudeNativeDown;
}
export function resetClaudeNativeFallback(): void {
	claudeNativeDown = false;
}

export interface PodaOrchestratorPort {
	clis(): readonly PodaCliInfo[];
	/** The models that a CLI says it can use. Slow: read once, in the background. */
	models?(cli: string): Promise<readonly string[]>;
	send(params: {
		readonly config: PodaOrchestratorConfig;
		readonly text: string;
		readonly sessionId: string | null;
		readonly workingDir: string;
		readonly onActivity: (activity: { readonly text: string }) => void;
		/** The specialists that this orchestrator starts begin with a clean capsule. Default true. */
		readonly cleanSpecialists?: boolean;
		readonly terminalId?: string;
		readonly turnId?: string;
		readonly dataFloor?: "normal" | "critico";
		/** Where the user's messages to this turn are left while it goes on. */
		readonly inbox?: PodaInboxAddress;
		/** Exact agent slots the user named in this turn's message. Only names, never the message text. */
		readonly namedSlots?: readonly string[];
		/** HTTPS addresses written by the user in this conversation, for adding to the mochila. */
		readonly sources?: readonly string[];
		/** The user allowed direct edit/undo/test with `/manos` for this turn. */
		readonly manos?: boolean;
		/** Every line that the CLI prints, as it is: what the user wrote during the turn is known to have arrived by its receipt in one of them. */
		readonly onLine?: (line: string) => void;
		/** Native only: a message that was attempted on stdin but certainly did not leave. */
		readonly onUnsent?: (uuid: string) => void;
	}): PodaOrchestratorCall;
}

/** Arguments that leave Claude Code with `idu_do` and nothing else. Native takes the user's text by stdin, not as an argument. */
export function claudeCleanArgs(params: { readonly config: PodaOrchestratorConfig; readonly text: string; readonly sessionId: string; readonly resumed: boolean; readonly mcpConfigPath: string; readonly native?: boolean }): string[] {
	const { config } = params;
	return [
		...(params.native ? ["-p"] : ["-p", params.text]),
		"--model", config.model,
		...(config.effort !== "auto" ? ["--effort", config.effort] : []),
		"--tools", "",
		"--strict-mcp-config", "--mcp-config", params.mcpConfigPath,
		"--allowedTools", "mcp__idu-pi__idu_do",
		"--disable-slash-commands",
		"--setting-sources", "",
		"--output-format", "stream-json", "--verbose",
		...(params.native ? ["--input-format", "stream-json", "--replay-user-messages"] : []),
		...(params.resumed ? ["--resume", params.sessionId] : ["--session-id", params.sessionId]),
	];
}

/** Arguments that leave Pi, or gentle-shell, with `idu_do` and nothing else: the extension of PODA is the only one loaded. */
export function piCleanArgs(params: { readonly config: PodaOrchestratorConfig; readonly text: string; readonly sessionId: string; readonly extensionPath: string }): string[] {
	const { config } = params;
	const pi = [
		"--mode", "json",
		"--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-mcp", "--no-builtin-tools", "--no-approve",
		"-e", params.extensionPath,
		"--tools", "idu_do",
		...(config.model && config.model !== "auto" ? ["--model", config.model] : []),
		...(config.effort !== "auto" ? ["--thinking", config.effort] : []),
		"--session-id", params.sessionId,
		"--", params.text,
	];
	// gentle-shell passes what follows `--` to its Pi.
	return config.cli === "gentle-shell" ? ["--", ...pi] : pi;
}

export const PODA_PI_EXTENSION = join(PODA_TERMINAL_REPO, "dist", "src", "poda", "terminal", "pi-idu-do.js");

/** One line of `pi --mode json`. Returns what the user should see now, if anything. Never throws. */
export function readPiStreamLine(state: ClaudeStreamState, line: string): string | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(event)) return null;
	if (event.type === "session" && typeof event.id === "string") {
		state.sessionId = event.id;
	} else if (event.type === "entry_appended" && isRecord(event.entry)) {
		const entry = event.entry;
		const data = isRecord(entry.data) ? entry.data : {};
		if (entry.customType === "poda-inventory") {
			state.initSeen = true;
			const tools = Array.isArray(data.tools) ? data.tools.map(String) : [];
			if (data.clean !== true || tools.length !== 1 || tools[0] !== "idu_do") state.violations.push(typeof data.problem === "string" ? data.problem : `herramientas: ${tools.join(", ") || "ninguna"}`);
		} else if (entry.customType === "poda-violation") {
			state.violations.push(typeof data.problem === "string" ? data.problem : "una petición no estaba limpia");
		}
	} else if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
		// A clean session runs idu_do and nothing else.
		if (event.toolName !== "idu_do") state.violations.push(`ejecutó la herramienta «${event.toolName}»`);
		const args = isRecord(event.args) ? Object.entries(event.args).map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`).join(" ") : "";
		return `${event.toolName} ${args}`.trim().slice(0, MAX_ACTIVITY);
	} else if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant") {
		const message = event.message;
		const usage = isRecord(message.usage) ? message.usage : null;
		if (usage) {
			const input = sumMeasured([usage.input, usage.cacheRead, usage.cacheWrite]);
			state.contextTokens = input;
			if (usage.cacheRead !== undefined) state.cacheTokens = measured(usage.cacheRead);
			state.tokens = { input: addMeasured(state.tokens?.input ?? null, input), output: addMeasured(state.tokens?.output ?? null, measured(usage.output)) };
			const cost = isRecord(usage.cost) ? usage.cost : null;
			const total = cost ? measured(cost.total) : null;
			if (cost && cost.totalFromProvider === true && total !== null && total > 0) state.costUsd = (state.costUsd ?? 0) + total;
		}
		const text = Array.isArray(message.content) ? message.content.flatMap((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [])).join("\n").trim() : "";
		if (text) state.draft = text;
		if (message.stopReason === "error" || message.stopReason === "aborted") state.lastError = typeof message.errorMessage === "string" ? message.errorMessage : String(message.stopReason);
		else state.lastError = null;
		// What it thought before this step, shown as it happens.
		const thought = Array.isArray(message.content) ? message.content.find((block): block is Record<string, unknown> => isRecord(block) && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "") : undefined;
		if (thought) return thoughtLine(String(thought.thinking));
	} else if (event.type === "agent_settled") {
		if (!state.initSeen) state.violations.push("resultado antes del inventario");
		state.results += 1;
		if (state.results > 1) state.violations.push("más de un resultado");
		state.text = state.draft;
		state.isError = event.aborted === true || state.lastError !== null || !state.draft;
		if (state.lastError) state.errors.push(state.lastError);
	}
	return null;
}

/** The only MCP server of the session: idu-pi, showing the single `idu_do` tool. One file for each launch, removed when it ends. */
export interface IduDoPolicy {
	readonly workingDir?: string;
	readonly cleanSpecialists?: boolean;
	/** Who owns the runs that this turn starts. */
	readonly terminalId?: string;
	readonly turnId?: string;
	/** `critico` when something the user said asks for paid models only: a delegation never goes below it. */
	readonly dataFloor?: "normal" | "critico";
	/** The orchestrator's CLI and the session it goes on in, so that idu_do can say which conversation this is. */
	readonly orchestratorCli?: string;
	readonly orchestratorSession?: string | null;
	readonly inbox?: PodaInboxAddress;
	/** Exact slots the user named in the turn message. */
	readonly namedSlots?: readonly string[];
	/** HTTPS addresses written by the user in this conversation, for adding to the mochila. */
	readonly sources?: readonly string[];
	/** The quota account the orchestrator itself consumes. Only its name. */
	readonly orchestratorAccount?: string | null;
	readonly manos?: boolean;
	/** The user's messages arrive through Claude's stdin; `idu_do` never takes or pastes them. */
	readonly nativeMessages?: boolean;
}

const namedSlotsValue = (slots: readonly string[] | undefined): string =>
	(slots ?? [])
		.map((slot) => slot.trim().toLowerCase())
		.filter((slot) => /^[a-z0-9][a-z0-9_-]*$/.test(slot))
		.join(",");

const sourcesValue = (sources: readonly string[] | undefined): string =>
	JSON.stringify(
		[...new Set((sources ?? []).map((source) => source.trim()).filter(Boolean))].slice(0, 50),
	);

/** What PODA changes in Claude's environment so that it reads none of the user's CLAUDE.md. */
const CLAUDE_CLEAN_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" };

const configDir = (): string => join(getIduHome(), "runtime", "poda-terminal");
/** `mcp-idu-do-<pid of the screen>-<random>.json`. Older versions did not write the pid. */
const CONFIG_NAME = /^mcp-idu-do-(?:(\d+)-)?[0-9a-f]{12}\.json$/;
const OLD_CONFIG_MS = 24 * 60 * 60 * 1000;
const REMOVE_TRIES = 10;
const REMOVE_PAUSE_MS = 500;

/** Removes the configuration of one launch. Something may hold it for a moment, so it is tried again in the background. Never throws. */
function removeConfig(path: string, tries = REMOVE_TRIES): void {
	try {
		rmSync(path, { force: true });
	} catch {
		// The last try is the next PODA that opens.
		if (tries > 1) setTimeout(() => removeConfig(path, tries - 1), REMOVE_PAUSE_MS).unref();
	}
}

/**
 * Removes the configurations that a screen could not remove: those whose screen is not there and, when the name does not say whose they
 * are, those of more than a day ago. Only plain files with that name, in the folder itself: no link is followed. Never throws.
 */
export function sweepIduDoConfigs(dir = configDir()): void {
	try {
		if (!lstatSync(dir).isDirectory()) return;
		for (const name of readdirSync(dir)) {
			const found = CONFIG_NAME.exec(name);
			if (!found) continue;
			try {
				const info = lstatSync(join(dir, name));
				if (info.isFile() && (found[1] ? !mayExist(Number(found[1])) : Date.now() - info.mtimeMs > OLD_CONFIG_MS)) unlinkSync(join(dir, name));
			} catch {
				// Looked at again the next time PODA opens.
			}
		}
	} catch {
		// No folder: nothing was left.
	}
}

export function writeIduDoMcpConfig(dir = configDir(), options: IduDoPolicy = {}): string {
	mkdirSync(dir, { recursive: true });
	const path = join(dir, `mcp-idu-do-${process.pid}-${randomBytes(6).toString("hex")}.json`);
	const learningDir = process.env.PODA_LEARNING_DIR?.trim();
	const env: Record<string, string> = {
		...(learningDir ? { PODA_LEARNING_DIR: learningDir } : {}),
		PODA_DO_CWD: options.workingDir ?? process.cwd(),
		PODA_DO_CLEAN: options.cleanSpecialists === false ? "0" : "1",
		PODA_DO_FLOOR: options.dataFloor === "critico" ? "critico" : "normal",
		PODA_TERMINAL_ID: options.terminalId ?? "unknown",
		PODA_TURN_ID: options.turnId ?? "unknown",
		PODA_ORCH_CLI: options.orchestratorCli ?? "",
		PODA_ORCH_SESSION: options.orchestratorSession ?? "",
		PODA_ORCH_ACCOUNT: options.orchestratorAccount ?? "",
		PODA_DO_NAMED_SLOTS: namedSlotsValue(options.namedSlots),
		PODA_DO_SOURCES: sourcesValue(options.sources),
		PODA_DO_MANOS: options.manos ? "1" : "0",
		...(options.nativeMessages ? { PODA_DO_NATIVE_MSGS: "1" } : {}),
		PODA_DO_OWNER: String(process.pid),
		...inboxEnv(options.inbox),
		IDU_HOME: getIduHome(),
		// idu_do runs in the clean Claude's environment; it puts the user's back, so that its Claude agents read the user's CLAUDE.md.
		[PODA_PARENT_ENV]: parentEnvNote(Object.keys(CLAUDE_CLEAN_ENV), null),
	};
	writeFileSync(path, `${JSON.stringify({ mcpServers: { "idu-pi": { command: process.execPath, args: [join(PODA_TERMINAL_REPO, "dist", "src", "poda", "terminal", "delegate-server.js")], env } } }, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
	return path;
}

export interface ClaudeStreamState {
	text: string | null;
	isError: boolean;
	sessionId: string | null;
	contextTokens: number | null;
	/** Model id that answered in the assistant events, when reported. */
	model: string | null;
	/** Context window reported by the result's modelUsage for the model that answered. */
	contextLimit: number | null;
	/** Compaction events already shown, so one event gives one line. */
	seenCompactions: Set<string>;
	cacheTokens: number | null;
	tokens: { input: number | null; output: number | null } | null;
	/** What the session reported about itself that breaks the promise of one tool and nothing else. */
	violations: string[];
	errors: string[];
	/** The CLI printed its inventory. Without it nothing can be said about what the session has. */
	initSeen: boolean;
	results: number;
	costUsd: number | null;
	/** Pi: the last text of an answer, and the error of the last request, until the run settles. */
	draft: string | null;
	lastError: string | null;
	/** Native Claude: several `result` events are allowed, and every answer is kept in order. */
	native: boolean;
	answers: string[];
	resultFailed: boolean[];
	resultSessions: (string | null)[];
	/** The version that the CLI said of itself, when it did. */
	cliVersion?: string;
}

export function newClaudeStreamState(native = false): ClaudeStreamState {
	return { text: null, isError: false, sessionId: null, contextTokens: null, model: null, contextLimit: null, seenCompactions: new Set(), cacheTokens: null, tokens: null, violations: [], errors: [], initSeen: false, results: 0, costUsd: null, draft: null, lastError: null, native, answers: [], resultFailed: [], resultSessions: [] };
}

const measured = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const positiveMeasured = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null);
const shortTokens = (count: number): string => (count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1).replace(".", ",")}M` : count >= 1_000 ? `${Math.round(count / 1_000)}k` : String(count));
const sumMeasured = (values: readonly unknown[]): number | null => {
	const known = values.map(measured).filter((value): value is number => value !== null);
	return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
};
const addMeasured = (left: number | null, right: number | null): number | null => (left === null ? right : right === null ? left : left + right);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const MAX_ACTIVITY = 300;

/** One short line of what the assistant says on the way: shown as progress, with secrets hidden. */
function progressText(text: string): string {
	const flat = redactSecretsInText(text.replace(/\s+/g, " ").trim());
	return `· dice: ${flat.length > MAX_ACTIVITY ? `${flat.slice(0, MAX_ACTIVITY - 1)}…` : flat}`;
}

/** The inventory that Claude prints when it starts. Anything else than idu_do is a failure, not a warning. */
export function claudeInitViolations(event: Record<string, unknown>): string[] {
	const found: string[] = [];
	const names = (value: unknown, key: string): string[] => (Array.isArray(value) ? value.map((item) => (isRecord(item) ? String(item[key] ?? "?") : String(item))) : []);
	// A list that is missing or is not a list tells nothing: it counts as not clean.
	for (const field of ["tools", "mcp_servers", "slash_commands", "skills", "plugins"]) if (!Array.isArray(event[field])) found.push(`inventario sin «${field}»`);
	if (found.length > 0) return found;
	const tools = names(event.tools, "name");
	if (tools.length !== 1 || tools[0] !== "mcp__idu-pi__idu_do") found.push(`herramientas: ${tools.join(", ") || "ninguna"}`);
	const servers = names(event.mcp_servers, "name");
	if (servers.length !== 1 || servers[0] !== "idu-pi") found.push(`servidores MCP: ${servers.join(", ") || "ninguno"}`);
	if ((event.slash_commands as unknown[]).length > 0) found.push(`comandos: ${(event.slash_commands as unknown[]).length}`);
	if ((event.skills as unknown[]).length > 0) found.push(`skills: ${(event.skills as unknown[]).length}`);
	const plugins = (event.plugins as unknown[]).filter((plugin) => !isRecord(plugin) || plugin.path !== "builtin");
	if (plugins.length > 0) found.push(`plugins: ${plugins.length}`);
	return found;
}

/** One line of `--output-format stream-json`. Returns what the user should see now, if anything. Never throws. */
export function readClaudeStreamLine(state: ClaudeStreamState, line: string): string | null {
	let event: unknown;
	try {
		event = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(event)) return null;
	if (event.type === "system" && event.subtype === "compact_boundary") {
		const key = typeof event.uuid === "string" && event.uuid ? event.uuid : line;
		if (state.seenCompactions.has(key)) return null;
		state.seenCompactions.add(key);
		const meta = isRecord(event.compactMetadata) ? event.compactMetadata : isRecord(event.compact_metadata) ? event.compact_metadata : null;
		const before = measured(meta?.preTokens ?? meta?.pre_tokens);
		return before === null ? "Contexto compactado por Claude Code" : `Contexto compactado por Claude Code (antes ≈ ${shortTokens(before)} tok)`;
	}
	if (event.type === "system" && event.subtype === "init") {
		state.initSeen = true;
		state.violations.push(...claudeInitViolations(event));
		if (typeof event.claude_code_version === "string") state.cliVersion = event.claude_code_version.slice(0, 40);
	} else if (event.type === "assistant") {
		const message = isRecord(event.message) ? event.message : null;
		if (message && typeof message.model === "string" && message.model.trim() && message.model.trim() !== "<synthetic>") state.model = message.model.trim();
		const usage = message && isRecord(message.usage) ? message.usage : null;
		if (usage) {
			state.contextTokens = sumMeasured([usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]);
			if (usage.cache_read_input_tokens !== undefined) state.cacheTokens = measured(usage.cache_read_input_tokens);
		}
		const content = Array.isArray(message?.content) ? message.content : [];
		const call = content.find((block): block is Record<string, unknown> => isRecord(block) && block.type === "tool_use");
		if (call && typeof call.name === "string") {
			const described = describeToolInput(call.input);
			return `${call.name.replace(/^mcp__idu-pi__/, "")}${described ? ` ${described}` : ""}`.trim().slice(0, MAX_ACTIVITY);
		}
		const progress: string[] = [];
		for (const block of content) {
			if (!isRecord(block)) continue;
			if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim() !== "") progress.push(thoughtLine(String(block.thinking)));
			else if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") progress.push(progressText(block.text));
		}
		if (progress.length > 0) return progress.join("\n");
	} else if (event.type === "result") {
		// Order matters: the inventory comes first. Native Claude can run an internal second turn in the same process.
		if (!state.initSeen) state.violations.push("resultado antes del inventario");
		state.results += 1;
		if (!state.native && state.results > 1) state.violations.push("más de un resultado");
		const resultSession = typeof event.session_id === "string" ? event.session_id : null;
		state.sessionId = resultSession;
		const answer = typeof event.result === "string" ? event.result : null;
		const failed = event.is_error === true || event.subtype !== "success" || answer === null;
		if (state.native) {
			state.resultSessions.push(resultSession);
			if (answer !== null) state.answers.push(answer);
			state.resultFailed.push(failed);
			state.text = state.answers.length > 0 ? state.answers.join("\n\n") : null;
			state.isError = state.resultFailed.some(Boolean);
		} else {
			state.text = answer;
			state.isError = failed;
		}
		if (Array.isArray(event.errors)) state.errors.push(...event.errors.map((item) => String(item).slice(0, MAX_ACTIVITY)));
		if (typeof event.subtype === "string" && event.subtype !== "success") state.errors.push(event.subtype);
		state.costUsd = typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0 ? event.total_cost_usd : null;
		const usage = isRecord(event.usage) ? event.usage : null;
		if (usage) {
			const resultTokens = { input: sumMeasured([usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]), output: measured(usage.output_tokens) };
			state.tokens = state.native && state.tokens ? { input: addMeasured(state.tokens.input, resultTokens.input), output: addMeasured(state.tokens.output, resultTokens.output) } : resultTokens;
		}
		const modelUsage = isRecord(event.modelUsage) ? event.modelUsage : null;
		if (modelUsage) {
			const entries = Object.entries(modelUsage).filter((entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]));
			const answered = state.model ? entries.find(([id, entry]) => id === state.model || entry.canonicalModel === state.model) : undefined;
			const picked = answered ?? (entries.length === 1 ? entries[0] : undefined);
			if (picked) {
				const window = positiveMeasured(picked[1].contextWindow);
				if (window !== null) {
					state.contextLimit = window;
					if (!state.model) state.model = picked[0];
				}
			}
		}
	}
	return null;
}

/** A line of the stream is never this long: a stream that does not end a line is not Claude. */
const MAX_LINE_CHARS = 4_000_000;
/** How long PODA waits to see a killed process end before it says it could not confirm it. */
const STOP_DEADLINE_MS = 10_000;

export function idupiOrchestratorPort(options: { readonly launcher?: (args: string[], cli: string) => { command: string; args: string[]; isShell?: boolean } } = {}): PodaOrchestratorPort {
	sweepIduDoConfigs();
	try {
		sweepStaleRunTmp();
	} catch {
		// Best effort: a stale sweep never blocks PODA.
	}
	return {
		clis: () => {
			const configured = loadIduConfig().clis;
			return PODA_CLIS.map((name) => ({ name, available: checkCliAvailable(configured[name]?.command ?? name), clean: CLEAN_CLIS.has(name) }));
		},
		models: async (cli) => {
			if (cli === "opencode") {
				// Listed as the clean session sees them: with its configuration, its environment and its folder.
				const prepared = opencodeCleanConfig({ serverPath: join(PODA_TERMINAL_REPO, "dist", "src", "poda", "terminal", "delegate-server.js"), policy: {}, nodePath: process.execPath });
				try {
					const command = loadIduConfig().clis.opencode?.command ?? "opencode";
					// With a server of its own, as the session runs: the shared one does not read this configuration and may not be answering.
					const listed = unwrapCmdExecutable(command, ["models", "--standalone"]);
					const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !prepared.dropEnv.test(name))), ...prepared.env };
					const result = await new Promise<{ ok: boolean; out: string }>((done) => {
						execFile(listed.command, listed.args, { cwd: prepared.cwd, env, encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, shell: listed.isShell }, (error, text) => done({ ok: !error, out: String(text ?? "") }));
					});
					if (!result.ok) return [];
					return result.out.split(/\r?\n/).map((line) => line.trim()).filter((line) => /^[\w.-]+\/\S+$/.test(line));
				} finally {
					prepared.cleanup();
				}
			}
			if (cli === "commandcode") {
				const command = loadIduConfig().clis.commandcode?.command ?? "cmdc";
				const listed = unwrapCmdExecutable(command, ["--list-models"]);
				const out = await new Promise<string>((done) => {
					execFile(listed.command, listed.args, { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, shell: listed.isShell }, (_error, text) => done(String(text ?? "")));
				});
				return out
					.split(/\r?\n/)
					.map((line) => line.trim().split(/\s+/)[0] ?? "")
					.filter((id) => /^[a-z0-9._-]+\/[a-z0-9._-]+$/i.test(id));
			}
			if (cli === "antigravity") {
				const command = loadIduConfig().clis.antigravity?.command ?? "agy";
				const listed = unwrapCmdExecutable(command, ["models"]);
				const out = await new Promise<string>((done) => {
					execFile(listed.command, listed.args, { encoding: "utf8", windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, shell: listed.isShell }, (_error, text) => done(String(text ?? "")));
				});
				return out
					.split(/\r?\n/)
					.map((line) => line.trim().split(/\t+/)[0]?.trim() ?? "")
					.filter((id) => /^[a-z0-9][a-z0-9.-]+$/i.test(id));
			}
			if (!PI_CLIS.has(cli)) return [];
			const command = loadIduConfig().clis.pi?.command ?? "pi";
			const listed = unwrapCmdExecutable(command, ["--list-models"]);
			const table = await new Promise<string>((done) => {
				execFile(listed.command, listed.args, { encoding: "utf8", windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, shell: listed.isShell, env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" } }, (_error, out) => done(String(out ?? "")));
			});
			let defaults: { provider?: unknown; model?: unknown } = {};
			try {
				const settings = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "settings.json"), "utf8")) as { defaultProvider?: unknown; defaultModel?: unknown };
				defaults = { provider: settings.defaultProvider, model: settings.defaultModel };
			} catch {
				// Without settings there is no default to put first.
			}
			return parsePiModels(table, defaults);
		},
		send: ({ config, text, sessionId, workingDir, onActivity: report, cleanSpecialists, terminalId, turnId, dataFloor, inbox, namedSlots, sources, manos, onLine, onUnsent }) => {
			// Everything the screen shows of the session goes through here: a key that the model repeats is hidden, whichever CLI it is.
			const onActivity = (activity: { readonly text: string }): void => report({ text: redactSecretsInText(activity.text) });
			const startedAt = Date.now();
			let child: ReturnType<typeof spawn> | null = null;
			/** When the child began, once the system says it: with its pid it tells the child from a stranger. */
			let began: ProcessStart | null = null;
			const learnStart = (started: ReturnType<typeof spawn>): void => {
				if (!started.pid) return;
				void askStartTime(started.pid).then((at) => {
					// While it has not ended its number is its own, so the answer is about it.
					if (started.exitCode === null && started.signalCode === null) began = at;
				});
			};
			let cancelled = false;
			let settle: ((reply: PodaOrchestratorReply) => void) | null = null;
			const fail = (message: string): PodaOrchestratorReply => ({ ok: false, text: message, slot: config.cli, harness: config.cli, model: config.model, sessionId, durationMs: Date.now() - startedAt, tokens: null, notes: [], contextTokens: null });
			const unconfirmed = (): PodaOrchestratorReply => fail(`No pude confirmar que ${config.cli} se detuviera (proceso ${child?.pid ?? "?"}). Puede seguir trabajando y gastando.`);
			/** The one way a process ends here: the deadline starts first, so a kill that hangs cannot hold anything. */
			const terminate = (): void => {
				setTimeout(() => {
					child?.stdin?.destroy();
					child?.stdout?.destroy();
					child?.stderr?.destroy();
					child?.unref();
					settle?.(unconfirmed());
				}, STOP_DEADLINE_MS).unref();
				void killChildTreeAsync(child, began);
			};
			/** A CLI opened by a recipe of clean-clis.ts: its stream is read with the readers that idu-pi already has for it. */
			const runRecipe = (recipe: (typeof CLEAN_RECIPES)[string]): Promise<PodaOrchestratorReply> => {
				const learningDir = process.env.PODA_LEARNING_DIR?.trim();
				const policy: Record<string, string> = {
					...(learningDir ? { PODA_LEARNING_DIR: learningDir } : {}),
					PODA_DO_CWD: workingDir,
					PODA_DO_CLEAN: cleanSpecialists === false ? "0" : "1",
					PODA_DO_FLOOR: dataFloor === "critico" ? "critico" : "normal",
					PODA_TERMINAL_ID: terminalId ?? "unknown",
					PODA_TURN_ID: turnId ?? "unknown",
					PODA_ORCH_CLI: config.cli,
					PODA_ORCH_SESSION: sessionId ?? "",
					PODA_ORCH_ACCOUNT: accountOfOrchestrator(config.cli, config.model) ?? "",
					PODA_DO_OWNER: String(process.pid),
					PODA_DO_NAMED_SLOTS: namedSlotsValue(namedSlots),
					PODA_DO_SOURCES: sourcesValue(sources),
					PODA_DO_MANOS: manos ? "1" : "0",
					...inboxEnv(inbox),
					IDU_HOME: getIduHome(),
				};
				const configured = loadIduConfig().clis[config.cli];
				let launch: ReturnType<typeof recipe>;
				try {
					launch = recipe({ model: config.model, effort: config.effort, text, sessionId, serverPath: join(PODA_TERMINAL_REPO, "dist", "src", "poda", "terminal", "delegate-server.js"), policy, nodePath: process.execPath, cliCommand: configured?.command });
				} catch (err) {
					return Promise.resolve(fail(err instanceof Error ? err.message : String(err)));
				}
				const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => (!name.toUpperCase().startsWith("IDU_") || name === "IDU_HOME") && !launch.dropEnv.test(name)));
				let cli: { command: string; args: string[]; isShell?: boolean };
				try {
					cli = options.launcher ? { isShell: false, ...options.launcher(launch.args, config.cli) } : unwrapCmdExecutable(launch.command ?? configured?.command ?? config.cli, launch.args);
				} catch (err) {
					launch.cleanup();
					return Promise.resolve(fail(err instanceof Error ? err.message : String(err)));
				}
				const turnUsage = new TurnUsageReader(config.cli);
				const withUsage = (reply: PodaOrchestratorReply): PodaOrchestratorReply => {
					const usage = turnUsage.finish({ wallMs: Math.max(0, Date.now() - startedAt), resumed: sessionId !== null });
					return hasTurnUsage(usage) ? { ...reply, turnUsage: usage } : reply;
				};
				return new Promise<PodaOrchestratorReply>((finish) => {
					let finished = false;
					const end = (reply: PodaOrchestratorReply): void => {
						if (finished) return;
						finished = true;
						// The turn ends whatever happens to its files.
						finish(withUsage(reply));
						launch.cleanup();
					};
					settle = end;
					let stopReason: string | null = null;
					const stop = (reason: string): void => {
						if (stopReason) return;
						stopReason = reason;
						terminate();
					};
					try {
						child = spawn(cli.command, cli.args, { cwd: launch.cwd, env: { ...inherited, ...launch.env }, stdio: [launch.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, shell: cli.isShell, detached: process.platform !== "win32" });
						learnStart(child);
						if (launch.stdin !== undefined && child.stdin) child.stdin.end(launch.stdin, "utf8");
					} catch (err) {
						return end(fail(err instanceof Error ? err.message : String(err)));
					}
					const allowedTools: ReadonlySet<string> = launch.allowedTools ?? new Set([launch.toolName]);
					const lines = new PodaLineBuffer(MAX_LINE_CHARS);
					let stdout = "";
					let errors = "";
					let lastContext: number | null = null;
					let lastCache: number | null = null;
					const readLine = (line: string): void => {
						onLine?.(line);
						stdout += `${line}\n`;
						try {
							turnUsage.read(line, Date.now());
						} catch {
							// A line the reader cannot use is not a reason to stop the turn.
						}
						lastContext = lastStepTokens(line) ?? lastContext;
						lastCache = lastStepCacheTokens(line) ?? lastCache;
						const initTools = initToolsOfLine(line);
						if (initTools) {
							const bad = initTools.find((name) => !allowedTools.has(name));
							if (bad) return stop(`La sesión expuso la herramienta «${bad}», que no pertenece al perfil limpio. La detuve.`);
						}
						const tool = toolOfLine(line);
						if (!tool) {
							// What the model thought before it answered or delegated.
							for (const thought of activityOfLine(line)) onActivity({ text: thought });
							return;
						}
						// A clean session runs only idu_do and the CLI's accepted internal helpers.
						if (!allowedTools.has(tool)) return stop(`La sesión usó la herramienta «${tool}», que no es idu_do. La detuve.`);
						const isIduDo = tool === launch.toolName || /idu[-_]do$/i.test(tool);
						const shown = activityOfLine(line)[0];
						onActivity({ text: isIduDo ? (shown?.replace(/^→ \S+/, "idu_do") ?? "idu_do") : (shown ?? tool) });
					};
					child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
						const { lines: complete, overflow } = lines.push(chunk);
						for (const line of complete) readLine(line);
						if (overflow) stop(`La salida de ${config.cli} no tiene el formato esperado.`);
					});
					child.stderr!.setEncoding("utf8").on("data", (chunk: string) => void (errors = (errors + chunk).slice(-600)));
					child.once("error", (err) => end(fail(err.message)));
					child.once("close", (code) => {
						if (lines.rest().trim()) readLine(lines.rest());
						if (cancelled) return end(fail("Cancelado."));
						if (stopReason) return end({ ...fail(stopReason), violation: true });
						const outcome = extractSummaryOutcome(stdout, config.cli);
						const usage = extractUsage(stdout, config.cli);
						const nativeId = extractNativeSessionId(stdout, config.cli) ?? null;
						// A resumed turn has to stay in its session: an answer from another one is not taken.
						if (sessionId && nativeId && nativeId !== sessionId) return end({ ...fail(`${config.cli} contestó desde otra sesión (${nativeId}): no la uso.`), violation: true });
						const ok = code === 0 && !outcome.protocolError && !outcome.emptyOutput && !outcome.incomplete && outcome.summary.trim().length > 0;
						const account = tokenAccount(config.cli, usage);
						const input = account ? accountInput(account) : null;
						const output = account ? accountOutput(account) : null;
						end({
							ok,
							text: ok ? outcome.summary : [outcome.incomplete, outcome.protocolError, outcome.summary, errors.trim()].filter(Boolean).join(" · ") || `${config.cli} terminó sin respuesta (código ${code}).`,
							slot: config.cli,
							harness: config.cli,
							model: config.model,
							sessionId: ok ? nativeId : sessionId,
							durationMs: Date.now() - startedAt,
							tokens: account ? { input, output } : null,
							account,
							notes: [],
							contextTokens: lastContext ?? input,
							cacheTokens: lastCache ?? account?.cacheRead ?? null,
							costUsd: account?.costUsd ?? null,
						});
					});
				});
			};
			const wantsNative = config.cli === "claude" && !CLEAN_RECIPES[config.cli] && claudeLiveMessagesEnabled() && !claudeNativeDown;
			let deliverUser: (message: string, uuid: string) => boolean = () => false;
			let closeUserInput: (() => void) | null = null;
			const done = (async (): Promise<PodaOrchestratorReply> => {
				// One orchestrator: a process that is already a worker of idu-pi does not open another.
				if (process.env.IDU_WORKER === "true") return fail("PODA no abre un orquestador dentro de un trabajador de idu-pi (regla de un solo orquestador).");
				if (!CLEAN_CLIS.has(config.cli)) {
					return fail(`No abro «${config.cli}»${PODA_CLI_REFUSALS[config.cli] ? `: ${PODA_CLI_REFUSALS[config.cli]}` : ": todavía no sé dejarla limpia"}. No la abro con todo su contexto. Hoy puedo abrir: ${[...CLEAN_CLIS].join(", ")}.`);
				}
				const recipe = CLEAN_RECIPES[config.cli];
				if (recipe) return runRecipe(recipe);
				const id = sessionId ?? randomUUID();
				const configured = loadIduConfig().clis[config.cli];
				const isPi = PI_CLIS.has(config.cli);
				// Claude reaches idu_do through an MCP server; Pi has it in its own process, from the extension.
				const orchestratorAccount = accountOfOrchestrator(config.cli, config.model);
				const mcpConfigPath = isPi ? null : writeIduDoMcpConfig(undefined, { workingDir, cleanSpecialists, terminalId, turnId, dataFloor, orchestratorCli: config.cli, orchestratorSession: id, ...(orchestratorAccount ? { orchestratorAccount } : {}), ...(inbox ? { inbox } : {}), ...(namedSlots ? { namedSlots } : {}), ...(sources ? { sources } : {}), ...(manos ? { manos } : {}), ...(wantsNative ? { nativeMessages: true } : {}) });
				const learningDir = process.env.PODA_LEARNING_DIR?.trim();
				const policy: Record<string, string> = {
					...(learningDir ? { PODA_LEARNING_DIR: learningDir } : {}),
					PODA_DO_CWD: workingDir,
					PODA_DO_CLEAN: cleanSpecialists === false ? "0" : "1",
					PODA_DO_FLOOR: dataFloor === "critico" ? "critico" : "normal",
					PODA_TERMINAL_ID: terminalId ?? "unknown",
					PODA_TURN_ID: turnId ?? "unknown",
					PODA_ORCH_CLI: config.cli,
					// Claude and Pi get their session from PODA, so it is known from the first turn.
					PODA_ORCH_SESSION: id,
					PODA_ORCH_ACCOUNT: orchestratorAccount ?? "",
					PODA_DO_OWNER: String(process.pid),
					PODA_DO_NAMED_SLOTS: namedSlotsValue(namedSlots),
					PODA_DO_SOURCES: sourcesValue(sources),
					PODA_DO_MANOS: manos ? "1" : "0",
					...inboxEnv(inbox),
					IDU_HOME: getIduHome(),
					// The extension checks that the prompt that reached Pi is this one, and whether the conversation is new.
					PODA_PROMPT_SHA256: createHash("sha256").update(text).digest("hex"),
					PODA_RESUMED: sessionId !== null ? "1" : "0",
				};
				const args = isPi ? piCleanArgs({ config, text, sessionId: id, extensionPath: PODA_PI_EXTENSION }) : claudeCleanArgs({ config, text, sessionId: id, resumed: sessionId !== null, mcpConfigPath: mcpConfigPath!, native: wantsNative });
				const readLineOf = isPi ? readPiStreamLine : readClaudeStreamLine;
				let cli: { command: string; args: string[]; isShell?: boolean };
				try {
					cli = options.launcher ? { isShell: false, ...options.launcher(args, config.cli) } : unwrapCmdExecutable(configured?.command ?? config.cli, args);
				} catch (err) {
					if (wantsNative) claudeNativeDown = true;
					if (mcpConfigPath) removeConfig(mcpConfigPath);
					return fail(err instanceof Error ? err.message : String(err));
				}
				// Nothing of idu-pi's own state goes to the orchestrator, except where its home is.
				const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith("IDU_") || name === "IDU_HOME"));
				const state = newClaudeStreamState(wantsNative);
				const turnUsage = new TurnUsageReader(config.cli);
				const withUsage = (reply: PodaOrchestratorReply): PodaOrchestratorReply => {
					const usage = turnUsage.finish({ wallMs: Math.max(0, Date.now() - startedAt), resumed: sessionId !== null });
					const said = state.cliVersion ? { ...reply, cliVersion: state.cliVersion } : reply;
					return hasTurnUsage(usage) ? { ...said, turnUsage: usage } : said;
				};
				return new Promise<PodaOrchestratorReply>((finish) => {
					let finished = false;
					let earlyInputTimer: NodeJS.Timeout | null = null;
					const end = (reply: PodaOrchestratorReply): void => {
						if (finished) return;
						finished = true;
						if (earlyInputTimer) {
							clearTimeout(earlyInputTimer);
							earlyInputTimer = null;
						}
						// The turn ends whatever happens to its files.
						finish(withUsage(reply));
						if (mcpConfigPath) removeConfig(mcpConfigPath);
					};
					settle = end;
					let stopReason: string | null = null;
					let stopViolation = false;
					let terminating = false;
					const stop = (reason: string, violation = true): void => {
						if (stopReason === null) {
							stopReason = reason;
							stopViolation = violation;
						}
						if (wantsNative && violation && state.violations.length > 0) claudeNativeDown = true;
						if (terminating) return;
						terminating = true;
						terminate();
					};
					let nativeAccepting = false;
					let nativeInputClosed = false;
					let nativeInputBroken = false;
					const inputLost = (message: string): void => {
						nativeAccepting = false;
						// After a cancel or the result, that the input ends is what is expected: it says nothing of this way.
						if (!wantsNative || nativeInputClosed || nativeInputBroken || cancelled || finished) return;
						nativeInputBroken = true;
						claudeNativeDown = true;
						// It sees the end of its input: with its task already read, it finishes the turn as usual.
						child?.stdin?.destroy();
						if (state.initSeen) return;
						earlyInputTimer = setTimeout(() => {
							earlyInputTimer = null;
							if (!finished && !cancelled && !state.initSeen) stop(message, false);
						}, NATIVE_START_GRACE_MS);
						earlyInputTimer.unref();
					};
					const closeInput = (): void => {
						nativeAccepting = false;
						if (!wantsNative || nativeInputClosed) return;
						nativeInputClosed = true;
						try {
							child?.stdin?.end();
						} catch {
							// The close of the process ends the turn.
						}
					};
					closeUserInput = closeInput;
					const writeUserLine = (message: string, uuid: string): boolean => {
						const input = child?.stdin;
						if (finished || !input || nativeInputClosed || nativeInputBroken || !nativeAccepting || input.destroyed || input.writableEnded || !input.writable) return false;
						const line = JSON.stringify({ type: "user", uuid, message: { role: "user", content: [{ type: "text", text: message }] } });
						try {
							input.write(`${line}\n`, "utf8", (writeError?: Error | null) => {
								if (!writeError) return;
								inputLost(`No pude escribirle a ${config.cli}: ${writeError.message}`);
								onUnsent?.(uuid);
							});
							return true;
						} catch (err) {
							inputLost(`No pude escribirle a ${config.cli}: ${err instanceof Error ? err.message : String(err)}`);
							return false;
						}
					};
					deliverUser = (message, uuid) => (wantsNative && !cancelled ? writeUserLine(message, uuid) : false);
					try {
						child = spawn(cli.command, cli.args, { cwd: workingDir, env: isPi ? { ...inherited, ...policy, PI_SKIP_VERSION_CHECK: "1" } : { ...inherited, ...CLAUDE_CLEAN_ENV }, stdio: [wantsNative ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true, shell: cli.isShell, detached: process.platform !== "win32" });
						learnStart(child);
					} catch (err) {
						if (wantsNative) claudeNativeDown = true;
						return end(fail(err instanceof Error ? err.message : String(err)));
					}
					if (wantsNative) {
						nativeAccepting = true;
						child.stdin!.on("error", (err: Error) => {
							if (!wantsNative || nativeInputClosed || finished || cancelled) return;
							inputLost(`No pude escribirle a ${config.cli}: ${err.message}`);
						});
						child.stdin!.on("close", () => {
							if (!wantsNative || nativeInputClosed || finished || cancelled) return;
							inputLost(`La entrada de ${config.cli} se cerró antes de tiempo.`);
						});
					}
					const lines = new PodaLineBuffer(MAX_LINE_CHARS);
					let errors = "";
					const readLine = (line: string): void => {
						if (wantsNative && !nativeInputClosed) {
							try {
								const event = JSON.parse(line) as unknown;
								if (isRecord(event) && event.type === "result") closeInput();
							} catch {
								// Not a JSON event: the reader below ignores it too.
							}
						}
						onLine?.(line);
						try {
							turnUsage.read(line, Date.now());
						} catch {
							// A line the reader cannot use is not a reason to close the screen.
						}
						try {
							const activity = readLineOf(state, line);
							if (activity) onActivity({ text: activity });
						} catch {
							// A line that cannot be read is not a reason to close the screen.
						}
						if (state.violations.length > 0) stop(`La sesión no quedó limpia (${state.violations.join("; ")}). La detuve y no uso su respuesta; puede que el modelo ya haya recibido la petición.`);
					};
					child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
						const { lines: complete, overflow } = lines.push(chunk);
						for (const line of complete) readLine(line);
						if (overflow) stop(`La salida de ${config.cli} no tiene el formato esperado.`);
					});
					child.stderr!.setEncoding("utf8").on("data", (chunk: string) => void (errors = (errors + chunk).slice(-600)));
					child.once("error", (err) => {
						if (wantsNative) claudeNativeDown = true;
						end(fail(err.message));
					});
					child.once("close", (code) => {
						if (lines.rest().trim()) readLine(lines.rest());
						if (wantsNative && !cancelled && (!state.initSeen || state.results === 0 || state.violations.length > 0 || nativeInputBroken)) claudeNativeDown = true;
						if (cancelled) return end(fail("Cancelado."));
						if (stopReason) return end({ ...fail(stopReason), ...(stopViolation ? { violation: true } : {}) });
						if (!state.initSeen) return end(fail(`${config.cli} no mostró su inventario: no puedo decir que la sesión esté limpia, así que no uso su respuesta.`));
						const detail = [...state.errors, errors.trim()].filter(Boolean).join(" · ");
						if (state.text === null && !state.isError) return end(fail(`${config.cli} terminó sin respuesta (código ${code}). ${detail}`.trim()));
						if (code !== 0) return end(fail(`${config.cli} terminó con código ${code}. ${detail}`.trim()));
						if (!state.isError) {
							const sessions = state.native ? state.resultSessions : [state.sessionId];
							if (sessions.length === 0 || sessions.some((sid) => sid === null)) return end(fail(`${config.cli} no confirmó la sesión: no la uso.`));
							const other = sessions.find((sid) => sid !== id);
							if (other) return end(fail(`${config.cli} contestó desde otra sesión (${other}): no la uso.`));
						}
						end({ ok: !state.isError, text: state.isError ? [state.text, detail].filter(Boolean).join(" · ") || "La respuesta fue un error." : state.text!, slot: config.cli, harness: config.cli, model: config.model, sessionId: id, durationMs: Date.now() - startedAt, tokens: state.tokens, notes: [], contextTokens: state.contextTokens, contextLimit: state.contextLimit, modelId: state.model, cacheTokens: state.cacheTokens, costUsd: state.costUsd });
					});
					if (wantsNative && !writeUserLine(text, randomUUID())) inputLost(`No pude enviarle la tarea a ${config.cli}.`);
				});
			})();
			return {
				cancel: () => {
					cancelled = true;
					closeUserInput?.();
					if (!child) return;
					// Killing can fail. If the process is still there after a while, say so instead of pretending.
					terminate();
				},
				done,
				native: wantsNative,
				...(wantsNative ? { deliver: (message: string, uuid: string) => deliverUser(message, uuid), closeInput: () => closeUserInput?.() } : {}),
			};
		},
	};
}
