import assert from "node:assert/strict";
import test from "node:test";
import { inlineSegments, markdownRows, type PodaMarkRow } from "../src/poda/terminal/markdown.js";
import { podaTextWidth, selectedText, type PodaPane } from "../src/poda/terminal/render.js";

const plain = (rows: readonly PodaMarkRow[]): string[] => rows.map((row) => row.segments.map((part) => part.text).join(""));
const styles = (text: string) => inlineSegments(text).map((part) => [part.style, part.text]);

test("markdown: marks become styles and disappear, and code inside bold stays code", () => {
	assert.deepEqual(styles("usa **los `work-1` libres** y *no* el `voice-1`"), [
		["plain", "usa "],
		["strong", "los "],
		["code", "work-1"],
		["strong", " libres"],
		["plain", " y "],
		["em", "no"],
		["plain", " el "],
		["code", "voice-1"],
	]);
	assert.deepEqual(styles("ve a [vercel.com/new](https://vercel.com/new) o [el panel](https://x.io/p)"), [
		["plain", "ve a "],
		["link", "vercel.com/new"],
		["plain", " o "],
		["link", "el panel"],
		["url", " (https://x.io/p)"],
	]);
	assert.deepEqual(styles("2 * 3 * 4 y snake_case_name"), [["plain", "2 * 3 * 4 y snake_case_name"]], "a lone asterisk or underscore is text");
});

test("markdown: headings, lists, quotes, rules and code fences are drawn without their marks, and every row fits", () => {
	const text = "## Qué pasó\n\n- uno largo que tiene que cortarse en dos filas para caber\n  - anidado\n1. primero\n> cita\n---\n```ts\nconst x = 1;\n```";
	const rows = markdownRows(text, 30, podaTextWidth);
	assert.deepEqual(plain(rows), [
		"Qué pasó",
		"",
		"• uno largo que tiene que",
		"  cortarse en dos filas para",
		"  caber",
		"  • anidado",
		"1. primero",
		"│ cita",
		"─".repeat(30),
		"  const x = 1;",
	]);
	assert.equal(rows[0]!.segments[0]!.style, "heading");
	assert.deepEqual(rows.slice(2, 5).map((row) => row.continues), [false, true, true]);
	assert.ok(plain(rows).every((row) => podaTextWidth(row) <= 30));
});

test("markdown: a table is drawn with lines, its cells wrapped to the width; one that cannot fit becomes a block per row", () => {
	const table = "| Agente | Estado |\n|---|:--:|\n| work-1 | bloqueado por la cuarentena de la versión |\n| design-2 | **ok** |";
	const rows = plain(markdownRows(table, 36, podaTextWidth));
	assert.deepEqual(rows, [
		"┌──────────┬───────────────────────┐",
		"│ Agente   │ Estado                │",
		"├──────────┼───────────────────────┤",
		"│ work-1   │ bloqueado por la      │",
		"│          │ cuarentena de la      │",
		"│          │ versión               │",
		"│ design-2 │ ok                    │",
		"└──────────┴───────────────────────┘",
	]);
	assert.ok(rows.every((row) => podaTextWidth(row) === 36));
	const narrow = plain(markdownRows(table, 14, podaTextWidth));
	assert.deepEqual(narrow.slice(0, 3), ["• Agente:", "  work-1", "  Estado:"]);
	assert.ok(narrow.every((row) => podaTextWidth(row) <= 14));
	assert.deepEqual(plain(markdownRows("| solo | una fila |", 40, podaTextWidth)), ["| solo | una fila |"], "pipes without a rule row are text");
});

test("markdown: long model output with open marks or a padded heading is drawn in a line's time", () => {
	for (const text of ["# a" + " ".repeat(20_000) + "b", "[".repeat(40_000), "**a ".repeat(20_000), "`a ".repeat(20_000), "|" + "-|".repeat(20_000) + "x"]) {
		const started = Date.now();
		markdownRows(text, 80, podaTextWidth);
		assert.ok(Date.now() - started < 1_000, `${text.slice(0, 12)}… took ${Date.now() - started} ms`);
	}
	assert.deepEqual(plain(markdownRows("## Título ##\n# C#", 40, podaTextWidth)), ["Título", "C#"]);
});

test("markdown: code cut by the width is marked as cut inside a word, so copying it gives the line back whole", () => {
	const rows = markdownRows("```\nnpx vercel --prod --yes --token=$VERCEL_TOKEN\n```", 20, podaTextWidth);
	assert.ok(rows.length > 1);
	assert.deepEqual(rows.map((row) => [row.continues, row.hard]), rows.map((_, index) => [index > 0, index > 0 ? 2 : undefined]));
	assert.equal(rows.map((row) => row.segments[1]!.text).join(""), "npx vercel --prod --yes --token=$VERCEL_TOKEN");
});

test("PODA terminal: copying code cut inside a word gives it back as written, spaces at the cut included", () => {
	const gutter = " ".repeat(19);
	const pane = { name: "chat", rows: [
		{ text: `${gutter}  abc `, gutter: 19, continues: false },
		{ text: `${gutter}  def --to`, gutter: 19, continues: true, hard: 2 },
		{ text: `${gutter}  ken`, gutter: 19, continues: true, hard: 2 },
	] } as unknown as PodaPane;
	assert.equal(selectedText(pane, { pane: "chat", anchor: { row: 0, col: 21 }, focus: { row: 2, col: 80 } } as never), "abc def --token");
	assert.equal(inlineSegments(`**${"x".repeat(900)}**`)[0]!.style, "strong", "a long bold span is still bold");
});
