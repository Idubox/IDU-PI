/**
 * What PODA learns from its record of delegations: how much each kind of run usually spends, which runs spent far more,
 * how each agent has done lately, and what auditors found in the work of others. Pure views over the record: nothing here
 * starts, moves or allows anything. The orchestrator is told, and decides.
 */
import type { ArmarioRecord } from "./armario.js";
import { outcomeOf, type PodaAuditSeverity, type PodaAuditVerdict, type PodaDelegationLabel, type PodaDelegationRecord, type PodaRunOutcome, type PodaShadowChoice } from "./delegations.js";
import { accountWork } from "./token-accounting.js";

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
export const AUDIT_LINK_MS = 6 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The role of a slot: `work-1` is `work`. */
export function roleOf(slot: string): string {
	return slot.replace(/-\d+$/, "").toLowerCase();
}

/** Tokens of work a run did (new input, cache written, output with reasoning), or null when its CLI did not say. */
export function spentBy(record: Pick<PodaDelegationRecord, "tokens" | "accounting">): number | null {
	if (record.accounting) return accountWork(record.accounting);
	const tokens = record.tokens;
	if (!tokens || (tokens.input === null && tokens.output === null)) return null;
	return (tokens.input ?? 0) + (tokens.output ?? 0);
}

/** How its numbers were measured: 0 for old records, the accounting version for new ones. */
export const measureVersion = (record: Pick<PodaDelegationRecord, "accounting">): number => record.accounting?.version ?? 0;

export function median(values: readonly number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** The value that a part of the others does not pass: 0.25 is the first quarter. */
export function quantile(values: readonly number[], part: number): number {
	const sorted = [...values].sort((a, b) => a - b);
	const at = (sorted.length - 1) * part;
	const below = Math.floor(at);
	return sorted[below]! + (sorted[Math.min(below + 1, sorted.length - 1)]! - sorted[below]!) * (at - below);
}

export const ranSlotOf = (record: PodaDelegationRecord): string | null => record.ranSlot ?? record.slot;

/** The CLI and model that did a run: another one in the same slot is another agent. */
export const profileOf = (record: PodaDelegationRecord): string => `${record.harness ?? ""}:${record.model ?? ""}`;
/** What a run with an earlier CLI or model of its slot says of the one there now, for the shadow choice. */
const OTHER_PROFILE_WEIGHT = 0.25;

/**
 * What a run of this role on this CLI usually spends, from the last runs that went well; null while there are too few. Each
 * CLI counts tokens its own way, so runs are only compared with runs of the same CLI.
 */
export function usualSpend(history: readonly PodaDelegationRecord[], role: string, harness: string, version?: number): number | null {
	const samples: number[] = [];
	let target = version;
	for (let index = history.length - 1; index >= 0 && samples.length < USUAL_WINDOW; index--) {
		const record = history[index]!;
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || outcomeOf(record) !== "finished" || !slot || roleOf(slot) !== role || record.harness !== harness) continue;
		const spent = spentBy(record);
		if (spent === null || spent <= 0) continue;
		// Old records and new ones measure differently: each run is only compared with its own measure version.
		const measured = measureVersion(record);
		if (target === undefined) target = measured;
		if (measured !== target) continue;
		samples.push(spent);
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

/** File references cited by a line: a path with an extension and, optionally, a line or range. */
const CITED_FILE = /[A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+(?:-\d+)?)?/g;
const pathKey = (value: string): string => value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();

function citedFiles(line: string): string[] {
	const found = new Set<string>();
	for (const match of line.matchAll(CITED_FILE)) {
		const path = match[0].replace(/:\d+(?:-\d+)?$/, "");
		if (path) found.add(pathKey(path));
	}
	return [...found];
}

interface DefectEntry {
	/** Normalized files the line cites. */
	readonly files: readonly string[];
	readonly severity: keyof PodaAuditSeverity;
}

function defectEntries(text: string): DefectEntry[] {
	const found: DefectEntry[] = [];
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
		const word = match[1]!.toLowerCase();
		found.push({ files: citedFiles(line), severity: /^cr/.test(word) ? "critical" : /^med/.test(word) ? "medium" : "high" });
	}
	return found;
}

/** Files kept of an audit: enough to see later whether they changed. */
const MAX_CITED = 20;

/** How serious the problems of an audit are and the files they cite, for the record. */
export function defectsSeen(text: string): { readonly severity: PodaAuditSeverity; readonly cited: readonly string[] } {
	const severity = { critical: 0, high: 0, medium: 0 };
	const cited = new Set<string>();
	for (const entry of defectEntries(text)) {
		severity[entry.severity] += 1;
		for (const file of entry.files) if (cited.size < MAX_CITED) cited.add(file);
	}
	return { severity, cited: [...cited] };
}

/**
 * The problems an auditor reported, counted from lines that start with their severity followed by what it is: "- **High —
 * …", "1. Critical: …", "| MEDIUM | …", "[P1] High: …", "**Severity: High**". Low ones and nits do not count, and neither do
 * "High: none", a heading such as "## Critical (0)" or "Medium confidence".
 */
export function countDefects(text: string): number {
	return defectEntries(text).length;
}

/** A line that says outright that nothing was found: "No serious problems found.", "Sin hallazgos", "Verdict: no issues". */
const CLEAN = new RegExp(
	"^(?:(?:verdict|result|conclusion|veredicto|resultado|conclusión)\\W+)?(?:" +
		"(?:i |we )?(?:found )?(?:no|zero|0) (?:(?:new|remaining|further|other|serious|significant|critical|high|medium|blocking|actionable|or|and)[ ,/-]+)*(?:problems?|issues?|defects?|findings?|bugs?)(?: (?:were )?(?:found|identified|detected|remain))?" +
		"|(?:sin|no (?:hay|encontré|encontramos|detecté|se encontraron|se detectaron)|ningún) (?:nuevos? )?(?:problemas?|defectos?|hallazgos?)(?: (?:nuevos?|graves?|pendientes?|encontrados?))*" +
		")\\s*(?:\\*\\*)?(?:[.,;:!)]|$)",
	"iu",
);
/** Something that the auditor says it did not look at: then nothing found is not evidence. */
const UNSEEN = /\b(?:could(?: not|n['’]t)|can(?:not|['’]t)|unable to|did(?: not|n['’]t) (?:review|check|verify|read|run)|not (?:reviewed|checked|verified)|no (?:pude|pudimos|se pudo|revisé|verifiqué|comprobé)|sin (?:acceso|revisar|verificar|comprobar))(?![\p{L}])/iu;

/** Whether an audit is evidence that the work is right: no problem reported, said so in words, and nothing left unseen. */
export function saysClean(text: string): boolean {
	return countDefects(text) === 0 && !UNSEEN.test(text) && text.split(/\r?\n/).some((line) => CLEAN.test(line.replace(LEAD, "")));
}

/** An audit that says it could not be done, at the start of a line: a review may also speak of blocked audits. */
const BLOCKED = /^(?:(?:verdict|veredicto)\W+)?(?:the |la )?(?:auditoría|auditoria|revisión|audit|review)(?:\s+(?:está|queda|is|was))?\s+(?:bloqueada|blocked)(?!\p{L})/iu;
const NO_EVIDENCE = /evidencia suficiente para (?:emitir|dar|concluir)|(?:insufficient|not enough) evidence (?:to|for a) (?:verdict|give|reach|issue|conclude)/iu;
const saysBlocked = (text: string): boolean => NO_EVIDENCE.test(text) || text.split(/\r?\n/).some((line) => BLOCKED.test(line.replace(LEAD, "")));

/** Verdicts that say nothing of whether the work is right. */
const UNPROVEN: ReadonlySet<PodaAuditVerdict> = new Set<PodaAuditVerdict>(["partial", "inconclusive", "blocked"]);

/**
 * What came of an audit, for the record. `coverage` is how much of the changes PODA gave it, or null when it was not about
 * changes: of those only a block is said, because nothing else can be told. Only `clean` may verify work.
 */
export function auditVerdict(text: string, finished: boolean, coverage: "full" | "partial" | "none" | null): PodaAuditVerdict | null {
	if (countDefects(text) > 0) return coverage === null ? null : "defects";
	if (saysBlocked(text)) return "blocked";
	if (coverage === null) return null;
	if (!finished || coverage === "none" || !saysClean(text)) return "inconclusive";
	return coverage === "full" ? "clean" : "partial";
}

/** The screen of a delegation: its parent without the turn. */
export function screenOf(parent: string | null | undefined): string | null {
	if (!parent) return null;
	const cut = parent.lastIndexOf(":");
	return cut > 0 ? parent.slice(0, cut) : null;
}

/**
 * The work an audit started at `startedMs` is about, when that is clear: the run of an agent that could write, in this screen, that
 * ended lately and before the audit started. A request that names its run says which, whoever else is at work. Otherwise it must be the
 * only one since the last work that was audited, or the only one there of the slot that the request names, and nobody may have been
 * writing (`writerBusy`). Several, or one that did not leave an answer to review: nobody is blamed.
 */
export function auditedRun(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, need = "", writerBusy = false): PodaDelegationRecord | null {
	const screen = screenOf(parent);
	if (!screen) return null;
	const inTime = (record: PodaDelegationRecord): boolean => {
		const at = Date.parse(record.at);
		// Work that ended after the audit started was not what it was asked to review.
		return record.kind === "run" && at <= startedMs && startedMs - at <= AUDIT_LINK_MS;
	};
	// One that failed or was stopped halfway may have written too: what is on disk may be its work, so it is one more to tell apart.
	const worked = history.filter((record) => inTime(record) && record.wrote === true && screenOf(record.parent) === screen && outcomeOf(record) !== "not_started");
	const answered = (record: PodaDelegationRecord): PodaDelegationRecord | null => (record.runId && ["finished", "incomplete"].includes(outcomeOf(record)) ? record : null);
	const lower = need.toLowerCase();
	const byId = worked.filter((record) => record.runId && lower.includes(record.runId.toLowerCase()));
	if (byId.length === 1) return answered(byId[0]!);
	if (byId.length > 1 || writerBusy) return null;
	// What an earlier audit reviewed was already judged, and what came before it was left behind. The work that ended while that audit
	// went on was not: its place is after the work reviewed, not after the audit.
	const judged = new Set(history.filter((record) => inTime(record) && record.audited).map((record) => record.audited));
	const candidates = worked.slice(worked.map((record) => Boolean(record.runId && judged.has(record.runId))).lastIndexOf(true) + 1);
	const named = candidates.filter((record) => {
		const slot = (ranSlotOf(record) ?? "").toLowerCase().replace(/[^a-z0-9-]/g, "");
		return slot !== "" && new RegExp(`(^|[^a-z0-9-])${slot}($|[^a-z0-9-])`).test(lower);
	});
	if (named.length === 1) return answered(named[0]!);
	// The request names a run or an agent that is not among them: whatever it reviewed, it was not this work.
	if (named.length === 0 && /\bidu-\d{8,}|\b[a-z]+-\d+\b/i.test(need)) return null;
	return candidates.length === 1 ? answered(candidates[0]!) : null;
}

export const changesCited = (changed: readonly string[], cited: string): boolean =>
	changed.some((path) => {
		const have = pathKey(path);
		return have === cited || have.endsWith(`/${cited}`) || cited.endsWith(`/${have}`);
	});

export interface PodaAuditAttribution {
	/** Problems attributed to each run that changed a cited file. */
	readonly attributed: Readonly<Record<string, number>>;
	/** Problems in files that the orchestrator edited directly with the user's `/manos` permission. */
	readonly orchestrator: number;
	/** Problems that no run could be blamed for: several changed the file, none did, or no file was cited. */
	readonly unattributed: number;
	/** Slots of the runs an unattributed problem may belong to. */
	readonly slots: readonly string[];
}

/**
 * Attributes each problem an auditor reported to the run whose files it cites. A run id named in the request decides all of
 * them; otherwise a file cited must have been changed by exactly one candidate run (wrote in the same screen and lately), and
 * all the files of a problem must point to that same run. Anything else is counted as unattributed, never blamed. Records from
 * before change tracking fall back to `auditedRun`.
 */
export function attributeDefects(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, need: string, text: string, writerBusy = false): PodaAuditAttribution {
	const entries = defectEntries(text);
	if (entries.length === 0) return { attributed: {}, orchestrator: 0, unattributed: 0, slots: [] };
	const screen = screenOf(parent);
	const candidates = !screen
		? []
		: history.filter((record) => {
				const at = Date.parse(record.at);
				return record.kind === "run" && Boolean(record.runId) && record.wrote === true && screenOf(record.parent) === screen && at <= startedMs && startedMs - at <= AUDIT_LINK_MS && outcomeOf(record) !== "not_started";
			});
	const slotsOf = (records: readonly PodaDelegationRecord[]): string[] =>
		[...new Set(records.flatMap((record) => {
			const slot = ranSlotOf(record);
			return slot ? [slot] : [];
		}))];
	const onlyUnattributed = (): PodaAuditAttribution => ({ attributed: {}, orchestrator: 0, unattributed: entries.length, slots: slotsOf(candidates) });
	// A run id cited in the request decides all defects only when it names one unambiguous candidate of this screen.
	const lower = need.toLowerCase();
	const citedIds = new Set<string>();
	for (const match of lower.matchAll(/\bidu-[a-z0-9]+(?:-[a-z0-9]+)*/g)) citedIds.add(match[0]);
	const knownCited = history.filter((record) => record.kind === "run" && record.runId && lower.includes(record.runId.toLowerCase()));
	for (const record of knownCited) if (record.runId) citedIds.add(record.runId.toLowerCase());
	if (citedIds.size > 0) {
		if (citedIds.size !== 1) return onlyUnattributed();
		const cited = [...citedIds][0]!;
		const match = history.filter((record) => record.kind === "run" && record.runId?.toLowerCase() === cited);
		if (match.length !== 1 || !candidates.includes(match[0]!)) return onlyUnattributed();
		return { attributed: { [match[0]!.runId!]: entries.length }, orchestrator: 0, unattributed: 0, slots: [] };
	}
	const directFiles = !screen
		? []
		: history
				.filter((record) => {
					const at = Date.parse(record.at);
					return record.kind === "direct" && (record.direct === "edit" || record.direct === "undo") && Array.isArray(record.changed) && screenOf(record.parent) === screen && at <= startedMs && startedMs - at <= AUDIT_LINK_MS;
				})
				.flatMap((record) => record.changed ?? []);
	const tracked = candidates.filter((record) => Array.isArray(record.changed));
	const hasUntracked = candidates.some((record) => !Array.isArray(record.changed));
	const legacy = tracked.length === 0 && !writerBusy ? auditedRun(history, parent, startedMs, need, writerBusy) : null;
	let orchestrator = 0;
	let unattributed = 0;
	const attributed: Record<string, number> = {};
	const slots = new Set<string>();
	for (const entry of entries) {
		const matches = entry.files.map((file) => tracked.filter((record) => changesCited(record.changed ?? [], file)));
		const possible = matches.flat();
		const directHit = entry.files.length > 0 && entry.files.some((file) => directFiles.some((path) => changesCited([path], file)));
		if (directHit) {
			// The orchestrator and an agent left changes in the same cited file, or another writer is active: ambiguous.
			if (possible.length > 0 || writerBusy || hasUntracked) {
				unattributed += 1;
				for (const slot of slotsOf(possible.length > 0 ? possible : candidates)) slots.add(slot);
				continue;
			}
			orchestrator += 1;
			continue;
		}
		if (legacy?.runId) {
			attributed[legacy.runId] = (attributed[legacy.runId] ?? 0) + 1;
			continue;
		}
		// Another active writer, or an older record whose changed files are unknown: file attribution is not certain.
		if (writerBusy || hasUntracked || tracked.length === 0) {
			unattributed += 1;
			for (const slot of slotsOf(writerBusy || hasUntracked ? candidates : possible.length > 0 ? possible : candidates)) slots.add(slot);
			continue;
		}
		if (entry.files.length > 0 && matches.every((matched) => matched.length === 1)) {
			const targets = new Set(matches.map((matched) => matched[0]!.runId!));
			if (targets.size === 1) {
				const runId = [...targets][0]!;
				attributed[runId] = (attributed[runId] ?? 0) + 1;
				continue;
			}
		}
		unattributed += 1;
		for (const slot of slotsOf(possible.length > 0 ? possible : candidates)) slots.add(slot);
	}
	return { attributed, orchestrator, unattributed, slots: [...slots] };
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

function blamedIn(turn: readonly PodaDelegationRecord[]): PodaDelegationRecord | null {
	// One that never started did nothing that could be wrong.
	const runs = turn.filter((record) => outcomeOf(record) !== "not_started");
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
export function defectsByRun(history: readonly PodaDelegationRecord[]): Map<string, number> {
	const found = new Map<string, number>();
	for (const record of history) {
		if (record.attributed) {
			for (const [runId, count] of Object.entries(record.attributed)) if (count > 0) found.set(runId, Math.max(found.get(runId) ?? 0, count));
		} else if (record.audited && (record.defects ?? 0) > 0) {
			found.set(record.audited, Math.max(found.get(record.audited) ?? 0, record.defects ?? 0));
		}
	}
	return found;
}

/**
 * The runs whose work an audit was shown whole: they wrote in the same screen lately, left an answer, and every file they changed is
 * among those whose changes PODA gave to the auditor.
 */
export function reviewedRuns(history: readonly PodaDelegationRecord[], parent: string | null | undefined, startedMs: number, shown: readonly string[]): string[] {
	const screen = screenOf(parent);
	if (!screen || shown.length === 0) return [];
	const files = new Set(shown.map(pathKey));
	return history.flatMap((record) => {
		const at = Date.parse(record.at);
		if (record.kind !== "run" || !record.runId || record.wrote !== true || !record.changed?.length || screenOf(record.parent) !== screen) return [];
		if (!(at <= startedMs && startedMs - at <= AUDIT_LINK_MS) || !["finished", "incomplete"].includes(outcomeOf(record))) return [];
		return record.changed.every((path) => files.has(pathKey(path))) ? [record.runId] : [];
	});
}

/** The runs that an audit judged. One with problems that belong to nobody says nothing sure of the runs that it was shown. */
export const judgedByAudit = (record: PodaDelegationRecord): string[] => [...(record.audited ? [record.audited] : []), ...Object.keys(record.attributed ?? {}), ...((record.unattributed ?? 0) > 0 ? [] : (record.reviewed ?? []))];

/** The runs with evidence that they are right: a finished audit found nothing and said so, no other found anything, and the user did not correct them. */
export function verifiedRuns(history: readonly PodaDelegationRecord[]): Set<string> {
	const defects = defectsByRun(history);
	const corrected = new Set([...correctedRuns(history)].map((record) => record.runId));
	return new Set(history.flatMap((record) => (record.clean === true && outcomeOf(record) === "finished" ? judgedByAudit(record).filter((runId) => !defects.has(runId) && !corrected.has(runId)) : [])));
}

/** Where the true share of good runs is, nine times of ten, when `good` of `runs` went well: few runs say little (Wilson). */
export function successRange(good: number, runs: number): { readonly low: number; readonly high: number } {
	if (runs <= 0) return { low: 0, high: 1 };
	const z = 1.645;
	const share = good / runs;
	const centre = share + (z * z) / (2 * runs);
	const spread = z * Math.sqrt((share * (1 - share)) / runs + (z * z) / (4 * runs * runs));
	const scale = 1 + (z * z) / runs;
	return { low: Math.max(0, (centre - spread) / scale), high: Math.min(1, (centre + spread) / scale) };
}

export interface PodaAgentStanding {
	readonly slot: string;
	/** Runs lately that say something of its quality (`judgedOf`), and those that went well: see `wentWell`. */
	readonly runs: number;
	readonly good: number;
	/** Of those, the ones that left the task half done, and the ones an audit verified. */
	readonly incomplete: number;
	readonly verified: number;
	/** Runs that say nothing of its quality: those that never started, those that were stopped and those nobody knows about. */
	readonly notStarted: number;
	readonly stopped: number;
	readonly unknown: number;
	/** Times in a row that it did not start, up to now: it may not be available. */
	readonly notStartedInRow: number;
	/** The chance the next one goes well, recent runs weighing more. */
	readonly chance: number;
	readonly usualTokens: number | null;
	/** How long its finished runs take with the CLI and model of its last one: half of them are between the two. Null with fewer than three. */
	readonly usualMs: { readonly low: number; readonly high: number } | null;
	/** For how long the orchestrator is usually stopped by one of them, which is less when they work side by side. */
	readonly usualWaitMs: number | null;
	/** Runs that spent far more than usual: told, never held against it. */
	readonly overconsumed: number;
	readonly defects: number;
	/** Problems an audit could not attribute that may belong to this agent: noted, never held against it. */
	readonly unattributed: number;
	/** Runs of it the user said were wrong. */
	readonly corrected: number;
	/**
	 * The Beta that the shadow choice draws from: as `chance`, but what the slot did with another model or CLI weighs less, so that
	 * a change is noticed without starting over.
	 */
	readonly alpha: number;
	readonly beta: number;
	/** How long each of its last finished runs took, with the CLI and model of its last one. */
	readonly recentMs: readonly number[];
}

/** What is known against each run: problems found by auditors, by its id, and corrections of the user. */
interface Evidence {
	readonly defects: ReadonlyMap<string, number>;
	readonly corrected: ReadonlySet<PodaDelegationRecord>;
}

const evidenceOf = (history: readonly PodaDelegationRecord[]): Evidence => ({ defects: defectsByRun(history), corrected: correctedRuns(history) });
const defectsOf = (record: PodaDelegationRecord, { defects }: Evidence): number => (record.runId ? (defects.get(record.runId) ?? 0) : 0);

/**
 * Whether a run says something of the quality of its agent. One that never started, that was stopped or that nobody knows about does
 * not by itself; what an auditor or the user found wrong in it does.
 */
function judgedOf(record: PodaDelegationRecord, evidence: Evidence): boolean {
	const outcome = outcomeOf(record);
	if (outcome === "not_started") return false;
	return (outcome !== "stopped" && outcome !== "unknown") || defectsOf(record, evidence) > 0 || evidence.corrected.has(record);
}

/** A run went well: it finished its task, no auditor found a problem in it and the user did not correct it. What it spent is another matter. */
function wentWell(record: PodaDelegationRecord, evidence: Evidence): boolean {
	return outcomeOf(record) === "finished" && defectsOf(record, evidence) === 0 && !evidence.corrected.has(record);
}

/** What the shadow choice would have done lately, as /aprendizaje says it; nothing when it never had a choice. */
function shadowLines(history: readonly PodaDelegationRecord[], lately: readonly PodaDelegationRecord[]): string[] {
	const even = lately.filter((record) => record.kind === "run" && record.shadow);
	if (even.length === 0) return [];
	const evidence = evidenceOf(history);
	// Where PODA would choose: requests for a role. And judged only where the agent asked for is the one that worked: a run
	// idu-pi gave to another says nothing of the choice.
	const decided = even.filter((record) => record.shadow!.byRole && (record.ranSlot ?? record.slot) === record.slot);
	const steady = even.filter((record) => typeof record.shadow!.wins === "number");
	const agreed = decided.filter((record) => record.shadow!.pick === record.slot);
	const differed = decided.filter((record) => record.shadow!.pick !== record.slot);
	const well = (records: readonly PodaDelegationRecord[]): string => {
		const judged = records.filter((record) => judgedOf(record, evidence));
		return `${judged.filter((record) => wentWell(record, evidence)).length} de ${judged.length}`;
	};
	return [
		"",
		"Elección en sombra (PODA anota a quién habría elegido entre agentes parejos; todavía no cambia nada):",
		`· ${even.length} veces había agentes parejos; en ${decided.length} se pidió un rol, donde PODA elegiría. Habría elegido el mismo agente en ${agreed.length}.`,
		`· Cuando coincidieron salieron bien ${well(agreed)}; cuando no, ${well(differed)}.`,
		...(steady.length > 0 ? [`· Al repetir el sorteo salió el mismo agente el ${Math.round((steady.reduce((total, record) => total + record.shadow!.wins!, 0) / steady.length) * 100)} % de las veces: dice lo parejos que están, no si la elección acierta.`] : []),
		...(decided.length < SHADOW_MIN_DECIDED ? [`· Con menos de ${SHADOW_MIN_DECIDED} casos no se puede juzgar: lo que habría hecho el otro agente nunca se vio.`] : []),
	];
}

export type ArmarioFamily = "codegraph" | "memoria" | "servers" | "skills";

export interface ArmarioShadowTally {
	readonly cases: number;
	readonly hits: number;
	readonly unused: number;
	readonly misses: number;
}

export interface ArmarioShadowComparison {
	readonly family: ArmarioFamily;
	/** Decisions with a known outcome in both variants. */
	readonly active: ArmarioShadowTally;
	readonly shadow: ArmarioShadowTally;
	/** Enough new cases and better without losing hits: still only a suggestion, never applied here. */
	readonly ready: boolean;
}

/** Cases in a family needed before it can be called ready to activate. */
export const SHADOW_READY_CASES = 30;

function familyOfServer(name: string): Exclude<ArmarioFamily, "skills"> {
	const lower = name.toLowerCase();
	if (lower === "codegraph") return "codegraph";
	if (lower === "engram" || lower === "memory" || lower === "memoria") return "memoria";
	return "servers";
}

/**
 * Compares the active predictor with the one kept in shadow, family by family: codegraph, memoria (Engram), the rest of the
 * servers and skills. Only records that carry the shadow choice count, and an unknown outcome counts for neither variant.
 * Pure: it decides nothing and activates nothing.
 */
export function compareArmarioShadow(records: readonly ArmarioRecord[]): ArmarioShadowComparison[] {
	const tally = () => ({ active: { cases: 0, hits: 0, unused: 0, misses: 0 }, shadow: { cases: 0, hits: 0, unused: 0, misses: 0 } });
	const byFamily = new Map<ArmarioFamily, ReturnType<typeof tally>>([
		["codegraph", tally()],
		["memoria", tally()],
		["servers", tally()],
		["skills", tally()],
	]);
	const lower = (names: readonly string[] | undefined): Set<string> => new Set((names ?? []).map((name) => name.toLowerCase()));
	const bump = (family: ArmarioFamily, activeHas: boolean, shadowHas: boolean, needed: boolean): void => {
		const entry = byFamily.get(family)!;
		for (const [variant, has] of [["active", activeHas], ["shadow", shadowHas]] as const) {
			const counts = entry[variant];
			counts.cases += 1;
			if (has) {
				if (needed) counts.hits += 1;
				else counts.unused += 1;
			} else if (needed) counts.misses += 1;
		}
	};
	for (const record of records) {
		if (!record.shadow) continue;
		const shadowDelivered = lower(record.shadow.delivered);
		const activePredicted = lower(record.predicted);
		const delivered = lower(record.delivered);
		const used = lower(record.used);
		const unknown = lower(record.unknown);
		const asked = lower(record.asked);
		const requested = lower(record.requested);
		const servers = new Set<string>([
			...record.predicted,
			...record.delivered,
			...record.used,
			...record.unknown,
			...record.asked,
			...(record.requested ?? []),
			...(record.shadow.delivered ?? []),
		].map((name) => name.toLowerCase()));
		for (const name of servers) {
			const server = name;
			const needed = used.has(name) || asked.has(name) || requested.has(name);
			if (unknown.has(name) && !needed) continue;
			const actualUnused = delivered.has(name) && !needed && !unknown.has(name);
			// A shadow-only prediction never actually handed over nor asked for has an unknown outcome: it does not count.
			if (!needed && !actualUnused) continue;
			bump(familyOfServer(server), activePredicted.has(name), shadowDelivered.has(name), needed);
		}
		if (record.brokered) {
			const shadowSkills = lower(record.shadow.skills);
			const suggested = lower(record.suggestedSkills);
			const read = lower(record.readSkills);
			const skills = new Set<string>([...(record.suggestedSkills ?? []), ...(record.shadow.skills ?? []), ...(record.readSkills ?? [])].map((name) => name.toLowerCase()));
			for (const name of skills) {
				const needed = read.has(name);
				const actualUnused = suggested.has(name) && record.ok && !needed;
				if (!needed && !actualUnused) continue;
				bump("skills", suggested.has(name), shadowSkills.has(name), needed);
			}
		}
	}
	return (["codegraph", "memoria", "servers", "skills"] as const).map((family) => {
		const entry = byFamily.get(family)!;
		return {
			family,
			active: entry.active,
			shadow: entry.shadow,
			ready: entry.active.cases >= SHADOW_READY_CASES && entry.shadow.hits >= entry.active.hits && entry.shadow.unused < entry.active.unused,
		};
	});
}

/** How each agent did lately, by the slot that really ran. */
export function agentStandings(history: readonly PodaDelegationRecord[], nowMs: number): Map<string, PodaAgentStanding> {
	const evidence = evidenceOf(history);
	const verified = verifiedRuns(history);
	const fresh = { runs: 0, good: 0, a: 1, b: 1, quality: [] as { readonly good: boolean; readonly weight: number; readonly profile: string }[], spent: [] as { readonly tokens: number; readonly measure: string }[], took: [] as { readonly ms: number; readonly waited: number | null; readonly profile: string }[], overconsumed: 0, defects: 0, unattributed: 0, corrected: 0, incomplete: 0, verified: 0, notStarted: 0, stopped: 0, unknown: 0, notStartedInRow: 0 };
	const tally = new Map<string, typeof fresh>();
	const unattributedBySlot = new Map<string, number>();
	for (const record of history) {
		const count = record.unattributed ?? 0;
		if (count <= 0) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		for (const slot of record.unattributedSlots ?? []) unattributedBySlot.set(slot, (unattributedBySlot.get(slot) ?? 0) + count);
	}
	for (const record of history) {
		const slot = ranSlotOf(record);
		if (record.kind !== "run" || !slot) continue;
		const age = (nowMs - Date.parse(record.at)) / DAY_MS;
		if (!(age >= 0 && age <= LATELY_DAYS)) continue;
		const entry = tally.get(slot) ?? { ...fresh, quality: [], spent: [], took: [] };
		tally.set(slot, entry);
		const outcome = outcomeOf(record);
		if (outcome === "not_started") {
			entry.notStarted += 1;
			entry.notStartedInRow += 1;
			continue;
		}
		if (outcome !== "unknown") entry.notStartedInRow = 0;
		if (outcome === "stopped" || outcome === "unknown") entry[outcome] += 1;
		if (record.labels.includes("overconsumed")) entry.overconsumed += 1;
		if (!judgedOf(record, evidence)) continue;
		const good = wentWell(record, evidence);
		const weight = 0.5 ** (age / HALF_LIFE_DAYS);
		entry.runs += 1;
		if (good) entry.good += 1;
		if (good) entry.a += weight;
		else entry.b += weight;
		entry.quality.push({ good, weight, profile: profileOf(record) });
		if (outcome === "incomplete") entry.incomplete += 1;
		if (record.runId && outcome === "finished" && verified.has(record.runId)) entry.verified += 1;
		entry.defects += defectsOf(record, evidence);
		if (evidence.corrected.has(record)) entry.corrected += 1;
		const spent = spentBy(record);
		if (outcome === "finished" && spent !== null && spent > 0) entry.spent.push({ tokens: spent, measure: `${measureVersion(record)}:${record.harness ?? ""}` });
		if (outcome === "finished" && typeof record.durationMs === "number" && record.durationMs > 0) entry.took.push({ ms: record.durationMs, waited: record.waited?.ms ?? null, profile: profileOf(record) });
	}
	for (const [slot, count] of unattributedBySlot) {
		const entry = tally.get(slot) ?? { ...fresh, quality: [], spent: [], took: [] };
		entry.unattributed = count;
		tally.set(slot, entry);
	}
	const standings = new Map<string, PodaAgentStanding>();
	for (const [slot, { a, b, quality, spent, took, ...counts }] of tally) {
		const ofNow = quality[quality.length - 1]?.profile;
		const sure = (good: boolean): number => quality.reduce((total, item) => (item.good === good ? total + item.weight * (item.profile === ofNow ? 1 : OTHER_PROFILE_WEIGHT) : total), 1);
		// Another model or CLI in the same slot has its own speed: what the last one did is what is to be expected.
		const now = took.filter((item) => item.profile === took[took.length - 1]!.profile);
		const waits = now.flatMap((item) => (item.waited === null ? [] : [item.waited]));
		const times = now.map((item) => item.ms);
		const usualMs = times.length >= MIN_RUNS_TO_SAY ? { low: quantile(times, 0.25), high: quantile(times, 0.75) } : null;
		// Old accounting counted the cache as spend, and each CLI counts its own way: only runs measured like the last one are usual.
		const alike = spent.filter((item) => item.measure === spent[spent.length - 1]!.measure).map((item) => item.tokens);
		standings.set(slot, { slot, ...counts, chance: a / (a + b), usualTokens: alike.length >= 3 ? median(alike) : null, usualMs, usualWaitMs: waits.length >= MIN_RUNS_TO_SAY ? median(waits) : null, alpha: sure(true), beta: sure(false), recentMs: times.slice(-USUAL_WINDOW) });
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
export const MIN_RUNS_TO_SAY = 3;
/** Times in a row without starting before that is said: once may be anything. */
export const MIN_START_FAILURES_TO_SAY = 2;
/** Agents of a role whose chances are closer than this are even: neither is clearly better. */
export const TIE_MARGIN = 0.15;
/** Draws that say how sure the shadow choice is. */
const SHADOW_DRAWS = 200;
/** Requests for a role where PODA would have chosen that are needed before its choice can be judged. */
const SHADOW_MIN_DECIDED = 30;

/**
 * Where the agent asked for and others of its role are even, the one PODA would choose: each one's chance is drawn from what
 * it did (Thompson sampling), so the better one wins more often and the other still gets some runs, and PODA notices if it
 * gets better. When it is known how long each one takes, one of its times is drawn too, and the shortest time until a good answer
 * wins: a slower agent that gets it right more often may be the faster one. Only agents of the same role that can do the same (write or only read), that are not blocked and that PODA
 * knows well enough. Null when nothing is even. Recorded in shadow: it changes nothing.
 */
export function shadowChoice(params: {
	readonly chosen: { readonly slot: string; readonly canWrite: boolean };
	readonly agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	readonly standings: ReadonlyMap<string, PodaAgentStanding>;
	readonly problems?: ReadonlyMap<string, { readonly blocks: boolean }>;
	readonly byRole: boolean;
	readonly random?: () => number;
}): PodaShadowChoice | null {
	const role = roleOf(params.chosen.slot);
	const known = params.agents.filter((agent) => {
		const standing = params.standings.get(agent.slot);
		return roleOf(agent.slot) === role && agent.canWrite === params.chosen.canWrite && params.problems?.get(agent.slot)?.blocks !== true && standing !== undefined && standing.runs >= MIN_RUNS_TO_SAY;
	});
	const chosen = params.standings.get(params.chosen.slot);
	if (!chosen || !known.some((agent) => agent.slot === params.chosen.slot)) return null;
	const best = Math.max(...known.map((agent) => params.standings.get(agent.slot)!.chance));
	// One clearly better than the agent asked for: that is a choice to say, not a draw.
	if (best - chosen.chance >= TIE_MARGIN) return null;
	const even = known.filter((agent) => best - params.standings.get(agent.slot)!.chance < TIE_MARGIN);
	if (even.length < 2) return null;
	const random = params.random ?? Math.random;
	const options = even.map((agent) => params.standings.get(agent.slot)!);
	const timed = options.every((standing) => standing.recentMs.length >= MIN_RUNS_TO_SAY);
	const draw = (): PodaAgentStanding => {
		let first = options[0]!;
		let least = Infinity;
		for (const standing of options) {
			const chance = Math.max(sampleBeta(standing.alpha, standing.beta, random), 0.01);
			const times = standing.recentMs;
			const untilGood = (timed ? times[Math.min(times.length - 1, Math.floor(random() * times.length))]! : 1) / chance;
			if (untilGood < least) {
				least = untilGood;
				first = standing;
			}
		}
		return first;
	};
	const pick = draw();
	let same = 0;
	for (let times = 0; times < SHADOW_DRAWS; times++) if (draw() === pick) same += 1;
	return {
		among: even.map((agent) => agent.slot),
		pick: pick.slot,
		byRole: params.byRole,
		wins: Math.round((same / SHADOW_DRAWS) * 100) / 100,
		...(timed ? { policy: 2 as const, usualMs: { asked: Math.round(median(chosen.recentMs)), pick: Math.round(median(pick.recentMs)) } } : {}),
	};
}

/**
 * Whether the agent asked for could be even with another of its role, whichever of them turn out blocked: another one PODA
 * knows, that can do the same, within the margin of it. Without that, nothing is drawn and quota need not be read.
 */
export function couldBeEven(params: {
	readonly chosen: { readonly slot: string; readonly canWrite: boolean };
	readonly agents: readonly { readonly slot: string; readonly canWrite: boolean }[];
	readonly standings: ReadonlyMap<string, PodaAgentStanding>;
}): boolean {
	const chosen = params.standings.get(params.chosen.slot);
	if (!chosen || chosen.runs < MIN_RUNS_TO_SAY) return false;
	const role = roleOf(params.chosen.slot);
	return params.agents.some((agent) => {
		const standing = params.standings.get(agent.slot);
		return agent.slot !== params.chosen.slot && roleOf(agent.slot) === role && agent.canWrite === params.chosen.canWrite && standing !== undefined && standing.runs >= MIN_RUNS_TO_SAY && Math.abs(standing.chance - chosen.chance) < TIE_MARGIN;
	});
}

/** A draw from Beta(a, b): two Gamma draws. */
export function sampleBeta(a: number, b: number, random: () => number = Math.random): number {
	if (!(a > 0 && b > 0 && Number.isFinite(a) && Number.isFinite(b))) return 0.5;
	const x = sampleGamma(a, random);
	const y = sampleGamma(b, random);
	return x + y > 0 ? x / (x + y) : 0.5;
}

/** A draw from Gamma(shape, 1), by Marsaglia and Tsang; below 1, from Gamma(shape + 1). */
function sampleGamma(shape: number, random: () => number): number {
	if (shape < 1) return sampleGamma(shape + 1, random) * Math.pow(Math.max(random(), Number.MIN_VALUE), 1 / shape);
	const d = shape - 1 / 3;
	const c = 1 / Math.sqrt(9 * d);
	// Bounded: a random source that never gives a usable draw ends at the mean instead of looping.
	for (let tries = 0; tries < 1000; tries++) {
		// A normal draw, by Box and Muller.
		const x = Math.sqrt(-2 * Math.log(Math.max(random(), Number.MIN_VALUE))) * Math.cos(2 * Math.PI * random());
		let v = 1 + c * x;
		if (v <= 0) continue;
		v = v * v * v;
		const u = Math.max(random(), Number.MIN_VALUE);
		if (Math.log(u) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
	}
	return shape;
}

/** `4-6 min`, or `under 1 min`: half of the runs take that. */
export function minutesBetween({ low, high }: { readonly low: number; readonly high: number }): string {
	const [from, to] = [Math.round(low / 60_000), Math.round(high / 60_000)];
	return to < 1 ? "under 1 min" : from === to ? `${to} min` : `${from}-${to} min`;
}

/** What PODA learned of one agent, for the listing, or "" when it knows too little. That it does not start is said apart: it is not its quality. */
export function standingNote(standing: PodaAgentStanding | undefined): string {
	if (!standing) return "";
	const usual = standing.usualTokens !== null ? `, usually ${shortTokens(standing.usualTokens)} tokens` : "";
	// That nobody found a problem is not that somebody looked: how many were checked is said beside it.
	const quality = standing.runs >= MIN_RUNS_TO_SAY ? ` · lately ${standing.good} of ${standing.runs} went well (${standing.verified} verified)${usual}${standing.usualMs ? `, ${minutesBetween(standing.usualMs)}` : ""}` : "";
	const unattributed = standing.unattributed > 0 ? ` · ${standing.unattributed} problem${standing.unattributed === 1 ? "" : "s"} unattributed` : "";
	return `${quality}${unattributed}${standing.notStartedInRow >= MIN_START_FAILURES_TO_SAY ? ` · did not start the last ${standing.notStartedInRow} times` : ""}`;
}

/**
 * For each role with two or more agents known well enough, the one that has gone best lately, when it is clearly better.
 * Said, never applied: the orchestrator chooses, and idu-pi still checks quota and data.
 */
export function bestByRole(slots: readonly string[], standings: ReadonlyMap<string, PodaAgentStanding>): string[] {
	const byRole = new Map<string, PodaAgentStanding[]>();
	const unclear = new Set<string>();
	for (const slot of slots) {
		const standing = standings.get(slot);
		if (standing && standing.unattributed > 0) unclear.add(roleOf(slot));
		if (!standing || standing.runs < MIN_RUNS_TO_SAY) continue;
		byRole.set(roleOf(slot), [...(byRole.get(roleOf(slot)) ?? []), standing]);
	}
	const lines: string[] = [];
	for (const [role, known] of [...byRole].sort(([a], [b]) => a.localeCompare(b))) {
		if (known.length < 2 || unclear.has(role)) continue;
		const sorted = [...known].sort((a, b) => b.chance - a.chance);
		const [best, next] = sorted;
		if (best!.chance - next!.chance < TIE_MARGIN) continue;
		lines.push(`${role}: ${best!.slot} has gone best lately (${best!.good} of ${best!.runs} went well).`);
	}
	return lines;
}

/** The shadow predictor comparison, in a few lines; nothing when there are no new cases to compare. */
function armarioShadowLines(armario: readonly ArmarioRecord[]): string[] {
	const compared = compareArmarioShadow(armario).filter((entry) => entry.active.cases > 0);
	if (compared.length === 0) return [];
	const label: Record<ArmarioFamily, string> = { codegraph: "codegraph", memoria: "memoria", servers: "resto de servidores", skills: "skills" };
	return [
		"Predictor en sombra (evidencia combinada; la activa sigue siendo la de palabra más fuerte y nada se activa solo):",
		...compared.map((entry) => {
			const show = (counts: ArmarioShadowTally): string => `${counts.hits} aciertos, ${counts.unused} sin uso, ${counts.misses} omisiones`;
			return `· ${label[entry.family]}: ${entry.active.cases} casos · activa ${show(entry.active)} · sombra ${show(entry.shadow)}${entry.ready ? " · lista para activar" : ""}`;
		}),
	];
}

/** What PODA learned lately, as /aprendizaje says it. */
export function learningSummary(history: readonly PodaDelegationRecord[], nowMs: number, armario: readonly ArmarioRecord[] = []): string {
	const lately = history.filter((record) => {
		if (record.kind === "turn" || record.kind === "aux") return false;
		const age = nowMs - Date.parse(record.at);
		return age >= 0 && age <= LATELY_DAYS * DAY_MS;
	});
	if (lately.length === 0) {
		const shadow = armarioShadowLines(armario);
		return ["PODA todavía no aprendió nada: no hay delegaciones de los últimos 30 días.", ...(shadow.length ? ["", ...shadow] : [])].join("\n");
	}
	const sent = lately.filter((record) => record.kind === "run");
	const ended = (outcome: PodaRunOutcome): number => sent.filter((record) => outcomeOf(record) === outcome).length;
	const runs = sent.filter((record) => outcomeOf(record) !== "not_started");
	const [notStarted, stopped, unknown] = [ended("not_started"), ended("stopped"), ended("unknown")];
	const checked = verifiedRuns(history);
	const verified = sent.filter((record) => record.runId && checked.has(record.runId)).length;
	// An audit PODA did not start because it had no changes to give was not answered by PODA either.
	const held = lately.filter((record) => record.kind === "held" && !record.verdict);
	const unproven = lately.filter((record) => record.verdict && UNPROVEN.has(record.verdict));
	const notStartedAudits = unproven.filter((record) => record.kind === "held").length;
	const count = (label: PodaDelegationLabel): number => lately.filter((record) => record.labels.includes(label)).length;
	const repeats = held.filter((record) => record.labels.includes("repeat")).length;
	const recalls = held.filter((record) => record.labels.includes("recall")).length;
	const audits = lately.filter((record) => !unproven.includes(record) && (record.audited || record.attributed || record.unattributed || record.orchestrator));
	const fromOrchestrator = audits.reduce((sum, record) => sum + (record.orchestrator ?? 0), 0);
	// Several audits of the same work count the most any one of them found, as for each agent.
	const found = [...defectsByRun(audits).values()].reduce((sum, value) => sum + value, 0);
	const unattributedFound = audits.reduce((sum, record) => sum + (record.unattributed ?? 0), 0);
	// Only turns where agents worked: a correction of an answer the orchestrator gave alone says nothing of them.
	const worked = new Set(history.filter((record) => record.kind === "run" && record.parent && outcomeOf(record) !== "not_started").map((record) => record.parent!));
	const corrections = new Set(lately.filter((record) => record.kind === "correction" && record.parent && worked.has(record.parent)).map((record) => record.parent!));
	// Blamed from the whole record: the run of a turn corrected lately may be older than the window, and is still that run.
	const blamed = [...corrections].filter((turn) => correctedRun(history, turn)).length;
	const lines = [
		`Lo que PODA aprendió en los últimos ${LATELY_DAYS} días:`,
		`· ${runs.length} delegaciones trabajaron; ${held.length} las respondió PODA sin agente (${repeats} repetidas en el mismo turno, ${recalls} con su memoria).`,
		...(notStarted + stopped + unknown > 0 ? [`· ${notStarted} no arrancaron, ${stopped} se detuvieron y de ${unknown} no se sabe cómo acabaron: por sí solo, eso no cuenta contra el agente.`] : []),
		`· ${count("rerouted")} pasaron a otro agente porque el elegido no tenía cuota o estaba bloqueado.`,
		`· ${count("overconsumed")} gastaron ${OVERCONSUMED_RATIO} veces o más de lo usual en su rol (pellizco): se anota, no cuenta contra el agente.`,
		`· ${audits.length} auditorías revisaron trabajo de agentes y encontraron ${found + unattributedFound + fromOrchestrator} problemas${unattributedFound ? `, ${unattributedFound} sin atribuir` : ""}${fromOrchestrator ? `, ${fromOrchestrator} del orquestador` : ""}; ${verified} trabajos quedaron verificados.`,
		...(unproven.length ? [`· ${unproven.length} auditorías no prueban nada: ${unproven.length - notStartedAudits} bloqueadas, inconclusas o parciales y ${notStartedAudits} que no se lanzaron porque PODA no podía darles los cambios.`] : []),
		`· ${corrections.size} veces dijiste que el resultado de un turno estaba mal; ${blamed} se pudieron atribuir a un agente.`,
	];
	const known = agentStandings(history, nowMs);
	const standings = [...known.values()].sort((a, b) => b.runs - a.runs);
	if (standings.length) {
		lines.push("", "Por agente (ejecuciones que cuentan, bien y entre qué porcentajes puede estar su acierto real, gasto usual, pellizcos, problemas que encontraron los auditores, correcciones tuyas).", "«Bien» es que terminó y nadie le encontró un problema; solo «verificadas» es calidad comprobada:");
		for (const standing of standings) {
			const apart = [
				[standing.incomplete, "incompletas"],
				[standing.verified, "verificadas"],
				[standing.notStarted, "sin arrancar"],
				[standing.stopped, "detenidas"],
				[standing.unknown, "sin saberse"],
			].flatMap(([times, what]) => (times ? [` · ${times} ${what}`] : []));
			const unattributed = standing.unattributed > 0 ? ` · ${standing.unattributed} problem${standing.unattributed === 1 ? "" : "s"} unattributed` : "";
			const range = successRange(standing.good, standing.runs);
			const sure = standing.runs > 0 ? ` (${Math.round(range.low * 100)}-${Math.round(range.high * 100)} %)` : "";
			lines.push(
				`${standing.slot.padEnd(11)} ${String(standing.runs).padStart(3)} · ${standing.good} bien${sure} · ${standing.usualTokens !== null ? `${shortTokens(standing.usualTokens)} tokens` : "gasto sin datos"} · ${standing.overconsumed} pellizcos · ${standing.defects} problemas · ${standing.corrected} correcciones${unattributed}${apart.join("")}`,
			);
		}
	}
	const timed = standings.filter((standing) => standing.usualMs !== null);
	if (timed.length) {
		lines.push("", "Velocidad (la mitad de sus trabajos terminados tarda entre los dos tiempos; no es calidad):");
		for (const standing of timed) lines.push(`${standing.slot.padEnd(11)} ${minutesBetween(standing.usualMs!).replace("under", "menos de")}${standing.usualWaitMs === null ? "" : ` · suele parar al orquestador ${minutesBetween({ low: standing.usualWaitMs, high: standing.usualWaitMs }).replace("under", "menos de")}`}`);
	}
	const absent = standings.filter((standing) => standing.notStartedInRow >= MIN_START_FAILURES_TO_SAY);
	if (absent.length) lines.push("", "Disponibilidad (no es calidad):", ...absent.map((standing) => `· ${standing.slot} no arrancó las últimas ${standing.notStartedInRow} veces.`));
	const best = bestByRole(
		standings.map((standing) => standing.slot),
		known,
	);
	if (best.length) lines.push("", "Lo que el orquestador ve al elegir:", ...best.map((line) => `· ${line}`));
	lines.push(...shadowLines(history, lately));
	const armarioShadow = armarioShadowLines(armario);
	if (armarioShadow.length > 0) lines.push("", ...armarioShadow);
	lines.push("", "Nada de esto cambia a quién se envía ni qué se permite: el orquestador lo ve y decide.");
	return lines.join("\n");
}
