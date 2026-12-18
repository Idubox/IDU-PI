/**
 * PODA terminal — drawing. Pure: a state and a size give the lines of the screen.
 *
 * Look kept from the decisions of the observer: very dark navy background, thin
 * violet borders, about 70 % for the work and 30 % for the side panel.
 */
import { homedir } from "node:os";
import type { PodaAgentInfo } from "./agents.js";
import type { PodaEditor } from "./chat.js";
import { buildSplash, DUCK_WIDTH, splashScale, type Rgb } from "./duck.js";
import type { PodaChange, PodaRunInfo } from "./info.js";
import type { PodaCliInfo, PodaOrchestratorConfig } from "./orchestrator.js";
import { formatPodaNumber, type PodaMissionStatus, type PodaMissionView, type PodaPreparedMission, type PodaRecordedMission, type PodaTone } from "./model.js";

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
}

export interface PodaPickerItem {
	readonly id: string;
	readonly label: string;
	readonly detail: string;
	readonly tone: "good" | "warn" | "dim" | "plain";
}

/** A list to choose from, drawn in place of the conversation. */
export interface PodaPicker {
	readonly kind: "cli" | "model" | "effort" | "fleet" | "runs" | "changes" | "sessions";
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

export interface PodaChatState {
	readonly entries: readonly PodaChatEntry[];
	/** A session that has not begun: the duck swims and PODA appears. */
	readonly fresh: boolean;
	readonly splashAt: number;
	readonly inspector: PodaInspector;
	readonly runs: readonly PodaRunInfo[];
	readonly changes: readonly PodaChange[];
	/** The last reading of the changes failed: what is shown may be old. */
	readonly changesStale: boolean;
	/** What the CLIs reported it cost, in dollars of the API. Not what the plan charged. */
	readonly cost: number;
	/** The orchestrator may delegate to agents that write in the folder. Only the user turns it on. */
	readonly allowWrite: boolean;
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
	readonly workspace: { readonly dir: string; readonly branch: string | null };
	readonly pending: { readonly slot: string; readonly startedAt: number; readonly bytes: number } | null;
	/** Lines up from the end of the conversation. */
	readonly scroll: number;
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
	for (const part of line) {
		if (left <= 0) break;
		const value = cut(cleanPodaText(part.text), left);
		out += (part.bg ? `\x1b[48;2;${part.bg.join(";")}m` : "") + (part.rgb ? `\x1b[38;2;${part.rgb.join(";")}m` : COLORS[part.color]) + value + (part.bg ? background : "");
		left -= podaTextWidth(value);
	}
	return `${out}${" ".repeat(Math.max(0, left))}${RESET}`;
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
	chat: "/ Comandos   @ Flota   Alt+T Terminal   Alt+M Modelo   Alt+A Agentes   Alt+B Panel   Shift+Tab Esfuerzo   Ctrl+C cancelar",
	home: "↑↓ elegir   ←→ lista   Enter abrir   e ensayo sin gasto   v ver la que corre   k claves   r actualizar   Esc volver a la conversación   q salir",
	mission: "↑↓ mover   t eventos técnicos   c cancelar la misión   Esc volver   q salir",
	keys: "Enter registrar o cambiar   x borrar   Esc volver a la conversación",
	"key-entry": "Enter guardar   Esc cancelar",
	approve: "Tab confirmar la recarga   Enter lanzar   Esc volver",
};


const CHAT_KINDS: Readonly<Record<PodaChatEntry["kind"], { readonly who: Color; readonly text: Color }>> = {
	user: { who: "title", text: "plain" },
	agent: { who: "agent", text: "plain" },
	system: { who: "dim", text: "dim" },
	error: { who: "bad", text: "bad" },
	tool: { who: "brain", text: "dim" },
};

export const PODA_CONTEXT_LIMIT = 200_000;

function compact(tokens: number): string {
	return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}K` : String(tokens);
}

function splashLines(width: number, nowMs: number, startedAt: number): Line[] {
	const art = Math.min(width, 96);
	if (splashScale(art) === null) return [];
	const pad = " ".repeat(Math.max(0, Math.floor((width - art) / 2)));
	return buildSplash(art, nowMs - startedAt).map((row): Line => [span(pad), ...row.map((cell): Span => ({ text: cell.char, color: "plain", ...(cell.fg ? { rgb: cell.fg } : {}), ...(cell.bg ? { bg: cell.bg } : {}) }))]);
}

function chatLines(chat: PodaChatState, nowMs: number, width: number): Line[] {
	const textWidth = Math.max(10, width - 20);
	const lines: Line[] = chat.fresh ? [...splashLines(width, nowMs, chat.splashAt), []] : [];
	for (const entry of chat.entries) {
		const colors = CHAT_KINDS[entry.kind];
		const pieces = entry.text.split(/\r?\n/).flatMap((paragraph) => wrap(paragraph, textWidth));
		pieces.forEach((piece, index) => {
			lines.push([span(index === 0 ? `${localTime(entry.at)} ` : " ".repeat(9), "dim"), span((index === 0 ? (entry.kind === "tool" ? "↳" : entry.who) : "").padEnd(10), colors.who), span(piece, colors.text)]);
		});
	}
	if (chat.pending) {
		const seconds = Math.max(0, Math.round((nowMs - chat.pending.startedAt) / 1000));
		const size = chat.pending.bytes > 0 ? ` · ${(chat.pending.bytes / 1024).toFixed(1)} KB` : "";
		lines.push([span(`${localTime(new Date(nowMs).toISOString())} `, "dim"), span(chat.pending.slot.padEnd(10), "agent"), span(`trabajando… ${seconds} s${size}`, "dim")]);
	}
	return lines;
}

/** The text with a cursor, in rows of a fixed width. A long text shows the rows around the cursor. */
function inputRows(editor: PodaEditor, width: number, maxRows: number, hidden: boolean): Line[] {
	const chars = Array.from(hidden ? "•".repeat(Array.from(editor.text).length) : cleanPodaText(editor.text));
	const at = Math.max(0, Math.min(editor.cursor, chars.length));
	const rows: string[] = [];
	let row = "";
	let used = 0;
	let cursorRow = 0;
	const put = (char: string, isCursor: boolean): void => {
		if (used + charWidth(char) > width) {
			rows.push(row);
			row = "";
			used = 0;
		}
		if (isCursor) cursorRow = rows.length;
		row += char;
		used += charWidth(char);
	};
	chars.slice(0, at).forEach((char) => put(char, false));
	put("▌", true);
	chars.slice(at).forEach((char) => put(char, false));
	rows.push(row);
	const first = Math.max(0, Math.min(cursorRow - maxRows + 1, rows.length - maxRows));
	return rows.slice(first, first + maxRows).map((text, index) => [span(first + index === 0 ? "❯ " : "  ", "title"), span(text)]);
}

const CLEAN_FACTS = (clean: boolean): Line[] =>
	clean
		? [[span("Acceso       ", "dim"), span("idu_do", "brain")], [span("MCP externos ", "dim"), span("0")], [span("Skills·plugins", "dim"), span(" 0 · 0")], [span("Memoria      ", "dim"), span("0")], [span("Archivos y terminal: ninguno", "dim")]]
		: [[span("PODA todavía no sabe dejar", "warn")], [span("esta CLI limpia. No se abre.", "warn")]];

const elapsedShort = (iso: string, nowMs: number): string => {
	const seconds = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
	return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`;
};

function inspector(chat: PodaChatState, nowMs: number, width: number, rows: number): Line[] {
	const cli = chat.clis.find((item) => item.name === chat.orchestrator.cli);
	const clean = cli?.clean === true;
	const working = chat.runs.filter((run) => run.status === "running" || run.status === "pending");
	const head: Line[] = [
		[span("ORQUESTADOR ", "title"), span(clean ? "● Stock" : "○ sin cápsula", clean ? "good" : "warn")],
		[span("Terminal  ", "dim"), span(chat.orchestrator.cli, "agent")],
		[span("Agente    ", "dim"), span(chat.orchestrator.profile)],
		[span("Modelo    ", "dim"), span(chat.orchestrator.model, "brain")],
		[span("Esfuerzo  ", "dim"), span(chat.orchestrator.effort, "warn")],
		[span(clean ? "Cápsula: idu_do · 0 MCP · 0 skills" : "Cápsula: no se abre", clean ? "dim" : "warn")],
		[span("Delegar    ", "dim"), span(chat.allowWrite ? "puede escribir" : "solo leer", chat.allowWrite ? "warn" : "good"), span("  /escritura", "dim")],
		[],
		[span(`TRABAJANDO  ${working.length}`, "title"), span(working.length > 0 ? "   Alt+A abrir" : "", "dim")],
		...(working.length === 0 ? [[span("Nadie por ahora.", "dim")] as Line] : working.slice(0, 5).map((run): Line => [span("● ", "good"), span(run.slot.padEnd(10), "agent"), span(cut(run.harness, 12).padEnd(12), "dim"), span(` ${elapsedShort(run.startedAt, nowMs)}`, "dim")])),
		[],
	];
	const fold = (open: boolean, label: string, count: number, key: string, note = ""): Line => [span(open ? "▾ " : "▸ ", "title"), span(`${label}  ${count}`, "title"), span(note ? `  ${note}` : "", "warn"), span(`   ${key}`, "dim")];
	const lines: Line[] = [...head, fold(chat.inspector.changesOpen, "CAMBIOS", chat.changes.length, "/cambios", chat.changesStale ? "⚠ sin leer git" : "")];
	if (chat.inspector.changesOpen) {
		if (chat.changes.length === 0) lines.push([span("Sin archivos modificados.", "dim")]);
		for (const change of chat.changes.slice(0, 12)) lines.push([span(change.status.padEnd(3), change.status.includes("?") ? "warn" : "good"), span(cut(change.path, Math.max(8, width - 14))), span(change.added === null ? "" : ` +${change.added} -${change.removed}`, "dim")]);
	}
	lines.push([], fold(chat.inspector.fleetOpen, "FLOTA IDU-PI", chat.agents.length, "Alt+F"));
	if (chat.inspector.fleetOpen) {
		const room = Math.max(1, rows - lines.length - 1);
		const scroll = Math.max(0, Math.min(chat.inspector.scroll, chat.agents.length - room));
		const slotWidth = 10;
		const cliWidth = 12;
		lines.push([span(`${"agente".padEnd(slotWidth)} ${"CLI".padEnd(cliWidth)} modelo`, "dim")]);
		for (const agent of chat.agents.slice(scroll, scroll + room - 1)) {
			const here = agent.slot === chat.agent;
			lines.push([span(here ? "●" : " ", here ? "agent" : "dim"), span(agent.slot.slice(0, slotWidth - 1).padEnd(slotWidth - 1), here ? "agent" : "plain"), span(` ${cut(agent.harness, cliWidth).padEnd(cliWidth)} `, "dim"), span(cut(agent.model, Math.max(6, width - slotWidth - cliWidth - 4)), "brain"), span(agent.canWrite ? " +" : "", "warn")]);
		}
		if (chat.agents.length > room - 1) lines.push([span(`${scroll + 1}-${Math.min(chat.agents.length, scroll + room - 1)} de ${chat.agents.length}   Alt+↑↓ desplaza`, "dim")]);
	}
	return lines;
}

function viewerLines(viewer: PodaViewer, width: number): Line[] {
	return viewer.lines.flatMap((line) => wrap(line, Math.max(10, width)).map((piece): Line => [span(piece, piece.startsWith("+") ? "good" : piece.startsWith("-") ? "bad" : piece.startsWith("@@") ? "brain" : "plain")]));
}

function pickerLines(picker: PodaPicker, rows: number): (Line | { readonly line: Line; readonly selected: true })[] {
	const head: Line[] = picker.filterable ? [[span("Buscar ", "dim"), span(picker.query, "agent"), span("▌", "title")], []] : [];
	const room = Math.max(1, rows - head.length - 2);
	const first = Math.max(0, Math.min(picker.index - Math.floor(room / 2), picker.items.length - room));
	// The label column is as wide as the longest label, with a space after it.
	const labelWidth = Math.min(34, Math.max(18, ...picker.items.map((item) => podaTextWidth(item.label) + 2)));
	const items = picker.items.slice(first, first + room).map((item, offset) => {
		const line: Line = [span(first + offset === picker.index ? "› " : "  ", "title"), span(cut(item.label, labelWidth - 1).padEnd(labelWidth), item.tone === "dim" ? "dim" : "plain"), span(item.detail, item.tone === "plain" ? "dim" : item.tone)];
		return first + offset === picker.index ? { line, selected: true as const } : line;
	});
	return [...head, ...(items.length > 0 ? items : [[span("Sin coincidencias.", "dim")] as Line]), [], [span(picker.hint, "dim")]];
}

function menuBox(menu: PodaMenu, width: number, rows: number): string[] {
	const first = Math.max(0, Math.min(menu.index - Math.floor(rows / 2), menu.items.length - rows));
	const shown = menu.items.slice(first, first + rows);
	return box("", shown.map((item, offset) => {
		const line: Line = [span(item.value.padEnd(14), "title"), span(item.detail, "dim")];
		return first + offset === menu.index ? { line, selected: true as const } : line;
	}), width, shown.length + 2);
}

function chatScreen(state: PodaTerminalState, width: number, height: number): string[] {
	const { chat } = state;
	const wanted = chat.inspector.fleetOpen ? Math.max(50, Math.floor(width * 0.4)) : Math.max(34, Math.floor(width * 0.3));
	const sideWidth = chat.inspector.visible && width >= 100 ? Math.min(wanted, width - 52) : 0;
	const mainWidth = width - sideWidth;
	const typed = inputRows(chat.editor, width - 8, Math.min(4, Math.max(1, height - 12)), chat.secretInput);
	const cli = chat.clis.find((item) => item.name === chat.orchestrator.cli);
	const chips: Line = [
		span("[ ", "dim"), span(chat.orchestrator.model, "brain"), span(" ▾ ]  [ ⚡", "dim"), span(chat.orchestrator.effort, "warn"), span(" ▾ ]  ", "dim"),
		span(chat.agent ? `@${chat.agent}` : "@ Agente", chat.agent ? "agent" : "dim"),
	];
	const title = chat.secretInput ? "Eso parece una clave: no se enviará. Bórralo y registra la clave con /claves" : chat.agent ? `Mensaje para @${chat.agent} · /principal para volver` : "Escribe una tarea, / para comandos o @ para elegir agente…";
	const editor = box(title, [...typed, chips], width, typed.length + 3);
	const strip = paint([
		span(" ▸ ", "title"), span(chat.orchestrator.cli, "agent"), span(" ▾ ", "dim"), span("│ ", "dim"),
		span(cli?.clean ? "● Stock" : "○ sin cápsula", cli?.clean ? "good" : "warn"), span(" │ ", "dim"), span("▣ idu_do", "brain"),
		span(chat.context === null ? "" : `     ≈ ${compact(chat.context)} tok · ${Math.max(1, Math.ceil((chat.context / PODA_CONTEXT_LIMIT) * 100))} %`, "dim"),
	], width);
	// The menu takes what is left after the editor, the strip and a conversation box of at least four rows.
	const roomForMenu = height - editor.length - 1 - 4 - 2;
	const popup = chat.menu && chat.menu.items.length > 0 && roomForMenu >= 1 ? menuBox(chat.menu, width, Math.min(7, chat.menu.items.length, roomForMenu)) : [];
	const bodyHeight = height - editor.length - 1 - popup.length;
	const rows = bodyHeight - 2;
	const lines = chatLines(chat, state.nowMs, mainWidth - 4);
	const end = Math.max(Math.min(rows, lines.length), lines.length - chat.scroll);
	let main: string[];
	if (chat.picker) {
		main = box(chat.picker.title, pickerLines(chat.picker, rows), mainWidth, bodyHeight);
	} else if (chat.viewer) {
		const shown = viewerLines(chat.viewer, mainWidth - 4);
		const stop = Math.max(Math.min(rows, shown.length), shown.length - chat.viewer.scroll);
		main = box(`${chat.viewer.title}   Esc volver${chat.viewer.runId ? " · c detener" : ""}`, shown.slice(Math.max(0, stop - rows), stop), mainWidth, bodyHeight);
	} else {
		main = box(`Terminal lista / ${chat.orchestrator.model}${chat.scroll > 0 ? "  (AvPág para volver al final)" : ""}`, lines.slice(Math.max(0, end - rows), end), mainWidth, bodyHeight);
	}
	const side = sideWidth === 0 ? null : box("Inspector", inspector(chat, state.nowMs, sideWidth - 4, rows), sideWidth, bodyHeight);
	return [...(side ? main.map((line, row) => line + side[row]!) : main), ...popup, strip, ...editor];
}

export const PODA_MIN_SIZE = Object.freeze({ width: 60, height: 16 });

/** A screen that never throws: if drawing fails, the terminal still shows why instead of closing. */
export function renderPodaTerminalSafely(state: PodaTerminalState, size: { readonly width: number; readonly height: number }): string[] {
	try {
		return renderPodaTerminal(state, size);
	} catch (err) {
		const width = Math.max(1, size.width);
		return Array.from({ length: Math.max(1, size.height) }, (_, row) => paint([span(row === 0 ? ` Error al dibujar la pantalla: ${err instanceof Error ? err.message : String(err)}` : "", "bad")], width));
	}
}

export function renderPodaTerminal(state: PodaTerminalState, size: { readonly width: number; readonly height: number }): string[] {
	const { width, height } = size;
	if (width < PODA_MIN_SIZE.width || height < PODA_MIN_SIZE.height) {
		return Array.from({ length: Math.max(1, height) }, (_, row) => paint([span(row === 0 ? ` Agranda la ventana: mínimo ${PODA_MIN_SIZE.width} × ${PODA_MIN_SIZE.height}, ahora ${width} × ${height}` : "", "warn")], Math.max(1, width)));
	}
	const live = state.live && (state.live.status === "running" || state.live.status === "preparing") ? state.live : null;
	const missing = state.keys.filter((key) => !key.registeredAt).length;
	const place = state.chat.workspace;
	const context = state.chat.context ?? 0;
	const cells = context > 0 ? Math.max(1, Math.min(8, Math.round((context / PODA_CONTEXT_LIMIT) * 8))) : 0;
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
		screen.name === "chat" ? chatScreen(state, width, bodyHeight)
		: screen.name === "mission" && state.view ? missionScreen(state, state.view, width, bodyHeight)
		: screen.name === "keys" ? keysScreen(state, width, bodyHeight)
		: screen.name === "key-entry" ? keyEntryScreen(screen.length, width, bodyHeight)
		: screen.name === "approve" ? approveScreen(screen, width, bodyHeight)
		: homeScreen(state, width, bodyHeight);
	return [top, ...body, paint([span(` ${state.notice ?? ""}`, "warn")], width), paint([span(` ${HELP[screen.name]}`, "dim")], width)];
}
