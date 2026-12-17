/**
 * The real requests of observer step 04 and what it left: the HTML renderer without
 * its side panel and the model with the defects that the protected acceptance finds.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaBrokerScriptStep } from "../../src/poda/p07-5-operational-broker.js";

export interface RecordedRequest {
	readonly bodyBytes: number;
	readonly usage: { readonly input: number; readonly cached: number; readonly output: number };
	readonly toolCalls: readonly { readonly name: string; readonly arguments: Record<string, unknown>; readonly isError: boolean }[];
}
export type Edit = { readonly oldText: string; readonly newText: string };

export const STEP_04 = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/poda-observer-step-04.json"), "utf8")) as {
	readonly pausedBodyBytes: readonly number[];
	readonly rejectedBodyBytes: number;
	readonly model: string;
	readonly renderer: string;
	readonly requests: readonly RecordedRequest[];
};

export const STEP_04_HTML = STEP_04.requests[6]!.toolCalls[0]!.arguments.content as string;

/** Requests `from` to `to` of the mission, counted from 1, in the order the model sent them. */
export const step04Script = (from = 1, to = STEP_04.requests.length): PodaBrokerScriptStep[] => recordedSteps("step04", STEP_04.requests, from, to);

/** Recorded requests as answers of the scripted provider. */
export function recordedSteps(id: string, requests: readonly RecordedRequest[], from: number, to: number): PodaBrokerScriptStep[] {
	return requests.slice(from - 1, to).map((request, index) => ({
		type: "tool_calls",
		toolCalls: request.toolCalls.map((call, position) => ({ id: `${id}_${from + index}_${position + 1}`, name: call.name, arguments: call.arguments })),
		usage: request.usage,
	}));
}

/*
 * Test doubles: edits that a session could make to finish those two files. The
 * scripted provider sends them in temporary workspaces. They are not the work of
 * PODA and no checkpoint holds them.
 */
const between = (source: string, start: string, end: string): string => source.slice(source.indexOf(start), source.indexOf(end));
const exactMoney = (label: string): Edit => {
	const oldText = STEP_04_HTML.split("\n").find((line) => line.includes(`line(\`${label} `))!;
	return { oldText, newText: oldText.replace(", (v) => `$${v.toFixed(2)}`", "") };
};

export const STEP_04_HTML_PANEL: Edit = {
	oldText: "</main>\n</div>",
	newText:
		'</main>\n<section id="poda-side-panel">${view.sideCards.map((card) => `<details data-card="${card.id}"${card.collapsed ? "" : " open"}><summary>${escapeObserverHtml(card.title)}</summary>${card.lines.map(line).join("")}</details>`).join("\\n")}</section>\n</div>',
};

export const STEP_04_HTML_REPAIR: readonly Edit[] = [
	{ oldText: between(STEP_04_HTML, "\t\t\tconst responses = ", "\t\t\tconst toolNames"), newText: "" },
	{
		oldText: '</span></p>${responses}<p>tools ${toolNames || "none"}</p>',
		newText: '</span> responses ${agent.publicResponses.map((text) => escapeObserverHtml(text)).join(" / ") || "none"} tools ${toolNames || "none"}</p>',
	},
	{ oldText: "${tabs}\n", newText: "" },
	{ oldText: "${renderConversation(view)}\n", newText: "${tabs}\n${renderConversation(view)}\n" },
	{
		oldText: "<span>API-equivalent ${knownValue(costs.accumulatedApiEquivalentUsd, (v) => `$${v.toFixed(2)}`)}</span>",
		newText: "<span>API-equivalent ${knownValue(costs.accumulatedApiEquivalentUsd)}</span>",
	},
	exactMoney("API-equivalent"),
	exactMoney("Additional spend"),
	exactMoney("Included credits"),
];

const CARD_HELPERS = `const orUnknown = (lines: string[], label: string): string[] => (lines.length > 0 ? lines : [\`\${label} unknown\`]);

function cardLines(view: Omit<PodaObserverView, "sideCards">): Record<PodaObserverSideCardId, string[]> {
	const show = formatObserverKnown;
	const { usage, engram, backpacks, pellizco, topBar: { costs } } = view;
	return {
		sessions: orUnknown(view.sessions.map((s) => \`session \${s.sessionId} executors \${s.executorIds.join(", ")} continuity \${show(s.continuity)} reused \${show(s.reused)}\`), "sessions"),
		backpacks: [\`tools \${show(backpacks.tools)}\`, \`skills \${show(backpacks.skills)}\`, \`mcp \${show(backpacks.mcp)}\`, ...backpacks.capabilities.map((c) => \`capability \${c.id} state \${c.state} evidence \${show(c.evidence)}\`)],
		changes: orUnknown(view.changes.map((c) => \`change \${c.path} status \${c.status} \${c.authorized ? "authorized" : "unauthorized"} diff \${show(c.diff)}\`), "changes"),
		evidence: orUnknown(view.evidence.map((e) => \`evidence \${e.kind} status \${e.status} ref \${show(e.ref)}\`), "evidence"),
		engram: [\`engram \${engram.state} read \${show(engram.permissions.read)} write \${show(engram.permissions.write)}\`],
		quotas: [\`quota remaining \${show(costs.quotaRemainingPct)} reset \${show(costs.quotaResetAt)}\`],
		tokens: [\`tokens gross \${show(usage.gross)} new \${show(usage.newTokens)} input \${show(usage.input)} output \${show(usage.output)}\`],
		cache: [\`cache read \${show(usage.cacheRead)} write \${show(usage.cacheWrite)} reservations \${show(usage.conservativeReservations)}\`],
		economy: [\`API-equivalent \${show(costs.accumulatedApiEquivalentUsd)}\`, \`additional spend \${show(costs.additionalSpendUsd)}\`, \`included credits \${show(costs.includedCreditsUsd)}\`],
		memory: ["memory unknown"],
		cerebelo: orUnknown(view.cerebelo.decisions.map((d) => \`decision \${d.id} route \${show(d.route)} reason \${show(d.reason)} constraints \${d.constraints.join(", ")}\`), "decisions"),
		pellizco: [\`verdict \${show(pellizco.verdict)} defects \${pellizco.defects.map((d) => \`\${d.id} \${d.reason}\`).join(", ")} reasons \${pellizco.reasons.join(", ")} evidence \${pellizco.evidenceRefs.join(", ")}\`],
	};
}

function withCards(view: Omit<PodaObserverView, "sideCards">): PodaObserverView {
	const lines = cardLines(view);
	return { ...view, sideCards: PODA_OBSERVER_SIDE_CARD_IDS.map((id) => ({ id, title: SIDE_CARD_TITLES[id], collapsed: false, lines: lines[id] })) };
}

function sessionsOf(agents: readonly PodaObserverAgentStream[]): PodaObserverSessionView[] {
	const ids = [...new Set(agents.flatMap((agent) => agent.sessionId ?? []))];
	return ids.map((sessionId) => ({ sessionId, executorIds: agents.filter((agent) => agent.sessionId === sessionId).map((agent) => agent.executorId), continuity: unknownKnown<string>(), reused: unknownKnown<boolean>() }));
}

`;
const BUILD = "export function buildObserverView(input: PodaObserverInput): PodaObserverView {";

/** The three defects of the model in the part that builds the view. */
export const STEP_04_MODEL_BUILD_REPAIR: readonly Edit[] = [
	{ oldText: BUILD, newText: CARD_HELPERS + BUILD },
	{ oldText: "= input.sessions ?? [];", newText: "= input.sessions ?? sessionsOf(input.agents);" },
	{ oldText: between(STEP_04.model, "\tconst sideCards: readonly", "\tconst appliedKeys"), newText: "" },
	{ oldText: "\treturn {\n\t\tschemaVersion: 1,", newText: "\treturn withCards({\n\t\tschemaVersion: 1," },
	{
		oldText: "\t\tconversation: [],",
		newText:
			'\t\tconversation: input.events.filter((event) => event.type === "executor_response").map((event) => ({ role: "assistant", text: String(event.data.summary || ""), at: event.at })),',
	},
	{ oldText: "\t\tsideCards,\n", newText: "" },
	{ oldText: "\t\tinferenceConsumedByObserver: false,\n\t};", newText: "\t\tinferenceConsumedByObserver: false,\n\t});" },
];

/** The cards that stay old after an event. */
export const STEP_04_MODEL_EVENT_REPAIR: Edit = {
	oldText: "\treturn { ...next, appliedEventKeys: [...view.appliedEventKeys, key] };",
	newText: "\treturn withCards({ ...next, appliedEventKeys: [...view.appliedEventKeys, key] });",
};
