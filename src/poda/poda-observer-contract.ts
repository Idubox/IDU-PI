/**
 * PODA P07.3 — preserved future observer/UI decisions (NOT implemented here).
 *
 * The future unified observer may run as an independent read-only process. It
 * must not consume model inference, mutate agent context or interrupt sessions.
 * This file is a contract note so the decisions survive later mission planning.
 */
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
