/**
 * PODA P07.3 — preserved future observer/UI decisions (NOT implemented here).
 *
 * The future unified observer may run as an independent read-only process. It
 * must not consume model inference, mutate agent context or interrupt sessions.
 * This file is a contract note so the decisions survive later mission planning.
 */
import type { PodaJournalEvent } from "./poda-event-journal.js";

export const PODA_OBSERVER_REQUIRED_SECTIONS = Object.freeze([
	"top-bar",
	"executors",
	"conversation",
	"agent-streams",
	"tools",
	"quotas",
	"tokens",
	"cache",
	"memory",
	"cerebelo",
	"pellizco",
] as const);

export const PODA_OBSERVER_UNKNOWN_LABEL = "unknown" as const;

/** Values the UI must render as unknown instead of zero/false. */
export type PodaObserverKnown<T> = { readonly known: true; readonly value: T } | { readonly known: false; readonly value: null };

export interface PodaObserverCostView {
	/** API-equivalent cost, distinct from real spend and from quota. */
	readonly accumulatedApiEquivalentUsd: PodaObserverKnown<number>;
	readonly realSpendUsd: PodaObserverKnown<number>;
	readonly quotaRemainingPct: PodaObserverKnown<number>;
	readonly quotaResetAt: PodaObserverKnown<string>;
}

export interface PodaObserverAgentStream {
	readonly executorId: string;
	readonly sessionId: string | null;
	readonly status: string;
	readonly publicResponses: readonly string[];
	readonly tools: readonly {
		readonly toolName: string;
		readonly path: string | null;
		readonly isError: boolean;
	}[];
}

export interface PodaObserverSideCard {
	readonly id: "quotas" | "tokens" | "cache" | "memory" | "cerebelo" | "pellizco";
	readonly title: string;
	readonly collapsed: boolean;
	readonly lines: readonly string[];
}

export interface PodaObserverView {
	readonly schemaVersion: 1;
	readonly missionId: string;
	readonly status: string;
	readonly topBar: {
		readonly executorCount: number;
		readonly sessionCount: number;
		readonly costs: PodaObserverCostView;
	};
	readonly conversation: readonly { readonly role: string; readonly text: string }[];
	readonly agents: readonly PodaObserverAgentStream[];
	readonly sideCards: readonly PodaObserverSideCard[];
	/** The observer is read-only: consuming it never creates inference. */
	readonly inferenceConsumedByObserver: false;
}

export interface PodaObserverInput {
	readonly missionId: string;
	readonly status: string;
	readonly events: readonly PodaJournalEvent[];
	readonly costs: PodaObserverCostView;
	readonly agents: readonly PodaObserverAgentStream[];
	readonly sideCards?: readonly PodaObserverSideCard[];
}
export const PODA_FUTURE_OBSERVER_CONTRACT = Object.freeze({
	schemaVersion: 1,
	status: "decisions_preserved_not_implemented",
	visualDecisions: Object.freeze([
		"terminal aesthetic inspired by Gentle Shell",
		"top bar with executors, sessions and accumulated API-equivalent cost of the whole conversation",
		"collapsible side cards",
		"central conversation area",
		"individual streaming view of each agent",
		"available tools, public responses and events",
		"quotas, tokens, cache and Engram indicators",
		"Cerebelo and El Pellizco surfaces",
	]),
	topBarSummary: Object.freeze(["executors", "sessions", "accumulatedApiEquivalentCost"]),
	agentStreaming: "individual_per_agent" as const,
	telemetryIndicators: Object.freeze(["quotas", "tokens", "cache", "engram"]),
	observerProcessPolicy: Object.freeze({
		independentReadOnlyProcessAllowed: true as const,
		unifiedVisualExperienceRequired: true as const,
		consumesModelInference: false as const,
		altersAgentContext: false as const,
		interruptsSessions: false as const,
		requiresSeparateApprovedProtectedRevisionForUiWrites: true as const,
	}),
	implementationPolicy: Object.freeze({
		implementFullUiNow: false as const,
		firstSelfDevelopmentMissionCandidate: "poda-first-selfdev-readonly-observer",
		mustNotActivateAutonomy: true as const,
	}),
});
