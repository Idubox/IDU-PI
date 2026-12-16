/**
 * PODA survival - one account of everything a mission spent, whoever answered.
 *
 * Failed attempts, migrations and lost cache are in the same total as the useful
 * work. `poda-budget-ledger.ts` stays the durable ledger of each mission; this
 * one adds the split by destination that a migration needs.
 */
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
	/** Every session opened at another destination, also one that was closed at once. */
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
export const isPodaTime = (time: string): boolean =>
	/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(time) && Number.isFinite(Date.parse(time));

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
