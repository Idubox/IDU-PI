// rejudge: judges again every solution that is still there or can be rebuilt exactly. No model runs and the records of the
// runs are never written: the new verdicts go to a file of their own. validate: the task itself, unfixed and solved.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CODE_DIR, materialize, readCode } from "./code-copy.mjs";
import { fail, parseArgs, readJson, readTask, runsRoot, writeJson } from "./common.mjs";
import { evaluate } from "./evaluate.mjs";
import { sha256File } from "./freeze.mjs";
import { workspaceChanges } from "./judge.mjs";
import { makeWorkspace } from "./prepare.mjs";
import { rebuildFirstAttempt } from "./replay.mjs";

export const REJUDGE_NAME = "recalificacion";

const brief = ({ passed, total, ok, failedTests = [], commands = [] }) => ({ passed, total, ok, failedTests, commands });

/** Why the code in `workspace` is not the one that was measured, or null when files and line counts match the record. */
function mismatchWith(recorded, workspace) {
	if (!recorded || !Array.isArray(recorded.files)) return null;
	const now = workspaceChanges(workspace);
	if (now.error) return now.error;
	const same = JSON.stringify(now.files) === JSON.stringify([...recorded.files].sort()) && now.addedLines === recorded.addedLines && now.removedLines === recorded.removedLines;
	return same ? null : `los cambios (+${now.addedLines}/−${now.removedLines}) no son los registrados (+${recorded.addedLines}/−${recorded.removedLines})`;
}

async function withTemp(work) {
	const temp = mkdtempSync(join(tmpdir(), "poda-lab-code-"));
	try {
		return await work(temp);
	} finally {
		rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
}

/** Where the code of an attempt comes from. `files` is null when the project on disk is that attempt. */
function sourceOf({ workspace, registro, attemptDir, taskDir, isLast }) {
	const saved = join(attemptDir, CODE_DIR);
	if (existsSync(join(saved, "manifest.json"))) return { kind: "original", source: "copia guardada al terminar el intento", files: readCode(saved) };
	if (isLast) return { kind: "original", source: "proyecto en disco", files: null };
	const rebuilt = rebuildFirstAttempt({ workspace, taskDir, registro });
	if (!rebuilt.ok) return { source: null, reason: `no hay copia del intento y no se puede probar su reconstrucción: ${rebuilt.reason}` };
	return { kind: "reconstrucción", source: "ediciones registradas, repetidas desde la base", files: rebuilt.files };
}

async function rejudgeAttempt({ runDir, n, isLast, outputDir, name }) {
	const workspace = join(runDir, "proyecto");
	const registro = join(runDir, "registro");
	const attemptDir = n === 1 ? registro : join(registro, "intento-2");
	const metrics = readJson(join(attemptDir, "metrics.json"));
	const entry = { run: name, task: metrics.task?.id ?? null, arm: metrics.arm, rep: metrics.rep, attempt: n, original: metrics.judge ? brief(metrics.judge) : null };
	const unverifiable = (reason) => ({ ...entry, verifiable: false, reason, source: null, judge: null });
	try {
		if (!existsSync(workspace)) return unverifiable("falta la carpeta proyecto");
		if (!metrics.taskDir || !existsSync(metrics.taskDir)) return unverifiable("falta la carpeta de la tarea");
		const { task } = readTask(metrics.taskDir);
		const found = sourceOf({ workspace, registro, attemptDir, taskDir: metrics.taskDir, isLast });
		if (!found.source) return unverifiable(found.reason);
		if (found.kind !== "original" && !Array.isArray(metrics.changes?.files)) return unverifiable("no se registraron los cambios del intento: no hay con qué comprobar la reconstrucción");
		return await withTemp(async (temp) => {
			let code = workspace;
			if (found.files) {
				code = join(temp, "proyecto");
				materialize({ workspace, taskDir: metrics.taskDir, files: found.files, dest: code });
			}
			const mismatch = mismatchWith(metrics.changes, code);
			if (mismatch) return unverifiable(mismatch);
			const { judge, output } = await evaluate({ workspace: code, taskDir: metrics.taskDir, task });
			const outputFile = join(outputDir, `${name}-intento-${n}.txt`);
			mkdirSync(outputDir, { recursive: true });
			writeFileSync(outputFile, output, "utf8");
			return {
				...entry,
				verifiable: true,
				codeKind: found.kind,
				source: found.source,
				checkedAgainstRecordedChanges: Array.isArray(metrics.changes?.files),
				judge: { ...brief(judge), isolatedIduHome: judge.isolatedIduHome, realSettingsUntouched: judge.realSettingsUntouched },
			};
		});
	} catch (err) {
		return unverifiable(err instanceof Error ? err.message : String(err));
	}
}

function runNamesOf(root) {
	return readdirSync(root)
		.filter((name) => existsSync(join(root, name, "registro", "metrics.json")))
		.sort();
}

function recordsState(root, names) {
	const state = [];
	for (const name of names) {
		for (const file of [["metrics.json"], ["stream.jsonl"], ["resultado.json"], ["intento-2", "metrics.json"], ["intento-2", "stream.jsonl"], ["intento-2", "resultado.json"]]) {
			const path = join(root, name, "registro", ...file);
			if (existsSync(path)) state.push([path, sha256File(path)]);
		}
	}
	return JSON.stringify(state);
}

const scoreOf = (judge) => (judge ? `${judge.ok ? "pasa" : "no pasa"} ${judge.passed}/${judge.total}` : "sin calificar");

export async function rejudgeCommand(argv) {
	const args = parseArgs(argv, { values: ["series", "runs"] });
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("rejudge necesita --series <name>");
	const root = join(runsRoot(args.runs), args.series);
	if (!existsSync(root)) fail(`No existe la serie ${root}`);
	const names = runNamesOf(root);
	if (names.length === 0) fail(`La serie ${root} no tiene corridas con metrics.json`);
	const before = recordsState(root, names);
	const entries = [];
	for (const name of names) {
		const runDir = join(root, name);
		const count = existsSync(join(runDir, "registro", "intento-2", "metrics.json")) ? 2 : 1;
		for (let n = 1; n <= count; n++) {
			const entry = await rejudgeAttempt({ runDir, n, isLast: n === count, outputDir: join(root, REJUDGE_NAME), name });
			entries.push(entry);
			const result = entry.verifiable ? `${scoreOf(entry.judge)} (código ${entry.codeKind}: ${entry.source})` : `no verificable: ${entry.reason}`;
			process.stdout.write(`${name} · intento ${n}: antes ${scoreOf(entry.original)} → ahora ${result}\n`);
			for (const failed of entry.judge?.failedTests ?? []) process.stdout.write(`  falla: ${failed}\n`);
		}
	}
	const originalsUntouched = recordsState(root, names) === before;
	const path = join(root, `${REJUDGE_NAME}.json`);
	writeJson(path, { version: 1, series: args.series, at: new Date().toISOString(), originalsUntouched, entries });
	process.stdout.write(`registros originales sin cambios: ${originalsUntouched ? "sí" : "NO"}\nrecalificación: ${path}\n`);
	if (!originalsUntouched) fail("Los registros originales cambiaron mientras se recalificaba.");
}

function applySolution(patch, workspace) {
	let last;
	for (const extra of [[], ["--ignore-whitespace"]]) {
		try {
			execFileSync("git", ["apply", "--whitespace=nowarn", ...extra, patch], { cwd: workspace, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
			return;
		} catch (err) {
			last = err;
		}
	}
	fail(`No pude aplicar ${patch}: ${String(last?.stderr ?? last?.message ?? last).trim().slice(0, 600)}`);
}

/** The judge is only worth trusting when the unfixed project fails and the reference solution passes everything. */
export async function validateCommand(argv) {
	const args = parseArgs(argv, { values: ["task", "series", "runs", "out"] });
	if (!args.task && !args.series) fail("validate necesita --task <dir> o --series <name>");
	const dirs = args.task ? [args.task] : tasksOfSeries(join(runsRoot(args.runs), args.series));
	if (dirs.length === 0) fail("La serie no tiene corridas que digan su carpeta de tarea.");
	const tasks = [];
	for (const dir of dirs) tasks.push(await validateTask(dir));
	if (args.out) writeJson(resolve(args.out), { version: 1, tasks });
	if (tasks.some((item) => !item.valid)) process.exitCode = 1;
}

function tasksOfSeries(root) {
	if (!existsSync(root)) fail(`No existe la serie ${root}`);
	return [...new Set(runNamesOf(root).map((name) => readJson(join(root, name, "registro", "metrics.json"))?.taskDir).filter((dir) => typeof dir === "string"))].sort();
}

async function validateTask(taskPath) {
	const { dir, task } = readTask(taskPath);
	const patches = readdirSync(dir).filter((name) => /^soluci[oó]n.*\.(patch|diff)$/i.test(name));
	if (patches.length !== 1) {
		const reason = `hace falta una solución de referencia (solucion.patch) y hay ${patches.length}`;
		process.stdout.write(`${task.id} · no validada: ${reason}. En la carpeta hay: ${readdirSync(dir).join(", ")}\n`);
		return { task: task.id, valid: false, reason };
	}
	const patch = join(dir, patches[0]);
	const result = await withTemp(async (temp) => {
		const workspace = join(temp, "proyecto");
		await makeWorkspace({ dir, task, workspace });
		const unfixed = await evaluate({ workspace, taskDir: dir, task });
		applySolution(patch, workspace);
		const solved = await evaluate({ workspace, taskDir: dir, task });
		return { unfixed, solved };
	});
	const valid = !result.unfixed.judge.ok && result.solved.judge.ok;
	process.stdout.write(`${task.id} · sin arreglar: ${scoreOf(result.unfixed.judge)}\n`);
	for (const name of result.unfixed.judge.failedTests) process.stdout.write(`  falla: ${name}\n`);
	process.stdout.write(`${task.id} · solución de referencia: ${scoreOf(result.solved.judge)}\n`);
	for (const name of result.solved.judge.failedTests) process.stdout.write(`  falla: ${name}\n`);
	process.stdout.write(`configuración real sin cambios: ${result.unfixed.judge.realSettingsUntouched && result.solved.judge.realSettingsUntouched ? "sí" : "NO"}\n`);
	process.stdout.write(`juez válido: ${valid ? "sí" : "NO"}\n`);
	return { task: task.id, valid, unfixed: result.unfixed.judge, solved: result.solved.judge };
}
