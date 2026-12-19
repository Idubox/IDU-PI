/**
 * PODA survival - figures of a finished mission, to study how the provider and
 * the controller behaved. It reads `mission-result.json` and changes nothing. A
 * figure that was not recorded is null.
 */
import type { PodaV01MissionResult } from "../p07-5-mission-runtime.js";
import { P07_SERVICE_WINDOW_PROVENANCE } from "../p07-policy.js";
import { podaProviderSamplesFromBrokerRecords } from "./broker-samples.js";
import {
	createPodaProviderHealth,
	median,
	PODA_DEFAULT_HEALTH_PROFILE,
	podaSampleTokensPerSecond,
	recordPodaProviderSample,
	viewPodaProviderHealth,
	type PodaProviderTarget,
} from "./provider-health.js";
import { summarizePodaReservations, viewPodaReservation } from "./reservation-state.js";

const known = (values: readonly (number | null | undefined)[]): number[] =>
	values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
const round = (value: number | null): number | null => (value === null ? null : Math.round(value * 100) / 100);
const count = (values: readonly string[]): Record<string, number> => {
	const counts: Record<string, number> = {};
	for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
	return counts;
};

export function buildPodaMissionMetrics(result: PodaV01MissionResult, target: PodaProviderTarget) {
	const records = result.broker.requests;
	const samples = podaProviderSamplesFromBrokerRecords(records as Parameters<typeof podaProviderSamplesFromBrokerRecords>[0]);
	const observed = records.filter((record) => viewPodaReservation(record).state === "confirmed");
	let health = createPodaProviderHealth(target);
	const healthTimeline = samples.map((sample) => {
		health = recordPodaProviderSample(health, sample, PODA_DEFAULT_HEALTH_PROFILE);
		return { at: sample.at, outcome: sample.outcome, status: viewPodaProviderHealth(health, sample.at, PODA_DEFAULT_HEALTH_PROFILE).status };
	});
	const { usage } = result.ledger;
	const units = result.workUnits ?? null;
	const satisfied = units?.filter((unit) => unit.status === "satisfied").length ?? null;
	const reservations = summarizePodaReservations(records);
	const attempts = result.supervisedCycle?.attempts ?? [];
	return {
		schemaVersion: 1 as const,
		missionId: result.missionId,
		status: result.status,
		evidence: result.broker.upstreamMode === "real_provider" ? ("real_provider" as const) : ("simulated_provider" as const),
		provenance: P07_SERVICE_WINDOW_PROVENANCE,
		work: {
			units: units?.map(({ workUnitId, status }) => ({ workUnitId, status })) ?? null,
			satisfiedUnits: satisfied,
			newTokensPerSatisfiedUnit: satisfied ? Math.round(usage.newTokens / satisfied) : null,
			corrections: result.supervisedCycle?.correctionsGenerated ?? null,
			attemptsWithProgress: attempts.filter((attempt) => attempt.verifiableProgress).length,
			attempts: attempts.length,
			stopReason: result.supervisedCycle?.stopReason ?? null,
		},
		budget: {
			grossTokens: usage.grossTokens,
			newTokens: usage.newTokens,
			turns: usage.turnsStarted,
			generativeProcesses: usage.generativeProcesses,
			capViolations: result.ledger.capViolations,
			unconfirmedNewTokens: reservations.unconfirmedNewTokens,
			requestsByReservationState: reservations.byState,
		},
		provider: {
			target,
			requests: records.length,
			medianTimeToFirstTokenMs: round(median(known(samples.map((sample) => sample.timeToFirstTokenMs)))),
			medianTokensPerSecond: round(median(known(samples.map(podaSampleTokensPerSecond)))),
			longestStreamGapMs: known(samples.map((sample) => sample.longestStreamGapMs)).sort((a, b) => b - a)[0] ?? null,
			healthTimeline,
			quotaSpentPp: result.billing ? { fiveHour: result.billing.cumulative5hPp, weekly: result.billing.cumulativeWeeklyPp } : null,
			observedModels: [...new Set(records.flatMap((record) => record.observedIdentity?.model ?? []))],
		},
		context: {
			inputTokensByRequest: observed.map((record) => record.usage?.input ?? null),
			cachedTokensByRequest: observed.map((record) => record.usage?.cached ?? null),
			medianBytesPerInputToken: round(
				median(known(observed.map((record) => (record.bodyBytes && record.usage?.input ? record.bodyBytes / record.usage.input : null)))),
			),
			medianReservationOverUse: round(
				median(known(observed.map((record) => (record.reservation && record.usage?.newTokens ? record.reservation.newTokens / record.usage.newTokens : null)))),
			),
		},
		controller: {
			preventivePauses: result.preventivePause?.pauses.length ?? null,
			pausesByTrigger: count(records.flatMap((record) => record.preventivePause?.triggers ?? [])),
			freshSessionsAfterPause: result.preventivePause?.freshSessionsAfterPause ?? null,
			contextDecisions: count((result.contextAdministration?.decisions ?? []).map((decision) => decision.action)),
			checkpoints: result.contextAdministration?.checkpoints.length ?? null,
			stagnationMax: Math.max(0, ...attempts.map((attempt) => attempt.stagnationStreak)),
		},
		limits: [
			"one mission describes what happened: it proves no cause and changes no policy",
			"the service window is not pinned to a revision",
			...(result.billing ? ["the quota figures are of the whole account and may include other work"] : []),
		],
	};
}
