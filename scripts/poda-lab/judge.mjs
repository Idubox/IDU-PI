// judge: hidden tests over a copy of the workspace, base-commit diff and contamination check.
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
	REPO_ROOT,
	commandWithNode,
	fail,
	git,
	normalizePath,
	parseArgs,
	readJson,
	readTask,
	runCapture,
	writeJson,
} from "./common.mjs";

function parseNodeTestCounts(text) {
	let tests = null;
	let pass = null;
	const re = /(?:^|\r?\n)\s*(?:[ℹ#])\s*(tests|pass)\s+(\d+)/g;
	for (let match = re.exec(text); match; match = re.exec(text)) {
		if (match[1] === "tests") tests = Number(match[2]);
		else pass = Number(match[2]);
	}
	return tests === null ? null : { passed: pass ?? 0, total: tests };
}

function countUntrackedLines(path) {
	try {
		const text = readFileSync(path, "utf8");
		if (text.length === 0) return 0;
		const lines = text.split(/\r?\n/);
		return lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
	} catch {
		return null;
	}
}

function workspaceChanges(workspace) {
	const files = new Set();
	const tracked = new Map();
	const untracked = new Set();
	try {
		const status = git(["status", "--porcelain=v1", "-z", "-uall"], workspace);
		const records = status.split("\0");
		for (let at = 0; at < records.length; at++) {
			const record = records[at];
			if (record.length < 4) continue;
			const code = record.slice(0, 2);
			if (code.includes("R") || code.includes("C")) at += 1;
			const path = record.slice(3);
			if (!path) continue;
			files.add(path);
			if (code === "??") untracked.add(path);
		}
		const numstat = git(["diff", "HEAD", "--no-ext-diff", "--no-textconv", "--numstat", "-z"], workspace);
		const parts = numstat.split("\0");
		for (let at = 0; at < parts.length; at++) {
			const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(parts[at] ?? "");
			if (!match) continue;
			let path = match[3];
			if (path === "") {
				path = parts[at + 2] ?? "";
				at += 2;
			}
			if (!path) continue;
			files.add(path);
			tracked.set(path, {
				added: match[1] === "-" ? null : Number(match[1]),
				removed: match[2] === "-" ? null : Number(match[2]),
			});
		}
	} catch (err) {
		return { files: [], addedLines: null, removedLines: null, error: err instanceof Error ? err.message : String(err) };
	}
	let added = 0;
	let removed = 0;
	let addedKnown = false;
	let removedKnown = false;
	for (const [path, counts] of tracked) {
		if (counts.added !== null) {
			added += counts.added;
			addedKnown = true;
		}
		if (counts.removed !== null) {
			removed += counts.removed;
			removedKnown = true;
		}
	}
	for (const path of untracked) {
		const lines = countUntrackedLines(join(workspace, path));
		if (lines !== null) {
			added += lines;
			addedKnown = true;
		}
		removedKnown = true;
	}
	return {
		files: [...files].sort(),
		addedLines: addedKnown || tracked.size > 0 ? added : null,
		removedLines: removedKnown || tracked.size > 0 ? removed : null,
	};
}

function contaminationNeedles(taskDir) {
	const needles = new Set();
	const add = (value) => {
		if (!value) return;
		const normalized = normalizePath(value);
		if (normalized.length > 3) needles.add(normalized);
	};
	add(REPO_ROOT);
	needles.add("cross cli");
	if (taskDir) {
		const dir = resolve(taskDir);
		add(dir);
		let current = dir;
		for (let depth = 0; depth < 6; depth++) {
			const parent = dirname(current);
			if (parent === current) break;
			const base = basename(current);
			if (base.toLowerCase() === "tareas" || base.toLowerCase() === "poda-lab") add(current);
			current = parent;
		}
		if (basename(dirname(dir)).toLowerCase() === "tareas") add(dirname(dir));
	}
	return [...needles];
}

/**
 * What the agents asked of their tools in one line of a stream. Only that counts: the paths of PODA's own installation are
 * in every ARM B log, and a task's own files may name any folder, without anybody having looked there.
 */
function toolRequests(line) {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return [];
	}
	const found = [];
	const walk = (value, depth) => {
		if (!value || typeof value !== "object" || depth > 12) return;
		if (Array.isArray(value)) {
			for (const item of value) walk(item, depth + 1);
			return;
		}
		const named = [value.name, value.tool, value.toolName].some((name) => typeof name === "string");
		const input = named ? (value.input ?? value.arguments ?? value.args ?? value.state?.input) : undefined;
		if (input !== undefined) found.push(typeof input === "string" ? input : JSON.stringify(input));
		else if (typeof value.command === "string") found.push(value.command);
		for (const item of Object.values(value)) walk(item, depth + 1);
	};
	walk(event, 0);
	return found;
}

function scanFile(path, source, needles, matches) {
	if (!existsSync(path)) return;
	let text;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return;
	}
	for (const raw of text.split(/\r?\n/)) {
		if (!raw.trim()) continue;
		// JSON escapes Windows paths with double backslashes; both forms count as mentioning the path.
		const asked = toolRequests(raw).find((request) => {
			const normalized = request.replace(/\//g, "\\").replace(/\\{2,}/g, "\\").toLowerCase();
			return needles.some((needle) => normalized.includes(needle));
		});
		if (asked === undefined) continue;
		const line = asked.length > 180 ? `${asked.slice(0, 179)}…` : asked;
		matches.push(`${source}: ${line}`);
		if (matches.length >= 25) return;
	}
}

export async function judgeCommand(argv) {
	const args = parseArgs(argv, { values: ["run"] });
	if (!args.run) fail("judge necesita --run <dir>");
	let runDir = resolve(args.run);
	let workspace = join(runDir, "proyecto");
	if (!existsSync(workspace) && basename(runDir) === "proyecto" && existsSync(runDir)) {
		workspace = runDir;
		runDir = dirname(runDir);
	}
	const registro = join(runDir, "registro");
	const retryMetricsPath = join(registro, "intento-2", "metrics.json");
	const metricsPath = existsSync(retryMetricsPath) ? retryMetricsPath : join(registro, "metrics.json");
	const metrics = readJson(metricsPath);
	if (!metrics) fail(`No existe ${metricsPath}: corre run con --spend primero.`);
	const streamPath = join(dirname(metricsPath), "stream.jsonl");
	const taskDir = metrics.taskDir;
	if (!taskDir) fail("No sé de qué carpeta de tarea vienen las pruebas (falta taskDir en metrics.json).");
	const { task } = readTask(taskDir);

	const temp = mkdtempSync(join(tmpdir(), "poda-lab-judge-"));
	const judgeWorkspace = join(temp, "proyecto");
	let outputAll = "";
	const commands = [];
	let allOk = true;
	let passed = 0;
	let total = 0;
	let nonTestPassed = 0;
	let nonTestTotal = 0;
	let sawNodeTest = false;
	try {
		cpSync(workspace, judgeWorkspace, { recursive: true });
		const hidden = join(taskDir, "juez");
		if (existsSync(hidden)) cpSync(hidden, judgeWorkspace, { recursive: true, force: true });
		for (const raw of task.judge) {
			if (!Array.isArray(raw) || raw.length === 0) fail("judge contiene una orden vacía");
			const [cmd, cmdArgs] = commandWithNode(raw);
			const judgeEnv = { ...process.env };
			// The tests of a task never see the settings of the PODA, or of the agent, that runs the lab.
			for (const name of Object.keys(judgeEnv)) {
				if (/^(IDU_|PODA_|CLAUDE_CODE_|CLAUDECODE$|NODE_TEST_CONTEXT$|GIT_CONFIG_GLOBAL$|GH_CONFIG_DIR$|XDG_CONFIG_HOME$|GIT_TERMINAL_PROMPT$)/i.test(name)) delete judgeEnv[name];
			}
			const result = await runCapture(cmd, cmdArgs, { cwd: judgeWorkspace, env: judgeEnv, timeoutMs: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 });
			const text = `${result.out}${result.err}`;
			const ok = result.code === 0 && !result.timedOut;
			allOk = allOk && ok;
			outputAll += `$ ${raw.join(" ")}\n${text}${result.timedOut ? "\n[tiempo agotado]\n" : ""}\n`;
			commands.push({ command: raw.join(" "), exitCode: result.code, ok });
			const isNodeTest = raw[0] === "node" && raw[1] === "--test";
			if (isNodeTest) {
				sawNodeTest = true;
				const counts = parseNodeTestCounts(text);
				if (counts) {
					passed += counts.passed;
					total += counts.total;
				} else {
					total += 1;
					passed += ok ? 1 : 0;
				}
			} else {
				nonTestTotal += 1;
				nonTestPassed += ok ? 1 : 0;
			}
		}
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
	if (!sawNodeTest) {
		passed = nonTestPassed;
		total = nonTestTotal;
	}
	const outputTail = outputAll.slice(-4000);
	const changes = workspaceChanges(workspace);
	const needles = contaminationNeedles(taskDir);
	const matches = [];
	scanFile(streamPath, basename(dirname(streamPath)) === "intento-2" ? join("intento-2", "stream.jsonl") : "stream.jsonl", needles, matches);
	if (metrics.arm === "B" && Array.isArray(metrics.agentLogs)) {
		for (const entry of metrics.agentLogs) {
			const path = typeof entry === "string" ? entry : entry?.path;
			if (!path) continue;
			scanFile(path, `log ${basename(path)}`, needles, matches);
		}
	}
	const contaminated = matches.length > 0;
	const next = {
		...metrics,
		judge: { passed, total, ok: allOk, outputTail, commands },
		changes,
		contaminated,
		contaminationLines: matches,
	};
	writeJson(metricsPath, next);
	process.stdout.write(`judge: ${allOk ? "PASS" : "FAIL"} (${passed}/${total})${contaminated ? " · CONTAMINADO" : ""}\n`);
	for (const line of matches) process.stdout.write(`  ${line}\n`);
}
