// One evaluation of a solution: the hidden tests of the task over a throwaway copy, with an IDU_HOME of its own.
// Same mechanism as scripts/run-tests-isolated.mjs: without it, code that reads ~/.idu sees the fleet of whoever judges.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getIduHome } from "../../dist/src/config-defaults.js";
import { mochilaPath } from "../../dist/src/poda/terminal/mochila.js";
import { commandWithNode, fail, runCapture } from "./common.mjs";
import { sha256File } from "./freeze.mjs";

const DROPPED = /^(IDU_|PODA_|CLAUDE_CODE_|CLAUDECODE$|NODE_TEST_CONTEXT$|GIT_CONFIG_GLOBAL$|GH_CONFIG_DIR$|XDG_CONFIG_HOME$|GIT_TERMINAL_PROMPT$)/i;

/** The tests of a task never see the settings of the PODA, of the agent, or of the user that runs the lab. */
export function judgeEnvOf(isolatedHome, env = process.env) {
	const out = {};
	for (const [name, value] of Object.entries(env)) if (value !== undefined && !DROPPED.test(name)) out[name] = value;
	out.IDU_HOME = isolatedHome;
	return out;
}

export function parseNodeTestCounts(text) {
	let tests = null;
	let pass = null;
	const re = /(?:^|\r?\n)\s*(?:[ℹ#])\s*(tests|pass)\s+(\d+)/g;
	for (let match = re.exec(text); match; match = re.exec(text)) {
		if (match[1] === "tests") tests = Number(match[2]);
		else pass = Number(match[2]);
	}
	return tests === null ? null : { passed: pass ?? 0, total: tests };
}

/** Names of the failed tests, once each, from the spec or the TAP output of node. */
export function failedTestsOf(text) {
	const found = new Set();
	for (const raw of text.split(/\r?\n/)) {
		const spec = /^\s*✖\s+(.+?)\s+\([\d.]+m?s\)\s*$/.exec(raw);
		const tap = /^\s*not ok \d+ - (.+?)\s*$/.exec(raw);
		const name = spec?.[1] ?? tap?.[1];
		if (name && !/\.test\.[cm]?js$/.test(name)) found.add(name);
	}
	return [...found];
}

/**
 * Hashes of the user's real settings, to prove that an evaluation left them as they were. Contents are never kept, and the
 * files are listed here because the readers of PODA create the folders that are missing.
 */
export function realSettingsState() {
	const home = getIduHome();
	const fleets = join(home, "fleets");
	const named = existsSync(fleets) ? readdirSync(fleets).filter((name) => name.endsWith(".json")).sort().map((name) => join(fleets, name)) : [];
	const files = [join(home, "config.json"), join(home, "profiles.json"), join(home, "fleets.json"), mochilaPath(home), ...named];
	return JSON.stringify(files.map((path) => [path, existsSync(path) ? sha256File(path) : null]));
}

/** Judges `workspace` without touching it. Every call has its own copy and its own empty IDU_HOME, removed at the end. */
export async function evaluate({ workspace, taskDir, task }) {
	const before = realSettingsState();
	const temp = mkdtempSync(join(tmpdir(), "poda-lab-judge-"));
	const judgeWorkspace = join(temp, "proyecto");
	const isolatedHome = join(temp, "idu-home");
	const env = judgeEnvOf(isolatedHome);
	let output = "";
	const commands = [];
	let ok = true;
	let passed = 0;
	let total = 0;
	let otherPassed = 0;
	let otherTotal = 0;
	let sawNodeTest = false;
	try {
		mkdirSync(isolatedHome);
		cpSync(workspace, judgeWorkspace, { recursive: true });
		const hidden = join(taskDir, "juez");
		if (existsSync(hidden)) cpSync(hidden, judgeWorkspace, { recursive: true, force: true });
		for (const raw of task.judge) {
			if (!Array.isArray(raw) || raw.length === 0) fail("judge contiene una orden vacía");
			const [cmd, cmdArgs] = commandWithNode(raw);
			const result = await runCapture(cmd, cmdArgs, { cwd: judgeWorkspace, env, timeoutMs: 5 * 60_000, maxBuffer: 4 * 1024 * 1024 });
			const text = `${result.out}${result.err}`;
			const commandOk = result.code === 0 && !result.timedOut;
			ok = ok && commandOk;
			output += `$ ${raw.join(" ")}\n${text}${result.timedOut ? "\n[tiempo agotado]\n" : ""}\n`;
			commands.push({ command: raw.join(" "), exitCode: result.code, ok: commandOk });
			if (raw[0] === "node" && raw[1] === "--test") {
				sawNodeTest = true;
				const counts = parseNodeTestCounts(text) ?? { passed: commandOk ? 1 : 0, total: 1 };
				passed += counts.passed;
				total += counts.total;
			} else {
				otherTotal += 1;
				otherPassed += commandOk ? 1 : 0;
			}
		}
	} finally {
		rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	}
	return {
		judge: {
			passed: sawNodeTest ? passed : otherPassed,
			total: sawNodeTest ? total : otherTotal,
			ok,
			failedTests: failedTestsOf(output),
			outputTail: output.slice(-4000),
			commands,
			isolatedIduHome: true,
			realSettingsUntouched: realSettingsState() === before,
		},
		output,
	};
}
