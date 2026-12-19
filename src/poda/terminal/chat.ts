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

export const EMPTY_PODA_EDITOR: PodaEditor = { text: "", cursor: 0 };

/** Pasted text arrives as one piece: a line break in it is a space, so a paste never sends the message. */
export function podaTypedText(input: string | undefined, key: { readonly ctrl?: boolean; readonly meta?: boolean; readonly name?: string }): string {
	if (!input || key.ctrl || key.meta) return "";
	if (key.name && ["return", "enter", "tab", "escape", "backspace", "delete"].includes(key.name)) return "";
	return input.replace(/\r\n|[\r\n\t]/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

export function editPodaInput(editor: PodaEditor, key: { readonly ctrl?: boolean; readonly name?: string }, typed: string): PodaEditor {
	const chars = Array.from(editor.text);
	const at = Math.max(0, Math.min(editor.cursor, chars.length));
	const make = (next: readonly string[], cursor: number): PodaEditor => ({ text: next.join(""), cursor });
	if (key.ctrl) {
		if (key.name === "u") return make(chars.slice(at), 0);
		if (key.name === "k") return make(chars.slice(0, at), at);
		if (key.name === "a") return { ...editor, cursor: 0 };
		if (key.name === "e") return { ...editor, cursor: chars.length };
		if (key.name === "w") {
			let start = at;
			while (start > 0 && chars[start - 1] === " ") start--;
			while (start > 0 && chars[start - 1] !== " ") start--;
			return make([...chars.slice(0, start), ...chars.slice(at)], start);
		}
		return editor;
	}
	switch (key.name) {
		case "left":
			return { ...editor, cursor: Math.max(0, at - 1) };
		case "right":
			return { ...editor, cursor: Math.min(chars.length, at + 1) };
		case "home":
			return { ...editor, cursor: 0 };
		case "end":
			return { ...editor, cursor: chars.length };
		case "backspace":
			return at === 0 ? editor : make([...chars.slice(0, at - 1), ...chars.slice(at)], at - 1);
		case "delete":
			return at >= chars.length ? editor : make([...chars.slice(0, at), ...chars.slice(at + 1)], at);
	}
	if (!typed) return editor;
	const added = Array.from(typed);
	return make([...chars.slice(0, at), ...added, ...chars.slice(at)], at + added.length);
}
