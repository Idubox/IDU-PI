// report: Markdown table in Spanish by task and arm, medians, totals and cost per correctly finished task.
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { accountInput, accountOutput } from "../../dist/src/poda/terminal/token-accounting.js";
import { fail, median, parseArgs, readJson, runsRoot, sumKnown } from "./common.mjs";

const SIN_DATO = "sin dato";

const fmtNum = (value) => (typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : SIN_DATO);
const fmtSec = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : SIN_DATO);
const fmtUsd = (value) => (typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : SIN_DATO);
const fmtShare = (value) => (typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)} %` : SIN_DATO);
const fmtPassed = (value) => (value === true ? "sí" : value === false ? "no" : SIN_DATO);

function quad(values) {
	if (values.every((value) => value === null)) return SIN_DATO;
	return values.map((value) => (value === null ? SIN_DATO : String(Math.round(value)))).join("/");
}

function isClaudeRecord(record) {
	return /claude/i.test(`${record.harness ?? ""} ${record.model ?? ""}`);
}

function accountFields(account) {
	if (!account) return { newInput: null, cacheWrite: null, cacheRead: null, output: null };
	return {
		newInput: account.newInput ?? null,
		cacheWrite: account.cacheWrite ?? null,
		cacheRead: account.cacheRead ?? null,
		output: accountOutput(account),
	};
}

function sumFields(accounts) {
	if (accounts.length === 0) return { newInput: null, cacheWrite: null, cacheRead: null, output: null };
	return {
		newInput: sumKnown(accounts.map((account) => account.newInput ?? null)),
		cacheWrite: sumKnown(accounts.map((account) => account.cacheWrite ?? null)),
		cacheRead: sumKnown(accounts.map((account) => account.cacheRead ?? null)),
		output: sumKnown(accounts.map((account) => accountOutput(account))),
	};
}

function addStrict(a, b) {
	if (a === null || b === null) return null;
	return a + b;
}

function combineFields(a, b) {
	return {
		newInput: addStrict(a.newInput, b.newInput),
		cacheWrite: addStrict(a.cacheWrite, b.cacheWrite),
		cacheRead: addStrict(a.cacheRead, b.cacheRead),
		output: addStrict(a.output, b.output),
	};
}

function zeroFields() {
	return { newInput: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
}

function waitingShare(usage) {
	const account = usage?.account;
	const waiting = usage?.waiting;
	if (!account || !waiting) return null;
	const input = accountInput(account);
	const waited = sumKnown([waiting.newInput, waiting.cacheRead, waiting.cacheWrite]);
	if (input === null || waited === null || input <= 0) return null;
	return waited / input;
}

function figuresOf(metrics) {
	const usage = metrics.usage ?? null;
	const orchAccount = usage ? (usage.everyone ?? usage.account ?? null) : null;
	const orchFields = accountFields(orchAccount);
	const orchCost = orchAccount?.costUsd ?? usage?.costUsd ?? null;
	const agentRuns = metrics.arm === "B" && Array.isArray(metrics.agentRuns) ? metrics.agentRuns : [];
	const agentsKnown = metrics.arm === "A" ? true : metrics.agentsStarted !== null && metrics.agentsStarted !== undefined;
	const claudeAgentRecords = metrics.arm === "B" ? agentRuns.filter(isClaudeRecord) : [];
	const otherRecords = metrics.arm === "B" ? agentRuns.filter((record) => !isClaudeRecord(record)) : [];

	let claudeAgentFields;
	let claudeAgentCost;
	let claudeAgentCostMissing = 0;
	if (metrics.arm === "A" || !agentsKnown) {
		claudeAgentFields = metrics.arm === "A" ? zeroFields() : { newInput: null, cacheWrite: null, cacheRead: null, output: null };
		claudeAgentCost = metrics.arm === "A" ? 0 : null;
	} else if (claudeAgentRecords.length === 0) {
		claudeAgentFields = zeroFields();
		claudeAgentCost = 0;
	} else {
		const withAccounting = claudeAgentRecords.filter((record) => record.accounting && typeof record.accounting === "object");
		const missing = claudeAgentRecords.length - withAccounting.length;
		claudeAgentFields = missing > 0 ? { newInput: null, cacheWrite: null, cacheRead: null, output: null } : sumFields(withAccounting.map((record) => record.accounting));
		const costs = claudeAgentRecords.map((record) => record.accounting?.costUsd ?? null);
		claudeAgentCostMissing = costs.filter((cost) => cost === null).length;
		claudeAgentCost = claudeAgentCostMissing > 0 ? null : sumKnown(costs);
	}

	const claudeFields = combineFields(orchFields, claudeAgentFields);
	const claudeCostMissing = (orchCost === null ? 1 : 0) + claudeAgentCostMissing;
	const claudeUsd = addStrict(orchCost, claudeAgentCost);

	let otherTokens;
	let otherUsd;
	let otherCostMissing = 0;
	if (metrics.arm === "A" || !agentsKnown) {
		otherTokens = metrics.arm === "A" ? 0 : null;
		otherUsd = metrics.arm === "A" ? 0 : null;
	} else if (otherRecords.length === 0) {
		otherTokens = 0;
		otherUsd = 0;
	} else {
		let tokensKnown = true;
		let tokens = 0;
		const costs = [];
		for (const record of otherRecords) {
			const account = record.accounting;
			if (!account || typeof account !== "object") {
				tokensKnown = false;
				costs.push(null);
				continue;
			}
			const input = accountInput(account);
			const output = accountOutput(account);
			if (input === null || output === null) tokensKnown = false;
			else tokens += input + output;
			const cost = account.costUsd ?? null;
			if (cost === null) otherCostMissing += 1;
			costs.push(cost);
		}
		otherTokens = tokensKnown ? tokens : null;
		otherUsd = sumKnown(costs);
		if (otherUsd === null) otherCostMissing = otherRecords.length;
	}

	const totalTokens =
		claudeFields.newInput === null ||
		claudeFields.cacheWrite === null ||
		claudeFields.cacheRead === null ||
		claudeFields.output === null ||
		otherTokens === null
			? null
			: claudeFields.newInput + claudeFields.cacheWrite + claudeFields.cacheRead + claudeFields.output + otherTokens;
	const subagents = metrics.nativeSubagents ?? {};
	const nativeSubagents = subagents.calls ?? subagents.requests ?? null;
	return {
		task: metrics.task?.id ?? "?",
		title: metrics.task?.title ?? "",
		arm: metrics.arm,
		rep: metrics.rep,
		passed: metrics.judge?.ok === true ? true : metrics.judge?.ok === false ? false : null,
		wallMs: metrics.wallMs ?? null,
		startContext: usage?.start?.total ?? null,
		peakContext: usage?.peakContext ?? null,
		requests: usage?.requests ?? null,
		claudeOrch: orchFields,
		claudeAgents: claudeAgentFields,
		claude: claudeFields,
		otherTokens,
		totalTokens,
		claudeUsd,
		otherUsd,
		claudeCostMissing,
		otherCostMissing,
		waitShare: waitingShare(usage),
		agentsStarted: metrics.agentsStarted ?? null,
		nativeSubagents,
		compactions: usage?.compactions ?? null,
	};
}

const medianOf = (runs, pick) => median(runs.map(pick));

function mediansTable(rows) {
	const lines = [];
	lines.push("| tarea | brazo | corridas | aprobadas | tiempo (s) | contexto inicio | pico contexto | peticiones | Claude orq (n/e/l/s) | Claude agentes (n/e/l/s) | Claude total (n/e/l/s) | otros tokens | tokens total | USD Claude | USD otros (sin costo) | espera % entrada | agentes | subagentes nativos | compactaciones |");
	lines.push("|---|---|---:|---:|---:|---:|---:|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	for (const row of rows) {
		const runs = row.runs;
		const passed = runs.filter((run) => run.passed === true).length;
		const orq = {
			newInput: medianOf(runs, (run) => run.claudeOrch.newInput),
			cacheWrite: medianOf(runs, (run) => run.claudeOrch.cacheWrite),
			cacheRead: medianOf(runs, (run) => run.claudeOrch.cacheRead),
			output: medianOf(runs, (run) => run.claudeOrch.output),
		};
		const ag = {
			newInput: medianOf(runs, (run) => run.claudeAgents.newInput),
			cacheWrite: medianOf(runs, (run) => run.claudeAgents.cacheWrite),
			cacheRead: medianOf(runs, (run) => run.claudeAgents.cacheRead),
			output: medianOf(runs, (run) => run.claudeAgents.output),
		};
		const total = {
			newInput: medianOf(runs, (run) => run.claude.newInput),
			cacheWrite: medianOf(runs, (run) => run.claude.cacheWrite),
			cacheRead: medianOf(runs, (run) => run.claude.cacheRead),
			output: medianOf(runs, (run) => run.claude.output),
		};
		const missingOther = runs.reduce((sum, run) => sum + (run.otherCostMissing ?? 0), 0);
		lines.push(
			`| ${row.task} | ${row.arm} | ${runs.length} | ${passed}/${runs.length} | ${fmtSec(medianOf(runs, (run) => run.wallMs))} | ${fmtNum(medianOf(runs, (run) => run.startContext))} | ${fmtNum(medianOf(runs, (run) => run.peakContext))} | ${fmtNum(medianOf(runs, (run) => run.requests))} | ${quad([orq.newInput, orq.cacheWrite, orq.cacheRead, orq.output])} | ${quad([ag.newInput, ag.cacheWrite, ag.cacheRead, ag.output])} | ${quad([total.newInput, total.cacheWrite, total.cacheRead, total.output])} | ${fmtNum(medianOf(runs, (run) => run.otherTokens))} | ${fmtNum(medianOf(runs, (run) => run.totalTokens))} | ${fmtUsd(medianOf(runs, (run) => run.claudeUsd))} | ${fmtUsd(medianOf(runs, (run) => run.otherUsd))} (sin costo: ${missingOther}) | ${fmtShare(medianOf(runs, (run) => run.waitShare))} | ${fmtNum(medianOf(runs, (run) => run.agentsStarted))} | ${fmtNum(medianOf(runs, (run) => run.nativeSubagents))} | ${fmtNum(medianOf(runs, (run) => run.compactions))} |`,
		);
	}
	return lines;
}

function totalsTable(arm, runs) {
	const lines = [];
	lines.push("| brazo | corridas | aprobadas | tokens total | USD Claude | USD otros | corridas sin costo otros | USD por tarea correcta | tokens por tarea correcta |");
	lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	const passed = runs.filter((run) => run.passed === true).length;
	const tokens = sumKnown(runs.map((run) => run.totalTokens));
	const claudeUsd = sumKnown(runs.map((run) => run.claudeUsd));
	const otherUsd = sumKnown(runs.map((run) => run.otherUsd));
	const missingOther = runs.reduce((sum, run) => sum + (run.otherCostMissing ?? 0), 0);
	const completeRuns = runs.filter((run) => run.claudeUsd !== null && run.otherUsd !== null);
	const totalCostComplete = completeRuns.length === runs.length && runs.length > 0;
	const totalCost = totalCostComplete ? sumKnown(runs.map((run) => run.claudeUsd + run.otherUsd)) : null;
	const tokensComplete = runs.length > 0 && runs.every((run) => run.totalTokens !== null);
	const totalTokensAll = tokensComplete ? sumKnown(runs.map((run) => run.totalTokens)) : null;
	const usdPer = passed === 0 || totalCost === null ? null : totalCost / passed;
	const tokensPer = passed === 0 || totalTokensAll === null ? null : totalTokensAll / passed;
	lines.push(
		`| ${arm} | ${runs.length} | ${passed}/${runs.length} | ${fmtNum(tokens)} | ${fmtUsd(claudeUsd)} | ${fmtUsd(otherUsd)} | ${missingOther} | ${usdPer === null ? SIN_DATO : fmtUsd(usdPer)} | ${tokensPer === null ? SIN_DATO : fmtNum(tokensPer)} |`,
	);
	return lines;
}

export async function reportCommand(argv) {
	const args = parseArgs(argv, { values: ["series", "runs"] });
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("report necesita --series <name>");
	const root = join(runsRoot(args.runs), args.series);
	if (!existsSync(root)) fail(`No existe la serie ${root}`);
	const all = [];
	for (const name of readdirSync(root)) {
		const dir = join(root, name);
		const metrics = readJson(join(dir, "registro", "metrics.json"));
		if (!metrics) continue;
		if (metrics.series !== args.series) continue;
		all.push(figuresOf(metrics));
	}
	all.sort((a, b) => a.task.localeCompare(b.task) || a.arm.localeCompare(b.arm) || Number(a.rep) - Number(b.rep));

	const lines = [];
	lines.push(`# Informe de la serie ${args.series}`, "");
	if (all.length === 0) {
		lines.push("Sin corridas con metrics.json.");
		process.stdout.write(`${lines.join("\n")}\n`);
		return;
	}
	lines.push("## Corridas", "");
	lines.push("| tarea | brazo | rep | pasa | tiempo (s) | contexto inicio | pico contexto | peticiones | Claude orq (n/e/l/s) | Claude agentes (n/e/l/s) | Claude total (n/e/l/s) | otros tokens | tokens total | USD Claude | USD otros | espera % entrada | agentes | subagentes nativos | compactaciones |");
	lines.push("|---|---|---|---|---:|---:|---:|---:|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	for (const run of all) {
		lines.push(
			`| ${run.task} | ${run.arm} | ${run.rep} | ${fmtPassed(run.passed)} | ${fmtSec(run.wallMs)} | ${fmtNum(run.startContext)} | ${fmtNum(run.peakContext)} | ${fmtNum(run.requests)} | ${quad([run.claudeOrch.newInput, run.claudeOrch.cacheWrite, run.claudeOrch.cacheRead, run.claudeOrch.output])} | ${quad([run.claudeAgents.newInput, run.claudeAgents.cacheWrite, run.claudeAgents.cacheRead, run.claudeAgents.output])} | ${quad([run.claude.newInput, run.claude.cacheWrite, run.claude.cacheRead, run.claude.output])} | ${fmtNum(run.otherTokens)} | ${fmtNum(run.totalTokens)} | ${fmtUsd(run.claudeUsd)} | ${fmtUsd(run.otherUsd)} | ${fmtShare(run.waitShare)} | ${fmtNum(run.agentsStarted)} | ${fmtNum(run.nativeSubagents)} | ${fmtNum(run.compactions)} |`,
		);
	}
	const taskArmRows = [];
	for (const task of [...new Set(all.map((run) => run.task))].sort()) {
		for (const arm of ["A", "B"]) {
			const runs = all.filter((run) => run.task === task && run.arm === arm);
			if (runs.length > 0) taskArmRows.push({ task, arm, runs });
		}
	}
	lines.push("", "## Medianas por tarea y brazo", "", ...mediansTable(taskArmRows));
	lines.push("", "## Medianas por brazo", "");
	const armRows = ["A", "B"].map((arm) => ({ task: "todos", arm, runs: all.filter((run) => run.arm === arm) })).filter((row) => row.runs.length > 0);
	lines.push(...mediansTable(armRows));
	lines.push("", "## Totales y costo por tarea correcta", "");
	let totalsHeader = false;
	for (const arm of ["A", "B"]) {
		const runs = all.filter((run) => run.arm === arm);
		if (runs.length === 0) continue;
		const table = totalsTable(arm, runs);
		if (totalsHeader) table.splice(0, 2);
		else totalsHeader = true;
		lines.push(...table);
	}
	lines.push("", "Las corridas fallidas, inválidas o agotadas cuentan en el gasto y en las medianas cuando tienen el dato. `sin dato` no es cero.");
	process.stdout.write(`${lines.join("\n")}\n`);
}
