// PODA terminal in a long session: memory, and whether typing, scrolling and selecting still do what they should.
// Usage (after building the repository): node --expose-gc scripts/poda-bench/long-session-bench.mjs [dist-folder]
//
// Two scenes, with the real render and conversation code and no model, network or key:
//   1. one turn with an open group of calls that grows to 800: how much memory each size leaves behind;
//   2. a conversation of 1500 messages that grows to 2000 while four simulated delegations report progress, with
//      typing, scrolling and selecting in between. Each frame is also compared with one drawn from nothing now and then.
// It ends with code 1 when something typed, scrolled, selected or drawn is not what it should be.
import { isDeepStrictEqual } from "node:util";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

if (!globalThis.gc) {
	console.error("Run it with: node --expose-gc");
	process.exit(2);
}
const dist = resolve(process.argv[2] ?? "dist");
const load = (name) => import(pathToFileURL(join(dist, "src", "poda", "terminal", name)).href);
const { renderPodaTerminal, newPodaLayout } = await load("render.js");
const { PodaConversation } = await load("conversation.js");

const SIZE = { width: 140, height: 45 };
const AT = "2026-12-23T09:59:00Z";
const NOW = Date.parse("2026-12-23T10:00:00Z");
const heap = () => {
	gc();
	gc();
	return process.memoryUsage().heapUsed / 1024 / 1024;
};
const problems = [];
const check = (ok, text) => {
	if (!ok && problems.length < 20) problems.push(text);
};

function message(n) {
	const kind = ["user", "agent", "tool", "tool", "tool", "agent", "system", "error"][n % 8];
	if (kind === "user") return { kind, who: "Tú", at: AT, text: `Pregunta ${n}: revisa src/modulo_${n}.ts y dime qué falla.` };
	if (kind === "agent") return { kind, who: "Claude", at: AT, text: `## Resultado ${n}\n\nTexto en **negrita** con \`codigo_${n}\` ñ 日本 😀.\n\n- uno\n- dos\n\n\`\`\`ts\nconst total_${n} = ${n};\n\`\`\`` };
	if (kind === "tool") return { kind, who: "PODA", at: AT, text: `→ idu_do: look src/modulo_${n}.ts`, turnId: `t${Math.floor(n / 8)}` };
	if (kind === "system") return { kind, who: "PODA", at: AT, text: `Aviso ${n} del sistema.` };
	return { kind, who: "PODA", at: AT, text: `Error ${n}: no se pudo leer.` };
}

function screen(entries, more = {}) {
	let state = {
		chat: {
			entries, selection: null, recap: null, suggestion: null, insights: false, fresh: false, splashAt: 0,
			inspector: { visible: true, fleetOpen: false, changesOpen: false, scroll: 0 },
			runs: [], changes: [], changesStale: false, cost: 0, viewer: null, editor: { text: "", cursor: 0 }, agent: null, agents: [], clean: true,
			orchestrator: { cli: "claude", model: "claude-sonnet-4", effort: "high", profile: "principal" },
			secretInput: false, clis: [{ name: "claude", available: true, clean: true }], picker: null, menu: null, context: 1200, contextLimit: null,
			contextModel: null, cacheTokens: null, workspace: { dir: "C:/work/project", branch: "main" }, pending: null, progress: null, scroll: 0, scrollBase: null, openCalls: [],
			...more,
		},
		screen: { name: "chat" }, tab: "real", selected: 0, recorded: [], prepared: [], keys: [], view: null, live: null, technical: false, scroll: 0, notice: null, nowMs: NOW,
	};
	const layout = newPodaLayout();
	const times = [];
	const draw = () => {
		const from = performance.now();
		const frame = renderPodaTerminal(state, SIZE, layout);
		times.push(performance.now() - from);
		return frame;
	};
	let copied = null;
	const pane = () => layout.panes.find((candidate) => candidate.name === "chat");
	const conversation = new PodaConversation(
		{
			chat: () => state.chat,
			setChat: (change) => {
				state = { ...state, chat: { ...state.chat, ...change } };
				draw();
			},
			chatView: () => (pane() ? { lines: pane().rows.length, rows: pane().height } : null),
			notify: () => {}, openMissions: () => {}, openKeys: () => {}, quit: () => {},
		},
		{
			agents: { list: () => [] }, orchestrator: { clis: () => [] },
			info: { copy: async (text) => ((copied = text), true) },
			workingDir: "C:/work/project", branch: "main", isSecret: () => false, guardOk: () => true,
		},
	);
	return { layout, conversation, draw, pane, times, copied: () => copied, state: () => state, chat: (change) => void (state = { ...state, chat: { ...state.chat, ...change } }) };
}

const quantile = (values, q) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * q))];

// Scene 1.
{
	const it = screen([], { openCalls: ["t0#0"] });
	const sizes = [];
	for (let n = 1; n <= 800; n++) {
		it.chat({ entries: [...it.state().chat.entries, { kind: "tool", who: "PODA", at: AT, text: `→ idu_do: look src/modulo_${n}.ts`, turnId: "t0" }] });
		it.draw();
		if (n % 200 === 0) sizes.push(`${n}: ${heap().toFixed(1)} MB`);
	}
	console.log(`open group of calls, memory by size · ${sizes.join(" · ")}`);
}

// Scene 2.
{
	const it = screen(Array.from({ length: 1500 }, (_, n) => message(n)));
	const runs = (step) => Array.from({ length: 4 }, (_, n) => ({ runId: `run-${n}`, slot: `work-${n + 1}`, harness: "opencode", model: `modelo-${n}`, status: "running", startedAt: AT, turnId: "t1", bytes: step * 100 + n, costUsd: null, tokens: { input: step * 50, output: step, cached: null }, pids: [], lastActivityAt: NOW + step * 100 }));
	it.draw();
	const memory = [heap()];
	let typed = "";
	let selections = 0;
	const keyTimes = [];
	for (let step = 1; step <= 3000; step++) {
		it.chat({ runs: runs(step) });
		if (step % 6 === 0) it.chat({ entries: [...it.state().chat.entries, message(1500 + step / 6 - 1)] });
		it.draw();
		if (step % 3 === 0) {
			const letter = "abcñé z"[step % 7];
			const from = performance.now();
			it.conversation.press(letter, { name: letter === " " ? "space" : letter });
			keyTimes.push(performance.now() - from);
			typed += letter;
			check(it.state().chat.editor.text === typed, `step ${step}: the editor does not hold what was typed`);
			if (typed.length >= 60) {
				it.conversation.press(undefined, { name: "escape" });
				typed = "";
			}
		}
		if (step % 25 === 0) {
			const before = it.pane().first;
			for (let n = 0; n < 5; n++) it.conversation.mouse({ kind: "wheel-up", row: it.pane().top + 3, col: it.pane().left + 5, button: 0, shift: false }, it.layout);
			check(it.pane().first === before - 15, `step ${step}: the wheel moved ${before - it.pane().first} rows, not 15`);
			// A new message must not move what is being read.
			const reading = it.pane().rows[it.pane().first].text;
			const first = it.pane().first;
			it.chat({ runs: runs(step + 0.5) });
			it.draw();
			check(it.pane().first === first && it.pane().rows[first].text === reading, `step ${step}: the text moved while reading`);
			const pane = it.pane();
			const row = [6, 7, 8, 9, 10, 11, 12].find((at) => !it.layout.hits.some((hit) => hit.row === pane.top + at));
			if (row !== undefined) {
				const at = { row: pane.top + row, col: pane.left };
				it.conversation.mouse({ kind: "press", ...at, button: 0, shift: false }, it.layout);
				// The delegations go on while the mouse is down.
				it.chat({ runs: runs(step + 0.7) });
				it.draw();
				const end = { row: at.row + 3, col: pane.left + 30 };
				it.conversation.mouse({ kind: "drag", ...end, button: 0, shift: false }, it.layout);
				const want = it.pane().rows.slice(pane.first + row, pane.first + row + 4).map((line) => line.text);
				check(it.state().chat.selection?.pane === "chat", `step ${step}: the selection was lost`);
				it.conversation.mouse({ kind: "release", ...end, button: 0, shift: false }, it.layout);
				await null;
				const words = (text) => text.split(/\s+/).filter(Boolean);
				const got = words(it.copied() ?? "");
				if (words(want.slice(0, 3).join(" ")).length > 0) check(got.length > 0 && got.every((word) => want.join(" ").includes(word)), `step ${step}: copied something else`);
				selections++;
				it.chat({ selection: null });
			}
			it.conversation.press(undefined, { name: "end", ctrl: true });
			check(it.state().chat.scroll === 0, `step ${step}: End did not go to the end`);
		}
		if (step % 500 === 0) {
			const kept = it.draw();
			const anew = renderPodaTerminal(structuredClone(it.state()), SIZE, newPodaLayout());
			check(isDeepStrictEqual(kept, anew), `step ${step}: the frame is not the one drawn from nothing`);
			memory.push(heap());
		}
	}
	console.log(`long conversation 1500 -> ${it.state().chat.entries.length} messages, 4 delegations, 3000 steps, ${selections} selections`);
	console.log(`  frame: median ${quantile(it.times, 0.5).toFixed(2)} ms, p95 ${quantile(it.times, 0.95).toFixed(2)} ms · key with its frame: median ${quantile(keyTimes, 0.5).toFixed(2)} ms, p95 ${quantile(keyTimes, 0.95).toFixed(2)} ms`);
	console.log(`  memory each 500 steps: ${memory.map((value) => value.toFixed(1)).join(" · ")} MB`);
	// The same conversation, now still: nothing may grow.
	const still = heap();
	for (let step = 0; step < 2000; step++) {
		it.chat({ runs: runs(4000 + step) });
		it.draw();
	}
	const after = heap();
	console.log(`  2000 more frames without new messages: ${still.toFixed(1)} -> ${after.toFixed(1)} MB`);
	check(after - still < 5, `memory grew ${(after - still).toFixed(1)} MB without new messages`);
}

console.log(problems.length === 0 ? "everything typed, scrolled, selected and drawn is right" : `PROBLEMS\n  ${problems.join("\n  ")}`);
process.exit(problems.length === 0 ? 0 : 1);
