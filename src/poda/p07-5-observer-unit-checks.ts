/**
 * PODA P07.5 - behaviour each observer work unit must show to count as done.
 *
 * These replace the old text-only criteria ("contains known"). They are partial
 * checks for one unit at a time: the randomized protected acceptance run by El
 * Pellizco stays the only final verdict, and it shares nothing with these cases.
 */
import {
	PODA_OBSERVER_SIDE_CARD_IDS,
	podaObserverEventKey,
	type PodaObserverKnown,
	type PodaObserverView,
} from "./poda-observer-contract.js";
import type { PodaJournalEvent } from "./poda-event-journal.js";
import type { PodaModuleBehaviourCase, PodaWorkUnitModuleCheck } from "./p07-5-work-unit-check.js";

const MODEL = "src/poda/observer/observer-model.ts";
const RENDER = "src/poda/observer/observer-render.ts";
const HTML = "src/poda/observer/observer-html.ts";
const INDEX = "src/poda/observer/index.ts";
const TESTS = "test/poda-observer.test.ts";
/** Contract files every unit may reach; the mission cannot write them. */
const APPROVED_FILES = ["src/poda/poda-observer-contract.ts", "src/poda/poda-event-journal.ts"] as const;
const CONTRACT_IMPORTS = ["../poda-observer-contract.js", "../poda-event-journal.js"] as const;

const known = <T>(value: T): PodaObserverKnown<T> => ({ known: true, value });
const unknown: { readonly known: false; readonly value: null } = { known: false, value: null };

const MARKUP = `<img src=x onerror=alert(1)>&"'`;

function event(type: string, data: Record<string, unknown>, second: number): PodaJournalEvent {
	return {
		at: `2026-01-02T03:04:0${second}.000Z`,
		missionId: "unit-check",
		type,
		data,
	} as PodaJournalEvent;
}

const TOOL_EVENT = event("tool_event", { executorId: "pi-b", toolName: "edit", path: "src/b.ts", isError: true }, 1);
const RESPONSE_EVENT = event("executor_response", { summary: "second answer" }, 2);
const DECISION_EVENT = event("controller_decision", { decisionId: "d-9", route: "R1", constraints: ["read only"] }, 3);
const OTHER_EVENT = event("consumption", { turn: 1 }, 4);

const COSTS_UNKNOWN = {
	accumulatedApiEquivalentUsd: unknown,
	additionalSpendUsd: unknown,
	includedCreditsUsd: unknown,
	quotaRemainingPct: unknown,
	quotaResetAt: unknown,
};
const COSTS = {
	accumulatedApiEquivalentUsd: known(1.37),
	additionalSpendUsd: known(0),
	includedCreditsUsd: known(29.5),
	quotaRemainingPct: known(61),
	quotaResetAt: unknown,
};
const USAGE = {
	gross: known(4181),
	newTokens: known(987),
	input: known(610),
	output: known(377),
	cacheRead: known(0),
	cacheWrite: unknown,
	conservativeReservations: known(233),
};
const AGENTS = [
	{ executorId: "pi-a", sessionId: "session-a", status: "running", publicResponses: ["first answer"], tools: [] },
	{ executorId: "pi-b", sessionId: null, status: "idle", publicResponses: [], tools: [] },
];
const EMPTY_INPUT = { missionId: "unit-check", status: "idle", events: [], costs: COSTS_UNKNOWN, agents: [] };
const FULL_INPUT = {
	missionId: "unit-check",
	status: "running",
	events: [OTHER_EVENT, OTHER_EVENT],
	costs: COSTS,
	agents: AGENTS,
	usage: USAGE,
	changes: [{ path: "src/a.ts", status: "modified", authorized: false, diff: unknown }],
	engram: { state: "not_mounted", permissions: { read: known(false), write: unknown } },
};

const SIDE_CARD_LINES = (id: string): string[] => [`${id} line ${id.length}`, `${id} cost 0`];

/** A complete view, so renderers can be checked without trusting the model module. */
const VIEW: PodaObserverView = {
	schemaVersion: 1,
	missionId: "unit-check",
	status: "running",
	topBar: { executorCount: 2, sessionCount: 1, costs: COSTS },
	conversation: [{ role: "assistant", text: `answer ${MARKUP}`, at: null }],
	sessions: [{ sessionId: "session-a", executorIds: ["pi-a"], continuity: known("retained"), reused: unknown }],
	agents: [
		{ ...AGENTS[0]!, tools: [{ toolName: "read", path: "src/a.ts", isError: false, at: null }] },
		AGENTS[1]!,
	],
	backpacks: { tools: known(["read"]), skills: unknown, mcp: unknown, capabilities: [] },
	changes: [{ path: "src/a.ts", status: "modified", authorized: true, diff: unknown }],
	evidence: [],
	engram: { state: "unknown", permissions: { read: unknown, write: unknown } },
	usage: USAGE,
	cerebelo: { decisions: [] },
	pellizco: { verdict: unknown, defects: [], reasons: [], evidenceRefs: [] },
	sideCards: PODA_OBSERVER_SIDE_CARD_IDS.map((id) => ({
		id,
		title: `Card ${id}`,
		collapsed: true,
		lines: SIDE_CARD_LINES(id),
	})),
	appliedEventKeys: [],
	inferenceConsumedByObserver: false,
};

/** Other values in the same places: fixed text cannot satisfy both views. */
const OTHER_VIEW: PodaObserverView = {
	...VIEW,
	topBar: { ...VIEW.topBar, costs: { ...COSTS, accumulatedApiEquivalentUsd: known(2.71), includedCreditsUsd: known(13.25) } },
	sessions: [{ ...VIEW.sessions[0]!, sessionId: "session-b" }],
	agents: [{ ...VIEW.agents[0]!, sessionId: "session-b", publicResponses: ["other answer"] }, VIEW.agents[1]!],
	usage: { ...USAGE, gross: known(5290) },
};
const FIRST_VIEW_ONLY = ["1.37", "4181", "first answer"] as const;

const HELPER_EXPORTS = [
	"known",
	"unknownKnown",
	"knownOrUnknown",
	"isKnown",
	"escapeObserverHtml",
	"sanitizeObserverTerminalText",
] as const;

const fn = (name: string) => ({ name, kind: "function" as const });

const HELPER_CASES: readonly PodaModuleBehaviourCase[] = [
	{ id: "known-keeps-zero", call: "known", args: [0], expect: { equals: known(0) } },
	{ id: "known-keeps-false", call: "known", args: [false], expect: { equals: known(false) } },
	{ id: "unknown-marker", call: "unknownKnown", args: [], expect: { equals: unknown } },
	{ id: "null-is-unknown", call: "knownOrUnknown", args: [null], expect: { equals: unknown } },
	{ id: "undefined-is-unknown", call: "knownOrUnknown", args: [{ $undefined: true }], expect: { equals: unknown } },
	{ id: "zero-is-known", call: "knownOrUnknown", args: [0], expect: { equals: known(0) } },
	{ id: "empty-text-is-known", call: "knownOrUnknown", args: [""], expect: { equals: known("") } },
	{ id: "is-known-zero", call: "isKnown", args: [known(0)], expect: { equals: true } },
	{ id: "is-known-unknown", call: "isKnown", args: [unknown], expect: { equals: false } },
	{
		id: "escapes-markup",
		call: "escapeObserverHtml",
		args: [MARKUP],
		expect: { contains: ["&lt;img", "&gt;", "&amp;"], excludes: ["<", ">", '"', "'"] },
	},
	{
		id: "removes-terminal-controls",
		call: "sanitizeObserverTerminalText",
		args: ["red\u001b[31m\u0007text"],
		expect: { contains: ["red", "text"], excludes: ["\u001b", "\u0007"] },
	},
];

const BUILD_CASES: readonly PodaModuleBehaviourCase[] = [
	{
		id: "missing-input-stays-unknown",
		call: "buildObserverView",
		args: [EMPTY_INPUT],
		expect: {
			matches: {
				schemaVersion: 1,
				missionId: "unit-check",
				status: "idle",
				topBar: { executorCount: 0, sessionCount: 0, costs: COSTS_UNKNOWN },
				conversation: [],
				agents: [],
				changes: [],
				evidence: [],
				engram: { state: "unknown", permissions: { read: unknown, write: unknown } },
				usage: { gross: unknown, newTokens: unknown, cacheRead: unknown, conservativeReservations: unknown },
				backpacks: { tools: unknown, skills: unknown, mcp: unknown, capabilities: [] },
				cerebelo: { decisions: [] },
				pellizco: { verdict: unknown, defects: [], reasons: [], evidenceRefs: [] },
				appliedEventKeys: [],
				inferenceConsumedByObserver: false,
			},
			argumentsUnchanged: true,
		},
	},
	{
		id: "known-input-is-copied",
		call: "buildObserverView",
		args: [FULL_INPUT],
		expect: {
			matches: {
				topBar: { executorCount: 2, costs: COSTS },
				usage: USAGE,
				agents: AGENTS.map(({ executorId, sessionId, publicResponses }) => ({ executorId, sessionId, publicResponses })),
				changes: FULL_INPUT.changes,
				engram: FULL_INPUT.engram,
				sideCards: { $includes: PODA_OBSERVER_SIDE_CARD_IDS.map((id) => ({ id })) },
				appliedEventKeys: [podaObserverEventKey(OTHER_EVENT)],
			},
			argumentsUnchanged: true,
		},
	},
];

const VIEW_REF = { $ref: "known-input-is-copied" };

const EVENT_CASES: readonly PodaModuleBehaviourCase[] = [
	{
		id: "tool-event-reaches-its-agent",
		call: "applyJournalEvent",
		args: [VIEW_REF, TOOL_EVENT],
		expect: {
			matches: {
				agents: [
					{ executorId: "pi-a", tools: [] },
					{ executorId: "pi-b", tools: [{ toolName: "edit", path: "src/b.ts", isError: true, at: TOOL_EVENT.at }] },
				],
				appliedEventKeys: [podaObserverEventKey(OTHER_EVENT), podaObserverEventKey(TOOL_EVENT)],
			},
			argumentsUnchanged: true,
		},
	},
	{
		id: "repeated-event-changes-nothing",
		call: "applyJournalEvent",
		args: [{ $ref: "tool-event-reaches-its-agent" }, TOOL_EVENT],
		expect: { sameAs: "tool-event-reaches-its-agent", argumentsUnchanged: true },
	},
	{
		id: "response-joins-conversation",
		call: "applyJournalEvent",
		args: [VIEW_REF, RESPONSE_EVENT],
		expect: {
			matches: { conversation: [{ role: "assistant", text: "second answer", at: RESPONSE_EVENT.at }] },
			argumentsUnchanged: true,
		},
	},
	{
		id: "decision-without-reason-is-unknown",
		call: "applyJournalEvent",
		args: [VIEW_REF, DECISION_EVENT],
		expect: {
			matches: {
				cerebelo: {
					decisions: [{ id: "d-9", route: known("R1"), reason: unknown, constraints: ["read only"] }],
				},
			},
			argumentsUnchanged: true,
		},
	},
];

const NOT_RENDERED = ["undefined", "NaN", "[object Object]"] as const;

export const PODA_OBSERVER_UNIT_CHECKS: Readonly<Record<string, readonly PodaWorkUnitModuleCheck[]>> =
	Object.freeze({
		"observer-helpers": [
			{
				id: "observer-helpers-behaviour",
				path: MODEL,
				approvedFiles: APPROVED_FILES,
				exports: HELPER_EXPORTS.map(fn),
				allowedImports: CONTRACT_IMPORTS,
				cases: HELPER_CASES,
			},
		],
		"observer-build-view": [
			{
				id: "observer-build-view-behaviour",
				path: MODEL,
				approvedFiles: APPROVED_FILES,
				exports: [...HELPER_EXPORTS.map(fn), fn("buildObserverView")],
				allowedImports: CONTRACT_IMPORTS,
				cases: [...HELPER_CASES, ...BUILD_CASES],
			},
		],
		"observer-apply-event": [
			{
				id: "observer-apply-event-behaviour",
				path: MODEL,
				approvedFiles: APPROVED_FILES,
				exports: [...HELPER_EXPORTS.map(fn), fn("buildObserverView"), fn("applyJournalEvent")],
				allowedImports: CONTRACT_IMPORTS,
				cases: [...HELPER_CASES, ...BUILD_CASES, ...EVENT_CASES],
			},
		],
		"observer-render": [
			{
				id: "observer-render-behaviour",
				path: RENDER,
				approvedFiles: APPROVED_FILES,
				exports: [fn("renderObserverTerminal")],
				allowedImports: [...CONTRACT_IMPORTS, "./observer-model.js"],
				cases: [
					{
						id: "terminal-shows-values",
						call: "renderObserverTerminal",
						args: [VIEW],
						expect: {
							contains: [
								"1.37",
								"29.5",
								"4181",
								"unknown",
								"first answer",
								"session-a",
								...PODA_OBSERVER_SIDE_CARD_IDS.flatMap(SIDE_CARD_LINES),
							],
							excludes: [...NOT_RENDERED, '{"', '":'],
							argumentsUnchanged: true,
						},
					},
					{
						id: "terminal-follows-the-view",
						call: "renderObserverTerminal",
						args: [OTHER_VIEW],
						expect: {
							contains: ["2.71", "13.25", "5290", "other answer", "session-b"],
							excludes: [...FIRST_VIEW_ONLY, "29.5", "session-a"],
						},
					},
				],
			},
		],
		"observer-html": [
			{
				id: "observer-html-behaviour",
				path: HTML,
				approvedFiles: APPROVED_FILES,
				exports: [fn("renderObserverHtml")],
				allowedImports: [...CONTRACT_IMPORTS, "./observer-model.js", "./observer-render.js"],
				cases: [
					{
						id: "html-is-safe-and-complete",
						call: "renderObserverHtml",
						args: [VIEW],
						expect: {
							contains: [
								'data-theme="gentle-shell-dark"',
								"<details",
								"<summary",
								"&lt;img",
								"1.37",
								"4181",
								"first answer",
								...PODA_OBSERVER_SIDE_CARD_IDS.map((id) => `data-card="${id}"`),
							],
							excludes: [...NOT_RENDERED, "<img", "<script", "<iframe", "javascript:", "@import", "url("],
							argumentsUnchanged: true,
						},
					},
					{
						id: "html-follows-the-view",
						call: "renderObserverHtml",
						args: [OTHER_VIEW],
						expect: { contains: ["2.71", "5290", "other answer"], excludes: FIRST_VIEW_ONLY },
					},
				],
			},
		],
		"observer-index": [
			{
				id: "observer-index-behaviour",
				path: INDEX,
				approvedFiles: APPROVED_FILES,
				exports: ["buildObserverView", "applyJournalEvent", "renderObserverTerminal", "renderObserverHtml"].map(fn),
				allowedImports: [...CONTRACT_IMPORTS, "./observer-model.js", "./observer-render.js", "./observer-html.js"],
				cases: [
					...BUILD_CASES,
					...EVENT_CASES,
					{
						id: "updated-view-reaches-terminal",
						call: "renderObserverTerminal",
						args: [{ $ref: "response-joins-conversation" }],
						expect: { contains: ["second answer"], excludes: NOT_RENDERED },
					},
					{
						id: "updated-view-reaches-html",
						call: "renderObserverHtml",
						args: [{ $ref: "tool-event-reaches-its-agent" }],
						expect: { contains: ["src/b.ts", 'data-card="cerebelo"'], excludes: NOT_RENDERED },
					},
				],
			},
		],
		"observer-tests": [
			{
				id: "observer-tests-behaviour",
				path: TESTS,
				approvedFiles: APPROVED_FILES,
				exports: [],
				allowedImports: [
					"node:test",
					"node:assert/strict",
					"../src/poda/observer/index.js",
					"../src/poda/poda-observer-contract.js",
					"../src/poda/poda-event-journal.js",
				],
				cases: [],
				nodeTest: { minimumTests: 5, mustFailWithout: INDEX },
			},
		],
	});
