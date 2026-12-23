import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LAB = join(REPO_ROOT, "scripts", "poda-lab", "lab.mjs");

const FAKE_CLAUDE = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = Math.max(args.indexOf("--session-id"), args.indexOf("--resume"));
const session = at >= 0 ? args[at + 1] : "s";
const isB = args.includes("--allowedTools");
const resume = args.includes("--resume");
const promptAt = args.indexOf("-p");
const prompt = promptAt >= 0 ? args[promptAt + 1] : "";
const mcpAt = args.indexOf("--mcp-config");
let floor = null;
if (mcpAt >= 0 && args[mcpAt + 1] && !args[mcpAt + 1].trim().startsWith("{")) {
  try {
    const config = JSON.parse(readFileSync(args[mcpAt + 1], "utf8"));
    floor = config?.mcpServers?.["idu-pi"]?.env?.PODA_DO_FLOOR ?? null;
  } catch {}
}
const out = (event) => process.stdout.write(JSON.stringify(event) + "\n");
if (process.env.FAKE_ARGS_LOG) appendFileSync(process.env.FAKE_ARGS_LOG, JSON.stringify({ args, resume, prompt, session, floor }) + "\n");
if (process.env.FAKE_MARKER) appendFileSync(process.env.FAKE_MARKER, "started\n");
if (process.env.FAKE_LEAK) out({ type: "assistant", message: { id: "leak", model: "claude-opus-5-6", content: [{ type: "text", text: "nombra " + process.env.FAKE_LEAK }, { type: "tool_use", id: "t-leak", name: "Read", input: { file_path: process.env.FAKE_LEAK } }] } });
if (process.env.FAKE_MODE === "bad") {
  out({ type: "system", subtype: "init", session_id: session, tools: ["Bash"], mcp_servers: [{ name: "malo" }], slash_commands: [], skills: ["x"], plugins: [] });
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  process.exit(0);
}
if (process.env.FAKE_MODE === "sleep") {
  out({ type: "system", subtype: "init", session_id: session, tools: ["Bash"], mcp_servers: [], slash_commands: [], skills: [], plugins: [] });
  await new Promise((resolve) => setTimeout(resolve, 60_000));
  process.exit(0);
}
if (process.env.FAKE_NO_RESULT && !resume) process.exit(0);
out(isB
  ? { type: "system", subtype: "init", session_id: session, tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi" }], slash_commands: [], skills: [], plugins: [] }
  : { type: "system", subtype: "init", session_id: session, tools: ["Bash", "Read"], mcp_servers: [], slash_commands: [], skills: [], plugins: [] });
out({ type: "assistant", message: { id: "m1", model: "claude-opus-5-6", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 }, content: [] } });
if (process.env.FAKE_EDIT || (resume && process.env.FAKE_EDIT_RETRY)) writeFileSync("suma.mjs", "export function suma(){ return 4; }\n");
if (resume && process.env.FAKE_RETRY_CUMULATIVE) {
  out({ type: "result", subtype: "success", is_error: false, result: "listo", session_id: session, usage: { input_tokens: 20, cache_creation_input_tokens: 50, cache_read_input_tokens: 100, output_tokens: 7 }, total_cost_usd: 0.03, num_turns: 1, duration_api_ms: 100, modelUsage: { "claude-opus-5-6": { contextWindow: 200000, costUSD: 0.03, inputTokens: 30, cacheCreationInputTokens: 150, cacheReadInputTokens: 100, outputTokens: 12 } } });
} else {
  out({ type: "result", subtype: "success", is_error: false, result: "listo", session_id: session, usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 }, total_cost_usd: 0.01, num_turns: 1, duration_api_ms: 100, modelUsage: { "claude-opus-5-6": { contextWindow: 200000, costUSD: 0.01, inputTokens: 10, cacheCreationInputTokens: 100, cacheReadInputTokens: 0, outputTokens: 5 } } });
}
`;

function makeFixture(t: { after(fn: () => void): void }): { root: string; taskDir: string; tasksDir: string; runs: string; iduHome: string; fake: string } {
	const root = mkdtempSync(join(tmpdir(), "poda-lab-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const tasksDir = join(root, "tareas");
	const taskDir = join(tasksDir, "t1");
	mkdirSync(join(taskDir, "base"), { recursive: true });
	mkdirSync(join(taskDir, "juez"), { recursive: true });
	const runs = join(root, "runs");
	const iduHome = join(root, "iduhome");
	const fake = join(root, "fake-claude.mjs");
	mkdirSync(iduHome, { recursive: true });
	writeFileSync(fake, FAKE_CLAUDE, "utf8");
	writeFileSync(
		join(taskDir, "task.json"),
		JSON.stringify({ id: "t1", title: "Suma", difficulty: "baja", source: "test", setup: [["node", "-e", "require('fs').writeFileSync('preparado.txt','ok')"]], judge: [["node", "--test", "prueba.test.mjs"]] }),
		"utf8",
	);
	writeFileSync(join(taskDir, "prompt.md"), "Haz que suma devuelva 4.\n", "utf8");
	writeFileSync(join(taskDir, "base", "suma.mjs"), "export function suma(){ return 3; }\n", "utf8");
	writeFileSync(join(taskDir, "juez", "prueba.test.mjs"), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { suma } from './suma.mjs';\ntest('suma', () => { assert.equal(suma(), 4); });\n", "utf8");
	return { root, taskDir, tasksDir, runs, iduHome, fake };
}

function cleanEnv(iduHome: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [name, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (/^(IDU_|PODA_|CLAUDE_CODE_|CLAUDECODE)/i.test(name)) continue;
		env[name] = value;
	}
	return { ...env, IDU_HOME: iduHome, NODE_TEST_CONTEXT: "1", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", ...extra };
}

function lab(args: string[], iduHome: string, extra: Record<string, string | undefined> = {}) {
	return spawnSync(process.execPath, [LAB, ...args], {
		cwd: REPO_ROOT,
		env: cleanEnv(iduHome, extra),
		encoding: "utf8",
		timeout: 30_000,
	});
}

function metricsOf(runDir: string) {
	return JSON.parse(readFileSync(join(runDir, "registro", "metrics.json"), "utf8"));
}

test("poda-lab: prepare crea el workspace neutral con commit base lab y setup, y se niega si ya existe", (t) => {
	const f = makeFixture(t);
	const res = lab(["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "prep", "--runs", f.runs], f.iduHome);
	assert.equal(res.status, 0, res.stderr);
	const workspace = join(f.runs, "prep", "t1-A-1", "proyecto");
	assert.equal(existsSync(join(workspace, "suma.mjs")), true);
	assert.equal(existsSync(join(workspace, "preparado.txt")), true, "setup debe ejecutarse");
	assert.equal(existsSync(join(workspace, "juez")), false);
	assert.equal(existsSync(join(workspace, "prueba.test.mjs")), false);
	const log = spawnSync("git", ["log", "-1", "--format=%an <%ae> %s"], { cwd: workspace, encoding: "utf8" });
	assert.equal(log.stdout.trim(), "lab <lab@local> base");
	const again = lab(["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "prep", "--runs", f.runs], f.iduHome);
	assert.notEqual(again.status, 0);
	assert.match(again.stderr, /Ya existe/);
});

test("poda-lab: run sin --spend solo imprime; ARM A falsa pasa y falla el juez; cambios y contaminacion", (t) => {
	const f = makeFixture(t);
	const prepared = lab(["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sA", "--runs", f.runs], f.iduHome);
	assert.equal(prepared.status, 0, prepared.stderr);
	for (const rep of ["2", "3"]) {
		const copy = join(f.runs, "sA", `t1-A-${rep}`, "proyecto");
		mkdirSync(join(copy, ".."), { recursive: true });
		cpSync(join(f.runs, "sA", "t1-A-1", "proyecto"), copy, { recursive: true });
	}
	const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake };
	const marker = join(f.root, "marker.txt");
	const dry = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sA", "--runs", f.runs], f.iduHome, { ...base, FAKE_MARKER: marker });
	assert.equal(dry.status, 0, dry.stderr);
	assert.equal(existsSync(marker), false, "sin --spend no arranca nada");
	assert.equal(existsSync(join(f.runs, "sA", "t1-A-1", "registro", "metrics.json")), false);
	for (const flag of ["--model claude-opus-5-6", "--effort high", "--safe-mode", "--strict-mcp-config", "--setting-sources", "--disable-slash-commands", "--permission-mode bypassPermissions", "--output-format stream-json", "--verbose", "--session-id"]) {
		assert.match(dry.stdout, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
	}
	const ran = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sA", "--runs", f.runs, "--spend"], f.iduHome, { ...base, FAKE_EDIT: "1", FAKE_MARKER: marker });
	assert.equal(ran.status, 0, ran.stderr);
	assert.equal(existsSync(marker), true);
	const runDir = join(f.runs, "sA", "t1-A-1");
	const metrics = metricsOf(runDir);
	assert.equal(metrics.arm, "A");
	assert.equal(metrics.status, "ok");
	assert.equal(metrics.valid, true);
	assert.deepEqual(metrics.inventory, { tools: 2, mcpServers: 0, skills: 0, slashCommands: 0, plugins: 0 });
	assert.equal(metrics.usage.requests, 1);
	assert.equal(metrics.usage.start.total, 110);
	assert.equal(metrics.usage.account.costUsd, 0.01);
	assert.equal(metrics.agentsStarted, 0);
	assert.deepEqual(metrics.nativeSubagents, { calls: 0, requests: 0 });
	assert.equal(existsSync(join(runDir, "registro", "stream.jsonl")), true);
	assert.equal(existsSync(join(runDir, "proyecto", "stream.jsonl")), false);
	const judged = lab(["judge", "--run", runDir], f.iduHome);
	assert.equal(judged.status, 0, judged.stderr);
	assert.match(judged.stdout, /PASS \(1\/1\)/);
	const afterJudge = metricsOf(runDir);
	assert.deepEqual([afterJudge.judge.passed, afterJudge.judge.total, afterJudge.judge.ok], [1, 1, true]);
	assert.equal(afterJudge.contaminated, false);
	assert.ok(afterJudge.changes.files.includes("suma.mjs"));
	assert.ok(afterJudge.changes.addedLines >= 1);
	assert.ok(afterJudge.changes.removedLines >= 1);

	// A failing judge: no edit, hidden test fails.
	assert.equal(lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "2", "--series", "sA", "--runs", f.runs, "--spend"], f.iduHome, base).status, 0);
	const failDir = join(f.runs, "sA", "t1-A-2");
	lab(["judge", "--run", failDir], f.iduHome);
	const failed = metricsOf(failDir);
	assert.deepEqual([failed.judge.passed, failed.judge.total, failed.judge.ok], [0, 1, false]);

	// Contamination: the stream mentions the tasks folder path (JSON escapes the backslashes).
	assert.equal(lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "3", "--series", "sA", "--runs", f.runs, "--spend"], f.iduHome, { ...base, FAKE_LEAK: f.taskDir }).status, 0);
	const leakDir = join(f.runs, "sA", "t1-A-3");
	lab(["judge", "--run", leakDir], f.iduHome);
	const leak = metricsOf(leakDir);
	assert.equal(leak.contaminated, true);
	assert.ok(leak.contaminationLines.some((line: string) => line.includes("stream.jsonl")));
});

test("poda-lab: ARM B falsa escribe turn en metrics.json, no en el ledger, y se niega con IDU_WORKER", (t) => {
	const f = makeFixture(t);
	assert.equal(lab(["prepare", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "sB", "--runs", f.runs], f.iduHome).status, 0);
	const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake };
	const marker = join(f.root, "markerB.txt");
	const dry = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "sB", "--runs", f.runs], f.iduHome, { ...base, FAKE_MARKER: marker });
	assert.equal(dry.status, 0, dry.stderr);
	assert.equal(existsSync(marker), false);
	assert.match(dry.stdout, /turn-runner\.mjs/);
	assert.match(dry.stdout, /--model claude-opus-5-6/);
	assert.equal(lab(["freeze", "--series", "sB", "--runs", f.runs], f.iduHome).status, 0);
	const runDir = join(f.runs, "sB", "t1-B-1");
	const ran = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "sB", "--runs", f.runs, "--spend"], f.iduHome, { ...base, FAKE_EDIT: "1" });
	assert.equal(ran.status, 0, ran.stderr);
	const metrics = metricsOf(runDir);
	assert.equal(metrics.arm, "B");
	assert.equal(metrics.status, "ok");
	assert.equal(metrics.valid, true);
	assert.deepEqual(metrics.inventory, { tools: 1, mcpServers: 1, skills: 0, slashCommands: 0, plugins: 0 });
	assert.equal(metrics.usage.requests, 1);
	assert.equal(metrics.usage.start.total, 110);
	assert.equal(metrics.agentsStarted, 0);
	assert.equal(metrics.turnRecord.kind, "turn");
	assert.equal(metrics.turnRecord.parent, `poda-terminal:${metrics.terminalId}:1`);
	assert.equal(metrics.turnRecord.turn.usage.requests, 1);
	const ledger = join(f.iduHome, "poda", "delegations.jsonl");
	if (existsSync(ledger)) assert.doesNotMatch(readFileSync(ledger, "utf8"), /"kind":"turn"/);
	const judged = lab(["judge", "--run", runDir], f.iduHome);
	assert.equal(judged.status, 0, judged.stderr);
	assert.deepEqual([metricsOf(runDir).judge.passed, metricsOf(runDir).judge.total, metricsOf(runDir).judge.ok], [1, 1, true]);
	// ARM B contamination also reads the logs of its agents.
	const agentLog = join(f.root, "agente.log");
	const withLog = { ...metricsOf(runDir), agentLogs: [agentLog] };
	writeFileSync(join(runDir, "registro", "metrics.json"), JSON.stringify(withLog), "utf8");
	// PODA's own installation is named in every log: that is not looking there.
	writeFileSync(agentLog, `salida que menciona ${REPO_ROOT}\n${JSON.stringify({ type: "system", servers: [join(REPO_ROOT, "dist", "x.js")] })}\n`, "utf8");
	lab(["judge", "--run", runDir], f.iduHome);
	assert.equal(metricsOf(runDir).contaminated, false);
	writeFileSync(agentLog, `${JSON.stringify({ type: "tool_use", part: { tool: "bash", state: { input: { command: `type "${REPO_ROOT}\\src\\x.ts"` } } } })}\n`, "utf8");
	const logJudge = lab(["judge", "--run", runDir], f.iduHome);
	assert.equal(logJudge.status, 0, logJudge.stderr);
	const logMetrics = metricsOf(runDir);
	assert.equal(logMetrics.contaminated, true);
	assert.ok(logMetrics.contaminationLines.some((line: string) => line.includes("agente.log")));

	const refused = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "sB", "--runs", f.runs, "--spend"], f.iduHome, { ...base, IDU_WORKER: "true" });
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /IDU_WORKER/);
	assert.deepEqual(metricsOf(runDir).judge.passed, 1, "la negativa no toca la corrida anterior");
});

test("poda-lab: inventario invalido mata la corrida al instante y el limite de tiempo cancela de verdad", (t) => {
	const f = makeFixture(t);
	assert.equal(lab(["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sI", "--runs", f.runs], f.iduHome).status, 0);
	const started = Date.now();
	const bad = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sI", "--runs", f.runs, "--spend"], f.iduHome, { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MODE: "bad" });
	assert.equal(bad.status, 0, bad.stderr);
	assert.ok(Date.now() - started < 8_000, "debe matar la sesion invalida sin esperar 60 s");
	const m = metricsOf(join(f.runs, "sI", "t1-A-1"));
	assert.equal(m.status, "invalid");
	assert.equal(m.valid, false);
	assert.match(m.invalidReason, /servidores MCP|skills/);

	const again = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sI", "--runs", f.runs, "--spend"], f.iduHome, { PODA_LAB_FAKE_CLAUDE: f.fake });
	assert.notEqual(again.status, 0, "una corrida hecha no se repite ni se sobrescribe");
	assert.match(again.stderr, /ya está hecha/);
	assert.equal(metricsOf(join(f.runs, "sI", "t1-A-1")).status, "invalid");
	assert.equal(lab(["prepare", "--task", f.taskDir, "--arm", "A", "--rep", "2", "--series", "sI", "--runs", f.runs], f.iduHome).status, 0);
	const timedStart = Date.now();
	const timed = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "2", "--series", "sI", "--runs", f.runs, "--spend", "--limit-min", "0.01"], f.iduHome, { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MODE: "sleep" });
	assert.equal(timed.status, 0, timed.stderr);
	assert.ok(Date.now() - timedStart < 12_000);
	const tMetrics = metricsOf(join(f.runs, "sI", "t1-A-2"));
	assert.equal(tMetrics.timedOut, true);
	assert.equal(tMetrics.status, "timeout");
	assert.ok(tMetrics.wallMs < 10_000);
});

test("poda-lab: context sin --spend no arranca y con claves falsas informa el arranque, herramientas, MCP y skills", (t) => {
	const f = makeFixture(t);
	const marker = join(f.root, "ctx-marker.txt");
	const dry = lab(["context", "--arm", "both", "--runs", f.runs], f.iduHome, { PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MARKER: marker });
	assert.equal(dry.status, 0, dry.stderr);
	assert.equal(existsSync(marker), false);
	assert.match(dry.stdout, /sin --spend/);
	assert.match(dry.stdout, /Responde solo: listo/);
	const run = lab(["context", "--arm", "both", "--runs", f.runs, "--spend"], f.iduHome, { PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MARKER: marker });
	assert.equal(run.status, 0, run.stderr);
	assert.equal(existsSync(marker), true);
	const parsed = JSON.parse(run.stdout);
	assert.deepEqual([parsed.A.newInput, parsed.A.cacheWrite, parsed.A.cacheRead, parsed.A.total], [10, 100, 0, 110]);
	assert.deepEqual([parsed.B.newInput, parsed.B.cacheWrite, parsed.B.cacheRead, parsed.B.total], [10, 100, 0, 110]);
	assert.deepEqual([parsed.A.tools, parsed.A.mcpServers, parsed.A.skills], [2, 0, 0]);
	assert.deepEqual([parsed.B.tools, parsed.B.mcpServers, parsed.B.skills], [1, 1, 0]);
});

test("poda-lab: report en espanol con sin dato, gasto de corridas fallidas, agentes Claude aparte y por tarea correcta", (t) => {
	const f = makeFixture(t);
	const baseAccount = {
		version: 1,
		harness: "claude",
		newInput: 10,
		inputTotal: 100,
		cacheRead: 0,
		cacheWrite: 90,
		outputVisible: 5,
		reasoning: 0,
		costUsd: 0.5,
		costOrigin: "claude",
		cacheAccounting: "separate",
		reasoningAccounting: "inclusive",
	};
	const usage = (cost: number) => ({
		requests: 2,
		start: { newInput: 10, cacheWrite: 90, cacheRead: 0, total: 100 },
		peakContext: 150,
		lastContext: 150,
		compactions: 1,
		model: "claude-opus-5-6",
		contextWindow: 200000,
		account: { ...baseAccount, costUsd: cost },
		everyone: null,
		costUsd: cost,
		costOrigin: "claude",
		numTurns: 2,
		apiDurationMs: 100,
		wallMs: 2000,
		calls: {},
		waiting: null,
		subagentRequests: 0,
		subagentTokens: null,
		subagentsInResult: null,
		partial: false,
		resumed: false,
	});
	const writeRun = (series: string, name: string, metrics: Record<string, unknown>) => {
		const dir = join(f.runs, series, name, "registro");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "metrics.json"), JSON.stringify(metrics), "utf8");
	};
	const common = {
		version: 1,
		series: "rep",
		task: { id: "tX", title: "X", difficulty: "baja", source: "test" },
		agentsStarted: 0,
		nativeSubagents: { calls: 0, requests: 0 },
		judge: { passed: 1, total: 1, ok: true, outputTail: "" },
	};
	writeRun("rep", "tX-A-1", { ...common, arm: "A", rep: "1", wallMs: 2000, status: "ok", usage: usage(0.5), agentRuns: [] });
	writeRun("rep", "tX-A-2", { ...common, arm: "A", rep: "2", wallMs: 4000, status: "failed", usage: usage(0.25), agentRuns: [], judge: { passed: 0, total: 1, ok: false, outputTail: "" } });
	const claudeAgent = {
		version: 1,
		harness: "claude",
		newInput: 3,
		inputTotal: 3,
		cacheRead: 5,
		cacheWrite: 4,
		outputVisible: 6,
		reasoning: 0,
		costUsd: 0.05,
		costOrigin: "claude",
		cacheAccounting: "separate",
		reasoningAccounting: "inclusive",
	};
	const otherAgent = {
		version: 1,
		harness: "opencode",
		newInput: 7,
		inputTotal: 7,
		cacheRead: 2,
		cacheWrite: 1,
		outputVisible: 3,
		reasoning: 0,
		costUsd: null,
		costOrigin: null,
		cacheAccounting: "separate",
		reasoningAccounting: "separate",
	};
	writeRun("rep", "tX-B-1", {
		...common,
		arm: "B",
		rep: "1",
		wallMs: 3000,
		status: "ok",
		usage: usage(0.1),
		agentsStarted: 2,
		agentRuns: [
			{ kind: "run", harness: "claude", model: "claude-opus-5-6", accounting: claudeAgent },
			{ kind: "run", harness: "opencode", model: "deepseek-v4.1-flash", accounting: otherAgent },
		],
		turnRecord: { kind: "turn", turn: { usage: usage(0.1) } },
	});
	const out = lab(["report", "--series", "rep", "--runs", f.runs], f.iduHome);
	assert.equal(out.status, 0, out.stderr);
	assert.match(out.stdout, /## Corridas/);
	assert.match(out.stdout, /Claude agentes/);
	assert.match(out.stdout, /sin dato/);
	assert.match(out.stdout, /sin costo: 1/);
	assert.match(out.stdout, /\| A \| 2 \| 1\/2 \| 210 \| \$0\.7500/, "las corridas fallidas cuentan en el gasto");
	assert.match(out.stdout, /\| B \| 1 \| 1\/1 \| 136 \| \$0\.1500/);

	// No passing task: per correctly finished task is unknown, never zero.
	writeRun("cero", "tX-A-1", { ...common, series: "cero", arm: "A", rep: "1", wallMs: 1000, status: "failed", usage: usage(0.2), agentRuns: [], judge: { passed: 0, total: 1, ok: false, outputTail: "" } });
	const zero = lab(["report", "--series", "cero", "--runs", f.runs], f.iduHome);
	assert.equal(zero.status, 0, zero.stderr);
	const line = zero.stdout.split("\n").find((row) => row.startsWith("| A | 1 | 0/1 |"));
	assert.ok(line, zero.stdout);
	assert.match(line!, /sin dato/);
});

test("poda-lab: plan alterna el orden entre tareas y lo invierte en la repeticion siguiente", (t) => {
	const f = makeFixture(t);
	const planTasks = join(f.root, "plan-tasks");
	for (const id of ["t1", "t2"]) {
		mkdirSync(join(planTasks, id), { recursive: true });
		writeFileSync(join(planTasks, id, "task.json"), JSON.stringify({ id }), "utf8");
	}
	const out = lab(["plan", "--tasks", planTasks, "--reps", "2", "--series", "P"], f.iduHome);
	assert.equal(out.status, 0, out.stderr);
	const lines = out.stdout.trim().split("\n").slice(1);
	assert.deepEqual(lines, ["1. rep 1 · t1 · A B", "2. rep 1 · t2 · B A", "3. rep 2 · t1 · B A", "4. rep 2 · t2 · A B"]);
});

test("poda-lab: freeze copia el aprendizaje con manifiesto, instantánea memoria.db abierta, se niega si existe y rechaza un hash alterado", (t) => {
	const f = makeFixture(t);
	const learning = join(f.iduHome, "poda");
	mkdirSync(join(learning, "requests"), { recursive: true });
	mkdirSync(join(learning, "terminal", "projects"), { recursive: true });
	const original: Record<string, string> = {
		"delegations.jsonl": `{"v":1,"at":"2026-01-01T00:00:00.000Z","kind":"run","parent":"p","asked":"a","slot":"work-1","words":[],"needHash":"h","files":0,"labels":[],"labels":["x"]}\n`,
		"delegations.jsonl.1": `{"v":1,"at":"2026-01-01T00:00:00.000Z","kind":"run","parent":"p","asked":"a","slot":"work-2","words":[],"needHash":"h","files":0,"labels":[]}\n`,
		"armario.jsonl": `{"slot":"work-1","harness":"opencode","words":[],"offered":[],"predicted":[],"asked":[],"delivered":[],"used":[],"unknown":[],"tools":{},"ok":true}\n`,
		"armario.jsonl.1": `{"slot":"work-2","harness":"opencode","words":[],"offered":[],"predicted":[],"asked":[],"delivered":[],"used":[],"unknown":[],"tools":{},"ok":true}\n`,
		"requests/a.jsonl": `{"kind":"server","name":"x"}\n`,
		"terminal/projects/p.json": `{"sessions":[]}\n`,
	};
	for (const [rel, content] of Object.entries(original)) writeFileSync(join(learning, rel), content, "utf8");
	const dbPath = join(learning, "memoria.db");
	const db = new DatabaseSync(dbPath);
	db.exec("CREATE TABLE notes(text)");
	db.exec("INSERT INTO notes VALUES ('hola')");
	t.after(() => {
		try {
			db.close();
		} catch {
			// already closed
		}
	});
	const before = new Map(Object.keys(original).map((rel) => [rel, readFileSync(join(learning, rel))]));
	const frozen = lab(["freeze", "--series", "F", "--runs", f.runs], f.iduHome);
	assert.equal(frozen.status, 0, frozen.stderr);
	const frozenDir = join(f.runs, "F", "aprendizaje-inicial");
	const manifest = JSON.parse(readFileSync(join(frozenDir, "manifest.json"), "utf8"));
	assert.equal(typeof manifest.date, "string");
	const byPath = new Map<string, { path: string; bytes: number; sha256: string; date: string }>(manifest.files.map((entry: { path: string; bytes: number; sha256: string; date: string }) => [entry.path, entry]));
	for (const rel of [...Object.keys(original), "memoria.db"]) {
		assert.ok(byPath.has(rel), `falta ${rel} en manifest.json`);
		const entry = byPath.get(rel)!;
		const bytes = readFileSync(join(frozenDir, rel));
		assert.equal(entry.bytes, bytes.length);
		assert.equal(entry.sha256, createHash("sha256").update(bytes).digest("hex"));
		assert.equal(typeof entry.date, "string");
	}
	for (const [rel, content] of before) assert.deepEqual(readFileSync(join(learning, rel)), content, `el origen ${rel} no debe cambiar`);
	const snapshot = new DatabaseSync(join(frozenDir, "memoria.db"), { readOnly: true });
	try {
		assert.equal((snapshot.prepare("SELECT text FROM notes").get() as { text: string }).text, "hola");
	} finally {
		snapshot.close();
	}
	const again = lab(["freeze", "--series", "F", "--runs", f.runs], f.iduHome);
	assert.notEqual(again.status, 0);
	assert.match(again.stderr, /Ya existe/);
	// Altering a frozen file makes the next ARM B run refuse before starting anything.
	writeFileSync(join(frozenDir, "delegations.jsonl"), "alterado\n", "utf8");
	assert.equal(lab(["prepare", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "F", "--runs", f.runs], f.iduHome).status, 0);
	const marker = join(f.root, "alterado-marker.txt");
	const refused = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "F", "--runs", f.runs, "--spend"], f.iduHome, { PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MARKER: marker });
	assert.notEqual(refused.status, 0);
	assert.match(refused.stderr, /congelado|cambió/i);
	assert.equal(existsSync(marker), false);
	for (const [rel, content] of before) assert.deepEqual(readFileSync(join(learning, rel)), content);
	db.close();
});

test("poda-lab: sin congelado B se niega; dos corridas B reciben copias frescas iguales y el origen queda byte a byte igual", (t) => {
	const f = makeFixture(t);
	for (const rep of ["1", "2"]) {
		assert.equal(lab(["prepare", "--task", f.taskDir, "--arm", "B", "--rep", rep, "--series", "copia", "--runs", f.runs], f.iduHome).status, 0);
	}
	const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake };
	const marker = join(f.root, "sin-freeze.txt");
	const noFreeze = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "copia", "--runs", f.runs, "--spend"], f.iduHome, { ...base, FAKE_MARKER: marker });
	assert.notEqual(noFreeze.status, 0);
	assert.match(noFreeze.stderr, /congelado|freeze/i);
	assert.equal(existsSync(marker), false);
	const learning = join(f.iduHome, "poda");
	mkdirSync(join(learning, "requests"), { recursive: true });
	mkdirSync(join(learning, "terminal", "projects"), { recursive: true });
	const original: Record<string, string> = {
		"delegations.jsonl": `{"v":1,"at":"2026-01-01T00:00:00.000Z","kind":"run","parent":"p","asked":"a","slot":"work-1","words":[],"needHash":"h","files":0,"labels":[]}\n`,
		"armario.jsonl": `{"slot":"work-1","harness":"opencode","words":[],"offered":[],"predicted":[],"asked":[],"delivered":[],"used":[],"unknown":[],"tools":{},"ok":true}\n`,
		"requests/a.jsonl": `{"kind":"server","name":"x"}\n`,
		"terminal/projects/p.json": `{"sessions":[]}\n`,
	};
	for (const [rel, content] of Object.entries(original)) writeFileSync(join(learning, rel), content, "utf8");
	const before = new Map(Object.keys(original).map((rel) => [rel, readFileSync(join(learning, rel))]));
	assert.equal(lab(["freeze", "--series", "copia", "--runs", f.runs], f.iduHome).status, 0);
	const manifest = JSON.parse(readFileSync(join(f.runs, "copia", "aprendizaje-inicial", "manifest.json"), "utf8"));
	const run1 = lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "copia", "--runs", f.runs, "--spend"], f.iduHome, base);
	assert.equal(run1.status, 0, run1.stderr);
	const copy1 = join(f.runs, "copia", "t1-B-1", "aprendizaje");
	assert.equal(readFileSync(join(copy1, "delegations.jsonl"), "utf8"), original["delegations.jsonl"]);
	// Whatever a run did to its own copy must not leak into the next repetition.
	writeFileSync(join(copy1, "delegations.jsonl"), "modificado por la repeticion 1\n", "utf8");
	assert.equal(lab(["run", "--task", f.taskDir, "--arm", "B", "--rep", "2", "--series", "copia", "--runs", f.runs, "--spend"], f.iduHome, base).status, 0);
	const copy2 = join(f.runs, "copia", "t1-B-2", "aprendizaje");
	assert.equal(readFileSync(join(copy2, "delegations.jsonl"), "utf8"), original["delegations.jsonl"], "la repeticion 2 empieza igual que el congelado");
	for (const [rel, content] of before) assert.deepEqual(readFileSync(join(learning, rel)), content, `el origen ${rel} queda intacto`);
	for (const rep of ["1", "2"]) {
		const metrics = metricsOf(join(f.runs, "copia", `t1-B-${rep}`));
		assert.equal(metrics.config.learningSha256, manifest.hash);
	}
});

test("poda-lab: retry en ambos brazos reanuda la sesion con texto fijo, resta el costo acumulado y no reintenta si paso", (t) => {
	const RETRY_TEXT = "El trabajo todavía no cumple todo lo pedido. Revisa los criterios de la tarea original, corrige lo que falte y vuelve a comprobarlo.";
	for (const arm of ["A", "B"]) {
		const f = makeFixture(t);
		const series = `retry${arm}`;
		const taskArgs = ["--task", f.taskDir, "--arm", arm, "--rep", "1", "--series", series, "--runs", f.runs];
		assert.equal(lab(["prepare", ...taskArgs], f.iduHome).status, 0);
		if (arm === "B") assert.equal(lab(["freeze", "--series", series, "--runs", f.runs], f.iduHome).status, 0);
		const argsLog = join(f.root, `args-${arm}.log`);
		const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_ARGS_LOG: argsLog };
		const runDir = join(f.runs, series, `t1-${arm}-1`);
		assert.equal(lab(["run", ...taskArgs, "--spend"], f.iduHome, base).status, 0);
		const m1 = metricsOf(runDir);
		const sessionId = m1.reply.sessionId;
		assert.equal(lab(["judge", "--run", runDir], f.iduHome).status, 0);
		assert.equal(metricsOf(runDir).judge.ok, false);
		const learningDir = join(runDir, "aprendizaje");
		if (arm === "B") writeFileSync(join(learningDir, "centinela.txt"), "misma carpeta\n", "utf8");
		const marker = join(f.root, `retry-marker-${arm}.txt`);
		const dry = lab(["run", "--retry", ...taskArgs], f.iduHome, { ...base, FAKE_MARKER: marker });
		assert.equal(dry.status, 0, dry.stderr);
		assert.match(dry.stdout, /intento 2/);
		assert.equal(existsSync(marker), false);
		const retry = lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, { ...base, FAKE_EDIT_RETRY: "1", FAKE_RETRY_CUMULATIVE: "1" });
		assert.equal(retry.status, 0, retry.stderr);
		const attempt2Dir = join(runDir, "registro", "intento-2");
		const savedFiles = (dir: string): string[] => JSON.parse(readFileSync(join(dir, "codigo", "manifest.json"), "utf8")).files.map((file: { path: string }) => file.path);
		assert.deepEqual(savedFiles(join(runDir, "registro")), [], "la copia del primer intento es de antes del reintento");
		assert.deepEqual(savedFiles(attempt2Dir), ["suma.mjs"]);
		assert.equal(readFileSync(join(attempt2Dir, "codigo", "archivos", "suma.mjs"), "utf8"), "export function suma(){ return 4; }\n");
		for (const file of ["stream.jsonl", "stderr.txt", "resultado.json", "metrics.json"]) assert.equal(existsSync(join(attempt2Dir, file)), true, `${arm}: falta ${file}`);
		const m2 = JSON.parse(readFileSync(join(attempt2Dir, "metrics.json"), "utf8"));
		assert.equal(m2.attempt, 2);
		assert.equal(m2.usage.costUsd, 0.02, "0.03 acumulado menos 0.01 del intento 1");
		assert.deepEqual([m2.usage.models["claude-opus-5-6"].costUsd, m2.usage.models["claude-opus-5-6"].newInput, m2.usage.models["claude-opus-5-6"].cacheWrite, m2.usage.models["claude-opus-5-6"].cacheRead, m2.usage.models["claude-opus-5-6"].output], [0.02, 20, 50, 100, 7]);
		if (arm === "B") {
			assert.equal(m2.turnRecord.parent, `poda-terminal:${m1.terminalId}:2`);
			assert.equal(existsSync(join(learningDir, "centinela.txt")), true, "el reintento usa la misma carpeta de aprendizaje");
		}
		const calls = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(calls.length, 2);
		assert.equal(calls[0].resume, false);
		assert.equal(calls[1].resume, true);
		assert.equal(calls[1].session, calls[0].session);
		assert.equal(calls[1].session, sessionId);
		assert.equal(calls[1].prompt, RETRY_TEXT);
		const normalize = (args: string[]) => {
			const copy = [...args];
			const p = copy.indexOf("-p");
			if (p >= 0) copy.splice(p, 2);
			const mcp = copy.indexOf("--mcp-config");
			if (mcp >= 0) copy[mcp + 1] = "--mcp";
			const s = Math.max(copy.indexOf("--session-id"), copy.indexOf("--resume"));
			if (s >= 0) copy[s] = "--session";
			return copy;
		};
		assert.deepEqual(normalize(calls[1].args), normalize(calls[0].args), "solo cambian el prompt y --session-id por --resume");
		const judged = lab(["judge", "--run", runDir], f.iduHome);
		assert.equal(judged.status, 0, judged.stderr);
		assert.match(judged.stdout, /PASS \(1\/1\)/);
		assert.equal(metricsOf(runDir).judge.ok, false, "el primer intento no se toca");
		assert.equal(JSON.parse(readFileSync(join(attempt2Dir, "metrics.json"), "utf8")).judge.ok, true, "judge escribe en el último intento");
		const passedMarker = join(f.root, `passed-marker-${arm}.txt`);
		const passed = lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, { ...base, FAKE_MARKER: passedMarker });
		assert.equal(passed.status, 0, passed.stderr);
		assert.match(passed.stdout, /nada que reintentar/);
		assert.equal(existsSync(passedMarker), false);
	}
});

test("poda-lab: retry exige juez y no pasa de dos intentos", (t) => {
	const f = makeFixture(t);
	const taskArgs = ["--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "max", "--runs", f.runs];
	assert.equal(lab(["prepare", ...taskArgs], f.iduHome).status, 0);
	const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake };
	const runDir = join(f.runs, "max", "t1-A-1");
	assert.equal(lab(["run", ...taskArgs, "--spend"], f.iduHome, base).status, 0);
	const marker = join(f.root, "max-marker.txt");
	const unjudged = lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, { ...base, FAKE_MARKER: marker });
	assert.notEqual(unjudged.status, 0);
	assert.match(unjudged.stderr, /juzgad/i);
	assert.equal(existsSync(marker), false);
	assert.equal(lab(["judge", "--run", runDir], f.iduHome).status, 0);
	assert.equal(lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, base).status, 0);
	assert.equal(lab(["judge", "--run", runDir], f.iduHome).status, 0);
	assert.equal(JSON.parse(readFileSync(join(runDir, "registro", "intento-2", "metrics.json"), "utf8")).judge.ok, false);
	const third = lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, { ...base, FAKE_MARKER: marker });
	assert.equal(third.status, 0, third.stderr);
	assert.match(third.stdout, /2 intentos/);
	assert.equal(existsSync(marker), false);
});

test("poda-lab: report agrega primer intento/reintentos, tiempos, agentes, reparto, contabilidad y avisos", (t) => {
	const f = makeFixture(t);
	const baseAccount = (cost: number, newInput = 10, cacheWrite = 90, cacheRead = 0, output = 5) => ({
		version: 1,
		harness: "claude",
		newInput,
		inputTotal: newInput,
		cacheRead,
		cacheWrite,
		outputVisible: output,
		reasoning: 0,
		costUsd: cost,
		costOrigin: "claude",
		cacheAccounting: "separate",
		reasoningAccounting: "inclusive",
	});
	const usageOf = (cost: number, modelCost: number, extra: Record<string, unknown> = {}) => ({
		requests: 2,
		start: { newInput: 10, cacheWrite: 90, cacheRead: 0, total: 100 },
		peakContext: 150,
		lastContext: 150,
		compactions: 0,
		model: "claude-opus-5-6",
		contextWindow: 200000,
		account: baseAccount(cost),
		everyone: null,
		costUsd: cost,
		costOrigin: "claude",
		models: { "claude-opus-5-6": { newInput: 10, cacheWrite: 90, cacheRead: 0, output: 5, costUsd: modelCost } },
		numTurns: 1,
		apiDurationMs: 100,
		wallMs: 2000,
		calls: {},
		waiting: null,
		subagentRequests: 0,
		subagentTokens: null,
		subagentsInResult: null,
		partial: false,
		resumed: false,
		times: { toolsMs: 0, waitingMs: 100, modelMs: 1900, subagentsMs: 600, subagentsUnionMs: 500 },
		...extra,
	});
	const writeRun = (series: string, name: string, extraPath: string, metrics: Record<string, unknown>) => {
		const dir = join(f.runs, series, name, "registro", ...extraPath.split("/").filter(Boolean));
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "metrics.json"), JSON.stringify(metrics), "utf8");
	};
	const config = {
		podaCommit: "abc123",
		podaDirty: false,
		distSrcSha256: "dist-1",
		fleetSha256: "flota-1",
		mochilaSha256: "mochila-1",
		claudeVersion: "1.0.0",
		nodeVersion: "v1",
		learningSha256: "aprendizaje-1",
	};
	const common = {
		version: 1,
		series: "nueva",
		task: { id: "t1", title: "X", difficulty: "baja", source: "test" },
		config,
		agentsStarted: 0,
		nativeSubagents: { calls: 0, requests: 0 },
		status: "ok",
	};
	writeRun("nueva", "t1-A-1", "", {
		...common,
		arm: "A",
		rep: "1",
		wallMs: 1000,
		usage: usageOf(0.01, 0.01),
		agentRuns: [],
		judge: { passed: 0, total: 1, ok: false, outputTail: "" },
	});
	writeRun("nueva", "t1-A-1", "intento-2", {
		...common,
		arm: "A",
		rep: "1",
		attempt: 2,
		wallMs: 2000,
		usage: usageOf(0.02, 0.02),
		agentRuns: [],
		judge: { passed: 1, total: 1, ok: true, outputTail: "" },
	});
	const parent = "poda-terminal:term-1:1";
	const start = "2026-01-01T00:00:00.000Z";
	const startB = "2026-01-01T00:02:00.000Z";
	const runRecord = (runId: string, slot: string, startedAt: string, cost: number, extra: Record<string, unknown> = {}) => ({
		v: 1,
		at: startedAt,
		kind: "run",
		parent,
		asked: slot,
		slot,
		ranSlot: slot,
		words: [],
		needHash: extra.needHash ?? `h-${runId}`,
		files: 0,
		labels: [],
		harness: "opencode",
		model: `modelo-${slot}`,
		ok: true,
		outcome: "finished",
		runId,
		startedAt,
		durationMs: 10 * 60_000,
		accounting: baseAccount(cost, 100, 0, 0, 20),
		...extra,
	});
	const agentRecords = [
		{ v: 1, at: start, kind: "held", parent, asked: "explore-1", slot: "explore-1", words: [], needHash: "h1", files: 0, labels: ["recall"] },
		{ v: 1, at: start, kind: "held", parent, asked: "explore-1", slot: "explore-1", words: [], needHash: "h2", files: 0, labels: ["recall"] },
		{ v: 1, at: start, kind: "held", parent, asked: "explore-1", slot: "explore-1", words: [], needHash: "r", files: 0, labels: ["repeat"] },
		{ v: 1, at: start, kind: "direct", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], direct: "edit" },
		runRecord("IDU-a", "work-1", start, 0.99, { needHash: "h1", durationMs: 10 * 60_000 }),
		runRecord("IDU-a", "work-1", start, 0.05, { needHash: "h1", durationMs: 10 * 60_000 }),
		runRecord("IDU-b", "work-2", startB, 0.04, { needHash: "hb", outcome: "failed", ok: false, unreported: 3, durationMs: 10 * 60_000 }),
	];
	writeRun("nueva", "t1-B-1", "", {
		...common,
		arm: "B",
		rep: "1",
		wallMs: 60_000,
		usage: usageOf(0.2, 0.1, { times: { toolsMs: 0, waitingMs: 1000, modelMs: 59_000, subagentsMs: 0, subagentsUnionMs: 0 } }),
		agentsStarted: 2,
		agentRecords,
		agentRuns: agentRecords.filter((record) => record.kind === "run"),
		terminalId: "term-1",
		terminalRunIds: ["IDU-a", "IDU-b", "IDU-missing"],
		turnRecord: { v: 1, at: start, kind: "turn", parent, asked: "", slot: null, words: [], needHash: "", files: 0, labels: [], turn: { cli: "claude", model: "claude-opus-5-6", effort: "high", ok: true, cancelled: false, violation: false, resumed: false, wallMs: 60_000, usage: { calls: { "idu_do:look": 2 } }, quota: null } },
		judge: { passed: 1, total: 1, ok: true, outputTail: "" },
	});
	writeRun("nueva", "aprendizaje-inicial", "", { ...common, task: { id: "NO-DEBE", title: "x" }, arm: "A", rep: "1", wallMs: 1, usage: usageOf(1, 1), judge: { ok: true } });
	const out = lab(["report", "--series", "nueva", "--runs", f.runs], f.iduHome);
	assert.equal(out.status, 0, out.stderr);
	const headings = ["## Primer intento y reintentos", "## Tiempos", "## Agentes", "## Reparto del trabajo", "## Comprobación de la contabilidad"];
	for (const heading of headings) assert.ok(out.stdout.includes(heading), `falta la sección ${heading}\n${out.stdout}`);
	assert.doesNotMatch(out.stdout, /NO-DEBE/);
	assert.match(out.stdout, /\| t1 \| A \| 1 \| no \| sí \| 2 \| 3\.0 s \| \$0\.0100 \| 105 \| \$0\.0200 \| 105 \|/);
	assert.match(out.stdout, /1200\.0 s \| 720\.0 s \| 480\.0 s/, "10+10 min solapados 8: suma 20, union 12, ahorro 8");
	assert.match(out.stdout, /modelo \(principal \+ subagentes\)/);
	assert.match(out.stdout, /no informado \(3\)/);
	assert.match(out.stdout, /Aviso: t1 B rep 1: faltan en el ledger: IDU-missing/);
	assert.match(out.stdout, /Aviso: .*usage\.models.*no coincide con el costo total/);
	assert.match(out.stdout, /\| t1 \| B \| 1 \| 3 \| 2 \| 1 \| 1 \| 1 \| 2 \| 0 \|/, "reparto directo+miradas, memoria, repeticion, recuerdo, delegados");
	const agentLines = out.stdout.split("\n").filter((line) => line.startsWith("| t1 | B | 1 | 1 | work-1 |"));
	assert.equal(agentLines.length, 1);
	const config2 = { ...config, claudeVersion: "2.0.0" };
	writeRun("huella", "t1-A-1", "", { ...common, series: "huella", arm: "A", rep: "1", config, wallMs: 1000, usage: usageOf(0.01, 0.01), judge: { ok: true } });
	writeRun("huella", "t1-A-2", "", { ...common, series: "huella", arm: "A", rep: "2", config: config2, wallMs: 1000, usage: usageOf(0.01, 0.01), judge: { ok: true } });
	const fingerprint = lab(["report", "--series", "huella", "--runs", f.runs], f.iduHome);
	assert.equal(fingerprint.status, 0, fingerprint.stderr);
	assert.match(fingerprint.stdout, /Aviso: .*versión de Claude \(claudeVersion\).*1\.0\.0.*2\.0\.0/);
});

test("poda-lab: adjustRetryUsage deja el costo sin dato si el intento 1 no tuvo result y no resta un acumulado que baja", async () => {
	const { adjustRetryUsage } = await import(pathToFileURL(join(REPO_ROOT, "scripts", "poda-lab", "run.mjs")).href);
	const usage = { account: { version: 1, harness: "claude", costUsd: 0.03 }, costUsd: 0.03, models: { "claude-opus-5-6": { newInput: 1, cacheWrite: 2, cacheRead: 3, output: 4, costUsd: 0.03 } } };
	const noPrev = adjustRetryUsage(usage, null, { total_cost_usd: 0.03, modelUsage: { "claude-opus-5-6": { costUSD: 0.03, inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 } } });
	assert.equal(noPrev.costUsd, null);
	assert.equal(noPrev.account.costUsd, null);
	assert.equal(noPrev.cumulativeCostUsd, 0.03);
	const lower = adjustRetryUsage(usage, { total_cost_usd: 0.05, modelUsage: { "claude-opus-5-6": { costUSD: 0.05, inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 } } }, { total_cost_usd: 0.03, modelUsage: { "claude-opus-5-6": { costUSD: 0.03, inputTokens: 1, cacheCreationInputTokens: 2, cacheReadInputTokens: 3, outputTokens: 4 } } });
	assert.equal(lower.costUsd, null);
	assert.notEqual(lower.costUsd, 0);
	assert.equal(lower.account.costUsd, null);
	assert.equal(lower.cumulativeCostUsd, 0.03);
	assert.equal(lower.previousCumulativeCostUsd, 0.05);
});

test("poda-lab: report avisa de corridas contaminadas y sin calificar", (t) => {
	const f = makeFixture(t);
	const writeRun = (name: string, metrics: Record<string, unknown>) => {
		const dir = join(f.runs, "avisos", name, "registro");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "metrics.json"), JSON.stringify({ version: 1, series: "avisos", task: { id: "t1", title: "Suma" }, arm: "A", wallMs: 1000, ...metrics }), "utf8");
	};
	writeRun("t1-A-1", { rep: "1", contaminated: true, contaminationLines: ["linea-a", "linea-b"], judge: { passed: 1, total: 1, ok: true } });
	writeRun("t1-A-2", { rep: "2", contaminated: false, judge: null });
	const out = lab(["report", "--series", "avisos", "--runs", f.runs], f.iduHome);
	assert.equal(out.status, 0, out.stderr);
	assert.match(out.stdout, /Aviso: t1 A rep 1 intento 1: contaminada; .*2 veces/);
	assert.match(out.stdout, /Aviso: t1 A rep 2 intento 1: sin calificar; corre judge\./);
});

test("poda-lab: un reintento B con «pago» en el prompt original mantiene el piso critico", (t) => {
	const f = makeFixture(t);
	writeFileSync(join(f.taskDir, "prompt.md"), "Haz que suma devuelva 4. Revisa el pago del usuario.\n", "utf8");
	const taskArgs = ["--task", f.taskDir, "--arm", "B", "--rep", "1", "--series", "piso", "--runs", f.runs];
	assert.equal(lab(["prepare", ...taskArgs], f.iduHome).status, 0);
	assert.equal(lab(["freeze", "--series", "piso", "--runs", f.runs], f.iduHome).status, 0);
	const argsLog = join(f.root, "args-piso.log");
	const base = { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_ARGS_LOG: argsLog };
	const runDir = join(f.runs, "piso", "t1-B-1");
	assert.equal(lab(["run", ...taskArgs, "--spend"], f.iduHome, base).status, 0);
	assert.equal(lab(["judge", "--run", runDir], f.iduHome).status, 0);
	assert.equal(metricsOf(runDir).judge.ok, false);
	const retry = lab(["run", "--retry", ...taskArgs, "--spend"], f.iduHome, base);
	assert.equal(retry.status, 0, retry.stderr);
	const calls = readFileSync(argsLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	assert.equal(calls.length, 2);
	assert.equal(calls[0].floor, "critico");
	assert.equal(calls[1].floor, "critico", "el piso critico del mensaje original sigue en el reintento");
});
