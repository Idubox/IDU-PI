/**
 * What an agent did, read from the JSON stream of its CLI: the tools it called, with what, and what it thought before.
 * One reader for every CLI that idu-pi runs, so that the screen shows a live agent the same way whichever CLI it is.
 */

import { redactSecretsInText } from "../../security-scan.js";

const MAX_LINE = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One short line, with any secret hidden: what is shown here was decoded from JSON, where an escape can hide a key from a check of the raw log. */
function oneLine(text: string, max = MAX_LINE): string {
	const flat = redactSecretsInText(text.replace(/\s+/g, " ").trim());
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The part of a tool's input that says what it does: the command, the file, the search. */
export function describeToolInput(input: unknown): string {
	if (typeof input === "string") return oneLine(input);
	if (!isRecord(input)) return "";
	if (typeof input.action === "string") {
		if (input.action === "edit" && isRecord(input.edit) && typeof input.edit.file === "string") return oneLine(`edit ${input.edit.file}`);
		if (input.action === "test" && typeof input.run === "string") return oneLine(`test ${input.run}`);
		if (input.action === "undo") return "undo";
	}
	for (const key of ["command", "cmd", "file_path", "filePath", "path", "pattern", "query", "url", "agent", "need", "server", "skill", "description", "prompt"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) {
			// idu_do says who and what: both are worth a line.
			if (key === "agent" && typeof input.need === "string") return oneLine(`${value}: ${input.need}`);
			return oneLine(value);
		}
		if (Array.isArray(value) && value.length > 0) return oneLine(value.map((item) => (typeof item === "string" ? item : JSON.stringify(item) ?? "")).join(" "));
	}
	const first = Object.values(input).find((value) => typeof value === "string" && value.trim());
	return typeof first === "string" ? oneLine(first) : "";
}

/** A value of the stream as text, whatever it is: an object is not asked to describe itself. */
function plain(value: unknown, fallback: string): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : fallback;
}

export function toolLine(name: string, input: unknown): string {
	const what = describeToolInput(input);
	return oneLine(`→ ${name.replace(/^mcp__idu-pi__/, "")}${what ? `: ${what}` : ""}`);
}

export function thoughtLine(text: string): string {
	return oneLine(`· piensa: ${text}`);
}

/** The blocks of a whole assistant message: thinking first, then the calls, in order. */
function fromBlocks(blocks: unknown[]): string[] {
	const lines: string[] = [];
	for (const block of blocks) {
		if (!isRecord(block)) continue;
		const thought = block.type === "thinking" ? block.thinking : block.type === "reasoning" ? block.text : undefined;
		if (typeof thought === "string" && thought.trim()) lines.push(thoughtLine(thought));
		else if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string") lines.push(toolLine(block.name, block.input ?? block.arguments));
	}
	return lines;
}

const KNOWN_STREAM_EVENTS = new Set([
	"assistant",
	"result",
	"system",
	"user",
	"message_end",
	"message_update",
	"tool_execution_start",
	"event",
	"tool_use",
	"tool_result",
	"step_start",
	"step_finish",
	"text",
	"reasoning",
	"item.started",
	"item.completed",
	"thread.started",
	"turn.started",
	"turn.completed",
	"turn.failed",
]);

/**
 * Whether the CLI log reports its stream and whether any tool was called. `reported` is false when the log cannot be read
 * as a stream, so absence of tools is only meaningful when the CLI does inform about them.
 */
export function logToolUsage(log: string): { readonly reported: boolean; readonly used: boolean } {
	let reported = false;
	let used = false;
	for (const line of log.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		let event: unknown;
		try {
			event = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(event)) continue;
		const activity = readActivity(event);
		if (activity.some((entry) => entry.startsWith("→ "))) used = true;
		if (
			(typeof event.type === "string" && KNOWN_STREAM_EVENTS.has(event.type)) ||
			event.role === "assistant" ||
			isRecord(event.part) ||
			isRecord(event.item) ||
			isRecord(event.event)
		) {
			reported = true;
		}
	}
	return { reported, used };
}

/**
 * The activity of one line of a CLI's JSON stream, or nothing. Only whole messages are read, never the deltas that build
 * them, so nothing is shown twice. Never throws.
 */
export function activityOfLine(line: string): string[] {
	try {
		return readActivity(JSON.parse(line));
	} catch {
		return [];
	}
}

function readActivity(event: unknown): string[] {
	if (!isRecord(event)) return [];
	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}}
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end" && Array.isArray(event.event.content)) return fromBlocks(event.event.content);
	// Claude Code: {"type":"assistant","message":{"content":[...]}}
	if (event.type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) return fromBlocks(event.message.content);
	// Pi: the tool when it starts; its thinking when the message ends.
	if (event.type === "tool_execution_start" && typeof event.toolName === "string") return [toolLine(event.toolName, event.args)];
	if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant" && Array.isArray(event.message.content))
		return fromBlocks(event.message.content.filter((block) => isRecord(block) && block.type === "thinking"));
	// OpenCode: {"type":"tool_use","part":{"tool":"bash","state":{"input":{...}}}} and {"part":{"type":"reasoning","text":...}}
	if (isRecord(event.part)) {
		const part = event.part;
		if (typeof part.tool === "string") return [toolLine(part.tool, isRecord(part.state) ? part.state.input : undefined)];
		if (part.type === "reasoning" && typeof part.text === "string" && part.text.trim()) return [thoughtLine(part.text)];
		return [];
	}
	// Codex & mcode: {"type":"item.started","item":{"type":"command_execution",...}} and {"type":"item.completed","item":{"type":"tool_call",...}}.
	if (isRecord(event.item)) {
		const item = event.item;
		if (event.type === "item.started" && item.type === "command_execution") return [toolLine("shell", item.command)];
		if (event.type === "item.started" && item.type === "mcp_tool_call") return [toolLine(`${plain(item.server, "mcp")}.${plain(item.tool, "?")}`, item.arguments)];
		if ((event.type === "item.started" || event.type === "item.completed") && item.type === "tool_call" && isRecord(item.toolCall)) {
			const call = item.toolCall;
			const fn = isRecord(call.function) ? call.function : null;
			const name = typeof call.name === "string" ? call.name : typeof fn?.name === "string" ? fn.name : "tool";
			return [toolLine(name, call.arguments ?? call.input ?? fn?.arguments)];
		}
		if (event.type === "item.completed" && item.type === "reasoning" && typeof item.text === "string" && item.text.trim()) return [thoughtLine(item.text)];
	}
	// Kimi stream-json: {"role":"assistant","content":[...]} or {"role":"assistant","tool_calls":[...]}
	if (event.role === "assistant") {
		if (Array.isArray(event.content)) return fromBlocks(event.content);
		if (Array.isArray(event.tool_calls)) {
			return event.tool_calls.flatMap((tc) => {
				if (!isRecord(tc)) return [];
				const fn = isRecord(tc.function) ? tc.function : null;
				const name = typeof fn?.name === "string" ? fn.name : typeof tc.name === "string" ? tc.name : null;
				return name ? [toolLine(name, fn?.arguments ?? tc.arguments)] : [];
			});
		}
	}
	return [];
}

function parsedValue(value: unknown): unknown {
	if (typeof value !== "string") return value;
	const trimmed = value.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return value;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return value;
	}
}

/** Commands carried by a tool input: `command` / `cmd`, or a JSON string of the same. */
function commandsOfInput(input: unknown): string[] {
	const parsed = parsedValue(input);
	if (!isRecord(parsed)) return [];
	const found: string[] = [];
	for (const key of ["command", "cmd"]) {
		const value = parsed[key];
		if (typeof value === "string" && value.trim()) found.push(value);
	}
	return found;
}

function commandsOfBlocks(blocks: unknown): string[] {
	if (!Array.isArray(blocks)) return [];
	return blocks.flatMap((block) => {
		if (!isRecord(block) || (block.type !== "tool_use" && block.type !== "toolCall")) return [];
		return commandsOfInput(block.input ?? block.arguments);
	});
}

function commandsOfEvent(event: unknown): string[] {
	if (!isRecord(event)) return [];
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end") return commandsOfBlocks(event.event.content);
	if (event.type === "assistant" && isRecord(event.message)) return commandsOfBlocks(event.message.content);
	if (event.type === "tool_execution_start") return commandsOfInput(event.args);
	if (isRecord(event.part) && typeof event.part.tool === "string") {
		return commandsOfInput(isRecord(event.part.state) ? event.part.state.input : undefined);
	}
	if (isRecord(event.item)) {
		const item = event.item;
		if (event.type === "item.started" && item.type === "command_execution" && typeof item.command === "string") return [item.command];
		if (isRecord(item.toolCall)) {
			const call = item.toolCall;
			const fn = isRecord(call.function) ? call.function : null;
			return commandsOfInput(call.arguments ?? call.input ?? fn?.arguments);
		}
		if (isRecord(item.arguments)) return commandsOfInput(item.arguments);
	}
	if (event.role === "assistant") {
		if (Array.isArray(event.tool_calls)) {
			return event.tool_calls.flatMap((call) => {
				if (!isRecord(call)) return [];
				const fn = isRecord(call.function) ? call.function : null;
				return commandsOfInput(fn?.arguments ?? call.arguments);
			});
		}
		if (Array.isArray(event.content)) return commandsOfBlocks(event.content);
	}
	return [];
}

/** Shell commands registered in a CLI's JSON log, in order. Never throws. */
export function commandsOfLog(log: string): string[] {
	const commands: string[] = [];
	for (const line of log.split("\n")) {
		if (!line.startsWith("{")) continue;
		try {
			commands.push(...commandsOfEvent(JSON.parse(line)));
		} catch {
			// A line that is not JSON is not a registered command.
		}
	}
	return commands;
}

/** The last things an agent did, read from its log. */
export function runActivity(log: string, max = 40): string[] {
	const lines: string[] = [];
	for (const line of log.split("\n")) {
		if (!line.startsWith("{")) continue;
		for (const entry of activityOfLine(line)) lines.push(entry);
		if (lines.length > max * 4) lines.splice(0, lines.length - max);
	}
	return lines.slice(-max);
}
