/**
 * PODA survival - what is known about the tokens of each request.
 *
 * The broker charges the whole reservation when a request left and nobody
 * confirmed its use. That stays as it is: this module only reads the accounting
 * and says which part was confirmed and which part is a precaution. It releases
 * nothing and no figure here changes a budget.
 */
import type { PodaBrokerAccountingRecord } from "../p07-5-operational-broker.js";

export type PodaReservationState =
	/** The provider reported its use. */
	| "confirmed"
	/** The request never left: a refusal of ours, a pause or a local failure. */
	| "not_sent"
	/** It has no end yet. */
	| "pending"
	/** It left and the provider answered with an error status. */
	| "sent_provider_error"
	/** Part of the answer arrived and its use did not. */
	| "partial_generation"
	/** It left and nothing came back. */
	| "sent_no_answer"
	/** The record contradicts itself or does not say enough. */
	| "ambiguous";

export interface PodaReservationView {
	readonly requestId: string | null;
	readonly state: PodaReservationState;
	readonly reservedNewTokens: number | null;
	readonly chargedNewTokens: number;
	/** Charged only as a precaution. */
	readonly unconfirmedNewTokens: number;
	/** What would settle it. Null when nothing is open. */
	readonly evidenceNeeded: string | null;
}

const NEEDED: Partial<Record<PodaReservationState, string>> = {
	pending: "the end of the request",
	sent_provider_error: "a statement of the provider, for this request or for this kind of error, that it was not charged",
	partial_generation: "the usage that the provider recorded for this response id",
	sent_no_answer: "the usage that the provider recorded for this request, or a proof that it never arrived",
	ambiguous: "the missing phases of the request",
};

export function viewPodaReservation(record: PodaBrokerAccountingRecord): PodaReservationView {
	const phases = record.transport?.phases ?? [];
	const seen = (name: string): boolean => phases.some((entry) => entry.phase === name);
	const sent = record.requestSent === true || seen("http_request_sent");
	const status = phases.find((entry) => entry.phase === "provider_headers_received")?.statusCode;
	const charged = record.usage?.newTokens ?? 0;
	const observed = record.usage?.observed === true || record.usage?.simulated === true;
	const conservative = record.settlement === "conservative_reservation_charge";
	const state = ((): PodaReservationState => {
		if (!record.status) return "pending";
		if (record.status === "rejected" || record.status === "paused") return charged > 0 ? "ambiguous" : "not_sent";
		if (record.settlement === "reservation_released_before_send") return sent ? "ambiguous" : "not_sent";
		if (record.reason === "scripted_transient_error") return "sent_provider_error";
		if (observed && !conservative) return "confirmed";
		if (!sent) return "ambiguous";
		if (typeof status === "number" && status >= 400) return "sent_provider_error";
		return seen("first_byte_received") ? "partial_generation" : "sent_no_answer";
	})();
	return {
		requestId: typeof record.requestId === "string" ? record.requestId : null,
		state,
		reservedNewTokens: record.reservation?.newTokens ?? null,
		chargedNewTokens: charged,
		unconfirmedNewTokens: state === "confirmed" || state === "not_sent" ? 0 : charged,
		evidenceNeeded: NEEDED[state] ?? null,
	};
}

export function summarizePodaReservations(records: readonly PodaBrokerAccountingRecord[]) {
	// A record with any charge counts, also when it does not say of which request it is.
	const requests = records
		.filter((record) => [record.requestId, record.status, record.usage, record.reservation].some((field) => field !== undefined))
		.map(viewPodaReservation);
	const total = (key: "chargedNewTokens" | "unconfirmedNewTokens"): number => requests.reduce((sum, view) => sum + view[key], 0);
	const byState: Partial<Record<PodaReservationState, number>> = {};
	for (const { state } of requests) byState[state] = (byState[state] ?? 0) + 1;
	return {
		requests,
		byState,
		chargedNewTokens: total("chargedNewTokens"),
		unconfirmedNewTokens: total("unconfirmedNewTokens"),
		/** Nothing is given back here, whatever the states say. */
		releasedNewTokens: 0 as const,
	};
}
