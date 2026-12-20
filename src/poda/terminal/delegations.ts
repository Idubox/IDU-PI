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

/** Why a delegation teaches something without anyone saying it. */
export type PodaDelegationLabel =
	/** The same request was already answered in this turn. */
	| "repeat"
	/** Answered from PODA's memory: no agent was needed. */
	| "recall"
	/** The task asks for changes while writing was off. */
	| "changes_while_write_off"
	/** idu-pi gave the run to another agent: the one chosen had no quota or was blocked. */
	| "rerouted"
	/** The run spent several times what runs of its role on its CLI usually spend: the pellizco. */
	| "overconsumed"
	/** An auditor that found problems in the work of another agent. */
	| "defects"
	/** The user's next message said the turn's result was wrong. */
	| "corrected";

export interface PodaDelegationRecord {
	readonly v: 1;
	readonly at: string;
	/**
	 * `run`: an agent worked. `held`: PODA answered and no agent started. `correction`: the user said the result of the turn
	 * in `parent` was wrong; which run that blames is decided when the record is read (`correctedRun`).
	 */
	readonly kind: "run" | "held" | "correction";
	/** The screen and turn of PODA that asked; for a correction, the turn it corrects. */
	readonly parent: string | null;
	/** What the orchestrator named, and the slot it became. */
	readonly asked: string;
	readonly slot: string | null;
	/** Hashes of the words that tell tasks apart (`wordHashes`), never the words. */
	readonly words: readonly string[];
	readonly needHash: string;
	readonly files: number;
	readonly allowWrite: boolean;
	readonly labels: readonly PodaDelegationLabel[];
	/** Only for runs. */
	readonly runId?: string | null;
	readonly ranSlot?: string;
	readonly harness?: string;
	readonly model?: string;
	readonly ok?: boolean;
	readonly durationMs?: number;
	readonly tokens?: { readonly input: number | null; readonly output: number | null } | null;
	readonly delivered?: readonly string[];
	/** What idu-pi said on the way, cut and without secrets. */
	readonly notes?: readonly string[];
	/** The agent could write in the folder: its work is what an audit afterwards is about. */
	readonly wrote?: boolean;
	/** For an audit: the run of the work it reviewed, and the problems it reported in it. */
	readonly audited?: string;
	readonly defects?: number;
	/** Where agents of the role were close: the one PODA would have chosen. Recorded only, never acted on (shadow mode). */
	readonly shadow?: PodaShadowChoice;
}

export interface PodaShadowChoice {
	/** The agents of the role close enough to choose between, the one asked for among them. */
	readonly among: readonly string[];
	/** The one PODA would have sent the task to. */
	readonly pick: string;
	/** The orchestrator asked for a role, not one agent: only then would PODA choose, once it is allowed to. */
	readonly byRole: boolean;
}

export interface PodaDelegationLedger {
	record(entry: PodaDelegationRecord): void;
	/** The recent record, oldest first. Without it, nothing is learned from the past. */
	history?(): readonly PodaDelegationRecord[];
}

export function podaDelegationsPath(iduHome: string = getIduHome()): string {
	return join(iduHome, "poda", "delegations.jsonl");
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

/** How much of the end of the record is read: the recent past is what counts. */
const TAIL_BYTES = 2 * 1024 * 1024;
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
