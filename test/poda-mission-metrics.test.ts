import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type { PodaBrokerAccountingRecord } from "../src/poda/p07-5-operational-broker.js";
import type { PodaV01MissionResult } from "../src/poda/p07-5-mission-runtime.js";
import { buildPodaMissionMetrics } from "../src/poda/survival/mission-metrics.js";
import { summarizePodaReservations, viewPodaReservation } from "../src/poda/survival/reservation-state.js";
import { comparePodaPanelWithReading, podaRawReadingFromCommandCode } from "../src/poda/survival/quota-panel-comparison.js";

const AT = "2026-12-16T12:00:00.000Z";
const sentPhases = [{ phase: "http_request_started", atMs: 10 }, { phase: "http_request_sent", atMs: 12 }];
const recordOf = (change: object): PodaBrokerAccountingRecord =>
	({ requestId: "r", at: AT, reservation: { gross: 30_000, newTokens: 30_000 }, ...change }) as unknown as PodaBrokerAccountingRecord;
const conservative = (phases: object[], change: object = {}) =>
	recordOf({
		status: "failed",
		requestSent: true,
		transport: { phases },
		usage: { observed: false, gross: 30_000, newTokens: 30_000 },
		settlement: "conservative_reservation_charge",
		...change,
	});

test("each request says what is confirmed, what was never sent and what is only a precaution", () => {
	const cases: [string, PodaBrokerAccountingRecord, number][] = [
		["confirmed", recordOf({ status: "completed", requestSent: true, usage: { observed: true, newTokens: 2_000 }, settlement: "observed_provider_usage" }), 0],
		["not_sent", recordOf({ status: "rejected", httpStatus: 402 }), 0],
		["not_sent", recordOf({ status: "paused" }), 0],
		["not_sent", recordOf({ status: "failed", requestSent: false, transport: { phases: [{ phase: "proxy_tcp_connecting", atMs: 1 }] }, settlement: "reservation_released_before_send" }), 0],
		["pending", recordOf({}), 0],
		["sent_provider_error", conservative([...sentPhases, { phase: "provider_headers_received", atMs: 20, statusCode: 503 }]), 30_000],
		["partial_generation", conservative([...sentPhases, { phase: "provider_headers_received", atMs: 20, statusCode: 200 }, { phase: "first_byte_received", atMs: 21 }]), 30_000],
		["sent_no_answer", conservative(sentPhases), 30_000],
		["ambiguous", conservative([], { requestSent: undefined }), 30_000],
		// Released and sent at once: the record contradicts itself.
		["ambiguous", conservative(sentPhases, { settlement: "reservation_released_before_send" }), 30_000],
	];
	for (const [state, record, unconfirmed] of cases) {
		const view = viewPodaReservation(record);
		assert.deepEqual([view.state, view.unconfirmedNewTokens], [state, unconfirmed]);
		assert.equal(view.evidenceNeeded === null, state === "confirmed" || state === "not_sent");
	}
	// The record that the simulated provider leaves after an error.
	const scripted = recordOf({ status: "failed", reason: "scripted_transient_error", usage: { newTokens: 0, simulated: true }, settlement: "failed_no_usage" });
	assert.equal(viewPodaReservation(scripted).state, "sent_provider_error");
	const summary = summarizePodaReservations(cases.map(([, record]) => record));
	assert.deepEqual([summary.chargedNewTokens, summary.unconfirmedNewTokens, summary.releasedNewTokens], [152_000, 150_000, 0]);
	// A charge without its request is still a charge.
	const orphan = { usage: { observed: false, newTokens: 12_345 }, settlement: "conservative_reservation_charge" } as unknown as PodaBrokerAccountingRecord;
	assert.equal(summarizePodaReservations([orphan]).unconfirmedNewTokens, 12_345);
});

test("the figures of a mission separate the provider, the controller and what was not recorded", () => {
	const ok = (atMs: number, input: number, cached: number) =>
		recordOf({
			at: new Date(Date.parse(AT) + atMs).toISOString(),
			status: "completed",
			requestSent: true,
			bodyBytes: input * 4,
			transport: {
				phases: [...sentPhases, { phase: "first_byte_received", atMs: 1012 }, { phase: "provider_stream_end", atMs: 3012 }],
				longestStreamGapMs: 150,
			},
			observedIdentity: { model: "deepseek/deepseek-v4.1-flash" },
			usage: { observed: true, input, cached, output: 400, gross: input + 400, newTokens: input - cached + 400 },
			settlement: "observed_provider_usage",
		});
	const result = {
		missionId: "m",
		status: "failed",
		broker: {
			upstreamMode: "real_provider",
			requests: [
				ok(0, 2_000, 0),
				ok(5_000, 3_000, 1_800),
				recordOf({ status: "paused", preventivePause: { triggers: ["body_watermark"] } }),
				conservative([...sentPhases, { phase: "provider_headers_received", atMs: 20, statusCode: 503 }]),
				// A cut answer of the simulated provider: charged, and nobody observed its use.
				conservative(sentPhases, { usage: { input: 0, cached: 0, output: 0, gross: 30_000, newTokens: 30_000, simulated: true } }),
			],
		},
		ledger: { usage: { grossTokens: 35_800, newTokens: 34_000, turnsStarted: 2, generativeProcesses: 2 }, capViolations: [] },
		workUnits: [{ workUnitId: "a", status: "satisfied" }, { workUnitId: "b", status: "pending" }],
		preventivePause: { pauses: [{}], freshSessionsAfterPause: 1 },
	} as unknown as PodaV01MissionResult;
	const metrics = buildPodaMissionMetrics(result, {
		provider: "commandcode", account: "x", endpoint: "https://x.invalid", model: "m", effort: "off", harness: "pi",
	});
	assert.equal(metrics.evidence, "real_provider");
	assert.deepEqual([metrics.work.satisfiedUnits, metrics.work.newTokensPerSatisfiedUnit, metrics.work.stopReason], [1, 34_000, null]);
	assert.deepEqual([metrics.budget.unconfirmedNewTokens, metrics.budget.requestsByReservationState], [
		60_000,
		{ confirmed: 2, not_sent: 1, sent_provider_error: 1, sent_no_answer: 1 },
	]);
	assert.deepEqual([metrics.provider.medianTimeToFirstTokenMs, metrics.provider.medianTokensPerSecond, metrics.provider.longestStreamGapMs], [1000, 200, 150]);
	assert.equal(metrics.provider.quotaSpentPp, null);
	assert.equal(metrics.context.medianBytesPerInputToken, 4);
	assert.deepEqual(metrics.context.inputTokensByRequest, [2_000, 3_000]);
	assert.deepEqual(metrics.controller.pausesByTrigger, { body_watermark: 1 });
	assert.equal(metrics.provenance, "service_window_unpinned");
});

const payload = (fiveHourUsed: number, weeklyUsed: number, monthlyCredits: number) => ({
	credits: { monthlyCredits, purchasedCredits: 0, freeCredits: 0 },
	windowLimits: {
		fiveHour: { used: fiveHourUsed, cap: 14, resetAt: Date.parse("2026-12-16T18:00:00.000Z") },
		weekly: { used: weeklyUsed, cap: 35, resetAt: Date.parse("2026-12-19T14:20:06.299Z") },
	},
	apiKey: "cc-planted-credential-that-must-not-escape",
});

test("a panel percentage gets a meaning only against a reading of the same moment", () => {
	const reading = podaRawReadingFromCommandCode(payload(6.3, 7.4, 30), AT);
	assert.equal(JSON.stringify(reading).includes("planted"), false);
	const compare = (pcts: [number, number, number], change: object = {}, observedAt = "2026-12-16T12:00:30.000Z") =>
		comparePodaPanelWithReading({
			reading,
			panel: { observedAt, windows: ["5h", "week", "month"].map((id, index) => ({ id, pct: pcts[index]! })) },
			maxSecondsApart: 120,
			...change,
		});
	const used = compare([45, 21, 57]);
	assert.deepEqual(used.windows.map((window) => window.meaning), ["used", "used", "unknown"]);
	assert.deepEqual(used.windows[2]!.impliedPool, { ifUsed: 69.77, ifRemaining: 52.63 });
	assert.deepEqual(used.windows[2]!.denominator, { value: null, source: "unknown" });
	assert.deepEqual(compare([55, 79, 43], { planMonthlyCredits: 70 }).windows.map((window) => window.meaning), ["remaining", "remaining", "remaining"]);
	assert.equal(compare([45, 21, 57], { planMonthlyCredits: 70 }).windows[2]!.denominator.source, "stated_by_operator");
	// Purchased credits are part of the pool and of what is left.
	const bought = { ...payload(6.3, 7.4, 30), credits: { monthlyCredits: 30, purchasedCredits: 10, freeCredits: 0 } };
	const extra = compare([45, 21, 50], { planMonthlyCredits: 70, reading: podaRawReadingFromCommandCode(bought, AT) }).windows[2]!;
	assert.deepEqual([extra.denominator.value, extra.readingUsedPct], [80, 50]);
	assert.match(compare([10, 10, 10]).windows[0]!.reasons.join(), /neither meaning fits/);

	const late = compare([45, 21, 57], {}, "2026-12-16T12:10:00.000Z");
	assert.equal(late.comparable, false);
	assert.deepEqual(late.windows.map((window) => window.confidence), ["none", "none", "none"]);
	assert.throws(() => compare([45, 21, 57], {}, "2026-12-16 12:00"), /complete date/);
	assert.throws(() => compare([145, 21, 57]), /not a percentage/);

	const middle = comparePodaPanelWithReading({
		reading: podaRawReadingFromCommandCode(payload(7, 1, 30), AT),
		panel: { observedAt: AT, windows: [{ id: "5h", pct: 50 }, { id: "week", pct: 3, note: "Resetting" }] },
		maxSecondsApart: 120,
	});
	assert.match(middle.windows[0]!.reasons.join(), /both meanings fit/);
	assert.equal(middle.windows[1]!.meaning, "unknown");

	// A payload without figures is unknown, not zero.
	const empty = podaRawReadingFromCommandCode({ windowLimits: { fiveHour: { used: "x" } } }, AT);
	assert.deepEqual([empty.windows[0]!.used, empty.windows[1]!.cap, empty.creditsLeft.monthly], [null, null, null]);
});

test("the comparison script reads no account without its flags, its figures and a fresh moment", () => {
	const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/poda-p07-5/compare-quota-panel.mjs", ...args], { encoding: "utf8", input: "" });
	const rehearsal = run("--rehearse");
	assert.equal(rehearsal.status, 0, rehearsal.stderr);
	assert.equal((JSON.parse(rehearsal.stdout) as { evidence: string }).evidence, "fictitious");
	const now = new Date().toISOString();
	const panel = ["--panel", "5h=1,week=2,month=3"];
	for (const [args, reason] of [
		[[], /choose/],
		[["--rehearse", "--read-account"], /choose/],
		[["--read-account", "--output", "x.json", "--observed-at", now], /--panel/],
		[["--read-account", ...panel, "--observed-at", now], /--output/],
		[["--read-account", ...panel, "--output", "x.json"], /--observed-at/],
		[["--read-account", ...panel, "--output", "x.json", "--observed-at", AT], /too old/],
		[["--read-account", ...panel, "--output", "x.json", "--observed-at", "not-a-date"], /complete date/],
		[["--read-account", "--panel", "5h=145", "--output", "x.json", "--observed-at", now], /above 100/],
		[["--read-account", ...panel, "--output", "package.json", "--observed-at", now], /new file/],
		// The account is not read when the result could not be saved.
		[["--read-account", ...panel, "--output", "no-such-folder/x.json", "--observed-at", now], /folder that exists/],
		[["--read-account", ...panel, "--output", "x.json", "--observed-at", now], /credential was not supplied/],
	] as const) {
		const refused = run(...args);
		assert.equal(refused.status, 1);
		assert.match(refused.stderr, reason);
	}
});
