// forensics: where the context and the tokens of a series went, from the records on disk. No model, no network, read only.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT, fail, parseArgs, readJson, runsRoot } from "./common.mjs";
import { carried, measureAttempt } from "./forensics-attempt.mjs";
import { CATEGORIES, Memory } from "./forensics-read.mjs";
import { readStream } from "./replay.mjs";

const SIN_DATO = "sin dato";
const known = (value) => typeof value === "number" && Number.isFinite(value);
const fmt = (value) => (known(value) ? String(Math.round(value)) : SIN_DATO);
const signed = (value) => (known(value) ? `${value >= 0 ? "+" : "−"}${Math.abs(Math.round(value))}` : SIN_DATO);
const about = (value) => (known(value) ? `≈${Math.round(value)}` : SIN_DATO);
const aboutUsd = (value) => (known(value) ? `≈$${value.toFixed(4)}` : SIN_DATO);
const secs = (ms) => (known(ms) ? `${(ms / 1000).toFixed(1)} s` : SIN_DATO);
const minus = (a, b) => (known(a) && known(b) ? a - b : null);
const cell = (text, max = 110) => {
	const flat = String(text).replace(/\s+/g, " ").replace(/\|/g, "¦");
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};
const table = (heads, rows) => [`| ${heads.join(" | ")} |`, `|${heads.map(() => "---").join("|")}|`, ...rows.map((row) => `| ${row.join(" | ")} |`)];
const titleOf = (attempt) => `${attempt.task} ${attempt.arm} intento ${attempt.n}${String(attempt.rep) === "1" ? "" : ` rep ${attempt.rep}`}`;
const LEGEND = "Un número solo es una medida real del registro; `≈` es una estimación; `sin dato` es desconocido, nunca cero.";

function attemptsOf(root) {
	const found = [];
	for (const name of readdirSync(root).sort()) {
		const registro = join(root, name, "registro");
		if (!existsSync(join(registro, "metrics.json"))) continue;
		const memory = new Memory();
		for (const [n, dir] of [[1, registro], [2, join(registro, "intento-2")]]) {
			const metrics = readJson(join(dir, "metrics.json"));
			if (!metrics || !existsSync(join(dir, "stream.jsonl"))) continue;
			found.push(measureAttempt({ name, n, events: readStream(join(dir, "stream.jsonl")), metrics, workspace: join(root, name, "proyecto"), memory }));
		}
	}
	return found;
}

function requestTimes(attempt, at) {
	const done = (request) => (request ? Math.max(...request.calls.map((call) => call.doneMs ?? NaN)) : NaN);
	const request = attempt.requests[at];
	const asked = Math.min(...request.calls.map((call) => call.askedMs ?? NaN));
	return { tools: known(done(request) - asked) ? done(request) - asked : null, cycle: known(done(request) - done(attempt.requests[at - 1])) ? done(request) - done(attempt.requests[at - 1]) : null };
}

function attemptPage(attempt) {
	const lines = [`# ${titleOf(attempt)}`, "", LEGEND, "", "## Por petición", ""];
	lines.push(...table(
		["n", "contexto", "nueva", "esc. caché", "lect. caché", "salida", "crece hasta la siguiente", "acumulado", "herramientas", "car. resultados", "tokens resultados", "car. repetidos sin cambios", "car. repetidos tras cambio", "tiempo herramientas", "ciclo"],
		attempt.requests.map((request, at) => {
			const counts = new Map();
			for (const call of request.calls) counts.set(call.tool, (counts.get(call.tool) ?? 0) + 1);
			const total = (pick) => request.calls.reduce((sum, call) => sum + pick(call), 0);
			const next = attempt.requests[at + 1];
			const times = requestTimes(attempt, at);
			return [at + 1, fmt(request.context), fmt(request.newInput), fmt(request.cacheWrite), fmt(request.cacheRead), request.output !== null ? fmt(request.output) : about(request.outputEstimate), next ? signed(minus(next.context, request.context)) : "—", signed(minus(request.context, attempt.start)), [...counts].map(([tool, count]) => `${tool}×${count}`).join(", ") || "—", total((call) => call.resultChars), next ? about(attempt.split?.perChar ? total((call) => call.tokens ?? 0) : null) : "—", total((call) => call.unchangedChars), total((call) => call.afterChangeChars), secs(times.tools), secs(times.cycle)];
		}),
	), "");
	lines.push("## Archivos consultados", "", ...table(["archivo", "caracteres entregados", "lo editó"], attempt.readFiles.map(([file, chars]) => [cell(file), chars, attempt.editedFiles.includes(file) ? "sí" : "no"])), "");
	lines.push("## Llamadas en orden", "", ...table(
		["pet.", "llamada", "tipo", "car. pedidos", "car. resultado", "sin cambios", "tras cambio", "cabecera e índice", "nota"],
		attempt.requests.flatMap((request, at) => request.calls.map((call) => [at + 1, cell(call.label), call.category, call.inputChars, call.resultChars, call.unchangedChars, call.afterChangeChars, call.extraChars, [call.failed ? `falló: ${cell(call.text, 90)}` : "", call.sameCall ? "misma pregunta, sin cambios" : "", call.answered ? "" : "sin respuesta"].filter(Boolean).join("; ") || "—"])),
	), "");
	return lines;
}

/** What was asked of the agents and what came back, apart because it is long text. */
function agentsPage(attempt) {
	const own = attempt.requests.flatMap((request, at) => request.calls.filter((call) => call.category === "agente").map((call) => ({ at: at + 1, call })));
	if (own.length === 0) return null;
	const lines = [`# Agentes de ${titleOf(attempt)}`, ""];
	for (const run of attempt.agents) lines.push(`- ${run.slot ?? "?"} · ${run.harness ?? "?"} · ${run.model ?? "?"} · ${secs(run.durationMs)} · nueva ${fmt(run.accounting?.newInput)}, lectura de caché ${fmt(run.accounting?.cacheRead)}, salida ${fmt(run.accounting?.outputVisible)}, razonamiento ${fmt(run.accounting?.reasoning)}`);
	for (const { at, call } of own) {
		lines.push("", `## Petición ${at}: ${cell(call.label)}`, "");
		if (typeof call.input?.need === "string") lines.push("Pedido:", "", ...call.input.need.slice(0, 3000).split("\n").map((line) => `> ${line}`), "");
		lines.push("Respuesta:", "", ...call.text.slice(0, 5000).split("\n").map((line) => `> ${line}`));
	}
	return lines;
}

function generalTable(attempts) {
	return table(
		["intento", "peticiones", "contexto inicial", "contexto final", "crecimiento", "nueva/esc./lect. caché", "salida", "costo", "tiempo", "herramientas", "modelo", "espera", "las peticiones suman el total"],
		attempts.map((attempt) => [titleOf(attempt), attempt.requests.length, fmt(attempt.start), fmt(attempt.end), signed(minus(attempt.end, attempt.start)), `${fmt(attempt.sums.newInput)}/${fmt(attempt.sums.cacheWrite)}/${fmt(attempt.sums.cacheRead)}`, fmt(attempt.output), known(attempt.costUsd) ? `$${attempt.costUsd.toFixed(4)}` : SIN_DATO, secs(attempt.wallMs), secs(attempt.times?.toolsMs), secs(attempt.times?.modelMs), secs(attempt.times?.waitingMs), attempt.balanced ? "sí" : "no"]),
	);
}

function comparison(a, b) {
	const lines = [`## ${a.task}, intento ${a.n}${String(a.rep) === "1" ? "" : `, rep ${a.rep}`}: dónde crece B más que A`, ""];
	const growth = (attempt) => minus(attempt.end, attempt.start);
	lines.push(...table(["medida", "A", "B", "B − A"], [
		["contexto inicial", fmt(a.start), fmt(b.start), signed(minus(b.start, a.start))],
		["contexto final", fmt(a.end), fmt(b.end), signed(minus(b.end, a.end))],
		["crecimiento", fmt(growth(a)), fmt(growth(b)), signed(minus(growth(b), growth(a)))],
		["salida total", fmt(a.output), fmt(b.output), signed(minus(b.output, a.output))],
		["recibido, mínimo (crecimiento − salida)", fmt(a.split?.minReceived), fmt(b.split?.minReceived), signed(minus(b.split?.minReceived, a.split?.minReceived))],
	]), "");
	lines.push("Reparto estimado del crecimiento (los tokens recibidos se reparten según los caracteres de cada resultado):", "");
	const own = (attempt) => (attempt.split ? attempt.output - attempt.split.lastOutput : null);
	const rows = [["escrito por el modelo y conservado", "—", "—", "—", "—", about(own(a)), about(own(b)), about(minus(own(b), own(a)))]];
	for (const category of CATEGORIES) {
		const [x, y] = [a.categories[category], b.categories[category]];
		if (x.calls + y.calls === 0) continue;
		rows.push([`resultados: ${category}`, x.calls, y.calls, x.resultChars, y.resultChars, about(x.tokens), about(y.tokens), about(minus(y.tokens, x.tokens))]);
	}
	lines.push(...table(["origen", "llamadas A", "llamadas B", "car. A", "car. B", "tokens A", "tokens B", "B − A"], rows), "");
	lines.push("Contexto petición a petición:", "", ...table(["petición", "A", "B", "B − A"], Array.from({ length: Math.max(a.requests.length, b.requests.length) }, (_, at) => {
		const [x, y] = [a.requests[at]?.context ?? null, b.requests[at]?.context ?? null];
		return [at + 1, x === null ? "—" : fmt(x), y === null ? "—" : fmt(y), x === null || y === null ? "—" : signed(y - x)];
	})), "");
	return lines;
}

function repeatedTable(attempts) {
	return table(
		["intento", "llamadas de lectura y búsqueda", "car. entregados", "repetidos sin cambios", "repetidos tras cambio", "cabeceras e índices", "misma pregunta otra vez", "repetidos por contenido (A y B igual)", "costo de lo repetido sin cambios"],
		attempts.map((attempt) => {
			const [read, search] = [attempt.categories.lectura, attempt.categories["búsqueda"]];
			const chars = read.resultChars + search.resultChars;
			const share = (value) => `${value}${chars > 0 ? ` (${((value / chars) * 100).toFixed(1)} %)` : ""}`;
			const cost = carried(attempt.requests, (call) => call.unchangedChars, attempt.split?.perChar);
			return [titleOf(attempt), read.calls + search.calls, chars, share(attempt.unchangedChars), share(attempt.afterChangeChars), share(attempt.extraChars), attempt.sameCalls, attempt.repeatedContentChars, cost ? `${about(cost.tokens)} tokens, ${about(cost.reread)} releídos, ${aboutUsd(cost.usd)}` : SIN_DATO];
		}),
	);
}

function editsTable(attempts) {
	return table(
		["intento", "ediciones", "fallidas", "car. escritos por el modelo", "car. de respuesta", "tokens de respuesta", "costo de esas respuestas", "car. leídos de archivos que no editó"],
		attempts.map((attempt) => {
			const edits = attempt.categories["edición"];
			const cost = carried(attempt.requests, (call) => (call.category === "edición" ? call.resultChars : 0), attempt.split?.perChar);
			const unused = attempt.readFiles.filter(([file]) => !attempt.editedFiles.includes(file)).reduce((sum, [, chars]) => sum + chars, 0);
			return [titleOf(attempt), edits.calls, edits.failed, edits.inputChars, edits.resultChars, about(edits.tokens), aboutUsd(cost?.usd), unused];
		}),
	);
}

function summaryPage(series, attempts) {
	const lines = [`# Telemetría de la serie ${series}`, "", LEGEND, "", "## Por intento", "", ...generalTable(attempts), ""];
	for (const a of attempts.filter((attempt) => attempt.arm === "A")) {
		const b = attempts.find((attempt) => attempt.arm === "B" && attempt.task === a.task && attempt.n === a.n && String(attempt.rep) === String(a.rep));
		if (b) lines.push(...comparison(a, b));
	}
	lines.push("## Lecturas repetidas", "", ...repeatedTable(attempts), "");
	lines.push("«Sin cambios»: la misma línea, con el mismo número, de un archivo que nadie editó entre medio. «Tras cambio»: la línea ya se había leído o escrito, y el archivo cambió después. Ambas solo se pueden medir en `look` y `Read`. «Por contenido» mira también la consola, con la misma regla para A y B: líneas de 12 caracteres o más que un resultado anterior ya traía. Un reintento recuerda lo que leyó el primer intento.", "");
	lines.push("## Ediciones", "", ...editsTable(attempts), "");
	lines.push("## Qué es real, qué es estimado y qué no se sabe", "");
	lines.push(
		"- **Real:** contexto, entrada nueva y caché de cada petición; salida, costo y tiempo de cada intento; caracteres de cada resultado; líneas repetidas.",
		"- **Estimado:** los tokens de cada resultado (los recibidos se reparten según sus caracteres), la salida de cada petición cuando la CLI no la da, y todo dólar marcado con `≈` (precios deducidos de los costos del piloto).",
		"- **Sin dato:** el razonamiento de cada petición (solo está dentro de la salida total) y la hora de cada llamada si el registro no la trae.",
		"- Supuesto: el razonamiento escrito sigue en el contexto. Si la CLI lo quita, lo recibido es más de lo que dice el reparto y lo escrito, menos.",
	);
	return lines;
}

const plain = (attempt) => ({ ...attempt, requests: attempt.requests.map((request) => ({ ...request, calls: request.calls.map(({ text: _text, input: _input, ...call }) => ({ ...call, label: cell(call.label, 200) })) })) });

export async function forensicsCommand(argv) {
	const args = parseArgs(argv, { values: ["series", "runs", "out"] });
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("forensics necesita --series <name>");
	const root = join(runsRoot(args.runs), args.series);
	if (!existsSync(root)) fail(`No existe la serie ${root}`);
	const out = resolve(args.out ?? join(REPO_ROOT, "tmp", "forense"));
	const attempts = attemptsOf(root);
	if (attempts.length === 0) fail(`La serie ${root} no tiene corridas con stream.jsonl`);
	mkdirSync(out, { recursive: true });
	const save = (name, lines) => writeFileSync(join(out, name), `\uFEFF${lines.join("\n")}\n`, "utf8");
	save("telemetria.md", summaryPage(args.series, attempts));
	for (const attempt of attempts) {
		save(`${attempt.name}-intento-${attempt.n}.md`, attemptPage(attempt));
		const agents = agentsPage(attempt);
		if (agents) save(`${attempt.name}-intento-${attempt.n}-agentes.md`, agents);
	}
	writeFileSync(join(out, "telemetria.json"), `${JSON.stringify({ version: 1, series: args.series, attempts: attempts.map(plain) }, null, 1)}\n`, "utf8");
	process.stdout.write(`telemetría: ${out}\nintentos: ${attempts.length}\n`);
}
