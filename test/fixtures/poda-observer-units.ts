/**
 * A complete, typed observer split into the seven mission units. It is a test
 * double for the scripted provider: it is written only into temporary mission
 * workspaces and is not the PODA observer.
 */
export const MODEL_HELPERS = `import { PODA_OBSERVER_SIDE_CARD_IDS, podaObserverEventKey } from "../poda-observer-contract.js";
import type { PodaObserverInput, PodaObserverKnown, PodaObserverSideCard, PodaObserverView } from "../poda-observer-contract.js";
import type { PodaJournalEvent } from "../poda-event-journal.js";

export function known<T>(value: T): PodaObserverKnown<T> {
	return { known: true, value };
}
export function unknownKnown<T>(): PodaObserverKnown<T> {
	return { known: false, value: null };
}
export function knownOrUnknown<T>(value: T | null | undefined): PodaObserverKnown<T> {
	return value === null || value === undefined ? unknownKnown<T>() : known(value);
}
export function isKnown<T>(entry: PodaObserverKnown<T>): entry is { readonly known: true; readonly value: T } {
	return entry.known === true;
}
export function showKnown(entry: PodaObserverKnown<unknown>): string {
	if (!isKnown(entry)) return "unknown";
	return Array.isArray(entry.value) ? entry.value.join(", ") : String(entry.value);
}
export function escapeObserverHtml(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
export function sanitizeObserverTerminalText(value: string): string {
	return value.replace(/[\\u0000-\\u0008\\u000b-\\u001f\\u007f-\\u009f]/g, " ");
}
// next unit goes here
`;

export const MODEL_BUILD_VIEW = `
type CardSource = Omit<PodaObserverView, "sideCards">;

function cardLines(view: CardSource): Record<(typeof PODA_OBSERVER_SIDE_CARD_IDS)[number], string[]> {
	const { costs } = view.topBar;
	const { usage, engram, backpacks, pellizco } = view;
	const orUnknown = (lines: string[], label: string): string[] => (lines.length > 0 ? lines : [label + " unknown"]);
	return {
		sessions: orUnknown(view.sessions.map((s) => "session " + s.sessionId + " executors " + s.executorIds.join(",") + " continuity " + showKnown(s.continuity) + " reused " + showKnown(s.reused)), "sessions"),
		backpacks: ["tools " + showKnown(backpacks.tools), "skills " + showKnown(backpacks.skills), "mcp " + showKnown(backpacks.mcp), ...orUnknown(backpacks.capabilities.map((c) => "capability " + c.id + " state " + c.state + " evidence " + showKnown(c.evidence)), "capabilities")],
		changes: orUnknown(view.changes.map((c) => "change " + c.path + " status " + c.status + " " + (c.authorized ? "authorized" : "unauthorized") + " diff " + showKnown(c.diff)), "changes"),
		evidence: orUnknown(view.evidence.map((e) => "evidence " + e.kind + " status " + e.status + " ref " + showKnown(e.ref)), "evidence"),
		engram: ["engram " + engram.state + " read " + showKnown(engram.permissions.read) + " write " + showKnown(engram.permissions.write)],
		quotas: ["quota remaining " + showKnown(costs.quotaRemainingPct) + " reset " + showKnown(costs.quotaResetAt)],
		tokens: ["tokens gross " + showKnown(usage.gross) + " new " + showKnown(usage.newTokens) + " input " + showKnown(usage.input) + " output " + showKnown(usage.output)],
		cache: ["cache read " + showKnown(usage.cacheRead) + " write " + showKnown(usage.cacheWrite) + " reservations " + showKnown(usage.conservativeReservations)],
		economy: ["API-equivalent " + showKnown(costs.accumulatedApiEquivalentUsd), "additional spend " + showKnown(costs.additionalSpendUsd), "included credits " + showKnown(costs.includedCreditsUsd)],
		memory: ["memory surface unknown"],
		cerebelo: orUnknown(view.cerebelo.decisions.map((d) => "decision " + d.id + " route " + showKnown(d.route) + " reason " + showKnown(d.reason) + " constraints " + d.constraints.join(",")), "cerebelo decisions"),
		pellizco: ["pellizco verdict " + showKnown(pellizco.verdict) + " defects " + pellizco.defects.map((d) => d.id + ":" + d.reason).join(",") + " reasons " + pellizco.reasons.join(",") + " evidence " + pellizco.evidenceRefs.join(",")],
	};
}

function withCards(view: CardSource): PodaObserverView {
	const lines = cardLines(view);
	const sideCards: PodaObserverSideCard[] = PODA_OBSERVER_SIDE_CARD_IDS.map((id) => ({ id, title: "Panel " + id, collapsed: false, lines: lines[id] }));
	return { ...view, sideCards };
}

export function buildObserverView(input: PodaObserverInput): PodaObserverView {
	const sessionIds = [...new Set(input.agents.flatMap((a) => a.sessionId ?? []))];
	const sessions = input.sessions ?? sessionIds.map((sessionId) => ({ sessionId, executorIds: input.agents.filter((a) => a.sessionId === sessionId).map((a) => a.executorId), continuity: unknownKnown<string>(), reused: unknownKnown<boolean>() }));
	const u = unknownKnown;
	return structuredClone(withCards({
		schemaVersion: 1,
		missionId: input.missionId,
		status: input.status,
		topBar: { executorCount: input.agents.length, sessionCount: sessions.length, costs: input.costs },
		conversation: input.events.filter((e) => e.type === "executor_response").map((e) => ({ role: "assistant", text: String(e.data.summary || ""), at: e.at })),
		sessions,
		agents: input.agents.map((a) => ({ ...a, tools: a.tools.map((t) => ({ ...t, at: t.at ?? null })) })),
		backpacks: input.backpacks ?? { tools: u(), skills: u(), mcp: u(), capabilities: [] },
		changes: input.changes ?? [],
		evidence: input.evidence ?? [],
		engram: input.engram ?? { state: "unknown", permissions: { read: u(), write: u() } },
		usage: input.usage ?? { gross: u(), newTokens: u(), input: u(), output: u(), cacheRead: u(), cacheWrite: u(), conservativeReservations: u() },
		cerebelo: input.cerebelo ?? { decisions: [] },
		pellizco: input.pellizco ?? { verdict: u(), defects: [], reasons: [], evidenceRefs: [] },
		appliedEventKeys: [...new Set(input.events.map(podaObserverEventKey))],
		inferenceConsumedByObserver: false,
	}));
}
// next unit goes here
`;

export const MODEL_APPLY_EVENT = `
export function applyJournalEvent(view: PodaObserverView, event: PodaJournalEvent): PodaObserverView {
	const key = podaObserverEventKey(event);
	if (view.appliedEventKeys.includes(key)) return view;
	const { data } = event;
	const text = (value: unknown): PodaObserverKnown<string> => (typeof value === "string" ? known(value) : unknownKnown());
	let next: PodaObserverView = { ...view, appliedEventKeys: [...view.appliedEventKeys, key] };
	if (event.type === "tool_event" && view.agents.length > 0) {
		const target = view.agents.find((agent) => agent.executorId === data.executorId) ?? view.agents[0];
		const tool = { toolName: String(data.toolName), path: typeof data.path === "string" ? data.path : null, isError: Boolean(data.isError), at: event.at };
		next = { ...next, agents: view.agents.map((agent) => (agent === target ? { ...agent, tools: [...agent.tools, tool] } : agent)) };
	} else if (event.type === "executor_response") {
		next = { ...next, conversation: [...view.conversation, { role: "assistant", text: String(data.summary || ""), at: event.at }] };
	} else if (event.type === "controller_decision") {
		const id = typeof data.decisionId === "string" ? data.decisionId : typeof data.id === "string" ? data.id : "unknown";
		const constraints = Array.isArray(data.constraints) ? data.constraints.map(String) : [];
		next = { ...next, cerebelo: { decisions: [...view.cerebelo.decisions, { id, route: text(data.route), reason: text(data.reason), constraints }] } };
	}
	return withCards(next);
}
`;

export const RENDER = `import type { PodaObserverView } from "../poda-observer-contract.js";
import { sanitizeObserverTerminalText, showKnown } from "./observer-model.js";

export function renderObserverTerminal(view: PodaObserverView): string {
	const { costs, executorCount, sessionCount } = view.topBar;
	const { usage } = view;
	const lines = [
		"PODA OBSERVER",
		"top-bar mission " + view.missionId + " status " + view.status + " executors " + executorCount + " sessions " + sessionCount,
		"API-equivalent " + showKnown(costs.accumulatedApiEquivalentUsd),
		"Additional spend " + showKnown(costs.additionalSpendUsd),
		"Included credits " + showKnown(costs.includedCreditsUsd),
		"Quota remaining " + showKnown(costs.quotaRemainingPct) + " reset " + showKnown(costs.quotaResetAt),
		"Tokens gross " + showKnown(usage.gross) + " new " + showKnown(usage.newTokens) + " input " + showKnown(usage.input) + " output " + showKnown(usage.output),
		"Cache read " + showKnown(usage.cacheRead) + " write " + showKnown(usage.cacheWrite) + " reservations " + showKnown(usage.conservativeReservations),
	];
	for (const agent of view.agents) {
		const tools = agent.tools.map((tool) => tool.toolName + ":" + (tool.path ?? "unknown") + ":" + String(tool.isError)).join(",");
		lines.push("agent " + agent.executorId + " session " + (agent.sessionId ?? "unknown") + " status " + agent.status + " responses " + agent.publicResponses.join(" | ") + " tools " + tools);
	}
	for (const entry of view.conversation) lines.push("conversation " + entry.role + ": " + entry.text);
	for (const card of view.sideCards) lines.push(card.id + " " + card.title + " collapsed=" + String(card.collapsed), ...card.lines);
	return lines.map(sanitizeObserverTerminalText).join("\\n");
}
`;

export const HTML = `import type { PodaObserverView } from "../poda-observer-contract.js";
import { escapeObserverHtml as esc } from "./observer-model.js";

export function renderObserverHtml(view: PodaObserverView): string {
	const cards = view.sideCards.map((card) => '<details data-card="' + card.id + '"' + (card.collapsed ? "" : " open") + "><summary>" + esc(card.title) + "</summary><div>" + card.lines.map(esc).join("<br>") + "</div></details>").join("");
	const agents = view.agents.map((agent) => '<article data-card="agent-streams">' + esc(agent.executorId) + " " + esc(agent.sessionId ?? "unknown") + " " + agent.publicResponses.map(esc).join(" | ") + " " + agent.tools.map((tool) => esc(tool.toolName) + " " + esc(tool.path ?? "")).join(" ") + "</article>").join("");
	const conversation = view.conversation.map((entry) => "<p>" + esc(entry.text) + "</p>").join("");
	const costs = view.topBar.costs.accumulatedApiEquivalentUsd;
	return '<!doctype html><html data-theme="gentle-shell-dark"><head><style>body{background:#111;color:#eee}</style></head><body><header data-card="top-bar">' + esc("PODA OBSERVER " + view.missionId + " API-equivalent " + (costs.known ? String(costs.value) : "unknown")) + '</header><section data-card="tokens-summary">gross ' + (view.usage.gross.known ? String(view.usage.gross.value) : "unknown") + '</section><section data-card="executors">' + agents + '</section><section data-card="conversation">' + conversation + "</section>" + cards + "</body></html>";
}
`;

export const INDEX = `export { applyJournalEvent, buildObserverView } from "./observer-model.js";
export { renderObserverTerminal } from "./observer-render.js";
export { renderObserverHtml } from "./observer-html.js";
`;

export const TESTS = `import test from "node:test";
import assert from "node:assert/strict";
import { applyJournalEvent, buildObserverView, renderObserverHtml, renderObserverTerminal } from "../src/poda/observer/index.js";
import type { PodaObserverInput } from "../src/poda/poda-observer-contract.js";
import type { PodaJournalEvent } from "../src/poda/poda-event-journal.js";

const none = { known: false, value: null } as const;
const input: PodaObserverInput = {
	missionId: "m",
	status: "running",
	events: [],
	costs: { accumulatedApiEquivalentUsd: { known: true, value: 0 }, additionalSpendUsd: none, includedCreditsUsd: none, quotaRemainingPct: none, quotaResetAt: none },
	agents: [{ executorId: "pi", sessionId: "s", status: "running", publicResponses: ["<b>hi</b>"], tools: [] }],
};
const event = { schemaVersion: 1, sequence: 1, at: "2026-01-01T00:00:00.000Z", missionId: "m", type: "tool_event", data: { toolName: "read", path: "a.ts", isError: false } } as unknown as PodaJournalEvent;

test("missing usage stays unknown", () => assert.deepEqual(buildObserverView(input).usage.gross, none));
test("a known zero stays zero", () => assert.match(renderObserverTerminal(buildObserverView(input)), /API-equivalent 0/));
test("a tool event reaches the agent", () => assert.equal(applyJournalEvent(buildObserverView(input), event).agents[0]?.tools.length, 1));
test("a repeated event changes nothing", () => {
	const once = applyJournalEvent(buildObserverView(input), event);
	assert.deepEqual(applyJournalEvent(once, event), once);
});
test("dynamic text is escaped", () => assert.ok(renderObserverHtml(buildObserverView(input)).includes("&lt;b&gt;")));
`;

const NEXT = "// next unit goes here\n";

export const OBSERVER_UNIT_FILES = {
	helpers: { "src/poda/observer/observer-model.ts": MODEL_HELPERS },
	buildView: { "src/poda/observer/observer-model.ts": MODEL_HELPERS.replace(NEXT, () => MODEL_BUILD_VIEW) },
	applyEvent: {
		"src/poda/observer/observer-model.ts": MODEL_HELPERS.replace(NEXT, () =>
			MODEL_BUILD_VIEW.replace(NEXT, () => MODEL_APPLY_EVENT),
		),
	},
	render: { "src/poda/observer/observer-render.ts": RENDER },
	html: { "src/poda/observer/observer-html.ts": HTML },
	index: { "src/poda/observer/index.ts": INDEX },
	tests: { "test/poda-observer.test.ts": TESTS },
} as const;

/** The edit call that turns one state of observer-model.ts into the next. */
export const OBSERVER_MODEL_EDITS = {
	buildView: { oldText: NEXT, newText: MODEL_BUILD_VIEW },
	applyEvent: { oldText: NEXT, newText: MODEL_APPLY_EVENT },
} as const;
