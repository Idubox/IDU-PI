// run and context: execute one arm with a time limit, or only print the exact command without --spend.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { unwrapCmdExecutable } from "../../dist/src/cmdline.js";
import { killProcessTreeAsync } from "../../dist/src/poda/terminal/process-kill.js";
import { TurnUsageReader, readTurnUsage } from "../../dist/src/poda/terminal/turn-usage.js";
import {
	CONTEXT_PROMPT,
	DEFAULT_LIMIT_MIN,
	EFFORT,
	LAB_DIR,
	MODEL,
	armAArgs,
	armAEnv,
	armAEnvMap,
	armAInventoryViolations,
	armBEnv,
	claudeCommand,
	fail,
	fakeClaudeFromEnv,
	formatCommand,
	parseArgs,
	parseInitEvent,
	readClaudeQuota,
	readJson,
	readTask,
	runDirOf,
	runsRoot,
	writeJson,
} from "./common.mjs";

const RUNNER = join(LAB_DIR, "turn-runner.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function invSummary(inventory) {
	if (!inventory?.present) return null;
	return {
		tools: inventory.tools,
		mcpServers: inventory.mcpServers,
		skills: inventory.skills,
		slashCommands: inventory.slashCommands,
		plugins: inventory.plugins,
	};
}

function subagentCount(usage) {
	if (!usage) return { calls: null, requests: null };
	const calls = usage.calls ?? {};
	let count = null;
	if (calls && typeof calls === "object") {
		const agent = typeof calls.agent === "number" ? calls.agent : 0;
		const task = typeof calls.task === "number" ? calls.task : 0;
		count = agent + task;
	}
	return { calls: count, requests: typeof usage.subagentRequests === "number" ? usage.subagentRequests : null };
}

async function runArmA({ workspace, registro, prompt, limitMs, fakePath }) {
	const sessionId = randomUUID();
	const args = armAArgs({ prompt, sessionId });
	const display = claudeCommand(args, fakePath);
	let spawnCmd;
	try {
		spawnCmd = fakePath ? display : unwrapCmdExecutable("claude", args);
	} catch (err) {
		throw new Error(err instanceof Error ? err.message : String(err));
	}
	mkdirSync(registro, { recursive: true });
	const streamPath = join(registro, "stream.jsonl");
	const stderrPath = join(registro, "stderr.txt");
	const outFd = openSync(streamPath, "w");
	const errFd = openSync(stderrPath, "w");
	const env = armAEnv(process.env);
	const envMap = armAEnvMap(env);
	const reader = new TurnUsageReader("claude");
	const startedAt = Date.now();
	let inventory = null;
	let inventoryChecked = false;
	const violations = [];
	let killedFor = null;
	let timedOut = false;
	let stderrTail = "";
	let exitCode = null;
	let resultEvent = null;
	let closedResolved = false;

	const child = spawn(spawnCmd.command, spawnCmd.args, {
		cwd: workspace,
		env,
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});
	const closed = new Promise((resolve) => {
		child.once("close", (code) => {
			closedResolved = true;
			exitCode = code;
			resolve(code);
		});
		child.once("error", (err) => {
			closedResolved = true;
			stderrTail = `${stderrTail}${err.message}`.slice(-4000);
			resolve(1);
		});
	});
	const kill = (reason) => {
		if (killedFor) return;
		killedFor = reason;
		void killProcessTreeAsync(child.pid);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		kill("timeout");
	}, limitMs);
	timer.unref();

	let pending = "";
	const feed = (line) => {
		const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
		if (!clean.trim()) return;
		try {
			reader.read(clean);
		} catch {
			// a line the reader cannot use does not end the run
		}
		let event = null;
		try {
			event = JSON.parse(clean);
		} catch {
			// non JSON output is still kept in the raw stream
		}
		if (event?.type === "system" && event.subtype === "init" && !inventory) {
			inventory = parseInitEvent(clean);
			inventoryChecked = true;
			violations.push(...armAInventoryViolations(inventory));
			if (violations.length > 0) kill("invalid");
		} else if (event?.type === "result") {
			resultEvent = event;
		}
	};
	child.stdout.on("data", (chunk) => {
		writeSync(outFd, chunk);
		pending += chunk.toString("utf8");
		for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
			feed(pending.slice(0, at));
			pending = pending.slice(at + 1);
		}
	});
	child.stderr.on("data", (chunk) => {
		writeSync(errFd, chunk);
		stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4000);
	});
	await closed;
	clearTimeout(timer);
	if (!closedResolved) await sleep(100);
	if (pending.trim()) feed(pending);
	closeSync(outFd);
	closeSync(errFd);
	const endedAt = Date.now();
	const wallMs = Math.max(0, endedAt - startedAt);
	const usage = reader.finish({ wallMs, resumed: false });
	if (!inventory) violations.push("sin inventario");
	const valid = violations.length === 0;
	let status;
	if (timedOut) status = "timeout";
	else if (!valid) status = "invalid";
	else if (exitCode !== 0) status = "failed";
	else if (!resultEvent || resultEvent.is_error === true || resultEvent.subtype !== "success") status = "failed";
	else status = "ok";
	const text = typeof resultEvent?.result === "string" ? resultEvent.result : null;
	return {
		startedAt: new Date(startedAt).toISOString(),
		endedAt: new Date(endedAt).toISOString(),
		wallMs,
		limitMs,
		status,
		valid,
		invalidReason: violations.length > 0 ? violations.join("; ") : null,
		timedOut,
		exitCode,
		inventory: invSummary(inventory),
		usage,
		reply: {
			ok: status === "ok",
			text,
			sessionId: typeof resultEvent?.session_id === "string" ? resultEvent.session_id : sessionId,
			durationMs: wallMs,
			costUsd: usage.costUsd ?? null,
			violation: !valid,
		},
		stderrTail: stderrTail.trim().slice(-600),
		command: formatCommand(display.command, display.args),
		env: envMap,
		streamPath,
		childPid: child.pid ?? null,
		resultEventSeen: resultEvent !== null,
	};
}

async function runArmB({ workspace, registro, prompt, limitMs, fakePath, taskMeta }) {
	mkdirSync(registro, { recursive: true });
	const promptPath = join(registro, "prompt.txt");
	writeFileSync(promptPath, prompt, "utf8");
	const streamPath = join(registro, "stream.jsonl");
	const resultPath = join(registro, "resultado.json");
	const stderrPath = join(registro, "stderr.txt");
	const runnerArgs = [
		RUNNER,
		"--workspace", workspace,
		"--prompt-file", promptPath,
		"--stream", streamPath,
		"--result", resultPath,
		"--limit-ms", String(limitMs),
		"--model", MODEL,
		"--effort", EFFORT,
		...(fakePath ? ["--fake-claude", fakePath] : []),
	];
	const env = armBEnv(process.env);
	const startedAt = Date.now();
	const errFd = openSync(stderrPath, "w");
	const child = spawn(process.execPath, runnerArgs, {
		cwd: workspace,
		env,
		stdio: ["ignore", "ignore", "pipe"],
		windowsHide: true,
		detached: process.platform !== "win32",
	});
	let stderrTail = "";
	child.stderr.on("data", (chunk) => {
		writeSync(errFd, chunk);
		stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4000);
	});
	let hardTimedOut = false;
	const hardTimer = setTimeout(() => {
		hardTimedOut = true;
		void killProcessTreeAsync(child.pid);
	}, limitMs + 20_000);
	hardTimer.unref();
	let exitCode = 1;
	await new Promise((resolve) => {
		child.once("close", (code) => {
			exitCode = code ?? 1;
			resolve();
		});
		child.once("error", () => resolve());
	});
	clearTimeout(hardTimer);
	closeSync(errFd);
	const endedAt = Date.now();
	const wallMs = Math.max(0, endedAt - startedAt);
	const result = readJson(resultPath);
	if (!result) {
		const usage = existsSync(streamPath) ? readTurnUsage("claude", readFileSync(streamPath, "utf8").split(/\r?\n/), { wallMs, resumed: false }) : null;
		return {
			startedAt: new Date(startedAt).toISOString(),
			endedAt: new Date(endedAt).toISOString(),
			wallMs,
			limitMs,
			status: hardTimedOut ? "timeout" : "failed",
			valid: false,
			invalidReason: `el turn runner de ARM B no terminó (código ${exitCode})`,
			timedOut: hardTimedOut,
			exitCode,
			inventory: null,
			usage,
			reply: { ok: false, text: stderrTail.trim().slice(-600), sessionId: null, durationMs: wallMs, costUsd: null, violation: false },
			terminalId: null,
			parent: null,
			turnRecord: null,
			agentRuns: [],
			agentLogs: [],
			stop: { stopped: [], unconfirmed: [] },
			command: formatCommand(process.execPath, runnerArgs),
			env: Object.fromEntries(Object.entries(env).filter(([name]) => /^IDU_HOME$/i.test(name) || /^CLAUDE_CODE_DISABLE_CLAUDE_MDS$/i.test(name))),
			streamPath,
		};
	}
	const inventory = result.inventory ?? null;
	const valid = result.reply?.violation !== true && inventory?.present === true && !(hardTimedOut && !result.timedOut);
	const violations = [];
	if (!inventory?.present) violations.push("sin inventario");
	if (result.reply?.violation) violations.push(result.reply?.text || "violación reportada por el orquestador");
	let status;
	if (result.timedOut || hardTimedOut) status = "timeout";
	else if (!valid) status = "invalid";
	else if (result.reply?.ok !== true) status = "failed";
	else status = "ok";
	const parent = result.parent ?? null;
	const turnRecord = result.turnRecord ?? null;
	return {
		startedAt: new Date(startedAt).toISOString(),
		endedAt: new Date(endedAt).toISOString(),
		wallMs: result.wallMs ?? wallMs,
		limitMs,
		status,
		valid,
		invalidReason: violations.length > 0 ? violations.join("; ") : null,
		timedOut: Boolean(result.timedOut || hardTimedOut),
		exitCode,
		inventory: invSummary(inventory),
		usage: result.usage ?? null,
		reply: result.reply ?? null,
		terminalId: result.terminalId ?? null,
		parent,
		turnRecord,
		agentRuns: result.agentRuns ?? [],
		agentLogs: result.agentLogs ?? [],
		stop: result.stop ?? { stopped: [], unconfirmed: [] },
		stderrTail: stderrTail.trim().slice(-600),
		command: formatCommand(process.execPath, runnerArgs),
		env: { IDU_HOME: env.IDU_HOME ?? "(por defecto del usuario)", heredado: "sin IDU_WORKER/IDU_FLEET/IDU_PARENT/PODA_*/CLAUDECODE/CLAUDE_CODE_*" },
		streamPath,
	};
}

function buildMetrics({ task, series, arm, rep, taskDir, result, quota }) {
	const usage = result.usage ?? null;
	const turnRecord = arm === "B" && result.turnRecord ? { ...result.turnRecord, turn: { ...result.turnRecord.turn, quota } } : null;
	const agentRuns = arm === "B" ? result.agentRuns ?? [] : [];
	return {
		version: 1,
		task,
		taskDir,
		series,
		arm,
		rep: String(rep),
		startedAt: result.startedAt,
		endedAt: result.endedAt,
		wallMs: result.wallMs,
		limitMs: result.limitMs,
		status: result.status,
		valid: result.valid,
		invalidReason: result.invalidReason ?? null,
		timedOut: Boolean(result.timedOut),
		exitCode: result.exitCode ?? null,
		inventory: result.inventory ?? null,
		usage,
		quota,
		reply: result.reply ?? null,
		turnRecord,
		agentRuns,
		agentLogs: result.agentLogs ?? [],
		terminalId: result.terminalId ?? null,
		agentsStarted: arm === "B" ? (result.turnRecord ? agentRuns.length : null) : 0,
		nativeSubagents: subagentCount(usage),
		stop: result.stop ?? null,
		command: result.command,
		env: result.env,
		judge: null,
		changes: null,
		contaminated: null,
		contaminationLines: [],
	};
}

export async function runCommand(argv) {
	const args = parseArgs(argv, { flags: ["spend"], values: ["task", "arm", "rep", "series", "runs", "limit-min"] });
	if (!args.task) fail("run necesita --task <dir>");
	if (args.arm !== "A" && args.arm !== "B") fail("run necesita --arm A|B");
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("run necesita --series <name>");
	if (!args.rep || !/^\d+$/.test(args.rep)) fail("run necesita --rep N");
	const { dir, task, prompt } = readTask(args.task);
	if (prompt === null) fail(`Falta prompt.md en ${dir}`);
	const runDir = runDirOf({ taskId: task.id, arm: args.arm, rep: args.rep, series: args.series, runs: args.runs });
	const workspace = join(runDir, "proyecto");
	const registro = join(runDir, "registro");
	if (!existsSync(workspace)) fail(`No existe el workspace ${workspace}: corre prepare primero.`);
	const limitMin = args["limit-min"] !== undefined ? Number(args["limit-min"]) : DEFAULT_LIMIT_MIN;
	if (!Number.isFinite(limitMin) || limitMin <= 0) fail("--limit-min debe ser un número mayor que 0");
	const limitMs = Math.round(limitMin * 60_000);
	const fakePath = fakeClaudeFromEnv();
	if (args.arm === "B" && process.env.IDU_WORKER) fail("ARM B se niega a arrancar con IDU_WORKER en el entorno.");

	if (!args.spend) {
		if (args.arm === "A") {
			const sessionId = randomUUID();
			const argvShow = armAArgs({ prompt, sessionId });
			const shown = fakePath ? [fakePath, ...argvShow] : argvShow;
			process.stdout.write(`ARM A · sin --spend: no arranco nada.\n`);
			process.stdout.write(`workspace: ${workspace}\nregistro: ${registro}\n`);
			process.stdout.write(`comando: ${formatCommand(fakePath ? process.execPath : "claude", shown)}\n`);
			process.stdout.write(`entorno: CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 (y sin IDU_*, PODA_*, CLAUDECODE, CLAUDE_CODE_*)\n`);
		} else {
			const promptPath = join(registro, "prompt.txt");
			const streamPath = join(registro, "stream.jsonl");
			const resultPath = join(registro, "resultado.json");
			const runnerArgs = [
				RUNNER,
				"--workspace", workspace,
				"--prompt-file", promptPath,
				"--stream", streamPath,
				"--result", resultPath,
				"--limit-ms", String(limitMs),
				"--model", MODEL,
				"--effort", EFFORT,
				...(fakePath ? ["--fake-claude", fakePath] : []),
			];
			process.stdout.write(`ARM B · sin --spend: no arranco nada.\n`);
			process.stdout.write(`workspace: ${workspace}\nregistro: ${registro}\n`);
			process.stdout.write(`comando: ${formatCommand(process.execPath, runnerArgs)}\n`);
			process.stdout.write(`entorno: limpio (sin IDU_WORKER/IDU_FLEET/IDU_PARENT/PODA_*/CLAUDECODE/CLAUDE_CODE_*), conserva IDU_HOME\n`);
		}
		return;
	}

	mkdirSync(registro, { recursive: true });
	const quotaBefore = await readClaudeQuota();
	const runnerArgs = { workspace, registro, prompt, limitMs, fakePath, taskMeta: task };
	const result = args.arm === "A" ? await runArmA(runnerArgs) : await runArmB(runnerArgs);
	const quotaAfter = await readClaudeQuota();
	const quota = quotaBefore || quotaAfter ? { before: quotaBefore, after: quotaAfter } : null;
	const metrics = buildMetrics({ task, series: args.series, arm: args.arm, rep: args.rep, taskDir: dir, result, quota });
	writeJson(join(registro, "metrics.json"), metrics);
	process.stdout.write(
		`${metrics.arm} · ${task.id} · rep ${metrics.rep}: ${metrics.status}${metrics.valid ? "" : " (inválida)"} · ${(metrics.wallMs / 1000).toFixed(1)} s · ${metrics.usage?.requests ?? "sin dato"} peticiones\n`,
	);
	if (metrics.invalidReason) process.stdout.write(`motivo: ${metrics.invalidReason}\n`);
	process.stdout.write(`metrics: ${join(registro, "metrics.json")}\n`);
}

function contextSummary(arm, result) {
	const start = result.usage?.start ?? null;
	return {
		arm,
		status: result.status,
		valid: result.valid,
		newInput: start?.newInput ?? null,
		cacheWrite: start?.cacheWrite ?? null,
		cacheRead: start?.cacheRead ?? null,
		total: start?.total ?? null,
		tools: result.inventory?.tools ?? null,
		mcpServers: result.inventory?.mcpServers ?? null,
		skills: result.inventory?.skills ?? null,
		requests: result.usage?.requests ?? null,
	};
}

export async function contextCommand(argv) {
	const args = parseArgs(argv, { flags: ["spend"], values: ["arm", "runs", "limit-min"] });
	if (!["A", "B", "both"].includes(args.arm)) fail("context necesita --arm A|B|both");
	const arms = args.arm === "both" ? ["A", "B"] : [args.arm];
	if (arms.includes("B") && args.spend && process.env.IDU_WORKER) fail("ARM B se niega a arrancar con IDU_WORKER en el entorno.");
	const limitMin = args["limit-min"] !== undefined ? Number(args["limit-min"]) : DEFAULT_LIMIT_MIN;
	const limitMs = Math.round(limitMin * 60_000);
	const fakePath = fakeClaudeFromEnv();
	const stamp = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
	if (!args.spend) {
		for (const arm of arms) {
			const runDir = join(runsRoot(args.runs), "context", `${arm}-${stamp}`);
			const workspace = join(runDir, "proyecto");
			const registro = join(runDir, "registro");
			if (arm === "A") {
				const sessionId = randomUUID();
				const show = armAArgs({ prompt: CONTEXT_PROMPT, sessionId });
				process.stdout.write(`ARM A · context · sin --spend: no arranco nada.\n`);
				process.stdout.write(`workspace vacío: ${workspace}\n`);
				process.stdout.write(`comando: ${formatCommand(fakePath ? process.execPath : "claude", fakePath ? [fakePath, ...show] : show)}\n`);
			} else {
				const runnerArgs = [
					RUNNER,
					"--workspace", workspace,
					"--prompt-file", join(registro, "prompt.txt"),
					"--stream", join(registro, "stream.jsonl"),
					"--result", join(registro, "resultado.json"),
					"--limit-ms", String(limitMs),
					"--model", MODEL,
					"--effort", EFFORT,
					...(fakePath ? ["--fake-claude", fakePath] : []),
				];
				process.stdout.write(`ARM B · context · sin --spend: no arranco nada.\n`);
				process.stdout.write(`workspace vacío: ${workspace}\n`);
				process.stdout.write(`comando: ${formatCommand(process.execPath, runnerArgs)}\n`);
			}
		}
		return;
	}
	const out = {};
	for (const arm of arms) {
		const runDir = join(runsRoot(args.runs), "context", `${arm}-${stamp}`);
		const workspace = join(runDir, "proyecto");
		const registro = join(runDir, "registro");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(registro, { recursive: true });
		const prompt = CONTEXT_PROMPT;
		const result =
			arm === "A"
				? await runArmA({ workspace, registro, prompt, limitMs, fakePath })
				: await runArmB({ workspace, registro, prompt, limitMs, fakePath, taskMeta: { id: "context" } });
		const task = { id: "context", title: "contexto inicial", difficulty: null, source: null };
		const metrics = buildMetrics({ task, series: "context", arm, rep: "0", taskDir: null, result, quota: null });
		writeJson(join(registro, "metrics.json"), metrics);
		out[arm] = contextSummary(arm, result);
	}
	process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
