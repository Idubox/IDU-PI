import test from "node:test";
import assert from "node:assert/strict";
import {
	classifyPodaProviderFailure,
	createPodaProviderHealth,
	decidePodaRetry,
	PODA_DEFAULT_HEALTH_PROFILE as PROFILE,
	recordPodaProviderSample,
	viewPodaProviderHealth,
	type PodaProviderHealthState,
	type PodaProviderSample,
	type PodaProviderTarget,
} from "../src/poda/survival/provider-health.js";
import { podaProviderSampleFromBrokerRecord } from "../src/poda/survival/broker-samples.js";

const target: PodaProviderTarget = { provider: "a", account: "a:1", endpoint: "https://a.invalid", model: "m", effort: "off", harness: "pi" };
const T0 = Date.parse("2026-12-16T10:00:00.000Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();
const ok = (seconds: number, tokensPerSecond: number, extra: Partial<PodaProviderSample> = {}): PodaProviderSample => ({
	at: iso(seconds),
	outcome: "completed",
	origin: "provider",
	timeToFirstTokenMs: 500,
	generationMs: 1000,
	outputTokens: tokensPerSecond,
	...extra,
});
const http = (seconds: number, httpStatus: number, extra: Partial<PodaProviderSample> = {}): PodaProviderSample => ({
	at: iso(seconds),
	outcome: "http_error",
	origin: "provider",
	httpStatus,
	...extra,
});
const feed = (samples: readonly PodaProviderSample[], from: PodaProviderHealthState = createPodaProviderHealth(target)) =>
	samples.reduce((state, sample) => recordPodaProviderSample(state, sample, PROFILE), from);
const healthy = () => feed(Array.from({ length: 10 }, (_, index) => ok(index * 10, 223)));
const view = (state: PodaProviderHealthState, seconds: number) => viewPodaProviderHealth(state, iso(seconds), PROFILE);

test("a sustained fall from 223 to 50 tok/s is degraded, and the reference does not follow it down", () => {
	const fallen = feed(Array.from({ length: 12 }, (_, index) => ok(100 + index * 10, 50)), healthy());
	const seen = view(fallen, 220);
	assert.equal(seen.status, "degraded");
	assert.equal(seen.speedDropPct, 77.6);
	assert.equal(seen.referenceTokensPerSecond, 223);
	assert.equal(seen.admitsRequest, true);
});

test("one slow answer, a busy computer or a tiny answer do not degrade a provider", () => {
	assert.equal(view(feed([ok(100, 50)], healthy()), 101).status, "healthy");
	const busy = feed(Array.from({ length: 6 }, (_, index) => ok(100 + index, 50, { localCongestion: true })), healthy());
	assert.equal(view(busy, 110).status, "healthy");
	const tiny = feed(Array.from({ length: 6 }, (_, index) => ok(100 + index, 10)), healthy());
	assert.equal(view(tiny, 110).status, "healthy");
});

test("a speed that goes up and down is not a sustained fall", () => {
	let state = healthy();
	for (let index = 0; index < 20; index += 1) {
		state = feed([ok(100 + index * 10, Math.floor(index / 2) % 2 ? 60 : 223)], state);
		assert.equal(view(state, 101 + index * 10).status, "healthy", String(index));
	}
});

test("leaving the degraded state needs more than crossing the entry limit", () => {
	const degraded = feed(Array.from({ length: 5 }, (_, index) => ok(100 + index * 10, 100)), healthy());
	assert.equal(view(degraded, 150).status, "degraded");
	const between = feed(Array.from({ length: 5 }, (_, index) => ok(200 + index * 10, 140)), degraded);
	assert.equal(view(between, 250).status, "degraded", "37% below is still degraded");
	const back = feed(Array.from({ length: 5 }, (_, index) => ok(300 + index * 10, 200)), between);
	assert.equal(view(back, 350).status, "healthy");
});

test("a 402 or a pause of our own broker is never a provider fault", () => {
	const refused = feed(Array.from({ length: 5 }, (_, index) => ({ ...http(100 + index, index % 2 ? 402 : 422), origin: "broker" as const })), healthy());
	assert.equal(view(refused, 110).status, "healthy");
	assert.equal(classifyPodaProviderFailure({ ...http(0, 402), origin: "broker" }), "internal_rejection");
	assert.equal(classifyPodaProviderFailure({ ...http(0, 402), origin: "unknown" }), "unknown");
	assert.equal(classifyPodaProviderFailure(http(0, 402)), "quota_exhausted");
});

test("repeated 503 closes, waits, allows one trial and then watches the recovery", () => {
	const two = feed([http(100, 503), http(101, 503)], healthy());
	assert.equal(view(two, 102).admitsRequest, true);
	const closed = feed([http(102, 503)], two);
	assert.equal(view(closed, 103).status, "unavailable");
	assert.equal(view(closed, 162).status, "half_open");
	assert.equal(view(closed, 162).trial, true);
	// A failed trial closes again for longer.
	const again = feed([http(163, 503)], closed);
	assert.equal(view(again, 163 + 119).status, "unavailable");
	assert.equal(view(again, 163 + 120).status, "half_open");
	const recovered = feed([ok(300, 223), ok(301, 223)], again);
	assert.equal(view(recovered, 302).status, "recovered");
	assert.equal(view(feed([ok(602, 223), ok(603, 223), ok(604, 223)], recovered), 605).status, "healthy");
});

test("Retry-After is a minimum and our own wait never shortens it", () => {
	const limited = feed([http(100, 429, { retryAfterMs: 900_000 })], healthy());
	const seen = view(limited, 101);
	assert.equal(seen.status, "cooling_down");
	assert.equal(seen.retryAt, iso(1000));
	const short = feed([http(100, 429, { retryAfterMs: 1000 })], healthy());
	assert.equal(view(short, 101).retryAt, iso(160));
	const decision = (retryAfterMs: number | null, attempt: number) =>
		decidePodaRetry({ failure: "rate_limited", attempt, maxAttempts: 3, retryAfterMs, baseDelayMs: 1000, maxWaitMs: 30_000 });
	assert.deepEqual([decision(5000, 1).action, decision(5000, 1).waitMs], ["retry", 5000]);
	assert.equal(decision(60_000, 1).action, "stop");
	assert.equal(decision(null, 3).action, "stop");
	assert.equal(decidePodaRetry({ failure: "internal_rejection", attempt: 1, maxAttempts: 3, baseDelayMs: 1, maxWaitMs: 1000 }).action, "stop");
});

test("spent quota and bad credentials do not repair themselves with time alone", () => {
	const spent = feed([http(100, 429, { quotaExhausted: true, quotaResetsAt: iso(9000) })], healthy());
	assert.equal(view(spent, 101).retryAt, iso(9000));
	const unknownReset = feed([http(100, 402)], healthy());
	assert.equal(view(unknownReset, 1e6).status, "unavailable");
	const denied = feed([http(100, 401)], healthy());
	assert.equal(view(denied, 1e6).status, "unavailable");
	assert.equal(view(denied, 1e6).retryAt, null);
});

test("broker records become samples with the right author of the failure", () => {
	const phases = [
		{ phase: "http_request_sent", atMs: 48 },
		{ phase: "provider_headers_received", atMs: 2140, statusCode: 200 },
		{ phase: "first_byte_received", atMs: 2141 },
		{ phase: "cancelled", atMs: 2466 },
	];
	const usage = { input: 10, output: 78, observed: true };
	const read = (record: object) => podaProviderSampleFromBrokerRecord({ at: iso(0), ...record } as never);
	const hungUp = read({ status: "cancelled", interruptionReason: "client_close", usage, transport: { phases, failurePhase: null } });
	assert.deepEqual([hungUp?.outcome, hungUp?.timeToFirstTokenMs, hungUp?.generationMs], ["completed", 2093, 325]);
	assert.equal(read({ status: "rejected", httpStatus: 402 })?.origin, "broker");
	assert.equal(read({ status: "paused", httpStatus: 422 })?.origin, "broker");
	const limited = read({
		status: "failed",
		reason: "provider_http_status: provider_status_429",
		transport: { failurePhase: "provider_http_status", phases: [{ phase: "provider_headers_received", atMs: 1, statusCode: 429, retryAfterMs: 7000 }] },
	});
	assert.deepEqual([limited?.origin, limited?.httpStatus, limited?.retryAfterMs], ["provider", 429, 7000]);
	assert.equal(read({ status: "failed", reason: "proxy_config: x", transport: { failurePhase: "proxy_config", phases: [] } })?.origin, "local");
	assert.equal(read({ status: "failed", reason: "transport_timeout:stream_idle (3000ms)", transport: { failurePhase: "stream_idle", phases } })?.outcome, "timeout");
	assert.equal(read({ status: "failed", reason: "broker_internal_error" })?.origin, "unknown");
});

test("a problem before the request left is not a fault of the provider", () => {
	const failed = (failurePhase: string, sent: boolean) =>
		classifyPodaProviderFailure(
			podaProviderSampleFromBrokerRecord({
				at: iso(0),
				status: "failed",
				reason: `transport_timeout:${failurePhase} (5000ms)`,
				transport: { failurePhase, phases: sent ? [{ phase: "http_request_sent", atMs: 10 }] : [] },
			} as never)!,
		);
	assert.equal(failed("proxy_tcp_connect", false), "local_problem");
	for (const phase of ["proxy_connect_response", "tls_handshake", "request_send"]) assert.equal(failed(phase, false), "unknown", phase);
	for (const phase of ["response_headers", "stream_idle"]) assert.equal(failed(phase, true), "transient", phase);
});

test("long silences inside the answers degrade a provider", () => {
	const silent = (longestStreamGapMs: number) =>
		feed(Array.from({ length: 5 }, (_, index) => ok(100 + index * 10, 223, { longestStreamGapMs })), healthy());
	assert.equal(view(silent(PROFILE.maxStreamGapMs), 150).status, "healthy");
	assert.equal(view(silent(PROFILE.maxStreamGapMs + 1), 150).status, "degraded");
});

test("figures that are not finite give no speed and no retry", () => {
	assert.equal(view(feed(Array.from({ length: 10 }, (_, index) => ok(index, Infinity))), 10).recentTokensPerSecond, null);
	assert.equal(decidePodaRetry({ failure: "transient", attempt: 1, maxAttempts: 3, retryAfterMs: NaN, baseDelayMs: 1, maxWaitMs: 1000 }).action, "stop");
});
