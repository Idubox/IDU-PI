/**
 * How well PODA works lately: what it spent and took, how many jobs ended, what audits and the user found wrong, and how
 * much of what it handed over was used. Pure view over the record: nothing here changes anything.
 */
import type { ArmarioRecord } from "./armario.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { agentStandings, DAY_MS, defectsByRun, median, MIN_START_FAILURES_TO_SAY, ranSlotOf, shortTokens, spentBy, verifiedRuns } from "./learning.js";

const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * DAY_MS;
/** Fewer cases than this and a rate or a median says nothing. */
const MIN_CASES = 3;
/** A server handed over this many times without ever being called is worth pointing out. */
const UNUSED_SERVER_TIMES = 3;
const WIDTH = 100;

interface Span {
	readonly finished: number;
	readonly incomplete: number;
	readonly failed: number;
	readonly stopped: number;
	readonly notStarted: number;
	readonly unknown: number;
	readonly startedKnown: number;
	readonly spentKnown: number;
	readonly spentTotal: number;
	readonly spentMissing: number;
	readonly durations: readonly number[];
}

const ageOf = (at: string, nowMs: number): number => nowMs - Date.parse(at);
const inCurrent = (record: { readonly at: string }, nowMs: number): boolean => {
	const age = ageOf(record.at, nowMs);
	return Number.isFinite(age) && age >= 0 && age <= WINDOW_MS;
};
const inPrevious = (record: { readonly at: string }, nowMs: number): boolean => {
	const age = ageOf(record.at, nowMs);
	return Number.isFinite(age) && age > WINDOW_MS && age <= 2 * WINDOW_MS;
};

function spanOf(records: readonly PodaDelegationRecord[]): Span {
	let finished = 0;
	let incomplete = 0;
	let failed = 0;
	let stopped = 0;
	let notStarted = 0;
	let unknown = 0;
	let spentKnown = 0;
	let spentTotal = 0;
	let spentMissing = 0;
	const durations: number[] = [];
	for (const record of records) {
		if (record.kind !== "run") continue;
		const outcome = outcomeOf(record);
		if (outcome === "finished") {
			finished += 1;
			const spent = spentBy(record);
			if (spent === null) spentMissing += 1;
			else {
				spentKnown += 1;
				spentTotal += spent;
			}
			if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs) && record.durationMs >= 0) durations.push(record.durationMs);
		} else if (outcome === "incomplete") incomplete += 1;
		else if (outcome === "failed") failed += 1;
		else if (outcome === "stopped") stopped += 1;
		else if (outcome === "not_started") notStarted += 1;
		else unknown += 1;
	}
	return { finished, incomplete, failed, stopped, notStarted, unknown, startedKnown: finished + incomplete + failed, spentKnown, spentTotal, spentMissing, durations };
}

/** A duration said briefly: 30 s, 4 min, 1.5 h. */
function shortDuration(ms: number): string {
	const minutes = ms / 60_000;
	if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
	if (minutes < 60) return `${Math.round(minutes)} min`;
	const hours = minutes / 60;
	return `${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))} h`;
}

const directOf = (record: PodaDelegationRecord): unknown => (record as { readonly direct?: unknown }).direct;

/** Edits of the orchestrator, with each undo taking one back and never below zero. Unknown actions teach nothing. */
function directChanges(records: readonly PodaDelegationRecord[]): number {
	let count = 0;
	const directs = records
		.filter((record) => record.kind === "direct")
		.map((record, index) => ({ at: Date.parse(record.at), index, action: directOf(record) }))
		.sort((a, b) => (Number.isFinite(a.at) ? a.at : 0) - (Number.isFinite(b.at) ? b.at : 0) || a.index - b.index);
	for (const { action } of directs) {
		if (action === "edit") count += 1;
		else if (action === "undo") count = Math.max(0, count - 1);
	}
	return count;
}

/** Files that the new `predict` and `hit` directives name, read defensively because their types may still be growing. */
function suggestedFiles(records: readonly PodaDelegationRecord[]): { readonly suggested: number; readonly used: number } {
	const key = (value: string): string => value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
	const suggested = new Set<string>();
	const hits = new Set<string>();
	for (const record of records) {
		if (record.kind !== "direct") continue;
		const action = directOf(record);
		if (action === "predict") {
			const predicted = (record as { readonly predicted?: unknown }).predicted;
			if (Array.isArray(predicted)) {
				for (const item of predicted) if (typeof item === "string" && item.trim()) suggested.add(key(item));
			}
		} else if (action === "hit") {
			const file = (record as { readonly file?: unknown }).file;
			if (typeof file === "string" && file.trim()) hits.add(key(file));
		}
	}
	return { suggested: suggested.size, used: [...hits].filter((file) => suggested.has(file)).length };
}

const namesOf = (names: readonly string[] | undefined): Set<string> => new Set((names ?? []).map((name) => name.toLowerCase()));

interface ServerTally {
	delivered: number;
	used: number;
	unknown: number;
}

function armarioTotals(records: readonly ArmarioRecord[]): { delivered: number; used: number; askedApart: number; servers: Map<string, ServerTally> } {
	let delivered = 0;
	let used = 0;
	let askedApart = 0;
	const servers = new Map<string, ServerTally>();
	for (const record of records) {
		const handed = namesOf(record.delivered);
		const called = namesOf(record.used);
		const unseen = namesOf(record.unknown);
		const asked = namesOf([...(record.asked ?? []), ...(record.requested ?? [])]);
		delivered += handed.size;
		for (const name of handed) {
			if (called.has(name)) used += 1;
			const tally = servers.get(name) ?? { delivered: 0, used: 0, unknown: 0 };
			tally.delivered += 1;
			if (called.has(name)) tally.used += 1;
			if (unseen.has(name)) tally.unknown += 1;
			servers.set(name, tally);
		}
		askedApart += asked.size;
	}
	return { delivered, used, askedApart, servers };
}

/** Wraps a labelled line by words so every line fits a 100-column terminal. */
function wrapped(prefix: string, body: string): string[] {
	const words = body.split(/\s+/).filter(Boolean);
	const indent = " ".repeat(prefix.length);
	const lines: string[] = [];
	let line = prefix;
	let has = false;
	for (const word of words) {
		if (!has) {
			line = prefix + word;
			has = true;
			continue;
		}
		const candidate = `${line} ${word}`;
		if (candidate.length > WIDTH) {
			lines.push(line);
			line = indent + word;
		} else {
			line = candidate;
		}
	}
	if (has) lines.push(line);
	return lines;
}

/** How well PODA worked in the last 7 days, compared with the 7 before, in a short Spanish view for /resultados. */
export function resultsSummary(history: readonly PodaDelegationRecord[], armario: readonly ArmarioRecord[], nowMs: number): string {
	const current = history.filter((record) => inCurrent(record, nowMs));
	const previous = history.filter((record) => inPrevious(record, nowMs));
	const cur = spanOf(current);
	const prev = spanOf(previous);

	// Eficiencia: only runs with known accounting count; unknown is never zero.
	const efficiency: string[] = [];
	if (cur.spentKnown >= MIN_CASES) {
		const rate = shortTokens(Math.round(cur.spentTotal / cur.spentKnown));
		const before = prev.spentKnown >= MIN_CASES ? shortTokens(Math.round(prev.spentTotal / prev.spentKnown)) : "pocos datos";
		efficiency.push(`${rate} tokens por trabajo terminado (${before})`);
	} else {
		efficiency.push("pocos datos");
	}
	if (cur.spentMissing > 0) efficiency.push(`${cur.spentMissing} ${cur.spentMissing === 1 ? "terminado" : "terminados"} sin gasto conocido`);
	if (cur.durations.length >= MIN_CASES) {
		const before = prev.durations.length >= MIN_CASES ? shortDuration(median(prev.durations)) : "pocos datos";
		efficiency.push(`mediana ${shortDuration(median(cur.durations))} (${before})`);
	} else {
		efficiency.push("mediana pocos datos");
	}
	const edits = directChanges(current);
	efficiency.push(`${edits} ${edits === 1 ? "cambio hecho" : "cambios hechos"} por el orquestador sin agente`);

	// Eficacia: finished over runs that started and whose end is known; the rest are said apart, never as failures.
	const efficacy: string[] = [];
	if (cur.startedKnown >= MIN_CASES) {
		const percent = Math.round((cur.finished / cur.startedKnown) * 100);
		const before = prev.startedKnown >= MIN_CASES ? `(${Math.round((prev.finished / prev.startedKnown) * 100)} %)` : "(pocos datos)";
		efficacy.push(`${percent} % terminó: ${cur.finished} de ${cur.startedKnown} ${before}`);
	} else {
		efficacy.push("pocos datos");
	}
	if (cur.incomplete > 0) efficacy.push(`${cur.incomplete} a medias`);
	if (cur.failed > 0) efficacy.push(`${cur.failed} ${cur.failed === 1 ? "falló" : "fallaron"}`);
	if (cur.stopped > 0) efficacy.push(`${cur.stopped} ${cur.stopped === 1 ? "se detuvo" : "se detuvieron"}`);
	if (cur.notStarted > 0) efficacy.push(`${cur.notStarted} ${cur.notStarted === 1 ? "no arrancó" : "no arrancaron"}`);
	if (cur.unknown > 0) efficacy.push(`${cur.unknown} sin saberse`);

	// Calidad: only audits that name the work reviewed count as reviewed jobs; problems without an owner or of the
	// orchestrator are counted as problems but do not invent a reviewed job.
	const audits = current.filter((record) => record.audited || record.attributed || record.unattributed || record.orchestrator);
	const windowDefects = defectsByRun(audits);
	const found = [...windowDefects.values()].reduce((sum, value) => sum + value, 0);
	const unattributed = audits.reduce((sum, record) => sum + (record.unattributed ?? 0), 0);
	const fromOrchestrator = audits.reduce((sum, record) => sum + (record.orchestrator ?? 0), 0);
	const problems = found + unattributed + fromOrchestrator;
	const verified = verifiedRuns(history);
	const reviewedIds = new Set<string>();
	for (const record of audits) {
		if (record.audited) reviewedIds.add(record.audited);
		for (const [runId, count] of Object.entries(record.attributed ?? {})) if (count > 0) reviewedIds.add(runId);
	}
	const reviewed = reviewedIds.size;
	let clean = 0;
	let withProblems = 0;
	for (const id of reviewedIds) {
		if ((windowDefects.get(id) ?? 0) > 0) withProblems += 1;
		else if (verified.has(id)) clean += 1;
	}
	const withoutVerdict = reviewed - clean - withProblems;
	const workedTurns = new Set(history.filter((record) => record.kind === "run" && record.parent && outcomeOf(record) !== "not_started").map((record) => record.parent!));
	const corrections = new Set(current.filter((record) => record.kind === "correction" && record.parent && workedTurns.has(record.parent)).map((record) => record.parent!)).size;
	const quality: string[] = [];
	if (reviewed < MIN_CASES) quality.push(`pocos datos: ${clean} de ${reviewed} ${reviewed === 1 ? "trabajo revisado" : "trabajos revisados"} sin problemas`);
	else quality.push(`${reviewed} trabajos revisados, ${clean} sin problemas`);
	if (withoutVerdict > 0) quality.push(`${withoutVerdict} sin veredicto`);
	quality.push(`${problems} ${problems === 1 ? "problema encontrado" : "problemas encontrados"}`);
	quality.push(`${corrections} ${corrections === 1 ? "corrección tuya" : "correcciones tuyas"}`);

	// Mochila: what was handed over by the armario and how much of it was really called.
	const currentArmario = armario.filter((record) => inCurrent(record, nowMs));
	const bag = armarioTotals(currentArmario);
	const mochila: string[] = [];
	if (bag.delivered === 0) mochila.push("no se entregaron herramientas");
	else {
		const percent = bag.delivered >= MIN_CASES ? ` (${Math.round((bag.used / bag.delivered) * 100)} %)` : " (pocos datos)";
		mochila.push(`de ${bag.delivered} ${bag.delivered === 1 ? "herramienta entregada" : "herramientas entregadas"} se ${bag.used === 1 ? "usó" : "usaron"} ${bag.used}${percent}`);
	}
	mochila.push(`${bag.askedApart} se ${bag.askedApart === 1 ? "pidió" : "pidieron"} aparte`);
	const predicted = suggestedFiles(current);
	if (predicted.suggested > 0) mochila.push(`de ${predicted.suggested} ${predicted.suggested === 1 ? "archivo" : "archivos"} que PODA sugirió se ${predicted.used === 1 ? "usó" : "usaron"} ${predicted.used}`);

	// Atención: at most two facts from the record worth acting on, never invented.
	const attention: string[] = [];
	const standings = agentStandings(history, nowMs);
	const notStartedNow = new Set(current.filter((record) => record.kind === "run" && outcomeOf(record) === "not_started").flatMap((record) => {
		const slot = ranSlotOf(record);
		return slot ? [slot] : [];
	}));
	const failing = [...standings.values()]
		.filter((standing) => standing.notStartedInRow >= MIN_START_FAILURES_TO_SAY && notStartedNow.has(standing.slot))
		.sort((a, b) => b.notStartedInRow - a.notStartedInRow || a.slot.localeCompare(b.slot));
	if (failing[0]) attention.push(`Atención: ${failing[0].slot} no arrancó las últimas ${failing[0].notStartedInRow} veces.`);
	const unused = [...bag.servers.entries()]
		.filter(([, tally]) => tally.delivered >= UNUSED_SERVER_TIMES && tally.used === 0 && tally.unknown === 0)
		.sort((a, b) => b[1].delivered - a[1].delivered || a[0].localeCompare(b[0]));
	if (unused[0] && attention.length < 2) attention.push(`Atención: ${unused[0][0]} se entregó ${unused[0][1].delivered} veces y nunca se usó.`);

	return [
		`RESULTADOS · últimos ${WINDOW_DAYS} días (entre paréntesis, los ${WINDOW_DAYS} anteriores)`,
		...wrapped("Eficiencia  ", efficiency.join(" · ")),
		...wrapped("Eficacia    ", efficacy.join(" · ")),
		...wrapped("Calidad     ", quality.join(" · ")),
		...wrapped("Mochila     ", mochila.join(" · ")),
		...attention.flatMap((line) => wrapped("", line)),
	].join("\n");
}
