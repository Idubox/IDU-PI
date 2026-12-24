/**
 * PODA terminal — drawing. Pure: a state and a size give the lines of the screen.
 *
 * Look kept from the decisions of the observer: very dark navy background, thin
 * violet borders, about 70 % for the work and 30 % for the side panel.
 */
import { formatContextLimit, resolveContextWindow } from "./model-catalog.js";
import { markdownRows, type PodaMarkSegment, type PodaMarkStyle } from "./markdown.js";
import { homedir } from "node:os";
import type { PodaAgentInfo } from "./agents.js";
import type { PodaEditor } from "./chat.js";
import { buildSplash, splashWidth, type Rgb } from "./duck.js";
import type { PodaChange, PodaProviderQuotaSummary, PodaRunInfo } from "./info.js";
import type { PodaCliInfo, PodaOrchestratorConfig } from "./orchestrator.js";
import { formatPodaNumber, type PodaMissionStatus, type PodaMissionView, type PodaPreparedMission, type PodaRecordedMission, type PodaTone } from "./model.js";
import { redactSecretsInText } from "../../security-scan.js";

export type PodaHomeTab = "real" | "prepared" | "rehearsal";

export type PodaScreen =
	| { readonly name: "chat" }
	| { readonly name: "home" }
	| { readonly name: "mission" }
	| { readonly name: "keys" }
	| { readonly name: "key-entry"; readonly length: number; readonly thenApprove: boolean }
	| { readonly name: "approve"; readonly mission: PodaPreparedMission; readonly reloadOff: boolean; readonly typed: string };

export interface PodaChatEntry {
	readonly kind: "user" | "agent" | "system" | "error" | "tool";
	readonly who: string;
	readonly text: string;
	readonly at: string;
	/** The turn of the orchestrator that produced this entry, when it belongs to one. */
	readonly turnId?: string;
	/** A message written to the orchestrator while it worked, and what became of it. */
	readonly held?: { readonly id: string; readonly state: PodaHeldState };
}

/** `sent`: the turn ended without it, and it went as the next message. `returned`: it was not sent. */
export type PodaHeldState = "pending" | "delivered" | "unconfirmed" | "sent" | "returned";

const HELD_TEXT: Readonly<Record<PodaHeldState, string>> = { pending: "◌ en espera: lo lee en su próximo paso, o al terminar", delivered: "✓ entregado", unconfirmed: "⚠ entrega sin confirmar: no se reenvía solo, ↑ lo recupera", sent: "✓ enviado al terminar el turno", returned: "✗ no enviado" };

export interface PodaPickerItem {
	readonly id: string;
	readonly label: string;
	readonly detail: string;
	readonly tone: "good" | "warn" | "dim" | "plain";
}

/** A list to choose from, drawn in place of the conversation. */
export interface PodaPicker {
	readonly kind:
		| "cli"
		| "model"
		| "effort"
		| "fleet"
		| "agent-model"
		| "agent-actions"
		| "agent-effort"
		| "agent-harness"
		| "agent-permissions"
		| "agent-role"
		| "fleet-list"
		| "fleet-actions"
		| "fleet-tier"
		| "runs"
		| "stop"
		| "changes"
		| "tests"
		| "sessions"
		| "updates"
		| "update";
	readonly title: string;
	readonly items: readonly PodaPickerItem[];
	readonly index: number;
	readonly query: string;
	readonly hint: string;
	readonly filterable: boolean;
}

/** The commands or agents that match what is being typed after `/` or `@`. */
export interface PodaMenu {
	readonly items: readonly { readonly value: string; readonly detail: string }[];
	readonly index: number;
}

/** A window over the conversation: the terminal of an agent that works, a diff, a list of branches. */
export interface PodaViewer {
	readonly title: string;
	readonly lines: readonly string[];
	/** Lines up from the end. */
	readonly scroll: number;
	/** The run that it follows, if it follows one. */
	readonly runId: string | null;
}

export interface PodaInspector {
	readonly visible: boolean;
	readonly fleetOpen: boolean;
	readonly changesOpen: boolean;
	/** Rows of the open list that are above the window. */
	readonly scroll: number;
}

/** A place on the screen, by row and column of what the pane shows: row counts from the first line of all of it. */
export interface PodaPoint {
	readonly row: number;
	readonly col: number;
}

export type PodaPaneName = "chat" | "viewer" | "side" | "editor";

/** Text chosen in a pane drawn by screen rows: the conversation, a viewer or the inspector. */
export interface PodaSpatialSelection {
	readonly pane: "chat" | "viewer" | "side";
	readonly anchor: PodaPoint;
	readonly focus: PodaPoint;
}

/** Text chosen in the editor: character indices, not screen cells. */
export interface PodaEditorSelection {
	readonly pane: "editor";
	readonly anchor: number;
	readonly focus: number;
}

/** Text chosen with the mouse or the keyboard, inside one pane only. */
export type PodaSelection = PodaSpatialSelection | PodaEditorSelection;

export type PodaHitAction =
	| { readonly kind: "fold"; readonly section: "fleet" | "changes" }
	| { readonly kind: "calls"; readonly key: string }
	| { readonly kind: "run"; readonly runId: string }
	| { readonly kind: "agent"; readonly slot: string }
	| { readonly kind: "change"; readonly path: string }
	| { readonly kind: "picker"; readonly id: string }
	| { readonly kind: "menu"; readonly value: string }
	| { readonly kind: "chip"; readonly chip: "cli" | "model" | "effort" | "agent" | "working" }
	| { readonly kind: "scroll_bottom" };

/** Something that a click does, and where it is. */
export interface PodaHit {
	readonly row: number;
	readonly col: number;
	readonly width: number;
	readonly action: PodaHitAction;
}

export interface PodaPaneRow {
	/** What the row shows, without colors. */
	readonly text: string;
	/** Columns at the start that belong to the frame of a message: the hour and who speaks. */
	readonly gutter: number;
	/** The row goes on the line above: the same paragraph, cut by the width. */
	readonly continues: boolean;
	/** Cut inside a word: copied with nothing between, leaving out this many columns of indent after the gutter. */
	readonly hard?: number;
}

/** One drawn cell of the editor: its columns on the pane and the character index behind it. */
export interface PodaEditorPaneCell {
	/** Column in the pane, prefix included. */
	readonly col: number;
	readonly width: number;
	/** Character index, or null for the cursor marker (not text). */
	readonly index: number | null;
	/** Cursor character index when this cell is the cursor marker. */
	readonly boundary?: number;
}

export interface PodaEditorPaneRow {
	readonly cells: readonly PodaEditorPaneCell[];
	/** Character index before the first character of this row. */
	readonly start: number;
	/** Character index after the last character of this row. */
	readonly end: number;
}

/** How the editor is drawn right now, so that a screen point becomes a character index. */
export interface PodaEditorPane {
	readonly rows: readonly PodaEditorPaneRow[];
	readonly length: number;
	readonly cursor: number;
	/** No text: only the cursor (and maybe a grey suggestion) is shown. */
	readonly empty: boolean;
}

/** A window of the screen: where it is, and all the rows that it can show. */
export interface PodaPane {
	readonly name: PodaPaneName;
	readonly top: number;
	readonly left: number;
	readonly width: number;
	readonly height: number;
	/** Index of the first row that is visible. */
	readonly first: number;
	readonly rows: readonly PodaPaneRow[];
	/** Editor only: exact map from screen columns to character indices. */
	readonly editor?: PodaEditorPane;
}

/** What a frame drew, so that the mouse knows what it touched. Filled by `renderPodaTerminal`. */
export interface PodaLayout {
	hits: PodaHit[];
	panes: PodaPane[];
}

export const newPodaLayout = (): PodaLayout => ({ hits: [], panes: [] });

/** One short fixed row while something works: the orchestrator's last step or the most recent agent at work. */
export interface PodaProgress {
	readonly kind: "orchestrator" | "agent";
	readonly slot: string;
	readonly startedAt: number;
	/** Agent only: its last action, from the same log reading the signs use. */
	readonly action?: string | null;
	/** Agent only: when it last wrote, in milliseconds. */
	readonly lastActivityAt?: number | null;
	/** Agent only: its last public advance, and when that text last changed. */
	readonly advance?: string | null;
	readonly advanceAt?: number | null;
	/** Other agents working beside the one shown. */
	readonly more: number;
	/** Orchestrator only: its last progress line. */
	readonly text?: string | null;
}

export interface PodaChatState {
	readonly entries: readonly PodaChatEntry[];
	readonly selection: PodaSelection | null;
	/** One line about what this session has done so far. */
	readonly recap: string | null;
	/** What the user will probably write next: shown in grey in an empty editor, Tab takes it. */
	readonly suggestion: string | null;
	/** The summary and the suggestion are on. */
	readonly insights: boolean;
	/** A session that has not begun: the duck swims and PODA appears. */
	readonly fresh: boolean;
	readonly splashAt: number;
	readonly inspector: PodaInspector;
	readonly runs: readonly PodaRunInfo[];
	readonly changes: readonly PodaChange[];
	/** The last reading of the changes failed: what is shown may be old. */
	readonly changesStale: boolean;
	/** Active providers with live quota/balance shown in the right inspector. */
	readonly providerQuotas?: readonly PodaProviderQuotaSummary[];
	/** What the CLIs reported it cost, in dollars of the API. Not what the plan charged. */
	readonly cost: number;
	readonly viewer: PodaViewer | null;
	readonly editor: PodaEditor;
	/** Specialist that receives the next message instead of the orchestrator. */
	readonly agent: string | null;
	readonly agents: readonly PodaAgentInfo[];
	/** Specialists start with a clean capsule: no MCP server, skill or extension that was not asked for. */
	readonly clean: boolean;
	readonly orchestrator: PodaOrchestratorConfig;
	/** What is typed looks like a key: it is hidden and will not be sent. */
	readonly secretInput: boolean;
	readonly clis: readonly PodaCliInfo[];
	readonly picker: PodaPicker | null;
	readonly menu: PodaMenu | null;
	/** Context carried by the last request of the orchestrator. */
	readonly context: number | null;
	/** Context window reported by the CLI for this session's model, when it said. */
	readonly contextLimit?: number | null;
	/** Real model id that answered, for catalog lookup when the CLI did not report a window. */
	readonly contextModel?: string | null;
	/** Cache-read tokens in the last request of the orchestrator, when reported. */
	readonly cacheTokens?: number | null;
	readonly workspace: { readonly dir: string; readonly branch: string | null };
	readonly pending: { readonly slot: string; readonly startedAt: number; readonly bytes: number } | null;
	/** The fixed progress row while work lasts, if any. */
	readonly progress?: PodaProgress | null;
	/** Lines up from the end of the conversation; with `scrollBase`, from the end it had then (below 0: lines added since). */
	readonly scroll: number;
	/** How many lines the conversation had when the user left its end: what comes after does not move what they read. */
	readonly scrollBase?: number | null;
	/** Call groups of the conversation that are open. Closed by default. */
	readonly openCalls?: readonly string[];
}

export interface PodaTerminalState {
	readonly chat: PodaChatState;
	readonly screen: PodaScreen;
	readonly tab: PodaHomeTab;
	readonly selected: number;
	readonly recorded: readonly PodaRecordedMission[];
	readonly prepared: readonly PodaPreparedMission[];
	readonly keys: readonly { readonly provider: string; readonly label: string; readonly registeredAt: string | null }[];
	readonly view: PodaMissionView | null;
	/** The mission that runs now, shown or not. */
	readonly live: PodaMissionView | null;
	readonly technical: boolean;
	/** Lines up from the end of the conversation. */
	readonly scroll: number;
	readonly notice: string | null;
	readonly nowMs: number;
}

export const PODA_APPROVAL_WORD = "APROBAR";

const RESET = "\x1b[0m";
const BACKGROUND = "\x1b[48;2;9;11;28m";
const SELECTED = "\x1b[48;2;44;32;92m";
const USER_BG: Rgb = [42, 24, 46];
const ERROR_BG: Rgb = [52, 20, 30];
const ink = (r: number, g: number, b: number): string => `\x1b[38;2;${r};${g};${b}m`;
const COLORS = {
	plain: ink(214, 218, 240),
	dim: ink(122, 128, 166),
	border: ink(104, 82, 190),
	title: ink(190, 160, 255),
	good: ink(94, 234, 164),
	bad: ink(255, 110, 130),
	warn: ink(255, 200, 100),
	agent: ink(96, 214, 255),
	brain: ink(236, 130, 255),
} as const;
type Color = keyof typeof COLORS;

interface Span {
	readonly text: string;
	readonly color: Color;
	/** A color of its own, for the picture. */
	readonly rgb?: Rgb;
	readonly bg?: Rgb;
	readonly bold?: boolean;
	readonly italic?: boolean;
}
type Line = readonly Span[];

const span = (text: string, color: Color = "plain"): Span => ({ text, color });

/** Names and answers come from a model: nothing in them may control the terminal. */
export function cleanPodaText(value: string): string {
	// The selectors of presentation change the width of a character in some terminals and not in others.
	return value.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\t\r\n]+/g, " ").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\uFE0E\uFE0F]/gu, "");
}

function charWidth(char: string): number {
	if (/\p{Mn}/u.test(char)) return 0;
	const code = char.codePointAt(0)!;
	return /\p{Emoji_Presentation}/u.test(char) ||
		(code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe6f) || (code >= 0xff00 && code <= 0xff60) || code >= 0x20000
		? 2
		: 1;
}

export function podaTextWidth(value: string): number {
	let width = 0;
	for (const char of value) width += charWidth(char);
	return width;
}

/** Cuts in the middle, keeping both ends: two model names that share a provider differ at the end. */
function cutMiddle(value: string, width: number): string {
	if (podaTextWidth(value) <= width) return value;
	if (width < 8) return cut(value, width);
	const chars = Array.from(value);
	const tailWidth = Math.floor((width - 1) * 0.6);
	let tail = "";
	let used = 0;
	for (let index = chars.length - 1; index >= 0; index -= 1) {
		if (used + charWidth(chars[index]!) > tailWidth) break;
		tail = chars[index]! + tail;
		used += charWidth(chars[index]!);
	}
	const head = cut(value, width - used);
	return `${head}${tail}`;
}

/** Pads to a number of screen columns, not of string units: a wide character takes two. */
function padColumns(value: string, width: number): string {
	return value + " ".repeat(Math.max(0, width - podaTextWidth(value)));
}

function cut(value: string, width: number): string {
	if (podaTextWidth(value) <= width) return value;
	let out = "";
	let used = 0;
	for (const char of value) {
		if (used + charWidth(char) > width - 1) break;
		out += char;
		used += charWidth(char);
	}
	return width > 0 ? `${out}…` : "";
}

/** One line of exactly `width` columns, with its colors. */
function paint(line: Line, width: number, background = BACKGROUND): string {
	let left = width;
	let out = background;
	// Every color here is a plain foreground or background code, so one that is already set is not written again: the
	// duck's cells, one span each, used to repeat both codes per cell.
	let bg = background;
	let fg = "";
	let bold = false;
	let italic = false;
	for (const part of line) {
		if (left <= 0) break;
		const value = cut(cleanPodaText(part.text), left);
		const wantBg = part.bg ? `\x1b[48;2;${part.bg.join(";")}m` : background;
		const wantFg = part.rgb ? `\x1b[38;2;${part.rgb.join(";")}m` : COLORS[part.color];
		if (wantBg !== bg) out += bg = wantBg;
		if (wantFg !== fg) out += fg = wantFg;
		if ((part.bold === true) !== bold) out += (bold = part.bold === true) ? "\x1b[1m" : "\x1b[22m";
		if ((part.italic === true) !== italic) out += (italic = part.italic === true) ? "\x1b[3m" : "\x1b[23m";
		out += value;
		left -= podaTextWidth(value);
	}
	if (bg !== background) out += background;
	return `${out}${" ".repeat(Math.max(0, left))}${RESET}`;
}

const HIGHLIGHT: Rgb = [92, 70, 176];

/** The row as text, as the screen shows it. */
const plainLine = (line: Line): string => line.map((part) => cleanPodaText(part.text)).join("");

/** Paints the columns [from, to) of a row with the color of a selection. */
function highlight(line: Line, from: number, to: number, width: number): Line {
	if (to <= from) return line;
	const out: Span[] = [];
	let col = 0;
	for (const part of line) {
		let text = "";
		let inside: boolean | null = null;
		const flush = (): void => {
			if (text) out.push({ ...part, text, ...(inside ? { bg: HIGHLIGHT } : {}) });
			text = "";
		};
		for (const char of cleanPodaText(part.text)) {
			const now = col >= from && col < to;
			if (inside !== null && now !== inside) flush();
			inside = now;
			text += char;
			col += charWidth(char);
		}
		flush();
	}
	// A selection that goes past the end of the text paints the rest of the row too.
	const end = Math.min(to, width);
	if (end > col && from <= col) out.push({ text: " ".repeat(end - col), color: "plain", bg: HIGHLIGHT });
	return out;
}

const ordered = (selection: PodaSpatialSelection): readonly [PodaPoint, PodaPoint] => {
	const { anchor, focus } = selection;
	return anchor.row < focus.row || (anchor.row === focus.row && anchor.col <= focus.col) ? [anchor, focus] : [focus, anchor];
};

/** Columns of a row that a selection covers, or null. */
function selectedColumns(selection: PodaSpatialSelection, row: number): readonly [number, number] | null {
	const [start, end] = ordered(selection);
	if (row < start.row || row > end.row) return null;
	return [row === start.row ? start.col : 0, row === end.row ? end.col + 1 : Infinity];
}

/** The text that a selection covers. Across rows, the frame of a message is left out and a paragraph cut by the width is joined again. */
export function selectedText(pane: PodaPane, selection: PodaSelection): string {
	if (selection.pane === "editor") return "";
	const [start, end] = ordered(selection);
	const many = end.row > start.row;
	let out = "";
	for (let row = start.row; row <= end.row && row < pane.rows.length; row++) {
		const meta = pane.rows[row]!;
		let from = row === start.row ? start.col : 0;
		const to = row === end.row ? end.col + 1 : Infinity;
		if (many) from = Math.max(from, meta.gutter);
		// A row cut inside a word keeps its last spaces: they were in the text, not added by the cut.
		const next = row < end.row ? pane.rows[row + 1] : undefined;
		const keep = next?.continues === true && next.hard !== undefined;
		const piece = keep ? sliceColumns(meta.text, from, to) : sliceColumns(meta.text, from, to).replace(/\s+$/, "");
		if (row === start.row) out = piece;
		else if (meta.continues && meta.hard !== undefined) {
			const rest = sliceColumns(meta.text, Math.max(from, meta.gutter + meta.hard), to);
			out += keep ? rest : rest.replace(/\s+$/, "");
		}
		else if (meta.continues) out += ` ${piece.trimStart()}`;
		else out += `\n${piece}`;
	}
	return out.replace(/^\n+|\n+$/g, "");
}

/**
 * Turns two points of the editor pane into a character range. Wrapped rows, the window offset,
 * wide characters, the row prefix, the cursor marker and dragging backwards are all handled here.
 */
export function editorSelectionFromPoints(pane: PodaPane, anchor: PodaPoint, focus: PodaPoint): PodaEditorSelection | null {
	const geometry = pane.editor;
	if (!geometry || geometry.empty || geometry.length === 0 || geometry.rows.length === 0) return null;
	const clampRow = (row: number): number => Math.max(0, Math.min(geometry.rows.length - 1, Number.isFinite(row) ? Math.trunc(row) : 0));
	const clampCol = (col: number): number => Math.max(0, Number.isFinite(col) ? Math.trunc(col) : 0);
	const a = { row: clampRow(anchor.row), col: clampCol(anchor.col) };
	const b = { row: clampRow(focus.row), col: clampCol(focus.col) };
	const forward = a.row < b.row || (a.row === b.row && a.col <= b.col);
	const first = forward ? a : b;
	const last = forward ? b : a;
	const boundaryAt = (point: PodaPoint, side: "before" | "after"): number => {
		const row = geometry.rows[point.row]!;
		let previous: number | null = null;
		for (const cell of row.cells) {
			if (cell.width <= 0) continue;
			if (point.col < cell.col) return previous !== null ? previous + 1 : row.start;
			if (point.col < cell.col + cell.width) {
				if (cell.index !== null) return side === "before" ? cell.index : cell.index + 1;
				return cell.boundary ?? (previous !== null ? previous + 1 : row.start);
			}
			if (cell.index !== null) previous = cell.index;
		}
		return row.end;
	};
	const start = boundaryAt(first, "before");
	const end = boundaryAt(last, "after");
	// A backwards drag keeps its anchor at the end and its focus at the start, so that Shift+Left extends backwards.
	return end > start ? { pane: "editor", anchor: forward ? start : end, focus: forward ? end : start } : null;
}

function sliceColumns(text: string, from: number, to: number): string {
	let out = "";
	let col = 0;
	for (const char of text) {
		if (col >= from && col < to) out += char;
		col += charWidth(char);
		if (col >= to) break;
	}
	return out;
}

function wrap(value: string, width: number): string[] {
	const lines: string[] = [];
	let current = "";
	for (let word of cleanPodaText(value).split(" ")) {
		while (podaTextWidth(word) > width) {
			if (current) lines.push(current);
			current = "";
			let piece = "";
			for (const char of word) {
				if (podaTextWidth(piece) + charWidth(char) > width) break;
				piece += char;
			}
			lines.push(piece);
			word = word.slice(piece.length);
		}
		if (current && podaTextWidth(current) + 1 + podaTextWidth(word) > width) {
			lines.push(current);
			current = word;
		} else {
			current = current ? `${current} ${word}` : word;
		}
	}
	lines.push(current);
	return lines;
}

function box(title: string, body: readonly (Line | { readonly line: Line; readonly selected: true })[], width: number, height: number): string[] {
	const inner = width - 4;
	const name = cut(` ${cleanPodaText(title)} `, width - 4);
	const out = [paint([span("╭─", "border"), span(name, "title"), span(`${"─".repeat(Math.max(0, width - 3 - podaTextWidth(name)))}╮`, "border")], width)];
	for (let row = 0; row < height - 2; row++) {
		const item = body[row] ?? [];
		const selected = "selected" in item;
		const side = (text: string): string => paint([span(text, "border")], 2);
		out.push(`${side("│ ")}${paint(selected ? item.line : item, inner, selected ? SELECTED : BACKGROUND)}${side(" │")}`);
	}
	out.push(paint([span(`╰${"─".repeat(width - 2)}╯`, "border")], width));
	return out;
}

const STATUS: Readonly<Record<PodaMissionStatus, { readonly text: string; readonly color: Color }>> = {
	preparing: { text: "preparando", color: "warn" },
	running: { text: "en marcha", color: "agent" },
	completed: { text: "completada", color: "good" },
	failed: { text: "no superada", color: "bad" },
	cancelled: { text: "cancelada", color: "warn" },
	rejected: { text: "rechazada", color: "bad" },
	interrupted: { text: "interrumpida", color: "warn" },
};

function duration(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function localTime(iso: string, withDate = false): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "--:--:--";
	const two = (value: number): string => String(value).padStart(2, "0");
	return withDate
		? `${two(date.getDate())}/${two(date.getMonth() + 1)} ${two(date.getHours())}:${two(date.getMinutes())}`
		: `${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

function meter(label: string, used: number, total: number | null, width: number): Line[] {
	if (total === null || total <= 0) return [[span(`${label}  `, "dim"), span(formatPodaNumber(used))]];
	const share = Math.max(0, used) / total;
	const cells = Math.max(4, width);
	const full = Math.max(0, Math.min(cells, Math.round(share * cells)));
	return [
		[span(`${label}  `, "dim"), span(formatPodaNumber(used)), span(` de ${formatPodaNumber(total)}`, "dim")],
		[span("━".repeat(full), share > 0.9 ? "bad" : share > 0.7 ? "warn" : "good"), span("─".repeat(cells - full), "dim")],
	];
}

function elapsed(view: PodaMissionView, nowMs: number): string | null {
	if (view.durationMs !== null) return duration(view.durationMs);
	return view.startedAt && view.status === "running" ? duration(nowMs - Date.parse(view.startedAt)) : null;
}

function missionSide(view: PodaMissionView, nowMs: number, width: number): Line[] {
	const status = STATUS[view.status];
	const lines: Line[] = [
		[span("● ", status.color), span(status.text, status.color), span(elapsed(view, nowMs) ? `  ${elapsed(view, nowMs)}` : "", "dim")],
		[span(view.real ? "REAL: gasta cuota" : "ENSAYO: cifras simuladas", view.real ? "warn" : "dim")],
		[span(view.model ?? "", "dim")],
		[],
		[span("PRESUPUESTO", "title")],
		...meter("Nuevos", view.used.fresh, view.budget.fresh, width),
		...meter("Brutos", view.used.gross, view.budget.gross, width),
		[span("Turnos  ", "dim"), span(String(view.used.turns)), span(view.budget.turns === null ? "" : ` de ${view.budget.turns}`, "dim")],
		[],
		[span("TOKENS DEL MODELO", "title")],
		[span("Entrada ", "dim"), span(formatPodaNumber(view.tokens.input)), span("  Caché ", "dim"), span(formatPodaNumber(view.tokens.cached))],
		[span("Salida ", "dim"), span(formatPodaNumber(view.tokens.output)), span("  Peticiones ", "dim"), span(String(view.requests))],
	];
	if (view.real && view.quota.week !== null) {
		lines.push([], [span("CUOTA QUE QUEDA", "title")], [span("5 h ", "dim"), span(`${view.quota.fiveHours ?? "?"} %`), span("   Semana ", "dim"), span(`${view.quota.week} %`)]);
	}
	if (view.units.size > 0) {
		lines.push([], [span("PARTES", "title")]);
		for (const [id, unit] of view.units) {
			const ok = unit.status === "satisfied";
			lines.push([span(ok ? "✓ " : "· ", ok ? "good" : "warn"), span(id), span(ok || unit.failures === 0 ? "" : `  ${unit.failures}`, "warn")]);
		}
	}
	if (view.verdict) lines.push([], [span("EL PELLIZCO", "title")], [span(view.verdict === "independent_verdict_pass" ? "✓ aprobado" : view.verdict.replaceAll("_", " "), view.verdict === "independent_verdict_pass" ? "good" : "warn")]);
	if (view.files.size > 0) {
		lines.push([], [span("ARCHIVOS CAMBIADOS", "title")]);
		for (const file of view.files) lines.push([span(file)]);
	}
	return lines;
}

const TONES: Readonly<Record<PodaTone, Color>> = { plain: "plain", good: "good", bad: "bad", warn: "warn", agent: "agent", brain: "brain", dim: "dim" };

function missionLines(view: PodaMissionView, technical: boolean, width: number): Line[] {
	const out: Line[] = [];
	const textWidth = Math.max(10, width - 20);
	for (const item of view.lines) {
		if (item.technical && !technical) continue;
		wrap(item.text, textWidth).forEach((piece, index) => {
			out.push([
				span(index === 0 ? `${localTime(item.at)} ` : " ".repeat(9), "dim"),
				span((index === 0 ? item.who : "").padEnd(10), TONES[item.tone]),
				span(piece, item.tone === "dim" ? "dim" : "plain"),
			]);
		});
	}
	return out;
}

const TABS: readonly { readonly id: PodaHomeTab; readonly label: string }[] = [
	{ id: "real", label: "Reales" },
	{ id: "prepared", label: "Preparadas" },
	{ id: "rehearsal", label: "Ensayos" },
];

export function podaTabItems(state: Pick<PodaTerminalState, "tab" | "recorded" | "prepared">): readonly (PodaRecordedMission | PodaPreparedMission)[] {
	return state.tab === "prepared" ? state.prepared : state.recorded.filter((mission) => mission.view.real === (state.tab === "real"));
}

function budgetLines(mission: PodaPreparedMission): Line[] {
	const { budget } = mission.spec.missionContract;
	return [
		[span("Modelo      ", "dim"), span(mission.spec.executor.model)],
		[span("Máximo      ", "dim"), span(`${formatPodaNumber(budget.maxNewTokens)} nuevos · ${formatPodaNumber(budget.maxGrossTokens)} brutos`)],
		[span("Turnos      ", "dim"), span(String(budget.maxTurns))],
		[span("Extra       ", "dim"), span(`${budget.maxAdditionalUsd} dólares`)],
	];
}

function homeScreen(state: PodaTerminalState, width: number, height: number): string[] {
	const sideWidth = width >= 90 ? Math.max(34, Math.floor(width * 0.36)) : 0;
	const mainWidth = width - sideWidth;
	const items = podaTabItems(state);
	const rows = height - 4;
	const first = Math.max(0, Math.min(state.selected - Math.floor(rows / 2), items.length - rows));
	const tabs: Line = TABS.flatMap(({ id, label }) => [
		span(id === state.tab ? `[ ${label} ${podaTabItems({ ...state, tab: id }).length} ]` : `  ${label} ${podaTabItems({ ...state, tab: id }).length}  `, id === state.tab ? "title" : "dim"),
		span(" "),
	]);
	const body: (Line | { line: Line; selected: true })[] = [tabs, []];
	if (items.length === 0) {
		body.push([span(state.tab === "prepared" ? "No hay misiones reales preparadas sin usar." : "Todavía no hay misiones aquí. Pulsa e para hacer un ensayo sin gasto.", "dim")]);
	}
	items.slice(first, first + rows).forEach((item, index) => {
		const status = item.kind === "prepared" ? (item.blocked ? { text: "no disponible", color: "dim" as const } : { text: "lista", color: "good" as const }) : STATUS[item.view.status];
		const line: Line = [
			span("● ", status.color),
			span(item.kind === "recorded" ? `${localTime(item.view.startedAt!, true)}  ` : "", "dim"),
			span(status.text.padEnd(14), status.color),
			span(item.missionId),
		];
		body.push(first + index === state.selected ? { line, selected: true } : line);
	});
	const main = box("Misiones", body, mainWidth, height);
	if (sideWidth === 0) return main;
	const item = items[state.selected];
	const inner = sideWidth - 4;
	const detail: Line[] = [];
	if (item) {
		for (const line of wrap(item.missionId, inner)) detail.push([span(line, "title")]);
		detail.push([]);
	}
	if (item?.kind === "recorded") detail.push(...missionSide(item.view, state.nowMs, inner));
	if (item?.kind === "prepared") {
		for (const line of wrap(item.spec.missionContract.objective, inner).slice(0, 8)) detail.push([span(line)]);
		detail.push([], ...budgetLines(item), []);
		for (const line of wrap(item.blocked ?? "Enter para revisarla y aprobarla.", inner)) detail.push([span(line, item.blocked ? "warn" : "good")]);
	}
	const side = box("Detalle", detail, sideWidth, height);
	return main.map((line, row) => line + side[row]!);
}

function missionScreen(state: PodaTerminalState, view: PodaMissionView, width: number, height: number): string[] {
	const sideWidth = width >= 90 ? Math.max(34, Math.floor(width * 0.3)) : 0;
	const mainWidth = width - sideWidth;
	const lines = missionLines(view, state.technical, mainWidth - 4);
	const rows = height - 2;
	const end = Math.max(Math.min(rows, lines.length), lines.length - state.scroll);
	const main = box(`${view.title}${state.scroll > 0 ? "  (↓ para volver al final)" : ""}`, lines.slice(Math.max(0, end - rows), end), mainWidth, height);
	if (sideWidth === 0) return main;
	const side = box("Estado", missionSide(view, state.nowMs, sideWidth - 4), sideWidth, height);
	return main.map((line, row) => line + side[row]!);
}

function keysScreen(state: PodaTerminalState, width: number, height: number): string[] {
	const body: Line[] = [
		...state.keys.map((key): Line => [
			span(key.registeredAt ? "✓ " : "○ ", key.registeredAt ? "good" : "warn"),
			span(key.label.padEnd(18)),
			span(key.registeredAt ? `registrada el ${localTime(key.registeredAt, true)}` : "sin registrar", "dim"),
		]),
		[],
		[span(process.platform === "win32" ? "Windows la guarda cifrada para tu usuario." : "Se guarda en un archivo que solo tu usuario puede leer.", "dim")],
		[span("PODA la entrega solo al proceso de la misión. Nunca al agente ni a los registros.", "dim")],
	];
	return box("Claves", body, width, height);
}

function keyEntryScreen(length: number, width: number, height: number): string[] {
	return box("Registrar la clave de Command Code", [
		[span("Pégala una vez y pulsa Enter. No se muestra.")],
		[],
		[span("› ", "title"), span("•".repeat(Math.min(length, width - 10)), "agent"), span("▌", "title")],
		[],
		[span(length === 0 ? "Esperando la clave…" : `${length} caracteres`, "dim")],
	], width, height);
}

function approveScreen(screen: Extract<PodaScreen, { name: "approve" }>, width: number, height: number): string[] {
	const contract = screen.mission.spec.missionContract;
	return box("Aprobar una misión real", [
		[span(contract.missionId, "title")],
		...wrap(contract.objective, width - 4).slice(0, Math.max(1, height - 18)).map((line): Line => [span(line)]),
		[],
		...budgetLines(screen.mission),
		[],
		[span("Un solo intento. Gasta cuota de tu cuenta de Command Code.", "warn")],
		[],
		[span("1. ", "dim"), span(screen.reloadOff ? "[x] " : "[ ] ", screen.reloadOff ? "good" : "warn"), span("He comprobado que la recarga automática está apagada"), span("  (Tab)", "dim")],
		[span("2. ", "dim"), span(`Escribe ${PODA_APPROVAL_WORD} y pulsa Enter: `), span(screen.typed, "agent"), span("▌", "title")],
	], width, height);
}

const HELP: Readonly<Record<PodaScreen["name"], string>> = {
	chat: "/ Comandos   @ Flota   Arrastra para copiar   Clic en ▸ despliega   Alt+T Terminal   Alt+M Modelo   Alt+A Agentes   Alt+B Panel   Ctrl+C copiar/cancelar   /salir cerrar",
	home: "↑↓ elegir   ←→ lista   Enter abrir   e ensayo sin gasto   v ver la que corre   k claves   r actualizar   Esc volver a la conversación   q salir",
	mission: "↑↓ mover   t eventos técnicos   c cancelar la misión   Esc volver   q salir",
	keys: "Enter registrar o cambiar   x borrar   Esc volver a la conversación",
	"key-entry": "Enter guardar   Esc cancelar",
	approve: "Tab confirmar la recarga   Enter lanzar   Esc volver",
};


/** How each style of Markdown is drawn: what stands out is bright and bold, what frames it is quiet. */
const MARK_STYLES: Readonly<Record<PodaMarkStyle, Omit<Span, "text">>> = {
	plain: { color: "plain" },
	strong: { color: "warn", bold: true },
	em: { color: "plain", italic: true },
	code: { color: "agent" },
	heading: { color: "title", bold: true },
	link: { color: "agent" },
	url: { color: "dim" },
	quote: { color: "dim", italic: true },
	bar: { color: "border" },
	bullet: { color: "brain", bold: true },
	border: { color: "border" },
	head: { color: "title", bold: true },
};

const markSpan = (segment: PodaMarkSegment): Span => ({ text: segment.text, ...MARK_STYLES[segment.style] });

const CHAT_KINDS: Readonly<Record<PodaChatEntry["kind"], { readonly who: Color; readonly text: Color }>> = {
	user: { who: "title", text: "plain" },
	agent: { who: "agent", text: "plain" },
	system: { who: "dim", text: "dim" },
	error: { who: "bad", text: "bad" },
	tool: { who: "brain", text: "dim" },
};

function compact(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(tokens);
}

function splashLines(width: number, nowMs: number, startedAt: number): Line[] {
	const art = splashWidth(width);
	if (art === 0) return [];
	const pad = " ".repeat(Math.max(0, Math.floor((width - art) / 2)));
	return buildSplash(art, nowMs - startedAt).map((row): Line => [span(pad), ...row.map((cell): Span => ({ text: cell.char, color: "plain", ...(cell.fg ? { rgb: cell.fg } : {}), ...(cell.bg ? { bg: cell.bg } : {}) }))]);
}

interface Rows {
	readonly lines: Line[];
	readonly meta: PodaPaneRow[];
	/** Call group headers: the line they are on and the group key. */
	readonly calls: readonly { readonly line: number; readonly key: string }[];
}

type PodaCallKind = "wait" | "consulta" | "lectura" | "encargo" | "edicion" | "prueba" | "parada" | "otra";

const CALL_WORDS: Readonly<Record<PodaCallKind, readonly [string, string]>> = {
	wait: ["espera", "esperas"],
	consulta: ["consulta", "consultas"],
	lectura: ["lectura", "lecturas"],
	encargo: ["encargo", "encargos"],
	edicion: ["edición", "ediciones"],
	prueba: ["prueba", "pruebas"],
	parada: ["parada", "paradas"],
	otra: ["otra", "otras"],
};

const CALL_VERBS = new Set(["wait", "check", "list", "look", "start", "edit", "undo", "test", "stop"]);

function callKindOf(line: string): PodaCallKind {
	const match = /^(?:→\s*)?(?:mcp__idu-pi__|idu-pi_)?idu_do\b\s*:?\s*(.*)$/i.exec(line.trim());
	if (!match) return "otra";
	const rest = match[1]!.trim();
	const action = /^action\s*=\s*([a-z_-]+)/i.exec(rest);
	let verb: string;
	if (action) verb = action[1]!.toLowerCase();
	else {
		const token = /^([a-z][a-z0-9_.-]*)(\s*:)?(?:\s+|$)/i.exec(rest);
		if (!token) return "otra";
		const word = token[1]!.toLowerCase();
		if (CALL_VERBS.has(word)) verb = word;
		else if (token[2]) return "encargo";
		else verb = word;
	}
	switch (verb) {
		case "wait":
			return "wait";
		case "check":
		case "list":
			return "consulta";
		case "look":
			return "lectura";
		case "start":
			return "encargo";
		case "edit":
		case "undo":
			return "edicion";
		case "test":
			return "prueba";
		case "stop":
			return "parada";
		default:
			return "otra";
	}
}

function callHeaderText(calls: readonly string[], notes: number): string {
	const parts: string[] = [];
	if (calls.length > 0) {
		parts.push(`${calls.length} ${calls.length === 1 ? "llamada" : "llamadas"}`);
		const counts = new Map<PodaCallKind, number>();
		for (const call of calls) {
			const kind = callKindOf(call);
			counts.set(kind, (counts.get(kind) ?? 0) + 1);
		}
		const kinds = [...counts.entries()].filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
		if (kinds.length > 1 || (kinds.length === 1 && kinds[0]![0] !== "otra")) {
			parts.push(kinds.map(([kind, count]) => `${count} ${count === 1 ? CALL_WORDS[kind][0] : CALL_WORDS[kind][1]}`).join(", "));
		}
	}
	if (notes > 0) parts.push(`${notes} ${notes === 1 ? "pensamiento" : "pensamientos"}`);
	return parts.join(" · ");
}

function tintedRow(bar: Color, bg: Rgb, content: readonly Span[], width: number): Line {
	const prefix: Span = { text: "┃ ", color: bar, bg };
	const body: Span[] = content.map((part) => ({ ...part, bg }));
	const used = 2 + body.reduce((sum, part) => sum + podaTextWidth(part.text), 0);
	const pad = Math.max(0, width - used);
	return pad > 0 ? [prefix, ...body, { text: " ".repeat(pad), color: "plain", bg }] : [prefix, ...body];
}

interface DrawnEntry {
	/** The width and the way it was drawn. */
	readonly key: string;
	readonly lines: readonly Line[];
	readonly meta: readonly PodaPaneRow[];
	/** Whether its first row is the header of a group of calls. */
	readonly header: boolean;
	/** For a group of calls: the entries whose rows those are. A group can change while its last entry stays the same. */
	readonly members?: readonly PodaChatEntry[];
}

/** The rows of what was already drawn. An entry is never changed, only replaced by another, so its rows stay good at the same width. */
const drawnEntries = new WeakMap<PodaChatEntry, DrawnEntry>();

function chatLines(chat: PodaChatState, nowMs: number, width: number): Rows {
	const lines: Line[] = [];
	const meta: PodaPaneRow[] = [];
	const callHeaders: { readonly line: number; readonly key: string }[] = [];
	const add = (line: Line, gutter: number, continues: boolean, hard?: number): void => {
		lines.push(line);
		meta.push(shownAs({ text: plainLine(line), gutter, continues, ...(hard !== undefined ? { hard } : {}) }, width));
	};
	const blank = (): void => {
		if (lines.length > 0 && plainLine(lines[lines.length - 1]!).trim() !== "") add([], 0, false);
	};
	/** Draws an entry, or puts the rows that it had. `draw` says whether its first row is the header of a group of calls. */
	const once = (entry: PodaChatEntry, how: string, draw: () => boolean | void, members?: readonly PodaChatEntry[]): boolean => {
		const key = `${width} ${how}`;
		const known = drawnEntries.get(entry);
		const sameMembers = !members || (known?.members?.length === members.length && members.every((member, index) => known.members![index] === member));
		if (known?.key === key && sameMembers) {
			for (const line of known.lines) lines.push(line);
			for (const row of known.meta) meta.push(row);
			return known.header;
		}
		const from = lines.length;
		const header = draw() === true;
		drawnEntries.set(entry, { key, lines: lines.slice(from), meta: meta.slice(from), header, ...(members ? { members: members.slice() } : {}) });
		// A growing group has another last entry each time: without this, every size it had would stay in memory.
		if (members) for (const member of members) if (member !== entry) drawnEntries.delete(member);
		return header;
	};
	if (chat.fresh) {
		for (const line of splashLines(width, nowMs, chat.splashAt)) add(line, 0, false);
		add([], 0, false);
	}
	const cardWidth = Math.max(10, width - 4);
	const proseWidth = Math.max(10, width - 2);
	const drawUser = (entry: PodaChatEntry): void => {
		add(tintedRow("title", USER_BG, [], width), 2, false);
		for (const paragraph of entry.text.split(/\r?\n/)) {
			wrap(paragraph, cardWidth).forEach((piece, index) => {
				add(tintedRow("title", USER_BG, [{ text: piece, color: "plain", bold: true }], width), 2, index > 0);
			});
		}
		if (entry.held) wrap(HELD_TEXT[entry.held.state], cardWidth).forEach((piece, index) => add(tintedRow("title", USER_BG, [span(piece, entry.held!.state === "pending" || entry.held!.state === "unconfirmed" ? "warn" : "dim")], width), 2, index > 0));
		add(tintedRow("title", USER_BG, [], width), 2, false);
	};
	const drawToolText = (text: string): void => {
		let first = true;
		for (const paragraph of text.split(/\r?\n/)) {
			wrap(paragraph, Math.max(10, width - 4)).forEach((piece, index) => {
				add([span(first ? "  ↳ " : "    ", first ? "brain" : "dim"), span(piece, "dim")], 4, index > 0);
				first = false;
			});
		}
	};
	const drawToolGroup = (entries: readonly PodaChatEntry[], open: boolean): boolean => {
		const calls: string[] = [];
		let notes = 0;
		let lastNote: string | null = null;
		for (const entry of entries) {
			for (const line of entry.text.split(/\r?\n/)) {
				if (line.startsWith("· ")) {
					notes += 1;
					lastNote = line;
				} else calls.push(line);
			}
		}
		if (calls.length <= 1 && notes <= 1) {
			for (const entry of entries) drawToolText(entry.text);
			return false;
		}
		const header = callHeaderText(calls, notes);
		add([span(open ? "  ▾ " : "  ▸ ", "title"), span(cut(header, Math.max(0, width - 4)), "dim")], 2, false);
		if (open) {
			for (const entry of entries) for (const text of entry.text.split(/\r?\n/)) drawToolText(text);
		} else if (lastNote !== null) drawToolText(lastNote);
		return true;
	};
	const pending: PodaChatEntry[] = [];
	const entries: PodaChatEntry[] = [];
	for (const entry of chat.entries) {
		if (entry.held?.state === "pending") pending.push(entry);
		else entries.push(entry);
	}
	let prevKind: PodaChatEntry["kind"] | null = null;
	const ordinals = new Map<string, number>();
	for (let index = 0; index < entries.length; ) {
		const entry = entries[index]!;
		if (entry.kind === "tool") {
			const turn = entry.turnId ?? "";
			let end = index + 1;
			while (end < entries.length && entries[end]!.kind === "tool" && (entries[end]!.turnId ?? "") === turn) end += 1;
			const ordinal = ordinals.get(turn) ?? 0;
			ordinals.set(turn, ordinal + 1);
			if (prevKind !== "tool") blank();
			const group = entries.slice(index, end);
			const key = `${turn}#${ordinal}`;
			const open = chat.openCalls?.includes(key) === true;
			const line = lines.length;
			// Kept with its last entry, and only while every entry of the group is still the same one.
			if (once(group[group.length - 1]!, `calls ${group.length} ${open}`, () => drawToolGroup(group, open), group)) callHeaders.push({ line, key });
			prevKind = "tool";
			index = end;
			continue;
		}
		const colors = CHAT_KINDS[entry.kind];
		if (entry.kind === "user") {
			blank();
			once(entry, "user", () => drawUser(entry));
			prevKind = "user";
			index += 1;
			continue;
		}
		if (entry.kind === "error") {
			blank();
			once(entry, "error", () => {
				for (const paragraph of entry.text.split(/\r?\n/)) {
					wrap(paragraph, cardWidth).forEach((piece, index) => {
						add(tintedRow("bad", ERROR_BG, [{ text: piece, color: "bad" }], width), 2, index > 0);
					});
				}
			});
			prevKind = "error";
			index += 1;
			continue;
		}
		if (entry.kind === "agent") {
			blank();
			once(entry, "agent", () => {
				add([{ text: "● ", color: colors.who }, { text: entry.who, color: colors.who, bold: true }, span(`  ${localTime(entry.at)}`, "dim")], 0, false);
				for (const row of markdownRows(entry.text, proseWidth, podaTextWidth)) {
					add([span("  ", "plain"), ...row.segments.map(markSpan)], 2, row.continues, row.hard);
				}
			});
			prevKind = "agent";
			index += 1;
			continue;
		}
		// Metadata footer appended directly after an agent reply (empty `who`).
		if (entry.who === "" && prevKind === "agent") {
			once(entry, "footer", () => {
				for (const paragraph of entry.text.split(/\r?\n/)) {
					wrap(paragraph, proseWidth).forEach((piece, index) => {
						add([span("  ", "dim"), span(piece, "dim")], 2, index > 0);
					});
				}
			});
			prevKind = "system";
			index += 1;
			continue;
		}
		if (prevKind !== "system") blank();
		once(entry, "system", () => {
			let first = true;
			const head = entry.who ? `${entry.who}  ` : "";
			for (const paragraph of entry.text.split(/\r?\n/)) {
				wrap(paragraph, Math.max(10, width - 2 - (first ? podaTextWidth(head) : 0))).forEach((piece, index) => {
					add(first && head ? [span("  ", "dim"), span(head, "title"), span(piece, colors.text)] : [span("  ", "dim"), span(piece, colors.text)], 2, index > 0);
					first = false;
				});
			}
		});
		prevKind = "system";
		index += 1;
	}
	if (chat.pending) {
		blank();
		const seconds = Math.max(0, Math.round((nowMs - chat.pending.startedAt) / 1000));
		const size = chat.pending.bytes > 0 ? ` · ${(chat.pending.bytes / 1024).toFixed(1)} KB` : "";
		add([span("  ● ", "agent"), span(chat.pending.slot, "agent"), span(`  trabajando… ${seconds} s${size}`, "dim")], 2, false);
	}
	for (const entry of pending) {
		blank();
		once(entry, "user", () => drawUser(entry));
	}
	return { lines, meta, calls: callHeaders };
}

interface EditorCell {
	readonly char: string;
	readonly width: number;
	readonly index: number | null;
	readonly boundary?: number;
	readonly col: number;
}

interface EditorRow {
	readonly cells: EditorCell[];
	readonly at: number;
}

interface EditorDisplay {
	readonly rows: readonly EditorRow[];
	readonly first: number;
	readonly cursorRow: number;
	readonly length: number;
	readonly cursor: number;
}

/** Builds the wrapped editor rows and the exact character index of every drawn cell. */
function editorDisplay(editor: PodaEditor, width: number, maxRows: number, hidden: boolean): EditorDisplay {
	const source = Array.from(editor.text);
	const length = source.length;
	const at = Math.max(0, Math.min(Number.isFinite(editor.cursor) ? Math.trunc(editor.cursor) : 0, length));
	const rows: EditorRow[] = [];
	let cells: EditorCell[] = [];
	let used = 0;
	let cursorRow = 0;
	const pushRow = (): void => {
		rows.push({ cells, at });
		cells = [];
		used = 0;
	};
	const put = (char: string, cellWidth: number, index: number | null, boundary?: number): void => {
		if (used + cellWidth > width) pushRow();
		if (index === null) cursorRow = rows.length;
		cells.push({ char, width: cellWidth, index, col: 2 + used, ...(boundary !== undefined ? { boundary } : {}) });
		used += cellWidth;
	};
	const isSpace = (index: number): boolean => /\s/.test(source[index]!);
	/** The columns of the word that starts here, with the cursor inside it; it stops counting once it cannot fit in a row. */
	const wordWidth = (start: number): number => {
		let total = 0;
		for (let index = start; index < length && !isSpace(index) && total <= width; index++) {
			if (index === at) total += 1;
			for (const char of Array.from(cleanPodaText(source[index]!))) total += charWidth(char);
		}
		return total;
	};
	let hiddenSpaceCells: EditorCell[] | null = null;
	for (let index = 0; index < length; index++) {
		const space = isSpace(index);
		if (!space) hiddenSpaceCells = null;
		// A word goes whole to the next row, unless it is longer than a row. Hidden text says nothing of where its words are.
		if (!hidden && used > 0 && !space && (index === 0 || isSpace(index - 1))) {
			const needed = wordWidth(index);
			if (needed <= width && used + needed > width) pushRow();
		}
		const shown = hidden ? "•" : cleanPodaText(source[index]!);
		const beforeUsed = used;
		const beforeRows = rows.length;
		if (index === at) put("▌", 1, null, at);
		const cursorPushed = rows.length > beforeRows;
		// Spaces that fall beyond the border are not drawn and belong to the row that ends, however many they are.
		const shownSpace = !hidden && shown === " ";
		if (shownSpace && (hiddenSpaceCells !== null || used + 1 > width || (cursorPushed && beforeUsed + 1 > width))) {
			const target: EditorCell[] = hiddenSpaceCells ?? (cursorPushed ? rows[rows.length - 1]!.cells : cells);
			target.push({ char: "", width: 0, index, col: 2 + width });
			hiddenSpaceCells = target;
			continue;
		}
		if (shown === "") cells.push({ char: "", width: 0, index, col: 2 + used });
		else for (const char of Array.from(shown)) put(char, charWidth(char), index);
	}
	if (at === length) put("▌", 1, null, at);
	rows.push({ cells, at });
	const first = Math.max(0, Math.min(cursorRow - maxRows + 1, rows.length - maxRows));
	return { rows, first, cursorRow, length, cursor: at };
}

/** Draws the editor: wrapped rows, cursor marker, grey suggestion and the painted selection. */
function inputRows(editor: PodaEditor, width: number, maxRows: number, hidden: boolean, ghost: string | null = null, selection: PodaSelection | null = null): { lines: Line[]; meta: PodaPaneRow[]; geometry: PodaEditorPane } {
	const display = editorDisplay(editor, width, maxRows, hidden);
	const visible = display.rows.slice(display.first, display.first + maxRows);
	const range = !hidden && selection && selection.pane === "editor" && selection.anchor !== selection.focus ? { start: Math.min(selection.anchor, selection.focus), end: Math.max(selection.anchor, selection.focus) } : null;
	const lines: Line[] = [];
	const meta: PodaPaneRow[] = [];
	const geometryRows: PodaEditorPaneRow[] = [];
	for (const [offset, row] of visible.entries()) {
		const absRow = display.first + offset;
		const prefix = absRow === 0 ? "❯ " : "  ";
		const rowCells = row.cells.filter((cell) => cell.char !== "");
		if (ghost && editor.text === "" && offset === 0) {
			const line: Line = [span("❯ ", "title"), span("▌", "plain"), span(cut(cleanPodaText(ghost), Math.max(4, width - 12)), "dim"), span("  Tab", "brain")];
			lines.push(line);
			meta.push({ text: plainLine(line).replace("▌", ""), gutter: 2, continues: offset > 0 });
		} else {
			const line: Span[] = [span(prefix, "title")];
			let text = "";
			let selected = false;
			const flush = (): void => {
				if (!text) return;
				line.push({ text, color: "plain", ...(selected ? { bg: HIGHLIGHT } : {}) });
				text = "";
			};
			let rowText = prefix;
			for (const cell of rowCells) {
				const isSelected = range !== null && cell.index !== null && cell.index >= range.start && cell.index < range.end;
				if (isSelected !== selected) {
					flush();
					selected = isSelected;
				}
				text += cell.char;
				if (cell.index !== null) rowText += cell.char;
			}
			flush();
			lines.push(line);
			meta.push({ text: rowText, gutter: 2, continues: offset > 0 });
		}
		const cellsOut: PodaEditorPaneCell[] = rowCells.map((cell) => ({ col: cell.col, width: cell.width, index: cell.index, ...(cell.boundary !== undefined ? { boundary: cell.boundary } : {}) }));
		let min = Infinity;
		let max = -Infinity;
		for (const cell of row.cells) {
			if (cell.index === null) continue;
			if (cell.index < min) min = cell.index;
			if (cell.index > max) max = cell.index;
		}
		const cursorCell = rowCells.find((cell) => cell.index === null);
		const boundary = cursorCell?.boundary ?? row.at;
		geometryRows.push({ cells: cellsOut, start: min === Infinity ? boundary : min, end: max === -Infinity ? boundary : max + 1 });
	}
	return { lines, meta, geometry: { rows: geometryRows, length: display.length, cursor: display.cursor, empty: display.length === 0 } };
}

const CLEAN_FACTS = (clean: boolean): Line[] =>
	clean
		? [[span("Acceso       ", "dim"), span("idu_do", "brain")], [span("MCP externos ", "dim"), span("0")], [span("Skills·plugins", "dim"), span(" 0 · 0")], [span("Memoria      ", "dim"), span("0")], [span("Archivos y terminal: ninguno", "dim")]]
		: [[span("PODA todavía no sabe dejar", "warn")], [span("esta CLI limpia. No se abre.", "warn")]];

const elapsedShort = (iso: string, nowMs: number): string => {
	const seconds = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
};

/** A count of tokens in a few characters: 950, 12k, 1,4M. */
export function compactTokens(count: number): string {
	if (count < 1_000) return String(count);
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1).replace(".", ",")}M`;
}

function inspector(chat: PodaChatState, nowMs: number, width: number, rows: number, actions: (PodaHitAction | null)[] = []): Line[] {
	const cli = chat.clis.find((item) => item.name === chat.orchestrator.cli);
	const clean = cli?.clean === true;
	const working = chat.runs.filter((run) => run.status === "running" || run.status === "pending");
	const quotas = chat.providerQuotas ?? [];
	// Reserve one row for the quota overflow line; cap working rows so it always has room.
	const maxWorkingArea = Math.max(1, rows - 10 - (quotas.length > 0 ? 1 : 0));
	let shownWorking = working.length === 0 ? 0 : Math.min(working.length, 5);
	if (working.length > 0 && shownWorking + (working.length > shownWorking ? 1 : 0) > maxWorkingArea) shownWorking = Math.max(0, maxWorkingArea - 1);
	const hiddenWorking = working.length - shownWorking;
	const head: Line[] = [
		[span("ORQUESTADOR ", "title"), span(clean ? "● Stock" : "○ sin cápsula", clean ? "good" : "warn")],
		[span("Terminal  ", "dim"), span(chat.orchestrator.cli, "agent")],
		[span("Agente    ", "dim"), span(chat.orchestrator.profile)],
		[span("Modelo    ", "dim"), span(chat.orchestrator.model, "brain")],
		[span("Esfuerzo  ", "dim"), span(chat.orchestrator.effort, "warn")],
		[span(clean ? "Cápsula: idu_do · 0 MCP · 0 skills" : "Cápsula: no se abre", clean ? "dim" : "warn")],
		[],
		[span(`TRABAJANDO  ${working.length}`, "title"), span(working.length > 0 ? "   Alt+A abrir" : "", "dim")],
		...(working.length === 0
			? [[span("Nadie por ahora.", "dim")] as Line]
			: [
					...working.slice(0, shownWorking).map((run): Line => {
						const known = [run.tokens?.input, run.tokens?.output].filter((value): value is number => typeof value === "number");
						const tokens = known.length > 0 ? ` ${compactTokens(known.reduce((sum, value) => sum + value, 0))} tok ` : " ";
						return [span("● ", "good"), span(run.slot.padEnd(10), "agent"), span(elapsedShort(run.startedAt, nowMs).padEnd(5), "dim"), span(tokens, "brain"), span(run.harness, "dim")];
					}),
					...(hiddenWorking > 0 ? [[span(`… +${hiddenWorking} (Alt+A)`, "dim")] as Line] : []),
				]),
		[],
	];
	actions.push(null, { kind: "chip", chip: "cli" }, null, { kind: "chip", chip: "model" }, { kind: "chip", chip: "effort" }, null, null, { kind: "chip", chip: "working" });
	if (working.length === 0) actions.push(null);
	else {
		for (const run of working.slice(0, shownWorking)) actions.push({ kind: "run", runId: run.runId });
		if (hiddenWorking > 0) actions.push(null);
	}
	actions.push(null);
	const fold = (open: boolean, label: string, count: number, key: string, note = ""): Line => [span(open ? "▾ " : "▸ ", "title"), span(`${label}  ${count}`, "title"), span(note ? `  ${note}` : "", "warn"), span(`   ${key}`, "dim")];
	const lines: Line[] = [...head];
	// Quotas keep the bottom of the inspector first: title, one row each (and a line if any do not fit).
	const quotaBlock = 2 + (quotas.length === 0 ? 1 : quotas.length);
	const budget = Math.max(0, rows - head.length);
	lines.push(fold(chat.inspector.changesOpen, "CAMBIOS", chat.changes.length, "/cambios", chat.changesStale ? "⚠ sin leer git" : ""));
	actions.push({ kind: "fold", section: "changes" });
	const afterFold = Math.max(0, budget - 1);
	const quotaRoom = afterFold >= quotaBlock ? quotaBlock : afterFold;
	const changesRoom = afterFold >= quotaBlock ? afterFold - quotaBlock : 0;
	if (chat.inspector.changesOpen) {
		if (chat.changes.length === 0) {
			if (changesRoom >= 1) {
				lines.push([span("Sin archivos modificados.", "dim")]);
				actions.push(null);
			}
		} else if (changesRoom > 0) {
			const overflow = chat.changes.length > changesRoom;
			const show = overflow ? changesRoom - 1 : changesRoom;
			for (const change of chat.changes.slice(0, show)) {
				lines.push([span(change.status.padEnd(3), change.status.includes("?") ? "warn" : "good"), span(cut(change.path, Math.max(8, width - 14))), span(change.added === null ? "" : ` +${change.added} -${change.removed}`, "dim")]);
				actions.push({ kind: "change", path: change.path });
			}
			if (overflow) {
				lines.push([span(`… +${chat.changes.length - show} más (/cambios)`, "dim")]);
				actions.push(null);
			}
		}
	}
	if (quotaRoom >= 2) {
		if (quotas.length > 0 && quotaRoom === 2) {
			lines.push([span("CUOTAS ACTIVAS", "title"), span("   /cuota", "dim")]);
			actions.push(null);
			lines.push([span(`… +${quotas.length} (/cuota)`, "dim")]);
			actions.push(null);
		} else {
			lines.push([], [span("CUOTAS ACTIVAS", "title"), span("   /cuota", "dim")]);
			actions.push(null, null);
			if (quotas.length === 0) {
				if (quotaRoom >= 3) {
					lines.push([span("Sin cuotas activas (/cuota).", "dim")]);
					actions.push(null);
				}
			} else {
				const itemRoom = quotaRoom - 2;
				const overflow = quotas.length > itemRoom;
				const show = overflow ? Math.max(0, itemRoom - 1) : quotas.length;
				const labelWidth = Math.min(14, Math.max(10, ...quotas.map((q) => podaTextWidth(q.label))));
				for (const quota of quotas.slice(0, show)) {
					const icon = quota.tone === "bad" ? "○ " : "● ";
					lines.push([
						span(icon, quota.tone),
						span(padColumns(cut(quota.label, labelWidth), labelWidth + 1), quota.tone === "bad" ? "dim" : "plain"),
						span(cut(quota.detail, Math.max(6, width - labelWidth - 4)), quota.tone === "good" ? "dim" : quota.tone),
					]);
					actions.push(null);
				}
				if (overflow) {
					lines.push([span(`… +${quotas.length - show} (/cuota)`, "dim")]);
					actions.push(null);
				}
			}
		}
	} else if (quotaRoom === 1) {
		if (quotas.length > 0) {
			lines.push([span(`… +${quotas.length} (/cuota)`, "dim")]);
			actions.push(null);
		} else {
			lines.push([span("CUOTAS ACTIVAS", "title"), span("   /cuota", "dim")]);
			actions.push(null);
		}
	}
	return lines;
}

function viewerLines(viewer: PodaViewer, width: number): Rows {
	const lines: Line[] = [];
	const meta: PodaPaneRow[] = [];
	for (const raw of viewer.lines) {
		wrap(raw, Math.max(10, width)).forEach((piece, index) => {
			const line: Line = [span(piece, raw.startsWith("+") ? "good" : raw.startsWith("-") ? "bad" : raw.startsWith("@@") ? "brain" : "plain")];
			lines.push(line);
			meta.push({ text: plainLine(line), gutter: 0, continues: index > 0 });
		});
	}
	return { lines, meta, calls: [] };
}

function pickerLines(picker: PodaPicker, rows: number, actions: (PodaHitAction | null)[] = [], width = 80): (Line | { readonly line: Line; readonly selected: true })[] {
	const head: Line[] = picker.filterable ? [[span("Buscar ", "dim"), span(picker.query, "agent"), span("▌", "title")], []] : [];
	const room = Math.max(1, rows - head.length - 2);
	const first = Math.max(0, Math.min(picker.index - Math.floor(room / 2), picker.items.length - room));
	// The label column is as wide as the longest label, with a space after it, as far as the window allows: a model name is read
	// whole. The details keep a little room only when some item has them.
	const longest = Math.max(18, ...picker.items.map((item) => podaTextWidth(item.label) + 2));
	const details = Math.max(0, ...picker.items.map((item) => podaTextWidth(item.detail)));
	// Never wider than the row itself (two columns go to the marker), so a narrow box clips nothing the cut kept.
	const available = Math.max(1, width - 2);
	const room2 = Math.min(available, Math.max(18, available - (details > 0 ? Math.min(details, 16) : 0)));
	const labelWidth = Math.min(longest, room2);
	for (const _ of head) actions.push(null);
	const items = picker.items.slice(first, first + room).map((item, offset) => {
		actions.push({ kind: "picker", id: item.id });
		const line: Line = [span(first + offset === picker.index ? "› " : "  ", "title"), span(padColumns(cutMiddle(item.label, labelWidth - 1), labelWidth), item.tone === "dim" ? "dim" : "plain"), span(item.detail, item.tone === "plain" ? "dim" : item.tone)];
		return first + offset === picker.index ? { line, selected: true as const } : line;
	});
	return [...head, ...(items.length > 0 ? items : [[span("Sin coincidencias.", "dim")] as Line]), [], [span(picker.hint, "dim")]];
}

function menuBox(menu: PodaMenu, width: number, rows: number, actions: (PodaHitAction | null)[] = []): string[] {
	const first = Math.max(0, Math.min(menu.index - Math.floor(rows / 2), menu.items.length - rows));
	for (let offset = 0; offset < rows && first + offset < menu.items.length; offset++) actions.push({ kind: "menu", value: menu.items[first + offset]!.value });
	const shown = menu.items.slice(first, first + rows);
	return box("", shown.map((item, offset) => {
		const line: Line = [span(item.value.padEnd(14), "title"), span(item.detail, "dim")];
		return first + offset === menu.index ? { line, selected: true as const } : line;
	}), width, shown.length + 2);
}

/** Rows of a pane that are visible, painted with the selection if it is in this pane. */
function visibleRows(rows: Rows, first: number, count: number, selection: PodaSelection | null, name: PodaPaneName, width: number): Line[] {
	return rows.lines.slice(first, first + count).map((line, offset) => {
		const range = selection && selection.pane !== "editor" && selection.pane === name ? selectedColumns(selection, first + offset) : null;
		return range ? highlight(line, range[0], range[1], width) : line;
	});
}

/** A row as the screen shows it: a row cut by the width is copied as it is seen, never with what was hidden. */
const shownAs = (row: PodaPaneRow, width: number): PodaPaneRow => (podaTextWidth(row.text) > width ? { ...row, text: cut(row.text, width) } : row);

/** Body rows start one row below the top bar; content rows start one more, under the border of their box. */
const BODY_TOP = 1;

function progressRow(progress: PodaProgress, nowMs: number, width: number): string {
	const elapsed = duration(Math.max(0, nowMs - progress.startedAt));
	const more = progress.kind === "agent" && progress.more > 0 ? ` +${progress.more}` : "";
	const max = Math.max(1, width - 1);
	if (progress.kind === "agent" && progress.advance?.trim()) {
		const base = cleanPodaText(redactSecretsInText(`● ${progress.slot}${more}  ${elapsed}`));
		const advance = cleanPodaText(redactSecretsInText(progress.advance.replace(/\s+/g, " ").trim()));
		const advanceAge = duration(Math.max(0, nowMs - (progress.advanceAt ?? progress.startedAt)));
		const activityAge = duration(Math.max(0, nowMs - (progress.lastActivityAt ?? progress.startedAt)));
		const before = `${base} · avance: `;
		const after = ` (hace ${advanceAge}) · actividad hace ${activityAge}`;
		const room = max - podaTextWidth(before) - podaTextWidth(after);
		let line: string;
		if (room > 0) {
			const text = podaTextWidth(advance) <= room ? advance : cut(advance, room);
			line = `${before}${text}${after}`;
		} else {
			const tagged = `${base} · avance hace ${advanceAge} · actividad hace ${activityAge}`;
			const noAdvance = `${base} · actividad hace ${activityAge}`;
			line = podaTextWidth(tagged) <= max ? tagged : noAdvance;
		}
		return paint([span(" ", "dim"), span(cut(cleanPodaText(line), max), "dim")], width);
	}
	const detail =
		progress.kind === "agent"
			? ` · ${progress.action ?? "sin acción aún"} · hace ${duration(Math.max(0, nowMs - (progress.lastActivityAt ?? progress.startedAt)))}`
			: progress.text
				? ` · ${progress.text}`
				: " · trabajando…";
	const line = redactSecretsInText(`● ${progress.slot}${more}  ${elapsed}${detail}`);
	return paint([span(" ", "dim"), span(cut(cleanPodaText(line), max), "dim")], width);
}

function chatScreen(state: PodaTerminalState, width: number, height: number, layout: PodaLayout): string[] {
	const { chat } = state;
	const wanted = chat.inspector.fleetOpen ? Math.max(50, Math.floor(width * 0.4)) : Math.max(34, Math.floor(width * 0.3));
	const sideWidth = chat.inspector.visible && width >= 100 ? Math.min(wanted, width - 52) : 0;
	const mainWidth = width - sideWidth;
	const rendered = inputRows(chat.editor, width - 7, Math.min(4, Math.max(1, height - 12)), chat.secretInput, chat.insights ? chat.suggestion : null, chat.selection);
	const typed = rendered.lines;
	const cli = chat.clis.find((item) => item.name === chat.orchestrator.cli);
	const scrolled = !chat.picker && !chat.viewer && (typeof chat.scrollBase === "number" || chat.scroll > 0);
	const leftChips: readonly (readonly [string, Color, PodaHitAction | null])[] = [
		["[ ", "dim", null], [chat.orchestrator.model, "brain", { kind: "chip", chip: "model" }], [" ▾ ]  ", "dim", null],
		["[ ⚡", "dim", { kind: "chip", chip: "effort" }], [chat.orchestrator.effort, "warn", { kind: "chip", chip: "effort" }], [" ▾ ]  ", "dim", null],
		[chat.agent ? `@${chat.agent}` : "@ Agente", chat.agent ? "agent" : "dim", { kind: "chip", chip: "agent" }],
	];
	const rightChips: readonly (readonly [string, Color, PodaHitAction | null])[] = scrolled
		? [["[ ↓ Al final ]", "agent", { kind: "scroll_bottom" }]]
		: [["/ comandos", "dim", null]];
	const innerEditorWidth = Math.max(20, width - 4);
	const leftChipWidth = leftChips.reduce((sum, [text]) => sum + podaTextWidth(text), 0);
	const rightChipWidth = rightChips.reduce((sum, [text]) => sum + podaTextWidth(text), 0);
	const chipGap = Math.max(2, innerEditorWidth - leftChipWidth - rightChipWidth);
	const showRightChips = leftChipWidth + 2 + rightChipWidth <= innerEditorWidth;
	const chips: Line = [
		...leftChips.map(([text, color]) => span(text, color)),
		...(showRightChips ? [span(" ".repeat(chipGap), "dim"), ...rightChips.map(([text, color]) => span(text, color))] : []),
	];
	const title = chat.secretInput ? "Eso parece una clave: no se enviará. Bórralo y registra la clave con /claves" : chat.agent ? `Mensaje para @${chat.agent} · /principal para volver` : "Escribe una tarea, / para comandos o @ para elegir agente…";
	const editorMeta = rendered.meta;
	const editor = box(title, [...typed, [], chips], width, typed.length + 4);
	const contextWindow = resolveContextWindow({
		context: chat.context,
		reportedLimit: chat.contextLimit ?? null,
		modelId: chat.contextModel ?? null,
		configuredModel: chat.orchestrator.model,
	});
	const ctxPct = contextWindow.percent;
	const ctxColor: Color = ctxPct === null ? "dim" : ctxPct >= 85 ? "bad" : ctxPct >= 65 ? "warn" : "dim";
	const cachePct = chat.context && chat.context > 0 && typeof chat.cacheTokens === "number" && chat.cacheTokens >= 0
		? Math.min(100, Math.round((chat.cacheTokens / chat.context) * 100))
		: null;
	const stripLeft: Line = [
		span(" ▸ ", "title"), span(chat.orchestrator.cli, "agent"), span(" ▾ ", "dim"), span("│ ", "dim"),
		span(cli?.clean ? "● Stock" : "○ sin cápsula", cli?.clean ? "good" : "warn"), span(" │ ", "dim"), span("▣ idu_do", "brain"),
	];
	const limitText = contextWindow.limit !== null ? ` / ${formatContextLimit(contextWindow.limit)}` : "";
	const stripRight: Line = chat.context === null
		? []
		: [
				span(ctxPct === null ? `≈ ${compact(chat.context)} tok · límite sin confirmar` : `≈ ${compact(chat.context)}${limitText} tok · ${ctxPct} %`, ctxColor),
				...(cachePct !== null ? [span(" · ", "dim"), span(`${cachePct}% cache`, cachePct >= 50 ? "good" : "dim")] : []),
				span(" ", "dim"),
			];
	const stripLeftW = stripLeft.reduce((sum, part) => sum + podaTextWidth(part.text), 0);
	const stripRightW = stripRight.reduce((sum, part) => sum + podaTextWidth(part.text), 0);
	const stripGap = Math.max(2, width - stripLeftW - stripRightW);
	const strip = paint(
		stripRight.length > 0 && stripLeftW + 2 + stripRightW <= width
			? [...stripLeft, span(" ".repeat(stripGap), "dim"), ...stripRight]
			: [...stripLeft, ...(stripRight.length > 0 ? [span("  ", "dim"), ...stripRight] : [])],
		width,
	);
	// One fixed row always kept, empty when nothing works, so the conversation below never changes height (no flicker).
	const progressLine = [chat.progress ? progressRow(chat.progress, state.nowMs, width) : paint([], width)];
	const recapLine = chat.insights && chat.recap ? [paint([span(" ◇ ", "brain"), span(cut(cleanPodaText(chat.recap), Math.max(10, width - 4)), "dim")], width)] : [];
	// The menu takes what is left after the editor, the strip, the progress row, optional recap and a conversation box of at least three rows.
	const roomForMenu = height - editor.length - 1 - progressLine.length - recapLine.length - 3 - 2;
	const menuActions: (PodaHitAction | null)[] = [];
	const popup = chat.menu && chat.menu.items.length > 0 && roomForMenu >= 1 ? menuBox(chat.menu, width, Math.min(7, chat.menu.items.length, roomForMenu), menuActions) : [];
	const bodyHeight = height - editor.length - 1 - progressLine.length - recapLine.length - popup.length;
	const rows = bodyHeight - 2;
	const contentTop = BODY_TOP + 1;
	const addHits = (actions: readonly (PodaHitAction | null)[], top: number, left: number, hitWidth: number): void => {
		actions.forEach((action, index) => {
			if (action && index < rows + 8) layout.hits.push({ row: top + index, col: left, width: hitWidth, action });
		});
	};
	let main: string[];
	if (chat.picker) {
		const actions: (PodaHitAction | null)[] = [];
		main = box(chat.picker.title, pickerLines(chat.picker, rows, actions, mainWidth - 4), mainWidth, bodyHeight);
		addHits(actions.slice(0, rows), contentTop, 2, mainWidth - 4);
	} else if (chat.viewer) {
		const shown = viewerLines(chat.viewer, mainWidth - 4);
		const stop = Math.max(Math.min(rows, shown.lines.length), shown.lines.length - chat.viewer.scroll);
		const first = Math.max(0, stop - rows);
		main = box(`${chat.viewer.title}   Esc volver${chat.viewer.runId ? " · c detener" : ""}`, visibleRows(shown, first, rows, chat.selection, "viewer", mainWidth - 4), mainWidth, bodyHeight);
		layout.panes.push({ name: "viewer", top: contentTop, left: 2, width: mainWidth - 4, height: rows, first, rows: shown.meta.map((row) => shownAs(row, mainWidth - 4)) });
	} else {
		const all = chatLines(chat, state.nowMs, mainWidth - 4);
		const anchored = typeof chat.scrollBase === "number";
		const fromEnd = anchored ? all.lines.length - chat.scrollBase! + chat.scroll : chat.scroll;
		const end = Math.max(Math.min(rows, all.lines.length), Math.min(all.lines.length, all.lines.length - fromEnd));
		const first = Math.max(0, end - rows);
		const baseTitle = `Terminal lista / ${chat.orchestrator.model}`;
		const jumpHint = scrolled ? "  [↓ Al final · Fin/AvPág]" : "";
		main = box(`${baseTitle}${jumpHint}`, visibleRows(all, first, rows, chat.selection, "chat", mainWidth - 4), mainWidth, bodyHeight);
		for (const header of all.calls) {
			if (header.line >= first && header.line < first + rows) {
				layout.hits.push({ row: contentTop + header.line - first, col: 2, width: mainWidth - 4, action: { kind: "calls", key: header.key } });
			}
		}
		if (scrolled) {
			const labelCol = 2 + podaTextWidth(`${baseTitle}  `);
			const labelWidth = podaTextWidth("[↓ Al final · Fin/AvPág]");
			if (labelCol + labelWidth < mainWidth) {
				layout.hits.push({ row: BODY_TOP, col: labelCol, width: labelWidth, action: { kind: "scroll_bottom" } });
			}
		}
		layout.panes.push({ name: "chat", top: contentTop, left: 2, width: mainWidth - 4, height: rows, first, rows: all.meta });
	}
	let side: string[] | null = null;
	if (sideWidth > 0) {
		const actions: (PodaHitAction | null)[] = [];
		const lines = inspector(chat, state.nowMs, sideWidth - 4, rows, actions);
		const meta = lines.map((line) => shownAs({ text: plainLine(line), gutter: 0, continues: false }, sideWidth - 4));
		side = box("Inspector", visibleRows({ lines, meta, calls: [] }, 0, rows, chat.selection, "side", sideWidth - 4), sideWidth, bodyHeight);
		addHits(actions.slice(0, rows), contentTop, mainWidth + 2, sideWidth - 4);
		layout.panes.push({ name: "side", top: contentTop, left: mainWidth + 2, width: sideWidth - 4, height: rows, first: 0, rows: meta });
	}
	addHits(menuActions, BODY_TOP + bodyHeight + 1, 2, width - 4);
	const stripRow = BODY_TOP + bodyHeight + popup.length;
	const editorTextTop = stripRow + 1 + progressLine.length + recapLine.length + 1;
	if (!chat.secretInput && typed.length > 0) {
		layout.panes.push({
			name: "editor",
			top: editorTextTop,
			left: 2,
			width: innerEditorWidth,
			height: typed.length,
			first: 0,
			rows: editorMeta.map((row) => shownAs(row, innerEditorWidth)),
			editor: rendered.geometry,
		});
	}
	layout.hits.push({ row: stripRow, col: 0, width: 3 + podaTextWidth(chat.orchestrator.cli) + 3, action: { kind: "chip", chip: "cli" } });
	let col = 2;
	const chipsRow = editorTextTop + typed.length + 1;
	for (const [text, , action] of leftChips) {
		const w = podaTextWidth(text);
		if (action) layout.hits.push({ row: chipsRow, col, width: w, action });
		col += w;
	}
	if (showRightChips) {
		let rCol = 2 + leftChipWidth + chipGap;
		for (const [text, , action] of rightChips) {
			const w = podaTextWidth(text);
			if (action) layout.hits.push({ row: chipsRow, col: rCol, width: w, action });
			rCol += w;
		}
	}
	return [...(side ? main.map((line, row) => line + side![row]!) : main), ...popup, strip, ...progressLine, ...recapLine, ...editor];
}

export const PODA_MIN_SIZE = Object.freeze({ width: 60, height: 16 });

/** A screen that never throws: if drawing fails, the terminal still shows why instead of closing. */
export function renderPodaTerminalSafely(state: PodaTerminalState, size: { readonly width: number; readonly height: number }, layout?: PodaLayout): string[] {
	try {
		return renderPodaTerminal(state, size, layout);
	} catch (err) {
		const width = Math.max(1, size.width);
		return Array.from({ length: Math.max(1, size.height) }, (_, row) => paint([span(row === 0 ? ` Error al dibujar la pantalla: ${err instanceof Error ? err.message : String(err)}` : "", "bad")], width));
	}
}

export function renderPodaTerminal(state: PodaTerminalState, size: { readonly width: number; readonly height: number }, layout: PodaLayout = newPodaLayout()): string[] {
	const { width, height } = size;
	layout.hits.length = 0;
	layout.panes.length = 0;
	if (width < PODA_MIN_SIZE.width || height < PODA_MIN_SIZE.height) {
		return Array.from({ length: Math.max(1, height) }, (_, row) => paint([span(row === 0 ? ` Agranda la ventana: mínimo ${PODA_MIN_SIZE.width} × ${PODA_MIN_SIZE.height}, ahora ${width} × ${height}` : "", "warn")], Math.max(1, width)));
	}
	const live = state.live && (state.live.status === "running" || state.live.status === "preparing") ? state.live : null;
	const missing = state.keys.filter((key) => !key.registeredAt).length;
	const place = state.chat.workspace;
	const context = state.chat.context ?? 0;
	const topContext = resolveContextWindow({
		context: state.chat.context,
		reportedLimit: state.chat.contextLimit ?? null,
		modelId: state.chat.contextModel ?? null,
		configuredModel: state.chat.orchestrator.model,
	});
	const cells = context > 0 && topContext.limit !== null && topContext.percent !== null ? Math.max(1, Math.min(8, Math.round((context / topContext.limit) * 8))) : 0;
	const top = paint([
		span(" ◆ PODA ", "title"),
		span(`/ ${place.dir.replace(homedir(), "~")}`, "dim"),
		span(place.branch ? `  ⎇ ${place.branch}` : "", "dim"),
		span("   "),
		span(state.chat.pending ? `● ${state.chat.pending.slot} trabajando` : live ? `● misión en marcha: ${live.title}` : "○ en reposo", state.chat.pending || live ? "agent" : "dim"),
		span("   "),
		span(missing === 0 ? "✓ clave" : "○ falta la clave (/claves)", missing === 0 ? "good" : "warn"),
		span(`   $${state.chat.cost.toFixed(2)}`, "good"),
		span(`   Contexto ${"▮".repeat(cells)}${"▯".repeat(8 - cells)}`, "dim"),
	], width);
	const bodyHeight = height - 3;
	const screen = state.screen;
	const body =
		screen.name === "chat" ? chatScreen(state, width, bodyHeight, layout)
		: screen.name === "mission" && state.view ? missionScreen(state, state.view, width, bodyHeight)
		: screen.name === "keys" ? keysScreen(state, width, bodyHeight)
		: screen.name === "key-entry" ? keyEntryScreen(screen.length, width, bodyHeight)
		: screen.name === "approve" ? approveScreen(screen, width, bodyHeight)
		: homeScreen(state, width, bodyHeight);
	return [top, ...body, paint([span(` ${state.notice ?? ""}`, "warn")], width), paint([span(` ${HELP[screen.name]}`, "dim")], width)];
}
