import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LAB = join(REPO_ROOT, "scripts", "poda-lab", "lab.mjs");
const BASE = "export function suma(){ return 3; }\n";
const GOOD = "export function suma(){ return 4; }\n";
// Reads the settings folder as the code of PODA does, and refuses a fleet that is not its own.
const HIDDEN = `import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { suma } from './suma.mjs';
const home = process.env.IDU_HOME ?? join(homedir(), '.idu');
test('suma', () => { assert.equal(suma(), 4); });
test('sin flota ajena', () => { assert.equal(existsSync(join(home, 'profiles.json')), false); writeFileSync(join(home, 'profiles.json'), '{}'); });
`;

type Block = Record<string, unknown>;
const sha = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const put = (path: string, text: string): void => {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text, "utf8");
};

function fixture(t: { after(fn: () => void): void }) {
	const root = mkdtempSync(join(tmpdir(), "poda-lab-forense-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const taskDir = join(root, "tareas", "t1");
	put(join(taskDir, "task.json"), JSON.stringify({ id: "t1", judge: [["node", "--test", "prueba.test.mjs"]] }));
	put(join(taskDir, "prompt.md"), "Haz que suma devuelva 4.\n");
	put(join(taskDir, "base", "suma.mjs"), BASE);
	put(join(taskDir, "juez", "prueba.test.mjs"), HIDDEN);
	put(join(taskDir, "solucion.patch"), "--- a/suma.mjs\n+++ b/suma.mjs\n@@ -1 +1 @@\n-export function suma(){ return 3; }\n+export function suma(){ return 4; }\n");
	// The home of somebody who has a fleet installed, both by IDU_HOME and by the user folder.
	const home = join(root, "persona");
	const fleet = join(home, ".idu", "profiles.json");
	put(fleet, JSON.stringify({ profiles: { ajeno: {} } }));
	return { root, taskDir, runs: join(root, "runs"), home, fleet };
}

function lab(f: ReturnType<typeof fixture>, args: string[], extra: Record<string, string> = {}) {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) if (value !== undefined && !/^(IDU_|PODA_|CLAUDE_CODE_|CLAUDECODE)/i.test(name)) env[name] = value;
	return spawnSync(process.execPath, [LAB, ...args], {
		cwd: REPO_ROOT,
		env: { ...env, USERPROFILE: f.home, HOME: f.home, NODE_TEST_CONTEXT: "1", GIT_CONFIG_NOSYSTEM: "1", ...extra },
		encoding: "utf8",
		timeout: 60_000,
	});
}

const usage = (cacheWrite: number, cacheRead: number, output = 1): Block => ({ input_tokens: 2, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead, output_tokens: output });
const ask = (id: string, use: Block, ...content: Block[]): Block => ({ type: "assistant", message: { id, usage: use, content } });
const call = (id: string, name: string, input: Block): Block => ({ type: "tool_use", id, name, input });
const answer = (id: string, text: string, isError = false): Block => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: [{ type: "text", text }] }] } });
const lines = (events: Block[]): string => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

/** A finished run of two attempts, as the pilot left them: no copy of the code of the first one. */
function pastRun(f: ReturnType<typeof fixture>, options: { first: Block[]; second: Block[]; final: string; changes?: Block }) {
	assert.equal(lab(f, ["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "s", "--runs", f.runs]).status, 0);
	const runDir = join(f.runs, "s", "t1-A-1");
	const registro = join(runDir, "registro");
	const metrics = (attempt: number): Block => ({
		version: 1, series: "s", arm: "A", rep: "1", attempt, taskDir: f.taskDir, task: { id: "t1", title: "Suma" }, wallMs: 1000, usage: { costUsd: 0.1 },
		judge: { passed: 1, total: 2, ok: false, outputTail: "" },
		...(attempt === 1 ? { changes: options.changes ?? { files: ["suma.mjs"], addedLines: 1, removedLines: 1 } } : {}),
	});
	put(join(registro, "stream.jsonl"), lines(options.first));
	put(join(registro, "metrics.json"), JSON.stringify(metrics(1)));
	put(join(registro, "intento-2", "stream.jsonl"), lines(options.second));
	put(join(registro, "intento-2", "metrics.json"), JSON.stringify(metrics(2)));
	writeFileSync(join(runDir, "proyecto", "suma.mjs"), options.final, "utf8");
	return { runDir, registro };
}

const edit = (id: string, from: string, to: string): Block[] => [ask(`m-${id}`, usage(1, 1), call(id, "Edit", { file_path: "suma.mjs", old_string: from, new_string: to })), answer(id, "ok")];
const rejudged = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.runs, "s", "recalificacion.json"), "utf8"));

test("poda-lab: el juez no depende de la flota instalada y no toca la configuración real", (t) => {
	const f = fixture(t);
	const before = sha(f.fleet);
	const homes: Record<string, string>[] = [{}, { IDU_HOME: join(f.home, ".idu") }];
	for (const extra of homes) {
		const res = lab(f, ["validate", "--task", f.taskDir, "--out", join(f.root, "validacion.json")], extra);
		assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
		const result = JSON.parse(readFileSync(join(f.root, "validacion.json"), "utf8")).tasks[0];
		assert.deepEqual([result.unfixed.passed, result.unfixed.total, result.unfixed.failedTests], [1, 2, ["suma"]], "sin arreglar solo falla el defecto de la tarea");
		assert.deepEqual([result.solved.passed, result.solved.total, result.solved.ok], [2, 2, true]);
		assert.equal(result.solved.realSettingsUntouched, true);
		assert.equal(sha(f.fleet), before);
		assert.deepEqual(readdirSync(join(f.home, ".idu")), ["profiles.json"]);
	}
});

test("poda-lab: una solución de referencia que no pasa deja el juez como no válido", (t) => {
	const f = fixture(t);
	put(join(f.taskDir, "solucion.patch"), "--- a/suma.mjs\n+++ b/suma.mjs\n@@ -1 +1 @@\n-export function suma(){ return 3; }\n+export function suma(){ return 5; }\n");
	const res = lab(f, ["validate", "--task", f.taskDir]);
	assert.equal(res.status, 1);
	assert.match(res.stdout, /juez válido: NO/);
});

test("poda-lab: rejudge reconstruye el primer intento cuando lo puede probar, dice que es una reconstrucción y conserva los registros", (t) => {
	const f = fixture(t);
	const { registro } = pastRun(f, { first: edit("e1", "return 3", "return 4"), second: edit("e2", "suma(){ return 4; }", "suma(){ return 2 + 2; }"), final: "export function suma(){ return 2 + 2; }\n" });
	const files = [join(registro, "metrics.json"), join(registro, "intento-2", "metrics.json"), join(registro, "stream.jsonl")];
	const before = files.map(sha);
	const valid = lab(f, ["validate", "--series", "s", "--runs", f.runs]);
	assert.equal(valid.status, 0, valid.stderr);
	assert.match(valid.stdout, /juez válido: sí/, "las tareas salen de la propia serie");
	const res = lab(f, ["rejudge", "--series", "s", "--runs", f.runs]);
	assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
	const { entries, originalsUntouched } = rejudged(f);
	assert.equal(originalsUntouched, true);
	assert.deepEqual(files.map(sha), before);
	assert.deepEqual(entries.map((entry: Block) => [entry.attempt, entry.verifiable, entry.codeKind, (entry.judge as Block).passed, (entry.original as Block).ok]), [[1, true, "reconstrucción", 2, false], [2, true, "original", 2, false]]);

	const out = join(f.root, "informe.md");
	const report = lab(f, ["report", "--series", "s", "--runs", f.runs, "--out", out]);
	assert.equal(report.status, 0, report.stderr);
	const bytes = readFileSync(out);
	assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "UTF-8 con marca, para que Windows lo lea bien");
	const text = bytes.toString("utf8");
	assert.match(text, /## Recalificación/);
	assert.match(text, /\| t1-A-1 \| 1 \| no \(1\/2\) \| sí \(2\/2\) \| reconstrucción: /);
	assert.match(text, /Reintentos que no hacían falta .*t1-A-1/);
	assert.doesNotMatch(text, /\uFFFD|Ã/);
	const again = lab(f, ["report", "--series", "s", "--runs", f.runs, "--out", out]);
	assert.notEqual(again.status, 0, "no sobrescribe un informe");
	assert.deepEqual(readFileSync(out), bytes);
});

test("poda-lab: sin prueba suficiente, el primer intento queda como no verificable y no se cuenta como fallado", (t) => {
	const shell = (command: string): Block[] => [ask("m-sh", usage(1, 1), call("sh", "Bash", { command })), answer("sh", "")];
	const second = edit("e2", "suma(){ return 4; }", "suma(){ return 2 + 2; }");
	const final = "export function suma(){ return 2 + 2; }\n";
	const cases: { name: string; reason: RegExp; options: Parameters<typeof pastRun>[1] }[] = [
		{ name: "cambio sin registrar", reason: /no coincide en: suma\.mjs/, options: { first: edit("e1", "return 3", "return 4"), second, final: `${final}// otra mano\n` } },
		{ name: "consola en el reintento", reason: /pudo escribir la orden/, options: { first: edit("e1", "return 3", "return 4"), second: [...second, ...shell("git checkout -- otro.mjs")], final } },
		{ name: "otras líneas registradas", reason: /no son los registrados/, options: { first: edit("e1", "return 3", "return 4"), second, final, changes: { files: ["suma.mjs"], addedLines: 9, removedLines: 1 } } },
		{ name: "solo saltos de línea", reason: /saltos de línea/, options: { first: edit("e1", "return 3", "return 4"), second, final: final.replace("\n", "\r\n") } },
	];
	for (const { name, reason, options } of cases) {
		const f = fixture(t);
		pastRun(f, options);
		const res = lab(f, ["rejudge", "--series", "s", "--runs", f.runs]);
		assert.equal(res.status, 0, `${name}: ${res.stderr}`);
		const [first, last] = rejudged(f).entries;
		assert.equal(first.verifiable, false, name);
		assert.match(first.reason, reason, name);
		assert.equal(first.judge, null, name);
		assert.equal(last.verifiable, true, name);
		const report = lab(f, ["report", "--series", "s", "--runs", f.runs]);
		assert.match(report.stdout, /\| t1 \| A \| 1 \| no verificable \| sí \| 2 \|/, name);
		assert.match(report.stdout, /\| A \| 1 \| sin dato \| 100\.0 % \|/, name);
		assert.match(report.stdout, /\| A \| 1 \| 0\/1 \(1 no verificable\) \|.*\| sin dato \| sin dato \|\n/, `${name}: no es un fallo ni da un costo por tarea correcta`);
	}
});

test("poda-lab: una copia guardada manda sobre la reconstrucción, y si alguien la altera no se usa", (t) => {
	const f = fixture(t);
	const { registro } = pastRun(f, { first: [], second: [], final: GOOD });
	const copy = join(registro, "codigo", "archivos", "suma.mjs");
	put(copy, GOOD);
	put(join(registro, "codigo", "manifest.json"), JSON.stringify({ version: 1, base: "x", files: [{ path: "suma.mjs", deleted: false, sha256: sha(copy) }] }));
	assert.equal(lab(f, ["rejudge", "--series", "s", "--runs", f.runs]).status, 0);
	assert.deepEqual([rejudged(f).entries[0].codeKind, rejudged(f).entries[0].judge.ok], ["original", true]);
	put(copy, BASE);
	lab(f, ["rejudge", "--series", "s", "--runs", f.runs]);
	assert.equal(rejudged(f).entries[0].verifiable, false);
	assert.match(rejudged(f).entries[0].reason, /cambió: suma\.mjs/);
});

test("poda-lab: forensics separa lo repetido sin cambios de lo repetido tras una edición, y su reparto suma lo medido", (t) => {
	const f = fixture(t);
	const write = (arm: string, events: Block[]): void => {
		const registro = join(f.runs, "s", `t1-${arm}-1`, "registro");
		put(join(registro, "stream.jsonl"), lines(events));
		put(join(registro, "metrics.json"), JSON.stringify({ series: "s", arm, rep: "1", task: { id: "t1" }, wallMs: 2000, usage: { costUsd: 0.1, times: { toolsMs: 500, modelMs: 1500, waitingMs: 0 } } }));
	};
	const say = (id: string, use: Block): Block => ask(id, use, { type: "text", text: "listo" });
	write("A", [
		ask("a1", usage(1498, 0), call("r1", "Read", { file_path: "x.ts" })), answer("r1", "     1→alpha line one\n     2→beta line two"),
		say("a2", usage(98, 1500)),
		{ type: "result", usage: usage(1596, 1500, 20) },
	]);
	const look = (id: string, use: Block, path: string): Block => ask(id, use, call(`c-${id}`, "mcp__idu-pi__idu_do", { look: path }));
	const whole = "x.ts · 28 B\n\nalpha line one\nbeta line two\n";
	write("B", [
		look("b1", usage(998, 0), "x.ts"), answer("c-b1", whole),
		look("b2", usage(98, 1000), "x.ts"), answer("c-b2", whole),
		// The same message arrives once per block: it is one request.
		ask("b3", usage(98, 1100), { type: "text", text: "edito" }),
		ask("b3", usage(98, 1100), call("c-b3", "mcp__idu-pi__idu_do", { action: "edit", edit: { file: "x.ts", old: "beta line two", new: "gamma line 2" } })), answer("c-b3", "edited x.ts (+1 -1)\n@@\n-beta line two\n+gamma line 2"),
		look("b4", usage(48, 1200), "x.ts:1-2"), answer("c-b4", "x.ts:1-2 · 28 B\n\n1: alpha line one\n2: gamma line 2"),
		say("b5", usage(48, 1250)),
		{ type: "result", usage: { input_tokens: 10, cache_creation_input_tokens: 1290, cache_read_input_tokens: 4550, output_tokens: 50 } },
	]);
	const out = join(f.root, "salida");
	const res = lab(f, ["forensics", "--series", "s", "--runs", f.runs, "--out", out]);
	assert.equal(res.status, 0, res.stderr);
	const { attempts } = JSON.parse(readFileSync(join(out, "telemetria.json"), "utf8"));
	const b = attempts.find((attempt: Block) => attempt.arm === "B");
	assert.deepEqual([b.start, b.end, b.requests.length, b.balanced, b.sameCalls], [1000, 1300, 5, true, 1]);
	const calls = b.requests.flatMap((request: { calls: Block[] }) => request.calls);
	assert.deepEqual(calls.map((item: Block) => [item.category, item.unchangedChars, item.afterChangeChars]), [["lectura", 0, 0], ["lectura", 30, 0], ["edición", 0, 0], ["lectura", 0, 34]]);
	assert.equal(calls.some((item: Block) => "text" in item || "input" in item), false, "el JSON no repite el contenido");
	const shared = calls.reduce((sum: number, item: Block) => sum + (item.tokens as number), 0);
	assert.ok(Math.abs(shared - (300 - 50 + b.split.lastOutput)) < 0.001, "lo recibido es el crecimiento menos lo escrito");
	const a = attempts.find((attempt: Block) => attempt.arm === "A");
	assert.deepEqual([a.start, a.end, a.categories.lectura.calls, a.unchangedChars], [1500, 1600, 1, 0]);
	const page = readFileSync(join(out, "telemetria.md"), "utf8");
	assert.match(page, /\| contexto inicial \| 1500 \| 1000 \| −500 \|/);
	assert.match(page, /\| crecimiento \| 100 \| 300 \| \+200 \|/);
	assert.equal(existsSync(join(out, "t1-B-1-intento-1.md")), true);
});
