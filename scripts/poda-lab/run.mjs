// run and context: execute one arm with a time limit, or only print the exact command without --spend.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { unwrapCmdExecutable } from "../../dist/src/cmdline.js";
import { podaLearningDir } from "../../dist/src/poda/learning-dir.js";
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
import { CODE_DIR, saveCode } from "./code-copy.mjs";
import { copyFrozenLearning, copyLearningSnapshot, FROZEN_LEARNING_NAME, frozenLearningHash, verifyFreeze } from "./freeze.mjs";
import { runFingerprint } from "./fingerprint.mjs";

const RUNNER = join(LAB_DIR, "turn-runner.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const RETRY_PROMPT = "El trabajo todavía no cumple todo lo pedido. Revisa los criterios de la tarea original, corrige lo que falte y vuelve a comprobarlo.";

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

async function runArmA({ workspace, registro, prompt, limitMs, fakePath, resumeSessionId = null }) {
	const resumed = resumeSessionId !== null && resumeSessionId !== undefined;
	const sessionId = resumeSessionId ?? randomUUID();
	const args = armAArgs({ prompt, sessionId, resume: resumed });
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
			reader.read(clean, Date.now());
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
	const usage = reader.finish({ wallMs, resumed });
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
		claudeVersion: inventory?.claudeVersion ?? null,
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

async function runArmB({ workspace, registro, prompt, limitMs, fakePath, taskMeta, learningDir = null, resumeSessionId = null, terminalId = null, turnId = null, earlierPromptPath = null }) {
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
		...(resumeSessionId ? ["--session-id", resumeSessionId] : []),
		...(terminalId ? ["--terminal-id", terminalId] : []),
		...(turnId ? ["--turn-id", String(turnId)] : []),
		...(earlierPromptPath ? ["--earlier-prompt-file", earlierPromptPath] : []),
		...(fakePath ? ["--fake-claude", fakePath] : []),
	];
	const env = armBEnv(process.env);
	// armBEnv drops PODA_*: the fresh learning copy is set afterwards and inherited by everything turn-runner starts.
	if (learningDir) env.PODA_LEARNING_DIR = learningDir;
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
	const envShown = {
		IDU_HOME: env.IDU_HOME ?? "(por defecto del usuario)",
		...(learningDir ? { PODA_LEARNING_DIR: learningDir } : {}),
		heredado: "sin IDU_WORKER/IDU_FLEET/IDU_PARENT/PODA_*/CLAUDECODE/CLAUDE_CODE_*",
	};
	if (!result) {
		const usage = existsSync(streamPath) ? readTurnUsage("claude", readFileSync(streamPath, "utf8").split(/\r?\n/), { wallMs, resumed: Boolean(resumeSessionId) }) : null;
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
			claudeVersion: null,
			usage,
			reply: { ok: false, text: stderrTail.trim().slice(-600), sessionId: null, durationMs: wallMs, costUsd: null, violation: false },
			terminalId: null,
			parent: null,
			turnRecord: null,
			agentRuns: [],
			agentRecords: [],
			agentLogs: [],
			terminalRunIds: null,
			stop: { stopped: [], unconfirmed: [] },
			command: formatCommand(process.execPath, runnerArgs),
			env: envShown,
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
		claudeVersion: result.claudeVersion ?? inventory?.claudeVersion ?? null,
		usage: result.usage ?? null,
		reply: result.reply ?? null,
		terminalId: result.terminalId ?? null,
		parent,
		turnRecord,
		agentRuns: result.agentRuns ?? [],
		agentRecords: result.agentRecords ?? [],
		agentLogs: result.agentLogs ?? [],
		terminalRunIds: result.terminalRunIds ?? result.terminalRuns ?? [],
		stop: result.stop ?? { stopped: [], unconfirmed: [] },
		stderrTail: stderrTail.trim().slice(-600),
		command: formatCommand(process.execPath, runnerArgs),
		env: envShown,
		streamPath,
	};
}

function buildMetrics({ task, series, arm, rep, taskDir, result, quota, config = null, attempt = null }) {
	const usage = result.usage ?? null;
	const turnRecord = arm === "B" && result.turnRecord ? { ...result.turnRecord, turn: { ...result.turnRecord.turn, quota } } : null;
	const agentRuns = arm === "B" ? result.agentRuns ?? [] : [];
	return {
		version: 1,
		...(attempt ? { attempt } : {}),
		task,
		taskDir,
		series,
		arm,
		rep: String(rep),
		config,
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
		agentRecords: arm === "B" ? result.agentRecords ?? [] : [],
		agentLogs: result.agentLogs ?? [],
		terminalId: result.terminalId ?? null,
		terminalRunIds: arm === "B" ? result.terminalRunIds ?? null : null,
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

const measured = (value) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);

function lastResultEvent(streamPath) {
	if (!streamPath || !existsSync(streamPath)) return null;
	let last = null;
	for (const raw of readFileSync(streamPath, "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		try {
			const event = JSON.parse(line);
			if (event && typeof event === "object" && event.type === "result") last = event;
		} catch {
			// ignore non JSON lines
		}
	}
	return last;
}

function normalizeModelUsage(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const out = {};
	for (const [id, entry] of Object.entries(value)) {
		if (!entry || typeof entry !== "object") continue;
		out[id] = {
			newInput: measured(entry.inputTokens),
			cacheRead: measured(entry.cacheReadInputTokens),
			cacheWrite: measured(entry.cacheCreationInputTokens),
			output: measured(entry.outputTokens),
			costUsd: measured(entry.costUSD),
		};
	}
	return out;
}

function diffNumber(curEntry, prevEntry, field) {
	if (curEntry && curEntry[field] === null) return null;
	if (prevEntry && prevEntry[field] === null) return null;
	const cur = curEntry ? (curEntry[field] ?? 0) : 0;
	const prev = prevEntry ? (prevEntry[field] ?? 0) : 0;
	if (cur < prev) return null;
	const diff = cur - prev;
	// Dollars are reported with a few decimals: avoid 0.03 - 0.01 = 0.019999999999999997.
	return field === "costUsd" ? Math.round(diff * 1e9) / 1e9 : diff;
}

/**
 * A resumed Claude result reports `result.usage` for this attempt only, while modelUsage and total_cost_usd are
 * cumulative for the session. Subtract attempt 1's cumulative result event; if it had none, the attempt's own cost and
 * models are unknown and the cumulative stays available as the total.
 */
export function adjustRetryUsage(usage, prevEvent, curEvent) {
	const adjusted = { ...(usage ?? {}) };
	const prevCost = measured(prevEvent?.total_cost_usd);
	const curCost = measured(curEvent?.total_cost_usd);
	const prevModels = prevEvent ? normalizeModelUsage(prevEvent.modelUsage) : null;
	const curModels = curEvent ? normalizeModelUsage(curEvent.modelUsage) : null;
	const diffCost =
		// A session total that went down is not a total: unknown, and the report says so.
		prevEvent && curEvent && prevCost !== null && curCost !== null && curCost >= prevCost ? Math.round((curCost - prevCost) * 1e9) / 1e9 : null;
	let diffModels = null;
	if (prevEvent && curEvent && prevModels && curModels) {
		diffModels = {};
		for (const id of new Set([...Object.keys(prevModels), ...Object.keys(curModels)])) {
			const curEntry = curModels[id] ?? null;
			const prevEntry = prevModels[id] ?? null;
			diffModels[id] = {
				newInput: diffNumber(curEntry, prevEntry, "newInput"),
				cacheRead: diffNumber(curEntry, prevEntry, "cacheRead"),
				cacheWrite: diffNumber(curEntry, prevEntry, "cacheWrite"),
				output: diffNumber(curEntry, prevEntry, "output"),
				costUsd: diffNumber(curEntry, prevEntry, "costUsd"),
			};
		}
	}
	const account = adjusted.account ?? null;
	const harness = account?.harness ?? "claude";
	adjusted.account = account ? { ...account, costUsd: diffCost, costOrigin: diffCost === null ? null : harness } : null;
	adjusted.costUsd = diffCost;
	adjusted.costOrigin = diffCost === null ? null : harness;
	adjusted.models = diffModels;
	adjusted.everyone = null;
	if (diffModels && (Object.keys(diffModels).length > 1 || (adjusted.subagentRequests ?? 0) > 0)) {
		const entries = Object.values(diffModels);
		const sumField = (field) => {
			const values = entries.map((entry) => entry[field]);
			if (values.some((value) => value === null)) return null;
			return values.length === 0 ? null : values.reduce((total, value) => total + value, 0);
		};
		const newInput = sumField("newInput");
		const cacheRead = sumField("cacheRead");
		const cacheWrite = sumField("cacheWrite");
		const output = sumField("output");
		if (newInput !== null || cacheRead !== null || cacheWrite !== null || output !== null) {
			adjusted.everyone = {
				version: 1,
				harness,
				newInput,
				inputTotal: newInput !== null && cacheRead !== null && cacheWrite !== null ? newInput + cacheRead + cacheWrite : null,
				cacheRead,
				cacheWrite,
				outputVisible: output,
				reasoning: null,
				costUsd: diffCost,
				costOrigin: diffCost === null ? null : harness,
				cacheAccounting: "separate",
				reasoningAccounting: "inclusive",
			};
		}
	}
	adjusted.cumulativeCostUsd = curCost;
	adjusted.cumulativeModels = curModels;
	adjusted.previousCumulativeCostUsd = prevCost;
	return adjusted;
}

function retryDryRun({ arm, workspace, attempt2Dir, sessionId, terminalId, learningDir, limitMs, fakePath }) {
	const args = armAArgs({ prompt: RETRY_PROMPT, sessionId, resume: true });
	if (arm === "A") {
		process.stdout.write(`ARM A · reintento (intento 2) · sin --spend: no arranco nada.\n`);
		process.stdout.write(`workspace: ${workspace}\nregistro: ${attempt2Dir}\n`);
		const shown = fakePath ? [fakePath, ...args] : args;
		process.stdout.write(`comando: ${formatCommand(fakePath ? process.execPath : "claude", shown)}\n`);
		process.stdout.write(`entorno: CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 (y sin IDU_*, PODA_*, CLAUDECODE, CLAUDE_CODE_*)\n`);
		return;
	}
	const runnerArgs = [
		RUNNER,
		"--workspace", workspace,
		"--prompt-file", join(attempt2Dir, "prompt.txt"),
		"--stream", join(attempt2Dir, "stream.jsonl"),
		"--result", join(attempt2Dir, "resultado.json"),
		"--limit-ms", String(limitMs),
		"--model", MODEL,
		"--effort", EFFORT,
		"--session-id", sessionId,
		"--terminal-id", terminalId,
		"--turn-id", "2",
		"--earlier-prompt-file", join(attempt2Dir, "..", "prompt.txt"),
		...(fakePath ? ["--fake-claude", fakePath] : []),
	];
	process.stdout.write(`ARM B · reintento (intento 2) · sin --spend: no arranco nada.\n`);
	process.stdout.write(`workspace: ${workspace}\nregistro: ${attempt2Dir}\n`);
	process.stdout.write(`comando: ${formatCommand(process.execPath, runnerArgs)}\n`);
	process.stdout.write(`entorno: limpio (sin IDU_WORKER/IDU_FLEET/IDU_PARENT/PODA_*/CLAUDECODE/CLAUDE_CODE_*), conserva IDU_HOME y PODA_LEARNING_DIR=${learningDir}\n`);
}

async function retryRun({ args, task, taskDir, workspace, runDir, registro, limitMs, fakePath, seriesFreezeHash }) {
	const attempt1Path = join(registro, "metrics.json");
	const attempt2Dir = join(registro, "intento-2");
	const attempt2Path = join(attempt2Dir, "metrics.json");
	const attempt1 = readJson(attempt1Path);
	if (!attempt1) fail(`No existe ${attempt1Path}: corre run y judge del primer intento antes de reintentar.`);
	const attempt2 = readJson(attempt2Path);
	const last = attempt2 ?? attempt1;
	const lastAttempt = attempt2 ? 2 : 1;
	if (!last.judge || typeof last.judge !== "object") fail("El último intento todavía no está juzgado: corre judge antes de reintentar.");
	if (last.judge.ok === true) {
		process.stdout.write("El último intento ya pasó: no hay nada que reintentar.\n");
		return;
	}
	if (lastAttempt >= 2) {
		process.stdout.write("Ya se hicieron los 2 intentos permitidos: no hay más reintentos.\n");
		return;
	}
	const sessionId =
		attempt1.reply?.sessionId ??
		(lastResultEvent(join(registro, "stream.jsonl"))?.session_id ?? null);
	if (typeof sessionId !== "string" || !sessionId) fail("No sé qué sesión retomar: falta sessionId en metrics.json del primer intento.");
	const terminalId = attempt1.terminalId ?? null;
	if (args.arm === "B" && !terminalId) fail("No sé qué terminal retomar: falta terminalId en metrics.json del primer intento.");
	const learningDir = join(runDir, "aprendizaje");
	if (args.arm === "B" && !existsSync(learningDir)) fail(`Falta el aprendizaje de la corrida ${learningDir}: el primer intento no lo dejó.`);

	if (!args.spend) {
		retryDryRun({ arm: args.arm, workspace, attempt2Dir, sessionId, terminalId, learningDir, limitMs, fakePath });
		return;
	}
	// The retry works over the same folder: without this copy the first solution could never be judged again.
	saveCode(workspace, join(registro, CODE_DIR));
	mkdirSync(attempt2Dir, { recursive: true });
	const quotaBefore = await readClaudeQuota();
	const result =
		args.arm === "A"
			? await runArmA({ workspace, registro: attempt2Dir, prompt: RETRY_PROMPT, limitMs, fakePath, resumeSessionId: sessionId })
			: await runArmB({
					workspace,
					registro: attempt2Dir,
					prompt: RETRY_PROMPT,
					limitMs,
					fakePath,
					taskMeta: task,
					learningDir,
					resumeSessionId: sessionId,
					terminalId,
					turnId: "2",
					earlierPromptPath: join(registro, "prompt.txt"),
				});
	const quotaAfter = await readClaudeQuota();
	const quota = quotaBefore || quotaAfter ? { before: quotaBefore, after: quotaAfter } : null;
	const prevEvent = lastResultEvent(join(registro, "stream.jsonl"));
	const curEvent = lastResultEvent(join(attempt2Dir, "stream.jsonl"));
	const adjustedUsage = adjustRetryUsage(result.usage, prevEvent, curEvent);
	result.usage = adjustedUsage;
	if (result.reply) result.reply = { ...result.reply, costUsd: adjustedUsage.costUsd ?? result.reply.costUsd ?? null };
	if (args.arm === "B") {
		if (result.turnRecord?.turn) result.turnRecord = { ...result.turnRecord, turn: { ...result.turnRecord.turn, usage: adjustedUsage, resumed: true } };
		const rawPath = join(attempt2Dir, "resultado.json");
		const raw = readJson(rawPath);
		if (raw) {
			raw.usage = adjustedUsage;
			if (raw.turnRecord?.turn) raw.turnRecord = { ...raw.turnRecord, turn: { ...raw.turnRecord.turn, usage: adjustedUsage, resumed: true } };
			writeJson(rawPath, raw);
		}
	} else {
		writeJson(join(attempt2Dir, "resultado.json"), result);
	}
	const config = runFingerprint({
		workspace,
		fakePath,
		claudeVersion: result.claudeVersion ?? null,
		learningHash: attempt1.config?.learningSha256 ?? seriesFreezeHash,
	});
	const metrics = buildMetrics({ task, series: args.series, arm: args.arm, rep: args.rep, taskDir, result, quota, config, attempt: 2 });
	writeJson(attempt2Path, metrics);
	saveCode(workspace, join(attempt2Dir, CODE_DIR));
	process.stdout.write(
		`${metrics.arm} · ${task.id} · rep ${metrics.rep} · intento 2: ${metrics.status}${metrics.valid ? "" : " (inválida)"} · ${(metrics.wallMs / 1000).toFixed(1)} s · ${metrics.usage?.requests ?? "sin dato"} peticiones\n`,
	);
	if (metrics.invalidReason) process.stdout.write(`motivo: ${metrics.invalidReason}\n`);
	process.stdout.write(`metrics: ${attempt2Path}\n`);
}

export async function runCommand(argv) {
	const args = parseArgs(argv, { flags: ["spend", "retry"], values: ["task", "arm", "rep", "series", "runs", "limit-min"] });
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
	const freezeDir = join(runsRoot(args.runs), args.series, FROZEN_LEARNING_NAME);
	const seriesFreezeHash = frozenLearningHash(freezeDir);

	if (args.retry) {
		await retryRun({ args, task, taskDir: dir, workspace, runDir, registro, limitMs, fakePath, seriesFreezeHash });
		return;
	}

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
			process.stdout.write(`entorno: limpio (sin IDU_WORKER/IDU_FLEET/IDU_PARENT/PODA_*/CLAUDECODE/CLAUDE_CODE_*), conserva IDU_HOME y PODA_LEARNING_DIR=${join(runDir, "aprendizaje")}\n`);
		}
		return;
	}

	if (existsSync(join(registro, "metrics.json"))) fail(`Esta corrida ya está hecha (${registro}): no la repito ni la sobrescribo. Usa otro --rep, o run --retry.`);
	let learningDir = null;
	let verifiedFreezeHash = seriesFreezeHash;
	if (args.arm === "B") {
		if (!existsSync(join(freezeDir, "manifest.json"))) {
			fail(`No hay aprendizaje congelado para la serie ${args.series}: corre freeze --series ${args.series} antes de run --arm B --spend.`);
		}
		try {
			const verified = verifyFreeze(freezeDir);
			verifiedFreezeHash = verified.hash;
		} catch (err) {
			fail(err instanceof Error ? err.message : String(err));
		}
		learningDir = join(runDir, "aprendizaje");
		try {
			copyFrozenLearning(freezeDir, learningDir);
		} catch (err) {
			fail(err instanceof Error ? err.message : String(err));
		}
	}

	mkdirSync(registro, { recursive: true });
	const quotaBefore = await readClaudeQuota();
	const runnerArgs = { workspace, registro, prompt, limitMs, fakePath, taskMeta: task, learningDir };
	const result = args.arm === "A" ? await runArmA(runnerArgs) : await runArmB(runnerArgs);
	const quotaAfter = await readClaudeQuota();
	const quota = quotaBefore || quotaAfter ? { before: quotaBefore, after: quotaAfter } : null;
	const config = runFingerprint({ workspace, fakePath, claudeVersion: result.claudeVersion ?? null, learningHash: verifiedFreezeHash });
	const metrics = buildMetrics({ task, series: args.series, arm: args.arm, rep: args.rep, taskDir: dir, result, quota, config });
	writeJson(join(registro, "metrics.json"), metrics);
	saveCode(workspace, join(registro, CODE_DIR));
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
				process.stdout.write(`entorno: limpio, conserva IDU_HOME y PODA_LEARNING_DIR=${join(runDir, "aprendizaje")} (copia temporal)\n`);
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
		let learningDir = null;
		let learningHash = null;
		if (arm === "B") {
			learningDir = join(runDir, "aprendizaje");
			const snapshot = copyLearningSnapshot(podaLearningDir(), learningDir, { manifest: false });
			learningHash = snapshot.hash;
		}
		const result =
			arm === "A"
				? await runArmA({ workspace, registro, prompt, limitMs, fakePath })
				: await runArmB({ workspace, registro, prompt, limitMs, fakePath, taskMeta: { id: "context" }, learningDir });
		const task = { id: "context", title: "contexto inicial", difficulty: null, source: null };
		const config = runFingerprint({ workspace, fakePath, claudeVersion: result.claudeVersion ?? null, learningHash });
		const metrics = buildMetrics({ task, series: "context", arm, rep: "0", taskDir: null, result, quota: null, config });
		writeJson(join(registro, "metrics.json"), metrics);
		out[arm] = contextSummary(arm, result);
	}
	process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
}
