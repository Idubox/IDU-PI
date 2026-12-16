import test from "node:test";
import assert from "node:assert/strict";
import {
	attributePodaQuotaUse,
	evaluatePodaQuota,
	parsePodaQuotaPanel,
	podaQuotaObservationFromSnapshot,
	type PodaQuotaObservation,
	type PodaQuotaProfile,
} from "../src/poda/survival/quota-state.js";
import {
	PODA_COMMANDCODE_PANEL_QUOTA_PROFILE,
	PODA_COMMANDCODE_QUOTA_PROFILE,
	PODA_OPENCODE_GO_QUOTA_PROFILE,
} from "../src/poda/survival/quota-profiles.js";

const PANEL = "5-Hour Limit: 45%\nResets in 4h 6m\nWeekly Limit: 21%\nResets in 3d\nMonthly Limit: 57%\nRenews Dec 19, 10:29 AM";
const at = (time: string): string => `2026-12-16T${time}:00.000Z`;
const reading = (time: string, fiveHour: number | null, week: number | null, resets = "2026-12-16T15:00:00.000Z"): PodaQuotaObservation => ({
	accountKey: "commandcode:plan",
	capturedAt: at(time),
	stale: false,
	windows: [
		{ id: "5h", reportedPct: fiveHour, resetsAt: resets },
		{ id: "week", reportedPct: week, resetsAt: "2026-12-19T12:00:00.000Z" },
	],
	credits: [],
	unknownReason: null,
});

test("a panel percentage without a verified meaning is unknown and admits nothing", () => {
	const observation = parsePodaQuotaPanel({ text: PANEL, accountKey: "commandcode:plan", capturedAt: at("10:00") });
	assert.deepEqual(
		observation.windows.map((window) => [window.id, window.reportedPct, window.resetsAt]),
		[
			["5h", 45, "2026-12-16T14:06:00.000Z"],
			["week", 21, "2026-12-19T10:00:00.000Z"],
			// "Dec 19, 10:29 AM" has no year and no zone.
			["month", 57, null],
		],
	);
	const state = evaluatePodaQuota({ profile: PODA_COMMANDCODE_PANEL_QUOTA_PROFILE, observations: [observation], now: at("10:01") });
	assert.equal(state.admissible, false);
	assert.equal(state.confidence, "unknown");
	assert.ok(state.windows.every((window) => window.remainingPct === null));
	assert.match(state.reasons.join("\n"), /does not say if 45% is used or remaining/);
});

test("the same percentage gives opposite answers when its meaning is known", () => {
	const observation = parsePodaQuotaPanel({ text: "5-Hour Limit: 90%\nResets in 1h", accountKey: "a", capturedAt: at("10:00") });
	const profile = (percentMeaning: "used" | "remaining"): PodaQuotaProfile => ({
		...PODA_COMMANDCODE_QUOTA_PROFILE,
		accountKey: "a",
		windows: [{ id: "5h", kind: "fixed", percentMeaning, meaningEvidence: "test", reservePct: 20 }],
		requiredWindows: ["5h"],
	});
	const evaluate = (meaning: "used" | "remaining") => evaluatePodaQuota({ profile: profile(meaning), observations: [observation], now: at("10:01") });
	assert.equal(evaluate("used").admissible, false);
	assert.equal(evaluate("used").windows[0]!.remainingPct, 10);
	assert.equal(evaluate("remaining").admissible, true);
});

test("every window counts at once: a good week does not hide a spent five-hour window", () => {
	const spent = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [reading("10:00", 0, 90)], now: at("10:01") });
	assert.equal(spent.admissible, false);
	assert.equal(spent.windows[0]!.state, "exhausted");
	assert.equal(spent.bindingWindowId, "5h");
	const reserve = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [reading("10:00", 90, 25)], now: at("10:01") });
	assert.equal(reserve.windows[1]!.state, "below_reserve");
	assert.equal(reserve.admissible, false);
});

test("rate, exhaustion time and quota lost at the reset come from the readings", () => {
	const observations = [reading("08:00", 80, 70), reading("09:00", 70, 69), reading("10:00", 60, 68)];
	const state = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations, now: at("10:00"), demandPct: { "5h": 10 } });
	const window = state.windows[0]!;
	assert.equal(window.currentRatePpPerHour, 10);
	assert.equal(window.spendablePct, 40);
	assert.equal(window.reserveReachedAt, "2026-12-16T14:00:00.000Z");
	assert.equal(window.expiringPct, 0);
	assert.equal(state.admissible, true);
	const tooMuch = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations, now: at("10:00"), demandPct: { "5h": 41 } });
	assert.equal(tooMuch.admissible, false);
	assert.match(tooMuch.reasons.join("\n"), /needs 41 points and 40 are spendable/);
});

test("a stale or renewed reading becomes unknown, but an old low one still blocks before its reset", () => {
	const stale = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [reading("10:00", 90, 90)], now: at("11:00") });
	assert.equal(stale.admissible, false);
	assert.equal(stale.confidence, "unknown");
	const low = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [reading("10:00", 5, 90)], now: at("11:00") });
	assert.equal(low.windows[0]!.state, "below_reserve");
	const renewed = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [reading("14:59", 5, 90)], now: at("15:01") });
	assert.equal(renewed.windows[0]!.state, "unknown");
});

test("IDU-PI snapshots are remaining percent, and credits stay apart from the windows", () => {
	const observation = podaQuotaObservationFromSnapshot({
		accountKey: "commandcode:plan",
		snapshot: {
			harness: "cmdc",
			capturedAt: at("10:00"),
			stale: true,
			meters: { plan: { windows: { "5h": { remainingPercent: 60, resetsAt: at("12:00") }, week: { remainingPercent: 70, resetsAt: null } } } },
		} as never,
		billing: { monthlyCredits: 12.5, purchasedCredits: 0 } as never,
	});
	const state = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [observation], now: at("10:05") });
	assert.equal(state.admissible, true);
	assert.deepEqual(state.credits.map((credit) => [credit.id, credit.kind, credit.remainingUsd]), [
		["monthlyCredits", "included", 12.5],
		["purchasedCredits", "additional", 0],
	]);
	assert.equal(state.windows.some((window) => window.id === "month"), false);
});

test("a provider without any reading is a last resort, never a known one", () => {
	const state = evaluatePodaQuota({ profile: PODA_OPENCODE_GO_QUOTA_PROFILE, observations: [], now: at("10:00") });
	assert.equal(state.admissible, true);
	assert.equal(state.confidence, "unknown");
});

test("use by others is separated, and a renewal in between makes it unknown", () => {
	const evaluate = (observation: PodaQuotaObservation, now: string) =>
		evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: [observation], now });
	const before = evaluate(reading("10:00", 80, 70), at("10:00"));
	const after = evaluate(reading("10:30", 60, 72), at("10:30"));
	assert.deepEqual(attributePodaQuotaUse({ before, after, missionPp: { "5h": 6, week: 1 } }), [
		{ windowId: "5h", observedPp: 20, missionPp: 6, unattributedPp: 14 },
		{ windowId: "week", observedPp: null, missionPp: 1, unattributedPp: null },
	]);
});

test("an invalid time is refused and figures without data stay unknown", () => {
	const observations = [reading("09:00", 50, 50), reading("10:00", 60, 60)];
	assert.throws(() => evaluatePodaQuota({ profile: PODA_OPENCODE_GO_QUOTA_PROFILE, observations: [], now: "not a date" }), /valid time/);
	assert.throws(() => parsePodaQuotaPanel({ text: PANEL, accountKey: "a", capturedAt: "not a date" }), /valid time/);
	const rising = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations, now: at("10:01") });
	assert.ok(rising.windows.every((window) => window.historicalRatePpPerHour === null));
	const slow = [reading("09:00", 50 + 1e-12, 50, null as never), reading("10:00", 50, 50, null as never)];
	const state = evaluatePodaQuota({ profile: PODA_COMMANDCODE_QUOTA_PROFILE, observations: slow, now: at("10:01") });
	assert.equal(state.windows[0]!.reserveReachedAt, null);
});
