/**
 * What PODA learns from its record of delegations: how much each kind of run usually spends, which runs spent far more,
 * how each agent has done lately, and what auditors found in the work of others. Pure views over the record: nothing here
 * starts, moves or allows anything. The orchestrator is told, and decides.
 */
import type { PodaDelegationLabel, PodaDelegationRecord } from "./delegations.js";

export { readPodaDelegations } from "./delegations.js";

/** A run that spent this many times what its kind usually spends is pinched. */
export const OVERCONSUMED_RATIO = 3;
/** Below this, a run spent too little to be worth a word, whatever its ratio. */
const OVERCONSUMED_FLOOR_TOKENS = 50_000;
/** Runs of a kind needed before what is usual means anything. */
const MIN_SAMPLES = 5;
/** The last runs of a kind that say what is usual now: models and prompts change. */
const USUAL_WINDOW = 60;
/** How far back "lately" goes. */
export const LATELY_DAYS = 30;
/** Evidence older than this weighs half. */
const HALF_LIFE_DAYS = 15;
/** An audit is about the last work done in the same screen within this time. */
const AUDIT_LINK_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The role of a slot: `work-1` is `work`. */
export function roleOf(slot: string): string {
	return slot.replace(/-\d+$/, "").toLowerCase();
}

/** Tokens a run read and wrote, or null when its CLI did not say. */
export function spentBy(record: Pick<PodaDelegationRecord, "tokens">): number | null {
	const tokens = record.tokens;
	if (!tokens || (tokens.input === null && tokens.output === null)) return null;
	return (tokens.input ?? 0) + (tokens.output ?? 0);
}

function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const ranSlotOf = (record: PodaDelegationRecord): string | null => record.ranSlot ?? record.slot;

/**
 * What a run of this role on this CLI usually spends, from the last runs that went well; null while there are too few. Each
 * CLI counts tokens its own way, so runs are only compared with runs of the same CLI.
 */
export function usualSpend(history: readonly PodaDelegationRecord[], role: string, harness: string): number | null {
	const samples: number[] = [];
	for (let index = history.length - 1; index >= 0 && samples.length < USUAL_WINDOW; index--) {
		const record = history[index]!;
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || record.ok !== true || !slot || roleOf(slot) !== role || record.harness !== harness) continue;
		const spent = spentBy(record);
		if (spent !== null && spent > 0) samples.push(spent);
	}
	return samples.length >= MIN_SAMPLES ? median(samples) : null;
}

/** How many times what is usual a run spent, when that is enough to say so; else null. */
export function overconsumption(spent: number | null, usual: number | null): number | null {
	if (spent === null || usual === null || usual <= 0 || spent < OVERCONSUMED_FLOOR_TOKENS) return null;
	const ratio = spent / usual;
	return ratio >= OVERCONSUMED_RATIO ? ratio : null;
}

const SEVERITY = /^(critical|high|medium|cr[ií]tic[oa]s?|alt[oa]s?|medi[oa]s?|graves?)\b\s*(?:\*\*)?\s*(?:([:—–|]|-(?=\s))|$)\s*(.*)$/iu;
/** What comes before the severity on a line: quotes, headings, bullets, emoji, a list number. Not a bare count: "0 high" says none. */
const LEAD = /^(?:[\s>#|*•·\-–—_`[\]()\uFE0F]|\p{Extended_Pictographic}|\d+[.)](?=\s))*/u;
const NOTHING = /^(?:\*\*)?\s*(?:none|n\/a|0|nothing|ninguno|ninguna|nada|-)?\s*(?:\*\*)?\s*\.?$/i;

/**
 * The problems an auditor reported, counted from lines that start with their severity followed by what it is: "- **High —
 * …", "1. Critical: …", "| MEDIUM | …", "[P1] High: …", "**Severity: High**". Low ones and nits do not count, and neither do
 * "High: none", a heading such as "## Critical (0)" or "Medium confidence".
 */
export function countDefects(text: string): number {
	let count = 0;
	for (const line of text.split(/\r?\n/)) {
		let start = line.replace(LEAD, "").replace(/^\[?p\d\]?\s*/i, "");
		const labelled = /^severity\s*[:=]?\s*/i.test(start);
		start = start.replace(/^severity\s*[:=]?\s*/i, "");
		const match = SEVERITY.exec(start);
		if (!match) continue;
		const separator = match[2];
		const rest = match[3] ?? "";
		// A bare word is a heading, unless it was given as the severity of the line.
		if (!separator && !labelled) continue;
		if (separator && NOTHING.test(rest)) continue;
		// "| Critical | 2 |": a row of a table of counts, whose problems are on their own lines.
		if (separator === "|" && /^\d+\s*\|?\s*$/.test(rest)) continue;
		count += 1;
	}
	return count;
}

/** The screen of a delegation: its parent without the turn. */
export function screenOf(parent: string | null | undefined): string | null {
	if (!parent) return null;
	const cut = parent.lastIndexOf(":");
	return cut > 0 ? parent.slice(0, cut) : null;
}

/**
 * The work an audit started now is about, when that is clear: the run of an agent that could write, in this screen, that
 * ended before the audit started, lately, and since the last audit here. The request may name it, by its run or its slot;
 * otherwise it must be the only one. Two candidates and no name: nobody is blamed.
 */
export function auditedRun(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, need = ""): PodaDelegationRecord | null {
	const screen = screenOf(parent);
	if (!screen) return null;
	const candidates: PodaDelegationRecord[] = [];
	for (let index = history.length - 1; index >= 0; index--) {
		const record = history[index]!;
		if (screenOf(record.parent) !== screen) continue;
		const at = Date.parse(record.at);
		// Work that ended after the audit started was not what it was asked to review.
		if (at > startedMs) continue;
		if (startedMs - at > AUDIT_LINK_MS) break;
		// What an earlier audit here reviewed was already judged.
		if (record.kind === "run" && record.audited) break;
		if (record.kind === "run" && record.wrote === true && record.ok === true && record.runId) candidates.push(record);
	}
	const lower = need.toLowerCase();
	const names = (record: PodaDelegationRecord): boolean => {
		const slot = (record.ranSlot ?? record.slot ?? "").toLowerCase();
		return lower.includes(record.runId!.toLowerCase()) || (slot !== "" && new RegExp(`(^|[^a-z0-9-])${slot.replace(/[^a-z0-9-]/g, "")}($|[^a-z0-9-])`).test(lower));
	};
	const named = candidates.filter(names);
	if (named.length === 1) return named[0]!;
	// The request names a run or an agent that is not among them: whatever it reviewed, it was not this work.
	if (named.length === 0 && /\bidu-\d{8,}|\b[a-z]+-\d+\b/i.test(need)) return null;
	return candidates.length === 1 ? candidates[0]! : null;
}

/**
 * The run a correction of the user blames, when that is clear: the only agent of the corrected turn that could write, or,
 * when none could, the only agent of the turn. Several and none named: nobody is blamed.
 */
export function correctedRun(history: readonly PodaDelegationRecord[], parent: string | null | undefined): PodaDelegationRecord | null {
	if (!parent) return null;
	// Every run of the turn, also one that failed before it got an id: it was still one of the agents that worked.
	return blamedIn(history.filter((record) => record.kind === "run" && record.parent === parent));
}

function blamedIn(runs: readonly PodaDelegationRecord[]): PodaDelegationRecord | null {
	const writers = runs.filter((record) => record.wrote === true);
	if (writers.length === 1) return writers[0]!;
	return writers.length === 0 && runs.length === 1 ? runs[0]! : null;
}

/** The runs the user corrected, as records of this history. A turn corrected twice still counts once. */
export function correctedRuns(history: readonly PodaDelegationRecord[]): Set<PodaDelegationRecord> {
	const turns = new Set(history.filter((record) => record.kind === "correction" && record.parent).map((record) => record.parent!));
	const runs = new Map<string, PodaDelegationRecord[]>();
	for (const record of history) {
		if (record.kind !== "run" || !record.parent || !turns.has(record.parent)) continue;
		runs.set(record.parent, [...(runs.get(record.parent) ?? []), record]);
	}
	const blamed = new Set<PodaDelegationRecord>();
	for (const turn of runs.values()) {
		const run = blamedIn(turn);
		if (run) blamed.add(run);
	}
	return blamed;
}

/** Problems auditors found in each run, by its id: several audits of the same work count the most any one found. */
function defectsByRun(history: readonly PodaDelegationRecord[]): Map<string, number> {
	const found = new Map<string, number>();
	for (const record of history) {
		if (record.audited && (record.defects ?? 0) > 0) found.set(record.audited, Math.max(found.get(record.audited) ?? 0, record.defects ?? 0));
	}
	return found;
}

export interface PodaAgentStanding {
	readonly slot: string;
	/** Runs lately, and those that went well: answered, within what is usual, nothing found by an auditor and not corrected by the user. */
	readonly runs: number;
	readonly good: number;
	/** The chance the next one goes well, recent runs weighing more. */
	readonly chance: number;
	readonly usualTokens: number | null;
	readonly overconsumed: number;
	readonly defects: number;
	/** Runs of it the user said were wrong. */
	readonly corrected: number;
}

/** How each agent did lately, by the slot that really ran. */
export function agentStandings(history: readonly PodaDelegationRecord[], nowMs: number): Map<string, PodaAgentStanding> {
	const defects = defectsByRun(history);
	const corrected = correctedRuns(history);
	const tally = new Map<string, { runs: number; good: number; a: number; b: number; spent: number[]; overconsumed: number; defects: number; corrected: number }>();
	for (const record of history) {
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || !slot) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		const found = record.runId ? (defects.get(record.runId) ?? 0) : 0;
		const pinched = record.labels.includes("overconsumed");
		const wrong = corrected.has(record);
		const good = record.ok === true && !pinched && found === 0 && !wrong;
		const weight = 0.5 ** (age / HALF_LIFE_DAYS);
		const entry = tally.get(slot) ?? { runs: 0, good: 0, a: 1, b: 1, spent: [], overconsumed: 0, defects: 0, corrected: 0 };
		entry.runs += 1;
		if (good) entry.good += 1;
		if (good) entry.a += weight;
		else entry.b += weight;
		if (pinched) entry.overconsumed += 1;
		entry.defects += found;
		if (wrong) entry.corrected += 1;
		const spent = spentBy(record);
		if (record.ok === true && spent !== null && spent > 0) entry.spent.push(spent);
		tally.set(slot, entry);
	}
	const standings = new Map<string, PodaAgentStanding>();
	for (const [slot, entry] of tally) {
		standings.set(slot, {
			slot,
			runs: entry.runs,
			good: entry.good,
			chance: entry.a / (entry.a + entry.b),
			usualTokens: entry.spent.length >= 3 ? median(entry.spent) : null,
			overconsumed: entry.overconsumed,
			defects: entry.defects,
			corrected: entry.corrected,
		});
	}
	return standings;
}

/** Tokens said briefly: 85k, 1.2M. */
export function shortTokens(value: number): string {
	if (Math.round(value / 1_000) >= 1_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(Math.round(value));
}

/** Runs an agent needs lately before what it did is said. */
const MIN_RUNS_TO_SAY = 3;

/** What PODA learned of one agent, for the listing, or "" when it knows too little. */
export function standingNote(standing: PodaAgentStanding | undefined): string {
	if (!standing || standing.runs < MIN_RUNS_TO_SAY) return "";
	const usual = standing.usualTokens !== null ? `, usually ${shortTokens(standing.usualTokens)} tokens` : "";
	return ` · lately ${standing.good} of ${standing.runs} went well${usual}`;
}

/**
 * For each role with two or more agents known well enough, the one that has gone best lately, when it is clearly better.
 * Said, never applied: the orchestrator chooses, and idu-pi still checks quota and data.
 */
export function bestByRole(slots: readonly string[], standings: ReadonlyMap<string, PodaAgentStanding>): string[] {
	const byRole = new Map<string, PodaAgentStanding[]>();
	for (const slot of slots) {
		const standing = standings.get(slot);
		if (!standing || standing.runs < MIN_RUNS_TO_SAY) continue;
		byRole.set(roleOf(slot), [...(byRole.get(roleOf(slot)) ?? []), standing]);
	}
	const lines: string[] = [];
	for (const [role, known] of [...byRole].sort(([a], [b]) => a.localeCompare(b))) {
		if (known.length < 2) continue;
		const sorted = [...known].sort((a, b) => b.chance - a.chance);
		const [best, next] = sorted;
		if (best!.chance - next!.chance < 0.15) continue;
		lines.push(`${role}: ${best!.slot} has gone best lately (${best!.good} of ${best!.runs} went well).`);
	}
	return lines;
}

/** What PODA learned lately, as /aprendizaje says it. */
export function learningSummary(history: readonly PodaDelegationRecord[], nowMs: number): string {
	const lately = history.filter((record) => {
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= LATELY_DAYS * DAY_MS;
	});
	if (lately.length === 0) return "PODA todavía no aprendió nada: no hay delegaciones de los últimos 30 días.";
	const runs = lately.filter((record) => record.kind === "run");
	const held = lately.filter((record) => record.kind === "held");
	const count = (label: PodaDelegationLabel): number => lately.filter((record) => record.labels.includes(label)).length;
	const repeats = held.filter((record) => record.labels.includes("repeat")).length;
	const recalls = held.filter((record) => record.labels.includes("recall")).length;
	const audits = lately.filter((record) => record.audited);
	// Several audits of the same work count the most any one of them found, as for each agent.
	const found = [...defectsByRun(audits).values()].reduce((sum, value) => sum + value, 0);
	// Only turns where agents worked: a correction of an answer the orchestrator gave alone says nothing of them.
	const worked = new Set(history.filter((record) => record.kind === "run" && record.parent).map((record) => record.parent!));
	const corrections = new Set(lately.filter((record) => record.kind === "correction" && record.parent && worked.has(record.parent)).map((record) => record.parent!));
	// Blamed from the whole record: the run of a turn corrected lately may be older than the window, and is still that run.
	const blamed = [...corrections].filter((turn) => correctedRun(history, turn)).length;
	const lines = [
		`Lo que PODA aprendió en los últimos ${LATELY_DAYS} días:`,
		`· ${runs.length} delegaciones trabajaron; ${held.length} las respondió PODA sin agente (${repeats} repetidas en el mismo turno, ${recalls} con su memoria).`,
		`· ${count("rerouted")} pasaron a otro agente porque el elegido no tenía cuota o estaba bloqueado.`,
		`· ${count("changes_while_write_off")} pedían cambios con la escritura apagada.`,
		`· ${count("overconsumed")} gastaron ${OVERCONSUMED_RATIO} veces o más de lo usual en su rol (pellizco).`,
		`· ${audits.length} auditorías revisaron trabajo de agentes y encontraron ${found} problemas.`,
		`· ${corrections.size} veces dijiste que el resultado de un turno estaba mal; ${blamed} se pudieron atribuir a un agente.`,
	];
	const known = agentStandings(history, nowMs);
	const standings = [...known.values()].sort((a, b) => b.runs - a.runs);
	if (standings.length) {
		lines.push("", "Por agente (ejecuciones, bien, gasto usual, pellizcos, problemas que encontraron los auditores, correcciones tuyas):");
		for (const standing of standings) {
			lines.push(
				`${standing.slot.padEnd(11)} ${String(standing.runs).padStart(3)} · ${standing.good} bien · ${standing.usualTokens !== null ? `${shortTokens(standing.usualTokens)} tokens` : "gasto sin datos"} · ${standing.overconsumed} pellizcos · ${standing.defects} problemas · ${standing.corrected} correcciones`,
			);
		}
	}
	const best = bestByRole(
		standings.map((standing) => standing.slot),
		known,
	);
	if (best.length) lines.push("", "Lo que el orquestador ve al elegir:", ...best.map((line) => `· ${line}`));
	lines.push("", "Nada de esto cambia a quién se envía ni qué se permite: el orquestador lo ve y decide.");
	return lines.join("\n");
}
