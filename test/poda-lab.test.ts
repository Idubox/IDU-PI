import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const LAB = join(REPO_ROOT, "scripts", "poda-lab", "lab.mjs");

const FAKE_CLAUDE = String.raw`
import { appendFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const at = Math.max(args.indexOf("--session-id"), args.indexOf("--resume"));
const session = at >= 0 ? args[at + 1] : "s";
const isB = args.includes("--allowedTools");
const out = (event) => process.stdout.write(JSON.stringify(event) + "\n");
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
out(isB
  ? { type: "system", subtype: "init", session_id: session, tools: ["mcp__idu-pi__idu_do"], mcp_servers: [{ name: "idu-pi" }], slash_commands: [], skills: [], plugins: [] }
  : { type: "system", subtype: "init", session_id: session, tools: ["Bash", "Read"], mcp_servers: [], slash_commands: [], skills: [], plugins: [] });
out({ type: "assistant", message: { id: "m1", model: "claude-opus-5-6", usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 }, content: [] } });
if (process.env.FAKE_EDIT) writeFileSync("suma.mjs", "export function suma(){ return 4; }\n");
out({ type: "result", subtype: "success", is_error: false, result: "listo", session_id: session, usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 0, output_tokens: 5 }, total_cost_usd: 0.01, num_turns: 1, duration_api_ms: 100, modelUsage: { "claude-opus-5-6": { contextWindow: 200000, costUSD: 0.01, inputTokens: 10, cacheCreationInputTokens: 100, cacheReadInputTokens: 0, outputTokens: 5 } } });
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

	const timedStart = Date.now();
	const timed = lab(["run", "--task", f.taskDir, "--arm", "A", "--rep", "1", "--series", "sI", "--runs", f.runs, "--spend", "--limit-min", "0.01"], f.iduHome, { IDU_HOME: f.iduHome, PODA_LAB_FAKE_CLAUDE: f.fake, FAKE_MODE: "sleep" });
	assert.equal(timed.status, 0, timed.stderr);
	assert.ok(Date.now() - timedStart < 12_000);
	const tMetrics = metricsOf(join(f.runs, "sI", "t1-A-1"));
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
