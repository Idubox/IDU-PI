/**
 * PODA terminal — what the user types.
 *
 * `@agent text` sends to that agent and keeps it for the next messages. `/name`
 * is a command of the terminal. Anything else goes to the agent already chosen.
 * Nothing is added to the text: the agent receives what was written.
 */

export type PodaChatInput =
	| { readonly kind: "empty" }
	| { readonly kind: "command"; readonly name: string; readonly args: string }
	| { readonly kind: "message"; readonly agent: string | null; readonly text: string };

export function parsePodaChatInput(raw: string): PodaChatInput {
	const text = raw.trim();
	if (!text) return { kind: "empty" };
	if (text.startsWith("/")) {
		const [, name = "", args = ""] = /^\/(\S*)\s*([\s\S]*)$/.exec(text) ?? [];
		return { kind: "command", name: name.toLowerCase(), args: args.trim() };
	}
	const mention = /^@(\S+)\s*([\s\S]*)$/.exec(text);
	return mention ? { kind: "message", agent: mention[1]!, text: mention[2]!.trim() } : { kind: "message", agent: null, text };
}

export interface PodaEditor {
	readonly text: string;
	/** Position among the characters, not among the bytes. */
	readonly cursor: number;
}

/** Selected characters of the editor: indices among characters (Array.from), not boundaries of bytes. */
export interface PodaEditorRange {
	readonly anchor: number;
	readonly focus: number;
}

export interface PodaEditedInput extends PodaEditor {
	/** Present only while there is a selection; absent means no selection. */
	readonly selection?: PodaEditorRange;
}

export const EMPTY_PODA_EDITOR: PodaEditor = { text: "", cursor: 0 };

/** Pasted text arrives as one piece: a line break in it is a space, so a paste never sends the message. */
export function podaTypedText(input: string | undefined, key: { readonly ctrl?: boolean; readonly meta?: boolean; readonly name?: string }): string {
	if (!input || key.ctrl || key.meta) return "";
	if (key.name && ["return", "enter", "tab", "escape", "backspace", "delete"].includes(key.name)) return "";
	return input.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

export function editPodaInput(editor: PodaEditor, key: { readonly ctrl?: boolean; readonly meta?: boolean; readonly shift?: boolean; readonly name?: string }, typed: string, selection?: PodaEditorRange | null): PodaEditedInput {
	const chars = Array.from(editor.text);
	const length = chars.length;
	const clamp = (value: number): number => Math.max(0, Math.min(Number.isFinite(value) ? Math.trunc(value) : 0, length));
	const at = clamp(editor.cursor);
	const active = selection === undefined ? ((editor as PodaEditedInput).selection ?? null) : selection;
	const anchorIn = active ? clamp(active.anchor) : 0;
	const focusIn = active ? clamp(active.focus) : 0;
	const selected = active !== null && anchorIn !== focusIn;
	const start = selected ? Math.min(anchorIn, focusIn) : 0;
	const end = selected ? Math.max(anchorIn, focusIn) : 0;
	const make = (next: readonly string[], cursor: number): PodaEditor => ({ text: next.join(""), cursor });
	const withRange = (next: PodaEditor, range: PodaEditorRange | null): PodaEditedInput => (range && range.anchor !== range.focus ? { ...next, selection: range } : next);
	const removeSelection = (): PodaEditedInput => make([...chars.slice(0, start), ...chars.slice(end)], start);
	const insert = (added: readonly string[]): PodaEditedInput => {
		const from = selected ? start : at;
		const to = selected ? end : at;
		return make([...chars.slice(0, from), ...added, ...chars.slice(to)], from + added.length);
	};
	if (key.ctrl) {
		if (key.name === "a") return length === 0 ? { ...editor, cursor: 0 } : withRange({ text: editor.text, cursor: length }, { anchor: 0, focus: length });
		if (key.name === "backspace" || key.name === "w") {
			if (selected) return removeSelection();
			let from = at;
			while (from > 0 && chars[from - 1] === " ") from--;
			while (from > 0 && chars[from - 1] !== " ") from--;
			return make([...chars.slice(0, from), ...chars.slice(at)], from);
		}
		if (key.name === "u") return selected ? removeSelection() : make(chars.slice(at), 0);
		if (key.name === "k") return selected ? removeSelection() : make(chars.slice(0, at), at);
		if (key.name === "e") return { text: editor.text, cursor: length };
		return selected ? withRange({ text: editor.text, cursor: at }, { anchor: anchorIn, focus: focusIn }) : editor;
	}
	const shift = key.shift === true;
	const anchor = selected ? anchorIn : at;
	const focus = selected ? focusIn : at;
	const extend = (nextFocus: number): PodaEditedInput => {
		const moved = clamp(nextFocus);
		if (moved === anchor) return { text: editor.text, cursor: moved };
		return withRange({ text: editor.text, cursor: moved }, { anchor, focus: moved });
	};
	const moveOnly = (cursor: number): PodaEditedInput => ({ text: editor.text, cursor: clamp(cursor) });
	switch (key.name) {
		case "left":
			return shift ? extend(focus - 1) : selected ? moveOnly(start) : moveOnly(at - 1);
		case "right":
			return shift ? extend(focus + 1) : selected ? moveOnly(end) : moveOnly(at + 1);
		case "home":
			return shift ? extend(0) : moveOnly(0);
		case "end":
			return shift ? extend(length) : moveOnly(length);
		case "backspace":
			return selected ? removeSelection() : at === 0 ? editor : make([...chars.slice(0, at - 1), ...chars.slice(at)], at - 1);
		case "delete":
			return selected ? removeSelection() : at >= length ? editor : make([...chars.slice(0, at), ...chars.slice(at + 1)], at);
	}
	if (!typed) return selected ? withRange({ text: editor.text, cursor: at }, { anchor: anchorIn, focus: focusIn }) : editor;
	return insert(Array.from(typed));
}
