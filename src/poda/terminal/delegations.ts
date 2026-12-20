/**
 * PODA's record of every delegation: what was asked, of whom, what came back and what it cost, joined to idu-pi's run by its
 * id. One JSON object a line, appended. It is what PODA learns from: each decider reads the part it needs.
 *
 * The request itself is never kept: only its words that can tell tasks apart (secrets left out) and a hash, so that the same
 * request asked again can be recognized.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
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
	| "rerouted";

export interface PodaDelegationRecord {
	readonly v: 1;
	readonly at: string;
	/** `run`: an agent worked. `held`: PODA answered and no agent started. */
	readonly kind: "run" | "held";
	/** The screen and turn of PODA that asked. */
	readonly parent: string | null;
	/** What the orchestrator named, and the slot it became. */
	readonly asked: string;
	readonly slot: string | null;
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
}

export interface PodaDelegationLedger {
	record(entry: PodaDelegationRecord): void;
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

export function cleanNotes(notes: readonly string[]): string[] {
	return notes.slice(0, 6).map((note) => redactSecretsInText(note).replace(/\s+/g, " ").slice(0, 240));
}

/** A file this long is set aside as `.1`, replacing the one set aside before: the record keeps the recent past only. */
export const MAX_LEDGER_BYTES = 8 * 1024 * 1024;

/** A ledger in a file. Writing never fails the delegation: a record lost is better than a turn lost. */
export function filePodaDelegationLedger(path: string = podaDelegationsPath()): PodaDelegationLedger {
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
	};
}
