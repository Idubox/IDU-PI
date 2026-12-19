/**
 * PODA survival - turns the accounting of the broker into health samples.
 *
 * The broker already writes when the request left, when the first byte came and
 * how it ended, so no new instrument is needed. Only its own refusals (402, 422
 * and the limits of the mission) are marked as ours.
 */
import type { PodaBrokerAccountingRecord } from "../p07-5-operational-broker.js";
import type { PodaProviderSample } from "./provider-health.js";

/** Phases that only involve our own proxy and credential. */
const OWN_PHASES = new Set(["proxy_config", "credential", "proxy_tcp_connecting", "proxy_tcp_connect", "proxy_tcp_connected", "proxy_connect_sent"]);

/** Null for a record that is not about a request. */
export function podaProviderSampleFromBrokerRecord(
	record: PodaBrokerAccountingRecord & { readonly at?: string },
): PodaProviderSample | null {
	if (!record.at || !record.status) return null;
	const transport = record.transport ?? null;
	const phase = (name: string): (typeof phases)[number] | undefined => phases.find((entry) => entry.phase === name);
	const phases = transport?.phases ?? [];
	const sent = phase("http_request_sent")?.atMs ?? null;
	const first = phase("first_byte_received")?.atMs ?? null;
	const end = (phase("provider_stream_end") ?? phases.at(-1))?.atMs ?? null;
	const usage = record.usage?.observed ? record.usage : null;
	const base = {
		at: record.at,
		timeToFirstTokenMs: sent !== null && first !== null ? first - sent : null,
		generationMs: first !== null && end !== null ? end - first : null,
		longestStreamGapMs: transport?.longestStreamGapMs ?? null,
		outputTokens: usage?.output ?? null,
	};
	if (record.status === "rejected" || record.status === "paused") {
		return { ...base, outcome: "http_error", origin: "broker", httpStatus: record.httpStatus ?? null };
	}
	if (record.status === "completed") return { ...base, outcome: "completed", origin: "provider", httpStatus: record.httpStatus ?? null };
	if (record.status === "cancelled") {
		// The client hangs up as soon as it has the whole answer, sometimes before the stream ends.
		return usage && record.interruptionReason === "client_close"
			? { ...base, outcome: "completed", origin: "provider" }
			: { ...base, outcome: "cancelled", origin: "operator" };
	}
	if (record.status !== "failed") return null;
	const failed = transport?.failurePhase ?? null;
	const headers = phase("provider_headers_received");
	const httpStatus = typeof headers?.statusCode === "number" ? headers.statusCode : null;
	if (failed === "provider_http_status") {
		return {
			...base,
			outcome: "http_error",
			origin: "provider",
			httpStatus,
			retryAfterMs: typeof headers?.retryAfterMs === "number" ? headers.retryAfterMs : null,
		};
	}
	if (record.reason === "scripted_transient_error") {
		return { ...base, outcome: "http_error", origin: "provider", httpStatus: record.httpStatus ?? null };
	}
	return {
		...base,
		outcome: String(record.reason ?? "").startsWith("transport_timeout") ? "timeout" : "disconnected",
		// Between our proxy and a request that left, the network or the provider may have failed.
		origin: failed !== null && OWN_PHASES.has(failed) ? "local" : sent === null ? "unknown" : "provider",
		httpStatus,
	};
}

export function podaProviderSamplesFromBrokerRecords(
	records: readonly (PodaBrokerAccountingRecord & { readonly at?: string })[],
): readonly PodaProviderSample[] {
	return records
		.flatMap((record) => podaProviderSampleFromBrokerRecord(record) ?? [])
		.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
