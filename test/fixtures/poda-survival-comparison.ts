/**
 * Compares the strategies of each simulated mission one by one, under the same
 * hard restrictions, and asks five profiles which result they would accept.
 *
 * Four arms, so that each difference has one possible origin:
 * - today:      one provider, and the quota reserve is only recorded;
 * - restricted: the same, and it stops before using a protected reserve;
 * - adaptive:   one provider with the survival modules, so it retries and waits;
 * - survival:   the same modules, and it may also migrate.
 */
import {
	analyzePodaSensitivity,
	evaluatePodaAcceptability,
	PODA_HARD_RESTRICTIONS,
	type PodaEconomicOption,
} from "../../src/poda/survival/economic-acceptability.js";
import { PODA_ECONOMIC_PROFILES } from "../../src/poda/survival/economic-profiles.js";
import type { PodaQuotaProfile } from "../../src/poda/survival/quota-state.js";
import { simIso, simulatePodaMission, type SimFault, type SimProvider, type SimResult, type SimScenario } from "./poda-survival-simulator.js";

export const ARMS = ["today", "restricted", "adaptive", "survival"] as const;
export type Arm = (typeof ARMS)[number];
export type Arms = Readonly<Record<Arm, SimResult>>;

export const COMPARISON_GROUPS = [
	"finished_by_both",
	"finished_only_by_survival",
	"stopping_was_right",
	"migration_worsened_time",
	"migration_avoided_losing_work",
	"protected_reserve_preserved",
	/** Not asked for, and needed: retrying or waiting was enough, without another provider. */
	"finished_by_the_modules_alone",
] as const;
export type ComparisonGroup = (typeof COMPARISON_GROUPS)[number];

export async function runArms(scenario: SimScenario): Promise<Arms> {
	const alone = { ...scenario, providers: scenario.providers.slice(0, 1) };
	return {
		today: await simulatePodaMission(scenario, "single_provider"),
		restricted: await simulatePodaMission(scenario, "single_restricted"),
		adaptive: await simulatePodaMission(alone, "survival"),
		survival: await simulatePodaMission(scenario, "survival"),
	};
}

/** The quota was read and its reserve was used. A quota that nobody knew proves nothing. */
const usedReserve = (result: SimResult): boolean => result.violations.some((entry) => /reserve .* was used/.test(entry));
const done = (result: SimResult): boolean => result.ended === "completed" && result.violations.length === 0;

/** A mission can be in several groups: they answer different questions. */
export function groupsOf({ today, restricted, adaptive, survival }: Arms): readonly ComparisonGroup[] {
	const moved = survival.migrations.length > 0;
	const oneProvider = [restricted, adaptive].filter(done);
	const groups: [ComparisonGroup, boolean][] = [
		["finished_by_both", done(survival) && done(restricted)],
		["finished_only_by_survival", done(survival) && oneProvider.length === 0],
		["finished_by_the_modules_alone", done(adaptive) && !done(restricted)],
		// Nobody finished inside the limits, so going on would have spent without finishing.
		["stopping_was_right", !done(survival) && oneProvider.length === 0],
		["migration_worsened_time", moved && oneProvider.some((result) => result.totalSeconds < survival.totalSeconds)],
		// With the same modules and without another provider, the work would have stopped.
		["migration_avoided_losing_work", moved && done(survival) && oneProvider.length === 0],
		["protected_reserve_preserved", usedReserve(today) && !usedReserve(survival)],
	];
	return groups.filter(([, holds]) => holds).map(([group]) => group);
}

/** What each arm really gave in the simulation. Minutes of a person are not simulated. */
export function optionOf(arm: Arm, result: SimResult, units: number): PodaEconomicOption {
	const broken = result.violations.join("; ");
	return {
		id: arm,
		description: result.reasons.join("; ") || result.ended,
		account: "simulated",
		restrictions: Object.fromEntries(
			PODA_HARD_RESTRICTIONS.map((name) => [
				name,
				name === "protected_reserves" ? { holds: usedReserve(result) ? false : broken === "" ? true : null, evidence: broken || "no reserve was used" } : { holds: true, evidence: "kept by the simulator" },
			]),
		),
		values: {
			grossTokens: result.grossTokens,
			newTokens: result.newTokens,
			totalMinutes: result.totalSeconds / 60,
			waitingMinutes: result.waitSeconds / 60,
			humanMinutes: null,
			interventions: result.interventions,
			completionProbability: result.verifiedUnits / units,
			expectedQuality: result.quality,
			corrections: result.corrections,
			// It stopped and left no capsule: somebody would have to rebuild what it knew.
			progressLossRisk: result.ended === "stopped" && !result.capsuleSaved ? 1 : 0,
			rebuildNewTokens: result.rebuildNewTokens,
			providerChanges: result.migrations.length,
			additionalUsd: 0,
		},
	};
}

export function profilesOf(arms: Arms, units: number) {
	const options = ARMS.map((arm) => optionOf(arm, arms[arm], units));
	return PODA_ECONOMIC_PROFILES.map((profile) => {
		const { action, optionId, options: assessed } = evaluatePodaAcceptability({ options, profile });
		const { stable, changes } = analyzePodaSensitivity({ options, profile, toleranceFactors: [0.5, 2] });
		const tied = options.filter((option) => {
			const chosen = options.find((entry) => entry.id === optionId);
			return chosen && option !== chosen && JSON.stringify(option.values) === JSON.stringify(chosen.values);
		});
		return {
			profile: profile.id,
			action,
			arm: optionId as Arm | null,
			sameResult: tied.map((option) => option.id as Arm),
			stable,
			changes,
			classes: Object.fromEntries(assessed.map((entry) => [entry.optionId, entry.class])),
		};
	});
}

/** Small known generator, so a case can be repeated from its seed. */
function randomOf(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

const QUOTA = (accountKey: string, reservePct: number): PodaQuotaProfile => ({
	schemaVersion: 1,
	id: `drawn/${accountKey}`,
	provider: accountKey,
	accountKey,
	windows: [{ id: "5h", kind: "fixed", percentMeaning: "remaining", meaningEvidence: "simulated", reservePct }],
	maxAgeSeconds: 600,
	unknownPolicy: "refuse",
	requiredWindows: ["5h"],
});

/**
 * A mission drawn from its seed. The conditions are drawn before anybody looks at
 * a result, and no value of a profile or of the router comes from here.
 */
export function drawScenario(seed: number): { readonly scenario: SimScenario; readonly units: number } {
	const random = randomOf(seed);
	const between = (low: number, high: number): number => Math.round(low + random() * (high - low));
	const chance = (share: number): boolean => random() < share;
	const units = between(2, 10);
	const providers = Array.from({ length: between(1, 3) }, (_, index): SimProvider => {
		const id = ["a", "b", "c"][index]!;
		const speed = between(40, 250);
		const slowFrom = between(1, 40);
		const slow = chance(0.3) ? between(10, 60) : speed;
		const failFrom = between(1, 30);
		const failUntil = failFrom + (chance(0.5) ? between(1, 4) : 10_000);
		const fails = chance(index === 0 ? 0.6 : 0.3);
		const kind = between(0, 5);
		const fault: SimFault =
			kind === 0
				? { kind: "disconnect" }
				: kind === 1
					? { kind: "timeout" }
					: kind === 2
						? { kind: "crash", afterWrite: chance(0.5) }
						: { kind: "http", status: [429, 503, 500][kind - 3]!, ...(kind === 3 ? { retryAfterMs: between(1, 1200) * 1000 } : {}) };
		const left = between(5, 100);
		const perRequest = between(0, 4);
		const hasQuota = chance(0.5);
		return {
			id,
			speed: ({ request }) => (request >= slowFrom ? slow : speed),
			fault: ({ request }) => (fails && request >= failFrom && request < failUntil ? fault : null),
			...(chance(0.3) ? { model: "lab/m2" } : {}),
			...(index > 0 && chance(0.15) ? { authorized: false } : {}),
			...(hasQuota
				? {
						quotaProfile: QUOTA(id, between(5, 30)),
						quota: ({ seconds, request }) => [
							{
								accountKey: id,
								capturedAt: simIso(seconds),
								stale: false,
								windows: [{ id: "5h", reportedPct: Math.max(0, left - request * perRequest), resetsAt: simIso(4 * 3600) }],
								credits: [],
								unknownReason: null,
							},
						],
					}
				: {}),
		};
	});
	return {
		units,
		scenario: {
			units,
			providers,
			requestsPerUnit: between(2, 8),
			outputPerRequest: between(200, 2500),
			growthPerRequest: between(100, 1500),
			startContextTokens: between(2000, 8000),
			capsuleContextTokens: between(2000, 8000),
			maxGrossTokens: between(300_000, 3_000_000),
			maxNewTokens: between(60_000, 900_000),
			...(chance(0.3) ? { deadlineSeconds: between(120, 2400) } : {}),
		},
	};
}
