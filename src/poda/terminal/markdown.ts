/**
 * PODA terminal — the Markdown that models write, as rows of a terminal.
 *
 * Headings, bold, code, quotes, lists, rules and tables are drawn with colors and lines instead of their marks, so an answer
 * reads as a document and not as a soup of asterisks and pipes. Only what models use is read: no HTML, no nesting beyond lists.
 * The width of text is measured by the caller, which knows how its terminal draws each character.
 */

export type PodaMarkStyle =
	| "plain"
	| "strong"
	| "em"
	| "code"
	| "heading"
	| "link"
	| "url"
	| "quote"
	| "bar"
	| "bullet"
	| "border"
	| "head";

export interface PodaMarkSegment {
	readonly text: string;
	readonly style: PodaMarkStyle;
}

export interface PodaMarkRow {
	readonly segments: readonly PodaMarkSegment[];
	/** The row goes on the one above: the same paragraph, cut by the width. */
	readonly continues: boolean;
	/** Cut inside a word, not between words: code that did not fit. Copied back with nothing between, after its indent. */
	readonly hard?: number;
}

type Measure = (text: string) => number;

/**
 * Inline marks: code first, so that what is inside it is never read as a mark. Every span is bounded: a mark that never
 * closes is looked for only that far, so a long line full of open marks costs a line's time, not its square.
 */
const INLINE = /(`{1,3})([^`]{1,1000}?)\1|\*\*(?=\S)(.{1,1000}?)(?<=\S)\*\*|__(?=\S)(.{1,1000}?)(?<=\S)__|\[([^\]\n]{1,200})\]\(([^)\s]{1,400})\)|(?<![*\w])\*(?=[^\s*])([^*\n]{1,200}?)(?<=[^\s*])\*(?![*\w])/g;

/** The segments of a line of text: its marks become styles. */
export function inlineSegments(text: string, base: PodaMarkStyle = "plain"): PodaMarkSegment[] {
	const out: PodaMarkSegment[] = [];
	const push = (value: string, style: PodaMarkStyle): void => {
		if (!value) return;
		const last = out.at(-1);
		if (last && last.style === style) out[out.length - 1] = { text: last.text + value, style };
		else out.push({ text: value, style });
	};
	let at = 0;
	for (const match of text.matchAll(INLINE)) {
		push(text.slice(at, match.index), base);
		if (match[2] !== undefined) push(match[2], "code");
		else if (match[3] !== undefined || match[4] !== undefined) {
			// What is inside keeps its own marks: code in bold is still code.
			for (const part of inlineSegments(match[3] ?? match[4]!, base === "heading" || base === "head" ? base : "strong")) push(part.text, part.style);
		} else if (match[5] !== undefined) {
			push(match[5], "link");
			// A link whose text is its address says it once.
			const bare = (value: string): string => value.replace(/^[a-z]+:\/\//i, "").replace(/\/$/, "").toLowerCase();
			if (bare(match[6]!) !== bare(match[5])) push(` (${match[6]})`, "url");
		} else push(match[7]!, base === "quote" ? "quote" : "em");
		at = match.index + match[0].length;
	}
	push(text.slice(at), base);
	return out;
}

const plainWidth = (segments: readonly PodaMarkSegment[], measure: Measure): number => segments.reduce((sum, part) => sum + measure(part.text), 0);

/** Cuts a word that does not fit in a row into pieces that do. */
function breakWord(word: string, width: number, measure: Measure): string[] {
	const pieces: string[] = [];
	let piece = "";
	for (const char of word) {
		if (piece && measure(piece + char) > width) {
			pieces.push(piece);
			piece = "";
		}
		piece += char;
	}
	if (piece) pieces.push(piece);
	return pieces;
}

/** Wraps styled text into rows of at most `width` columns, by words. Always at least one row. */
export function wrapSegments(segments: readonly PodaMarkSegment[], width: number, measure: Measure): PodaMarkSegment[][] {
	const rows: PodaMarkSegment[][] = [];
	let row: PodaMarkSegment[] = [];
	let used = 0;
	let space: PodaMarkStyle | null = null;
	const add = (text: string, style: PodaMarkStyle): void => {
		const last = row.at(-1);
		if (last && last.style === style) row[row.length - 1] = { text: last.text + text, style };
		else row.push({ text, style });
		used += measure(text);
	};
	const newRow = (): void => {
		rows.push(row);
		row = [];
		used = 0;
	};
	for (const segment of segments) {
		const parts = segment.text.split(" ");
		parts.forEach((word, index) => {
			if (index > 0) space = segment.style;
			if (!word) return;
			const gap = space !== null && used > 0 ? 1 : 0;
			if (used > 0 && used + gap + measure(word) > width) {
				newRow();
			} else if (gap) {
				add(" ", space!);
			}
			space = null;
			for (const piece of measure(word) > width ? breakWord(word, width, measure) : [word]) {
				if (used > 0 && used + measure(piece) > width) newRow();
				add(piece, segment.style);
			}
		});
	}
	rows.push(row);
	return rows;
}

const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function cellsOf(line: string): string[] {
	const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	return inner.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

/** A table drawn with lines, its cells wrapped to fit; a table that cannot fit at all becomes one block per row. */
function tableRows(lines: readonly string[], width: number, measure: Measure): PodaMarkRow[] {
	const [headLine, , ...bodyLines] = lines;
	const head = cellsOf(headLine!).map((cell) => inlineSegments(cell, "head"));
	const columns = head.length;
	const body = bodyLines.map((line) => {
		const cells = cellsOf(line).slice(0, columns);
		while (cells.length < columns) cells.push("");
		return cells.map((cell) => inlineSegments(cell));
	});
	const natural = Array.from({ length: columns }, (_, column) => Math.max(1, ...[head, ...body].map((row) => plainWidth(row[column] ?? [], measure))));
	const room = width - (3 * columns + 1);
	const MIN = 4;
	if (room < MIN * columns) {
		// Too many columns for this width: each row as its own small block, "header: value".
		const out: PodaMarkRow[] = [];
		for (const row of body) {
			row.forEach((cell, column) => {
				const label: PodaMarkSegment[] = [...head[column]!.map((part) => ({ ...part, style: "head" as const })), { text: ": ", style: "head" }];
				wrapSegments([...label, ...cell], Math.max(4, width - 2), measure).forEach((segments, index) => out.push({ segments: index === 0 && column === 0 ? [{ text: "• ", style: "bullet" }, ...segments] : [{ text: "  ", style: "plain" }, ...segments], continues: index > 0 }));
			});
		}
		return out;
	}
	const sizes = [...natural];
	// The widest column gives up a column until the table fits.
	while (sizes.reduce((sum, size) => sum + size, 0) > room) {
		const widest = sizes.indexOf(Math.max(...sizes));
		if (sizes[widest]! <= MIN) break;
		sizes[widest]! -= 1;
	}
	const rule = (left: string, middle: string, right: string): PodaMarkRow => ({ segments: [{ text: `${left}${sizes.map((size) => "─".repeat(size + 2)).join(middle)}${right}`, style: "border" }], continues: false });
	const drawn = (cells: readonly (readonly PodaMarkSegment[])[]): PodaMarkRow[] => {
		const wrapped = cells.map((cell, column) => wrapSegments(cell, sizes[column]!, measure));
		const height = Math.max(...wrapped.map((rows) => rows.length));
		return Array.from({ length: height }, (_, line) => {
			const segments: PodaMarkSegment[] = [{ text: "│", style: "border" }];
			wrapped.forEach((rows, column) => {
				const content = rows[line] ?? [];
				segments.push({ text: " ", style: "plain" }, ...content, { text: " ".repeat(Math.max(0, sizes[column]! - plainWidth(content, measure)) + 1), style: "plain" }, { text: "│", style: "border" });
			});
			return { segments, continues: false };
		});
	};
	return [rule("┌", "┬", "┐"), ...drawn(head), rule("├", "┼", "┤"), ...body.flatMap((row) => drawn(row)), rule("└", "┴", "┘")];
}

/** A block of text with a prefix on its first row and the same width of space on the others. */
function prefixed(segments: readonly PodaMarkSegment[], first: readonly PodaMarkSegment[], rest: readonly PodaMarkSegment[], width: number, measure: Measure): PodaMarkRow[] {
	const room = Math.max(4, width - plainWidth(first, measure));
	return wrapSegments(segments, room, measure).map((row, index) => ({ segments: [...(index === 0 ? first : rest), ...row], continues: index > 0 }));
}

/** The text of a heading line, without its marks, or null. Read by hand: a pattern for it backtracked on long lines. */
function headingText(line: string): string | null {
	const open = /^ {0,3}#{1,6}(?=\s|$)/.exec(line);
	if (!open) return null;
	let text = line.slice(open[0].length).trim();
	// Closing marks count only when a space separates them from the text.
	let end = text.length;
	while (end > 0 && text[end - 1] === "#") end--;
	if (end === 0) return "";
	if (end < text.length && /\s/.test(text[end - 1]!)) text = text.slice(0, end).trimEnd();
	return text;
}

/** The rows of a text written in Markdown, at most `width` columns each. */
export function markdownRows(text: string, width: number, measure: Measure): PodaMarkRow[] {
	const lines = text.replace(/\t/g, "  ").split(/\r?\n/);
	const out: PodaMarkRow[] = [];
	let fence: string | null = null;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index]!;
		const fenceMark = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence !== null) {
			if (fenceMark && fenceMark[1]!.startsWith(fence)) {
				fence = null;
				continue;
			}
			(line ? breakWord(line, Math.max(4, width - 2), measure) : [""]).forEach((piece, at) =>
				out.push({ segments: [{ text: "  ", style: "plain" }, { text: piece, style: "code" }], continues: at > 0, ...(at > 0 ? { hard: 2 } : {}) }),
			);
			continue;
		}
		if (fenceMark) {
			fence = fenceMark[1]!.slice(0, 3);
			continue;
		}
		if (TABLE_ROW.test(line) && TABLE_RULE.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-")) {
			let end = index + 2;
			while (end < lines.length && TABLE_ROW.test(lines[end]!)) end++;
			out.push(...tableRows(lines.slice(index, end), width, measure));
			index = end - 1;
			continue;
		}
		const heading = headingText(line);
		if (heading !== null) {
			out.push(...prefixed(inlineSegments(heading, "heading"), [], [], width, measure));
			continue;
		}
		if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
			out.push({ segments: [{ text: "─".repeat(Math.max(1, width)), style: "border" }], continues: false });
			continue;
		}
		const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
		if (quote) {
			const bar = [{ text: "│ ", style: "bar" as const }];
			out.push(...prefixed(inlineSegments(quote[1]!, "quote"), bar, bar, width, measure));
			continue;
		}
		const item = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/.exec(line);
		if (item) {
			const indent = " ".repeat(Math.min(8, Math.floor(item[1]!.length / 2) * 2));
			const mark = /\d/.test(item[2]!) ? `${item[2]!} ` : "• ";
			const first = [{ text: indent, style: "plain" as const }, { text: mark, style: "bullet" as const }];
			const rest = [{ text: " ".repeat(indent.length + mark.length), style: "plain" as const }];
			out.push(...prefixed(inlineSegments(item[3]!), first, rest, width, measure));
			continue;
		}
		out.push(...prefixed(inlineSegments(line), [], [], width, measure));
	}
	return out;
}
