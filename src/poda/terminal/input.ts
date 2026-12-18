/**
 * PODA terminal — what the terminal sends, read in order: keys, pastes and mouse events.
 *
 * With mouse reporting on (SGR mode), a click, a drag or the wheel arrives as `ESC [ < button ; column ; row M|m`. Those are taken out
 * here, in the order in which they arrived, except inside a bracketed paste: what is pasted is text, even when it looks like a click.
 */

export interface PodaMouseEvent {
	/** 0-based. */
	readonly row: number;
	readonly col: number;
	readonly kind: "press" | "drag" | "release" | "wheel-up" | "wheel-down" | "move";
	/** 0 left, 1 middle, 2 right. */
	readonly button: number;
	readonly shift: boolean;
}

export type PodaInputItem = { readonly kind: "text"; readonly text: string } | { readonly kind: "mouse"; readonly event: PodaMouseEvent };

/** Mouse reporting: clicks, drags with a button held, and SGR coordinates. */
export const MOUSE_ON = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
export const MOUSE_OFF = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const SGR = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
/** What can still become a mouse report or a paste mark when more arrives. */
const PREFIX = /\x1b(?:\[(?:<[\d;]*|2(?:0(?:[01])?)?)?)?$/;

export function decodeMouse(code: number, col: number, row: number, final: "M" | "m"): PodaMouseEvent {
	const base = { row: row - 1, col: col - 1, button: code & 3, shift: (code & 4) !== 0 };
	if (code & 64) return { ...base, kind: (code & 1) === 0 ? "wheel-up" : "wheel-down" };
	if (final === "m") return { ...base, kind: "release" };
	if (code & 32) return { ...base, kind: (code & 3) === 3 ? "move" : "drag" };
	return { ...base, kind: "press" };
}

export class PodaInputSplitter {
	private pending = "";
	private inPaste = false;

	/** The items of a chunk, in order of arrival. A piece that may be the start of a report is held for the next chunk. */
	public push(chunk: string): readonly PodaInputItem[] {
		const data = this.pending + chunk;
		this.pending = "";
		const items: PodaInputItem[] = [];
		let text = "";
		const flushText = (): void => {
			if (text) items.push({ kind: "text", text });
			text = "";
		};
		let at = 0;
		while (at < data.length) {
			const rest = data.slice(at);
			if (rest.startsWith(PASTE_START)) {
				this.inPaste = true;
				text += PASTE_START;
				at += PASTE_START.length;
				continue;
			}
			if (rest.startsWith(PASTE_END)) {
				this.inPaste = false;
				text += PASTE_END;
				at += PASTE_END.length;
				continue;
			}
			if (!this.inPaste) {
				const match = SGR.exec(rest);
				if (match) {
					flushText();
					items.push({ kind: "mouse", event: decodeMouse(Number(match[1]), Number(match[2]), Number(match[3]), match[4] as "M" | "m") });
					at += match[0].length;
					continue;
				}
			}
			if (data[at] === "\x1b") {
				const partial = PREFIX.exec(rest);
				if (partial && partial.index === 0 && partial[0].length === rest.length && rest.length < 32) {
					this.pending = rest;
					break;
				}
			}
			text += data[at];
			at += 1;
		}
		flushText();
		return items;
	}

	/** What was held, when nothing more came: a lone Escape is a key; half a mouse report is dropped, never typed. */
	public flush(): string {
		const rest = this.pending;
		this.pending = "";
		// Inside a paste everything is text, a half report too.
		return rest.startsWith("\x1b[<") && !this.inPaste ? "" : rest;
	}

	public get holding(): boolean {
		return this.pending.length > 0;
	}

	public get pasting(): boolean {
		return this.inPaste;
	}
}
