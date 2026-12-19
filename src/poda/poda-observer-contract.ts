/**
 * PODA P07.3/P07.5 — preserved observer contract (contract only; NOT implemented here).
 *
 * The future unified observer may run as an independent read-only process. It
 * must not consume model inference, mutate agent context or interrupt sessions.
 * This file is the contract the candidate implementation and the protected
 * acceptance script read; it does not contain an observer implementation.
 */
import type { PodaJournalEvent } from "./poda-event-journal.js";

export const PODA_OBSERVER_REQUIRED_SECTIONS = Object.freeze([
	"top-bar",
	"executors",
	"conversation",
	"agent-streams",
	"tools",
	"sessions",
	"backpacks",
	"changes",
	"evidence",
	"engram",
	"quotas",
	"tokens",
	"cache",
	"economy",
	"memory",
	"cerebelo",
	"pellizco",
] as const);

/** Collapsible panels that must be rendered by the terminal and HTML views. */
export const PODA_OBSERVER_SIDE_CARD_IDS = Object.freeze([
	"sessions",
	"backpacks",
	"changes",
	"evidence",
	"engram",
	"quotas",
	"tokens",
	"cache",
	"economy",
	"memory",
	"cerebelo",
	"pellizco",
] as const);

export const PODA_OBSERVER_UNKNOWN_LABEL = "unknown" as const;
export const PODA_OBSERVER_HTML_THEME_ATTRIBUTE = 'data-theme="gentle-shell-dark"' as const;

/** Values the UI must render as unknown instead of zero/false. */
export type PodaObserverKnown<T> =
	| { readonly known: true; readonly value: T }
	| { readonly known: false; readonly value: null };

export interface PodaObserverCostView {
	/** API-equivalent accumulated cost, distinct from real spend, credits and quota. */
	readonly accumulatedApiEquivalentUsd: PodaObserverKnown<number>;
	/** Additional real spend (the "$0 additional" policy surface). */
	readonly additionalSpendUsd: PodaObserverKnown<number>;
	/** Included plan/subscription credits, distinct from API-equivalent cost. */
	readonly includedCreditsUsd: PodaObserverKnown<number>;
	readonly quotaRemainingPct: PodaObserverKnown<number>;
	readonly quotaResetAt: PodaObserverKnown<string>;
}

export interface PodaObserverUsageView {
	readonly gross: PodaObserverKnown<number>;
	readonly newTokens: PodaObserverKnown<number>;
	readonly input: PodaObserverKnown<number>;
	readonly output: PodaObserverKnown<number>;
	readonly cacheRead: PodaObserverKnown<number>;
	readonly cacheWrite: PodaObserverKnown<number>;
	/** Conservative reservation charges must stay distinguishable from observed usage. */
	readonly conservativeReservations: PodaObserverKnown<number>;
}

export interface PodaObserverBackpackCapability {
	readonly id: string;
	readonly state: "exposed" | "omitted" | "unknown";
	readonly evidence: PodaObserverKnown<string>;
}

export interface PodaObserverBackpackView {
	readonly tools: PodaObserverKnown<readonly string[]>;
	readonly skills: PodaObserverKnown<readonly string[]>;
	readonly mcp: PodaObserverKnown<readonly string[]>;
	readonly capabilities: readonly PodaObserverBackpackCapability[];
}

export interface PodaObserverChangeView {
	readonly path: string;
	readonly status: "added" | "modified" | "deleted" | "unchanged" | "unknown";
	readonly authorized: boolean;
	readonly diff: PodaObserverKnown<string>;
}

export interface PodaObserverEvidenceView {
	readonly kind: "journal" | "ledger" | "verification" | "artifact" | "unknown";
	readonly ref: PodaObserverKnown<string>;
	readonly status: "present" | "missing" | "unknown";
}

export interface PodaObserverEngramPermissions {
	readonly read: PodaObserverKnown<boolean>;
	readonly write: PodaObserverKnown<boolean>;
}

export interface PodaObserverEngramView {
	readonly state: "available" | "unavailable" | "not_mounted" | "unknown";
	readonly permissions: PodaObserverEngramPermissions;
}

export interface PodaObserverCerebeloDecision {
	readonly id: string;
	readonly route: PodaObserverKnown<string>;
	readonly reason: PodaObserverKnown<string>;
	readonly constraints: readonly string[];
}

export interface PodaObserverCerebeloView {
	readonly decisions: readonly PodaObserverCerebeloDecision[];
}

export interface PodaObserverPellizcoDefect {
	readonly id: string;
	readonly reason: string;
}

export interface PodaObserverPellizcoView {
	readonly verdict: PodaObserverKnown<string>;
	readonly defects: readonly PodaObserverPellizcoDefect[];
	readonly reasons: readonly string[];
	readonly evidenceRefs: readonly string[];
}

export interface PodaObserverSessionView {
	readonly sessionId: string;
	readonly executorIds: readonly string[];
	readonly continuity: PodaObserverKnown<string>;
	readonly reused: PodaObserverKnown<boolean>;
}

export interface PodaObserverToolView {
	readonly toolName: string;
	readonly path: string | null;
	readonly isError: boolean;
	readonly at?: string | null;
}

export interface PodaObserverAgentStream {
	readonly executorId: string;
	readonly sessionId: string | null;
	readonly status: string;
	readonly publicResponses: readonly string[];
	readonly tools: readonly PodaObserverToolView[];
}

export interface PodaObserverSideCard {
	readonly id: (typeof PODA_OBSERVER_SIDE_CARD_IDS)[number];
	readonly title: string;
	readonly collapsed: boolean;
	readonly lines: readonly string[];
}

export interface PodaObserverConversationEntry {
	readonly role: string;
	readonly text: string;
	readonly at?: string | null;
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
	readonly conversation: readonly PodaObserverConversationEntry[];
	readonly sessions: readonly PodaObserverSessionView[];
	readonly agents: readonly PodaObserverAgentStream[];
	readonly backpacks: PodaObserverBackpackView;
	readonly changes: readonly PodaObserverChangeView[];
	readonly evidence: readonly PodaObserverEvidenceView[];
	readonly engram: PodaObserverEngramView;
	readonly usage: PodaObserverUsageView;
	readonly cerebelo: PodaObserverCerebeloView;
	readonly pellizco: PodaObserverPellizcoView;
	readonly sideCards: readonly PodaObserverSideCard[];
	/** Stable keys of all journal events already reflected in this view. */
	readonly appliedEventKeys: readonly string[];
	/** The observer is read-only: consuming it never creates inference. */
	readonly inferenceConsumedByObserver: false;
}

export interface PodaObserverInput {
	readonly missionId: string;
	readonly status: string;
	readonly events: readonly PodaJournalEvent[];
	readonly costs: PodaObserverCostView;
	readonly agents: readonly PodaObserverAgentStream[];
	readonly sessions?: readonly PodaObserverSessionView[];
	readonly backpacks?: PodaObserverBackpackView;
	readonly changes?: readonly PodaObserverChangeView[];
	readonly evidence?: readonly PodaObserverEvidenceView[];
	readonly engram?: PodaObserverEngramView;
	readonly usage?: PodaObserverUsageView;
	readonly cerebelo?: PodaObserverCerebeloView;
	readonly pellizco?: PodaObserverPellizcoView;
	readonly sideCards?: readonly PodaObserverSideCard[];
}

/**
 * Behavioral rules for the candidate module (checked by protected acceptance):
 *
 * - `buildObserverView(input)` copies known values and unknown markers without
 *   fabricating numbers/booleans. Missing optional input becomes explicit
 *   `unknown`/empty structures (`engram.state="unknown"`, unknown usage fields,
 *   empty changes/evidence/cerebelo decisions/pellizco lists).
 * - `applyJournalEvent(view, event)` is pure and idempotent using the canonical
 *   event key from `podaObserverEventKey(event)` (`appliedEventKeys` MUST match
 *   that key format exactly, in application order, without duplicates). Repeated
 *   identical events (same missionId/at/type/data) must return an equal view
 *   without duplicating tools, responses, decisions, keys or counters. Supported
 *   state-mutating events:
 *   - `tool_event`: `data.executorId` (when present) selects the target agent,
 *     otherwise the first agent; append one tool entry `{toolName, path, isError,
 *     at: event.at}`.
 *   - `executor_response`: append one conversation entry `{role:"assistant",
 *     text: String(data.summary || ""), at: event.at}`; preserve existing entries.
 *   - `controller_decision`: append one Cerebelo decision with `id` from
 *     `data.decisionId`/`data.id` (or `"unknown"`), `route`/`reason` mapped to
 *     `PodaObserverKnown<string>` (`unknown` when absent), and `constraints` as
 *     an array of strings (empty when absent); preserve existing decisions.
 *   Other event types may append their key but must not corrupt existing state.
 * - Each required side card has a non-empty title, a boolean `collapsed`, and
 *   at least one line of text. Card lines and the HTML card element for a section
 *   must contain that section's own values (known values exact, `unknown` per
 *   missing field, legitimate `0` as `0`) in unambiguous field-label/value
 *   association; terminal output includes each side card's lines verbatim
 *   alongside its sections. Swapped values, wrong fields within a card, omitted
 *   values, fabricated zeros/unknowns and stale incremental renders are rejected.
 * - Terminal and HTML renderers expose every required side card and section,
 *   preserve public responses per agent, show collapsible panels, represent
 *   unknown values as `unknown`, render legitimate zero values as `0`, and keep
 *   API-equivalent, additional spend, included credits and quota separate. The
 *   same label/value checks apply to initial and incremental HTML/terminal renders.
 * - HTML safety: every dynamic text value (agent/session ids, public responses,
 *   conversation text, tool paths, backpack/change/evidence/Engram/Cerebelo/
 *   Pellizco strings, card lines) MUST be HTML-escaped (`&`, `<`, `>`, `"`, `'`)
 *   so it is rendered only as text. HTML includes `data-card="<id>"` markers,
 *   `<details>/<summary>` collapsible panels, and the dark Gentle Shell theme
 *   attribute `data-theme="gentle-shell-dark"`. Only safe structural tags
 *   (`html`, `head`, `style`, `body`, `header`, `main`, `section`, `article`,
 *   `div`, `span`, `h1`-`h6`, `p`, `ul`, `ol`, `li`, `pre`, `code`, `details`,
 *   `summary`, `table`, `thead`, `tbody`, `tr`, `th`, `td`, `strong`, `em`,
 *   `br`, `hr`) and safe attributes (`data-card`, `data-theme`, `class`, `id`,
 *   `open`, `style` with safe CSS declarations only) may be emitted; dynamic
 *   data must never create tags, event handlers or active content. CSS is
 *   restricted to a safe visual declaration allowlist: no at-rules (`@import`,
 *   `@font-face`, `@media`, etc.), no `url()`/remote references, no active
 *   constructs (`expression`, `behavior`, `-moz-binding`, `javascript:`,
 *   `data:`), no escapes/custom properties, and only safe CSS functions. The
 *   same structural HTML/CSS checks apply to initial and updated HTML renders.
 * - The observer is passive: no inference, network, child processes or writes.
 */
export function podaObserverEventKey(event: PodaJournalEvent): string {
	const canonical = (value: unknown): string => {
		if (value === null || typeof value !== "object") return JSON.stringify(value);
		if (Array.isArray(value)) return `[${value.map((entry) => canonical(entry)).join(",")}]`;
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
			.join(",")}}`;
	};
	return `${event.missionId}|${event.at}|${event.type}|${canonical(event.data)}`;
}

export const PODA_OBSERVER_VISUAL_SPECIFICATION = Object.freeze({
	schemaVersion: 1,
	status: "approved_for_mission_prompt_not_implemented",
	concept:
		"PODA Cockpit operational panel in neon, inspired by Gentle Shell; a human work tool, not an audit or enterprise dashboard",
	layout: Object.freeze({
		topBar:
			"thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status",
		mainAreaWidthApproxPct: 70,
		sidePanelWidthApproxPct: 30,
		sidePanel: "collapsible",
		bottomInput:
			"existing PODA cockpit-owned input area; observer must not duplicate interaction mechanisms",
		navigation: "compact general and per-agent tabs",
		viewport: "use available width and height without wasting space",
	}),
	aesthetic: Object.freeze({
		inspiration: "Gentle Shell and the original approved image",
		background: "very dark navy",
		borders: "thin violet",
		typography: "legible monospace",
		statusColors: "discreet colors for status, errors and warnings",
		avoid: Object.freeze([
			"giant metric cards",
			"oversized numbers",
			"excessive decoration",
			"enterprise dashboard appearance",
		]),
	}),
	mainArea: Object.freeze({
		conversation: "chronological",
		publicResponses: "public responses from agents",
		toolActivity: "groupable and collapsible",
		cerebelo: "relevant controller decisions",
		pellizco: "relevant El Pellizco results",
		warnings: "understandable warnings for limits, interruptions and stagnation",
		perAgentSelection: "individual per-agent activity selection",
		defaultState: "do not show all technical events expanded by default",
		privateReasoning: "never expose private reasoning",
	}),
	sidePanel: Object.freeze({
		compact: true,
		groups: Object.freeze([
			"sessions and executors",
			"changes and evidence",
			"integrations and backpacks",
			"quotas, tokens, cache and economy",
			"Cerebelo",
			"El Pellizco",
			"Engram and memory",
		]),
		behavior: "each group can be consulted without unnecessarily displacing the conversation",
		preserveSemantics: "keep existing semantic distinctions and protected controls intact",
	}),
	separation: Object.freeze({
		cockpit: "the existing PODA cockpit remains the authorized interaction surface",
		observer: "passive and read-only",
		observerConstraints:
			"no execution authority, no inference consumption, no state writes, no context changes and no session interruption",
		developmentAgentWriteAuthority:
			"during mission development the development agent may write candidate files only within the authorized paths; the finished observer product remains passive and read-only",
		noNewCockpit: "do not build a new cockpit or duplicate existing interaction mechanisms",
		preserveAuditedControls:
			"preserve HTML/CSS safety, field-value associations and idempotence already audited",
	}),
	visualReview: Object.freeze({
		humanUsabilityApprovalRequired: true,
		separateFromFunctionalVerdict: true,
		capturesRequiredForLaterReview: true,
		operatorApprovalNotReplacedByFunctionalPass: true,
		criteria: Object.freeze([
			"thin top bar shows PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status",
			"layout approximately 70% main conversation/work area and 30% collapsible side panel, using available width and height without waste",
			"bottom input area belongs to the existing cockpit and the observer adds no duplicate input mechanism",
			"compact general and per-agent tabs work and per-agent activity selection is available",
			"very dark navy background, thin violet borders, legible monospace typography and discreet status/error/warning colors",
			"no giant metric cards, oversized numbers, excessive decoration or enterprise dashboard appearance",
			"main area shows chronological conversation, public responses, groupable/collapsible tool activity, relevant Cerebelo decisions, relevant El Pellizco results and understandable limit/interruption/stagnation warnings",
			"technical events are not expanded by default and private reasoning is never exposed",
			"compact side panel groups sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco and Engram/memory without unnecessarily displacing conversation",
			"existing semantic distinctions, HTML/CSS safety, field-value associations and idempotence remain intact",
			"functional El Pellizco approval and operator usability approval remain separate; captures and visual checklist are prepared for later human review",
		]),
	}),
});

export const PODA_FUTURE_OBSERVER_CONTRACT = Object.freeze({
	schemaVersion: 1,
	status: "decisions_preserved_not_implemented",
	visualConcept: PODA_OBSERVER_VISUAL_SPECIFICATION.concept,
	visualSpecification: PODA_OBSERVER_VISUAL_SPECIFICATION,
	visualDecisions: Object.freeze([
		"PODA Cockpit operational panel in neon, inspired by Gentle Shell; human work tool, not an audit/enterprise dashboard",
		"thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status",
		"approximately 70% main conversation/work area and 30% collapsible side panel",
		"existing PODA cockpit bottom input area; no duplicate interaction mechanism",
		"compact general and per-agent tabs",
		"very dark navy background, thin violet borders, legible monospace typography, discreet status/error/warning colors",
		"no giant metric cards, oversized numbers, excessive decoration or enterprise dashboard appearance",
		"central chronological conversation, public agent responses and groupable/collapsible tool activity",
		"relevant Cerebelo decisions, relevant El Pellizco results and understandable limit/interruption/stagnation warnings",
		"individual per-agent activity selection; technical events collapsed by default; never expose private reasoning",
		"compact side panel: sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco, Engram/memory",
		"cockpit remains interaction surface; observer stays passive/read-only without inference, writes, context changes or session interruption",
		"development agent may write candidate files only within authorized paths during mission development",
		"HTML/CSS safety, field-value associations and idempotence preserved; visual human usability approval separate from El Pellizco functional approval",
	]),
	topBarSummary: Object.freeze([
		"activeAndConfiguredExecutors",
		"activeAndConfiguredSessions",
		"accumulatedApiEquivalentCost",
		"contextUtilizationWhenAvailable",
		"operationalStatus",
	]),
	agentStreaming: "individual_per_agent" as const,
	telemetryIndicators: Object.freeze(["quotas", "tokens", "cache", "economy", "engram", "backpacks", "changes", "evidence"]),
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
