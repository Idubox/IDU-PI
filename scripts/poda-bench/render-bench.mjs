// PODA terminal render benchmark.
// Usage (after building the repository): node scripts/poda-bench/render-bench.mjs [repo-folder]
// Without an argument it uses the current folder.
//
// Copies dist/src to a temp folder (so a rebuild elsewhere cannot race the import), imports the
// compiled modules from that copy, and measures/ counts:
//   - one full frame (renderPodaTerminalSafely(...).slice(0, height), what app.ts draw does)
//   - mouse move event path: app.mouse pre-render + PodaConversation.mouse("move")
//   - drag (selection) event path: app.mouse pre-render + mouse("drag") + scheduled draw
//   - wheel (scroll) event path: app.mouse pre-render + mouse("wheel-up") + scheduled draw
//   - key char event path (bonus): PodaConversation.press("x") + scheduled draw
// 50 timed runs per measure, 3 rounds, median and p95; prints every round and the lowest set.
// Also prints work counters per full frame from a second, instrumented copy of dist (best effort).
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = process.argv[2] ?? process.cwd();
const distSrc = join(repo, "dist", "src");
if (!existsSync(join(distSrc, "poda", "terminal", "render.js"))) {
	console.error(`No compiled dist/src under ${repo}. Run the build first.`);
	process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "poda-render-bench-"));
const cleanRoot = join(work, "clean");
const instRoot = join(work, "inst");

function copyDist(dest) {
	cpSync(distSrc, join(dest, "src"), { recursive: true });
	writeFileSync(join(dest, "package.json"), '{"type":"module"}\n');
}

function patchOnce(file, from, to) {
	let text = readFileSync(file, "utf8");
	if (!text.includes(from)) return false;
	text = text.replace(from, to);
	writeFileSync(file, text);
	return true;
}

const instrumented = { markdownRows: false, wrap: false, podaTextWidth: false, cleanPodaText: false, paint: false, chatLines: false, renderPodaTerminal: false, readCatalog: false };
function instrument(dest) {
	const md = join(dest, "src", "poda", "terminal", "markdown.js");
	const render = join(dest, "src", "poda", "terminal", "render.js");
	const catalog = join(dest, "src", "poda", "terminal", "model-catalog.js");
	instrumented.markdownRows = patchOnce(
		md,
		"export function markdownRows(text, width, measure) {",
		'export function markdownRows(text, width, measure) {\n    globalThis.__podaCounts.markdownCalls++; globalThis.__podaCounts.markdownChars += text.length; globalThis.__podaCounts.markdownLines += text.split(/\\r?\\n/).length;',
	);
	instrumented.wrap = patchOnce(
		render,
		"function wrap(value, width) {",
		"function wrap(value, width) {\n    globalThis.__podaCounts.wrapCalls++; globalThis.__podaCounts.wrapChars += value.length;",
	);
	instrumented.podaTextWidth = patchOnce(
		render,
		"export function podaTextWidth(value) {",
		"export function podaTextWidth(value) {\n    globalThis.__podaCounts.widthCalls++; globalThis.__podaCounts.widthChars += value.length;",
	);
	instrumented.cleanPodaText = patchOnce(
		render,
		"export function cleanPodaText(value) {",
		"export function cleanPodaText(value) {\n    globalThis.__podaCounts.cleanCalls++; globalThis.__podaCounts.cleanChars += value.length;",
	);
	instrumented.paint = patchOnce(
		render,
		"function paint(line, width, background = BACKGROUND) {",
		"function paint(line, width, background = BACKGROUND) {\n    globalThis.__podaCounts.paintCalls++;",
	);
	instrumented.chatLines = patchOnce(
		render,
		"function chatLines(chat, nowMs, width) {",
		"function chatLines(chat, nowMs, width) {\n    globalThis.__podaCounts.chatLinesCalls++; globalThis.__podaCounts.chatEntries += chat.entries.length;",
	);
	instrumented.renderPodaTerminal = patchOnce(
		render,
		"export function renderPodaTerminal(state, size, layout = newPodaLayout()) {",
		"export function renderPodaTerminal(state, size, layout = newPodaLayout()) {\n    globalThis.__podaCounts.renderCalls++;",
	);
	instrumented.readCatalog = patchOnce(
		catalog,
		"function readCatalog(catalogPath) {",
		"function readCatalog(catalogPath) {\n    globalThis.__podaCounts.catalogLookups++;",
	);
}

copyDist(cleanRoot);
copyDist(instRoot);
instrument(instRoot);

async function load(root) {
	const base = join(root, "src", "poda", "terminal");
	const [render, conversation, app] = await Promise.all([
		import(pathToFileURL(join(base, "render.js")).href),
		import(pathToFileURL(join(base, "conversation.js")).href),
		import(pathToFileURL(join(base, "app.js")).href),
	]);
	return { ...render, ...conversation, ...app };
}

const M = await load(cleanRoot);
const MI = await load(instRoot);

const SIZE = { width: 120, height: 40 };
const NOW = Date.parse("2026-12-23T10:00:00Z");

function agentText(i) {
	return [
		`## Resultado ${i}`,
		`Resumen en **negrita** con \`codigo_${i}\` y *énfasis*; [enlace](https://example.com/${i}).`,
		"",
		"- primer punto de la lista",
		`- segundo punto con \`valor_${i}\``,
		"> una cita corta del agente",
		"",
		"```ts",
		`const total_${i} = ${i} + 1;`,
		`console.log("caso", total_${i});`,
		"```",
		...(i % 3 === 0 ? ["", "| campo | valor |", "| --- | --- |", `| id | ${i} |`, "| estado | ok |"] : []),
	].join("\n");
}

function makeEntries(n) {
	const entries = [];
	const kinds = ["agent", "user", "agent", "tool", "tool", "system", "agent", "error"];
	for (let i = 0; i < n; i++) {
		const kind = kinds[i % kinds.length];
		if (kind === "agent") entries.push({ kind: "agent", who: "Claude", at: "2026-12-23T09:59:00Z", text: agentText(i), turnId: `t${Math.floor(i / 8)}` });
		else if (kind === "user") entries.push({ kind: "user", who: "Tú", at: "2026-12-23T09:59:01Z", text: `Pregunta ${i}: revisa el archivo src/modulo_${i}.ts y dime qué falla en la función principal.` });
		else if (kind === "tool") entries.push({ kind: "tool", who: "PODA", at: "2026-12-23T09:59:02Z", text: i % 2 === 0 ? `· piensa: voy a leer el módulo ${i}` : `→ idu_do: edit src/modulo_${i}.ts`, turnId: `t${Math.floor(i / 8)}` });
		else if (kind === "system") entries.push({ kind: "system", who: "PODA", at: "2026-12-23T09:59:03Z", text: `Aviso del sistema ${i}: el agente terminó su paso y sigue el siguiente.` });
		else entries.push({ kind: "error", who: "PODA", at: "2026-12-23T09:59:04Z", text: `Error ${i}: no se pudo leer el registro temporal.` });
	}
	return entries;
}

function makeState(entries) {
	return {
		chat: {
			entries,
			selection: null,
			recap: null,
			suggestion: null,
			insights: false,
			fresh: false,
			splashAt: 0,
			inspector: { visible: true, fleetOpen: false, changesOpen: false, scroll: 0 },
			runs: [],
			changes: [],
			changesStale: false,
			cost: 0,
			viewer: null,
			editor: { text: "hola mundo", cursor: 10 },
			agent: null,
			agents: [],
			clean: true,
			orchestrator: { cli: "claude", model: "claude-sonnet-4", effort: "high", profile: "principal" },
			secretInput: false,
			clis: [{ name: "claude", available: true, clean: true }],
			picker: null,
			menu: null,
			context: 1200,
			contextLimit: null,
			contextModel: null,
			cacheTokens: null,
			workspace: { dir: "C:/work/project", branch: "main" },
			pending: null,
			progress: null,
			scroll: 0,
			scrollBase: null,
			openCalls: [],
		},
		screen: { name: "chat" },
		tab: "real",
		selected: 0,
		recorded: [],
		prepared: [],
		keys: [],
		view: null,
		live: null,
		technical: false,
		scroll: 0,
		notice: null,
		nowMs: NOW,
	};
}

const drawFrame = (mods, state, layout) => mods.renderPodaTerminalSafely(state, SIZE, layout).slice(0, SIZE.height);

function makeHarness(mods, entries) {
	let state = makeState(entries);
	const layout = mods.newPodaLayout();
	let draws = 0;
	const host = {
		chat: () => state.chat,
		setChat: (change) => {
			state = { ...state, chat: { ...state.chat, ...change }, nowMs: Date.now() };
			draws++;
			// app.ts set() calls draw(), which schedules a setImmediate draw; this charges it to the event.
			drawFrame(mods, state, layout);
		},
		chatView: () => {
			const pane = layout.panes.find((candidate) => candidate.name === "chat");
			return pane ? { lines: pane.rows.length, rows: pane.height } : null;
		},
		notify: () => {},
		openMissions: () => {},
		openKeys: () => {},
		quit: () => {},
	};
	const conversation = new mods.PodaConversation(host, {
		agents: { list: () => [] },
		orchestrator: { clis: () => [] },
		info: { copy: async () => true },
		workingDir: "C:/work/project",
		branch: "main",
		isSecret: () => false,
		guardOk: () => true,
	});
	return {
		mods,
		layout,
		conversation,
		get state() {
			return state;
		},
		reset() {
			state = makeState(entries);
		},
		get draws() {
			return draws;
		},
	};
}

function safeChatPoint(layout) {
	const pane = layout.panes.find((candidate) => candidate.name === "chat");
	if (!pane) throw new Error("no chat pane in layout");
	for (let row = pane.top + Math.min(2, pane.height - 1); row < pane.top + pane.height; row++) {
		for (let col = pane.left + 1; col < pane.left + pane.width - 1; col++) {
			const hit = layout.hits.some((candidate) => candidate.row === row && col >= candidate.col && col < candidate.col + candidate.width);
			if (!hit) return { row, col };
		}
	}
	return { row: pane.top, col: pane.left + 1 };
}

const moveEvent = (layout) => {
	const p = safeChatPoint(layout);
	return { kind: "move", row: p.row, col: p.col, button: 3, shift: false };
};
const pressEvent = (layout) => {
	const p = safeChatPoint(layout);
	return { kind: "press", row: p.row, col: p.col, button: 0, shift: false };
};
const dragEvent = (layout) => {
	const pane = layout.panes.find((candidate) => candidate.name === "chat");
	const p = safeChatPoint(layout);
	const row = Math.min(pane.top + pane.height - 1, p.row + Math.max(1, Math.floor(pane.height / 3)));
	const col = Math.min(pane.left + pane.width - 2, p.col + 4);
	return { kind: "drag", row, col, button: 0, shift: false };
};
const wheelEvent = (layout) => {
	const p = safeChatPoint(layout);
	return { kind: "wheel-up", row: p.row, col: p.col, button: 0, shift: false };
};

function setupDragging(h) {
	h.reset();
	// Same as app.mouse(press): pre-render for hit test, then conversation.mouse.
	M.renderPodaTerminal(h.state, SIZE, h.layout);
	h.conversation.mouse(pressEvent(h.layout), h.layout);
	h.layout.hits.length = h.layout.hits.length; // layout stays as app.mouse left it
}

function timedFull(h) {
	const t0 = process.hrtime.bigint();
	drawFrame(h.mods, h.state, h.layout);
	return Number(process.hrtime.bigint() - t0) / 1e6;
}
function timedMove(h) {
	const t0 = process.hrtime.bigint();
	// app.mouse: refresh layout by rendering the whole frame before answering the mouse.
	M.renderPodaTerminal(h.state, SIZE, h.layout);
	h.conversation.mouse(moveEvent(h.layout), h.layout);
	return Number(process.hrtime.bigint() - t0) / 1e6;
}
function timedDrag(h) {
	setupDragging(h);
	const t0 = process.hrtime.bigint();
	M.renderPodaTerminal(h.state, SIZE, h.layout);
	h.conversation.mouse(dragEvent(h.layout), h.layout);
	return Number(process.hrtime.bigint() - t0) / 1e6;
}
function timedWheel(h) {
	h.reset();
	const t0 = process.hrtime.bigint();
	M.renderPodaTerminal(h.state, SIZE, h.layout);
	h.conversation.mouse(wheelEvent(h.layout), h.layout);
	return Number(process.hrtime.bigint() - t0) / 1e6;
}
function timedKey(h) {
	h.reset();
	const t0 = process.hrtime.bigint();
	h.conversation.press("x", { name: "x" });
	return Number(process.hrtime.bigint() - t0) / 1e6;
}

function stats(samples) {
	const sorted = [...samples].sort((a, b) => a - b);
	const at = (q) => {
		const pos = (sorted.length - 1) * q;
		const lo = Math.floor(pos);
		const hi = Math.ceil(pos);
		return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
	};
	return { median: at(0.5), p95: at(0.95), min: sorted[0], max: sorted[sorted.length - 1] };
}

const MEASURES = [
	["full render", timedFull],
	["mouse move", timedMove],
	["drag/selection", timedDrag],
	["wheel scroll", timedWheel],
	["key char", timedKey],
];

const SIZES = [20, 200, 1000];
const ROUNDS = 3;
const RUNS = 50;
const results = {}; // results[size][measure][round] = {median,p95}

for (const n of SIZES) {
	const entries = makeEntries(n);
	results[n] = {};
	for (const [name] of MEASURES) results[n][name] = [];
	const h = makeHarness(M, entries);
	for (let round = 0; round < ROUNDS; round++) {
		for (const [name, fn] of MEASURES) {
			// Warm up the JIT a little; not counted.
			for (let i = 0; i < 3; i++) fn(h);
			const samples = [];
			for (let i = 0; i < RUNS; i++) samples.push(fn(h));
			const s = stats(samples);
			results[n][name].push(s);
		}
	}
}

// Work counters: one full frame and one event path of each kind, on the instrumented copy.
function zeroCounts() {
	return {
		renderCalls: 0,
		chatLinesCalls: 0,
		chatEntries: 0,
		markdownCalls: 0,
		markdownChars: 0,
		markdownLines: 0,
		wrapCalls: 0,
		wrapChars: 0,
		widthCalls: 0,
		widthChars: 0,
		cleanCalls: 0,
		cleanChars: 0,
		paintCalls: 0,
		catalogLookups: 0,
	};
}
globalThis.__podaCounts = zeroCounts();

const counts = {};
for (const n of SIZES) {
	const entries = makeEntries(n);
	const h = makeHarness(MI, entries);
	const row = { entries: n, totalChars: entries.reduce((sum, e) => sum + e.text.length, 0), kinds: {} };
	for (const e of entries) row.kinds[e.kind] = (row.kinds[e.kind] ?? 0) + 1;
	// Frame shape once.
	drawFrame(MI, h.state, h.layout);
	const chatPane = h.layout.panes.find((pane) => pane.name === "chat");
	row.rowsGenerated = chatPane ? chatPane.rows.length : 0;
	row.visibleChatRows = chatPane ? chatPane.height : 0;
	row.frameBytes = drawFrame(MI, h.state, h.layout).join("\r\n").length;

	globalThis.__podaCounts = zeroCounts();
	drawFrame(MI, h.state, h.layout);
	const full = { ...globalThis.__podaCounts };
	row.fullFrame = full;

	// Changed rows/bytes for a wheel scroll (pre-render frame vs post-event frame).
	h.reset();
	M.renderPodaTerminal(h.state, SIZE, h.layout);
	const before = drawFrame(MI, h.state, h.layout);
	h.conversation.mouse(wheelEvent(h.layout), h.layout);
	const after = drawFrame(MI, h.state, h.layout);
	const changed = after.reduce((sum, line, i) => sum + (line === before[i] ? 0 : 1), 0);
	const update = M.podaFrameUpdate(before, after);
	row.wheel = { changedRows: changed, totalRows: after.length, updateBytes: update.length };

	// Renders per event path (from renderCalls).
	row.eventRenders = {};
	{
		globalThis.__podaCounts = zeroCounts();
		h.reset();
		h.mods.renderPodaTerminal(h.state, SIZE, h.layout);
		h.conversation.mouse(moveEvent(h.layout), h.layout);
		row.eventRenders.move = globalThis.__podaCounts.renderCalls;
	}
	{
		globalThis.__podaCounts = zeroCounts();
		h.reset();
		h.mods.renderPodaTerminal(h.state, SIZE, h.layout);
		h.conversation.mouse(wheelEvent(h.layout), h.layout);
		row.eventRenders.wheel = globalThis.__podaCounts.renderCalls;
	}
	{
		h.reset();
		h.mods.renderPodaTerminal(h.state, SIZE, h.layout);
		h.conversation.mouse(pressEvent(h.layout), h.layout);
		globalThis.__podaCounts = zeroCounts();
		h.mods.renderPodaTerminal(h.state, SIZE, h.layout);
		h.conversation.mouse(dragEvent(h.layout), h.layout);
		row.eventRenders.drag = globalThis.__podaCounts.renderCalls;
	}
	{
		globalThis.__podaCounts = zeroCounts();
		h.reset();
		h.conversation.press("x", { name: "x" });
		row.eventRenders.key = globalThis.__podaCounts.renderCalls;
	}
	counts[n] = row;
}

// Report.
const fmt = (v) => v.toFixed(2);
console.log(`repo=${repo}`);
console.log(`size=${SIZE.width}x${SIZE.height} entries with Markdown/code; runs=${RUNS}; rounds=${ROUNDS}`);
console.log(`catalog file present: ${existsSync(join(process.env.HOME ?? process.env.USERPROFILE ?? "", ".cache", "opencode", "models.json"))}`);
console.log("");
console.log("COUNTS PER FULL FRAME (instrumented copy of dist)");
for (const n of SIZES) {
	const c = counts[n];
	const f = c.fullFrame;
	const sq = c.eventRenders;
	console.log(
		`  n=${n}: entries=${c.entries} kinds=${JSON.stringify(c.kinds)} chars=${c.totalChars} rowsGenerated=${c.rowsGenerated} visibleRows=${c.visibleChatRows} frameBytes(noCRLF~)${c.frameBytes}`,
	);
	console.log(
		`    per render: chatLines=${f.chatLinesCalls} (entries=${f.chatEntries}) markdownRows=${f.markdownCalls} (chars=${f.markdownChars}, lines=${f.markdownLines}) wrap=${f.wrapCalls} (chars=${f.wrapChars}) widthCalls=${f.widthCalls} (chars=${f.widthChars}) clean=${f.cleanCalls} (chars=${f.cleanChars}) paintCalls=${f.paintCalls} catalogLookups=${f.catalogLookups}`,
	);
	console.log(
		`    renders/event: move=${sq.move} drag=${sq.drag} wheel=${sq.wheel} key=${sq.key}; wheel changedRows=${c.wheel.changedRows}/${c.wheel.totalRows} updateBytes=${c.wheel.updateBytes}`,
	);
	console.log(`    instrumented: ${Object.entries(instrumented)
		.filter(([, ok]) => ok)
		.map(([name]) => name)
		.join(",") || "none"}`);
}
console.log("");
console.log("TIMES (ms, median / p95 of 50 runs; every round shown)");
for (const n of SIZES) {
	console.log(`  n=${n}`);
	for (const [name] of MEASURES) {
		const rounds = results[n][name];
		console.log(`    ${name.padEnd(16)} ${rounds.map((s, i) => `r${i + 1}=${fmt(s.median)}/${fmt(s.p95)}`).join("  ")}`);
	}
}
console.log("");
console.log("LOWEST SET (per measure: round with the lowest median; its median / p95)");
for (const n of SIZES) {
	console.log(`  n=${n}`);
	for (const [name] of MEASURES) {
		const rounds = results[n][name];
		let best = 0;
		for (let i = 1; i < rounds.length; i++) if (rounds[i].median < rounds[best].median) best = i;
		console.log(`    ${name.padEnd(16)} r${best + 1}: median=${fmt(rounds[best].median)} ms  p95=${fmt(rounds[best].p95)} ms`);
	}
}

// JSON for copying into a report.
const jsonOut = join(work, "results.json");
writeFileSync(jsonOut, JSON.stringify({ counts, results, instrumented }, null, 2));
console.log("");
console.log(`raw results: ${jsonOut}`);
if (process.env.PODA_BENCH_KEEP !== "1") {
	try {
		rmSync(work, { recursive: true, force: true });
	} catch {}
}
