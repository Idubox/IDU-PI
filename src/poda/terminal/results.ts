/**
 * How well PODA works lately: what it spent and took, how many jobs ended, what audits and the user found wrong, and how
 * much of what it handed over was used. Pure view over the record: nothing here changes anything.
 */
import type { ArmarioRecord } from "./armario.js";
import { costParts, once, sharedPriceBook, turnAccount, type PriceBook } from "./costs.js";
import { outcomeOf, type PodaDelegationRecord } from "./delegations.js";
import { agentStandings, DAY_MS, defectsByRun, measureVersion, median, MIN_START_FAILURES_TO_SAY, ranSlotOf, shortTokens, spentBy, verifiedRuns } from "./learning.js";
import { accountInput, accountWork } from "./token-accounting.js";
import { workSplit } from "./turn-usage.js";

export { turnTotals } from "./turn-usage.js";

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
	/** Finished, with a spend measured by another version of the accounting. */
	readonly spentOtherwise: number;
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

/** Accounting version and CLI of a run: each CLI counts its own way, so neither is averaged with another. */
const measureKey = (record: Pick<PodaDelegationRecord, "accounting" | "harness">): string => `${measureVersion(record)}:${record.harness ?? ""}`;

/** How the last finished job of these was measured: what was measured another way is not averaged with it. */
function lastMeasure(records: readonly PodaDelegationRecord[]): string | null {
	for (let index = records.length - 1; index >= 0; index--) {
		const record = records[index]!;
		if (record.kind === "run" && outcomeOf(record) === "finished" && spentBy(record) !== null) return measureKey(record);
	}
	return null;
}

function spanOf(records: readonly PodaDelegationRecord[], measure: string | null): Span {
	let spentOtherwise = 0;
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
			else if (measureKey(record) !== measure) spentOtherwise += 1;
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
	return { finished, incomplete, failed, stopped, notStarted, unknown, startedKnown: finished + incomplete + failed, spentKnown, spentTotal, spentMissing, spentOtherwise, durations };
}

/** A duration said briefly: 30 s, 4 min, 1.5 h. */
export function shortDuration(ms: number): string {
	const minutes = ms / 60_000;
	if (minutes < 1) return `${Math.max(0, Math.round(ms / 1000))} s`;
	if (minutes < 60) return `${Math.round(minutes)} min`;
	const hours = minutes / 60;
	return `${hours >= 10 ? Math.round(hours) : Number(hours.toFixed(1))} h`;
}

/** Token count in Spanish: 38k, 2,1M. */
export function shortTurnTokens(value: number): string {
	if (Math.round(value / 1_000) >= 1_000) return `${(value / 1_000_000).toFixed(1).replace(".", ",").replace(/,0$/, "")}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(Math.round(value));
}

/** With the same marks as the table of costs: `≥` when something is missing, `~` when part is an estimate. */
const usdEs = (value: number, mark: string): string => `${mark}$${value.toFixed(2).replace(".", ",")}`;

interface TurnView {
	readonly work: number | null;
	readonly cache: number | null;
	readonly start: number | null;
	readonly waitShare: number | null;
	/** Orchestrator's own waiting time for agents, when the turn measured it. */
	readonly waitMs: number | null;
	readonly cost: number | null;
}

function sumTurnValues(values: readonly (number | null)[]): number | null {
	const known = values.filter((value): value is number => value !== null && Number.isFinite(value));
	return known.length === 0 ? null : known.reduce((sum, value) => sum + value, 0);
}

/** Each turn once, with the cost that the table of costs gives it: what its CLI says of a whole session is not of the turn. */
function turnViewsOf(turns: readonly PodaDelegationRecord[], history: readonly PodaDelegationRecord[], book: PriceBook): { readonly views: readonly TurnView[]; readonly mark: string } {
	const parts = costParts(turns, history, book);
	const costs = new Map<PodaDelegationRecord, number | null>();
	for (const { record, cost } of parts) costs.set(record, cost.usd === null ? (costs.get(record) ?? null) : (costs.get(record) ?? 0) + cost.usd);
	const priced = parts.filter(({ record }) => costs.get(record) !== null);
	const mark = priced.some(({ cost }) => cost.atLeast || cost.usd === null) ? "≥" : priced.some(({ cost }) => cost.kind === "estimated") ? "~" : "";
	return { views: turns.flatMap((record) => turnViewOf(record, costs.get(record) ?? null) ?? []), mark };
}

function turnViewOf(record: PodaDelegationRecord, cost: number | null): TurnView | null {
	if (record.kind !== "turn" || !record.turn?.usage) return null;
	const usage = record.turn.usage;
	// Waiting is only known of the main agent, so it is compared with the input of that one alone.
	const account = usage.account;
	const all = turnAccount(record.turn);
	const work = all ? accountWork(all) : null;
	const cache = all ? all.cacheRead : null;
	const start = usage.start?.total ?? null;
	let waitShare: number | null = null;
	if (account && usage.waiting) {
		const input = accountInput(account);
		const waited = sumTurnValues([usage.waiting.newInput, usage.waiting.cacheRead, usage.waiting.cacheWrite]);
		if (input !== null && waited !== null && input > 0) waitShare = waited / input;
	}
	const waitMs = typeof usage.times?.waitingMs === "number" && Number.isFinite(usage.times.waitingMs) && usage.times.waitingMs >= 0 ? usage.times.waitingMs : null;
	return { work, cache, start, waitShare, waitMs, cost };
}

function turnAverage(views: readonly TurnView[], key: keyof TurnView): number | null {
	const values = views.map((view) => view[key]).filter((value): value is number => value !== null && Number.isFinite(value));
	return values.length >= MIN_CASES ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

/** How many turns an average has, only when it is not all of them. */
function inTurns(views: readonly TurnView[], key: keyof TurnView, turns: number): string {
	const known = views.filter((view) => view[key] !== null && Number.isFinite(view[key])).length;
	return known === turns ? "" : ` en ${known} de ${turns}`;
}

const directOf = (record: PodaDelegationRecord): unknown => (record as { readonly direct?: unknown }).direct;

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
export function wrapped(prefix: string, body: string): string[] {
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
export function resultsSummary(history: readonly PodaDelegationRecord[], armario: readonly ArmarioRecord[], nowMs: number, book: PriceBook = sharedPriceBook()): string {
	const current = history.filter((record) => inCurrent(record, nowMs));
	const previous = history.filter((record) => inPrevious(record, nowMs));
	const measure = lastMeasure(current);
	const cur = spanOf(current, measure);
	const prev = spanOf(previous, measure);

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
	if (cur.spentOtherwise > 0) efficiency.push(`${cur.spentOtherwise} con otra contabilidad, fuera del promedio`);
	if (cur.durations.length >= MIN_CASES) {
		const before = prev.durations.length >= MIN_CASES ? shortDuration(median(prev.durations)) : "pocos datos";
		efficiency.push(`mediana ${shortDuration(median(cur.durations))} (${before})`);
	} else {
		efficiency.push("mediana pocos datos");
	}

	// Orquestador: only when there is data from turn records; each figure needs three cases and the previous week in brackets.
	const turnsOf = (records: readonly PodaDelegationRecord[]): PodaDelegationRecord[] => once(records).filter((record) => record.kind === "turn" && record.turn !== undefined);
	const currentTurns = turnsOf(current);
	const { views: currentViews, mark } = turnViewsOf(currentTurns, history, book);
	const measuredTurns = currentViews.filter((view) => view.work !== null || view.cache !== null || view.start !== null || view.waitShare !== null || view.waitMs !== null || view.cost !== null);
	const orchestrator: string[] = [];
	if (measuredTurns.length > 0) {
		const { views: previousViews, mark: prevMark } = turnViewsOf(turnsOf(previous), history, book);
		const work = turnAverage(measuredTurns, "work");
		const cache = turnAverage(measuredTurns, "cache");
		const start = turnAverage(measuredTurns, "start");
		const wait = turnAverage(measuredTurns, "waitShare");
		const waitMs = turnAverage(measuredTurns, "waitMs");
		const cost = turnAverage(measuredTurns, "cost");
		const prevWork = turnAverage(previousViews, "work");
		const prevCache = turnAverage(previousViews, "cache");
		const prevStart = turnAverage(previousViews, "start");
		const prevWait = turnAverage(previousViews, "waitShare");
		const prevWaitMs = turnAverage(previousViews, "waitMs");
		const prevCost = turnAverage(previousViews, "cost");
		const count = currentTurns.length;
		const of = (key: keyof TurnView): string => inTurns(measuredTurns, key, count);
		const parts: string[] = [`${count} ${count === 1 ? "turno" : "turnos"}`];
		if (work !== null && cache !== null) {
			const before = prevWork !== null && prevCache !== null ? `${shortTurnTokens(Math.round(prevWork))} tokens y ${shortTurnTokens(Math.round(prevCache))} de caché` : "pocos datos";
			parts.push(`${shortTurnTokens(Math.round(work))} tokens de trabajo y ${shortTurnTokens(Math.round(cache))} de caché por turno${of("work")} (${before})`);
		} else {
			parts.push("pocos datos");
		}
		if (start !== null) parts.push(`arranca con ${shortTurnTokens(Math.round(start))}${of("start")} (${prevStart !== null ? shortTurnTokens(Math.round(prevStart)) : "pocos datos"})`);
		else parts.push("arranca con pocos datos");
		if (wait !== null) parts.push(`esperar costó ${Math.round(wait * 100)} % de su entrada${of("waitShare")} (${prevWait !== null ? `${Math.round(prevWait * 100)} %` : "pocos datos"})`);
		else parts.push("esperar: pocos datos");
		if (waitMs !== null) parts.push(`esperó ${shortDuration(Math.round(waitMs))} por turno${of("waitMs")} (${prevWaitMs !== null ? shortDuration(Math.round(prevWaitMs)) : "pocos datos"})`);
		if (cost !== null) parts.push(`${usdEs(cost, mark)} API por turno${of("cost")} (${prevCost !== null ? usdEs(prevCost, prevMark) : "pocos datos"})`);
		else parts.push("costo API: pocos datos");
		orchestrator.push(...wrapped("Orquestador ", parts.join(" · ")));
	}

	// Reparto: who did the work of the last 7 days. Looks come from the turn records' own calls.
	const calls: Record<string, number> = {};
	for (const record of current) {
		if (record.kind !== "turn" || !record.turn?.usage?.calls) continue;
		for (const [key, count] of Object.entries(record.turn.usage.calls)) {
			if (typeof count === "number" && Number.isFinite(count)) calls[key] = (calls[key] ?? 0) + count;
		}
	}
	const split = workSplit(current, null, calls);
	const reparto: string[] = [];
	const splitTotal = split.direct + split.avoidedByMemory + split.avoidedByRepeat + split.recallNotEnough + split.delegated + split.notStarted;
	if (splitTotal === 0) {
		reparto.push("pocos datos");
	} else {
		reparto.push(split.looks > 0 ? `${split.direct} ${split.direct === 1 ? "directo" : "directos"} (${split.looks} ${split.looks === 1 ? "mirada" : "miradas"})` : `${split.direct} ${split.direct === 1 ? "directo" : "directos"}`);
		reparto.push(`${split.avoidedByMemory} ${split.avoidedByMemory === 1 ? "evitado por memoria" : "evitados por memoria"}`);
		reparto.push(`${split.avoidedByRepeat} ${split.avoidedByRepeat === 1 ? "evitado por repetición" : "evitados por repetición"}`);
		if (split.recallNotEnough > 0) reparto.push(`${split.recallNotEnough} ${split.recallNotEnough === 1 ? "recuerdo no bastó" : "recuerdos no bastaron"}`);
		reparto.push(`${split.delegated} ${split.delegated === 1 ? "delegado" : "delegados"}`);
		reparto.push(`${split.notStarted} ${split.notStarted === 1 ? "no arrancó" : "no arrancaron"}`);
	}
	const repartoLine = wrapped("Reparto     ", reparto.join(" · "));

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
		...orchestrator,
		...repartoLine,
		...wrapped("Eficacia    ", efficacy.join(" · ")),
		...wrapped("Calidad     ", quality.join(" · ")),
		...wrapped("Mochila     ", mochila.join(" · ")),
		...attention.flatMap((line) => wrapped("", line)),
	].join("\n");
}
