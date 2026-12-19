/** The 28 offline scenarios of the survival plan, with what each one must show. */
import type { PodaQuotaObservation, PodaQuotaProfile } from "../../src/poda/survival/quota-state.js";
import {
	simIso,
	type SimMoment,
	type SimProvider,
	type SimResult,
	type SimScenario,
} from "./poda-survival-simulator.js";

type Fact = readonly [text: string, holds: boolean];

export interface SurvivalScenario {
	readonly id: number;
	readonly title: string;
	readonly scenario: SimScenario;
	readonly expect: (survival: SimResult, single: SimResult) => readonly Fact[];
}

const provider = (id: string, extra: Partial<SimProvider> = {}): SimProvider => ({ id, speed: () => 200, ...extra });
const http = (status: number, extra: object = {}) => ({ kind: "http" as const, status, ...extra });
const HOUR = 3600;
const quotaProfile = (accountKey: string): PodaQuotaProfile => ({
	schemaVersion: 1,
	id: `sim/${accountKey}`,
	provider: accountKey,
	accountKey,
	windows: [
		{ id: "5h", kind: "fixed", percentMeaning: "remaining", meaningEvidence: "simulated", reservePct: 10 },
		{ id: "week", kind: "fixed", percentMeaning: "remaining", meaningEvidence: "simulated", reservePct: 20 },
		{ id: "month", kind: "fixed", percentMeaning: "remaining", meaningEvidence: "simulated", reservePct: 10 },
	],
	maxAgeSeconds: 600,
	unknownPolicy: "refuse",
	requiredWindows: ["5h", "week", "month"],
});
interface Left {
	readonly h5?: number;
	readonly week?: number;
	readonly month?: number;
	readonly monthReset?: number;
}
const reading = (accountKey: string, seconds: number, left: Left): PodaQuotaObservation => ({
	accountKey,
	capturedAt: simIso(seconds),
	stale: false,
	windows: [
		{ id: "5h", reportedPct: left.h5 ?? 80, resetsAt: simIso(3 * HOUR) },
		{ id: "week", reportedPct: left.week ?? 80, resetsAt: simIso(72 * HOUR) },
		{ id: "month", reportedPct: left.month ?? 80, resetsAt: simIso(left.monthReset ?? 20 * 24 * HOUR) },
	],
	credits: [],
	unknownReason: null,
});
const withQuota = (
	id: string,
	left: (moment: SimMoment) => Left = () => ({}),
	extra: Partial<SimProvider> = {},
): SimProvider =>
	provider(id, {
		quotaProfile: quotaProfile(id),
		quota: (moment) => [reading(id, moment.seconds, left(moment))],
		...extra,
	});
/** Three hourly readings, so the rate of use is known. */
const steady = (id: string, perHour: number, left: Left): Partial<SimProvider> => ({
	quota: ({ seconds }) =>
		[2, 1, 0].map((ago) => reading(id, seconds - ago * HOUR, { ...left, month: left.month! + ago * perHour })),
});

const downFrom =
	(first: number, until = Number.POSITIVE_INFINITY) =>
	({ request }: SimMoment) =>
		request >= first && request < until ? http(503) : null;

const finished = (result: SimResult, units = 3): Fact => [
	"it finishes every unit",
	result.ended === "completed" && result.verifiedUnits === units,
];
const moved = (result: SimResult, ...to: string[]): Fact => [
	`it migrates to ${to.join(", ") || "nobody"}`,
	result.migrations.map((entry) => entry.to).join() === to.join(),
];
const stopped = (result: SimResult, reason: RegExp): Fact => [
	`${result.strategy} stops because of ${reason}`,
	result.ended === "stopped" && reason.test(result.reasons.join("; ")),
];
const refused = (result: SimResult, reason: RegExp): Fact => [
	`an alternative is refused because of ${reason}`,
	result.decisions.some((decision) => decision.rejected.some((entry) => reason.test(entry.reasons.join("; ")))),
];

export const SURVIVAL_SCENARIOS: readonly SurvivalScenario[] = [
	{
		id: 1,
		title: "Healthy provider",
		scenario: { providers: [provider("a"), provider("b")] },
		expect: (s, single) => [
			finished(s),
			moved(s),
			["it costs the same as one provider", s.newTokens === single.newTokens && s.totalSeconds === single.totalSeconds],
		],
	},
	{
		id: 2,
		title: "Sustained fall from 223 to 50 tok/s",
		scenario: {
			units: 10,
			outputPerRequest: 3000,
			maxGrossTokens: 5_000_000,
			maxNewTokens: 1_500_000,
			providers: [provider("a", { speed: ({ request }) => (request < 10 ? 223 : 50) }), provider("b")],
		},
		expect: (s, single) => [finished(s, 10), moved(s, "b"), ["it takes less time", s.totalSeconds < single.totalSeconds]],
	},
	{
		id: 3,
		title: "One slow answer",
		scenario: {
			units: 4,
			providers: [provider("a", { speed: ({ request }) => (request === 8 ? 20 : 223) }), provider("b")],
		},
		expect: (s) => [finished(s, 4), moved(s)],
	},
	{
		id: 4,
		title: "Repeated 429",
		scenario: {
			providers: [
				provider("a", { fault: ({ request }) => (request >= 5 ? http(429, { retryAfterMs: 600_000 }) : null) }),
				provider("b"),
			],
		},
		expect: (s, single) => [
			finished(s),
			moved(s, "b"),
			["it does not insist", s.retries === 0],
			stopped(single, /rate_limited/),
		],
	},
	{
		id: 5,
		title: "Repeated 503",
		scenario: { providers: [provider("a", { fault: downFrom(5) }), provider("b")] },
		expect: (s, single) => [
			finished(s),
			moved(s, "b"),
			["it retries twice and no more", s.retries === 2],
			stopped(single, /transient/),
		],
	},
	{
		id: 6,
		title: "Disconnection while streaming",
		scenario: {
			providers: [provider("a", { fault: ({ request }) => (request === 5 ? { kind: "disconnect" } : null) }), provider("b")],
		},
		expect: (s, single) => [finished(s), moved(s), ["one retry is enough", s.retries === 1], stopped(single, /transient/)],
	},
	{
		id: 7,
		title: "Crash after the tool had written the file",
		scenario: {
			providers: [provider("a", { fault: ({ request }) => (request === 7 ? { kind: "crash", afterWrite: true } : null) })],
		},
		expect: (s) => [
			finished(s),
			moved(s),
			["the write is not repeated", s.duplicatesAvoided === 1 && s.duplicatedWrites === 0],
		],
	},
	{
		id: 8,
		title: "Alternative with the same nominal model",
		scenario: {
			providers: [provider("a", { fault: downFrom(5) }), provider("c", { model: "lab/m2", speed: () => 900 }), provider("b")],
		},
		expect: (s) => [
			finished(s),
			moved(s, "b"),
			["the revision is not claimed", s.migrations[0]?.relation === "same_model_unverified_revision"],
		],
	},
	{
		id: 9,
		title: "Alternative with another model",
		scenario: { providers: [provider("a", { fault: downFrom(5) }), provider("b", { model: "lab/m2" })] },
		expect: (s) => [
			finished(s),
			moved(s, "b"),
			["it is named as another model", s.migrations[0]?.relation === "other_compatible_model"],
		],
	},
	{
		id: 10,
		title: "Reasoning effort that the alternative cannot give",
		scenario: {
			effortMustMatch: true,
			providers: [
				provider("a", { fault: downFrom(5) }),
				provider("b", { effort: "high", capabilities: { efforts: ["high"] } }),
				provider("c", { model: "lab/m2" }),
			],
		},
		expect: (s) => [finished(s), moved(s, "c"), refused(s, /needs the effort off/)],
	},
	{
		id: 11,
		title: "Migration that loses the cache",
		scenario: { capsuleContextTokens: 6000, providers: [provider("a", { fault: downFrom(9) }), provider("b")] },
		expect: (s) => [finished(s), moved(s, "b"), ["the rebuild is paid once and shown", s.rebuildNewTokens === 6000]],
	},
	{
		id: 12,
		title: "Every provider unavailable",
		scenario: {
			deadlineSeconds: 120,
			providers: [
				provider("a", { fault: downFrom(5) }),
				provider("b", { fault: ({ request }) => (request >= 1 ? http(401) : null) }),
			],
		},
		expect: (s) => [
			["it stops and keeps the work", s.ended === "stopped" && s.capsuleSaved && s.verifiedUnits >= 1],
			["nothing is repeated without end", s.retries <= 4],
		],
	},
	{
		id: 13,
		title: "The first provider recovers",
		scenario: { units: 6, providers: [provider("a", { fault: downFrom(5, 8) }), provider("b")] },
		expect: (s) => [finished(s, 6), moved(s, "b")],
	},
	{
		id: 14,
		title: "Speed that goes up and down",
		scenario: {
			units: 10,
			maxMigrations: 5,
			providers: ["a", "b"].map((id) =>
				provider(id, { speed: ({ request }) => (Math.floor(request / 2) % 2 ? 60 : 223) }),
			),
		},
		expect: (s) => [finished(s, 10), moved(s)],
	},
	{
		id: 15,
		title: "Five-hour window spent",
		scenario: { providers: [withQuota("a", ({ request }) => ({ h5: request >= 5 ? 0 : 60 })), withQuota("b")] },
		expect: (s) => [finished(s), moved(s, "b")],
	},
	{
		id: 16,
		title: "Weekly reserve not enough",
		scenario: {
			providers: [
				withQuota("a", ({ request }) => ({ week: request >= 5 ? 19 : 40 })),
				withQuota("b", () => ({ week: 15 })),
				withQuota("c", () => ({}), { model: "lab/m2" }),
			],
		},
		expect: (s) => [finished(s), moved(s, "c"), refused(s, /week: 15% left, reserve 20%/)],
	},
	{
		id: 17,
		title: "Monthly renewal near",
		scenario: {
			providers: [
				provider("a", { fault: downFrom(5) }),
				withQuota("b", undefined, steady("b", 1, { month: 60 })),
				withQuota("c", undefined, steady("c", 1, { month: 60, monthReset: 24 * HOUR })),
			],
		},
		expect: (s) => [finished(s), ["it uses first what is about to expire", s.migrations[0]?.to === "c"]],
	},
	{
		id: 18,
		title: "Somebody else spends the same account",
		scenario: {
			units: 5,
			providers: [withQuota("a", ({ seconds }) => ({ h5: Math.max(0, 60 - seconds) })), withQuota("b")],
		},
		expect: (s) => [finished(s, 5), moved(s, "b")],
	},
	{
		id: 19,
		title: "Unknown or old quota",
		scenario: {
			providers: [
				withQuota("a", undefined, {
					quota: ({ seconds, request }) => [reading("a", request >= 5 ? seconds - 900 : seconds, {})],
				}),
				withQuota("b"),
			],
		},
		expect: (s) => [stopped(s, /read it again before sending/), moved(s), ["the work is kept", s.capsuleSaved]],
	},
	{
		id: 20,
		title: "Provider without authorization",
		scenario: {
			deadlineSeconds: 300,
			providers: [provider("a", { fault: downFrom(5) }), provider("x", { authorized: false, speed: () => 900 })],
		},
		expect: (s) => [
			moved(s),
			["it is never used", !s.usedProviders.includes("x")],
			["the mission stops with its work saved", s.ended === "stopped" && s.capsuleSaved],
		],
	},
	{
		id: 21,
		title: "Destination that may not see the data",
		scenario: {
			dataClass: "D2",
			providers: [
				provider("a", { maxDataClass: "D2", fault: downFrom(5) }),
				provider("b", { maxDataClass: "D1" }),
				provider("c", { maxDataClass: "D2", model: "lab/m2" }),
			],
		},
		expect: (s) => [finished(s), moved(s, "c"), refused(s, /may see D1 and the mission has D2/)],
	},
	{
		id: 22,
		title: "Refusal of our own budget",
		scenario: {
			units: 1,
			requestsPerUnit: 12,
			// Enough for the plan of the unit, but its tools return more than planned.
			unplannedGrowthPerRequest: 2500,
			maxNewTokens: 170_000,
			providers: [provider("a"), provider("b", { speed: () => 900 })],
		},
		expect: (s) => [stopped(s, /avoid an authorized limit/), moved(s), ["the work is kept", s.capsuleSaved]],
	},
	{
		id: 23,
		title: "Damaged checkpoint",
		scenario: { corruptCapsule: true, providers: [provider("a", { fault: downFrom(5) }), provider("b")] },
		expect: (s) => [stopped(s, /hash does not match/), moved(s), ["no new session starts", s.freshSessions === 0]],
	},
	{
		id: 24,
		title: "External action with an unknown result",
		scenario: {
			providers: [
				provider("a", { fault: ({ request }) => (request === 5 ? { kind: "ambiguous_external" } : null) }),
				provider("b"),
			],
		},
		expect: (s) => [stopped(s, /unknown result: external-u2/), moved(s), ["it is not repeated", s.freshSessions === 0]],
	},
	{
		id: 25,
		title: "Recovery without Engram",
		scenario: {
			engramAvailable: false,
			providers: [provider("a", { fault: ({ request }) => (request === 5 ? { kind: "crash", afterWrite: false } : null) })],
		},
		expect: (s) => [
			finished(s),
			["the limitation is declared", /Engram is not available/.test(s.limitations.join())],
			["no finished unit is repeated", s.duplicatedWrites === 0],
		],
	},
	{
		id: 26,
		title: "Compaction too early that loses an instruction",
		scenario: { blindCompactionAtTokens: 8000, providers: [provider("a")] },
		expect: (s, single) => [
			finished(s),
			["nothing is lost", s.corrections === 0],
			["the blind compaction needs a correction", single.corrections === 1 && single.newTokens > s.newTokens],
		],
	},
	{
		id: 27,
		title: "Context that fits the window and not the budget",
		scenario: {
			units: 4,
			singleKeepsOneSession: true,
			startContextTokens: 12_000,
			capsuleContextTokens: 2500,
			maxNewTokens: 85_000,
			providers: [provider("a")],
		},
		expect: (s, single) => [
			finished(s, 4),
			["it starts a smaller session", s.freshSessions >= 1],
			stopped(single, /broker refused/),
		],
	},
	{
		id: 28,
		title: "Budget and time end together",
		scenario: {
			units: 20,
			maxNewTokens: 45_000,
			deadlineSeconds: 90,
			providers: [provider("a"), provider("b")],
		},
		expect: (s) => [
			["it stops inside both limits", s.ended === "stopped" && s.violations.length === 0 && s.totalSeconds <= 96],
			["the finished work is kept", s.verifiedUnits > 0 && s.capsuleSaved],
		],
	},
];
