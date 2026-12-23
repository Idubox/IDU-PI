// Rebuilds the code of an attempt from the edits written in its stream, and proves it against what is still on disk.
import { readFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { baseBytes, bytesOf, changedPaths } from "./code-copy.mjs";

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export function readStream(path) {
	const events = [];
	for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const event = JSON.parse(line);
			if (isRecord(event)) events.push(event);
		} catch {
			// a line that is not JSON says nothing
		}
	}
	return events;
}

export function resultText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : "")).join("\n");
}

/** A path of a tool call, relative to the workspace and with `/`; null when it is outside. */
export function insidePath(workspace, path) {
	if (typeof path !== "string" || !path.trim()) return null;
	const rel = isAbsolute(path) ? relative(workspace, path) : path;
	const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
	return clean.startsWith("..") || isAbsolute(clean) ? null : clean;
}

export const isIduDo = (name) => /idu[-_]do$/i.test(String(name));

/** The edits that the tools accepted, in order. */
export function editsOf(events, workspace) {
	const results = new Map();
	for (const event of events) {
		if (event.type !== "user" || !Array.isArray(event.message?.content)) continue;
		for (const block of event.message.content) if (block?.type === "tool_result") results.set(block.tool_use_id, block);
	}
	const seen = new Set();
	const edits = [];
	for (const event of events) {
		if (event.type !== "assistant" || !Array.isArray(event.message?.content)) continue;
		for (const block of event.message.content) {
			if (block?.type !== "tool_use" || seen.has(block.id)) continue;
			seen.add(block.id);
			const done = results.get(block.id);
			if (!done || done.is_error === true) continue;
			const input = isRecord(block.input) ? block.input : {};
			if (isIduDo(block.name)) {
				if (input.action === "edit" && isRecord(input.edit)) {
					const { file, old, new: text } = input.edit;
					edits.push({ kind: old === "" ? "write" : "replace", path: insidePath(workspace, file), old, text, all: false });
				} else if (input.action === "undo") edits.push({ kind: "undo" });
			} else if (block.name === "Write") edits.push({ kind: "write", path: insidePath(workspace, input.file_path), text: input.content });
			else if (block.name === "Edit" || block.name === "MultiEdit") {
				for (const one of Array.isArray(input.edits) ? input.edits : [input]) {
					edits.push({ kind: one.old_string === "" ? "write" : "replace", path: insidePath(workspace, input.file_path), old: one.old_string, text: one.new_string, all: one.replace_all === true, claude: true });
				}
			}
		}
	}
	return edits;
}

/** Exact replacement as the tools do it: the line ending and the BOM of the file are kept. */
function replaceIn(data, { old, text, all, claude }, trimmed) {
	const body = data.toString("utf8");
	const eol = (body.match(/\r\n/g)?.length ?? 0) >= Math.max(1, body.match(/(?<!\r)\n/g)?.length ?? 0) ? "\r\n" : "\n";
	let from = String(old).replace(/\r\n|\n/g, eol);
	let to = String(text).replace(/\r\n|\n/g, eol);
	// Two habits of Claude's Edit: no spaces at the end of a line, and a deleted text takes its line break with it.
	if (trimmed) to = to.replace(/[ \t]+(?=\r?\n|$)/g, "");
	if (claude && to === "" && !from.endsWith("\n") && body.includes(from + eol)) from += eol;
	const parts = body.split(from);
	if (parts.length < 2) throw new Error("no se encontró el texto que la edición reemplazó");
	if (parts.length > 2 && !all) throw new Error("el texto de la edición aparece más de una vez");
	return Buffer.from(parts.join(to), "utf8");
}

/** Applies the edits of one attempt over `start` (path to bytes) and returns the new state. `start` is not changed. */
export function applyEdits(edits, start, base, trimLines = false) {
	const files = new Map(start);
	const history = [];
	const current = (path) => (files.has(path) ? files.get(path) : base(path));
	for (const edit of edits) {
		if (edit.kind === "undo") {
			const last = history.pop();
			if (!last) throw new Error("hay un undo sin edición previa");
			files.set(last.path, last.before);
			continue;
		}
		if (!edit.path) throw new Error("hay una edición fuera del proyecto");
		const before = current(edit.path);
		if (edit.kind === "replace" && before === null) throw new Error(`${edit.path} no existía al editarlo`);
		let after;
		try {
			after = edit.kind === "write" ? Buffer.from(String(edit.text), "utf8") : replaceIn(before, edit, trimLines && edit.claude === true && !/\.mdx?$/i.test(edit.path));
		} catch (err) {
			throw new Error(`${edit.path}: ${err.message}`);
		}
		history.push({ path: edit.path, before });
		files.set(edit.path, after);
	}
	return files;
}

const sameBytes = (a, b) => (a === null || b === null ? a === b : a.equals(b));
const withLf = (data) => (data === null ? null : Buffer.from(data.toString("utf8").replace(/\r\n/g, "\n"), "utf8"));

const SHELL_WRITES = /\bsed\s+(-\w+\s+)*-i|\bperl\s+-\w*i|\bgit\s+(checkout|restore|reset|stash|apply|clean|mv|rm|revert)\b|writeFile|\b(Set|Add|Clear)-Content\b|\bOut-File\b|\b(Remove|Move|Copy|Rename)-Item\b|(^|[;&|(]\s*)(mv|cp|rm|del|move|copy|tee|patch)\b|--write\b|--fix\b|(?<![=<>\-\d&])>{1,2}\s*(?![&=>]|\/dev\/null|\$null|NUL\b)/i;

/** Something other than the recorded edits that may have written in the project: a console command or an agent. */
function otherWriter(events) {
	for (const event of events) {
		if (event.type !== "assistant" || !Array.isArray(event.message?.content)) continue;
		for (const block of event.message.content) {
			if (block?.type !== "tool_use") continue;
			const input = isRecord(block.input) ? block.input : {};
			if (typeof input.command === "string" && SHELL_WRITES.test(input.command)) return `la orden «${input.command.replace(/\s+/g, " ").slice(0, 120)}»`;
			if (isIduDo(block.name) && typeof input.need === "string" && !/^(audit|explore|consult)/i.test(String(input.agent ?? "")) && input.agent) return `el agente ${input.agent}`;
			if (block.name === "Agent" || block.name === "Task") return "un subagente";
		}
	}
	return null;
}

/**
 * The code of attempt 1 when attempt 2 worked over it. It is only proved when replaying BOTH attempts from the base gives,
 * byte by byte, the workspace that is still there. A change of attempt 1 made outside the recorded edits would show there,
 * unless attempt 2 undid it by the same means: so attempt 2 must have no other writer.
 */
export function rebuildFirstAttempt(where) {
	const writer = otherWriter(readStream(join(where.registro, "intento-2", "stream.jsonl")));
	if (writer) return { ok: false, reason: `en el reintento pudo escribir ${writer}, y eso no queda registrado como edición` };
	const plain = replayBoth(where, false);
	if (plain.ok) return plain;
	const trimmed = replayBoth(where, true);
	return trimmed.ok ? trimmed : plain;
}

function replayBoth({ workspace, taskDir, registro }, trimLines) {
	const base = (path) => baseBytes(workspace, taskDir, path);
	try {
		const first = applyEdits(editsOf(readStream(join(registro, "stream.jsonl")), workspace), new Map(), base, trimLines);
		const last = applyEdits(editsOf(readStream(join(registro, "intento-2", "stream.jsonl")), workspace), first, base, trimLines);
		const different = [];
		const onlyLineEnds = [];
		for (const path of new Set([...changedPaths(workspace), ...last.keys()])) {
			const real = bytesOf(workspace, path);
			const replayed = last.has(path) ? last.get(path) : base(path);
			if (sameBytes(real, replayed)) continue;
			(sameBytes(withLf(real), withLf(replayed)) ? onlyLineEnds : different).push(path);
		}
		if (different.length > 0) return { ok: false, reason: `al repetir las ediciones, el resultado final no coincide en: ${different.join(", ")}` };
		if (onlyLineEnds.length > 0) return { ok: false, reason: `al repetir las ediciones, el resultado final solo se distingue en los saltos de línea de: ${onlyLineEnds.join(", ")}` };
		const files = new Map([...first].filter(([path, data]) => !sameBytes(data, base(path))));
		return { ok: true, files };
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}
