/**
 * PODA survival - one account of everything a mission spent, whoever answered.
 *
 * Failed attempts, migrations and lost cache are in the same total as the useful
 * work. `poda-budget-ledger.ts` stays the durable ledger of each mission; this
 * one adds the split by destination that a migration needs, and its own file.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeTextAtomic } from "../../json-file.js";

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export interface PodaProviderAttempt {
	readonly at: string;
	readonly destinationId: string;
	readonly kind: "work" | "failed_attempt" | "migration_rebuild" | "compaction";
	readonly unitId: string | null;
	readonly grossTokens: number;
	readonly newTokens: number;
	/** `reservation`: the provider never confirmed the use, so the whole reservation counts. */
	readonly source: "observed" | "reservation";
	readonly additionalUsd: number;
}

export interface PodaMigrationRecord {
	readonly at: string;
	readonly destinationId: string;
}

export interface PodaSurvivalLedger {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
	readonly attempts: readonly PodaProviderAttempt[];
	/** Every session that was going to open at another destination, also one that failed. */
	readonly migrations: readonly PodaMigrationRecord[];
}

export function createPodaSurvivalLedger(params: {
	readonly missionId: string;
	readonly maxGrossTokens: number;
	readonly maxNewTokens: number;
}): PodaSurvivalLedger {
	return { schemaVersion: 1, ...params, attempts: [], migrations: [] };
}

/** A date without its zone depends on the computer that reads it, so it is not accepted. */
export function isPodaTime(time: unknown): boolean {
	const day = typeof time === "string" ? /^(\d{4}-\d\d-\d\d)T.*(?:Z|[+-]\d\d:\d\d)$/.exec(time)?.[1] : undefined;
	if (!day || !Number.isFinite(Date.parse(time as string))) return false;
	// The parser moves February 30 to March instead of refusing it.
	return new Date(`${day}T00:00:00Z`).toISOString().startsWith(day);
}

/**
 * Keeps the account on disk. A restart has to read it back, so the migrations and
 * the tokens already used stay used. An account can only grow.
 */
export function savePodaSurvivalLedger(path: string, ledger: PodaSurvivalLedger): void {
	if (existsSync(path)) {
		const saved = readPodaSurvivalLedger(path, ledger.missionId);
		for (const field of ["attempts", "migrations"] as const) {
			if (JSON.stringify(ledger[field].slice(0, saved[field].length)) !== JSON.stringify(saved[field])) {
				throw new Error(`the account of ${ledger.missionId} on disk has ${field} that this one lost`);
			}
		}
	}
	writeTextAtomic(path, `${JSON.stringify({ sha256: digest(ledger), ledger })}\n`);
}

/** A missing or damaged account is an error: a new one would give everything back. */
export function readPodaSurvivalLedger(path: string, missionId: string): PodaSurvivalLedger {
	const { sha256, ledger } = JSON.parse(readFileSync(path, "utf8")) as { sha256: string; ledger: PodaSurvivalLedger };
	if (digest(ledger) !== sha256 || ledger.schemaVersion !== 1) throw new Error(`the account in ${path} is damaged`);
	if (ledger.missionId !== missionId) throw new Error(`the account in ${path} belongs to another mission`);
	return ledger;
}

/** Spent tokens are recorded even above a cap: hiding them would be worse. */
export function recordPodaProviderAttempt(ledger: PodaSurvivalLedger, attempt: PodaProviderAttempt): PodaSurvivalLedger {
	for (const value of [attempt.grossTokens, attempt.newTokens]) {
		if (!Number.isSafeInteger(value) || value < 0) throw new Error("attempt tokens must be non-negative integers");
	}
	if (!(attempt.additionalUsd >= 0)) throw new Error("additional spend must be zero or more");
	return { ...ledger, attempts: [...ledger.attempts, attempt] };
}

export function summarizePodaSurvivalLedger(ledger: PodaSurvivalLedger) {
	const sum = (attempts: readonly PodaProviderAttempt[]) => ({
		attempts: attempts.length,
		grossTokens: attempts.reduce((total, attempt) => total + attempt.grossTokens, 0),
		newTokens: attempts.reduce((total, attempt) => total + attempt.newTokens, 0),
		additionalUsd: attempts.reduce((total, attempt) => total + attempt.additionalUsd, 0),
	});
	const by = <K extends string>(key: (attempt: PodaProviderAttempt) => K) =>
		Object.fromEntries(
			[...new Set(ledger.attempts.map(key))].map((value) => [value, sum(ledger.attempts.filter((attempt) => key(attempt) === value))]),
		) as Partial<Record<K, ReturnType<typeof sum>>>;
	const total = sum(ledger.attempts);
	return {
		total,
		byDestination: by((attempt) => attempt.destinationId),
		byKind: by((attempt) => attempt.kind),
		remainingGrossTokens: Math.max(0, ledger.maxGrossTokens - total.grossTokens),
		remainingNewTokens: Math.max(0, ledger.maxNewTokens - total.newTokens),
		overBudget: total.grossTokens > ledger.maxGrossTokens || total.newTokens > ledger.maxNewTokens,
	};
}
