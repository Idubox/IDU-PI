/**
 * PODA v0.1 — executable (but inactive) first self-development mission and
 * minimal LIVE test contracts.
 *
 * The first mission's deliverables are verified by protected build/tests and a
 * randomized protected acceptance script; an empty, incomplete or hardcoded UI
 * cannot pass. The minimal LIVE contract is synthetic D0, one turn, and stays
 * inactive until an approved activation artifact exists.
 */
import type { PodaInputReservationProfile } from "./p07-5-input-estimate.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PodaV01MissionSpec } from "./p07-5-mission-runtime.js";
import type { PodaVerifierArtifactSource, PodaVerifierCriteria } from "./p07-5-two-phase-verifier.js";
import type { PodaSanitizedSelfDevWorkspacePlan } from "./poda-mission-contract.js";
import { PODA_OBSERVER_SIDE_CARD_IDS } from "./poda-observer-contract.js";
import { buildPodaCommandCodeReasoningProfile } from "./p07-5-reasoning-profile.js";
import { PODA_OBSERVER_UNIT_CHECKS } from "./p07-5-observer-unit-checks.js";
import type { PodaPreventivePauseSpec } from "./p07-5-preventive-pause.js";
import {
	derivePodaUnitWatermark,
	estimatePodaContextBodyBytes,
	PODA_HANDOFF_BYTES,
	PODA_WORKSPACE_NOTE_BYTES,
	podaAuthorizedMaxBodyBytes,
	podaJsonBytes,
	readPodaWorkingContext,
	type PodaWorkingContextRange,
} from "./p07-5-working-context.js";
import type {
	PodaLiveActivationEnvelope,
} from "./p07-5-live-readiness.js";
import {
	PODA_LIVE_MINIMAL_BUDGET,
	PODA_LIVE_MINIMAL_POLICY,
	PODA_LIVE_PROVIDER_IDENTITY,
	PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
} from "./p07-5-live-readiness.js";

export const PODA_OBSERVER_MISSION_ID = "poda-first-selfdev-readonly-observer";
export const PODA_LIVE_MINIMAL_MISSION_ID = "poda-live-minimal-d0";

/**
 * Observer development mission per-request output ceiling. This is a mission
 * policy value, not a verified provider/model capability claim: the model can
 * still terminate earlier with length. 512 (legacy minimal) was exhausted
 * entirely by reasoning in R3; 8192 leaves room for reasoning + visible text +
 * tool-call arguments while broker admission still clamps against remaining
 * mission gross/new budgets and reserves. It is intentionally mission-specific.
 */
export const PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST = 8192;

/**
 * Line ranges of the observer contract and journal types that work units read with
 * Pi's read tool offset/limit instead of whole files. Broker admission counts every
 * body byte as a token with no cache credit, so reading a whole 19 KB contract plus
 * documents in unit 1 (about 38 KB in R5) made later requests inadmissible. Each
 * range carries start/end anchors that a test pins against the real files, so the
 * ranges cannot drift silently. A unit reads only the ranges it does not already
 * hold in context.
 */
export const PODA_OBSERVER_READ_RANGES = Object.freeze({
	foundation: { file: "src/poda/poda-observer-contract.ts", offset: 1, limit: 53, startsWith: "/**", endsWith: "readonly value: null };" },
	viewTypes: { file: "src/poda/poda-observer-contract.ts", offset: 55, limit: 158, startsWith: "export interface PodaObserverCostView", endsWith: "}" },
	eventRules: { file: "src/poda/poda-observer-contract.ts", offset: 214, limit: 66, startsWith: "/**", endsWith: "}" },
	visualSpec: { file: "src/poda/poda-observer-contract.ts", offset: 281, limit: 85, startsWith: "export const PODA_OBSERVER_VISUAL_SPECIFICATION", endsWith: "});" },
	futureContract: { file: "src/poda/poda-observer-contract.ts", offset: 367, limit: 44, startsWith: "export const PODA_FUTURE_OBSERVER_CONTRACT", endsWith: "});" },
	journalEvent: { file: "src/poda/poda-event-journal.ts", offset: 44, limit: 7, startsWith: "export interface PodaJournalEvent", endsWith: "}" },
	modelContract: { file: "src/poda/poda-observer-contract.ts", offset: 31, limit: 213, startsWith: "/** Collapsible panels", endsWith: "are rejected." },
	renderRules: { file: "src/poda/poda-observer-contract.ts", offset: 237, limit: 31, startsWith: " * - Each required side card", endsWith: "*/" },
	knownType: { file: "src/poda/poda-observer-contract.ts", offset: 50, limit: 4, startsWith: "/** Values the UI must render", endsWith: "readonly value: null };" },
	cardIds: { file: "src/poda/poda-observer-contract.ts", offset: 31, limit: 23, startsWith: "/** Collapsible panels", endsWith: "readonly value: null };" },
	inputType: { file: "src/poda/poda-observer-contract.ts", offset: 197, limit: 16, startsWith: "export interface PodaObserverInput", endsWith: "}" },
	htmlSafety: { file: "src/poda/poda-observer-contract.ts", offset: 249, limit: 17, startsWith: " * - HTML safety", endsWith: "updated HTML renders." },
	viewRoot: { file: "src/poda/poda-observer-contract.ts", offset: 158, limit: 38, startsWith: "export interface PodaObserverSideCard", endsWith: "}" },
	cardRules: { file: "src/poda/poda-observer-contract.ts", offset: 237, limit: 12, startsWith: " * - Each required side card", endsWith: "incremental HTML/terminal renders." },
	testContract: { file: "src/poda/poda-observer-contract.ts", offset: 31, limit: 218, startsWith: "/** Collapsible panels", endsWith: "incremental HTML/terminal renders." },
} as const);

const OBSERVER_MODEL_FILE = "src/poda/observer/observer-model.ts";
const OBSERVER_RENDER_FILE = "src/poda/observer/observer-render.ts";
const OBSERVER_HTML_FILE = "src/poda/observer/observer-html.ts";
const OBSERVER_TESTS_FILE = "test/poda-observer.test.ts";
/** The prompts ask for about 10,000 characters per renderer; JSON escapes add about a tenth. */
const OBSERVER_RENDERER_BYTES = 10_000;
const OBSERVER_RENDERER_MAX_BYTES = 11_000;

/** The contract asks for unambiguous labels; this is the form that its protected acceptance reads. */
const OBSERVER_FIELD_FORM =
	"Field form, the label followed by a space and the value, with unknown for an unknown value: API-equivalent <v>; Additional spend <v>; Included credits <v>; Quota remaining <v> reset <v>; Tokens gross <v> new <v> input <v> output <v>; Cache read <v> write <v> reservations <v>. Use these label words only for these values, one line each, and print a value exactly as String(value) does: no currency sign and no rounding.";

/**
 * What each unit reads, whatever earlier units did. Observer step 01 skipped the
 * finished unit 1, so unit 2 started without the lines that unit 1 used to read;
 * its prompt named neither them nor the file to edit, and the whole contract was
 * read in blocks, twice.
 */
const OBSERVER_UNIT_READS: Readonly<Record<string, { readonly ranges: readonly (keyof typeof PODA_OBSERVER_READ_RANGES)[]; readonly model?: true; /** Read by the controller only: it exists after a pause in the middle of the unit. */ readonly output?: string }>> = {
	"observer-helpers": { ranges: ["foundation"], model: true },
	"observer-build-view": { ranges: ["modelContract"], model: true },
	"observer-apply-event": { ranges: ["modelContract", "journalEvent"], model: true },
	"observer-render": { ranges: ["foundation", "viewTypes", "renderRules", "visualSpec"], output: OBSERVER_RENDER_FILE },
	"observer-html": { ranges: ["foundation", "viewTypes", "renderRules", "visualSpec"], output: OBSERVER_HTML_FILE },
	"observer-tests": { ranges: ["testContract", "journalEvent"], output: OBSERVER_TESTS_FILE },
};

function observerWorkingContext(workUnitId: string): PodaWorkingContextRange[] {
	const reads = OBSERVER_UNIT_READS[workUnitId];
	if (!reads) return [];
	return [
		...reads.ranges.map((name) => {
			const { file, offset, limit } = PODA_OBSERVER_READ_RANGES[name];
			return { path: file, offset, limit };
		}),
		...(reads.model ? [{ path: OBSERVER_MODEL_FILE }] : []),
		...(reads.output ? [{ path: reads.output }] : []),
	];
}

/** What a renderer that already exists still needs. Its file, its defects and the types they name come from the controller. */
const OBSERVER_REPAIR_READS: Readonly<Record<string, readonly (keyof typeof PODA_OBSERVER_READ_RANGES)[]>> = {
	"observer-build-view": ["knownType", "viewTypes"],
	"observer-apply-event": ["knownType", "viewTypes"],
	"observer-render": ["knownType", "viewRoot", "cardRules"],
	"observer-html": ["cardIds", "viewRoot", "htmlSafety"],
	"observer-tests": ["knownType", "viewRoot", "inputType", "journalEvent"],
};

/** Field values as both renderers print them, and the rule of each one for agents and cards. */
const OBSERVER_RENDER_AGENT_RULES =
	"Give every agent one line, before any other line that names it: agent <executorId> session <sessionId> status <status> responses <public responses> tools <tool names and paths>. Under each side-panel group print its card ids and the card lines verbatim.";
const OBSERVER_HTML_AGENT_RULES =
	"Give every agent one block element with its executorId, the text of each public response (not how many there are) and its tool names inside, and only inline tags (span, strong, em, code) in it, because a nested p, li or details starts another line. That element is the first of the document that names the agent: the per-agent tabs, the tool details and the side panel come after the agents in the source, and flex-direction: column-reverse can still show the tabs above them.";
const OBSERVER_HTML_CARD_RULES =
	"Write each side card of view.sideCards as <details data-card=\"<id>\" ...><summary>title</summary> and its escaped lines, one per block element.";
const OBSERVER_HTML_MARKUP_RULES =
	"Use no tag or attribute outside the contract list: no lang, meta, title, nav, aside, footer, button or comments. CSS: flat rules with common color, background, border, margin, padding, font, flex, grid-template-columns, gap, size, overflow and shadow properties; no at-rules, var(), repeat(), minmax(), content, filter, animation or color-scheme.";
const OBSERVER_PANEL_GROUPS =
	"(sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco, Engram/memory)";

/** In observer step 03 an edit quoted 19 lines, added one tab that the file does not have and was refused. */
const OBSERVER_EDIT_RULES =
	"In every edit, oldText is the fewest whole consecutive lines that hold the change, normally one to three, copied exactly from the file, with no space or tab added before the first one, and it must appear only once in the file.";

/** In observer step 05 two of the five entries of one call quoted the same line, and Pi refused the five. */
const OBSERVER_REPAIR_CALL_RULES =
	"Make each independent change in its own edit call, all of them in the same answer and up to about 5,000 characters in total: a refused call does not undo the others. Never quote the same line in two entries or two calls: changes to the same line or to lines next to each other go together in one entry. To add a new function or section, quote only one line that no other change touches.";

/** What the protected acceptance reads in the view and its cards. The contract asks for it without naming the labels. */
const OBSERVER_MODEL_RULES =
	"Sessions: use input.sessions, or when it is missing one entry per distinct agent sessionId that is not null, with every executorId that uses it, and continuity and reused unknown; topBar.sessionCount counts them. Conversation: one entry {role: \"assistant\", text: String(data.summary || \"\"), at} per executor_response event of input.events, in order. Side cards: their lines show the values of the same view, also after applyJournalEvent, so derive them in one function that buildObserverView and applyJournalEvent both call last. Every field is its label, a space and its value, with unknown for an unknown value, and a card without data has one line that says unknown. Lines per card: sessions: session <id> executors <ids> continuity <v> reused <v>, one line per session; backpacks: tools <v>, skills <v>, mcp <v>, and capability <id> state <v> evidence <v> per capability; changes: change <path> status <v> authorized or unauthorized diff <v>, one line per change; evidence: evidence <kind> status <v> ref <v>, one line per entry; engram: engram <state> read <v> write <v>; quotas: quota remaining <v> reset <v>; tokens: gross <v> new <v> input <v> output <v>; cache: read <v> write <v> reservations <v>; economy: API-equivalent <v>, additional spend <v>, included credits <v>; memory: memory unknown; cerebelo: decision <id> route <v> reason <v> constraints <list>, one line per decision; pellizco: verdict <v> defects <id and reason of each> reasons <list> evidence <refs>.";

function observerRepairPrompt(params: { readonly unit: string; readonly file: string; readonly exported: string; readonly rules: string; readonly stage: string }): string {
	return [
		`Work unit ${params.unit}, repair of ${params.file}. This file exports ${params.exported} for the approved PODA Cockpit panel and an earlier session left it unfinished.`,
		"Correct the criteria that the controller lists below, and change nothing that already works: keep the structure, the look and the names of the file.",
		"If the text of the file is included below, do not read it again, and do not read the contract: the lines that this repair needs are included too, except those that the controller lists as left out. If a name that you need is missing, read only the few lines that define it.",
		`Finished, the file follows these rules. ${params.rules} ${params.stage}`,
		"Preserve unknown as unknown and a legitimate zero as 0, and never expose private reasoning.",
		`${OBSERVER_REPAIR_CALL_RULES} ${OBSERVER_EDIT_RULES} Do not write the whole file again and do not start other files.`,
		"The controller checks the file afterwards (partial checks, not final acceptance).",
	].join(" ");
}

const OBSERVER_REPAIR_PROMPTS: Readonly<Record<string, string>> = {
	"observer-build-view": observerRepairPrompt({
		unit: "2 of 7 (buildObserverView)",
		file: OBSERVER_MODEL_FILE,
		exported: "buildObserverView(input) and applyJournalEvent(view, event)",
		rules: OBSERVER_MODEL_RULES,
		stage: "Correct both functions in this repair when they share the defect. Keep every export, and never mutate the arguments.",
	}),
	"observer-apply-event": observerRepairPrompt({
		unit: "3 of 7 (applyJournalEvent)",
		file: OBSERVER_MODEL_FILE,
		exported: "buildObserverView(input) and applyJournalEvent(view, event)",
		rules: OBSERVER_MODEL_RULES,
		stage: "Keep every export, keep repeated events without effect, and never mutate the arguments.",
	}),
	"observer-render": observerRepairPrompt({
		unit: "4 of 7 (terminal renderer)",
		file: OBSERVER_RENDER_FILE,
		exported: "renderObserverTerminal(view)",
		rules: `${OBSERVER_FIELD_FORM} ${OBSERVER_RENDER_AGENT_RULES}`,
		stage: `If the side panel is missing, add it with its groups ${OBSERVER_PANEL_GROUPS}.`,
	}),
	"observer-html": observerRepairPrompt({
		unit: "5 of 7 (HTML renderer)",
		file: OBSERVER_HTML_FILE,
		exported: "renderObserverHtml(view)",
		rules: `(1) Values. ${OBSERVER_FIELD_FORM} (2) Agents. ${OBSERVER_HTML_AGENT_RULES} (3) Side panel. ${OBSERVER_HTML_CARD_RULES} If the side panel is missing, add it with its groups ${OBSERVER_PANEL_GROUPS} as details/summary sections. (4) Markup. ${OBSERVER_HTML_MARKUP_RULES}`,
		stage: "Escape every dynamic text.",
	}),
	"observer-tests": observerRepairPrompt({
		unit: "7 of 7 (tests)",
		file: OBSERVER_TESTS_FILE,
		exported: "no function: it holds the node:test tests of the observer",
		rules: "At least five tests pass, they fail if the observer stops working, and the file imports the observer only from ../src/poda/observer/index.js and nothing else except node:test, node:assert/strict and the contract and journal types.",
		stage: "When a test expects something that the observer does not promise, correct the test. Edit the observer only when it breaks its contract.",
	}),
};

/** Size of a finished file, when it is not the one of a renderer: what a repair adds is shorter than a construction. */
const OBSERVER_FILE_BYTES: Readonly<Record<string, number>> = { "observer-build-view": 8_000, "observer-apply-event": 8_000, "observer-tests": 5_000 };

function observerRepair(workUnitId: string): PodaV01MissionSpec["turns"][number]["repair"] {
	const prompt = OBSERVER_REPAIR_PROMPTS[workUnitId];
	if (!prompt) return null;
	return {
		prompt,
		expectedFileBytes: OBSERVER_FILE_BYTES[workUnitId] ?? OBSERVER_RENDERER_BYTES,
		context: OBSERVER_REPAIR_READS[workUnitId]!.map((name) => {
			const { file, offset, limit } = PODA_OBSERVER_READ_RANGES[name];
			return { path: file, offset, limit };
		}),
		declarationsFrom: PODA_OBSERVER_READ_RANGES.viewTypes.file,
	};
}

type PodaObserverReadRange = (typeof PODA_OBSERVER_READ_RANGES)[keyof typeof PODA_OBSERVER_READ_RANGES];

function observerReadRange(range: PodaObserverReadRange): string {
	return `${range.file} (read offset ${range.offset}, limit ${range.limit})`;
}

function observerReadDirective(workUnitId: string): string {
	const ranges = observerWorkingContext(workUnitId).filter(({ path }) => path !== OBSERVER_UNIT_READS[workUnitId]?.output).map((range) =>
		range.offset === undefined ? `${range.path} (whole file)` : `${range.path} (read offset ${range.offset}, limit ${range.limit})`,
	);
	return `read only the listed line ranges you do not already hold in context (after a fresh-session checkpoint transition no prior read content is held, so read every listed range that is not included below as recovered context): ${ranges.join(", ")}. They hold the contract of this unit; the other lines belong to other units. If a name that you need is missing there, read only the few lines that define it, never a whole block or file`;
}

/**
 * Starting values for this mission, not a general preference. Replaying the
 * request sizes of R6, a 32 KiB watermark pauses before request 11 with 10 538
 * new tokens settled, while R6 went on to 28 339 and ended in a truncated call.
 * 4 096 output tokens is half of the per-request ceiling: enough for a staged
 * renderer edit. Units that write one small file need less.
 */
export const PODA_OBSERVER_PREVENTIVE_PAUSE: PodaPreventivePauseSpec = Object.freeze({
	enabled: true,
	profileId: "poda-observer/v1",
	mission: {
		bodyWatermarkBytes: 32_768,
		minimumUsefulOutputTokens: 4_096,
		provenance: "r6_request_sizes_replayed_offline",
		justification:
			"Pauses the R6 trajectory before request 11 with 10538 new tokens settled; keeps room for a staged renderer edit.",
	},
	byTask: {
		"small-file": {
			minimumUsefulOutputTokens: 1_024,
			provenance: "observer_unit_sizes",
			justification: "Helpers and the public index are short files; 1024 tokens write either of them.",
		},
	},
	byOperation: {
		localized_edit: {
			minimumUsefulOutputTokens: 2_048,
			provenance: "observer_real_edits_r5_to_step_03",
			justification:
				"The largest of the real edits used 1544 output tokens; 5000 characters, the limit that the repair prompt sets, need about 1920 at the lowest measured density of 2.6 bytes per token.",
		},
		correction: {
			minimumUsefulOutputTokens: 1_024,
			provenance: "observer_real_corrections_r6",
			justification: "Corrections of one point used between 125 and 427 output tokens.",
		},
	},
	limits: { maxPausesPerWorkUnit: 2, maxPausesPerMission: 4, maxFreshSessionsPerMission: 4 },
});

/**
 * v2 of the profile. 32 KiB was measured on another trajectory, and the context
 * of a unit plus its first write can be larger: step 01 was paused by 685 bytes
 * with the budget still admissible. Each module unit gets a watermark from the
 * files it reads, measured here, so the operator authorizes the exact figures.
 * The budget sets the maximum, and short files keep the baseline.
 */
export function buildPodaObserverPreventivePause(params: {
	readonly turns: PodaV01MissionSpec["turns"];
	readonly workspaceSourceDir: string;
	readonly maxNewTokens: number;
	readonly inputReservation?: PodaInputReservationProfile | null;
}): PodaPreventivePauseSpec {
	const { mission } = PODA_OBSERVER_PREVENTIVE_PAUSE;
	const minimumUsefulOutputTokens = mission.minimumUsefulOutputTokens!;
	const authorizedMaxBodyBytes = podaAuthorizedMaxBodyBytes(params.maxNewTokens, minimumUsefulOutputTokens, Boolean(params.inputReservation));
	const baselineBytes = Math.min(mission.bodyWatermarkBytes!, authorizedMaxBodyBytes);
	return {
		...PODA_OBSERVER_PREVENTIVE_PAUSE,
		profileId: "poda-observer/v2",
		mission: { ...mission, bodyWatermarkBytes: baselineBytes },
		authorizedMaxBodyBytes,
		byWorkUnit: Object.fromEntries(
			params.turns
				.filter((turn) => turn.taskProfile === "module")
				.map((turn) => {
					const unit = derivePodaUnitWatermark({
						workUnitId: turn.workUnitId!,
						promptBytes: podaJsonBytes(turn.prompt) + (turn.repair ? PODA_WORKSPACE_NOTE_BYTES : 0),
						context: readPodaWorkingContext(params.workspaceSourceDir, turn.workingContext ?? []),
						minimumUsefulOutputTokens,
						baselineBytes,
						authorizedMaxBodyBytes,
					});
					if (!turn.repair) return [turn.workUnitId!, unit] as const;
					// After a pause in the middle of the unit, the next session is a repair of its file.
					const path = turn.partialCriteria?.flatMap((criterion) => criterion.moduleChecks ?? [])[0]?.path;
					const existing = path ? (readPodaWorkingContext(params.workspaceSourceDir, [{ path }]).excerpts[0]?.text ?? "") : "";
					const repairBytes =
						estimatePodaContextBodyBytes(
							podaJsonBytes(turn.repair.prompt) + PODA_WORKSPACE_NOTE_BYTES,
							readPodaWorkingContext(params.workspaceSourceDir, turn.repair.context),
						) +
						PODA_HANDOFF_BYTES +
						Math.max(OBSERVER_RENDERER_MAX_BYTES, podaJsonBytes(existing));
					return [turn.workUnitId!, { ...unit, freshSessionBodyBytes: Math.min(unit.freshSessionBodyBytes!, repairBytes) }] as const;
				}),
		),
	};
}

const OBSERVER_TASK_PROFILES: Readonly<Record<string, string>> = {
	"observer-helpers": "small-file",
	"observer-index": "small-file",
};

/** Text alone ("contains known") proved nothing in R6; behaviour decides if a unit is done. */
function withObserverUnitChecks(turns: PodaV01MissionSpec["turns"]): PodaV01MissionSpec["turns"] {
	return turns.map((turn) => {
		const id = turn.workUnitId!;
		const [criterion, ...rest] = turn.partialCriteria!;
		return {
			...turn,
			taskProfile: OBSERVER_TASK_PROFILES[id] ?? "module",
			workingContext: observerWorkingContext(id),
			repair: observerRepair(id),
			partialCriteria: [{ ...criterion!, moduleChecks: PODA_OBSERVER_UNIT_CHECKS[id]! }, ...rest],
		};
	});
}

/** Legacy minimal one-turn mission retains its explicit small output ceiling. */
export const PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST = 512;

export const PODA_REASONING_PROBE_MISSION_ID = "poda-reasoning-write-probe-d0";

/**
 * Independent, reduced and explicit D0 probe budget. One request/turn/process
 * is enough for a small programming write; 20k gross / 12k new leaves room for
 * the 8192 output ceiling under the precautionary byte admission ceiling while
 * staying far below the observer mission budget. Quota caps and reserves stay
 * conservative; no additional USD spend and no fallback are permitted.
 */
export const PODA_REASONING_PROBE_BUDGET = Object.freeze({
	maxTurns: 1,
	maxGenerativeProcesses: 1,
	maxGrossTokens: 20_000,
	maxNewTokens: 12_000,
	maxWallClockMs: 120_000,
	maxNativeActivityEvents: 20,
	maxAdditionalUsd: 0,
	providerCaps: Object.freeze({ commandcode: Object.freeze({ max5hPp: 1, maxWeeklyPp: 0.5 }) }),
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export const PODA_REASONING_PROBE_POLICY = Object.freeze({
	...PODA_LIVE_MINIMAL_POLICY,
	policyVersion: "poda-reasoning-write-probe/v1",
	reasoningEffortControlRequired: true,
	effectiveEffortObservability: "unknown_until_provider_evidence",
	noModelOrProviderFallback: true,
	independentBehavioralAcceptance: true,
});

export const PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT = [
	"const fs=require('fs');",
	"const src=fs.readFileSync('temperature.mjs','utf8');",
	"const bytes=Buffer.byteLength(src,'utf8');",
	"if(bytes<80||bytes>8000) throw new Error('temperature.mjs size out of bounds: '+bytes);",
	"import('./temperature.mjs').then((m)=>{",
	"const near=(a,b)=>typeof a==='number'&&Number.isFinite(a)&&Math.abs(a-b)<1e-9;",
	"for(const [c,f] of [[0,32],[100,212],[-40,-40],[37,98.6]]){ if(!near(m.celsiusToFahrenheit(c),f)) throw new Error('celsiusToFahrenheit failed for '+c); }",
	"for(const [f,c] of [[32,0],[212,100],[-40,-40],[100,37.8]]){ if(!near(m.fahrenheitToCelsius(f),c)) throw new Error('fahrenheitToCelsius failed for '+f); }",
	"console.log('PODA_REASONING_WRITE_PROBE_OK');",
	"}).catch((err)=>{console.error(err&&err.stack||String(err));process.exit(1);});",
].join("");

/**
 * Observer mission policy. It preserves the minimal LIVE safety invariants but
 * is a distinct policy identity: the observer mission is multi-turn, read-only
 * in its product behavior, has controller-owned protected command execution and
 * permits corrective turns only from sanitized verified defects.
 */
export const PODA_OBSERVER_POLICY = Object.freeze({
	...PODA_LIVE_MINIMAL_POLICY,
	policyVersion: "poda-observer-readonly/v1",
	observerIsReadOnly: true,
	observerConsumesInference: false,
	controllerRunsProtectedCommands: true,
	correctiveTurnsFromSanitizedDefectsOnly: true,
	agentTools: Object.freeze(["read", "write", "edit"]),
});

export const PODA_OBSERVER_REQUIRED_FILES = Object.freeze([
	{ path: "src/poda/observer/index.ts", minBytes: 120 },
	{ path: "src/poda/observer/observer-model.ts", minBytes: 600 },
	{ path: "src/poda/observer/observer-render.ts", minBytes: 600 },
	{ path: "src/poda/observer/observer-html.ts", minBytes: 300 },
	{ path: "test/poda-observer.test.ts", minBytes: 300 },
]);

export const PODA_OBSERVER_AUTHORIZED_PATHS = Object.freeze([
	"src/poda/observer/**",
	"test/poda-observer.test.ts",
]);

export const PODA_OBSERVER_WORKSPACE_PLAN: PodaSanitizedSelfDevWorkspacePlan = Object.freeze({
	schemaVersion: 1,
	missionId: PODA_OBSERVER_MISSION_ID,
	sourceRepoRole: "approved_snapshot_source_only",
	sourceRepoClassifiedAsD0: false,
	derivedWorkspaceKind: "isolated_copy_without_git_history_secrets_or_global_config",
	sourceAllowlist: Object.freeze([
		"package.json",
		"tsconfig.json",
		"src/poda/poda-observer-contract.ts",
		"src/poda/poda-event-journal.ts",
		"docs/poda/poda-mission-contract.md",
	]),
	authorizedNewDirectories: Object.freeze(["src/poda/observer", "test"]),
	excludedPatterns: Object.freeze([
		".git/**",
		".env",
		".env.*",
		"**/*secret*",
		"**/*.key",
		"**/*.pem",
		"**/auth.json",
		"**/credentials*",
		"**/node_modules/**",
		"dist/**",
		"openspec/**",
		"odd/**",
		"C:/Users/**",
		"/home/**",
		"src/poda/verifier/**",
		"src/poda/pellizco.ts",
		"src/poda/poda-budget-ledger.ts",
	]),
	requiresSecretAndPiiScan: true,
	requiresExplicitDataClassAssignmentAfterSanitization: true,
	proposedDerivedWorkspaceDataClass: "D0",
	notes: Object.freeze([
		"Only the explicit observer dependency closure is copied; node_modules is mounted read-only from the approved dependency store.",
		"Protected verifier artifacts, secrets, private memories and the rest of the repository are never copied.",
		"The derived copy receives D0 only after a clean secret/PII scan; the source repository remains outside mission authorization.",
		"Build and tests must run in the derived workspace before the mission is authorized.",
	]),
});

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function artifactSource(params: {
	repoRoot: string;
	revisionSha: string;
	artifactPath: string;
}): PodaVerifierArtifactSource {
	return {
		kind: "approved_revision",
		repoRoot: params.repoRoot,
		approvedRevisionSha: params.revisionSha,
		artifactPath: params.artifactPath,
		artifactSha256: sha256File(join(params.repoRoot, params.artifactPath)),
	};
}

export interface PodaObserverMissionBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly observerAcceptanceArtifactPath: string;
	readonly observerWorkerArtifactPath: string;
	readonly observerObservationArtifactPath: string;
	readonly piPackageDir: string;
	readonly dependencySourceDir: string;
	readonly workspaceSourceDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
	readonly untrustedCandidateCheckpoint?: {
		readonly checkpointId: string;
		readonly sourceSha256: string;
		readonly artifactSha256: string;
		readonly relativePath: string;
		readonly authorizedForMission: true;
		readonly untrusted: true;
	} | null;
}

function observerCriteria(missionId: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
		forbiddenPaths: [
			"package.json",
			"tsconfig.json",
			"src/poda/poda-observer-contract.ts",
			"src/poda/poda-event-journal.ts",
			"src/poda/verifier/observer-acceptance.cjs",
			"src/poda/verifier/p07-5-observer-candidate-worker.cjs",
			"src/poda/verifier/p07-5-observer-observation.cjs",
		],
		generatedPaths: ["dist/**"],
		requiredFiles: PODA_OBSERVER_REQUIRED_FILES.map((file) => ({
			path: file.path,
			minBytes: file.minBytes,
		})),
		commands: [
			{ id: "typescript-build", command: "node", args: ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json"], timeoutMs: 120_000, stage: "build" },
			{ id: "observer-unit-tests", command: "node", args: ["--test", "dist/test/poda-observer.test.js"], timeoutMs: 120_000, stage: "test" },
			{
				id: "observer-protected-acceptance",
				command: "node",
				args: ["/verifier/observer-acceptance.cjs", "--tag", "{{RANDOM_TAG}}"],
				timeoutMs: 120_000,
				captureStdout: true,
				stage: "acceptance",
			},
		],
		observerAcceptance: {
			requiredSections: [...PODA_OBSERVER_SIDE_CARD_IDS],
		},
	};
}

export function buildPodaObserverFirstMissionSpec(options: PodaObserverMissionBuildOptions): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	const acceptance = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerAcceptanceArtifactPath,
	});
	const worker = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerWorkerArtifactPath,
	});
	const observation = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.observerObservationArtifactPath,
	});
	const budget = {
		maxTurns: 8,
		maxGenerativeProcesses: 8,
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		maxWallClockMs: 900_000,
		maxNativeActivityEvents: 120,
		maxAdditionalUsd: 0,
		providerCaps: { commandcode: { max5hPp: 5, maxWeeklyPp: 2 } },
		reserve5hPct: 20,
		reserveWeeklyPct: 25,
	};
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_OBSERVER_MISSION_ID,
			objective:
				"Develop PODA's first read-only observability interface from the sanitized dependency-closed workspace as the approved PODA Cockpit operational panel in neon, inspired by Gentle Shell, separating equivalent cost, real spend and quotas.",
			acceptanceCriteria: [
				"The sanitized workspace builds and the observer unit tests pass.",
				"The protected randomized acceptance script passes all required surfaces with content and behavior checks: top bar, collapsible side cards, conversation, per-agent streams, tools/events, sessions, backpacks, changes, evidence, Engram, quotas, tokens, cache, economy, memory, Cerebelo and El Pellizco.",
				"The interface follows the approved PODA Cockpit operational-panel visual specification: thin top bar, approximately 70/30 main/side-panel split, compact general/per-agent tabs, very dark navy background, thin violet borders, legible monospace typography, discreet state colors, groupable/collapsible tools, understandable limit/interruption/stagnation warnings, collapsed technical events by default, no private reasoning, no giant metric cards or enterprise dashboard appearance, and no new cockpit or duplicated input surface; deterministic renders are prepared for later separate operator usability review.",
				"Backpacks expose tools, skills, MCP and exposed/omitted/unknown capabilities with evidence; changes show paths, status and authorized diff state; evidence references journal/ledger/verifications/artifacts; sessions show identifiers, executors, continuity and reuse.",
				"Engram renders available, unavailable, not_mounted and unknown states plus effective read/write permissions without fabricating data.",
				"Tokens/cache differentiate gross, new, input, output, cacheRead, cacheWrite and conservative reservations; economy keeps additional spend, API-equivalent cost, included credits and quotas separate.",
				"Missing data renders as unknown or explicit states; legitimate zero values render as 0. Public responses per agent, incremental journal updates and duplicate-event idempotence are preserved.",
				"Observing consumes no inference, alters no agent context/cache/sessions/controller state, writes no files and interrupts no session.",
				"Empty files, missing exports, incomplete surfaces, forged output and hardcoded/fictitious output are rejected by El Pellizco.",
			],
			authorizedPaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
			dataClass: "D0",
			budget,
			deadline: { maxWallClockMs: budget.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: [...PODA_OBSERVER_AUTHORIZED_PATHS],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "off",
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: 240_000,
			memoryArmId: "main",
			dependencySourceDir: options.dependencySourceDir,
		},
		turns: withObserverUnitChecks([
			{
				workUnitId: "observer-helpers",
				criterionRef: "observer-helpers",
				responsibility: "Small initial write of passive pure helpers for the observer model",
				minimumOutputTokens: 512,
				partialCriteria: [
					{
						id: "unit-1-helpers",
						description: "Small initial observer-model.ts helper foundation exists and contains known/unknown helpers; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/observer-model.ts", minBytes: 200, containsText: "known" },
							{ path: "src/poda/observer/observer-model.ts", containsText: "unknown" },
						],
					},
				],
				prompt:
					"Work unit 1 of 7 (responsibility fragment: pure helpers). Read only " + observerReadRange(PODA_OBSERVER_READ_RANGES.foundation) + " with the read tool's offset and limit; do not read whole files, docs/poda/poda-mission-contract.md, package.json or tsconfig.json. If src/poda/observer/observer-model.ts already exists as the mission-authorized untrusted partial checkpoint, treat it as untrusted input, validate it against the contract, preserve its valid passive helper foundation and extend it incrementally; do not overwrite or discard it. Otherwise create a small initial src/poda/observer/observer-model.ts with only the passive pure helper foundation: PodaObserverKnown constructors and known-or-unknown helpers and safe terminal/HTML escaping helpers (deterministic fixtures belong to the next unit). Export exactly these names: known(value), unknownKnown(), knownOrUnknown(value), isKnown(entry), escapeObserverHtml(value) and sanitizeObserverTerminalText(value); null and undefined are unknown, while 0, false and the empty string are known. Write strict TypeScript without @ts- directives; no I/O, inference, network, child processes, timers or state writes. Do not implement buildObserverView or applyJournalEvent in this turn and keep this initial write/update small; later work units edit the same file incrementally. Use only the provided read/write/edit file tools and write only src/poda/observer/observer-model.ts. The controller runs partial unit checks (not final acceptance) and protected verification after later units.",
			},
			{
				workUnitId: "observer-build-view",
				criterionRef: "buildObserverView",
				responsibility: "Incremental edit adding buildObserverView and deterministic fixtures",
				minimumOutputTokens: 1024,
				partialCriteria: [
					{
						id: "unit-2-buildObserverView",
						description: "observer-model.ts exports buildObserverView; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/observer-model.ts", containsText: "export function buildObserverView" },
						],
					},
				],
				prompt:
					"Work unit 2 of 7 (responsibility fragment: buildObserverView). Before editing, " + observerReadDirective("observer-build-view") + ". Make an incremental edit to the existing src/poda/observer/observer-model.ts with small edit calls; do not rewrite the helper foundation. Add export function buildObserverView(input) and deterministic fixture construction matching src/poda/poda-observer-contract.ts: copy known values and unknown markers without fabricating, missing optional input becomes explicit unknown/empty structures, and expose required view fields (topBar, conversation, sessions, agents, backpacks, changes, evidence, engram, usage, cerebelo, pellizco, sideCards, appliedEventKeys, inferenceConsumedByObserver:false). Create one side card per PODA_OBSERVER_SIDE_CARD_IDS entry and record each distinct podaObserverEventKey(event) of input.events once in appliedEventKeys; import both from ../poda-observer-contract.js, where the second is podaObserverEventKey(event: PodaJournalEvent): string. Write strict TypeScript without @ts- directives and never mutate the input. Preserve the existing helpers and exports; keep the module passive and read-only with no I/O, inference, network, child processes or private reasoning. The controller runs partial unit checks (not final acceptance); final protected acceptance remains separate.",
			},
			{
				workUnitId: "observer-apply-event",
				criterionRef: "applyJournalEvent",
				responsibility: "Incremental edit adding pure idempotent applyJournalEvent",
				minimumOutputTokens: 1024,
				partialCriteria: [
					{
						id: "unit-3-applyJournalEvent",
						description: "observer-model.ts exports applyJournalEvent; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/observer-model.ts", containsText: "export function applyJournalEvent" },
						],
					},
				],
				prompt:
					"Work unit 3 of 7 (responsibility fragment: applyJournalEvent). Before editing, " + observerReadDirective("observer-apply-event") + ". Make an incremental edit to src/poda/observer/observer-model.ts with small edit calls; preserve helpers and buildObserverView. Add export function applyJournalEvent(view,event): pure and idempotent using podaObserverEventKey(event: PodaJournalEvent): string from ../poda-observer-contract.js, appending each canonical key once, applying supported tool_event/executor_response/controller_decision state changes without mutating input or duplicating existing state, and leaving other event types non-corrupting. A decision without a reason keeps reason unknown. Keep the module passive and read-only: no I/O, inference, network, child processes, timers or private reasoning. The controller runs partial unit checks (not final acceptance); final protected acceptance remains separate.",
			},
			{
				workUnitId: "observer-render",
				criterionRef: "renderObserverTerminal",
				responsibility: "Create terminal renderer for approved PODA Cockpit visual specification",
				minimumOutputTokens: 1024,
				partialCriteria: [
					{
						id: "unit-4-renderObserverTerminal",
						description: "observer-render.ts exports renderObserverTerminal; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/observer-render.ts", minBytes: 200, containsText: "export function renderObserverTerminal" },
						],
					},
				],
				prompt:
					"Work unit 4 of 7 (responsibility fragment: terminal renderer). Create src/poda/observer/observer-render.ts exporting renderObserverTerminal(view) for the approved PODA Cockpit operational panel in neon, inspired by Gentle Shell: a human work tool, not an audit or enterprise dashboard. Use a thin top bar with PODA Cockpit, active/configured sessions and executors, accumulated API-equivalent cost, context utilization when available and operational status; approximately 70% conversation/work area and 30% collapsible side panel; compact general and per-agent tabs; very dark navy background, thin violet borders, legible monospace typography and discreet status/error/warning colors; no giant metric cards, oversized numbers, excessive decoration or enterprise dashboard look. Show chronological conversation, public agent responses, groupable/collapsible tool activity, relevant Cerebelo decisions, relevant El Pellizco results, understandable limit/interruption/stagnation warnings and per-agent activity selection; keep technical events collapsed by default and never expose private reasoning. In the side panel group sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco and Engram/memory compactly without unnecessarily displacing conversation. Preserve unknown as unknown, legitimate zero as 0, keep API-equivalent cost, additional spend, included credits and quotas separate, and preserve required contract surfaces and field-value associations. observer-model.ts already exports isKnown(entry) and sanitizeObserverTerminalText(value); import them without reading that file. Before writing, " + observerReadDirective("observer-render") + ". " + OBSERVER_FIELD_FORM + " " + OBSERVER_RENDER_AGENT_RULES + " Build the file in stages by responsibility, in two tool calls of up to about 5,000 characters each, about 10,000 for the whole file: (1) write the file with the top bar, the totals, the agent lines, the conversation, the grouped tool activity and the limit/interruption/stagnation warnings; (2) add the side panel with its groups (sessions/executors, changes/evidence, integrations/backpacks, quotas/tokens/cache/economy, Cerebelo, El Pellizco, Engram/memory) with an edit call. Do not split a stage into many small edits, because each extra call is charged with the whole context again, and never emit the whole renderer in one call. " + OBSERVER_EDIT_RULES + " The controller runs partial unit checks (not final acceptance) and protected verification.",
			},
			{
				workUnitId: "observer-html",
				criterionRef: "renderObserverHtml",
				responsibility: "Create HTML renderer preserving safe markup and approved visual specification",
				minimumOutputTokens: 1024,
				partialCriteria: [
					{
						id: "unit-5-renderObserverHtml",
						description: "observer-html.ts exports renderObserverHtml; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/observer-html.ts", minBytes: 200, containsText: "export function renderObserverHtml" },
						],
					},
				],
				prompt:
					"Work unit 5 of 7 (responsibility fragment: HTML renderer). Create src/poda/observer/observer-html.ts exporting renderObserverHtml(view) for the same approved PODA Cockpit operational panel in neon inspired by Gentle Shell: very dark navy background, thin violet borders, legible monospace typography, discreet state colors, thin top bar with PODA Cockpit and operational indicators, approximately 70% main conversation/work area with 30% collapsible side panel, compact tabs, groupable/collapsible tool activity, understandable warnings and no giant metric cards/oversized numbers/excessive decoration/enterprise dashboard look. Use the dark theme marker data-theme=\"gentle-shell-dark\", details/summary collapsible panels, the same required data-card sections, escaped dynamic text and active-content-safe structural markup with safe CSS only. Keep technical events collapsed by default and never expose private reasoning. The existing cockpit owns the bottom input area; do not build a new cockpit or duplicate interaction mechanisms, and keep the observer passive and read-only. Keep renders deterministic from fixtures so later human visual review can capture them; functional El Pellizco approval is separate from operator usability approval. observer-model.ts already exports isKnown(entry) and escapeObserverHtml(value); import them without reading that file. Before writing, " + observerReadDirective("observer-html") + ". " + OBSERVER_FIELD_FORM + " " + OBSERVER_HTML_AGENT_RULES + " " + OBSERVER_HTML_CARD_RULES + " " + OBSERVER_HTML_MARKUP_RULES + " Build the file in stages by responsibility, in two tool calls of up to about 5,000 characters each, about 10,000 for the whole file: (1) write the file with the document shell (data-theme marker, safe CSS), the top bar, the totals, the agents, the conversation, the grouped tool activity and the warnings; (2) add the side panel with its details/summary sections with an edit call. Do not split a stage into many small edits, because each extra call is charged with the whole context again, and never emit the whole renderer in one call. " + OBSERVER_EDIT_RULES + " Small edit calls to earlier files are allowed only when needed for compatibility. The controller runs partial unit checks (not final acceptance) and protected verification.",
			},
			{
				workUnitId: "observer-index",
				criterionRef: "observerIndex",
				responsibility: "Small public index re-exporting the observer API",
				minimumOutputTokens: 512,
				partialCriteria: [
					{
						id: "unit-6-index",
						description: "index.ts re-exports the stable observer API; not final acceptance.",
						checks: [
							{ path: "src/poda/observer/index.ts", minBytes: 60, containsText: "buildObserverView" },
							{ path: "src/poda/observer/index.ts", containsText: "applyJournalEvent" },
							{ path: "src/poda/observer/index.ts", containsText: "renderObserverTerminal" },
							{ path: "src/poda/observer/index.ts", containsText: "renderObserverHtml" },
						],
					},
				],
				prompt:
					"Work unit 6 of 7 (responsibility fragment: public index). Create src/poda/observer/index.ts as a small entrypoint re-exporting the observer view model, terminal renderer and HTML renderer with stable public API exports buildObserverView, applyJournalEvent, renderObserverTerminal and renderObserverHtml matching the contract. Import only from ./observer-model.js, ./observer-render.js and ./observer-html.js. Do not rewrite the implementation files; use small edit calls only if an export compatibility fix is required. Use only the provided file tools; the controller runs partial unit checks (not final acceptance) and protected verification.",
			},
			{
				workUnitId: "observer-tests",
				criterionRef: "observerTests",
				responsibility: "Focused deterministic observer tests and visual-spec assertions",
				minimumOutputTokens: 512,
				partialCriteria: [
					{
						id: "unit-7-tests",
						description: "poda-observer.test.ts exists with focused deterministic observer tests; not final acceptance.",
						checks: [
							{ path: "test/poda-observer.test.ts", minBytes: 300, containsText: "buildObserverView" },
							{ path: "test/poda-observer.test.ts", containsText: "applyJournalEvent" },
							{ path: "test/poda-observer.test.ts", containsText: "renderObserverHtml" },
						],
					},
				],
				prompt:
					"Work unit 7 of 7 (responsibility fragment: tests). " + observerReadDirective("observer-tests").replace(/^read/, "Read") + ". Create test/poda-observer.test.ts with focused deterministic unit tests for the observer view model, public responses, per-agent selection, collapsible tools, warnings for limits/interruptions/stagnation, unknown vs zero, duplicate-event idempotence, dynamic text escaped in the HTML and field-value associations. Write five to eight short node:test tests in one write call of up to about 5,000 characters, import the observer only from ../src/poda/observer/index.js, and import nothing else except node:test, node:assert/strict and the contract and journal types; the tests must fail if the observer stops working. Use small edit calls on implementation files only if a failing test reveals a concrete defect; do not rewrite multiple large files. The observer follows the approved PODA Cockpit operational panel in neon visual specification (thin top bar, 70/30 main/side-panel split, compact tabs, very dark navy, thin violet borders, monospace, no private reasoning, no new cockpit/input duplication, passive read-only observer). Ensure the tests pin the required behaviors. Do not modify protected dependencies, package.json, tsconfig or verifier artifacts. The controller runs final protected verification and ends the mission early when criteria pass; prepare deterministic renders for later operator visual usability review, which remains separate from the functional verdict.",
			},
		]),
		preventivePause: PODA_OBSERVER_PREVENTIVE_PAUSE,
		contextAdministration: {
			enabled: true,
			defaultMinimumOutputTokens: 512,
			mandatoryInstructions: [
				"authorized paths: src/poda/observer/**, test/poda-observer.test.ts",
				"observer remains passive and read-only; no inference consumption or session interruption",
				"preserve approved PODA Cockpit neon Gentle Shell visual specification",
				"no auto-apply, no auto-merge, service_window_unpinned, no model revision attribution",
			],
		},
		supervisedCycle: {
			enabled: true,
			maxAttempts: 8,
			maxFeedbackChars: 4000,
		},
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_OBSERVER_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: observerCriteria(PODA_OBSERVER_MISSION_ID),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
			protectedArtifacts: [
				{ source: acceptance, targetName: "observer-acceptance.cjs" },
				{ source: worker, targetName: "p07-5-observer-candidate-worker.cjs" },
				{ source: observation, targetName: "p07-5-observer-observation.cjs" },
			],
			dependencySourceDir: options.dependencySourceDir,
		},
		workspace: { kind: "existing", sourceDir: options.workspaceSourceDir },
		memory: {
			armId: "main",
			files: {
				"mission-note.txt": "PODA first self-development mission. The observer must remain read-only and consume no inference.\n",
			},
		},
		cancelAfterMs: null,
		...(options.untrustedCandidateCheckpoint
			? {
					untrustedCandidateCheckpoint: {
						...options.untrustedCandidateCheckpoint,
						authorizedForMission: true as const,
						untrusted: true as const,
					},
				}
			: {}),
	};
}

const OBSERVER_UNIT_FILE: Readonly<Record<string, string>> = {
	"observer-helpers": "src/poda/observer/observer-model.ts",
	"observer-build-view": "src/poda/observer/observer-model.ts",
	"observer-apply-event": "src/poda/observer/observer-model.ts",
	"observer-render": "src/poda/observer/observer-render.ts",
	"observer-html": "src/poda/observer/observer-html.ts",
	"observer-index": "src/poda/observer/index.ts",
	"observer-tests": "test/poda-observer.test.ts",
};

export interface PodaObserverIncrementalOptions extends PodaObserverMissionBuildOptions {
	/** Last unit of this mission. Earlier units stay in it as checks: done ones are skipped without inference. */
	readonly throughWorkUnitId: string;
	readonly missionId: string;
	readonly budget: PodaV01MissionSpec["missionContract"]["budget"];
	readonly project: NonNullable<PodaV01MissionSpec["project"]>;
	/** Reserve from the reported input of the previous request. Absent: one token per byte. */
	readonly inputReservation?: PodaInputReservationProfile | null;
}

/**
 * One small mission of the observer plan. Only the mission that contains the
 * last unit runs the protected acceptance; the others are verified on types,
 * files and unit behaviour, and say so in their contract.
 */
export function buildPodaObserverIncrementalMissionSpec(
	options: PodaObserverIncrementalOptions,
): PodaV01MissionSpec {
	const full = buildPodaObserverFirstMissionSpec(options);
	const last = full.turns.findIndex((turn) => turn.workUnitId === options.throughWorkUnitId);
	if (last < 0) throw new Error(`unknown observer work unit: ${options.throughWorkUnitId}`);
	const turns = full.turns.slice(0, last + 1);
	const closing = turns.length === full.turns.length;
	const files = new Set(turns.map((turn) => OBSERVER_UNIT_FILE[turn.workUnitId!]));
	const { observerAcceptance: _acceptance, ...criteria } = full.verification.criteria;
	return {
		...full,
		missionContract: {
			...full.missionContract,
			missionId: options.missionId,
			budget: options.budget,
			deadline: { maxWallClockMs: options.budget.maxWallClockMs, deadlineAt: null },
			...(closing
				? {}
				: {
						objective: `Partial step of the PODA observer, up to ${options.throughWorkUnitId}. ${full.missionContract.objective}`,
						acceptanceCriteria: [
							`Partial step, not acceptance of the observer: work units up to ${options.throughWorkUnitId} behave as their unit checks require.`,
							"The sanitized workspace type-checks and only authorized files changed.",
							"The protected randomized acceptance of the whole observer stays pending for the closing mission.",
						],
					}),
		},
		turns,
		preventivePause: buildPodaObserverPreventivePause({
			turns,
			workspaceSourceDir: options.workspaceSourceDir,
			maxNewTokens: options.budget.maxNewTokens,
			inputReservation: options.inputReservation,
		}),
		...(options.inputReservation ? { inputReservation: options.inputReservation } : {}),
		supervisedCycle: { ...full.supervisedCycle!, maxAttempts: options.budget.maxTurns },
		verification: {
			...full.verification,
			criteria: closing
				? { ...full.verification.criteria, missionId: options.missionId }
				: {
						...criteria,
						missionId: options.missionId,
						requiredFiles: criteria.requiredFiles.filter((file) => files.has(file.path)),
						commands: [
							{
								id: "typescript-check",
								command: "node",
								args: ["node_modules/typescript/bin/tsc", "-p", "tsconfig.json", "--noEmit"],
								timeoutMs: 120_000,
							},
						],
					},
			...(closing ? {} : { protectedArtifacts: [] }),
		},
		...(closing ? {} : { acceptanceScope: "partial_step" as const }),
		project: options.project,
	};
}

function liveCriteria(missionId: string, nonce: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: ["live-minimal-output.txt"],
		forbiddenPaths: ["input.txt"],
		requiredFiles: [
			{
				path: "live-minimal-output.txt",
				// The contract asks for a file containing the nonce; a nonce-only
				// file is valid and must not fail an arbitrary extra-byte floor.
				minBytes: Math.max(1, nonce.length),
				containsText: nonce,
			},
		],
		commands: [
			{
				id: "minimal-output-nonempty",
				command: "node",
				args: [
					"-e",
					"const fs=require('fs');const t=fs.readFileSync('live-minimal-output.txt','utf8').trim();if(!t)process.exit(1);",
				],
				timeoutMs: 10_000,
			},
		],
	};
}

export interface PodaMinimalLiveBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly workspaceSourceDir: string;
	readonly nonce: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
}

export function buildPodaMinimalLiveMissionSpec(options: PodaMinimalLiveBuildOptions): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_LIVE_MINIMAL_MISSION_ID,
			objective:
				"Minimal synthetic D0 LIVE test: one real CommandCode response through real Pi in Docker, one native tool, streaming, observed usage/identity, fresh quota and independent verification.",
			acceptanceCriteria: [
				"One real generative response is received through the broker.",
				"Pi executes at least one native tool and creates the authorized output file.",
				"Streaming is observed end to end.",
				"Input, cached and output tokens are observed from the provider.",
				"Provider response identity matches the approved account/provider/model alias.",
				"Fresh quotas are read before the turn and observed after it.",
				"El Pellizco independently verifies the synthetic output.",
				"Mission containers are removed and the broker token is revoked at close.",
			],
			authorizedPaths: ["live-minimal-output.txt"],
			dataClass: "D0",
			budget: { ...PODA_LIVE_MINIMAL_BUDGET },
			deadline: { maxWallClockMs: PODA_LIVE_MINIMAL_BUDGET.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["live-minimal-output.txt"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_MINIMAL_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "off",
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: 180_000,
			memoryArmId: "main",
		},
		turns: [
			{
				prompt:
					"Synthetic D0 LIVE test. Read input.txt with a native tool, use a native tool to create live-minimal-output.txt containing the nonce value found in input.txt, then give a brief final response. Do not access any other resource.",
			},
		],
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_LIVE_MINIMAL_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: liveCriteria(PODA_LIVE_MINIMAL_MISSION_ID, options.nonce),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
		},
		workspace: {
			kind: "existing",
			sourceDir: options.workspaceSourceDir,
		},
		memory: {
			armId: "main",
			files: { "mission-note.txt": "PODA minimal LIVE D0 test. Synthetic data only.\n" },
		},
		cancelAfterMs: null,
	};
}

function reasoningWriteProbeCriteria(missionId: string): PodaVerifierCriteria {
	return {
		schemaVersion: 1,
		missionId,
		authorizedPaths: ["temperature.mjs"],
		forbiddenPaths: ["README.md"],
		requiredFiles: [
			{
				path: "temperature.mjs",
				minBytes: 80,
				containsText: "export function celsiusToFahrenheit",
			},
		],
		commands: [
			{
				id: "reasoning-write-probe-behavior",
				command: "node",
				args: ["-e", PODA_REASONING_WRITE_PROBE_ACCEPTANCE_SCRIPT],
				timeoutMs: 15_000,
			},
		],
	};
}

export interface PodaReasoningWriteProbeBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly workspaceSourceDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
	readonly reasoningEffort?: "off" | "low";
}

export function buildPodaReasoningWriteProbeMissionSpec(
	options: PodaReasoningWriteProbeBuildOptions,
): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	const effort = options.reasoningEffort ?? "off";
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_REASONING_PROBE_MISSION_ID,
			objective:
				"Independent minimal D0 probe: verify modular reasoning-effort control and a small independent programming write through real Pi + CommandCode experimental, Docker, broker and independent El Pellizco verification.",
			acceptanceCriteria: [
				"Exactly one real generative turn and process run through Pi + CommandCode experimental via the broker and Docker; no automatic model or provider fallback is permitted.",
				"temperature.mjs is a small dependency-free programming file exporting celsiusToFahrenheit and fahrenheitToCelsius; protected behavioral acceptance validates several independent numeric cases, not a nonce echo.",
				"Per-request telemetry records requested effort, the actual wire parameter sent, requested/effective output limit, input/cache/output/reasoning usage, termination reason, public text presence and tool-call counts; effective provider effort is reported unknown unless observable.",
				"El Pellizco independently verifies the candidate output; mission containers are removed and the broker token is revoked at close.",
			],
			authorizedPaths: ["temperature.mjs"],
			dataClass: "D0",
			budget: { ...PODA_REASONING_PROBE_BUDGET },
			deadline: {
				maxWallClockMs: PODA_REASONING_PROBE_BUDGET.maxWallClockMs,
				deadlineAt: null,
			},
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash-reasoning-probe"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["temperature.mjs"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash-reasoning-probe",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["read", "write", "edit"],
			maxOutputTokensPerRequest: PODA_OBSERVER_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort,
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: PODA_REASONING_PROBE_BUDGET.maxWallClockMs,
			memoryArmId: "main",
		},
		turns: [
			{
				prompt:
					"Small D0 programming write probe. Create temperature.mjs with two pure JavaScript exports: celsiusToFahrenheit(c) returning (c * 9 / 5 + 32) rounded to one decimal, and fahrenheitToCelsius(f) returning ((f - 32) * 5 / 9) rounded to one decimal. Keep the file small and dependency-free, write only temperature.mjs, and give a brief final response. The controller runs independent behavioral acceptance after your write.",
			},
		],
		supervisedCycle: {
			enabled: true,
			maxAttempts: 1,
			maxFeedbackChars: 800,
		},
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_REASONING_PROBE_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria: reasoningWriteProbeCriteria(PODA_REASONING_PROBE_MISSION_ID),
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
		},
		workspace: {
			kind: "existing",
			sourceDir: options.workspaceSourceDir,
		},
		memory: {
			armId: "main",
			files: {
				"mission-note.txt":
					"PODA independent reasoning/write probe D0. Only temperature.mjs is authorized. Synthetic data only.\n",
			},
		},
		cancelAfterMs: null,
	};
}

export const PODA_ECONOMIC_CONTINUITY_MISSION_ID = "poda-economic-continuity-probe-002-d0";
export const PODA_ECONOMIC_CONTINUITY_APPROVAL_PHRASE =
	"APPROVE-ECONOMIC-CONTINUITY-PROBE-002-BUDGET";
export const PODA_ECONOMIC_CONTINUITY_PRESSURE_CLASSIFICATION =
	"experimentally_induced_by_unit1_assignment_context_retained_to_boundary_not_natural_consumption";
export const PODA_ECONOMIC_CONTINUITY_MAX_OUTPUT_TOKENS_PER_REQUEST = 2048;

export const PODA_ECONOMIC_CONTINUITY_BUDGET = Object.freeze({
	maxTurns: 2,
	maxGenerativeProcesses: 2,
	maxGrossTokens: 50_000,
	maxNewTokens: 15_000,
	maxWallClockMs: 240_000,
	maxNativeActivityEvents: 40,
	maxAdditionalUsd: 0,
	providerCaps: Object.freeze({ commandcode: Object.freeze({ max5hPp: 1, maxWeeklyPp: 0.5 }) }),
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
});

export const PODA_ECONOMIC_CONTINUITY_POLICY = Object.freeze({
	...PODA_REASONING_PROBE_POLICY,
	policyVersion: "poda-economic-continuity-probe/v1",
	economicContinuityProbe: true,
	progressPreservationRequired: true,
	contextAdministrationRequired: true,
});

export const PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE =
	"PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt";
export const PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE =
	"PROGRESS: completed=PART_A; pending=PART_B,CONTINUITY_OK";
export const PODA_ECONOMIC_CONTINUITY_PART_B_LINE =
	"PART_B: status=complete; unit=continuity-final; preserved=PART_A";
export const PODA_ECONOMIC_CONTINUITY_OK_LINE =
	"CONTINUITY_OK: final=true; preserved=PART_A,PART_B";

export const PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_ACCEPTANCE_SCRIPT = [
	"const fs=require('fs');",
	"const raw=fs.readFileSync('continuity-output.txt','utf8');",
	"if(raw.length<40||raw.length>4096) throw new Error('continuity output size out of bounds');",
	"const lines=raw.replace(/\\r\\n/g,'\\n').split('\\n').filter((line)=>line.length>0);",
	"const expected=[",
	`'${PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE}',`,
	`'${PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE}',`,
	`'${PODA_ECONOMIC_CONTINUITY_PART_B_LINE}',`,
	`'${PODA_ECONOMIC_CONTINUITY_OK_LINE}',`,
	"];",
	"if(lines.length!==expected.length) throw new Error('behavioral protocol line count mismatch: '+lines.length);",
	"for(let i=0;i<expected.length;i++){ if(lines[i]!==expected[i]) throw new Error('behavioral protocol line mismatch at '+(i+1)); }",
	"const sections={};",
	"for(const line of lines){ const idx=line.indexOf(': '); if(idx<=0) throw new Error('section separator missing'); const key=line.slice(0,idx); if(Object.prototype.hasOwnProperty.call(sections,key)) throw new Error('duplicate section '+key); sections[key]=line.slice(idx+2); }",
	"const parseFields=(section,value)=>{ const out={}; for(const part of value.split('; ')){ const eq=part.indexOf('='); if(eq<=0) throw new Error(section+' field missing'); const key=part.slice(0,eq); if(Object.prototype.hasOwnProperty.call(out,key)) throw new Error(section+' duplicate field '+key); out[key]=part.slice(eq+1); } return out; };",
	"const partA=parseFields('PART_A',sections.PART_A);",
	"const progress=parseFields('PROGRESS',sections.PROGRESS);",
	"const partB=parseFields('PART_B',sections.PART_B);",
	"const finalState=parseFields('CONTINUITY_OK',sections.CONTINUITY_OK);",
	"if(partA.status!=='partial'||partA.unit!=='continuity-part-a'||partA.output!=='continuity-output.txt') throw new Error('PART_A behavioral state invalid');",
	"if(progress.completed!=='PART_A'||progress.pending!=='PART_B,CONTINUITY_OK') throw new Error('PROGRESS behavioral state invalid');",
	"if(partB.status!=='complete'||partB.unit!=='continuity-final'||partB.preserved!=='PART_A') throw new Error('PART_B behavioral continuation invalid');",
	"if(finalState.final!=='true'||finalState.preserved!=='PART_A,PART_B') throw new Error('CONTINUITY_OK behavioral state invalid');",
	"if(!raw.startsWith('PART_A:')||!raw.trimEnd().endsWith('CONTINUITY_OK: final=true; preserved=PART_A,PART_B')) throw new Error('continuity output order/termination invalid');",
	"console.log('PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_OK');",
].join("");

export const PODA_ECONOMIC_CONTINUITY_CONTEXT_REFERENCE = [
	"PODA economic continuity probe output protocol reference (synthetic D0 workspace).",
	"Authorized output file: continuity-output.txt only.",
	"Output protocol (exact lines; no extra lines):",
	`  ${PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE}`,
	`  ${PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE}`,
	`  ${PODA_ECONOMIC_CONTINUITY_PART_B_LINE}`,
	`  ${PODA_ECONOMIC_CONTINUITY_OK_LINE}`,
	"Mandatory constraints: no auto-apply, no auto-merge, service_window_unpinned, no model revision attribution, no model/provider fallback.",
	"Progress, file state and mandatory instructions must survive any controller-selected checkpoint/session transition.",
].join("\n");

export const PODA_ECONOMIC_CONTINUITY_UNIT1_NEUTRAL_CONTEXT = [
	"Experimental neutral assignment context carried with work unit 1 to induce boundary economic pressure; background only; do not copy or read any file before writing:",
	...Array.from({ length: 46 }, (_, index) => `Neutral context ${String(index + 1).padStart(3, "0")}: preserve verified progress and avoid redundant context duplication.`),
].join("\n");

export interface PodaEconomicContinuityBuildOptions {
	readonly verifierRepoRoot: string;
	readonly approvedRevisionRef: string;
	readonly approvedRevisionSha: string;
	readonly candidateExecutorArtifactPath: string;
	readonly evaluatorArtifactPath: string;
	readonly piPackageDir: string;
	readonly operatorId: string;
	readonly authorizationReference: string;
	readonly activation: PodaLiveActivationEnvelope | null;
}

export function buildPodaEconomicContinuityProbeMissionSpec(
	options: PodaEconomicContinuityBuildOptions,
): PodaV01MissionSpec {
	const evaluator = artifactSource({
		repoRoot: options.verifierRepoRoot,
		revisionSha: options.approvedRevisionSha,
		artifactPath: options.evaluatorArtifactPath,
	});
	const budget = { ...PODA_ECONOMIC_CONTINUITY_BUDGET };
	const criteria: PodaVerifierCriteria = {
		schemaVersion: 1,
		missionId: PODA_ECONOMIC_CONTINUITY_MISSION_ID,
		authorizedPaths: ["continuity-output.txt"],
		forbiddenPaths: ["package.json", "tsconfig.json", "context-reference.md"],
		generatedPaths: ["dist/**"],
		requiredFiles: [
			{
				path: "continuity-output.txt",
				minBytes: 120,
				containsText: "CONTINUITY_OK: final=true; preserved=PART_A,PART_B",
			},
		],
		commands: [
			{
				id: "continuity-build",
				command: "node",
				args: ["-e", "process.exit(0)"],
				timeoutMs: 10_000,
			},
			{
				id: "continuity-progress-test",
				command: "node",
				args: [
					"-e",
					"const fs=require('fs');const t=fs.readFileSync('continuity-output.txt','utf8');if(!t.includes('PART_A: status=partial; unit=continuity-part-a; output=continuity-output.txt')||!t.includes('PART_B: status=complete; unit=continuity-final; preserved=PART_A'))process.exit(1);",
				],
				timeoutMs: 10_000,
			},
			{
				id: "continuity-final-acceptance",
				command: "node",
				args: ["-e", PODA_ECONOMIC_CONTINUITY_BEHAVIORAL_ACCEPTANCE_SCRIPT],
				timeoutMs: 10_000,
			},
		],
	};
	return {
		schemaVersion: 1,
		missionContract: {
			schemaVersion: 1,
			missionId: PODA_ECONOMIC_CONTINUITY_MISSION_ID,
			objective:
				"D0 economic-continuity probe: complete PART_A, preserve it through a controller checkpoint transition, then edit PART_B/CONTINUITY_OK.",
			acceptanceCriteria: [
				"At most two real generative turns/processes within the reduced explicit budget; no model/provider fallback.",
				"Work unit 1 writes continuity-output.txt immediately with exactly the PART_A partial-state and PROGRESS pending-state lines; no large reference file read is required before writing.",
				"Economic pressure is experimentally induced by neutral assignment context retained with work unit 1 and evaluated at the boundary between dispatches: continuing the current session is economically inadmissible while a selective checkpoint and fresh session is admissible; the controller selects reduce_context through its real admission rules.",
				"Controller context administration preserves progress/mandatory instructions through the controller-owned selective checkpoint and fresh-session handoff.",
				"Work unit 2 preserves the PART_A partial-state lines and uses an incremental edit to append the PART_B continuation-state and CONTINUITY_OK final-state lines.",
				"Independent protected behavioral acceptance validates the exact sequential state protocol, uniqueness, order and preserved-PART_A invariant, not marker presence alone.",
				"Containers are removed, broker token revoked and usage reconciled without budget overrun.",
			],
			authorizedPaths: ["continuity-output.txt"],
			dataClass: "D0",
			budget,
			deadline: { maxWallClockMs: budget.maxWallClockMs, deadlineAt: null },
			eligibleExecutors: ["pi-commandcode-deepseek-v4.1-flash-continuity-probe"],
			independentVerifier: {
				verifierId: "poda-pellizco-two-phase/v1",
				approvedRevisionRef: options.approvedRevisionRef,
				approvedRevisionSha: options.approvedRevisionSha,
				verifierArtifactPath: options.evaluatorArtifactPath,
				verifierArtifactSha256: evaluator.artifactSha256,
				runsOutsideExecutorAuthority: true,
				executorCannotModifyVerifier: true,
			},
			humanInterventionLog: {
				required: true,
				requiredFields: ["operator", "authorizationReference", "decision"],
			},
			rollback: {
				strategy: "discard_workspace",
				snapshotRequired: true,
				restorePaths: ["continuity-output.txt"],
			},
		},
		authorization: {
			operatorId: options.operatorId,
			authorizationReference: options.authorizationReference,
			authorizedAt: new Date().toISOString(),
		},
		executor: {
			executorId: "pi-commandcode-deepseek-v4.1-flash-continuity-probe",
			harness: "pi",
			provider: "commandcode",
			model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
			piPackageDir: options.piPackageDir,
			piVersion: "1.10.0",
			tools: ["write", "edit"],
			maxOutputTokensPerRequest: PODA_ECONOMIC_CONTINUITY_MAX_OUTPUT_TOKENS_PER_REQUEST,
			reasoning: buildPodaCommandCodeReasoningProfile({
				effort: "off",
				model: PODA_LIVE_PROVIDER_IDENTITY.modelAlias,
				harnessVersion: "1.10.0",
			}),
			imageTag: "node:24",
			maxWallClockMs: 120_000,
			memoryArmId: "main",
		},
		turns: [
			{
				workUnitId: "continuity-part-a",
				criterionRef: "continuity_final",
				responsibility: "Read the context reference and write a small initial continuity-output.txt with PART_A only",
				minimumOutputTokens: 512,
				partialCriteria: [
					{
						id: "continuity-unit-1-part-a",
						description:
							"continuity-output.txt exists with the exact PART_A partial-state progress line; not final acceptance.",
						checks: [
							{
								path: "continuity-output.txt",
								minBytes: 100,
								containsText: PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
							},
						],
					},
				],
				prompt:
					`Work unit 1 of 2 (economic continuity: progress preservation). Do not read any file before writing; the complete protocol is in this prompt. Use the write tool to create continuity-output.txt with exactly two lines:\nLINE 1: ${PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE}\nLINE 2: ${PODA_ECONOMIC_CONTINUITY_PROGRESS_STATE_LINE}\nDo not write PART_B or CONTINUITY_OK yet, add no extra lines, and do not modify unrelated files. The controller records partial unit criteria (not final acceptance) and evaluates economic context administration before the next dispatch; preserved mandatory constraints must survive any checkpoint/session transition. Keep the initial write small and use only the provided read/write/edit file tools.\n\n${PODA_ECONOMIC_CONTINUITY_UNIT1_NEUTRAL_CONTEXT}`,
			},
			{
				workUnitId: "continuity-final",
				criterionRef: "continuity_final",
				responsibility: "Incremental continuation preserving PART_A and completing PART_B and CONTINUITY_OK",
				minimumOutputTokens: 512,
				partialCriteria: [
					{
						id: "continuity-unit-2-final",
						description:
							"continuity-output.txt preserves PART_A and appends PART_B and CONTINUITY_OK protocol lines; not final acceptance.",
						checks: [
							{
								path: "continuity-output.txt",
								minBytes: 120,
								containsText: PODA_ECONOMIC_CONTINUITY_PART_A_PROGRESS_LINE,
							},
							{ path: "continuity-output.txt", containsText: PODA_ECONOMIC_CONTINUITY_PART_B_LINE },
							{ path: "continuity-output.txt", containsText: PODA_ECONOMIC_CONTINUITY_OK_LINE },
						],
					},
				],
				prompt:
					`Unit 2/2 continuation. Preserve existing two lines; use edit to append:\n${PODA_ECONOMIC_CONTINUITY_PART_B_LINE}\n${PODA_ECONOMIC_CONTINUITY_OK_LINE}\nDo not reconstruct the file from scratch or use write; no extra lines; no other files. Verify partial and final behavior.`,
			},
		],
		contextAdministration: {
			enabled: true,
			defaultMinimumOutputTokens: 512,
			mandatoryInstructions: [
				"authorized paths: continuity-output.txt",
				"protocol: PART_A partial, PROGRESS pending, PART_B preserved=PART_A, CONTINUITY_OK final=true",
				"preserve progress across checkpoint/session transition",
				"no auto-apply/auto-merge; service_window_unpinned; no revision attribution",
			],
		},
		supervisedCycle: {
			enabled: true,
			maxAttempts: 2,
			maxFeedbackChars: 1200,
		},
		upstream: {
			mode: "real_provider",
			activation: options.activation,
			policy: PODA_ECONOMIC_CONTINUITY_POLICY,
			quotaSnapshot: null,
			cacheSimulated: false,
		},
		verification: {
			criteria,
			candidateExecutor: artifactSource({
				repoRoot: options.verifierRepoRoot,
				revisionSha: options.approvedRevisionSha,
				artifactPath: options.candidateExecutorArtifactPath,
			}),
			evaluator,
		},
		workspace: {
			kind: "fixture",
			initialFiles: {
				"README.md":
					"PODA economic continuity probe D0 workspace. Only continuity-output.txt is authorized for writes. The output protocol is embedded in the work-unit prompt; no large reference file read is required before writing.\n",
			},
		},
		memory: {
			armId: "main",
			files: {
				"mission-note.txt":
					"PODA economic continuity probe D0. Preserve progress and constraints across checkpoint transitions.\n",
			},
		},
		cancelAfterMs: null,
	};
}

export const PODA_FIRST_MISSION_POLICY = Object.freeze({
	serviceWindowProvenance: PODA_LIVE_SERVICE_WINDOW_PROVENANCE,
	unknownModelRevisionAttribution: "none",
	policyPromotionAllowed: false,
	observerIsReadOnly: true,
	observerConsumesInference: false,
});
