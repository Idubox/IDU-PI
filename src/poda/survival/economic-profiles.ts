/**
 * PODA survival - five example profiles of what an operator may tolerate.
 *
 * They are data to copy and edit, not recommended values: each one shows how a
 * different priority is written. A result that uses them says so.
 */
import type { PodaEconomicProfile } from "./economic-acceptability.js";

const example = (id: string, preferences: Omit<PodaEconomicProfile, "id" | "provenance">): PodaEconomicProfile =>
	Object.freeze({ id, provenance: "example" as const, ...preferences });

export const PODA_ECONOMIC_PROFILES: readonly PodaEconomicProfile[] = Object.freeze([
	/** Spends little, and accepts to finish later. */
	example("economic", {
		tolerances: { completionProbability: { absolute: 0.05 }, newTokens: { relativePct: 10 }, totalMinutes: { relativePct: 200 }, interventions: { absolute: 1 } },
		trades: [],
	}),
	/** Finishes early, and pays for it up to a limit for each minute. */
	example("time", {
		tolerances: { completionProbability: { absolute: 0.05 }, newTokens: { relativePct: 25 }, totalMinutes: { relativePct: 10 }, interventions: { absolute: 0 } },
		trades: [{ pay: "newTokens", gain: "totalMinutes", maxPerUnit: 20_000 }],
	}),
	/** Does not lose work or stop for a person. */
	example("continuity", {
		tolerances: { completionProbability: { absolute: 0 }, progressLossRisk: { absolute: 0 }, newTokens: { relativePct: 150 }, totalMinutes: { relativePct: 150 }, interventions: { absolute: 0 } },
		trades: [],
	}),
	example("balanced", {
		tolerances: { completionProbability: { absolute: 0.05 }, newTokens: { relativePct: 40 }, totalMinutes: { relativePct: 40 }, interventions: { absolute: 0 } },
		trades: [],
	}),
	/** Keeps the quotas, even if the mission stops and somebody continues another day. */
	example("quota_saver", {
		tolerances: { completionProbability: { absolute: 1 }, newTokens: { relativePct: 5 }, totalMinutes: { relativePct: 1000 }, interventions: { absolute: 2 } },
		trades: [],
	}),
]);
