/**
 * PODA's record of every delegation: what was asked, of whom, what came back and what it cost, joined to idu-pi's run by its
 * id. One JSON object a line, appended. It is what PODA learns from: each decider reads the part it needs.
 *
 * The request itself is never kept: only its words that can tell tasks apart (secrets left out) and a hash, so that the same
 * request asked again can be recognized.
 */
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { redactSecretsInText } from "../../security-scan.js";
import type { AwaitedTime } from "./agent-runs.js";
import type { PodaTurnBuild } from "./build-info.js";
import type { PodaTurnLink } from "./intent.js";
import type { PodaQuotaReading } from "./limits.js";
import type { PodaSpendSource } from "./spend.js";
import { podaLearningDir } from "../learning-dir.js";
import type { TokenAccount } from "./token-accounting.js";
import type { TurnSessionTotal, TurnUsage } from "./turn-usage.js";

export { podaLearningDir } from "../learning-dir.js";

/** Why a delegation teaches something without anyone saying it. */
export type PodaDelegationLabel =
	/** The same request was already answered in this turn. */
	| "repeat"
	/** Answered from PODA's memory: no agent was needed. */
	| "recall"
	/** idu-pi gave the run to another agent: the one chosen had no quota or was blocked. */
	| "rerouted"
	/** The run spent several times what runs of its role on its CLI usually spend: the pellizco. */
	| "overconsumed"
	/** An auditor that found problems in the work of another agent. */
	| "defects"
	/** The user's next message said the turn's result was wrong. */
	| "corrected";

/**
 * How a run ended. `not_started`: nothing worked (the CLI, its account or its quota). `incomplete`: it answered, or was cut by its time
 * limit, with the task half done. `unknown`: the record does not say. None of them says that the work is right: that needs evidence of
 * its own (`clean`).
 */
export type PodaRunOutcome = "not_started" | "incomplete" | "finished" | "failed" | "stopped" | "unknown";

/** Who stopped a run: the user from the screen, the orchestrator, its `maxSeconds`, or the end of the turn. */
export type PodaStoppedBy = "user" | "orchestrator" | "budget" | "turn_end";

/** The list price that applied to a record when it was written, in USD per million tokens. */
export interface PodaAppliedRate {
	/** Where the list came from, and whose prices they are. */
	readonly source: "models.dev" | "commandcode-catalog";
	readonly list: string;
	/** False: the one who served the model publishes no price, so it is that of another seller. */
	readonly own: boolean;
	readonly model: string;
	/** When it was applied. */
	readonly at: string;
	readonly in: number;
	readonly out: number;
	readonly read: number | null;
	/** Absent, as `write1h` and `over`, when the list has none. */
	readonly write?: number;
	readonly write1h?: number;
	/** Requests with more input than this cost more than these rates. */
	readonly over?: number;
}

export type PodaAuditVerdict = "clean" | "defects" | "partial" | "inconclusive" | "blocked";

export interface PodaAuditSeverity {
	readonly critical: number;
	readonly high: number;
	readonly medium: number;
}

export interface PodaDelegationRecord {
	readonly v: 1;
	readonly at: string;
	/**
	 * `run`: an agent worked. `held`: PODA answered and no agent started. `correction`: the user said the result of the turn
	 * in `parent` was wrong; which run that blames is decided when the record is read (`correctedRun`). `direct`: the
	 * orchestrator edited, undid or tested with the user's `/manos` permission and no agent ran. `turn`: the orchestrator's
	 * own turn ended; its spend and quota reading live in `turn`, never counted as a run, correction, start failure or edit.
	 * `aux`: a model worked outside of that: only what it spent is kept, and nothing is learned from it.
	 */
	readonly kind: "run" | "held" | "correction" | "direct" | "turn" | "aux";
	/** For `aux`: the line and the suggestion after an answer, or an agent the user spoke to with `@`. */
	readonly aux?: "suggestion" | "specialist";
	/** Who pays for this work. For `run`, `turn` and `aux`; records from before it lack it. */
	readonly source?: PodaSpendSource;
	/** For a run: what its account had left before and after. What that proves is decided when it is read (`quotaUseOf`). */
	readonly quota?: PodaTurnQuota;
	/** For a run: the same request was sent before from this screen, to which run (null when it got no id) and how that one ended. */
	readonly retry?: { readonly of: string | null; readonly after: PodaRunOutcome };
	/** For a turn: the turn that opened its task, itself when it opens one. The rest of the turn's records join it by `parent`. */
	readonly task?: string;
	/** For a turn that goes on with the task of an earlier one: which one, and what the user's words said. */
	readonly link?: { readonly kind: PodaTurnLink; readonly turn: string };
	/** For `direct`: which action the user allowed or what PODA learned (prediction, hit, armario use, mochila add/remove). */
	readonly direct?: "edit" | "undo" | "test" | "predict" | "hit" | "armario" | "add" | "remove";
	/** For `direct` edit or undo: the file, also listed in `changed`. For a direct `hit`: the predicted file used. */
	readonly file?: string;
	/** For `direct` predict: the paths PODA predicted (never file contents or the need). */
	readonly predicted?: readonly string[];
	/** For `direct` test: the approved package.json script. */
	readonly testName?: string;
	/** The screen and turn of PODA that asked; for a correction, the turn it corrects. */
	readonly parent: string | null;
	/** What the orchestrator named, and the slot it became. */
	readonly asked: string;
	readonly slot: string | null;
	/** Hashes of the words that tell tasks apart (`wordHashes`), never the words. */
	readonly words: readonly string[];
	readonly needHash: string;
	readonly files: number;
	readonly labels: readonly PodaDelegationLabel[];
	/** Only for runs. */
	readonly runId?: string | null;
	readonly ranSlot?: string;
	readonly harness?: string;
	readonly model?: string;
	/** idu-pi gave its answer without an error. What became of the task is `outcome`; records from before it lack it (`outcomeOf`). */
	readonly ok?: boolean;
	readonly outcome?: PodaRunOutcome;
	/** Only when `outcome` is `stopped`. */
	readonly stoppedBy?: PodaStoppedBy;
	/** ISO time when the run started (from the server's startedMs). */
	readonly startedAt?: string;
	readonly durationMs?: number;
	/** For a run: how long the orchestrator was stopped waiting for it. Zero when it worked meanwhile; absent in records from before it. */
	readonly waited?: AwaitedTime;
	readonly tokens?: { readonly input: number | null; readonly output: number | null } | null;
	/** Disjoint token categories and cost; records from before this lack it and are only read through `tokens`. */
	readonly accounting?: TokenAccount;
	/** Only when its cost is an estimate, so that a later price does not change it. Records from before it lack it and are not filled in. */
	readonly rate?: PodaAppliedRate;
	/** Calls to native subagents whose spend the CLI did not report (for example OpenCode/Command Code). */
	readonly unreported?: number;
	readonly delivered?: readonly string[];
	/** What idu-pi said on the way, cut and without secrets. */
	readonly notes?: readonly string[];
	/** The agent could write in the folder: its work is what an audit afterwards is about. */
	readonly wrote?: boolean;
	/** Files that changed while this run worked, relative to the project, when it could write and git was readable. */
	readonly changed?: readonly string[];
	/** Those of `changed` that already had uncommitted changes before this work touched them: not all of their diff is its own. */
	readonly dirty?: readonly string[];
	/** False when another agent that writes overlapped it in time. */
	readonly exclusive?: boolean;
	/** For an audit: the run of the work it reviewed, and the problems it reported in it. */
	readonly audited?: string;
	/** For an audit that got the changes from PODA: every run whose changed files were all among them. */
	readonly reviewed?: readonly string[];
	readonly defects?: number;
	/** For an audit that split its problems among several runs, by run id. */
	readonly attributed?: Readonly<Record<string, number>>;
	/** Problems of an audit in files edited directly by the orchestrator with `/manos`: counted on it, not on an agent. */
	readonly orchestrator?: number;
	/** Problems of an audit that could not be attributed to any run, and the slots they may belong to. */
	readonly unattributed?: number;
	readonly unattributedSlots?: readonly string[];
	/** How serious the auditor said its problems are, and the files it cited: whether those changed later is seen when it is read. */
	readonly severity?: PodaAuditSeverity;
	readonly cited?: readonly string[];
	/** The audit was finished, reported no problem and said so in words: the only thing that verifies the work it reviewed. */
	readonly clean?: true;
	/**
	 * What came of an audit of changes. `blocked`: it could not see them, or PODA had none to give and started nobody (`held`).
	 * `inconclusive`: it left something unchecked or did not say that it found nothing. `partial`: nothing found, but some of the
	 * changes were not shown to it. Only `clean` may verify work.
	 */
	readonly verdict?: PodaAuditVerdict;
	/** Where agents of the role were close: the one PODA would have chosen. Recorded only, never acted on (shadow mode). */
	readonly shadow?: PodaShadowChoice;
	/** For kind `turn`: the orchestrator turn that ended, joined to its agents by `parent`. */
	readonly turn?: PodaTurnRecord;
}

export interface PodaTurnQuota {
	readonly before: PodaQuotaReading | null;
	readonly after: PodaQuotaReading | null;
	/** Known when it was written: other work was on the same quota at the same time. */
	readonly concurrent?: true;
}

export interface PodaTurnRecord {
	readonly cli: string;
	readonly model: string;
	readonly effort: string;
	readonly ok: boolean;
	readonly cancelled: boolean;
	readonly violation: boolean;
	readonly resumed: boolean;
	readonly wallMs: number;
	readonly usage: TurnUsage | null;
	readonly quota: PodaTurnQuota | null;
	/** What its session had spent when it ended, for a CLI that only says that. Records from before it lack it. */
	readonly session?: PodaSessionTotal;
	/** Which PODA did it and with which settings. Records from before it lack it, and are not compared with the rest. */
	readonly build?: PodaTurnBuild;
	/** What became of the messages that the user wrote during the turn, only when there were. */
	readonly messages?: { readonly delivered: number; readonly unconfirmed: number; readonly returned: number };
}

/** The total that a CLI gave of a whole session. Without `account` or `spent`, the turn ended without saying it. */
export interface PodaSessionTotal {
	/** `sessionKey`: the same session can be recognized, and not opened with it. */
	readonly id: string;
	/** Codex: its tokens. */
	readonly account?: TokenAccount;
	/** Claude: its cost and tokens by model. */
	readonly spent?: TurnSessionTotal;
}

export function sessionKey(session: string): string {
	return createHash("sha256").update(`poda-session:${session}`).digest("hex").slice(0, 16);
}

export interface PodaShadowChoice {
	/** The agents of the role close enough to choose between, the one asked for among them. */
	readonly among: readonly string[];
	/** The one PODA would have sent the task to. */
	readonly pick: string;
	/** The orchestrator asked for a role, not one agent: only then would PODA choose, once it is allowed to. */
	readonly byRole: boolean;
	/** 2: by the time until a good answer, when it is known how long each one takes. Records from before it chose by quality alone. */
	readonly policy?: 2;
	/** Of many draws like the one that chose, the part that chose the same: how sure PODA was. */
	readonly wins?: number;
	/** How long the one asked for and the one PODA chose usually take. What was not chosen was never seen: this is only expected. */
	readonly usualMs?: { readonly asked: number; readonly pick: number };
}

export interface PodaDelegationLedger {
	record(entry: PodaDelegationRecord): void;
	/** The recent record, oldest first. Without it, nothing is learned from the past. */
	history?(): readonly PodaDelegationRecord[];
}

const OUTCOMES: ReadonlySet<unknown> = new Set<PodaRunOutcome>(["not_started", "incomplete", "finished", "failed", "stopped", "unknown"]);
/** An old failure shorter than this may be one that never started. */
const START_FAILURE_MS = 1_000;

/** Whether its CLI counted any token. */
export const spentAny = (tokens: PodaDelegationRecord["tokens"]): boolean => (tokens?.input ?? 0) + (tokens?.output ?? 0) > 0;

/**
 * How a run ended, also for a record from before that was written, which is only read and never changed. Those said a stop, a failed
 * start and a failure the same way: one that used tokens did work and failed; one shorter than a second, without tokens and without a
 * run in idu-pi (so nothing could write an answer), did not start; of any other nobody knows.
 */
export function outcomeOf(record: PodaDelegationRecord): PodaRunOutcome {
	if (record.outcome !== undefined) return OUTCOMES.has(record.outcome) ? record.outcome : "unknown";
	if (record.ok === true) return "finished";
	if (record.ok !== false) return "unknown";
	if (spentAny(record.tokens)) return "failed";
	return !record.runId && record.durationMs !== undefined && record.durationMs < START_FAILURE_MS ? "not_started" : "unknown";
}

export function podaDelegationsPath(iduHome: string = getIduHome()): string {
	return join(podaLearningDir(iduHome), "delegations.jsonl");
}

/** The request as it is compared: case, accents and spacing do not make it another one. */
export function needKey(need: string): string {
	return need.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function needHash(need: string): string {
	return createHash("sha256").update(needKey(need)).digest("hex").slice(0, 16);
}

/**
 * The words of a request as the record keeps them: each one hashed, so that the same words can be recognized across
 * requests and none of them, a secret that no filter caught included, can be read back.
 */
export function wordHashes(words: readonly string[]): string[] {
	return words.map((word) => createHash("sha256").update(`poda-word:${word}`).digest("hex").slice(0, 10));
}

export function cleanNotes(notes: readonly string[]): string[] {
	return notes.slice(0, 6).map((note) => redactSecretsInText(note).replace(/\s+/g, " ").slice(0, 240));
}

/**
 * How much of the end of the record is read. It has to hold the 30 days that learning looks at: at 350 records a day and half a
 * kilobyte each, those are 5 MB. Read once for each process, in some 50 ms; only what was appended is read after that.
 */
const TAIL_BYTES = 8 * 1024 * 1024;
/** Records kept in memory by a cached reader: about what the tail read holds. */
const MAX_CACHED = 20_000;

/** Bytes of a file from `start` to `size`, read once. */
function readFrom(path: string, start: number, size: number): string {
	const buffer = Buffer.alloc(Math.max(0, size - start));
	const fd = openSync(path, "r");
	try {
		readSync(fd, buffer, 0, buffer.length, start);
	} finally {
		closeSync(fd);
	}
	return buffer.toString("utf8");
}

/** The records in some lines of the file. A line that is not a record, such as one half written by a run that was cut, is left out. */
function parseLines(lines: readonly string[]): PodaDelegationRecord[] {
	const records: PodaDelegationRecord[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line) as PodaDelegationRecord;
			if (record && record.v === 1 && typeof record.at === "string" && Array.isArray(record.labels)) records.push(record);
		} catch {
			// Not a record.
		}
	}
	return records;
}

/** The end of one file, whole lines only. */
function tailOf(path: string, bytes: number): PodaDelegationRecord[] {
	if (bytes <= 0 || !existsSync(path)) return [];
	const size = statSync(path).size;
	const start = Math.max(0, size - bytes);
	// From the byte before: if it ends a line, the first piece is empty; otherwise it is the cut end of a line. Both go.
	const lines = readFrom(path, Math.max(0, start - 1), size).split("\n");
	if (start > 0) lines.shift();
	return parseLines(lines);
}

/**
 * The end of the record, oldest first: the file, and the part set aside when it grew too long, so that learning does not
 * start over then. Never throws.
 */
export function readPodaDelegations(path: string = podaDelegationsPath()): PodaDelegationRecord[] {
	try {
		const size = existsSync(path) ? statSync(path).size : 0;
		return [...tailOf(`${path}.1`, TAIL_BYTES - size), ...tailOf(path, TAIL_BYTES)];
	} catch {
		return [];
	}
}

/**
 * The days that the part of the record that is read goes back, when it is not all there is; null when nothing is left out. A record set
 * aside is replaced by the next one, so with one full the past before it may be gone too. Never throws.
 */
export function podaHistoryDays(nowMs: number = Date.now(), path: string = podaDelegationsPath(), bytes: number = TAIL_BYTES): number | null {
	try {
		const sizeOf = (file: string): number => (existsSync(file) ? statSync(file).size : 0);
		if (sizeOf(path) + sizeOf(`${path}.1`) <= bytes) return null;
		const first = [...tailOf(`${path}.1`, bytes - sizeOf(path)), ...tailOf(path, bytes)][0];
		const at = first ? Date.parse(first.at) : Number.NaN;
		return Number.isFinite(at) ? Math.max(0, (nowMs - at) / 86_400_000) : 0;
	} catch {
		return null;
	}
}

/**
 * The record read once and then only what was appended since: a listing or a finished run does not parse megabytes each
 * time. A file that got shorter was set aside, and is read again whole.
 */
export function cachedDelegations(path: string): { read(): readonly PodaDelegationRecord[] } {
	let known: { size: number; records: PodaDelegationRecord[]; partial: string } | null = null;
	return {
		read: () => {
			try {
				const size = existsSync(path) ? statSync(path).size : 0;
				if (!known || size < known.size) {
					known = { size, records: readPodaDelegations(path), partial: "" };
					return known.records;
				}
				if (size > known.size) {
					const lines = (known.partial + readFrom(path, known.size, size)).split("\n");
					const partial = lines.pop() ?? "";
					known.records.push(...parseLines(lines));
					if (known.records.length > MAX_CACHED) known.records.splice(0, known.records.length - MAX_CACHED);
					known.size = size;
					known.partial = partial;
				}
				return known.records;
			} catch {
				return known?.records ?? [];
			}
		},
	};
}

/** A file this long is set aside as `.1`, replacing the one set aside before: the record keeps the recent past only. */
export const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

/** A ledger in a file. Writing never fails the delegation: a record lost is better than a turn lost. */
export function filePodaDelegationLedger(path: string = podaDelegationsPath()): PodaDelegationLedger {
	const cached = cachedDelegations(path);
	return {
		record: (entry) => {
			try {
				mkdirSync(dirname(path), { recursive: true });
				try {
					if (statSync(path).size > MAX_LEDGER_BYTES) renameSync(path, `${path}.1`);
				} catch {
					// Not there yet.
				}
				appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
			} catch {
				// Not learning from one run is better than failing it.
			}
		},
		history: () => cached.read(),
	};
}
