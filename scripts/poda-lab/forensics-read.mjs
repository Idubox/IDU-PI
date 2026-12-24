// Reads one stream of an attempt into requests and tool calls: what entered the context, how big, and what was already there.
// Pure and deterministic. Tokens come only from the CLI; sizes are characters of the recorded results.
import { insidePath, isIduDo } from "./replay.mjs";

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export const CATEGORIES = ["lectura", "búsqueda", "edición", "prueba", "agente", "consola", "otros"];

function shellCategory(command) {
	if (/node\s+--test|npm\s+(run\s+)?(test|build|check|lint)|\btsc\b/.test(command)) return "prueba";
	if (/(^|[;&|(]\s*)(cat|head|tail|sed\s+-n|type|nl|Get-Content|gc)\b/i.test(command)) return "lectura";
	if (/\b(grep|rg|ls|find|dir|wc|Get-ChildItem|Select-String|git\s+(status|log|show|diff|grep))\b/i.test(command)) return "búsqueda";
	return "consola";
}

/** What a tool call was for, the file it names and a short label. */
export function describeCall(name, rawInput, workspace) {
	const input = isRecord(rawInput) ? rawInput : {};
	const inside = (path) => insidePath(workspace, path) ?? (typeof path === "string" ? path : null);
	if (isIduDo(name)) {
		if (typeof input.look === "string") {
			const file = inside(input.look.replace(/\?.*$/s, "").replace(/:\d+(-\d+)?$/, ""));
			const folder = !/\.[A-Za-z0-9]+$/.test(file ?? "");
			return { tool: "look", category: input.look.includes("?") || folder ? "búsqueda" : "lectura", file: folder ? null : file, label: `look ${input.look}`, reads: !folder };
		}
		if (input.action === "edit") return { tool: "edit", category: "edición", file: inside(input.edit?.file), label: `edit ${input.edit?.file ?? "?"}` };
		if (input.action === "undo") return { tool: "undo", category: "edición", file: null, label: "undo" };
		if (input.action === "test") return { tool: "test", category: "prueba", file: null, label: `test ${input.run ?? ""}`.trim() };
		if (typeof input.need === "string" || ["start", "list", "check", "wait", "stop"].includes(input.action)) {
			const what = input.action ?? "need";
			return { tool: what, category: "agente", file: null, label: `${what} ${input.agent ?? input.run ?? ""}`.trim() };
		}
		return { tool: "idu_do", category: "otros", file: null, label: input.armario ? "armario" : `idu_do ${input.action ?? "listado"}` };
	}
	if (name === "Read") {
		const range = input.offset || input.limit ? `:${input.offset ?? 1}+${input.limit ?? ""}` : "";
		return { tool: name, category: "lectura", file: inside(input.file_path), label: `Read ${inside(input.file_path)}${range}`, reads: true };
	}
	if (name === "Grep" || name === "Glob" || name === "LS") return { tool: name, category: "búsqueda", file: null, label: `${name} ${input.pattern ?? input.path ?? ""}` };
	if (name === "Edit" || name === "MultiEdit" || name === "Write") return { tool: name, category: "edición", file: inside(input.file_path), label: `${name} ${inside(input.file_path)}` };
	if (name === "Agent" || name === "Task") return { tool: name, category: "agente", file: null, label: name };
	if (typeof input.command === "string") {
		const mentioned = [...new Set(input.command.match(/[\w./\\-]+\.(?:[cm]?[jt]s|json|md|patch)\b/g) ?? [])].map(inside);
		return { tool: name, category: shellCategory(input.command), file: null, mentioned, label: `${name} ${input.command}` };
	}
	return { tool: String(name), category: "otros", file: null, label: String(name) };
}

/** The numbered lines a reading tool delivered, and the characters that are not lines of the file (headers, index, notices). */
export function linesOf(tool, text) {
	const lines = [];
	if (tool === "Read") {
		for (const raw of text.split("\n")) {
			const match = /^\s*(\d+)(?:→|\t)(.*)$/.exec(raw);
			if (match) lines.push({ n: Number(match[1]), text: match[2].replace(/\r$/, ""), chars: raw.length + 1 });
		}
	} else if (tool === "look") {
		const all = text.split("\n");
		const header = all[0] ?? "";
		const numbered = /large file|matches|:\d+/.test(header) || /\?.* · /.test(header);
		let inIndex = false;
		for (let at = 1; at < all.length; at++) {
			const raw = all[at];
			if (numbered && raw.startsWith("Top-level declarations:")) inIndex = true;
			if (inIndex || (at === 1 && raw.trim() === "")) continue;
			if (!numbered) lines.push({ n: at - 1, text: raw.replace(/\r$/, ""), chars: raw.length + 1 });
			else {
				const match = /^(\d+): ?(.*)$/.exec(raw);
				if (match) lines.push({ n: Number(match[1]), text: match[2].replace(/\r$/, ""), chars: raw.length + 1 });
			}
		}
	}
	const inLines = lines.reduce((sum, line) => sum + line.chars, 0);
	return { lines, extraChars: Math.max(0, text.length - inLines) };
}

/** What the conversation already holds. One per run: a retry resumes the session, so it keeps what attempt 1 read. */
export class Memory {
	versions = new Map();
	exact = new Map();
	seenAt = new Map();
	anywhere = new Set();
	asked = new Map();

	version(file) {
		return this.versions.get(file) ?? 0;
	}

	edited(file, written) {
		const version = this.version(file);
		const seen = this.seenAt.get(file) ?? this.seenAt.set(file, new Map()).get(file);
		for (const line of written) if (!seen.has(line)) seen.set(line, version);
		this.versions.set(file, version + 1);
	}

	/** Splits the delivered lines in new, repeated with the file unchanged, and repeated after a change of the file. */
	read(file, lines) {
		const version = this.version(file);
		const exact = this.exact.get(file) ?? this.exact.set(file, new Set()).get(file);
		const seen = this.seenAt.get(file) ?? this.seenAt.set(file, new Map()).get(file);
		let unchanged = 0;
		let afterChange = 0;
		for (const line of lines) {
			const key = `${version}|${line.n}|${line.text}`;
			if (exact.has(key)) unchanged += line.chars;
			else if (line.text.trim() && (seen.get(line.text) ?? version) < version) afterChange += line.chars;
		}
		for (const line of lines) {
			exact.add(`${version}|${line.n}|${line.text}`);
			if (!seen.has(line.text)) seen.set(line.text, version);
		}
		return { unchanged, afterChange };
	}

	/** The same measure for any tool of either arm: characters of long lines that some earlier result already had. */
	content(text) {
		const lines = text.split("\n").map((raw) => raw.replace(/^\s*\d+(?::|→|\t)\s?/, "").trim()).filter((line) => line.length >= 12);
		const repeated = lines.filter((line) => this.anywhere.has(line)).reduce((sum, line) => sum + line.length + 1, 0);
		for (const line of lines) this.anywhere.add(line);
		return repeated;
	}

	/** Whether the same question was asked before with the file in the same state. */
	sameCall(call) {
		const state = `${call.label}|${call.file ? this.version(call.file) : [...this.versions.values()].reduce((sum, value) => sum + value, 0)}`;
		const before = this.asked.has(state);
		this.asked.set(state, true);
		return before;
	}
}
