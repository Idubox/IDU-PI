/** The real requests of observer step 05, its model file and the HTML edit that Pi refused. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaBrokerScriptStep } from "../../src/poda/p07-5-operational-broker.js";
import { recordedSteps, type Edit, type RecordedRequest } from "./poda-observer-step-04.js";

export const STEP_05 = JSON.parse(readFileSync(join(process.cwd(), "test/fixtures/poda-observer-step-05.json"), "utf8")) as {
	readonly pausedBodyBytes: readonly number[];
	readonly rejectedBodyBytes: number;
	readonly model: string;
	readonly requests: readonly RecordedRequest[];
};

/** Requests `from` to `to` of the mission, counted from 1, in the order the model sent them. */
export const step05Script = (from = 1, to = STEP_05.requests.length): PodaBrokerScriptStep[] => recordedSteps("step05", STEP_05.requests, from, to);

const [spans, totals, article, afterArticle, panel] = STEP_05.requests[5]!.toolCalls[0]!.arguments.edits as readonly Edit[];

/*
 * Test doubles for the scripted provider. The first one is the refused edit of the
 * model with the two entries that shared a line joined; it meets five of the six
 * criteria. The second one is what the last criterion still asks for.
 */
export const STEP_05_HTML_JOINED: readonly Edit[] = [
	spans!,
	totals!,
	{
		oldText: article!.oldText + afterArticle!.oldText.slice(afterArticle!.oldText.indexOf("\n")),
		newText: `${article!.newText}\n${afterArticle!.newText}`,
	},
	panel!,
];
export const STEP_05_HTML_AGENTS: readonly Edit[] = [
	{
		oldText: "<span>public responses ${agent.publicResponses.length}</span>",
		newText: '<span>public responses ${agent.publicResponses.map((text) => escapeObserverHtml(text)).join(" / ") || "none"}</span>',
	},
	{ oldText: "</p>${responses}${renderTools(agent, index)}", newText: "</p>${renderTools(agent, index)}" },
	{ oldText: '\t\t\tconst responses = agent.publicResponses.length\n\t\t\t\t? agent.publicResponses.map((response) => line(response)).join("\\n")\n\t\t\t\t: line("no public responses");\n', newText: "" },
	{ oldText: "${tabs}\n", newText: "" },
	{ oldText: "${renderConversation(view)}\n", newText: "${tabs}\n${renderConversation(view)}\n" },
];
