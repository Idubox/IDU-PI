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
	const action = typeof input.action === "string" && input.action.trim() ? input.action.trim() : null;
	const run = typeof input.run === "string" && input.run.trim() ? input.run.trim() : null;
	const agent = typeof input.agent === "string" && input.agent.trim() ? input.agent.trim() : null;
	const need = typeof input.need === "string" && input.need.trim() ? input.need.trim() : null;
	if (typeof input.look === "string" && input.look.trim()) return oneLine(`look ${input.look.trim()}`);
	if (action) {
		if (action === "edit" && isRecord(input.edit) && typeof input.edit.file === "string") return oneLine(`edit ${input.edit.file}`);
		if (action === "test" && run) return oneLine(`test ${run}`);
		if (action === "undo") return "undo";
		if (run) return oneLine(`${action} ${run}`);
		if (action === "list") return "list";
		if (agent) return oneLine(`${action} ${need ? `${agent}: ${need}` : agent}`);
		if (need) return oneLine(`${action} ${need}`);
	}
	const withAction = (value: string): string => oneLine(action && value ? `${action} ${value}` : value);
	const describeArray = (items: unknown[]): string =>
		items
			.flatMap((item) => {
				if (typeof item === "string") return item.trim() ? [item] : [];
				if (typeof item === "number" || typeof item === "boolean") return [String(item)];
				const described = describeToolInput(item);
				return described ? [described] : [];
			})
			.join(" ");
	for (const key of ["command", "cmd", "file_path", "filePath", "file", "path", "files", "pattern", "query", "url", "agent", "need", "server", "resources", "skills", "skill", "description", "prompt"]) {
		const value = input[key];
		if (typeof value === "string" && value.trim()) {
			// idu_do says who and what: both are worth a line.
			if (key === "agent" && need) return withAction(`${value.trim()}: ${need}`);
			return withAction(value);
		}
		if (Array.isArray(value) && value.length > 0) {
			const parts = describeArray(value);
			if (parts) return withAction(parts);
		}
	}
	const first = Object.entries(input).find(([key, value]) => key !== "action" && typeof value === "string" && value.trim());
	const firstValue = first && typeof first[1] === "string" ? first[1] : null;
	if (firstValue) return withAction(firstValue);
	const firstArray = Object.entries(input).find(([key, value]) => key !== "action" && Array.isArray(value) && value.length > 0);
	if (firstArray) {
		const parts = describeArray(firstArray[1] as unknown[]);
		if (parts) return withAction(parts);
	}
	return action ? oneLine(action) : "";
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

/** A visible text block worth showing as progress: not empty, not JSON, not a code fence. */
function publicProgressText(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed || trimmed.startsWith("```") || trimmed.startsWith("~~~")) return null;
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			JSON.parse(trimmed);
			return null;
		} catch {
			// Not JSON: prose that happens to start with a bracket.
		}
	}
	return oneLine(trimmed) || null;
}

/** A to-do list that the agent keeps of its own accord: real count and current item, never a percentage. */
function todoProgress(items: unknown): string | null {
	if (!Array.isArray(items) || items.length === 0) return null;
	let completed = 0;
	let current: string | null = null;
	let pending: string | null = null;
	for (const item of items) {
		if (!isRecord(item)) {
			if (typeof item === "string" && item.trim() && !pending) pending = item.trim();
			continue;
		}
		const label =
			typeof item.content === "string" && item.content.trim()
				? item.content.trim()
				: typeof item.text === "string" && item.text.trim()
					? item.text.trim()
					: typeof item.step === "string" && item.step.trim()
						? item.step.trim()
						: typeof item.title === "string" && item.title.trim()
							? item.title.trim()
							: typeof item.activeForm === "string" && item.activeForm.trim()
								? item.activeForm.trim()
								: null;
		const status = typeof item.status === "string" ? item.status.toLowerCase() : "";
		const done = item.completed === true || status === "completed" || status === "done";
		if (done) {
			completed += 1;
			continue;
		}
		const active = item.in_progress === true || status === "in_progress" || status === "in-progress" || status === "active";
		if (active && !current && label) current = label;
		if (!active && !pending && label) pending = label;
	}
	const count = `plan ${completed}/${items.length}`;
	const text = current ?? pending;
	return oneLine(text ? `${count}: ${text}` : count);
}

function isTodoTool(name: string): boolean {
	return /^todo_?write$/i.test(name.replace(/^mcp__.+?__/, ""));
}

function blocksProgress(blocks: unknown[]): string[] {
	const lines: string[] = [];
	for (const block of blocks) {
		if (!isRecord(block)) continue;
		if (block.type === "text" && typeof block.text === "string") {
			const text = publicProgressText(block.text);
			if (text) lines.push(text);
		} else if ((block.type === "tool_use" || block.type === "toolCall") && typeof block.name === "string" && isTodoTool(block.name)) {
			const input = parsedValue(block.input ?? block.arguments);
			const todo = isRecord(input) ? todoProgress(input.todos ?? input.items) : null;
			if (todo) lines.push(todo);
		}
	}
	return lines;
}

/** Progress is read only for assistant messages; some CLIs omit the role. */
const progressRoleAllowed = (role: unknown): boolean => role === undefined || role === "assistant";

function readProgress(event: unknown): string[] {
	if (!isRecord(event)) return [];
	// Command Code: {"type":"event","event":{"type":"message_end","content":[...]}}
	if (event.type === "event" && isRecord(event.event) && event.event.type === "message_end" && progressRoleAllowed(event.event.role) && Array.isArray(event.event.content)) return blocksProgress(event.event.content);
	// Claude Code: {"type":"assistant","message":{"content":[...]}}
	if (event.type === "assistant" && isRecord(event.message) && progressRoleAllowed(event.message.role) && Array.isArray(event.message.content)) return blocksProgress(event.message.content);
	// Pi: whole assistant message, never its deltas.
	if (event.type === "message_end" && isRecord(event.message) && event.message.role === "assistant" && Array.isArray(event.message.content)) return blocksProgress(event.message.content);
	// OpenCode: {"part":{"type":"text","text":"..."}} and {"type":"tool_use","part":{"tool":"todowrite","state":{"input":{...}}}}
	if (isRecord(event.part)) {
		const part = event.part;
		const lines: string[] = [];
		if (typeof part.tool === "string" && isTodoTool(part.tool) && isRecord(part.state)) {
			const input = parsedValue(part.state.input);
			const todo = isRecord(input) ? todoProgress(input.todos ?? input.items) : null;
			if (todo) lines.push(todo);
		}
		if (part.type === "text" && typeof part.text === "string") {
			const text = publicProgressText(part.text);
			if (text) lines.push(text);
		}
		return lines;
	}
	// Codex & mcode: {"type":"item.completed","item":{"type":"agent_message","text":"..."}} and todo_list items.
	if (isRecord(event.item)) {
		const item = event.item;
		const lines: string[] = [];
		if (event.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
			const text = publicProgressText(item.text);
			if (text) lines.push(text);
		}
		if (item.type === "todo_list") {
			const items = Array.isArray(item.items)
				? item.items
				: Array.isArray(item.todos)
					? item.todos
					: Array.isArray(item.plan)
						? item.plan
						: Array.isArray(item.todo_list)
							? item.todo_list
							: null;
			const todo = todoProgress(items);
			if (todo) lines.push(todo);
		}
		return lines;
	}
	// Kimi stream-json: {"role":"assistant","content":[...]}
	if (event.role === "assistant" && Array.isArray(event.content)) return blocksProgress(event.content);
	return [];
}

/**
 * The last public progress of an agent, read from its JSON stream: visible text or its own to-do list,
 * never its thoughts, signatures, tool results or raw JSON. One line, bounded, secrets hidden.
 */
export function runProgress(log: string): string | null {
	let last: string | null = null;
	for (const line of log.split(/\r?\n/)) {
		if (!line.startsWith("{")) continue;
		try {
			for (const entry of readProgress(JSON.parse(line))) last = entry;
		} catch {
			// A line that is not JSON is not progress.
		}
	}
	return last;
}
