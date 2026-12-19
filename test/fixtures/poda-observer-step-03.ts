/**
 * The real requests of observer step 03: the tool calls, sizes and usage that the
 * provider answered. The renderer in them is the unfinished work of the model,
 * kept byte by byte because its defects are what the recovery has to handle.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaBrokerScriptStep } from "../../src/poda/p07-5-operational-broker.js";

interface RecordedRequest {
	readonly bodyBytes: number;
	readonly usage: { readonly input: number; readonly cached: number; readonly output: number };
	readonly toolCalls: readonly { readonly name: string; readonly arguments: Record<string, unknown>; readonly isError: boolean }[];
}

export const STEP_03 = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/poda-observer-step-03.json"), "utf8")) as {
	readonly pausedBodyBytes: number;
	readonly requests: readonly RecordedRequest[];
};

export const STEP_03_RENDERER = STEP_03.requests[3]!.toolCalls[0]!.arguments.content as string;
export const STEP_03_EDIT = (STEP_03.requests[4]!.toolCalls[0]!.arguments.edits as { oldText: string; newText: string }[])[0]!;

/** The five answered requests, in the order the model sent them. */
export const step03Script = (): PodaBrokerScriptStep[] =>
	STEP_03.requests.slice(0, 5).map((request, index) => ({
		type: "tool_calls",
		toolCalls: request.toolCalls.map((call, position) => ({ id: `step03_${index + 1}_${position + 1}`, name: call.name, arguments: call.arguments })),
		usage: request.usage,
	}));

/**
 * Test double: the edits that a session could make to finish that renderer. The
 * scripted provider sends them in temporary workspaces. They are not the PODA
 * renderer and no checkpoint holds them.
 */
export const STEP_03_REPAIR: readonly { readonly oldText: string; readonly newText: string }[] = [
	{
		oldText: "type Known = { readonly known: boolean; readonly value?: unknown };",
		newText: "type Known = PodaObserverKnown<unknown>;",
	},
	{
		oldText: "\tPodaObserverPellizcoView,\n\tPodaObserverToolView,",
		newText: "\tPodaObserverKnown,\n\tPodaObserverPellizcoView,\n\tPodaObserverToolView,",
	},
	{
		oldText: "responses ${publicCount(agent)} tools",
		newText: 'responses ${agent.publicResponses.map(t).join(" / ") || "none"} tools',
	},
	{
		oldText: "\tlines.push(...requiredMain);",
		newText:
			'\tlines.push(...requiredMain, "", tokenLine(view), cacheLine(view), "", "side panel");\n\tfor (const card of view.sideCards) lines.push(`${card.collapsed ? "[+]" : "[-]"} ${card.id} ${t(card.title)}`, ...card.lines.map(t));',
	},
];
