// report: Markdown table in Spanish by task and arm, medians, totals and cost per correctly finished task.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { accountInput, accountOutput } from "../../dist/src/poda/terminal/token-accounting.js";
import { agentRows, turnTotals, workSplit } from "../../dist/src/poda/terminal/turn-usage.js";
import { fail, median, parseArgs, readJson, runsRoot, sumKnown } from "./common.mjs";
import { FROZEN_LEARNING_NAME } from "./freeze.mjs";
import { FINGERPRINT_FIELDS } from "./fingerprint.mjs";
import { REJUDGE_NAME } from "./rejudge.mjs";

const SIN_DATO = "sin dato";

const fmtNum = (value) => (typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : SIN_DATO);
const fmtSec = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : SIN_DATO);
const fmtUsd = (value) => (typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : SIN_DATO);
const fmtShare = (value) => (typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(1)} %` : SIN_DATO);
const UNVERIFIABLE = "no verificable";
const fmtPassed = (value) => (value === true ? "sí" : value === false ? "no" : value === UNVERIFIABLE ? UNVERIFIABLE : SIN_DATO);
const passedOf = (metrics) => (typeof metrics.judge?.ok === "boolean" ? metrics.judge.ok : metrics.judge?.unverifiable ? UNVERIFIABLE : null);
/** An attempt that nobody can judge is not a failed one: it is told apart, and no cost per correct task comes out of it. */
const unverifiableIn = (runs) => runs.filter((run) => run.passed === UNVERIFIABLE).length;
const fmtApproved = (runs) => `${runs.filter((run) => run.passed === true).length}/${runs.length}${unverifiableIn(runs) > 0 ? ` (${unverifiableIn(runs)} no verificable)` : ""}`;

const finiteNumber = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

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

function uniqueRunsById(records) {
	if (!Array.isArray(records)) return [];
	const last = new Map();
	records.forEach((record, index) => {
		if (record && typeof record.runId === "string" && record.runId) last.set(record.runId, index);
	});
	return records.filter((record, index) => !record || typeof record.runId !== "string" || !record.runId || last.get(record.runId) === index);
}

function figuresOf(metrics) {
	const usage = metrics.usage ?? null;
	const orchAccount = usage ? usage.everyone ?? usage.account ?? null : null;
	const orchFields = accountFields(orchAccount);
	const orchCost = orchAccount?.costUsd ?? usage?.costUsd ?? null;
	const agentRuns = metrics.arm === "B" && Array.isArray(metrics.agentRuns) ? uniqueRunsById(metrics.agentRuns) : [];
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
		passed: passedOf(metrics),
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
			`| ${row.task} | ${row.arm} | ${runs.length} | ${fmtApproved(runs)} | ${fmtSec(medianOf(runs, (run) => run.wallMs))} | ${fmtNum(medianOf(runs, (run) => run.startContext))} | ${fmtNum(medianOf(runs, (run) => run.peakContext))} | ${fmtNum(medianOf(runs, (run) => run.requests))} | ${quad([orq.newInput, orq.cacheWrite, orq.cacheRead, orq.output])} | ${quad([ag.newInput, ag.cacheWrite, ag.cacheRead, ag.output])} | ${quad([total.newInput, total.cacheWrite, total.cacheRead, total.output])} | ${fmtNum(medianOf(runs, (run) => run.otherTokens))} | ${fmtNum(medianOf(runs, (run) => run.totalTokens))} | ${fmtUsd(medianOf(runs, (run) => run.claudeUsd))} | ${fmtUsd(medianOf(runs, (run) => run.otherUsd))} (sin costo: ${missingOther}) | ${fmtShare(medianOf(runs, (run) => run.waitShare))} | ${fmtNum(medianOf(runs, (run) => run.agentsStarted))} | ${fmtNum(medianOf(runs, (run) => run.nativeSubagents))} | ${fmtNum(medianOf(runs, (run) => run.compactions))} |`,
		);
	}
	return lines;
}

function totalsTable(arm, runs) {
	const lines = [];
	lines.push("| brazo | corridas | aprobadas | tokens total | USD Claude | USD otros | corridas sin costo otros | USD por tarea correcta | tokens por tarea correcta |");
	lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	const passed = unverifiableIn(runs) > 0 ? 0 : runs.filter((run) => run.passed === true).length;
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
		`| ${arm} | ${runs.length} | ${fmtApproved(runs)} | ${fmtNum(tokens)} | ${fmtUsd(claudeUsd)} | ${fmtUsd(otherUsd)} | ${missingOther} | ${usdPer === null ? SIN_DATO : fmtUsd(usdPer)} | ${tokensPer === null ? SIN_DATO : fmtNum(tokensPer)} |`,
	);
	return lines;
}

function fingerprintWarnings(entries) {
	const configs = entries.map((entry) => entry.rootMetrics.config).filter((config) => config && typeof config === "object");
	if (configs.length < 2) return [];
	const lines = [];
	for (const [key, label] of FINGERPRINT_FIELDS) {
		const distinct = [];
		for (const config of configs) {
			const value = config[key] ?? null;
			const text = JSON.stringify(value);
			if (!distinct.some((item) => item.text === text)) distinct.push({ text, value });
		}
		if (distinct.length <= 1) continue;
		const shown = distinct.map(({ value }) => {
			if (value === null || value === undefined) return SIN_DATO;
			if (typeof value === "string") return value.length > 16 ? `${value.slice(0, 12)}…` : value;
			return String(value);
		});
		lines.push(`Aviso: la serie no comparte toda la configuración; cambió ${label}: ${shown.join(" → ")}.`);
	}
	return lines;
}

function sumStrict(values, emptyValue = null) {
	if (values.length === 0) return emptyValue;
	if (values.some((value) => typeof value !== "number" || !Number.isFinite(value))) return null;
	return values.reduce((total, value) => total + value, 0);
}

function bRecords(metrics) {
	if (Array.isArray(metrics.agentRecords) && metrics.agentRecords.length > 0) return metrics.agentRecords;
	if (Array.isArray(metrics.agentRuns)) return metrics.agentRuns;
	return [];
}

function parentOf(metrics, records) {
	if (typeof metrics.turnRecord?.parent === "string") return metrics.turnRecord.parent;
	const fromRecord = records.find((record) => record && record.kind === "run" && typeof record.parent === "string");
	if (fromRecord) return fromRecord.parent;
	if (metrics.terminalId) return `poda-terminal:${metrics.terminalId}:${metrics.attempt === 2 ? "2" : "1"}`;
	return null;
}

function rowsFromAgentRecords(metrics) {
	const records = bRecords(metrics);
	if (records.length === 0) return [];
	const parent = parentOf(metrics, records);
	const marker = parent ?? "__lab__";
	const hasParent = parent && records.some((record) => record && record.parent === parent);
	const normalized = (hasParent ? records : records.map((record) => ({ ...record, parent: record?.parent ?? marker }))).map((record) => ({
		...record,
		kind: record?.kind ?? "run",
	}));
	return agentRows(normalized, hasParent ? parent : marker);
}

function turnTimesOf(metrics) {
	const records = bRecords(metrics);
	// Looks and edits also leave records: without a run there was no agent, and its time is a known zero.
	if (!records.some((record) => (record?.kind ?? "run") === "run")) {
		if (metrics.arm === "B" && metrics.agentsStarted === 0 && metrics.turnRecord) return { agentsMs: 0, agentsUnionMs: 0, parallelSavedMs: 0 };
		return { agentsMs: null, agentsUnionMs: null, parallelSavedMs: null };
	}
	const parent = parentOf(metrics, records);
	if (parent && records.every((record) => !record?.parent || record.parent === parent)) {
		const normalized = records.map((record) => (record?.parent ? record : { ...record, kind: record?.kind ?? "run", parent }));
		const totals = turnTotals(normalized, parent);
		return { agentsMs: totals.agentsMs, agentsUnionMs: totals.agentsUnionMs, parallelSavedMs: totals.parallelSavedMs };
	}
	const marker = "__lab__";
	const normalized = records.map((record) => ({ ...record, kind: record?.kind ?? "run", parent: marker }));
	const totals = turnTotals(normalized, marker);
	return { agentsMs: totals.agentsMs, agentsUnionMs: totals.agentsUnionMs, parallelSavedMs: totals.parallelSavedMs };
}

function orchCostOf(metrics) {
	return finiteNumber(metrics.usage?.costUsd) ?? finiteNumber(metrics.usage?.account?.costUsd);
}

function agentCostOf(metrics) {
	const runs = uniqueRunsById(metrics.agentRuns);
	if (runs.length === 0) return 0;
	let total = 0;
	for (const run of runs) {
		const cost = finiteNumber(run?.accounting?.costUsd);
		if (cost === null) return null;
		total += cost;
	}
	return total;
}

function attemptTotalCost(metrics) {
	const orch = orchCostOf(metrics);
	if (metrics.arm === "A") return orch;
	const agents = agentCostOf(metrics);
	if (orch === null || agents === null) return null;
	return orch + agents;
}

/** Total cost of all attempts of one run, using cumulative session cost when attempt 1 had no result event. */
function runTotalCost(entry) {
	const orchValues = entry.attempts.map((attempt) => orchCostOf(attempt.metrics));
	let orchTotal = null;
	const lastMetrics = entry.attempts[entry.attempts.length - 1].metrics;
	const lastCumulative = finiteNumber(lastMetrics.usage?.cumulativeCostUsd);
	if (entry.attempts.length > 1 && orchValues[0] === null && orchCostOf(lastMetrics) === null && lastCumulative !== null) {
		orchTotal = lastCumulative;
	} else {
		orchTotal = sumStrict(orchValues);
	}
	if (entry.rootMetrics.arm === "A") return orchTotal;
	const agentCosts = entry.attempts.map((attempt) => agentCostOf(attempt.metrics));
	const agentsTotal = sumStrict(agentCosts);
	if (orchTotal === null || agentsTotal === null) return null;
	return orchTotal + agentsTotal;
}

function runTotalTokens(entry) {
	return sumStrict(entry.attempts.map((attempt) => attempt.figures.totalTokens));
}

function wastedAgentsOf(metrics) {
	const runs = uniqueRunsById(metrics.agentRuns);
	const bad = runs.filter((record) => {
		const outcome = record?.outcome ?? (record?.ok === true ? "finished" : record?.ok === false ? "failed" : "unknown");
		return outcome === "failed" || outcome === "incomplete" || outcome === "stopped" || outcome === "not_started";
	});
	if (bad.length === 0) return { costUsd: 0, tokens: 0 };
	let cost = 0;
	let tokens = 0;
	let costKnown = true;
	let tokensKnown = true;
	for (const record of bad) {
		const account = record?.accounting;
		if (!account || typeof account !== "object") {
			costKnown = false;
			tokensKnown = false;
			continue;
		}
		const value = finiteNumber(account.costUsd);
		if (value === null) costKnown = false;
		else cost += value;
		const fields = accountFields(account);
		const values = [fields.newInput, fields.cacheWrite, fields.cacheRead, fields.output];
		if (values.some((item) => item === null)) tokensKnown = false;
		else tokens += values.reduce((total, item) => total + item, 0);
	}
	return { costUsd: costKnown ? cost : null, tokens: tokensKnown ? tokens : null };
}

function firstRetrySection(entries) {
	const lines = [];
	lines.push("## Primer intento y reintentos", "");
	lines.push("| tarea | brazo | rep | pasa 1.º | resultado final | intentos | tiempo total (s) | costo 1.º | tokens 1.º | costo reintentos | tokens reintentos | B costo agentes fallidos/perdidos | B tokens agentes fallidos/perdidos |");
	lines.push("|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	for (const entry of entries) {
		const first = entry.attempts[0];
		const last = entry.attempts[entry.attempts.length - 1];
		const firstPassed = passedOf(first.metrics);
		const finalPassed = passedOf(last.metrics);
		const elapsedMs = sumStrict(entry.attempts.map((attempt) => finiteNumber(attempt.metrics.wallMs)));
		const firstCost = attemptTotalCost(first.metrics);
		const firstTokens = first.figures.totalTokens;
		const retryAttempts = entry.attempts.slice(1);
		const retryCost = retryAttempts.length === 0 ? 0 : sumStrict(retryAttempts.map((attempt) => attemptTotalCost(attempt.metrics)));
		const retryTokens = retryAttempts.length === 0 ? 0 : sumStrict(retryAttempts.map((attempt) => attempt.figures.totalTokens));
		let wastedCost = null;
		let wastedTokens = null;
		if (entry.rootMetrics.arm === "B") {
			const perAttempt = entry.attempts.map((attempt) => wastedAgentsOf(attempt.metrics));
			wastedCost = sumStrict(perAttempt.map((item) => item.costUsd));
			wastedTokens = sumStrict(perAttempt.map((item) => item.tokens));
		}
		lines.push(
			`| ${first.figures.task} | ${first.figures.arm} | ${first.figures.rep} | ${fmtPassed(firstPassed)} | ${fmtPassed(finalPassed)} | ${entry.attempts.length} | ${fmtSec(elapsedMs)} | ${fmtUsd(firstCost)} | ${fmtNum(firstTokens)} | ${fmtUsd(retryCost)} | ${fmtNum(retryTokens)} | ${fmtUsd(wastedCost)} | ${fmtNum(wastedTokens)} |`,
		);
	}
	lines.push("", "### Totales por brazo (incluye reintentos)", "");
	lines.push("| brazo | corridas | % correcto 1.º intento | % correcto al final | costo total con reintentos | tokens totales con reintentos | USD por tarea correcta | tokens por tarea correcta |");
	lines.push("|---|---:|---:|---:|---:|---:|---:|---:|");
	for (const arm of ["A", "B"]) {
		const armEntries = entries.filter((entry) => entry.rootMetrics.arm === arm);
		if (armEntries.length === 0) continue;
		const firstPassed = armEntries.filter((entry) => entry.attempts[0].metrics.judge?.ok === true).length;
		const finalPassed = armEntries.filter((entry) => {
			const last = entry.attempts[entry.attempts.length - 1].metrics;
			return last.judge?.ok === true;
		}).length;
		const firstShare = armEntries.some((entry) => passedOf(entry.attempts[0].metrics) === UNVERIFIABLE) ? null : firstPassed / armEntries.length;
		const totalCost = sumStrict(armEntries.map((entry) => runTotalCost(entry)));
		const totalTokens = sumStrict(armEntries.map((entry) => runTotalTokens(entry)));
		const usdPer = finalPassed > 0 && totalCost !== null ? totalCost / finalPassed : null;
		const tokensPer = finalPassed > 0 && totalTokens !== null ? totalTokens / finalPassed : null;
		lines.push(
			`| ${arm} | ${armEntries.length} | ${fmtShare(firstShare)} | ${fmtShare(finalPassed / armEntries.length)} | ${fmtUsd(totalCost)} | ${fmtNum(totalTokens)} | ${usdPer === null ? SIN_DATO : fmtUsd(usdPer)} | ${tokensPer === null ? SIN_DATO : fmtNum(tokensPer)} |`,
		);
	}
	return lines;
}

function timesSection(entries) {
	const lines = [];
	lines.push("## Tiempos", "");
	lines.push("| tarea | brazo | rep | intentos | tiempo real (s) | espera orquestador (s) | agentes suma (s) | agentes unión (s) | ahorro paralelismo (s) | subagentes nativos suma (s) | subagentes nativos unión (s) |");
	lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
	for (const entry of entries) {
		const first = entry.attempts[0];
		const elapsedMs = sumStrict(entry.attempts.map((attempt) => finiteNumber(attempt.metrics.wallMs)));
		const waitingMs = sumStrict(entry.attempts.map((attempt) => finiteNumber(attempt.metrics.usage?.times?.waitingMs)));
		let agentsMs = null;
		let agentsUnionMs = null;
		let parallelSavedMs = null;
		if (entry.rootMetrics.arm === "B") {
			const perAttempt = entry.attempts.map((attempt) => turnTimesOf(attempt.metrics));
			agentsMs = sumStrict(perAttempt.map((item) => item.agentsMs));
			agentsUnionMs = sumStrict(perAttempt.map((item) => item.agentsUnionMs));
			parallelSavedMs = sumStrict(perAttempt.map((item) => item.parallelSavedMs));
		}
		const subagentsMs = sumStrict(entry.attempts.map((attempt) => finiteNumber(attempt.metrics.usage?.times?.subagentsMs)));
		const subagentsUnionMs = sumStrict(entry.attempts.map((attempt) => finiteNumber(attempt.metrics.usage?.times?.subagentsUnionMs)));
		if (entry.rootMetrics.arm === "A" && parallelSavedMs === null && subagentsMs !== null && subagentsUnionMs !== null) {
			parallelSavedMs = subagentsMs - subagentsUnionMs;
		}
		lines.push(
			`| ${first.figures.task} | ${first.figures.arm} | ${first.figures.rep} | ${entry.attempts.length} | ${fmtSec(elapsedMs)} | ${fmtSec(waitingMs)} | ${fmtSec(agentsMs)} | ${fmtSec(agentsUnionMs)} | ${fmtSec(parallelSavedMs)} | ${fmtSec(subagentsMs)} | ${fmtSec(subagentsUnionMs)} |`,
		);
	}
	lines.push("", "Estas columnas son vistas distintas y nunca se suman: tiempo real transcurrido, espera del orquestador, suma del tiempo de los agentes, unión de sus intervalos y ahorro por paralelismo miden cosas diferentes.");
	return lines;
}

function agentsSection(entries) {
	const lines = [];
	lines.push("## Agentes", "");
	lines.push("| tarea | brazo | rep | intento | slot | CLI | modelo | duración (s) | entrada nueva | escritura caché | lectura caché | salida | costo equivalente | resultado | subagentes nativos no informados |");
	lines.push("|---|---|---|---:|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|");
	for (const entry of entries) {
		for (const attempt of entry.attempts) {
			const metrics = attempt.metrics;
			const task = metrics.task?.id ?? "?";
			const arm = metrics.arm;
			const rep = metrics.rep;
			const usage = metrics.usage;
			if (arm === "B") {
				for (const row of rowsFromAgentRecords(metrics)) {
					const slot = row.ranSlot && row.slot && row.ranSlot !== row.slot ? `${row.slot}→${row.ranSlot}` : row.ranSlot ?? row.slot ?? SIN_DATO;
					const result = row.outcome ? `${row.outcome}${row.stoppedBy ? ` (${row.stoppedBy})` : ""}` : SIN_DATO;
					const unreported = row.unreported === null || row.unreported === undefined ? SIN_DATO : row.unreported > 0 ? `no informado (${row.unreported})` : "0";
					lines.push(
						`| ${task} | ${arm} | ${rep} | ${attempt.n} | ${slot} | ${row.cli ?? SIN_DATO} | ${row.model ?? SIN_DATO} | ${fmtSec(row.durationMs)} | ${fmtNum(row.newInput)} | ${fmtNum(row.cacheWrite)} | ${fmtNum(row.cacheRead)} | ${fmtNum(row.output)} | ${fmtUsd(row.costUsd)} | ${result} | ${unreported} |`,
					);
				}
			}
			const models = usage?.models && typeof usage.models === "object" && !Array.isArray(usage.models) ? usage.models : null;
			if (models) {
				for (const [modelId, model] of Object.entries(models)) {
					if (!model || typeof model !== "object") continue;
					const cli = usage?.costOrigin ?? (arm === "A" || arm === "B" ? "claude" : null);
					const duration = usage?.wallMs ?? metrics.wallMs ?? null;
					lines.push(
						`| ${task} | ${arm} | ${rep} | ${attempt.n} | modelo (principal + subagentes) | ${cli ?? SIN_DATO} | ${modelId} | ${fmtSec(duration)} | ${fmtNum(model.newInput ?? null)} | ${fmtNum(model.cacheWrite ?? null)} | ${fmtNum(model.cacheRead ?? null)} | ${fmtNum(model.output ?? null)} | ${fmtUsd(model.costUsd ?? null)} | ${metrics.status ?? SIN_DATO} | ${SIN_DATO} |`,
					);
				}
			}
		}
	}
	return lines;
}

function workSplitOfMetrics(metrics) {
	const records = bRecords(metrics);
	const calls = metrics.turnRecord?.turn?.usage?.calls ?? null;
	const parent = parentOf(metrics, records);
	let scoped = records;
	let useParent = parent;
	if (!parent) {
		useParent = null;
	} else if (!records.some((record) => record && record.parent === parent)) {
		const marker = "__lab__";
		scoped = records.map((record) => ({ ...record, kind: record?.kind ?? "run", parent: marker }));
		useParent = marker;
	}
	return workSplit(scoped, useParent, calls);
}

function workSplitSection(entries) {
	const lines = [];
	lines.push("## Reparto del trabajo", "");
	lines.push("| tarea | brazo | rep | directo | miradas | evitado por memoria | evitado por repetición | recuerdo no bastó | delegado | no arrancó |");
	lines.push("|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
	const bEntries = entries.filter((entry) => entry.rootMetrics.arm === "B");
	for (const entry of bEntries) {
		const combined = { direct: 0, looks: 0, avoidedByMemory: 0, avoidedByRepeat: 0, recallNotEnough: 0, delegated: 0, notStarted: 0 };
		for (const attempt of entry.attempts) {
			const split = workSplitOfMetrics(attempt.metrics);
			for (const key of Object.keys(combined)) combined[key] += split[key] ?? 0;
		}
		const first = entry.attempts[0];
		lines.push(
			`| ${first.figures.task} | B | ${first.figures.rep} | ${combined.direct} | ${combined.looks} | ${combined.avoidedByMemory} | ${combined.avoidedByRepeat} | ${combined.recallNotEnough} | ${combined.delegated} | ${combined.notStarted} |`,
		);
	}
	if (bEntries.length === 0) lines.push("", "Sin corridas del brazo B.");
	return lines;
}

function modelCostCheck(metrics) {
	const usage = metrics.usage ?? null;
	const models = usage?.models && typeof usage.models === "object" && !Array.isArray(usage.models) ? usage.models : null;
	const total = finiteNumber(usage?.costUsd) ?? finiteNumber(usage?.account?.costUsd);
	let sumModels = null;
	if (models) {
		const entries = Object.values(models).filter((entry) => entry && typeof entry === "object");
		if (entries.length === 0) sumModels = 0;
		else if (entries.every((entry) => finiteNumber(entry.costUsd) !== null)) sumModels = entries.reduce((sum, entry) => sum + entry.costUsd, 0);
	}
	if (sumModels === null || total === null) return { sumModels, total, diff: null, ok: null };
	const diff = sumModels - total;
	const tolerance = Math.max(Math.abs(total) * 0.01, 1e-9);
	return { sumModels, total, diff, ok: Math.abs(diff) <= tolerance };
}

function ledgerCheckOf(entry) {
	const counts = new Map();
	for (const attempt of entry.attempts) {
		const metrics = attempt.metrics;
		const records = Array.isArray(metrics.agentRecords) ? metrics.agentRecords : Array.isArray(metrics.agentRuns) ? metrics.agentRuns : [];
		for (const record of records) {
			if (!record || record.kind !== "run" || typeof record.runId !== "string" || !record.runId) continue;
			counts.set(record.runId, (counts.get(record.runId) ?? 0) + 1);
		}
	}
	const knownIds = new Set();
	let knownAvailable = false;
	for (const attempt of entry.attempts) {
		const metrics = attempt.metrics;
		const candidates = metrics.terminalRunIds ?? metrics.terminalRuns ?? metrics.knownRunIds ?? metrics.runsKnown;
		if (Array.isArray(candidates)) {
			knownAvailable = true;
			for (const id of candidates) if (typeof id === "string" && id) knownIds.add(id);
		}
	}
	if (!knownAvailable) return { knownAvailable: false, ledgerIds: counts, knownIds, missing: [], repeated: [], extra: [] };
	const missing = [...knownIds].filter((id) => !counts.has(id));
	const repeated = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id);
	const extra = [...counts.keys()].filter((id) => !knownIds.has(id));
	return { knownAvailable: true, ledgerIds: counts, knownIds, missing, repeated, extra };
}

function accountingSection(entries) {
	const lines = [];
	const warnings = [];
	lines.push("## Comprobación de la contabilidad", "");
	lines.push("### Modelos y costo total", "");
	lines.push("| tarea | brazo | rep | intento | suma usage.models | costo total | diferencia | estado |");
	lines.push("|---|---|---|---:|---:|---:|---:|---|");
	for (const entry of entries) {
		for (const attempt of entry.attempts) {
			const metrics = attempt.metrics;
			const check = modelCostCheck(metrics);
			const status = check.ok === null ? SIN_DATO : check.ok ? "ok" : "revisar";
			lines.push(
				`| ${metrics.task?.id ?? "?"} | ${metrics.arm} | ${metrics.rep} | ${attempt.n} | ${fmtUsd(check.sumModels)} | ${fmtUsd(check.total)} | ${fmtUsd(check.diff)} | ${status} |`,
			);
			const before = finiteNumber(metrics.usage?.previousCumulativeCostUsd);
			const after = finiteNumber(metrics.usage?.cumulativeCostUsd);
			if (before !== null && after !== null && after < before) {
				warnings.push(`Aviso: ${metrics.task?.id ?? "?"} ${metrics.arm} rep ${metrics.rep} intento ${attempt.n}: el acumulado de la sesión bajó (${fmtUsd(before)} → ${fmtUsd(after)}); el costo del reintento queda sin dato.`);
			}
			if (check.ok === false) {
				warnings.push(
					`Aviso: ${metrics.task?.id ?? "?"} ${metrics.arm} rep ${metrics.rep} intento ${attempt.n}: la suma de usage.models (${fmtUsd(check.sumModels)}) no coincide con el costo total (${fmtUsd(check.total)}); diferencia ${fmtUsd(check.diff)}.`,
				);
			}
		}
	}
	const bEntries = entries.filter((entry) => entry.rootMetrics.arm === "B");
	if (bEntries.length > 0) {
		lines.push("", "### Registro de agentes del brazo B", "");
		lines.push("| tarea | brazo | rep | ids en ledger | ids conocidos | faltan | repetidos | sobran | estado |");
		lines.push("|---|---|---|---:|---:|---|---|---|---|");
		for (const entry of bEntries) {
			const check = ledgerCheckOf(entry);
			const first = entry.attempts[0];
			if (!check.knownAvailable) {
				lines.push(`| ${first.figures.task} | B | ${first.figures.rep} | ${check.ledgerIds.size} | ${SIN_DATO} | ${SIN_DATO} | ${SIN_DATO} | ${SIN_DATO} | ${SIN_DATO} |`);
				continue;
			}
			const problems = check.missing.length > 0 || check.repeated.length > 0 || check.extra.length > 0;
			lines.push(
				`| ${first.figures.task} | B | ${first.figures.rep} | ${check.ledgerIds.size} | ${check.knownIds.size} | ${check.missing.join(", ") || "—"} | ${check.repeated.join(", ") || "—"} | ${check.extra.join(", ") || "—"} | ${problems ? "revisar" : "ok"} |`,
			);
			if (problems) {
				const parts = [];
				if (check.missing.length > 0) parts.push(`faltan en el ledger: ${check.missing.join(", ")}`);
				if (check.repeated.length > 0) parts.push(`repetidos: ${check.repeated.join(", ")}`);
				if (check.extra.length > 0) parts.push(`sobran: ${check.extra.join(", ")}`);
				warnings.push(`Aviso: ${first.figures.task} B rep ${first.figures.rep}: ${parts.join("; ")}.`);
			}
		}
	}
	if (warnings.length > 0) lines.push("", ...warnings);
	return lines;
}

function withResultado(metrics, registroDir) {
	if (!metrics) return metrics;
	const resultado = readJson(join(registroDir, "resultado.json"));
	if (!resultado) return metrics;
	const needRecords = !Array.isArray(metrics.agentRecords) || metrics.agentRecords.length === 0;
	const needTerminal = !Array.isArray(metrics.terminalRunIds) && !Array.isArray(metrics.terminalRuns);
	if (!needRecords && !needTerminal) return metrics;
	return {
		...metrics,
		...(needRecords && Array.isArray(resultado.agentRecords) ? { agentRecords: resultado.agentRecords } : {}),
		...(needTerminal && (Array.isArray(resultado.terminalRunIds) || Array.isArray(resultado.terminalRuns))
			? { terminalRunIds: resultado.terminalRunIds ?? resultado.terminalRuns }
			: {}),
	};
}

/** The verdict of a later re-judging, when there is one. The record of the run keeps its own; only the report changes. */
function withRejudge(metrics, rejudge, name, attempt) {
	const entry = rejudge?.entries?.find((item) => item.run === name && item.attempt === attempt);
	if (!entry) return metrics;
	return { ...metrics, judge: entry.verifiable ? entry.judge : { ok: null, unverifiable: true } };
}

function rejudgeSection(rejudge, entries) {
	const score = (judge) => (judge ? `${fmtPassed(judge.ok)} (${judge.passed}/${judge.total})` : SIN_DATO);
	const lines = ["## Recalificación", ""];
	lines.push("El juez se corrigió después de las corridas: ahora cada evaluación tiene su propio `IDU_HOME` vacío. No se volvió a ejecutar ningún modelo y los registros originales siguen como estaban. Todo este informe usa la calificación nueva.", "");
	lines.push("| corrida | intento | calificación original | calificación nueva | de dónde sale el código | pruebas que fallan ahora |");
	lines.push("|---|---:|---|---|---|---|");
	for (const item of rejudge.entries) {
		const now = item.verifiable ? score(item.judge) : UNVERIFIABLE;
		const from = item.verifiable ? `${item.codeKind}: ${item.source}` : item.reason;
		lines.push(`| ${item.run} | ${item.attempt} | ${score(item.original)} | ${now} | ${String(from).replace(/\|/g, "/")} | ${(item.judge?.failedTests ?? []).join("; ").replace(/\|/g, "/") || "—"} |`);
	}
	const needless = entries.filter((entry) => entry.attempts.length > 1 && passedOf(entry.attempts[0].metrics) === true);
	if (needless.length > 0) {
		lines.push("", `Reintentos que no hacían falta (el primer intento ya pasaba): ${needless.map((entry) => entry.name).join(", ")}. Su gasto es real, pero lo causó el juez, no el brazo: para comparar A y B usa las tablas del primer intento.`);
	}
	return lines;
}

export async function reportCommand(argv) {
	const args = parseArgs(argv, { values: ["series", "runs", "out"] });
	// Node writes the file itself: a PowerShell pipeline decodes the output with the console's code page and breaks the accents.
	const deliver = (lines) => {
		if (!args.out) return void process.stdout.write(`${lines.join("\n")}\n`);
		const path = resolve(args.out);
		if (existsSync(path)) fail(`Ya existe ${path}: no lo sobrescribo.`);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `\uFEFF${lines.join("\n")}\n`, "utf8");
		process.stdout.write(`informe: ${path}\n`);
	};
	if (!args.series || !/^[A-Za-z0-9._-]+$/.test(args.series)) fail("report necesita --series <name>");
	const root = join(runsRoot(args.runs), args.series);
	if (!existsSync(root)) fail(`No existe la serie ${root}`);
	const entries = [];
	const rejudge = readJson(join(root, `${REJUDGE_NAME}.json`));
	for (const name of readdirSync(root)) {
		if (name === FROZEN_LEARNING_NAME) continue;
		const dir = join(root, name);
		const rootMetricsRaw = readJson(join(dir, "registro", "metrics.json"));
		if (!rootMetricsRaw) continue;
		if (rootMetricsRaw.series !== args.series) continue;
		const rootMetrics = withRejudge(withResultado(rootMetricsRaw, join(dir, "registro")), rejudge, name, 1);
		const retryMetricsRaw = readJson(join(dir, "registro", "intento-2", "metrics.json"));
		const retryMetrics = retryMetricsRaw && retryMetricsRaw.series === args.series ? withRejudge(withResultado(retryMetricsRaw, join(dir, "registro", "intento-2")), rejudge, name, 2) : null;
		const attempts = [{ n: 1, metrics: rootMetrics, figures: figuresOf(rootMetrics) }];
		if (retryMetrics) attempts.push({ n: 2, metrics: retryMetrics, figures: figuresOf(retryMetrics) });
		entries.push({ name, rootMetrics, retryMetrics, attempts });
	}
	entries.sort(
		(a, b) =>
			(a.rootMetrics.task?.id ?? "").localeCompare(b.rootMetrics.task?.id ?? "") ||
			(a.rootMetrics.arm ?? "").localeCompare(b.rootMetrics.arm ?? "") ||
			Number(a.rootMetrics.rep) - Number(b.rootMetrics.rep),
	);
	const all = entries.map((entry) => entry.attempts[0].figures);

	const lines = [];
	lines.push(`# Informe de la serie ${args.series}`, "");
	if (all.length === 0) {
		lines.push("Sin corridas con metrics.json.");
		deliver(lines);
		return;
	}
	const configWarnings = fingerprintWarnings(entries);
	if (configWarnings.length > 0) lines.push(...configWarnings, "");
	const runWarnings = [];
	for (const { attempts } of entries) {
		for (const { n, metrics } of attempts) {
			const where = `${metrics.task?.id ?? "?"} ${metrics.arm} rep ${metrics.rep} intento ${n}`;
			if (metrics.valid === false) runWarnings.push(`Aviso: ${where}: corrida inválida (${metrics.invalidReason ?? SIN_DATO}); no sirve para comparar.`);
			if (metrics.contaminated === true) runWarnings.push(`Aviso: ${where}: contaminada; un agente miró fuera de su carpeta (${metrics.contaminationLines?.length ?? SIN_DATO} veces). Repítela.`);
			if (!metrics.judge) runWarnings.push(`Aviso: ${where}: sin calificar; corre judge.`);
		}
	}
	if (runWarnings.length > 0) lines.push(...runWarnings, "");
	if (Array.isArray(rejudge?.entries)) lines.push(...rejudgeSection(rejudge, entries), "");
	lines.push("## Corridas", "");
	lines.push("Esta tabla, las medianas y los totales que siguen son del primer intento; los reintentos se suman en «Primer intento y reintentos».", "");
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
	lines.push(
		"",
		...firstRetrySection(entries),
		"",
		...timesSection(entries),
		"",
		...agentsSection(entries),
		"",
		...workSplitSection(entries),
		"",
		...accountingSection(entries),
	);
	lines.push("", "Las corridas fallidas, inválidas o agotadas cuentan en el gasto y en las medianas cuando tienen el dato. `sin dato` no es cero.");
	deliver(lines);
}
