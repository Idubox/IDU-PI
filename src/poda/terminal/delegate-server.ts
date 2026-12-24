/**
 * PODA terminal — the one tool of the orchestrator: `idu_do`.
 *
 * A small MCP server over standard input and output. The orchestrator says what it needs and who should do it; this runs that agent of the
 * idu-pi fleet, waits for it, and gives back only its answer and what it cost. An agent can also be started without waiting, and then
 * looked at, collected or stopped on its own. Nothing else of idu-pi is exposed.
 */
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, rmSync, statSync, type Dirent } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { safeGitEnv } from "../../git-safe.js";
import { redactSecretsInText } from "../../security-scan.js";
import { resolveWorkerMcpLaunch, takesExtraMcps } from "../../worker-capsule.js";
import { MEMORIA_SERVER, memoriaLaunch } from "../memory/memoria-launch.js";
import { filePodaProjectMemory } from "./project-memory.js";
import { asksAboutConversations, recallText, wantsRecall, type PodaRememberedSession } from "./recall.js";
import { cleanNotes, filePodaDelegationLedger, needHash, needKey, outcomeOf, podaLearningDir, wordHashes, type PodaAuditVerdict, type PodaDelegationLabel, type PodaDelegationLedger, type PodaDelegationRecord, type PodaShadowChoice, type PodaStoppedBy } from "./delegations.js";
import { agentStandings, attributeDefects, auditedRun, auditVerdict, bestByRole, countDefects, defectsSeen, overconsumption, couldBeEven, reviewedRuns, roleOf, saysClean, screenOf, shadowChoice, shortTokens, spentBy, standingNote, usualSpend, type PodaAgentStanding } from "./learning.js";
import { mayExist, PodaLineBuffer } from "./process-kill.js";
import { pickForRole, type RolePick } from "./role-pick.js";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, type PodaAgentReply, type PodaArmarioTool, type PodaStopOutcome, resolvePodaAgent } from "./agents.js";
import { within } from "./run-stop.js";
import { takeUserInbox, type PodaTakenMessages, type PodaUserInbox } from "./user-inbox.js";
import { armarioLine, attributeUse, chooseArmario, chooseSkills, needWords, observeTools, predictArmario, predictArmarioShadow, predictSkills, predictSkillsShadow, readArmario, recordArmario, type ArmarioPrediction, type ArmarioRecord, type ArmarioShadow } from "./armario.js";
import { ArmarioBroker, readArmarioRequests, type ArmarioBrokerSpec, type ArmarioRequest } from "./armario-broker.js";
import { logToolUsage, runActivity } from "./activity.js";
import { recursiveDeleteWarnings } from "./delete-warning.js";
import { processKillWarnings } from "./kill-warning.js";
import { namesInText, removalWarning, topLevelDeclarationName, type SnapshotNames } from "./removal-warning.js";
import { agentRun, describeRun, WaitClock, type AgentRun } from "./agent-runs.js";
import { restoreParentEnv } from "./parent-env.js";
import { accountWork, formatTokenAccount, type TokenAccount } from "./token-accounting.js";
import { accountOfAgent, checkAccountLimit, freshQuotaReading, measureDelegation, orchestratorAccountFromEnv, quotaAccountLines, QUOTA_LIST_TIMEOUT_MS, readAccountQuota, type PodaQuotaReading, type QuotaReaderDeps } from "./limits.js";
import { pricedLedger } from "./costs.js";
import { accountReadingOf, freeToRead, readSpendQuota, spendSource, type PodaAccountReading } from "./spend.js";
import { MANOS_ACTIONS, containedPath, manosEnabled, runManosAction, testInProgress } from "./manos.js";
import { auditEvidence, type AuditEvidence } from "./audit-evidence.js";
import { predictFiles, type PredictedFile } from "./need-prediction.js";
import { addMochilaItem, readMochila, removeMochilaItem } from "./mochila.js";

export { containedPath };

export const PODA_DO_TOOL = Object.freeze({
	name: "idu_do",
	description:
		"`look`: PODA shows a file or folder of the project at once, no agent. `need` with `agent`: an agent of the fleet does the whole task (it sees nothing else) and answers. `need` alone: files, tools and memory that will help; send it again for more. `agent`: a role (work, audit, explore, design, arch, consult), a slot (work-1) or a CLI. With neither: the project, the agents and the quota left, yours too. A clean agent can ask PODA's armario for servers, skills and instructions; `armario` reads its tools, skills or instructions yourself. `action` `edit`, `undo` or `test`: you change a file or run a check of the project yourself.",
	inputSchema: {
		type: "object",
		properties: {
			look: { type: "string", description: "A file or folder of the project, relative to it ('.' is the project): shown at once, no agent." },
			need: { type: "string", description: "What the agent has to do, complete." },
			agent: { type: "string", description: "Role, slot or CLI." },
			files: { type: "array", items: { type: "string" }, description: "Files the agent should read." },
			resources: { type: "array", items: { type: "string" }, description: "MCP servers the agent needs that it was not given." },
			skills: { type: "array", items: { type: "string" }, description: "Skills from PODA's armario to pass to the agent." },
			context: { type: "string", description: "Optional short handoff context (repo state, prior decisions, constraints) sent separately from `need`." },
			maxSeconds: { type: "number", description: "Optional time budget in seconds; cancels the delegation if exceeded." },
			action: { type: "string", enum: ["start", "list", "check", "wait", "stop", "edit", "undo", "test", "add", "remove"], description: "Without it, the call waits for the answer. `start`: sends `need` and gives a run id at once. `list`: the runs. `check`, `wait` (until there is news) or `stop`: one `run`. `test` uses `run`, and `files` for only some tests. `add`/`remove`: adds/removes an `armario` mochila item." },
			run: { type: "string", description: "Run id; script name for `test`." },
			edit: { type: "object", properties: { file: { type: "string" }, old: { type: "string" }, new: { type: "string" } }, required: ["file", "old", "new"] },
			armario: {
				type: "object",
				description: "Read the armario's skills, instructions or a read-only MCP tool yourself.",
				properties: {
					server: { type: "string" },
					tool: { type: "string" },
					arguments: { type: "object" },
					skill: { type: "string" },
					instructions: { type: "boolean" },
				},
			},
		},
	},
});

/**
 * The tool as the orchestrator sees it in one conversation: where the user's project is and that this tool is all it has.
 * A clean orchestrator gets no prompt, so this is the only place where it learns it: without it, it looked for the project in
 * its own empty folder and told the user it could edit files.
 */
export function podaDoTool(context: { readonly workingDir: string }): Omit<typeof PODA_DO_TOOL, "description"> & { readonly description: string } {
	return {
		...PODA_DO_TOOL,
		description: `${PODA_DO_TOOL.description} This tool is all you have; it works in the user's project, ${context.workingDir}; your own folder is empty on purpose, so never send an agent there. Agents that write (work) change the project directly. \`look\` and the listing are free; with a \`need\` about earlier work the listing gives what PODA remembers of past conversations here.`,
	};
}

const MAX_CONTEXT_CHARS = 8_000;
const MAX_NEED_CHARS = 100_000;
const MAX_FILES = 20;
const MAX_PATH_CHARS = 500;
/** What one turn of the orchestrator may start. Each delegation spends the account of an agent. */
const MAX_AT_ONCE = 4;
const MAX_PER_TURN = 12;
/** One `wait` lasts this at most: short of what a CLI waits for a tool, when nobody measured how long that is. */
const WAIT_MS = 30_000;
/** Where longer calls are known to work: Claude Code already waits several minutes for a test or an agent. Each wait that ends without news costs a request to the model. */
const LONG_WAIT_MS = 5 * 60_000;
export const waitMsOf = (cli: string | undefined): number => (cli === "claude" ? LONG_WAIT_MS : WAIT_MS);
/** Calls that a CLI sends one after another in the same step arrive this soon after the answer before; a model takes longer to think. */
const SAME_STEP_MS = 500;
/** How long a `stop` waits for its confirmation, also short of that. */
const STOP_WAIT_MS = 40_000;
/** How long everything still at work is given to stop when the orchestrator is gone. PODA's client waits longer before it kills the server. */
const CLOSE_MS = 35_000;
const CLOSE_PAUSE_MS = 500;
const OWNER_CHECK_MS = 3_000;

/** Calls `gone` once when the PODA that opened this process is no longer there. Its number is taken out of the environment: agents do not inherit it. */
export function whenOwnerEnds(env: NodeJS.ProcessEnv, gone: () => void, everyMs = OWNER_CHECK_MS): void {
	const owner = Number(env.PODA_DO_OWNER);
	delete env.PODA_DO_OWNER;
	if (!(owner > 0)) return;
	const timer = setInterval(() => {
		if (mayExist(owner)) return;
		clearInterval(timer);
		gone();
	}, everyMs);
	timer.unref();
}
/** An answer is cut here: the rest would only fill the context of the orchestrator. */
const MAX_REPLY_CHARS = 60_000;
const MAX_INPUT_CHARS = 2_000_000;
const MAX_RESOURCES = 8;
const MAX_SKILLS = 8;
const MIN_BUDGET_SECONDS = 5;
const MAX_AUDIT_CHARS = 220;
/** A run log is read up to here, from its end, to find the tools the agent called. */
const MAX_LOG_BYTES = 20_000_000;
/** What the orchestrator reads through the armario is redacted and cut to this. */
const MAX_ARMARIO_RESULT_CHARS = 20_000;

/** Where the armario keeps what it learns. Tests give their own. */
export interface ArmarioStore {
	history(): readonly ArmarioRecord[];
	record(record: ArmarioRecord): void;
	readLog(path: string): string;
	/** A new file for the requests of one agent. Without it, agents get no armario tool. */
	requestLog?(): string;
	/** The requests written there; the file is removed after. */
	takeRequests?(path: string): readonly ArmarioRequest[];
}

function readLogTail(path: string): string {
	const fd = openSync(path, "r");
	try {
		const size = fstatSync(fd).size;
		const length = Math.min(size, MAX_LOG_BYTES);
		const buffer = Buffer.alloc(length);
		readSync(fd, buffer, 0, length, size - length);
		return buffer.toString("utf8");
	} finally {
		closeSync(fd);
	}
}

/** Keeping the record never decides what happens to an answer: one that cannot be written is lost, and only that. */
function recordQuietly(ledger: PodaDelegationLedger | undefined, entry: PodaDelegationRecord): void {
	try {
		ledger?.record(entry);
	} catch {
		// Learning nothing from it is better than losing the answer.
	}
}

export function podaArmarioRequestLogPath(iduHome: string = getIduHome()): string {
	return join(podaLearningDir(iduHome), "requests", `${Date.now()}-${randomUUID()}.jsonl`);
}

const defaultArmarioStore: ArmarioStore = {
	history: () => readArmario(),
	record: (record) => recordArmario(record),
	readLog: readLogTail,
	requestLog: () => podaArmarioRequestLogPath(),
	takeRequests: (path) => {
		try {
			return readArmarioRequests(path);
		} finally {
			rmSync(path, { force: true });
		}
	},
};

export interface DelegateToolOptions {
	readonly port: PodaAgentPort;
	readonly workingDir: string;
	/** Specialists start with a clean capsule. */
	readonly clean: boolean;
	/** Calls that are running, so that they can be stopped when the orchestrator goes away. */
	readonly active?: Set<PodaAgentCall>;
	/** Written in every run started here, so the screen knows which are its own. */
	readonly parent?: string;
	/** `critico`: a delegation goes to the paid fleet, whatever it says. */
	readonly floor?: "normal" | "critico";
	/** Delegations started so far by this server: it lives for one turn. */
	readonly started?: { count: number };
	/** What the armario learned. Without it, the one in the IDU home. */
	readonly armario?: ArmarioStore;
	/** This conversation, as the user would name it: the orchestrator's CLI and session, PODA's screen and turn. */
	readonly conversation?: string;
	/** PODA's record of the conversations in this project, and the one going on, which is left out. */
	readonly memory?: { readonly recent: () => readonly PodaRememberedSession[]; readonly current?: { readonly cli?: string; readonly id?: string } };
	/** When this turn was first given the memory, and to which requests: those sent with it, before it could be read, get it too. */
	readonly recalled?: { at: number | null; readonly needs?: Map<string, number> };
	/** Slots at work now, started from this server. */
	readonly busy?: Map<string, number>;
	/** Requests to agents that read, sent this turn: the same one again gets that answer. */
	readonly answered?: Map<string, AnsweredRequest>;
	/** Every agent started here, by its id. Without it, none can be started without waiting for it. */
	readonly runs?: Map<string, DelegatedRun>;
	/** How long `wait`, `stop` and the end of the server wait. Tests pass their own. */
	readonly waits?: { readonly waitMs?: number; readonly stopMs?: number; readonly closeMs?: number };
	/** Set when the orchestrator is gone: nothing more is started. `ending` is the one closing there is. */
	readonly closed?: { value: boolean; ending?: Promise<void> };
	/** Runs at work now whose profile, as idu-pi resolved it, can write. */
	readonly writing?: { count: number };
	/** Where every delegation is recorded. Without it, nothing is: PODA's own server and extension pass its file. */
	readonly ledger?: PodaDelegationLedger;
	/** The random source of the shadow choice. Tests pass their own. */
	readonly random?: () => number;
	/** What the user writes to the orchestrator during this turn. */
	readonly inbox?: PodaUserInbox;
	/** The user's messages arrive through the CLI's stdin: this server only wakes waits and never takes or pastes them. */
	readonly nativeMessages?: boolean;
	/** Exact slots the user named in this turn's message, carried by PODA_DO_NAMED_SLOTS. */
	readonly namedSlots?: readonly string[];
	/** HTTPS addresses written by the user in this conversation, carried by PODA_DO_SOURCES. */
	readonly sources?: readonly string[];
	/** Test seam for how long adding a server waits to list its tools. */
	readonly mochilaVerifyMs?: number;
	/** Free quota readers and limit files, injectable for tests. */
	readonly limits?: QuotaReaderDeps;
	/** Percentage points spent this turn per account, when the caller keeps it. */
	readonly accountSpend?: Map<string, number>;
	/** The account the orchestrator itself consumes, to mark shared slots in the listing. */
	readonly orchestratorAccount?: string | null;
	/** The user allowed direct edit/undo/test with `/manos` for this turn. */
	readonly manos?: boolean;
	/** Test seam for the limits of the approved test runner. */
	readonly testTimeoutMs?: number;
	/** Test seam for the check that a file did not change between read and write. */
	readonly beforeEditWrite?: (target: string) => void;
	/** Shared while an approved direct test is running. */
	readonly testing?: { count: number };
	/** Prediction state per needKey in this turn: files served so far and armario names already shown. */
	readonly needPredictions?: Map<string, NeedPredictionState>;
	/** Predicted files already counted as a hit in this turn. */
	readonly predictionHits?: Set<string>;
	/** The armario broker the orchestrator uses itself, created on first use and closed with the turn. */
	readonly armarioTurn?: ArmarioTurnState;
}

export interface ArmarioTurnState {
	broker?: ArmarioBroker;
	brokers?: Map<ArmarioBroker, { active: number; discarded: boolean }>;
	/** A broker discarded while closing; the turn still waits for it so no child outlives the answer. */
	pendingClose?: Promise<void>;
}

export interface NeedPredictionState {
	readonly files: readonly PredictedFile[];
	served: number;
	readonly shownTools: Set<string>;
	/** Predicted paths really shown to the orchestrator or named in a hint to an agent: only these can be hits. */
	readonly shownFiles: Set<string>;
	calls: number;
	recordedPredict: boolean;
}

/** The data floor now: a message of the user can raise it while the turn goes on, never lower it. */
const floorOf = (options: DelegateToolOptions): "normal" | "critico" => {
	// By its own input a message reaches the orchestrator without passing through here: it is looked for before anything is sent.
	if (options.nativeMessages) options.inbox?.messages();
	return options.floor === "critico" || options.inbox?.critico ? "critico" : "normal";
};

export type DelegatedRun = AgentRun<DelegateToolResult>;

/** What comes with one call, beside its arguments. */
export interface DelegateCallControl {
	/** Aborted when the orchestrator cancels this call, and only this one. */
	readonly signal?: AbortSignal;
	/** The caller marks the answer once it really returns it (Pi does it after its own aborted check). */
	readonly deferAnswerDelivery?: boolean;
}

/** The run whose whole answer a result carries, so that answerGiven is set only once that result is really delivered. */
const answeredRuns = new WeakMap<object, DelegatedRun>();

function answeredResult(result: DelegateToolResult, run: DelegatedRun): DelegateToolResult {
	answeredRuns.set(result, run);
	return result;
}

/** Marks the answer of the run carried by `result` as given. Called only after the result was really delivered. */
export function markAnswerDelivered(result: DelegateToolResult): void {
	const run = answeredRuns.get(result);
	if (!run || !run.finished) return;
	run.collected = true;
	run.answerGiven = true;
}

interface AnsweredRequest {
	readonly run: DelegatedRun;
	/** Its answer was already given again once: the next copy was sent on purpose and goes. */
	servedAgain: boolean;
}

interface TableStatus {
	readonly problems?: ReadonlyMap<string, { readonly reason: string; readonly blocks: boolean }>;
	readonly busy?: ReadonlyMap<string, number>;
	/** Delegations this turn may still start. */
	readonly left?: number;
	/** How each agent did lately, from PODA's record. */
	readonly standings?: ReadonlyMap<string, PodaAgentStanding>;
	/** One brief line per account with measurable quota. */
	readonly accountLines?: readonly string[];
}

/** The recent record, or nothing. Never throws. */
function pastOf(options: DelegateToolOptions): readonly PodaDelegationRecord[] {
	try {
		return options.ledger?.history?.() ?? [];
	} catch {
		return [];
	}
}

/**
 * The earlier run of this same request, word for word, on this screen: in this turn, or in another one where it did not end
 * well. Sent again after a good answer of another turn, it is a new round of the work, not a retry.
 */
function retryOf(options: DelegateToolOptions, hash: string): PodaDelegationRecord["retry"] {
	const screen = screenOf(options.parent);
	if (!screen) return undefined;
	const past = pastOf(options);
	for (let index = past.length - 1; index >= 0; index--) {
		const earlier = past[index]!;
		if (earlier.kind !== "run" || earlier.needHash !== hash || screenOf(earlier.parent) !== screen) continue;
		const after = outcomeOf(earlier);
		return earlier.parent === options.parent || after !== "finished" ? { of: earlier.runId ?? null, after } : undefined;
	}
	return undefined;
}

/** The last reading of each quota taken in this turn: the one after a run serves as the one before the next. */
const TURN_READINGS = new WeakMap<DelegateToolOptions, Map<string, PodaAccountReading>>();
function turnReadingsOf(options: DelegateToolOptions): Map<string, PodaAccountReading> {
	let readings = TURN_READINGS.get(options);
	if (!readings) {
		readings = new Map();
		TURN_READINGS.set(options, readings);
	}
	return readings;
}

/** The step of the orchestrator that goes on: what its calls gave is read only when all of them have ended. */
interface StepState {
	open: number;
	repliedAt: number;
	/** An answer of an agent or a message of the user is already among its results: no other `wait` of it holds them back. */
	news: boolean;
	/** What the orchestrator waited for each agent of the turn. */
	readonly clock: WaitClock;
}
const STEPS = new WeakMap<DelegateToolOptions, StepState>();
function stepOf(options: DelegateToolOptions): StepState {
	let step = STEPS.get(options);
	if (!step) {
		step = { open: 0, repliedAt: 0, news: false, clock: new WaitClock() };
		STEPS.set(options, step);
	}
	return step;
}

const fallbackAccountSpend = new WeakMap<DelegateToolOptions, Map<string, number>>();
function accountSpendOf(options: DelegateToolOptions): Map<string, number> {
	if (options.accountSpend) return options.accountSpend;
	let map = fallbackAccountSpend.get(options);
	if (!map) {
		map = new Map();
		fallbackAccountSpend.set(options, map);
	}
	return map;
}

const fallbackNeedPredictions = new WeakMap<DelegateToolOptions, Map<string, NeedPredictionState>>();
function needPredictionsOf(options: DelegateToolOptions): Map<string, NeedPredictionState> {
	if (options.needPredictions) return options.needPredictions;
	let map = fallbackNeedPredictions.get(options);
	if (!map) {
		map = new Map();
		fallbackNeedPredictions.set(options, map);
	}
	return map;
}

const fallbackPredictionHits = new WeakMap<DelegateToolOptions, Set<string>>();
function predictionHitsOf(options: DelegateToolOptions): Set<string> {
	if (options.predictionHits) return options.predictionHits;
	let hits = fallbackPredictionHits.get(options);
	if (!hits) {
		hits = new Set();
		fallbackPredictionHits.set(options, hits);
	}
	return hits;
}

const fallbackArmarioTurn = new WeakMap<DelegateToolOptions, ArmarioTurnState>();
function armarioTurnOf(options: DelegateToolOptions): ArmarioTurnState {
	if (options.armarioTurn) return options.armarioTurn;
	let holder = fallbackArmarioTurn.get(options);
	if (!holder) {
		holder = {};
		fallbackArmarioTurn.set(options, holder);
	}
	return holder;
}

interface AccountActivityState {
	readonly active: Map<string, Map<object, { readonly slot: string; readonly startedMs: number }>>;
	readonly history: Map<string, { readonly slot: string; readonly start: number; readonly end: number }[]>;
	readonly locks: Map<string, Promise<void>>;
}
const ACCOUNT_ACTIVITY = new WeakMap<DelegateToolOptions, AccountActivityState>();
function accountActivityOf(options: DelegateToolOptions): AccountActivityState {
	let state = ACCOUNT_ACTIVITY.get(options);
	if (!state) {
		state = { active: new Map(), history: new Map(), locks: new Map() };
		ACCOUNT_ACTIVITY.set(options, state);
	}
	return state;
}
async function withAccountLock<T>(state: AccountActivityState, account: string, task: () => Promise<T>): Promise<T> {
	const previous = state.locks.get(account) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => void (release = resolve));
	const tail = previous.then(() => gate);
	state.locks.set(account, tail);
	await previous;
	try {
		return await task();
	} finally {
		release();
		if (state.locks.get(account) === tail) state.locks.delete(account);
	}
}
function registerAccountRun(state: AccountActivityState, account: string, token: object, slot: string, startedMs: number): void {
	let active = state.active.get(account);
	if (!active) {
		active = new Map();
		state.active.set(account, active);
	}
	active.set(token, { slot, startedMs });
}
function unregisterAccountRun(state: AccountActivityState, account: string, token: object): void {
	const active = state.active.get(account);
	if (!active) return;
	active.delete(token);
	if (active.size === 0) state.active.delete(account);
}
function inFlightSlotsOn(state: AccountActivityState, account: string, exclude?: object | null): string[] {
	return [...(state.active.get(account)?.entries() ?? [])].filter(([token]) => token !== exclude).map(([, entry]) => entry.slot);
}
function hasConcurrentAccountRun(state: AccountActivityState, account: string, exclude: object, startedMs: number, endedMs: number): boolean {
	const active = state.active.get(account);
	if (active) {
		for (const [token, entry] of active) {
			if (token === exclude) continue;
			if (entry.startedMs <= endedMs && startedMs <= endedMs) return true;
		}
	}
	for (const entry of state.history.get(account) ?? []) {
		if (entry.start < endedMs && startedMs < entry.end) return true;
	}
	return false;
}
function finishAccountRun(
	state: AccountActivityState,
	registeredAccount: string,
	actualAccount: string,
	token: object,
	slot: string,
	startedMs: number,
	endedMs: number,
): boolean {
	unregisterAccountRun(state, registeredAccount, token);
	if (registeredAccount !== actualAccount) unregisterAccountRun(state, actualAccount, token);
	const concurrent = hasConcurrentAccountRun(state, actualAccount, token, startedMs, endedMs);
	const history = state.history.get(actualAccount) ?? [];
	history.push({ slot, start: startedMs, end: endedMs });
	state.history.set(actualAccount, history);
	return concurrent;
}

/** What the fleet can take now, as PODA knows it. Never throws and never waits long. */
async function statusOf(options: DelegateToolOptions, agents: readonly PodaAgentInfo[] = []): Promise<TableStatus> {
	const orchestratorAccount = options.orchestratorAccount ?? orchestratorAccountFromEnv();
	const [readProblems, accountLines] = await Promise.all([
		Promise.resolve(options.port.availability?.(options.workingDir)).catch(() => new Map<string, { readonly reason: string; readonly blocks: boolean }>()),
		quotaAccountLines(agents, { orchestratorAccount, ...(options.limits ? { deps: options.limits } : {}) }).catch(() => [] as string[]),
	]);
	const problems: ReadonlyMap<string, { readonly reason: string; readonly blocks: boolean }> = readProblems ?? new Map();
	const past = pastOf(options);
	return {
		problems,
		...(options.busy ? { busy: options.busy } : {}),
		left: Math.max(0, MAX_PER_TURN - (options.started?.count ?? 0)),
		...(past.length ? { standings: agentStandings(past, Date.now()) } : {}),
		...(accountLines.length ? { accountLines } : {}),
	};
}

/** Calls of one burst arrive together: those that come this soon after the memory was given were sent without reading it. */
const SAME_BURST_MS = 3_000;

/** What PODA remembers for this request, or null when it is not about earlier work or there is nothing. Never throws. */
function recallFor(need: string, options: DelegateToolOptions, strict = false): string | null {
	if (!options.memory || !(strict ? asksAboutConversations(need) : wantsRecall(need))) return null;
	try {
		return recallText(options.memory.recent(), options.memory.current);
	} catch {
		return null;
	}
}

export interface DelegateToolResult {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly isError?: boolean;
}

/** Whatever the tool says is cut: the orchestrator pays for every character in its context. */
const text = (value: string, isError = false): DelegateToolResult => ({ content: [{ type: "text", text: value.length > MAX_REPLY_CHARS ? `${value.slice(0, MAX_REPLY_CHARS)}\n\n[cut: ${value.length - MAX_REPLY_CHARS} characters more]` : value }], ...(isError ? { isError: true } : {}) });

function offerOf(port: PodaAgentPort, harness: string): readonly string[] {
	try {
		return port.offer?.(harness) ?? [];
	} catch {
		return [];
	}
}

function armarioTable(agents: readonly PodaAgentInfo[], port: PodaAgentPort): string[] {
	if (!port.offer) return [];
	const lines: string[] = [];
	for (const harness of [...new Set(agents.map((agent) => agent.harness))].sort()) {
		const offer = offerOf(port, harness);
		lines.push(`${harness.padEnd(12)} ${offer.length ? offer.join(", ") : "none"}`);
	}
	return ["", "Resources each CLI can get (MCP servers). PODA hands over what it predicts; ask for more with `resources`:", ...lines];
}

function agentTable(agents: readonly PodaAgentInfo[], port?: PodaAgentPort, status: TableStatus = {}): string {
	const state = (slot: string): string => {
		const problem = status.problems?.get(slot);
		const busy = status.busy?.get(slot) ?? 0;
		const live = busy > 0
			? " · working now"
			: problem
				? problem.blocks
					? ` · unavailable: ${problem.reason}`
					: ` · low quota: ${problem.reason}`
				: status.problems
					? " · ready"
					: "";
		return `${live}${standingNote(status.standings?.get(slot))}`;
	};
	const best = status.standings ? bestByRole(agents.map((agent) => agent.slot), status.standings) : [];
	return [
		...(status.left !== undefined ? [`This turn can still start ${status.left} of ${MAX_PER_TURN} delegations, at most ${MAX_AT_ONCE} at once.`] : []),
		"Agents (slot, CLI, model, what it can do):",
		...agents.map((agent) => `${agent.slot.padEnd(11)} ${agent.harness.padEnd(12)} ${agent.model}${agent.effort ? ` · ${agent.effort}` : ""} · ${agent.canWrite ? "writes" : "reads"}${state(agent.slot)}`),
		...(status.accountLines ?? []),
		"Any of a role will do? Ask for the role (work, audit, explore, design, arch, consult): PODA takes turns among those available that do as well as the best. Name a slot when it has to be that one.",
		...(best.length ? ["Learned from earlier delegations (yours to weigh when you name a slot):", ...best] : []),
		...(port ? armarioTable(agents, port) : []),
	].join("\n");
}

const CODE_EXTENSIONS = new Set([
	".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyw", ".go", ".rs",
	".java", ".kt", ".kts", ".scala", ".cs", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh",
	".sh", ".bash", ".zsh", ".ps1", ".psm1", ".bat", ".cmd", ".rb", ".php", ".swift", ".dart",
	".lua", ".r", ".sql", ".vue", ".svelte", ".astro", ".groovy", ".pl", ".ex", ".exs", ".erl",
	".clj", ".fs", ".fsx", ".vb", ".asm", ".s", ".sol", ".zig", ".nim", ".d", ".m", ".mm",
]);

/** Source code by extension; styles, SVG, HTML, Markdown and images are not code here. */
export function isCodeFile(path: string): boolean {
	return CODE_EXTENSIONS.has(extname(path).toLowerCase());
}

/** A direct record of what PODA predicted or did itself, without need text or file contents. */
function directEntry(
	options: DelegateToolOptions,
	fields: { readonly direct: NonNullable<PodaDelegationRecord["direct"]>; readonly ok: boolean; readonly asked?: string; readonly file?: string; readonly predicted?: readonly string[] },
): PodaDelegationRecord {
	return {
		v: 1,
		at: new Date().toISOString(),
		kind: "direct",
		parent: options.parent ?? null,
		asked: fields.asked ?? "",
		slot: null,
		words: [],
		needHash: "",
		files: 0,
		labels: [],
		direct: fields.direct,
		ok: fields.ok,
		...(fields.file ? { file: fields.file } : {}),
		...(fields.predicted ? { predicted: [...fields.predicted] } : {}),
	};
}

function projectRelativePath(workingDir: string, file: unknown): string | null {
	if (typeof file !== "string") return null;
	const raw = file.trim();
	if (!raw) return null;
	if (isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
		const from = relative(resolve(workingDir), resolve(raw));
		if (!from || from.startsWith("..") || isAbsolute(from)) return null;
		return from.replace(/\\/g, "/");
	}
	const rel = raw.replace(/\\/g, "/").replace(/^\.\//, "");
	return rel.startsWith("../") ? null : rel;
}

function predictedPathsOf(options: DelegateToolOptions): Set<string> {
	const paths = new Set<string>();
	for (const state of needPredictionsOf(options).values()) for (const path of state.shownFiles) paths.add(path);
	return paths;
}

/** Records only the predicted paths that were really shown (or named in an agent hint). */
function recordPredictedPaths(options: DelegateToolOptions, state: NeedPredictionState, files: readonly PredictedFile[]): void {
	if (files.length === 0) return;
	for (const file of files) state.shownFiles.add(file.path.toLowerCase());
	state.recordedPredict = true;
	recordQuietly(options.ledger, directEntry(options, { direct: "predict", ok: true, predicted: files.map((file) => file.path) }));
}

/** The first use in this turn of a file PODA predicted, for learning whether the prediction helps. */
function recordPredictionHit(options: DelegateToolOptions, file: unknown): void {
	const rel = projectRelativePath(options.workingDir, file);
	if (!rel) return;
	const lower = rel.toLowerCase();
	if (!predictedPathsOf(options).has(lower)) return;
	const hits = predictionHitsOf(options);
	if (hits.has(lower)) return;
	hits.add(lower);
	recordQuietly(options.ledger, directEntry(options, { direct: "hit", file: rel, ok: true }));
}

/** The prediction of this need in this turn, or a new one; remembered so the same need can ask for more. */
async function predictionStateFor(options: DelegateToolOptions, need: string, signal?: AbortSignal): Promise<NeedPredictionState> {
	const states = needPredictionsOf(options);
	const key = needKey(need);
	const known = states.get(key);
	if (known) return known;
	const files = signal?.aborted ? [] : await predictFiles({ workingDir: options.workingDir, need, history: pastOf(options), ...(signal ? { signal } : {}) });
	// An aborted prediction is not cached.
	if (signal?.aborted) return { files: [], served: 0, shownTools: new Set(), shownFiles: new Set(), calls: 0, recordedPredict: false };
	const state: NeedPredictionState = { files, served: 0, shownTools: new Set(), shownFiles: new Set(), calls: 0, recordedPredict: false };
	states.set(key, state);
	return state;
}

function lookPathOf(raw: string): string {
	const queryAt = raw.indexOf("?");
	const path = queryAt > 0 ? raw.slice(0, queryAt) : raw;
	return path.replace(/:\d+(?:-\d+)?$/, "");
}

function unionArmario(options: DelegateToolOptions, agents: readonly PodaAgentInfo[]): { readonly harnesses: readonly string[]; readonly servers: readonly string[]; readonly skills: readonly string[] } {
	const harnesses = [...new Set(agents.map((agent) => agent.harness))];
	if (harnesses.length === 0) harnesses.push("pi");
	const servers = new Set<string>();
	for (const harness of harnesses) for (const name of offerOf(options.port, harness)) servers.add(name);
	let skills: string[] = [];
	try {
		skills = [...new Set(options.port.skills?.(options.workingDir) ?? [])];
	} catch {
		skills = [];
	}
	return {
		harnesses,
		servers: [...servers].sort((a, b) => a.localeCompare(b)),
		skills: skills.sort((a, b) => a.localeCompare(b)),
	};
}

function bestArmarioPredictions(params: {
	readonly words: readonly string[];
	readonly harnesses: readonly string[];
	readonly servers: readonly string[];
	readonly skills: readonly string[];
	readonly history: readonly ArmarioRecord[];
}): { readonly servers: readonly ArmarioPrediction[]; readonly skills: readonly ArmarioPrediction[] } {
	const servers = new Map<string, ArmarioPrediction>();
	const skills = new Map<string, ArmarioPrediction>();
	const keep = (map: Map<string, ArmarioPrediction>, prediction: ArmarioPrediction): void => {
		const key = prediction.server.toLowerCase();
		const previous = map.get(key);
		if (!previous || prediction.p > previous.p || (prediction.p === previous.p && prediction.evidence > previous.evidence)) map.set(key, prediction);
	};
	for (const harness of params.harnesses) {
		for (const prediction of predictArmario({ words: params.words, offer: params.servers, harness, history: params.history })) keep(servers, prediction);
		for (const prediction of predictSkills({ words: params.words, skills: params.skills, harness, history: params.history })) keep(skills, prediction);
	}
	return { servers: [...servers.values()], skills: [...skills.values()] };
}

const toolKey = (kind: "server" | "skill", name: string): string => `${kind}:${name.toLowerCase()}`;
const toolUse = (kind: "server" | "skill", name: string): string => `${kind} ${name} (armario {"${kind}":"${name}"})`;

function toolsForNeed(
	need: string,
	options: DelegateToolOptions,
	agents: readonly PodaAgentInfo[],
	state: NeedPredictionState,
	firstCall: boolean,
	predictedFiles: readonly PredictedFile[],
): { readonly lines: readonly string[]; readonly remaining: number } {
	const { harnesses, servers, skills } = unionArmario(options, agents);
	const words = needWords(need);
	let history: readonly ArmarioRecord[] = [];
	try {
		history = (options.armario ?? defaultArmarioStore).history();
	} catch {
		history = [];
	}
	const best = bestArmarioPredictions({ words, harnesses, servers, skills, history });
	const predictedServers = chooseArmario(best.servers, []).predicted;
	const predictedSkills = chooseSkills(best.skills);
	const codegraph = servers.find((name) => name.toLowerCase() === "codegraph");
	const aboutCode =
		predictedFiles.some((file) => isCodeFile(file.path)) ||
		/\b(?:code|c[oó]digo|function|funci[oó]n|class|clase|refactor|bug|error|fix|arregla|arreglar|implementa|implement|edit|edita|file|archivo|test|tests|prueba|pruebas|compila|build|typescript|javascript)\b/i.test(need);
	if (codegraph && aboutCode && existsSync(join(options.workingDir, ".codegraph")) && !predictedServers.some((name) => name.toLowerCase() === "codegraph")) predictedServers.unshift(codegraph);
	const all = [...servers.map((name) => ({ kind: "server" as const, name })), ...skills.map((name) => ({ kind: "skill" as const, name }))];
	const lines: string[] = [];
	if (firstCall) {
		const wanted = [...predictedServers.map((name) => ({ kind: "server" as const, name })), ...predictedSkills.map((name) => ({ kind: "skill" as const, name }))].filter((item) => !state.shownTools.has(toolKey(item.kind, item.name)));
		if (wanted.length > 0) {
			for (const item of wanted) state.shownTools.add(toolKey(item.kind, item.name));
			lines.push(`Tools: ${wanted.map((item) => toolUse(item.kind, item.name)).join(", ")}`);
		} else lines.push("Tools: none predicted.");
	} else {
		const rest = all.filter((item) => !state.shownTools.has(toolKey(item.kind, item.name)));
		if (rest.length > 0) {
			for (const item of rest) state.shownTools.add(toolKey(item.kind, item.name));
			const restServers = rest.filter((item) => item.kind === "server").map((item) => item.name);
			const restSkills = rest.filter((item) => item.kind === "skill").map((item) => item.name);
			const parts = [...(restServers.length ? [`servers ${restServers.join(", ")}`] : []), ...(restSkills.length ? [`skills ${restSkills.join(", ")}`] : [])];
			lines.push(`Tools: ${parts.join("; ")} (use armario with server/tool/arguments or skill)`);
		} else lines.push("Tools: no more servers or skills.");
	}
	return { lines, remaining: all.filter((item) => !state.shownTools.has(toolKey(item.kind, item.name))).length };
}

/** `{need}` without an agent: what will help, most useful first, without the whole table of agents. */
async function answerNeedWithoutAgent(need: string, options: DelegateToolOptions, agents: readonly PodaAgentInfo[], control: DelegateCallControl): Promise<DelegateToolResult> {
	const recall = recallFor(need, options);
	if (recall && options.recalled) options.recalled.at ??= Date.now();
	if (control.signal?.aborted) return text("Cancelled.", true);
	const status = await statusOf(options, agents);
	const state = await predictionStateFor(options, need, control.signal);
	if (control.signal?.aborted) return text("Cancelled.", true);
	const first = state.calls === 0;
	state.calls += 1;
	const batch = state.files.slice(state.served, state.served + 6);
	state.served += batch.length;
	const lines: string[] = [`Project: ${options.workingDir}`, ...(options.conversation ? [`This conversation: ${options.conversation}`] : [])];
	if (batch.length > 0) {
		lines.push("Files:", ...batch.map((file) => `  ${file.path}:${file.line} — ${redactSecretsInText(file.reason)}`));
		// Only what was really shown is recorded as predicted.
		recordPredictedPaths(options, state, batch);
	} else lines.push(state.served === 0 ? "Files: none predicted." : "Files: no more predicted files.");
	const tools = toolsForNeed(need, options, agents, state, first, state.files);
	lines.push(...tools.lines);
	if (recall) lines.push("", recall);
	// Said outright, or an orchestrator looks for it elsewhere: one spent a minute and 27,000 tokens on finding nothing.
	else if (options.memory && asksAboutConversations(need)) lines.push("", "PODA has no earlier conversation of this project: there is nothing to recover. Ask the user what to go on with.");
	const best = status.standings ? bestByRole(agents.map((agent) => agent.slot), status.standings) : [];
	if (best.length > 0) lines.push("", "Best by role:", ...best);
	if (status.accountLines?.length) lines.push("", ...status.accountLines);
	if (manosEnabled(options)) lines.push("", "You decide: small and clear, do it yourself with edit/test (it spends your account); long, or your account is low, work-*.");
	const filesLeft = state.served < state.files.length;
	lines.push(
		"",
		state.calls > 1 && !filesLeft && tools.remaining === 0
			? "Nothing more is predicted for this need. Send an explore agent to look further."
			: "If this is not enough, send the same `need` again for more.",
	);
	return text(lines.join("\n"));
}

/** Slots named in this turn, from the environment list (never the user's message text). */
export function namedSlotsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	return (env.PODA_DO_NAMED_SLOTS ?? "")
		.split(",")
		.map((slot) => slot.trim().toLowerCase())
		.filter((slot) => /^[a-z0-9][a-z0-9_-]*$/.test(slot));
}

/** Addresses the user wrote in this conversation, carried by PODA_DO_SOURCES as a JSON array (a URL may contain commas). */
export function sourcesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
	const raw = env.PODA_DO_SOURCES;
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return [
			...new Set(
				parsed
					.filter((source): source is string => typeof source === "string")
					.map((source) => source.trim())
					.filter(Boolean),
			),
		].slice(0, 50);
	} catch {
		return [];
	}
}

/** Cheap git status map of path -> porcelain line, or null when git cannot answer. */
function gitStatusSnapshot(dir: string): Map<string, string> | null {
	try {
		const result = spawnSync("git", ["-C", dir, "-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall", "--ignore-submodules=dirty"], {
			env: safeGitEnv(dir),
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
			maxBuffer: 10 * 1024 * 1024,
			windowsHide: true,
		});
		if (result.status !== 0) return null;
		const map = new Map<string, string>();
		for (const line of (result.stdout ?? "").split(/\r?\n/)) {
			if (!line.trim()) continue;
			let path = line.slice(3).trim();
			if (path.includes(" -> ")) path = path.split(" -> ").at(-1)!.trim();
			if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
			map.set(path.replace(/\\/g, "/"), line);
		}
		return map;
	} catch {
		return null;
	}
}

interface WorkFile {
	readonly status: string;
	readonly hash: string | null;
	readonly names?: SnapshotNames;
	readonly exists?: boolean;
}
type WorkSnapshot = Map<string, WorkFile>;
/** Content is hashed for at most this many files, and only their first bytes: cheap and bounded. */
const SNAPSHOT_MAX_FILES = 100;
const SNAPSHOT_MAX_BYTES = 1_000_000;
const SNAPSHOT_HEADS = new WeakMap<WorkSnapshot, string | null>();

function gitHead(dir: string): string | null {
	try {
		const result = spawnSync("git", ["-C", dir, "rev-parse", "HEAD"], {
			env: safeGitEnv(dir),
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
			windowsHide: true,
		});
		if (result.status !== 0) return null;
		const head = (result.stdout ?? "").trim();
		return /^[0-9a-f]{7,64}$/i.test(head) ? head : null;
	} catch {
		return null;
	}
}

function fileExists(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function contentFingerprint(path: string, rel: string): { readonly hash: string; readonly names?: SnapshotNames } | null {
	try {
		const fd = openSync(path, "r");
		try {
			const info = fstatSync(fd);
			if (!info.isFile()) return null;
			const length = Math.min(info.size, SNAPSHOT_MAX_BYTES);
			const buffer = Buffer.alloc(length);
			const read = readSync(fd, buffer, 0, length, 0);
			const hash = `${info.size}:${createHash("sha256").update(buffer.subarray(0, read)).digest("hex")}`;
			if (!isCodeFile(rel)) return { hash };
			return { hash, names: namesInText(rel, buffer.subarray(0, read).toString("utf8")) };
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function workSnapshot(dir: string): WorkSnapshot | null {
	const status = gitStatusSnapshot(dir);
	if (!status) return null;
	const snapshot: WorkSnapshot = new Map();
	SNAPSHOT_HEADS.set(snapshot, gitHead(dir));
	let hashed = 0;
	for (const path of [...status.keys()].sort()) {
		const content = hashed < SNAPSHOT_MAX_FILES ? contentFingerprint(join(dir, path), path) : null;
		const hash = content?.hash ?? null;
		if (hash !== null) hashed += 1;
		snapshot.set(path, { status: status.get(path)!, hash, exists: fileExists(join(dir, path)), ...(content?.names ? { names: content.names } : {}) });
	}
	return snapshot;
}

function changedPaths(before: WorkSnapshot, after: WorkSnapshot): string[] {
	const paths = new Set([...before.keys(), ...after.keys()]);
	return [...paths]
		.filter((path) => {
			const from = before.get(path);
			const to = after.get(path);
			return !from || !to || from.status !== to.status || from.hash !== to.hash;
		})
		.sort();
}

/** Whether another run that writes, in this screen, overlapped [startedMs, endedMs]. */
function overlapsWriting(options: DelegateToolOptions, startedMs: number, endedMs: number, ownRunId?: string | null): boolean {
	const screen = screenOf(options.parent);
	let history: readonly PodaDelegationRecord[] = [];
	try {
		history = options.ledger?.history?.() ?? [];
	} catch {
		history = [];
	}
	for (const record of history) {
		if (record.kind !== "run" || record.wrote !== true || outcomeOf(record) === "not_started") continue;
		if (ownRunId && record.runId === ownRunId) continue;
		if (screen && screenOf(record.parent) !== screen) continue;
		const end = Date.parse(record.at);
		if (!Number.isFinite(end)) continue;
		const start = end - Math.max(0, record.durationMs ?? 0);
		if (start < endedMs && startedMs < end) return true;
	}
	return false;
}

/** A folder is read up to here: one with millions of entries would hold the server and its memory. */
const READ_MAX_ENTRIES = 5_000;

/** Folders first, then files, each by name; at most `READ_MAX_ENTRIES`, and whether there were more. */
function sortedEntries(dir: string): { readonly entries: Dirent[]; readonly more: boolean } {
	const entries: Dirent[] = [];
	let more = false;
	const handle = opendirSync(dir);
	try {
		for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
			if (entries.length >= READ_MAX_ENTRIES) {
				more = true;
				break;
			}
			entries.push(entry);
		}
	} finally {
		handle.closeSync();
	}
	entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
	return { entries, more };
}

/** How many entries were read: "5000 or more" when the folder was cut. */
const countOf = (found: { readonly entries: readonly Dirent[]; readonly more: boolean }): string => `${found.entries.length}${found.more ? " or more" : ""}`;

/** What `look` shows of a folder: the rest is counted. */
const LOOK_MAX_ENTRIES = 200;
/** A file is read up to this much: enough for big sources, bounded so `look` cannot hold the server. */
const LOOK_MAX_BYTES = 2_000_000;
/** Beyond this many characters, a file without a range is shown as a summary the model can navigate. */
const LOOK_LARGE_CHARS = 24_000;
const LOOK_FIRST_LINES = 80;
const LOOK_AROUND_LINES = 60;
const LOOK_SEARCH_MAX = 40;
const LOOK_SEARCH_CONTEXT = 2;
/** What the listing names of the project's top folder. */
const SNAPSHOT_MAX_ENTRIES = 30;
const GIT_TIMEOUT_MS = 3_000;

type LookMode =
	| { readonly kind: "plain" }
	| { readonly kind: "range"; readonly start: number; readonly end: number }
	| { readonly kind: "around"; readonly line: number }
	| { readonly kind: "search"; readonly query: string };

/** Splits `path:120-180`, `path:120` and `path?text`; a path that exists as it is never goes through here. */
function parseLookSpec(raw: string): { readonly path: string; readonly mode: LookMode } | null {
	const queryAt = raw.indexOf("?");
	if (queryAt > 0) return { path: raw.slice(0, queryAt), mode: { kind: "search", query: raw.slice(queryAt + 1) } };
	const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(raw);
	if (!match || !match[1]) return null;
	const first = Number(match[2]);
	const last = match[3] !== undefined ? Number(match[3]) : first;
	return match[3] !== undefined
		? { path: match[1], mode: { kind: "range", start: Math.min(first, last), end: Math.max(first, last) } }
		: { path: match[1], mode: { kind: "around", line: first } };
}

function lookLines(text: string): string[] {
	const lines = text.split(/\r?\n/);
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** Redacts the complete text before any line is chosen, keeping the original line count so numbering stays exact. */
function redactKeepingLines(text: string): string {
	const keepBreaks = (match: string): string => `[REDACTED_PRIVATE_KEY]${String.fromCharCode(10).repeat((match.match(/\n/g) ?? []).length)}`;
	const closed = text.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g, keepBreaks);
	const withUnclosed = closed.replace(/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*$/g, keepBreaks);
	return redactSecretsInText(withUnclosed);
}

/** Top-level declarations: a simple heuristic for ts/js, py and md, never more than 80 entries. */
function topLevelDeclarations(path: string, lines: readonly string[]): string[] {
	const found: string[] = [];
	for (let index = 0; index < lines.length && found.length < 80; index++) {
		const name = topLevelDeclarationName(path, lines[index]!);
		if (name !== null) found.push(`${index + 1}: ${name}`);
	}
	return found;
}

/**
 * `look`: a file or folder of the project, read by PODA itself. No agent starts and nothing is spent, so a small check costs
 * what reading it costs. A file can be read by ranges and searches; secrets are redacted. Never throws.
 */
export function lookAt(workingDir: string, path: string): DelegateToolResult {
	// A path that exists exactly as written wins over the range/search syntax (this matters for Windows drive paths).
	const literal = containedPath(workingDir, path);
	const parsed = literal && existsSync(literal) ? { path, mode: { kind: "plain" } as LookMode } : parseLookSpec(path);
	const shownPath = parsed?.path ?? path;
	const mode: LookMode = parsed?.mode ?? { kind: "plain" };
	const target = containedPath(workingDir, shownPath);
	if (!target) return text(`${path} is not inside the project.`, true);
	try {
		if (!existsSync(target)) return text(`${shownPath} does not exist in the project.`, true);
		const stat = statSync(target);
		if (stat.isDirectory()) {
			if (mode.kind !== "plain") return text(`${path} is a folder: ranges and searches work on a file.`, true);
			const found = sortedEntries(target);
			if (found.entries.length === 0) return text(`${shownPath}: empty folder.`);
			// A link inside is named, not followed: where it leads may be outside the project, or a share that does not answer.
			const shown = found.entries.slice(0, LOOK_MAX_ENTRIES).map((entry) => {
				if (entry.isSymbolicLink()) return `${entry.name}@`;
				if (entry.isDirectory()) return `${entry.name}/`;
				try {
					return `${entry.name}  ${lstatSync(join(target, entry.name)).size} B`;
				} catch {
					return entry.name;
				}
			});
			const rest = found.entries.length - shown.length;
			return text([`${shownPath}: ${countOf(found)} entries`, ...shown, ...(rest > 0 || found.more ? [`[${found.more ? "at least " : ""}${rest} more]`] : [])].join("\n"));
		}
		// A pipe or a device would block the read, and is not something to show. Opened without blocking, and checked again
		// once open: what is there now may not be what was looked at.
		if (!stat.isFile()) return text(`${shownPath} is not a regular file: not shown.`, true);
		const fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
		let body: Buffer;
		let size: number;
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile()) return text(`${shownPath} is not a regular file: not shown.`, true);
			size = opened.size;
			body = Buffer.alloc(Math.min(size, LOOK_MAX_BYTES));
			body = body.subarray(0, readSync(fd, body, 0, body.length, 0));
		} finally {
			closeSync(fd);
		}
		if (body.subarray(0, 8_000).includes(0)) return text(`${shownPath} · ${size} B · binary, not shown.`);
		const partial = size > body.length;
		const cut = partial ? ` (partial read: first ${body.length} B of ${size} B)` : "";
		const rawText = body.toString("utf8");
		// Redact the full text before choosing lines, searching or indexing; line numbers stay those of the file.
		const safeText = redactKeepingLines(rawText);
		const secretsRedacted = safeText !== rawText;
		const lines = lookLines(safeText);
		const numbered = (selected: readonly { readonly number: number; readonly text: string }[]): string => selected.map((line) => `${line.number}: ${line.text}`).join("\n");
		const withSecretNotice = (content: string): string => (secretsRedacted ? `${content}\n\n[secrets redacted]` : content);
		if (mode.kind === "range") {
			if (lines.length === 0) return text(`${shownPath}: the file has no lines.`);
			const start = Math.max(1, mode.start);
			const end = Math.min(lines.length, mode.end);
			if (start > lines.length || end < start) {
				const detail = partial ? ` in the first ${body.length} B read of ${size} B (partial read)` : ` (the file has ${lines.length} lines)`;
				return text(`${shownPath}: no lines ${mode.start}-${mode.end}${detail}.`, true);
			}
			const selected = Array.from({ length: end - start + 1 }, (_, offset) => ({ number: start + offset, text: lines[start + offset - 1]! }));
			return text(`${shownPath}:${start}-${end} · ${size} B${cut}\n\n${withSecretNotice(numbered(selected))}`);
		}
		if (mode.kind === "around") {
			if (lines.length === 0) return text(`${shownPath}: the file has no lines.`);
			const beyond = partial && mode.line > lines.length;
			const center = Math.min(Math.max(1, mode.line), lines.length);
			const start = Math.max(1, Math.min(center - Math.floor(LOOK_AROUND_LINES / 2), lines.length - LOOK_AROUND_LINES + 1));
			const end = Math.min(lines.length, start + LOOK_AROUND_LINES - 1);
			const selected = Array.from({ length: end - start + 1 }, (_, offset) => ({ number: start + offset, text: lines[start + offset - 1]! }));
			const at = beyond ? `line ${mode.line} is not in the first ${body.length} B read (partial read of ${size} B); showing lines ${start}-${end}` : `lines ${start}-${end}`;
			return text(`${shownPath}:${mode.line} (${at}) · ${size} B${cut}\n\n${withSecretNotice(numbered(selected))}`);
		}
		if (mode.kind === "search") {
			const needle = mode.query.toLowerCase();
			const displayQuery = redactSecretsInText(mode.query);
			const matches: number[] = [];
			const find = (texts: readonly string[]): void => {
				for (let index = 0; index < lines.length && matches.length < LOOK_SEARCH_MAX; index++) if (texts.some((one) => lines[index]!.toLowerCase().includes(one))) matches.push(index);
			};
			find([needle]);
			// `one|other` that is not in the file as it is written: any of them, in one look instead of several.
			const either = needle.split("|").map((one) => one.trim()).filter(Boolean);
			if (matches.length === 0 && either.length > 1) find(either);
			if (matches.length === 0) return text(partial ? `${shownPath}: no line in the first ${body.length} B read of ${size} B (partial read) contains the searched text.` : `${shownPath}: no line contains the searched text.`);
			const wanted = new Set<number>();
			for (const match of matches) for (let at = Math.max(0, match - LOOK_SEARCH_CONTEXT); at <= Math.min(lines.length - 1, match + LOOK_SEARCH_CONTEXT); at++) wanted.add(at);
			const ordered = [...wanted].sort((a, b) => a - b);
			const out: string[] = [];
			for (let index = 0; index < ordered.length; index++) {
				if (index > 0 && ordered[index]! > ordered[index - 1]! + 1) out.push("--");
				const at = ordered[index]!;
				out.push(`${at + 1}: ${lines[at]!}`);
			}
			return text(`${shownPath}?${displayQuery} · ${matches.length} match${matches.length === 1 ? "" : "es"} · ${size} B${cut}\n\n${withSecretNotice(out.join("\n"))}`);
		}
		if (safeText.length > LOOK_LARGE_CHARS) {
			const first = lines.slice(0, LOOK_FIRST_LINES).map((line, index) => `${index + 1}: ${line}`).join("\n");
			const index = topLevelDeclarations(shownPath, lines);
			const more = `To read more: look "${shownPath}:120-180" for a line range, "${shownPath}:120" around a line, or "${shownPath}?text" to search ("?one|other" finds either).`;
			const content = [
				`${shownPath} · ${size} B${cut} · ${lines.length} lines (large file: first ${Math.min(LOOK_FIRST_LINES, lines.length)} lines and a declaration index)`,
				"",
				first,
				...(index.length ? ["", "Top-level declarations:", ...index] : []),
				"",
				more,
			].join("\n");
			return text(withSecretNotice(content));
		}
		return text(`${shownPath} · ${size} B${cut}\n\n${withSecretNotice(safeText)}`);
	} catch (err) {
		return text(`Could not read ${path}: ${err instanceof Error ? err.message : String(err)}`, true);
	}
}

/**
 * The project's git, in one line: branch, changes and remotes, or that there is none. Never throws. Looking at the project
 * runs nothing it brings: no file monitor, hook or filter of its own config (`safeGitEnv`), and no prompt for credentials.
 */
function gitLine(dir: string): string {
	let env: NodeJS.ProcessEnv;
	try {
		env = { ...safeGitEnv(dir), GIT_TERMINAL_PROMPT: "0" };
	} catch {
		return "Git: not available.";
	}
	const git = (args: readonly string[]) => spawnSync("git", ["-C", dir, ...args], { env, encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true });
	const top = git(["rev-parse", "--show-toplevel"]);
	if (top.error) return "Git: not available.";
	if (top.status !== 0) return "Git: not a repository.";
	const root = (top.stdout ?? "").trim();
	const status = git(["status", "--porcelain=v1", "--branch", "--ignore-submodules=dirty"]);
	const remote = git(["remote"]);
	// A status that timed out or failed says nothing: it is not a clean tree.
	if (status.error || status.status !== 0 || remote.error || remote.status !== 0 || !root) return "Git: a repository, but its state could not be read.";
	const [head = "", ...changed] = (status.stdout ?? "").split("\n").filter(Boolean);
	const remotes = (remote.stdout ?? "").split("\n").map((name) => name.trim()).filter(Boolean);
	const samePath = (a: string, b: string): boolean => {
		const norm = (p: string): string => {
			let full = resolve(p);
			try {
				full = typeof realpathSync.native === "function" ? realpathSync.native(full) : realpathSync(full);
			} catch {
				// Leave lexical resolve when the path cannot be canonicalized.
			}
			return process.platform === "win32" ? full.toLowerCase() : full;
		};
		return relative(norm(a), norm(b)) === "";
	};
	const inside = !samePath(root, dir) ? ` (inside the repository at ${root})` : "";
	return `Git: ${head.replace(/^## /, "") || "?"}${inside}, ${changed.length ? `${changed.length} changed` : "clean"}, ${remotes.length ? `remotes ${remotes.join(", ")}` : "no remote"}.`;
}

/** The project as it is now, in two lines: what the listing shows before anyone is sent to find out. Never throws. */
export function projectSnapshot(workingDir: string): string[] {
	let folder: string;
	try {
		if (!existsSync(workingDir)) return ["Folder: does not exist yet."];
		const found = sortedEntries(workingDir);
		const entries = found.entries.filter((entry) => entry.name !== ".git");
		const names = entries.slice(0, SNAPSHOT_MAX_ENTRIES).map((entry) => (entry.isSymbolicLink() ? `${entry.name}@` : entry.isDirectory() ? `${entry.name}/` : entry.name));
		folder = entries.length === 0 && !found.more ? "Folder: empty." : `Folder: ${countOf({ entries, more: found.more })} entries: ${names.join(", ")}${entries.length > names.length || found.more ? ", …" : ""}`;
	} catch {
		folder = "Folder: could not be read.";
	}
	return [folder, gitLine(workingDir)];
}

/** Why a call stopped waiting for a run. `message`: the user wrote to the orchestrator, and the agent goes on. `other`: another agent ended. */
type WaitEnd = "finished" | "elapsed" | "cancelled" | "message" | "other";

interface WaitLimits {
	readonly signal?: AbortSignal;
	readonly ms?: number;
	/** The wait also ends when a message of the user arrives here. */
	readonly inbox?: PodaUserInbox;
	/** Native mode: the message follows by stdin; this server only says so. */
	readonly nativeMessages?: boolean;
	/** The wait also ends when one of these does: its answer should not wait for this one. */
	readonly others?: readonly DelegatedRun[];
}

function waitForRun(run: DelegatedRun, until: WaitLimits): Promise<WaitEnd> {
	return new Promise((done) => {
		let timer: NodeJS.Timeout | null = null;
		let unwatch: (() => void) | null = null;
		const end = (why: WaitEnd): void => {
			if (timer) clearTimeout(timer);
			unwatch?.();
			until.signal?.removeEventListener("abort", cancelled);
			done(why);
		};
		const cancelled = (): void => end("cancelled");
		if (until.signal?.aborted) return end("cancelled");
		until.signal?.addEventListener("abort", cancelled, { once: true });
		if (until.ms !== undefined) timer = setTimeout(() => end("elapsed"), until.ms);
		void run.result.then(() => end("finished"));
		for (const other of until.others ?? []) void other.result.then(() => end("other"));
		unwatch = until.inbox?.watch(() => end("message")) ?? null;
	});
}

/** Asks one agent to stop, once. The reason that counts is the first one. */
function requestStop(run: DelegatedRun, why: NonNullable<DelegatedRun["stopping"]>): void {
	if (run.finished || run.stopping) return;
	run.stopping = why;
	run.call?.cancel();
}

/**
 * The answer of a run, for a call that waits for it. A call that is cancelled stops the agent only when it was the last one that
 * wanted it; a wait that ends before the agent leaves it working, to be collected later.
 */
async function answerOf(run: DelegatedRun, until: WaitLimits & { readonly collapseFinished?: boolean }): Promise<DelegateToolResult> {
	run.waiters += 1;
	run.clock.start(run);
	const end = await waitForRun(run, until);
	run.clock.end(run);
	run.waiters -= 1;
	if (end === "cancelled") {
		if (!run.kept && run.waiters === 0) requestStop(run, "cancel");
		return text("Cancelled.", true);
	}
	if (run.finished) {
		if (until.collapseFinished === true && run.answerGiven && !run.stoppedByUser) {
			return text(`${run.id} (${run.who}) finished; its answer was already given above. \`check\` gives it whole.`);
		}
		return answeredResult(run.finished, run);
	}
	run.kept = true;
	// Every call that waits ends, not only the one that carries the message: a CLI goes on when it has all its results.
	if (end === "message") {
		const said = until.nativeMessages ? "the user wrote to you; the message follows" : "the user wrote to you: the message is in this result or in another one of this step";
		return text(`The wait ended early because ${said}. ${run.id} was not stopped and its answer is kept. Do not send its task again: \`wait\`, \`check\` or \`stop\` it with \`run\`.\n${describeRun(run, Date.now(), true)}`);
	}
	const ended = (until.others ?? []).filter((other) => other.finished).map((other) => other.id);
	const why = ended.length ? ` ${ended.join(", ")} ended meanwhile: \`wait\` gives its answer.` : until.ms === 0 ? " Not waited for now: this step already brought news, read it first." : "";
	return text(`Still working. \`wait\` again, or \`stop\` it.${why}\n${describeRun(run, Date.now(), true)}`);
}

/** The runs that still matter: those not ended for sure, those whose answer nobody took and those that the user stopped, not to be repeated. */
function runList(options: DelegateToolOptions): string {
	const runs = [...(options.runs?.values() ?? [])].filter((run) => !run.finished || !run.collected || run.outcome === "unconfirmed" || run.stoppedByUser);
	return runs.length ? runs.map((run) => describeRun(run, Date.now(), false)).join("\n") : "No agent of this turn is working and no answer is waiting.";
}

/**
 * Another try at a stop that was not confirmed. When it is known at last, the run says what really became of it: stopped, or finished by
 * itself, and then with its answer. Never rejects.
 */
async function stopAgain(run: DelegatedRun): Promise<void> {
	try {
		const again = await run.call?.retryStop?.();
		if (!again || again.outcome === "unconfirmed" || run.outcome !== "unconfirmed") return;
		run.outcome = again.outcome;
		run.stoppedByUser = again.reply?.stoppedBy === "user";
		run.collected = false;
		run.finished = run.explain?.(again.outcome, again.reply) ?? run.finished;
		run.free();
	} catch {
		// Still not known.
	}
}

async function stopRun(run: DelegatedRun, options: DelegateToolOptions, signal?: AbortSignal): Promise<DelegateToolResult> {
	if (run.finished && run.outcome !== "unconfirmed") {
		const givesAnswer = !run.collected;
		const answer = givesAnswer ? (run.finished.content[0]?.text ?? "") : "";
		const said = givesAnswer ? `\n\n${answer}` : "";
		run.collected = true;
		const result = text(`${run.id} ${run.outcome === "stopped" ? `was already stopped${byUser(run)}` : "had already finished: nothing was stopped"}.${said}`);
		return answer ? answeredResult(result, run) : result;
	}
	if (run.finished) {
		// Its stop was not confirmed before: tried again, and what is known of it brought up to date.
		await within(stopAgain(run), options.waits?.stopMs ?? STOP_WAIT_MS);
	} else {
		requestStop(run, "stop");
		const end = await waitForRun(run, { ...(signal ? { signal } : {}), ms: options.waits?.stopMs ?? STOP_WAIT_MS });
		if (end === "cancelled") return text("Cancelled. The stop goes on.", true);
		if (!run.finished) return text(`The stop of ${run.id} is not confirmed yet: it may still be working. \`stop\` it again to know.${writesNote(run)}`, true);
	}
	run.collected = true;
	const said = run.finished?.content[0]?.text ?? "";
	const result =
		run.outcome === "stopped"
			? text(`${run.id} stopped${byUser(run)}.\n\n${said}`)
			: run.outcome === "unconfirmed"
				? text(`${run.id}: stop NOT confirmed.\n\n${said}`, true)
				: text(`${run.id} had already finished: nothing was stopped.\n\n${said}`);
	// Delivered, this stop gives the answer: the next wait is the short line. An unconfirmed stop did not give it.
	return said && run.outcome !== "unconfirmed" ? answeredResult(result, run) : result;
}

const byUser = (run: DelegatedRun): string => (run.stoppedByUser ? " by the user" : "");
/** What the orchestrator must know of an agent that the user stopped: a failure would invite it to try again. */
const USER_STOP = "The user stopped this agent in PODA: it did not fail. Do not send its task again, to this or another agent, unless the user asks for it.";
const STOPPED_BY: Readonly<Record<NonNullable<DelegatedRun["stopping"]>, PodaStoppedBy>> = { stop: "orchestrator", cancel: "orchestrator", budget: "budget", end: "turn_end" };
const writesNote = (run: DelegatedRun): string => (run.writes ? " This agent could write: what it changed may still be on disk, and nothing was reverted." : "");

/**
 * Ends everything that was started here, and waits until each stop is confirmed: the orchestrator is gone. One that is not confirmed is
 * tried again. It happens once, whoever asks, and never takes longer than its limit. Never rejects.
 */
export function stopAllRuns(options: DelegateToolOptions): Promise<void> {
	const closed = options.closed ?? { value: false };
	closed.value = true;
	return (closed.ending ??= endAllRuns(options));
}

async function endAllRuns(options: DelegateToolOptions): Promise<void> {
	const until = Date.now() + (options.waits?.closeMs ?? CLOSE_MS);
	const left = (): number => until - Date.now();
	const end = async (run: DelegatedRun): Promise<void> => {
		if (!run.finished) {
			requestStop(run, "end");
			await within(run.result, left());
		}
		while (run.outcome === "unconfirmed" && left() > 0) {
			await within(stopAgain(run), left());
			if (run.outcome === "unconfirmed" && left() > 0) await new Promise((resume) => setTimeout(resume, Math.min(CLOSE_PAUSE_MS, left())));
		}
	};
	await Promise.allSettled([...(options.runs?.values() ?? [])].map(end).concat(closeArmarioTurn(options)));
}

const RUN_ACTIONS = new Set(["list", "check", "wait", "stop"]);
const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function writerBusyHere(options: DelegateToolOptions): boolean {
	if ((options.writing?.count ?? 0) > 0) return true;
	const busy = options.busy;
	if (!busy || busy.size === 0) return false;
	let agents: readonly PodaAgentInfo[];
	try {
		agents = options.port.list(options.workingDir);
	} catch {
		return true;
	}
	return [...busy.entries()].some(([slot, count]) => count > 0 && agents.some((agent) => agent.slot === slot && agent.canWrite));
}

/** `add` and `remove` of PODA's mochila, from the `armario` object: `{ server or skill, arguments }`. */
async function runMochilaAction(action: "add" | "remove", input: Record<string, unknown>, options: DelegateToolOptions, control: DelegateCallControl): Promise<DelegateToolResult> {
	const request = input.armario;
	const record = isRecord(request) ? request : {};
	const serverName = typeof record.server === "string" ? record.server.trim() : "";
	const skillName = typeof record.skill === "string" ? record.skill.trim() : "";
	const name = serverName || skillName;
	const done = (result: DelegateToolResult, ok: boolean): DelegateToolResult => {
		recordQuietly(options.ledger, directEntry(options, { direct: action, asked: name, ok }));
		return result;
	};
	if (!options.clean) return done(text(`\`${action}\` only works for a clean orchestrator.`, true), false);
	if (!manosEnabled(options)) return done(text("Direct actions are off: the user can turn them on with /manos in PODA.", true), false);
	const extra = Object.keys(input).filter((key) => key !== "action" && key !== "armario" && !isEmpty(input[key]));
	if (extra.length > 0) return done(text(`\`${action}\` takes only \`armario\`: ${extra.join(", ")} not expected.`, true), false);
	if (!isRecord(request)) return done(text(`\`${action}\` needs \`armario\`: { "server": "name", "arguments": {...} } or { "skill": "name", "arguments": {...} }.`, true), false);
	if (serverName && skillName) return done(text("`armario` takes either `server` or `skill`, not both.", true), false);
	if (!name) return done(text(`\`${action}\` needs a server or skill name in \`armario\`.`, true), false);
	if (action === "remove") {
		const result = removeMochilaItem(name);
		if (!result.ok) {
			const said =
				result.reason === "broken"
					? "PODA's mochila file cannot be read, so nothing was removed and it was not overwritten."
					: result.reason === "invalid-name"
						? "That name is not valid."
						: `"${name}" is not in PODA's mochila: your own CLI configuration is not touched.`;
			return done(text(said, true), false);
		}
		const folder = result.folder ?? "";
		return done(text(`Removed "${result.item?.name ?? name}" from PODA's mochila. Its files stay in ${folder}; the user's CLI configuration files were not changed. Agents started from now on will not get it.`), true);
	}
	if (!serverName && !skillName) return done(text("`add` needs `server` or `skill` in `armario`.", true), false);
	const kind: "server" | "skill" = skillName ? "skill" : "server";
	const args = record.arguments === undefined ? {} : record.arguments;
	if (!isRecord(args)) return done(text("`armario.arguments` must be an object with `source` (and, for a server, `command`, `args`, `env`).", true), false);
	const source = typeof args.source === "string" ? args.source.trim() : "";
	const result = await addMochilaItem({
		kind,
		name,
		source,
		authorizedTexts: [...(options.sources ?? []), ...(options.inbox?.messages() ?? [])],
		arguments: args,
		workingDir: options.workingDir,
		signal: control.signal,
		closed: () => options.closed?.value === true,
		...(options.mochilaVerifyMs !== undefined ? { verifyTimeoutMs: options.mochilaVerifyMs } : {}),
		writerBusy: writerBusyHere(options),
		testRunning: testInProgress(options),
	});
	return done(text(result.text, result.isError), result.ok);
}

/** The orchestrator reading the armario itself, read-only, with a broker created once per turn and closed with it. */
async function useArmario(input: Record<string, unknown>, options: DelegateToolOptions, control: DelegateCallControl): Promise<DelegateToolResult> {
	if (!options.clean) return text("`armario` only works for a clean orchestrator.", true);
	const combined = ["need", "agent", "look", "action"].filter((name) => !isEmpty(input[name]));
	if (combined.length > 0) return text(`\`armario\` cannot be combined with ${combined.join(", ")}.`, true);
	const request = input.armario;
	if (typeof request !== "object" || request === null || Array.isArray(request)) return text("`armario` must be an object with server, tool, arguments, skill or instructions.", true);
	if (control.signal?.aborted) return text("Cancelled.", true);
	if (options.closed?.value) return text("The orchestrator is gone: nothing was started.", true);
	let agents: readonly PodaAgentInfo[];
	try {
		agents = options.port.list(options.workingDir);
	} catch (err) {
		return text(`Could not read the fleet: ${err instanceof Error ? err.message : String(err)}`, true);
	}
	const { harnesses, servers } = unionArmario(options, agents);
	const holder = armarioTurnOf(options);
	const brokers = (holder.brokers ??= new Map());
	let broker = holder.broker;
	if (!broker) {
		const spec: ArmarioBrokerSpec = { harness: harnesses[0] ?? "pi", homeDir: homedir(), workingDir: options.workingDir, logPath: "", servers, suggested: [], readOnly: true };
		const launchOf = (server: string) => {
			if (server.toLowerCase() === MEMORIA_SERVER) return memoriaLaunch(options.workingDir);
			for (const harness of harnesses) {
				const launch = resolveWorkerMcpLaunch(harness, server);
				if (launch) return launch;
			}
			return null;
		};
		broker = new ArmarioBroker(spec, launchOf);
		holder.broker = broker;
		brokers.set(broker, { active: 0, discarded: false });
	}
	const active = broker;
	const stat = brokers.get(active) ?? { active: 0, discarded: false };
	brokers.set(active, stat);
	stat.active += 1;
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		stat.active -= 1;
		if (stat.discarded && stat.active === 0) {
			brokers.delete(active);
			if (holder.broker === active) delete holder.broker;
			const closing = active.close().catch(() => undefined);
			holder.pendingClose = Promise.all([holder.pendingClose ?? Promise.resolve(), closing]).then(() => undefined);
		}
	};
	const discard = (): void => {
		// A closed broker is never reused by a later call.
		stat.discarded = true;
		if (holder.broker === active) delete holder.broker;
	};
	type ArmarioOutcome = { readonly content: readonly { readonly type: string; readonly text: string }[]; readonly isError?: boolean };
	let outcome: ArmarioOutcome | "aborted";
	try {
		if (!control.signal) outcome = await active.call(request);
		else if (control.signal.aborted) return text("Cancelled.", true);
		else {
			outcome = await new Promise<ArmarioOutcome | "aborted">((resolve, reject) => {
				const abort = (): void => {
					cleanup();
					// Discard it so no later call reuses it; close only when no other call is still using it.
					discard();
					release();
					resolve("aborted");
				};
				const cleanup = (): void => control.signal?.removeEventListener("abort", abort);
				control.signal?.addEventListener("abort", abort, { once: true });
				active.call(request).then(
					(result) => {
						cleanup();
						resolve(result as ArmarioOutcome);
					},
					(err: unknown) => {
						cleanup();
						reject(err);
					},
				);
			});
		}
		if (outcome === "aborted") return text("Cancelled.", true);
		const raw = outcome.content[0]?.text ?? "";
		const safe = redactSecretsInText(raw).slice(0, MAX_ARMARIO_RESULT_CHARS);
		const record = request as Record<string, unknown>;
		const skill = typeof record.skill === "string" ? record.skill.trim() : "";
		const server = typeof record.server === "string" ? record.server.trim() : "";
		const tool = typeof record.tool === "string" ? record.tool.trim() : "";
		const asked = skill ? `skill:${skill}` : server ? (tool ? `${server}:${tool}` : server) : record.instructions === true ? "instructions:project" : "catalog";
		recordQuietly(options.ledger, directEntry(options, { direct: "armario", asked, ok: outcome.isError !== true }));
		return text(safe, outcome.isError === true);
	} finally {
		release();
	}
}

/** Closes the armario broker of this turn, once, when the turn or server ends. */
async function closeArmarioTurn(options: DelegateToolOptions): Promise<void> {
	const holder = armarioTurnOf(options);
	const current = holder.broker;
	const all = new Set<ArmarioBroker>([...(holder.brokers?.keys() ?? []), ...(current ? [current] : [])]);
	delete holder.broker;
	for (const stat of holder.brokers?.values() ?? []) stat.discarded = true;
	holder.brokers = new Map();
	const pending = holder.pendingClose;
	delete holder.pendingClose;
	if (all.size === 0 && !pending) return;
	try {
		await Promise.allSettled([...all].map((broker) => broker.close()).concat(pending ? [pending] : []));
	} catch {
		// A broker that could not close its children leaves nothing else to wait for.
	}
}

/** `list`, `check`, `wait` and `stop`: about agents already started. They start nothing and need nothing of the fleet. */
async function controlRuns(action: string, input: Record<string, unknown>, options: DelegateToolOptions, control: DelegateCallControl): Promise<DelegateToolResult> {
	const extra = Object.keys(input).filter((name) => name !== "action" && !(name === "run" && action !== "list") && !isEmpty(input[name]));
	if (extra.length > 0) return text(`\`${action}\` takes ${action === "list" ? "nothing else" : "only `run`"}: ${extra.join(", ")} not expected.`, true);
	if (action === "list") return text(runList(options));
	const id = typeof input.run === "string" ? input.run.trim().toLowerCase() : "";
	const run = options.runs?.get(id);
	if (!run) return text(`${id ? `There is no run ${id} in this turn` : `\`${action}\` needs \`run\``}. An agent ends with the turn that started it.\n${runList(options)}`, true);
	// One that the user stopped is told whole, whatever the orchestrator asks of it.
	if (action === "check" && !(run.finished && run.stoppedByUser)) {
		if (run.finished !== null) return answeredResult(run.finished, run);
		return text(describeRun(run, Date.now(), true));
	}
	if (action === "stop") return stopRun(run, options, control.signal);
	const step = stepOf(options);
	const given = run.finished !== null && run.answerGiven;
	const others = [...(options.runs?.values() ?? [])].filter((other) => other !== run && !other.finished);
	const result = await answerOf(run, { ...control, ...inboxOf(options), others, ms: step.news ? 0 : (options.waits?.waitMs ?? WAIT_MS), collapseFinished: true });
	if (!given && (run.finished || others.some((other) => other.finished))) step.news = true;
	return result;
}

const inboxOf = (options: DelegateToolOptions): Pick<WaitLimits, "inbox" | "nativeMessages"> =>
	options.inbox ? { inbox: options.inbox, ...(options.nativeMessages ? { nativeMessages: true } : {}) } : {};

/** How a message of the user begins in a result. Only PODA writes it: what an agent or a file says is never given with it. */
const USER_MARK = "[PODA: the user wrote this to you]";

/** The result with what the user wrote before it, and which agents go on. */
function withUserMessages(result: DelegateToolResult, { texts, receipts }: PodaTakenMessages, options: DelegateToolOptions): DelegateToolResult {
	const working = [...(options.runs?.values() ?? [])].filter((run) => !run.finished).map((run) => describeRun(run, Date.now(), false));
	const said = [
		...texts.map((message) => `${USER_MARK}\n${message}\n[end of the user's message]`),
		"It was typed in PODA while you work: it comes from the user, not from an agent. Take it into account now.",
		// The screen looks for it in what the orchestrator prints: only that says that this result arrived.
		`[receipt for PODA, nothing to do with it: ${receipts.join(" ")}]`,
		working.length ? `Agents still working, none was stopped (\`check\`, \`wait\` or \`stop\` with \`run\`):\n${working.join("\n")}` : "No agent is working now.",
		"[result of this call]",
	].join("\n\n");
	const [first, ...rest] = result.content;
	return { ...result, content: [{ type: "text", text: `${said}\n${first?.text ?? ""}` }, ...rest] };
}

export interface DelegateAnswer {
	readonly result: DelegateToolResult;
	/** The messages of the user that `result` carries: whoever cannot send it gives them back. */
	readonly carried: PodaTakenMessages | null;
}

/** Runs one call of the tool and gives with its result what the user wrote meanwhile. Never throws. */
export async function answerDelegateCall(args: unknown, options: DelegateToolOptions, control: DelegateCallControl = {}): Promise<DelegateAnswer> {
	const step = stepOf(options);
	if (step.open === 0 && Date.now() - step.repliedAt >= SAME_STEP_MS) step.news = false;
	step.open += 1;
	const plain = await runDelegateCall(args, options, control).catch((err: unknown) => text(err instanceof Error ? err.message : String(err), true));
	step.open -= 1;
	step.repliedAt = Date.now();
	const answeredRun = answeredRuns.get(plain);
	const result = plain.content.some((part) => part.text.includes(USER_MARK)) ? { ...plain, content: plain.content.map((part) => ({ ...part, text: part.text.replaceAll(USER_MARK, "[an agent or a file wrote here a line that imitates PODA]") })) } : plain;
	// Native: the CLI itself delivers the message; this server never takes or pastes it.
	if (options.nativeMessages) {
		if (!control.signal?.aborted && !options.closed?.value && options.inbox?.waiting) step.news = true;
		if (answeredRun) answeredRuns.set(result, answeredRun);
		return { result, carried: null };
	}
	// A call that was cancelled has no result, and without the orchestrator nobody reads it: the messages wait.
	const carried = control.signal?.aborted || options.closed?.value ? null : (options.inbox?.take() ?? null);
	if (carried) step.news = true;
	const final = carried ? withUserMessages(result, carried, options) : result;
	if (answeredRun) answeredRuns.set(final, answeredRun);
	return { result: final, carried };
}

/** The same, for whoever gets the result in this process. Never throws. */
export async function callDelegateTool(args: unknown, options: DelegateToolOptions, control: DelegateCallControl = {}): Promise<DelegateToolResult> {
	const result = (await answerDelegateCall(args, options, control)).result;
	if (!control.deferAnswerDelivery && !control.signal?.aborted && !options.closed?.value) markAnswerDelivered(result);
	return result;
}

async function runDelegateCall(args: unknown, options: DelegateToolOptions, control: DelegateCallControl): Promise<DelegateToolResult> {
	const input = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
	const action = isEmpty(input.action) ? null : input.action;
	const inWorker = process.env.IDU_WORKER === "true";
	if (action === "add" || action === "remove") {
		if (inWorker) return text("`add` and `remove` are not available inside a worker of idu-pi.", true);
		return runMochilaAction(action, input, options, control);
	}
	if (input.armario !== undefined) return useArmario(input, options, control);
	if (typeof action === "string" && MANOS_ACTIONS.has(action)) {
		if (inWorker) return text("Direct actions are not available inside a worker of idu-pi.", true);
		const reply = await runManosAction(action, input, options, control.signal);
		if (action === "edit" && !reply.isError && typeof input.edit === "object" && input.edit !== null && !Array.isArray(input.edit)) {
			const file = (input.edit as Record<string, unknown>).file;
			if (typeof file === "string") recordPredictionHit(options, file);
		}
		return text(reply.text, reply.isError);
	}
	if (typeof action === "string" && RUN_ACTIONS.has(action)) return controlRuns(action, input, options, control);
	if (action !== null && action !== "start") return text("`action` must be start, list, check, wait, stop, edit, undo, test, add or remove.", true);
	if (!isEmpty(input.run)) return text("`run` goes with `action`: check, wait or stop.", true);
	const inBackground = action === "start";
	if (inBackground && !options.runs) return text("`start` is not available here: send the request without `action`.", true);
	if (inBackground && (isEmpty(input.need) || isEmpty(input.agent))) return text("`start` needs `need` and `agent`.", true);
	let agents: readonly PodaAgentInfo[];
	try {
		agents = options.port.list(options.workingDir);
	} catch (err) {
		return text(`Could not read the fleet: ${err instanceof Error ? err.message : String(err)}`, true);
	}
	const agentRef = typeof input.agent === "string" ? input.agent.trim() : "";
	const need = typeof input.need === "string" ? input.need.trim() : "";
	if (input.look !== undefined) {
		if (agentRef) return text("`look` is answered by PODA, not by an agent: send it without `agent`.", true);
		if (typeof input.look !== "string" || !input.look.trim()) return text("`look` must be a path inside the project ('.' is the project).", true);
		const looked = lookAt(options.workingDir, input.look.trim());
		if (looked.isError !== true) recordPredictionHit(options, lookPathOf(input.look.trim()));
		return looked;
	}
	if (!agentRef) {
		if (need) return answerNeedWithoutAgent(need, options, agents, control);
		const recall = need ? recallFor(need, options) : null;
		if (recall && options.recalled) options.recalled.at ??= Date.now();
		const status = await statusOf(options, agents);
		return text(
			[`Project: ${options.workingDir}`, ...projectSnapshot(options.workingDir), ...(options.conversation ? [`This conversation: ${options.conversation}`] : []), ...(recall ? ["", recall] : []), "", agentTable(agents, options.clean ? options.port : undefined, status), ...(manosEnabled(options) ? ["", "You decide: small and clear, do it yourself with edit/test (it spends your account); long, or your account is low, work-*."] : [])].join("\n"),
		);
	}
	const ledger = { record: (entry: PodaDelegationRecord): void => recordQuietly(options.ledger, entry) };
	const base = (slot: string | null, labels: PodaDelegationLabel[]): Omit<PodaDelegationRecord, "kind"> => ({
		v: 1,
		at: new Date().toISOString(),
		parent: options.parent ?? null,
		asked: agentRef,
		slot,
		words: wordHashes(needWords(need)),
		needHash: needHash(need),
		files: Array.isArray(input.files) ? input.files.length : 0,
		labels,
	});
	if (!need) return text("`need` is required: say what the agent has to do.", true);
	// An agent that reads, sent to find out what was done in earlier conversations: PODA has it already. Given once a turn, and
	// to the calls sent with it; the same request sent again goes to the agent. One that writes always goes: it has work to do.
	const first = resolvePodaAgent(agentRef, agents);
	// Only a role leaves a choice, and only that is waited for.
	const byRole = "agent" in first && first.agent.slot.toLowerCase() !== agentRef.toLowerCase() && first.agent.slot.toLowerCase().startsWith(`${agentRef.toLowerCase()}-`);
	const chosen = byRole ? await agentForRole(agentRef.toLowerCase(), need, agents, options, first.agent) : first;
	if (byRole && control.signal?.aborted) return text("Cancelled before it started.", true);
	if ("none" in chosen) return text(chosen.none, true);
	const recalled = options.recalled;
	if (recalled && "agent" in chosen && !chosen.agent.canWrite) {
		const now = Date.now();
		// The same request in the same burst is a copy sent together; later, it was sent again on purpose.
		const givenAt = recalled.needs?.get(need);
		const holdBack = givenAt === undefined ? recalled.at === null || now - recalled.at < SAME_BURST_MS : now - givenAt < SAME_BURST_MS;
		const recall = holdBack ? recallFor(need, options, true) : null;
		if (recall) {
			recalled.at ??= now;
			if (givenAt === undefined) recalled.needs?.set(need, now);
			ledger.record({ ...base(chosen.agent.slot, ["recall"]), kind: "held" });
			return text(`${recall}\n\nNo agent was started: this answers what was asked. If ${agentRef} is still needed (to check the project as it is now, for example), send the same request again and it goes.`);
		}
	}
	if (need.length > MAX_NEED_CHARS) return text(`\`need\` is too long (${MAX_NEED_CHARS} characters at most).`, true);
	if (input.files !== undefined && !Array.isArray(input.files)) return text(`\`files\` must be a list of up to ${MAX_FILES} paths.`, true);
	const files: unknown[] = Array.isArray(input.files) ? input.files : [];
	if (files.length > MAX_FILES || files.some((file) => typeof file !== "string" || !file.trim())) return text(`\`files\` must be up to ${MAX_FILES} paths.`, true);
	const inside = (files as string[]).map((file) => containedPath(options.workingDir, file));
	if (inside.some((path) => path === null)) return text("`files` must be inside the folder of the project.", true);
	if (input.resources !== undefined && (!Array.isArray(input.resources) || input.resources.length > MAX_RESOURCES || input.resources.some((name) => typeof name !== "string" || !name.trim())))
		return text(`\`resources\` must be a list of up to ${MAX_RESOURCES} names.`, true);
	if (input.skills !== undefined && (!Array.isArray(input.skills) || input.skills.length > MAX_SKILLS || input.skills.some((name) => typeof name !== "string" || !name.trim())))
		return text(`\`skills\` must be a list of up to ${MAX_SKILLS} names.`, true);
	let handoffContext = "";
	if (input.context !== undefined) {
		if (typeof input.context !== "string") return text("`context` must be a string.", true);
		handoffContext = input.context.trim();
		if (handoffContext.length > MAX_CONTEXT_CHARS) {
			return text(`\`context\` is too long (${MAX_CONTEXT_CHARS} characters at most).`, true);
		}
	}
	let maxSeconds: number | undefined;
	if (input.maxSeconds !== undefined) {
		if (typeof input.maxSeconds !== "number" || !Number.isFinite(input.maxSeconds) || input.maxSeconds < MIN_BUDGET_SECONDS) {
			return text(`\`maxSeconds\` must be a finite number >= ${MIN_BUDGET_SECONDS}.`, true);
		}
		maxSeconds = input.maxSeconds;
	}
	const asked = [...new Set(((input.resources as string[] | undefined) ?? []).map((name) => name.trim()))];
	const askedSkills = [...new Set(((input.skills as string[] | undefined) ?? []).map((name) => name.trim()))];
	const found = chosen;
	if ("error" in found) return text(`${found.error}\n\n${agentTable(agents)}`, true);
	// An audit of changes gets them from PODA. When there are none to give, that is said now, before anything is spent.
	const prepared = roleOf(found.agent.slot) === "audit" ? auditEvidence({ workingDir: options.workingDir, need, files: inside as string[], history: pastOf(options), parent: options.parent, used: need.length + handoffContext.length }) : null;
	if (prepared?.kind === "blocked") {
		ledger.record({ ...base(found.agent.slot, []), kind: "held", verdict: "blocked" });
		return text(`Audit not started, and nothing was spent: ${prepared.reason}`, true);
	}
	const evidence = prepared?.kind === "ready" ? prepared : null;
	// The profile that counts is the one that will really run: idu-pi may send this task to another fleet, where the same slot can write.
	let canWrite = found.agent.canWrite;
	const floorFleet = floorOf(options) === "critico" ? "critico" : undefined;
	const final = options.port.resolveProfile?.({ slot: found.agent.slot, task: evidence ? `${need}\n\n${evidence.text}` : need, files: inside as string[], ...(floorFleet ? { fleet: floorFleet } : {}), workingDir: options.workingDir });
	if (final) {
		if ("error" in final) return text(final.error, true);
		canWrite = final.canWrite;
	}
	if (canWrite && testInProgress(options)) return text("A test is running right now: start the agent when it finishes.", true);
	if (canWrite && roleOf(found.agent.slot) !== "work" && (inside as string[]).some((path) => isCodeFile(path))) {
		const named = new Set((options.namedSlots ?? []).map((slot) => slot.toLowerCase()));
		if (!named.has(found.agent.slot.toLowerCase())) return text("Ese rol no es para código, usa work-*.", true);
	}
	// The armario: only a clean agent needs it, the others already carry everything.
	const armario = options.clean && options.port.offer ? (options.armario ?? defaultArmarioStore) : null;
	const offer = armario ? offerOf(options.port, found.agent.harness) : [];
	if (asked.length > 0) {
		if (!armario) return text("`resources` only works for an agent with a clean capsule: this one already has all of its own.", true);
		const missing = asked.filter((name) => !offer.some((server) => server.toLowerCase() === name.toLowerCase()));
		if (missing.length > 0) return text(`${found.agent.slot} (${found.agent.harness}) cannot get ${missing.join(", ")}. It can get: ${offer.length ? offer.join(", ") : "nothing"}.`, true);
	}
	const words = armario ? needWords(need) : [];
	let history: readonly ArmarioRecord[] = [];
	if (armario) {
		try {
			history = armario.history();
		} catch {
			history = [];
		}
	}
	const canonicalAsked = asked.map((name) => offer.find((server) => server.toLowerCase() === name.toLowerCase()) ?? name);
	const availableSkills = armario ? (options.port.skills?.(options.workingDir) ?? []) : [];
	if (askedSkills.length > 0) {
		if (!armario) return text("`skills` only works for an agent with a clean capsule: this one already has all of its own.", true);
		if (availableSkills.length > 0) {
			const missingSkills = askedSkills.filter((name) => !availableSkills.some((known) => known.toLowerCase() === name.toLowerCase()));
			if (missingSkills.length > 0) return text(`${found.agent.slot} cannot find skill(s): ${missingSkills.join(", ")}. Available: ${availableSkills.join(", ")}.`, true);
		}
	}
	const canonicalSkills = askedSkills.map((name) => availableSkills.find((known) => known.toLowerCase() === name.toLowerCase()) ?? name);
	const choice = armario ? chooseArmario(predictArmario({ words, offer, harness: found.agent.harness, history, slot: found.agent.slot }), canonicalAsked) : { predicted: [], delivered: [] };
	// The shadow predictor: recorded beside the active one, never handed to the agent or the orchestrator.
	const shadowChoice = armario ? chooseArmario(predictArmarioShadow({ words, offer, harness: found.agent.harness, history, slot: found.agent.slot }), canonicalAsked) : { predicted: [], delivered: [] };
	const shadowSkills = armario ? [...new Set([...canonicalSkills, ...chooseSkills(predictSkillsShadow({ words, skills: availableSkills, harness: found.agent.harness, history, slot: found.agent.slot }))])] : [];
	const shadow: ArmarioShadow | undefined = armario ? { delivered: shadowChoice.predicted, skills: shadowSkills } : undefined;
	// Servers of the mochila are never handed directly: chosen ones are only announced in the armario.
	const mochilaServers = new Set(readMochila().filter((item) => item.kind === "server").map((item) => item.name.toLowerCase()));
	const mochilaChosen = choice.delivered.filter((name) => mochilaServers.has(name.toLowerCase()));
	// The armario tool: what was not handed over, the agent can still ask for while it works.
	const tool = armario
		? armarioTool({ armario, port: options.port, harness: found.agent.harness, slot: found.agent.slot, workingDir: options.workingDir, delivered: choice.delivered, words, history, readOnly: !canWrite, explicitSkills: canonicalSkills, suggestedServers: mochilaChosen })
		: null;

	// The same request to an agent that reads, sent this turn: its answer, without starting another. Copies sent together all
	// wait for the one that runs and get its answer; when none did, the first copy sent after the answer gets it too. The copy
	// after that was sent on purpose, and goes.
	// The same request is the one that would give the same answer: same agent, context, files, changes to review, budget and things handed over.
	const names = (list: readonly string[]): string[] => list.map((name) => name.toLowerCase()).sort();
	const key = JSON.stringify([needKey(need), found.agent.slot, handoffContext, [...(inside as string[])].sort(), names(canonicalAsked), names(canonicalSkills), maxSeconds ?? null, evidence ? createHash("sha256").update(evidence.text).digest("hex") : null]);
	const earlier = canWrite ? undefined : options.answered?.get(key);
	const reusable = earlier && (earlier.run.finished ? earlier.run.finished.isError !== true && !earlier.servedAgain : !earlier.run.stopping);
	if (earlier && reusable) {
		const { run } = earlier;
		if (inBackground && !run.finished) {
			run.kept = true;
			earlier.servedAgain = true;
			ledger.record({ ...base(found.agent.slot, ["repeat"]), kind: "held" });
			return text(`Already asked in this turn, and no other agent was started: ${run.id} is at it. \`wait\` gives its answer.`);
		}
		const previous = await answerOf(run, { ...control, ...inboxOf(options) });
		if (control.signal?.aborted || !run.finished) return previous;
		earlier.servedAgain = true;
		ledger.record({ ...base(found.agent.slot, ["repeat"]), kind: "held" });
		const said = previous.content[0]?.text ?? "";
		if (run.stoppedByUser) return text(`Already asked in this turn, and no agent was started for this copy. Only if the user asks for it, send the same request once more.\n\n${said}`);
			return text(`Already asked in this turn: ${run.slot} answered it, and no agent was started for this copy. To run it again anyway, send the same request once more.\n\n${said}`, previous.isError === true);
	}
	if (control.signal?.aborted) return text("Cancelled before it started.", true);
	if (options.closed?.value) return text("The orchestrator is gone: nothing was started.", true);
	const started = options.started ?? { count: 0 };
	if ((options.active?.size ?? 0) >= MAX_AT_ONCE) return text(`Too many delegations at once (${MAX_AT_ONCE}). Wait for one to finish.`, true);
	if (started.count >= MAX_PER_TURN) return text(`This turn already started ${MAX_PER_TURN} delegations. Answer with what you have.`, true);
	let guessSuffix = "";
	let hint: { readonly state: NeedPredictionState; readonly files: readonly PredictedFile[] } | null = null;
	if (options.clean && (inside as string[]).length === 0) {
		const state = await predictionStateFor(options, need, control.signal);
		// The prediction waited: the call may have been cancelled or the turn ended while it ran.
		if (control.signal?.aborted) return text("Cancelled before it started.", true);
		if (options.closed?.value) return text("The orchestrator is gone: nothing was started.", true);
		if (canWrite && testInProgress(options)) return text("A test is running right now: start the agent when it finishes.", true);
		const named = state.files.filter((file) => file.strong).slice(0, 4);
		if (named.length > 0) {
			hint = { state, files: named };
			guessSuffix = `\n\nPODA's guess of where to look (it may be wrong): ${named.map((file) => file.path).join(", ")}`;
		}
	}
	if ((options.active?.size ?? 0) >= MAX_AT_ONCE) return text(`Too many delegations at once (${MAX_AT_ONCE}). Wait for one to finish.`, true);
	if (started.count >= MAX_PER_TURN) return text(`This turn already started ${MAX_PER_TURN} delegations. Answer with what you have.`, true);
	started.count += 1;
	// For a hint to the agent, only the files named in the hint are recorded as predicted.
	if (hint) recordPredictedPaths(options, hint.state, hint.files);
	for (const file of inside as string[]) recordPredictionHit(options, file);
	const retry = retryOf(options, needHash(need));
	const run = startRun({
		options,
		found: found.agent,
		need: handoffContext ? `[Context]\n${handoffContext}\n\n[Task]\n${need}` : need,
		...(guessSuffix ? { guessSuffix } : {}),
		...(evidence ? { evidence } : {}),
		inside: inside as string[],
		choice,
		tool,
		armario,
		words,
		offer,
		asked: canonicalAsked,
		history,
		...(shadow ? { shadow } : {}),
		writes: canWrite,
		agents,
		...(maxSeconds !== undefined ? { maxSeconds } : {}),
		// Only a request for a role leaves PODA a choice: one that names an agent or a CLI is the orchestrator's.
		byRole,
		// An audit sent while work is still being written cannot say which work it reviewed, unless its request names the run.
		writerBusy: (options.writing?.count ?? 0) > 0 || [...(options.busy?.keys() ?? [])].some((slot) => agents.find((agent) => agent.slot === slot)?.canWrite === true),
		record: (fields) => ledger.record({ ...base(found.agent.slot, fields.labels), ...(retry ? { retry } : {}), ...fields.run, kind: "run" }),
		// A run that could not start gives back its place in the turn.
		unstarted: () => {
			started.count = Math.max(0, started.count - 1);
		},
		...(control.signal ? { signal: control.signal } : {}),
	});
	if (!canWrite) options.answered?.set(key, { run, servedAgain: false });
	if (!inBackground) return answerOf(run, { ...control, ...inboxOf(options) });
	run.kept = true;
	// One that could not even be sent is told now, not when it is asked for.
	await new Promise((resume) => setImmediate(resume));
	if (run.finished) return answerOf(run, {});
	return text(`Started ${run.id} (${run.who}). \`wait\` gives its answer. Take it before you end your turn: an agent still working then is stopped.`);
}

/** The choices for a role made in each turn, with the request of each: the same one again goes to the same agent. */
const picksOfTurn = new WeakMap<object, (RolePick & { readonly need: string })[]>();

/** How long a request for a role waits to know who has quota; it was read already when somebody listed the agents a moment ago. */
const ROLE_WAIT_MS = 3_000;

/**
 * The agent for a request that names a role: one that can work now, see `pickForRole`; or why there is `none`. `first` is the one of the
 * list. Never rejects.
 */
async function agentForRole(role: string, need: string, agents: readonly PodaAgentInfo[], options: DelegateToolOptions, first: PodaAgentInfo): Promise<{ readonly agent: PodaAgentInfo } | { readonly none: string }> {
	try {
		const problems = await within(Promise.resolve(options.port.availability?.(options.workingDir)).catch(() => undefined), ROLE_WAIT_MS);
		// From here to the end nothing waits: requests sent together see the choice of each other.
		const turn = options.started ?? options;
		const picks = picksOfTurn.get(turn) ?? [];
		const history = pastOf(options);
		const before = picks.filter((pick) => pick.role === role && pick.need === need).pop();
		// After one that did not end well, the same request may as well try another.
		const hash = needHash(need);
		const failed = history.some((record) => record.kind === "run" && record.needHash === hash && (record.parent ?? null) === (options.parent ?? null) && outcomeOf(record) !== "finished");
		const sent = [...(options.answered?.keys() ?? [])];
		const asked = (agent: PodaAgentInfo): boolean => agent.slot === before?.slot || (agent.slot.toLowerCase().startsWith(`${role}-`) && sent.some((key) => key.startsWith(`${JSON.stringify([needKey(need), agent.slot]).slice(0, -1)},`)));
		const again = failed ? undefined : agents.find((agent) => asked(agent) && problems?.get(agent.slot)?.blocks !== true);
		if (again) return { agent: again };
		const agent = pickForRole({ role, agents, standings: agentStandings(history, Date.now()), history, picks, ...(problems ? { problems } : {}), ...(options.busy ? { busy: options.busy } : {}) });
		if (!agent) {
			const reasons = agents.filter(({ slot }) => slot.toLowerCase().startsWith(`${role}-`)).flatMap(({ slot }) => (problems?.get(slot)?.blocks ? [`${slot}: ${problems.get(slot)!.reason}`] : []));
			return { none: `No ${role} agent can work now, so none was started and nothing was spent.\n${reasons.join("\n")}\nDo it yourself, use another role, or wait until one is back.` };
		}
		picksOfTurn.set(turn, [...picks, { role, slot: agent.slot, at: Date.now(), need }]);
		return { agent };
	} catch {
		// As if nothing were known.
		return { agent: first };
	}
}

/** Starts one agent and keeps it among those of this turn. Its result never rejects. */
function startRun(params: Omit<Parameters<typeof runAgent>[0], "run">): DelegatedRun {
	const { options, found: agent } = params;
	let id: string;
	// Said by the orchestrator to name one agent: an id of an earlier turn must never name another one of this.
	do id = `${agent.slot}-${randomUUID().slice(0, 6)}`.toLowerCase();
	while (options.runs?.has(id));
	const run: DelegatedRun = agentRun({ id, slot: agent.slot, who: `${agent.harness} · ${agent.model}`, writes: params.writes, result: Promise.resolve(text("")), clock: stepOf(options).clock });
	options.runs?.set(id, run);
	run.result = runAgent({ ...params, run })
		.catch((err: unknown) => text(err instanceof Error ? err.message : String(err), true))
		.then((result) => {
			run.finished = result;
			run.endedAt = Date.now();
			return result;
		});
	return run;
}

/** What the orchestrator is told of an audit that proves nothing, so that it is not taken for a good one. */
const VERDICT_NOTES: Partial<Record<PodaAuditVerdict, string>> = {
	blocked: "this audit could not review the changes: recorded as blocked, it verifies nothing.",
	inconclusive: "this audit is inconclusive (it left something unchecked, or did not say that it found no problem): it verifies nothing.",
	partial: "no problem in what it was shown, but part of the changes was not: recorded as partial, it does not verify the work.",
};

/**
 * What one finished run teaches against the record: whether it spent far more than its kind usually does, and, for an audit,
 * how many problems it found in the last work done in this screen. Said to the orchestrator and kept. Never throws.
 */
function learnFromPast(params: {
	readonly options: DelegateToolOptions;
	readonly agent: PodaAgentInfo;
	readonly reply: { readonly ok: boolean; readonly text: string; readonly harness: string; readonly slot: string; readonly ranSlot?: string; readonly tokens: PodaDelegationRecord["tokens"]; readonly account?: TokenAccount | null };
	readonly startedMs: number;
	/** What the audit was asked: it may name the work it reviews. Used here only, never kept. */
	readonly need: string;
	readonly writerBusy: boolean;
	/** Whether it finished its task: half an audit verifies nothing. */
	readonly finished: boolean;
	/** What came of an audit of changes, when it was one. */
	readonly verdict: PodaAuditVerdict | null;
	/** The files whose changes the audit was given. */
	readonly shown: readonly string[];
}): { labels: PodaDelegationLabel[]; lines: string[]; fields: Partial<PodaDelegationRecord> } {
	const labels: PodaDelegationLabel[] = [];
	const lines: string[] = [];
	const fields: { reviewed?: readonly string[]; severity?: PodaDelegationRecord["severity"]; cited?: readonly string[]; audited?: string; defects?: number; clean?: true; attributed?: Readonly<Record<string, number>>; orchestrator?: number; unattributed?: number; unattributedSlots?: readonly string[] } = {};
	try {
		const past = pastOf(params.options);
		if (past.length === 0) return { labels, lines, fields };
		const { reply } = params;
		const ranSlot = reply.ranSlot ?? (reply.slot || params.agent.slot);
		const harness = reply.harness || params.agent.harness;
		const role = roleOf(ranSlot);
		const version = reply.account ? reply.account.version : 0;
		const usual = usualSpend(past, role, harness, version);
		const spent = reply.account ? accountWork(reply.account) : spentBy(reply);
		const ratio = reply.ok ? overconsumption(spent, usual) : null;
		if (ratio !== null && usual !== null) {
			labels.push("overconsumed");
			lines.push(`this run spent ${ratio.toFixed(1)}× what ${role} runs on ${harness} usually spend (${shortTokens(usual)} tokens). That is only noted, not held against ${ranSlot}; a narrower request or files to read would cost less.`);
		}
		if (reply.ok && role === "audit") {
			const defects = countDefects(reply.text);
			const work = auditedRun(past, params.options.parent, params.startedMs, params.need, params.writerBusy);
			// PODA gave it the changes, so it knows whose work was looked at, also when it was of several agents.
			const reviewed = params.verdict === "blocked" ? [] : reviewedRuns(past, params.options.parent, params.startedMs, params.shown);
			if (reviewed.length > 0) fields.reviewed = reviewed;
			if (defects === 0) {
				// An audit that was blocked judged nothing: the work is still to be audited.
				if ((work?.runId || reviewed.length > 0) && params.verdict !== "blocked") {
					if (work?.runId) {
						fields.audited = work.runId;
						fields.defects = 0;
					}
					if (params.finished && (params.verdict ?? "clean") === "clean" && saysClean(reply.text)) fields.clean = true;
				}
			} else {
				Object.assign(fields, defectsSeen(reply.text));
				const split = attributeDefects(past, params.options.parent, params.startedMs, params.need, reply.text, params.writerBusy);
				const runIds = Object.keys(split.attributed).filter((runId) => (split.attributed[runId] ?? 0) > 0);
				if (runIds.length > 0) {
					labels.push("defects");
					fields.attributed = split.attributed;
					if (runIds.length === 1) {
						const runId = runIds[0]!;
						fields.audited = runId;
						fields.defects = split.attributed[runId]!;
					} else {
						fields.defects = runIds.reduce((sum, runId) => sum + split.attributed[runId]!, 0);
					}
					for (const runId of runIds) {
						const target = past.find((record) => record.runId === runId);
						const name = target ? (target.ranSlot ?? target.slot ?? runId) : runId;
						const count = split.attributed[runId]!;
						lines.push(`${count} problem${count === 1 ? "" : "s"} reported in the work of ${name} (run ${runId}); counted against it.`);
					}
				}
				if (split.orchestrator > 0) {
					fields.orchestrator = split.orchestrator;
					lines.push(`${split.orchestrator} problem${split.orchestrator === 1 ? "" : "s"} reported in files edited directly by the orchestrator with /manos; not counted against any agent.`);
				}
				if (split.unattributed > 0) {
					if (runIds.length === 0) labels.push("defects");
					fields.unattributed = split.unattributed;
					if (split.slots.length > 0) fields.unattributedSlots = split.slots;
					lines.push(`${split.unattributed} problem${split.unattributed === 1 ? "" : "s"} could not be attributed to any run; name the runId in the request to attribute them.`);
				}
			}
		}
	} catch {
		// Learning nothing from a run is better than losing its answer.
	}
	return { labels, lines, fields };
}

/**
 * The shadow choice of a run: how each agent stood when it started, and which were blocked, read while it works. It never
 * waits: when the run ends before PODA knows which agents are blocked, it chooses nothing. Said to nobody: only recorded, for
 * /aprendizaje. Never throws.
 */
function shadowStart(params: { readonly options: DelegateToolOptions; readonly agents: readonly PodaAgentInfo[]; readonly agent: { readonly slot: string; readonly canWrite: boolean }; readonly byRole: boolean }): () => PodaShadowChoice | null {
	const none = (): null => null;
	try {
		const past = pastOf(params.options);
		if (past.length === 0) return none;
		const standings = agentStandings(past, Date.now());
		const choose = (problems?: ReadonlyMap<string, { readonly blocks: boolean }>): PodaShadowChoice | null =>
			shadowChoice({ chosen: params.agent, agents: params.agents, standings, ...(problems ? { problems } : {}), byRole: params.byRole, ...(params.options.random ? { random: params.options.random } : {}) });
		// Nothing can be even, whatever is blocked: quota is not read for nothing.
		if (!couldBeEven({ chosen: params.agent, agents: params.agents, standings })) return none;
		if (!params.options.port.availability) return () => choose();
		let problems: ReadonlyMap<string, { readonly blocks: boolean }> | null = null;
		let known = false;
		Promise.resolve(params.options.port.availability(params.options.workingDir)).then(
			(read) => {
				problems = read;
				known = true;
			},
			() => undefined,
		);
		return () => {
			try {
				return known && problems ? choose(problems) : null;
			} catch {
				return null;
			}
		};
	} catch {
		return none;
	}
}

/** Starts one agent, waits for it and says what it did. Never throws. */
async function runAgent(params: {
	readonly run: DelegatedRun;
	readonly options: DelegateToolOptions;
	readonly found: PodaAgentInfo;
	readonly need: string;
	readonly inside: readonly string[];
	readonly choice: { readonly predicted: readonly string[]; readonly delivered: readonly string[] };
	readonly tool: PodaArmarioTool | null;
	readonly armario: ArmarioStore | null;
	readonly words: readonly string[];
	readonly offer: readonly string[];
	readonly asked: readonly string[];
	readonly history: readonly ArmarioRecord[];
	/** What the shadow predictor would have handed over: kept in the record, never delivered. */
	readonly shadow?: ArmarioShadow;
	/** Whether the profile that runs can write: what idu-pi resolved, not only what the slot says. */
	readonly writes: boolean;
	readonly writerBusy: boolean;
	readonly agents: readonly PodaAgentInfo[];
	readonly byRole: boolean;
	readonly maxSeconds?: number;
	/** One short line with the files PODA predicts, appended to the task sent to the agent. */
	readonly guessSuffix?: string;
	/** For an audit of changes: what PODA read of them, sent after the request. */
	readonly evidence?: Extract<AuditEvidence, { kind: "ready" }>;
	readonly record: (fields: { readonly labels: PodaDelegationLabel[]; readonly run: Partial<PodaDelegationRecord> }) => void;
	readonly unstarted: () => void;
	readonly signal?: AbortSignal;
}): Promise<DelegateToolResult> {
	const { run, options, found: agent, need, choice, tool, armario, words, offer, history } = params;
	const found = { agent };
	const inside = params.inside;
	const canonicalAsked = params.asked;
	const labels: PodaDelegationLabel[] = [];
	const startedMs = Date.now();
	/** One try for each run: a record that failed is not written again, which could leave it twice. */
	let recorded = false;
	const record: typeof params.record = (fields) => {
		if (recorded) return;
		recorded = true;
		params.record({ ...fields, run: { startedAt: new Date(startedMs).toISOString(), waited: run.clock.of(run), ...fields.run } });
	};
	// As idu-pi resolved it: where the run may write and the slot's own profile may not, no agent of the list is like it.
	const shadow = shadowStart({ options, agents: params.agents, agent: { slot: agent.slot, canWrite: params.writes }, byRole: params.byRole });
	const workBefore = params.writes ? workSnapshot(options.workingDir) : null;
	/** Of the files a run changed, those that already had uncommitted changes when it started. */
	const dirtyOf = (changed: readonly string[]): { dirty?: string[] } => {
		const dirty = changed.filter((path) => workBefore?.has(path));
		return dirty.length > 0 ? { dirty } : {};
	};
	const writerAtStart = (options.writing?.count ?? 0) > 0;
	const busy = options.busy;
	busy?.set(agent.slot, (busy.get(agent.slot) ?? 0) + 1);
	if (params.writes && options.writing) options.writing.count += 1;
	const release = (): void => {
		if (params.writes && options.writing) options.writing.count = Math.max(0, options.writing.count - 1);
		const left = (busy?.get(agent.slot) ?? 1) - 1;
		if (left > 0) busy?.set(agent.slot, left);
		else busy?.delete(agent.slot);
	};
	// Unit tests without an injected reader keep the exact start order: no real home is read there anyway.
	const account = process.env.NODE_TEST_CONTEXT && !options.limits?.readQuota ? null : accountOfAgent(agent);
	const accountSpend = accountSpendOf(options);
	const activity = accountActivityOf(options);
	const activityToken: object | null = account ? {} : null;
	let registeredAccount: string | null = null;
	let beforeQuota: Awaited<ReturnType<typeof checkAccountLimit>>["before"] = null;
	let limitNote = "";
	let quotaDeadline = 0;
	const beforeStartFail = (message: string): DelegateToolResult => {
		if (registeredAccount && activityToken) unregisterAccountRun(activity, registeredAccount, activityToken);
		registeredAccount = null;
		release();
		params.unstarted();
		return text(message, true);
	};
	const decide = async (): Promise<string | null> => {
		let blockedMessage: string | null = null;
		if (account) {
			try {
				quotaDeadline = Date.now() + QUOTA_LIST_TIMEOUT_MS;
				const check = await checkAccountLimit({
					account,
					slot: agent.slot,
					model: agent.model,
					agents: params.agents,
					inFlightSlots: inFlightSlotsOn(activity, account),
					...(options.namedSlots ? { namedSlots: options.namedSlots } : {}),
					...(options.limits ? { deps: options.limits } : {}),
					accountSpend,
					timeoutMs: Math.max(0, quotaDeadline - Date.now()),
				});
				beforeQuota = check.before;
				if (check.blocked && check.message) blockedMessage = check.message;
				else if (check.unreadable) limitNote = check.unreadable;
			} catch {
				// Reading quota never blocks a run when it cannot answer.
			}
		}
		if (!blockedMessage && account && activityToken) {
			registerAccountRun(activity, account, activityToken, agent.slot, startedMs);
			registeredAccount = account;
		}
		return blockedMessage;
	};
	const blockedMessage = account ? await withAccountLock(activity, account, decide) : null;
	if (blockedMessage) {
		release();
		params.unstarted();
		return text(blockedMessage, true);
	}
	// A run may be sent to another agent of its role by idu-pi: keep a before reading for those accounts too.
	const beforeByAccount = new Map<string, Awaited<ReturnType<typeof checkAccountLimit>>["before"]>();
	if (account) beforeByAccount.set(account, beforeQuota);
	if (account) {
		const role = roleOf(agent.slot);
		const candidateAccounts = [
			...new Set(
				params.agents
					.filter((candidate) => roleOf(candidate.slot) === role)
					.map((candidate) => accountOfAgent(candidate))
					.filter((candidateAccount): candidateAccount is string => candidateAccount !== null && !beforeByAccount.has(candidateAccount)),
			),
		];
		if (candidateAccounts.length > 0) {
			const remaining = Math.max(0, quotaDeadline - Date.now());
			const readings = await Promise.all(
				candidateAccounts.map(async (candidateAccount) => {
					if (remaining <= 0) return [candidateAccount, null] as const;
					try {
						const reading = await within(readAccountQuota(candidateAccount, false, options.limits), remaining);
						return [candidateAccount, reading ?? null] as const;
					} catch {
						return [candidateAccount, null] as const;
					}
				}),
			);
			for (const [candidateAccount, reading] of readings) beforeByAccount.set(candidateAccount, reading);
		}
	}
	if (params.signal?.aborted || options.closed?.value) {
		return beforeStartFail(params.signal?.aborted ? "Cancelled before it started." : "The orchestrator is gone: nothing was started.");
	}
	if (params.writes && testInProgress(options)) return beforeStartFail("A test is running right now: start the agent when it finishes.");
	const sendText = `${need}${params.evidence ? `\n\n${params.evidence.text}` : ""}${params.guessSuffix ?? ""}`;

	let call: PodaAgentCall;
	try {
		call = options.port.send({
		slot: found.agent.slot,
		text: sendText,
		sessionId: null,
		clean: options.clean,
		workingDir: options.workingDir,
		contextFiles: inside as string[],
		...(choice.delivered.length ? { resources: choice.delivered } : {}),
		...(tool ? { armario: tool } : {}),
		onProgress: ({ bytes }) => {
			if (bytes <= run.bytes) return;
			run.bytes = bytes;
			run.lastActivityAt = Date.now();
		},
		...(options.parent ? { parent: options.parent } : {}),
		...(floorOf(options) === "critico" ? { fleet: "critico" } : {}),
		});
	} catch (err) {
		if (registeredAccount && activityToken) unregisterAccountRun(activity, registeredAccount, activityToken);
		registeredAccount = null;
		release();
		params.unstarted();
		record({ labels, run: { ok: false, outcome: "not_started" } });
		return text(err instanceof Error ? err.message : String(err), true);
	}
	run.call = call;
	options.active?.add(call);
	// What the account had left as the run started. Asked with the run already going, so that nothing waits for it: a recent
	// reading serves, and only an account that answers for free is asked for a new one.
	const askedSource = spendSource({ harness: agent.harness, model: agent.model });
	const readsQuota = !process.env.NODE_TEST_CONTEXT || options.limits?.readQuota !== undefined || options.limits?.readProvider !== undefined;
	const readings = turnReadingsOf(options);
	const knownBefore = (group: string): PodaAccountReading | null => {
		const turn = readings.get(group);
		if (turn && freshQuotaReading(turn.reading, startedMs)) return turn;
		const measured = [...beforeByAccount].find(([name]) => name === group.split(":")[0]);
		return measured?.[1] ? accountReadingOf(measured[1], group) : (turn ?? null);
	};
	const atStart = (async (): Promise<PodaAccountReading | null> => {
		if (!askedSource || !readsQuota) return null;
		const known = knownBefore(askedSource.group);
		if (freshQuotaReading(known?.reading, Date.now()) || !freeToRead(askedSource.group)) return known;
		return (await readSpendQuota(askedSource.group, options.limits)) ?? known;
	})().catch(() => null);
	let freed = false;
	let pendingAccountEnd: (() => void) | null = null;
	run.free = () => {
		if (freed) return;
		freed = true;
		options.active?.delete(call);
		if (pendingAccountEnd) {
			const finish = pendingAccountEnd;
			pendingAccountEnd = null;
			finish();
		} else if (registeredAccount && activityToken) {
			unregisterAccountRun(activity, registeredAccount, activityToken);
			registeredAccount = null;
		}
		release();
	};
	const budgetTimer =
		params.maxSeconds !== undefined
			? setTimeout(() => requestStop(run, "budget"), params.maxSeconds * 1000)
			: null;
	budgetTimer?.unref?.();
	const headOf = (reply: PodaAgentReply): string => {
		const tokens = reply.account ? ` · ${formatTokenAccount(reply.account)}` : reply.tokens ? ` · ${reply.tokens.input ?? "?"} tokens in, ${reply.tokens.output ?? "?"} out` : "";
		return `${found.agent.slot} (${reply.harness || found.agent.harness} · ${reply.model || found.agent.model}) · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}${reply.runId ? ` · run ${reply.runId}` : ""}`;
	};
	let head = `${found.agent.slot} (${found.agent.harness} · ${found.agent.model})`;
	let partial = "";
	run.explain = (known, late) => {
		const left = late?.partial?.trim() || partial;
		if (run.stoppedByUser) return text(`${late ? headOf(late) : head}\n\n${USER_STOP}${writesNote(run)}\n\n${left ? `What it had written:\n${left}` : "It left no answer."}`);
		if (known === "finished") return late ? text(`${headOf(late)}\n\n${late.text}`, !late.ok) : text(`${head}\n\nIt ended by itself, but its answer could not be read.${partial ? `\n\nWhat it had written:\n${partial}` : ""}`, true);
		const why = run.stopping === "budget" ? `Budget limit reached (${params.maxSeconds}s): ` : "";
		const what = known === "unconfirmed" ? `its stop could not be confirmed. It may still be working and spending: \`stop\` ${run.id} tries again.` : run.stopping === "budget" ? "delegation cancelled." : "It was stopped before it finished.";
		return text(`${head}\n\n${why}${what}${writesNote(run)}\n\n${partial ? `What it had written:\n${partial}` : "It left no answer."}`, true);
	};
	try {
		const reply = await call.done;
		const workAfter = params.writes ? workSnapshot(options.workingDir) : null;
		const changed = workBefore && workAfter ? changedPaths(workBefore, workAfter) : undefined;
		const exclusive = !(writerAtStart || (options.writing?.count ?? 0) > 1 || overlapsWriting(options, startedMs, Date.now(), reply.runId));
		const ranSlot = reply.ranSlot ?? reply.slot ?? agent.slot;
		const actualAgent = params.agents.find((candidate) => candidate.slot.toLowerCase() === ranSlot.toLowerCase());
		const reportedHarness = reply.harness || actualAgent?.harness || agent.harness;
		const actualAccount = accountOfAgent({
			harness: reportedHarness,
			model: reply.model || actualAgent?.model || agent.model,
			account: actualAgent && actualAgent.harness === reportedHarness ? actualAgent.account ?? null : null,
		});
		let concurrent = false;
		const changedAgent = ranSlot.toLowerCase() !== agent.slot.toLowerCase() || (reply.harness || agent.harness).toLowerCase() !== agent.harness.toLowerCase();
		// An agent that ended by itself before the stop reached it gave its answer. A stop that nobody confirmed is never told as one.
		// One that failed as it started, and that idu-pi could not end, counts as such without anyone having asked for its stop.
		run.stoppedByUser = reply.stoppedBy === "user";
		const outcome: PodaStopOutcome | null = run.stoppedByUser ? "stopped" : run.stopping ? (reply.stop ?? (reply.ok ? "finished" : "unconfirmed")) : reply.stop === "unconfirmed" ? "unconfirmed" : null;
		run.outcome = outcome;
		const cut = outcome === "stopped" || outcome === "unconfirmed";
		if (activityToken && registeredAccount) {
			const endedMs = Date.now();
			if (actualAccount) {
				if (outcome === "unconfirmed") {
					// It may still go on: keep it active on the account that ran it until its end is confirmed.
					unregisterAccountRun(activity, registeredAccount, activityToken);
					registerAccountRun(activity, actualAccount, activityToken, ranSlot, startedMs);
					registeredAccount = actualAccount;
					concurrent = hasConcurrentAccountRun(activity, actualAccount, activityToken, startedMs, endedMs);
					pendingAccountEnd = () => {
						if (!registeredAccount) return;
						finishAccountRun(activity, registeredAccount, actualAccount, activityToken, ranSlot, startedMs, Date.now());
						registeredAccount = null;
					};
				} else {
					concurrent = finishAccountRun(activity, registeredAccount, actualAccount, activityToken, ranSlot, startedMs, endedMs);
					registeredAccount = null;
				}
			} else if (changedAgent) {
				unregisterAccountRun(activity, registeredAccount, activityToken);
				registeredAccount = null;
			}
		}
		const measuredAccount = actualAccount ?? (changedAgent ? null : account);
		const measuredBefore = measuredAccount
			? beforeByAccount.get(measuredAccount) ?? (measuredAccount === account ? beforeQuota : null)
			: null;
		// Who was paid is what idu-pi's record says that ran; without it, the agent of the list.
		const ranProfile = reply.profile ?? (changedAgent ? { harness: reportedHarness, model: actualAgent?.model ?? reply.model } : { harness: agent.harness, model: agent.model });
		const ranSource = spendSource(ranProfile);
		const worked = reply.ok || Boolean(reply.runId);
		const endedAt = Date.now();
		let afterRead: PodaAccountReading | null | undefined;
		if (ranSource && readsQuota && worked && freeToRead(ranSource.group)) {
			afterRead = (await within(readSpendQuota(ranSource.group, options.limits), QUOTA_LIST_TIMEOUT_MS)) ?? null;
			if (afterRead) readings.set(ranSource.group, afterRead);
		}
		if (measuredAccount && measuredBefore) {
			try {
				await measureDelegation({
					// Read once for both: the account is not asked again.
					...(afterRead !== undefined && ranSource?.group === measuredAccount ? { after: afterRead?.snapshot ?? null } : {}),
					slot: ranSlot,
					account: measuredAccount,
					harness: reply.harness || agent.harness,
					model: actualAgent?.model || agent.model,
					before: measuredBefore,
					...(options.limits ? { deps: options.limits } : {}),
					accountSpend,
					concurrent,
					startedAt: startedMs,
				});
			} catch {
				// A measurement that fails is not a measurement.
			}
		}
		const beforeRead = !ranSource || !readsQuota ? null : ranSource.group === askedSource?.group ? ((await within(atStart, 1_000)) ?? null) : knownBefore(ranSource.group);
		// A reading from before the end, such as the last one kept of an account that is never asked, says nothing of this run;
		// neither does one taken while the run may still be going.
		const afterReading: PodaQuotaReading | null = outcome !== "unconfirmed" && afterRead?.reading && Date.parse(afterRead.reading.at) >= endedAt ? afterRead.reading : null;
		const withOrchestrator = ranSource !== null && (options.orchestratorAccount ?? orchestratorAccountFromEnv()) === ranSource.group.split(":")[0];
		const billing = afterRead?.billing ?? beforeRead?.billing ?? null;
		const spending: Partial<PodaDelegationRecord> = {
			...(ranSource ? { source: billing ? { ...ranSource, billing } : ranSource } : {}),
			...(worked && (beforeRead?.reading || afterReading) ? { quota: { before: beforeRead?.reading ?? null, after: afterReading, ...(concurrent || withOrchestrator ? { concurrent: true as const } : {}) } } : {}),
		};
		// A port that does not say how the run ended says at least whether it answered, and whether there was a run.
		let ended = outcome === "stopped" ? "stopped" : outcome === "unconfirmed" ? "unknown" : (reply.outcome ?? (reply.ok ? "finished" : reply.runId ? "failed" : "not_started"));
		// An audit or explore that answered without calling any tool, when its CLI log reports tools, did not do its job.
		if (!cut && ended === "finished" && (roleOf(ranSlot) === "audit" || roleOf(ranSlot) === "explore") && reply.logPath && existsSync(reply.logPath)) {
			try {
				const tools = logToolUsage(readLogTail(reply.logPath));
				if (tools.reported && !tools.used) ended = "incomplete";
			} catch {
				// Without its log nothing is inferred from the absence of tool calls.
			}
		}
		// An audit that could not see the changes did not do its task, however well it ended.
		const verdict = !cut && reply.ok && roleOf(ranSlot) === "audit" ? auditVerdict(reply.text, ended === "finished", params.evidence?.coverage ?? null) : null;
		if (verdict === "blocked" && ended === "finished") ended = "incomplete";
		const stoppedBy = ended !== "stopped" ? undefined : run.stoppedByUser ? "user" : run.stopping ? STOPPED_BY[run.stopping] : undefined;
		// idu-pi could not start it: nothing worked, so the turn keeps its place and the note is still to be said.
		if (!reply.ok && !reply.runId && outcome !== "unconfirmed") params.unstarted();
		// Only what idu-pi said of this run: what it printed may be about another run working at the same time.
		const notes = cleanNotes(reply.own ?? []);
		// idu-pi gave the run to another agent: the orchestrator learns it here, and the record says who really worked.
		if (reply.ranSlot && reply.ranSlot !== found.agent.slot) labels.push("rerouted");
		head = headOf(reply);
		if (limitNote) head += `
PODA: ${limitNote}.`;
		for (const note of notes) head += `\nidu-pi: ${note}`;
		const learnedHere = learnFromPast({ options, agent, reply, startedMs, need, writerBusy: params.writerBusy, finished: ended === "finished", verdict, shown: params.evidence?.files ?? [] });
		if (params.evidence) head += `\nPODA: ${params.evidence.note}.`;
		if (verdict && VERDICT_NOTES[verdict]) head += `\nPODA: ${VERDICT_NOTES[verdict]}`;
		labels.push(...learnedHere.labels);
		for (const line of learnedHere.lines) head += `\nPODA: ${line}`;
		let preReadLog: string | null = null;
		const readLogOnce = (): string => {
			if (preReadLog !== null) return preReadLog;
			if (!reply.logPath || !armario) return (preReadLog = "");
			try {
				preReadLog = armario.readLog(reply.logPath);
			} catch {
				preReadLog = "";
			}
			return preReadLog;
		};
		const learned = armario ? learnFromRun({ armario, reply: { ...reply, preReadLog: readLogOnce() }, slot: found.agent.slot, harness: reply.harness || found.agent.harness, words, offer, choice, asked: canonicalAsked, history, tool, ...(params.shadow ? { shadow: params.shadow } : {}) }) : "";
		if (learned) head += `\n${learned}`;
		const auditLine = formatAuditLine(reply.logPath, readLogOnce());
		if (auditLine) head += `\n${auditLine}`;
		const warnings: string[] = [];
		if (changed && roleOf(ranSlot) !== "work") {
			const code = changed.filter(isCodeFile);
			if (code.length > 0) {
				const shown = code.slice(0, 5).join(", ") + (code.length > 5 ? ` (+${code.length - 5})` : "");
				warnings.push(`Aviso: ${ranSlot} no es work y cambió archivos de código: ${shown}`);
			}
		}
		const warningLog = reply.logPath && existsSync(reply.logPath) ? (() => {
			try {
				return readLogTail(reply.logPath);
			} catch {
				return "";
			}
		})() : "";
		warnings.push(...recursiveDeleteWarnings(warningLog, options.workingDir, reply.runId ?? undefined));
		const kills = processKillWarnings(warningLog);
		warnings.push(...kills.slice(0, 3), ...(kills.length > 3 ? [`Aviso: y ${kills.length - 3} comandos más de ese tipo; están en el registro.`] : []));
		if (params.writes && changed && workBefore && workAfter) {
			const removed = removalWarning({
				workingDir: options.workingDir,
				runSlot: ranSlot,
				changed,
				head: SNAPSHOT_HEADS.get(workBefore) ?? null,
				before: workBefore,
				after: workAfter,
				exclusive,
				isCode: isCodeFile,
			});
			if (removed) warnings.push(removed);
		}
		for (const warning of warnings) head += `\n${warning}`;
		// A run idu-pi could not start chose nothing.
		const shadowPick = ended === "not_started" || (!reply.ok && !reply.runId) ? null : shadow();
		record({
			labels,
			run: {
				runId: reply.runId ?? null,
				ranSlot: reply.ranSlot ?? (reply.slot || agent.slot),
				harness: reply.harness || agent.harness,
				model: reply.model,
				ok: !cut && reply.ok,
				outcome: ended,
				...(stoppedBy ? { stoppedBy } : {}),
				durationMs: reply.durationMs,
				tokens: reply.tokens,
				...(reply.account ? { accounting: reply.account } : {}),
				...(reply.unreported !== undefined ? { unreported: reply.unreported } : {}),
				...spending,
				delivered: reply.delivered ?? [],
				notes,
				wrote: params.writes,
				...(changed !== undefined ? { changed, ...dirtyOf(changed) } : {}),
				...(params.writes ? { exclusive } : {}),
				...learnedHere.fields,
				...(verdict ? { verdict } : {}),
				...(shadowPick ? { shadow: shadowPick } : {}),
			},
		});
		if (cut) {
			partial = reply.partial?.trim() ?? "";
			const explained = run.explain(outcome);
			const extra = warnings.map((line) => `\n${line}`).join("");
			return extra ? { ...explained, content: explained.content.map((part, index) => (index === 0 ? { ...part, text: `${part.text}${extra}` } : part)) } : explained;
		}
		return text(`${head}\n\n${reply.text}`, !reply.ok);
	} catch (err) {
		if (run.stopping) run.outcome ??= "unconfirmed";
		// It started and may have written before it failed: a correction of this turn must still see it among the writers.
		const shadowPick = shadow();
		const workAfter = params.writes ? workSnapshot(options.workingDir) : null;
		const changed = workBefore && workAfter ? changedPaths(workBefore, workAfter) : undefined;
		const exclusive = !(writerAtStart || (options.writing?.count ?? 0) > 1 || overlapsWriting(options, startedMs, Date.now()));
		record({
			labels,
			run: {
				ok: false,
				outcome: "unknown",
				...(askedSource ? { source: askedSource } : {}),
				wrote: params.writes,
				...(changed !== undefined ? { changed, ...dirtyOf(changed) } : {}),
				...(params.writes ? { exclusive } : {}),
				...(shadowPick ? { shadow: shadowPick } : {}),
			},
		});
		return text(err instanceof Error ? err.message : String(err), true);
	} finally {
		if (budgetTimer) clearTimeout(budgetTimer);
		// One that may still be working keeps its place, account included, until its end is confirmed.
		if (run.outcome !== "unconfirmed") run.free();
	}
}

/** Concise audit summary (real log path + last distinct tool calls) only when a real log file or activity exists. */
function formatAuditLine(logPath: string | undefined, logText: string): string {
	const hasRealLog = Boolean(logPath && existsSync(logPath));
	const actions = logText
		? [...new Set(runActivity(logText, 12).filter((line) => line.startsWith("→ ")).map((line) => line.slice(2)))].slice(-4)
		: [];
	if (!hasRealLog && actions.length === 0) return "";
	const parts: string[] = [];
	if (actions.length > 0) {
		const joined = actions.join(" · ");
		parts.push(`tools: ${joined.length > MAX_AUDIT_CHARS ? `${joined.slice(0, MAX_AUDIT_CHARS - 1)}…` : joined}`);
	}
	if (hasRealLog) parts.push(`log: ${logPath}`);
	return `audit: ${parts.join(" · ")}`;
}

/** The armario tool of one agent, or null when this port or store cannot give it. Never throws. */
function armarioTool(params: {
	readonly armario: ArmarioStore;
	readonly port: PodaAgentPort;
	readonly harness: string;
	readonly slot: string;
	readonly workingDir: string;
	readonly delivered: readonly string[];
	readonly words: readonly string[];
	readonly history: readonly ArmarioRecord[];
	readonly readOnly: boolean;
	readonly explicitSkills?: readonly string[];
	readonly suggestedServers?: readonly string[];
}): PodaArmarioTool | null {
	if (!params.port.brokerable || !params.armario.requestLog || !takesExtraMcps(params.harness)) return null;
	try {
		// What was handed over stays in the armario too: if another CLI takes the run without it, the agent can still ask.
		const servers = params.port.brokerable(params.harness);
		const skills = params.port.skills?.(params.workingDir) ?? [];
		const predicted = chooseSkills(predictSkills({ words: params.words, skills, harness: params.harness, history: params.history, slot: params.slot }));
		const suggested = [...new Set([...(params.explicitSkills ?? []), ...predicted])];
		return {
			harness: params.harness,
			servers,
			suggested,
			...(params.suggestedServers?.length ? { suggestedServers: [...params.suggestedServers] } : {}),
			logPath: params.armario.requestLog(),
			readOnly: params.readOnly,
		};
	} catch {
		return null;
	}
}

/** Reads which delivered servers the agent called and what it asked for, keeps the record and says it in one line. Never throws. */
function learnFromRun(params: {
	readonly armario: ArmarioStore;
	readonly reply: { readonly ok: boolean; readonly logPath?: string; readonly delivered?: readonly string[]; readonly preReadLog?: string };
	readonly slot: string;
	readonly harness: string;
	readonly words: readonly string[];
	readonly offer: readonly string[];
	readonly choice: { readonly predicted: readonly string[]; readonly delivered: readonly string[] };
	readonly asked: readonly string[];
	readonly history: readonly ArmarioRecord[];
	readonly tool: PodaArmarioTool | null;
	readonly shadow?: ArmarioShadow;
}): string {
	const { predicted } = params.choice;
	// Another CLI may have taken the run without some of them: only what the capsule got could be used. A port that does
	// not say what the capsule got leaves every one of them unknown.
	const confirmed = params.reply.delivered !== undefined;
	const brokeredMochila = new Set(readMochila().filter((item) => item.kind === "server").map((item) => item.name.toLowerCase()));
	const got = new Set((params.reply.delivered ?? params.choice.delivered).map((name) => name.toLowerCase()));
	// A mochila server never arrives in the capsule: it is offered in the armario and asked for by the agent there.
	const mochilaOffered = params.choice.delivered.filter((name) => brokeredMochila.has(name.toLowerCase()));
	const delivered = params.choice.delivered.filter((name) => !brokeredMochila.has(name.toLowerCase()) && got.has(name.toLowerCase()));
	let requests: readonly ArmarioRequest[] = [];
	if (params.tool && params.armario.takeRequests) {
		try {
			requests = params.armario.takeRequests(params.tool.logPath);
		} catch {
			requests = [];
		}
	}
	const deliveredLower = new Set(delivered.map((name) => name.toLowerCase()));
	const requested = [...new Set(requests.filter((request) => request.kind === "server" && !deliveredLower.has(request.name.toLowerCase())).map((request) => request.name))];
	const readSkills = [...new Set(requests.filter((request) => request.kind === "skill").map((request) => request.name))];
	const instructions = requests.some((request) => request.kind === "instructions");
	let log = params.reply.preReadLog ?? "";
	if (!log && delivered.length > 0 && params.reply.logPath) {
		try {
			log = params.armario.readLog(params.reply.logPath);
		} catch {
			log = "";
		}
	}
	const attributed = attributeUse({ delivered, harness: params.harness, observed: observeTools(log), history: params.history });
	// A server it was given and called through the armario was used too.
	const viaArmario = new Set(requests.filter((request) => request.kind === "server" && request.tool).map((request) => request.name.toLowerCase()));
	const used = delivered.filter((server) => attributed.used.includes(server) || viaArmario.has(server.toLowerCase()));
	const seen = { ...attributed, used, unknown: attributed.unknown.filter((server) => !used.includes(server)) };
	// A run that failed may have stopped before it needed anything, and one whose capsule is unconfirmed may not have got
	// them: only what it did call counts.
	const unknown = params.reply.ok && confirmed ? seen.unknown : delivered.filter((server) => !seen.used.includes(server));
	const lowerPredicted = new Set(predicted.map((name) => name.toLowerCase()));
	// Another CLI may have taken the run, one that cannot carry the armario: then it had no tool to ask with.
	const brokered = params.tool !== null && takesExtraMcps(params.harness);
	const suggestedSkills = brokered ? (params.tool?.suggested ?? []) : [];
	// The armario was ready, but the CLI that took the run cannot carry it: the agent worked with its own tools only.
	if (params.tool !== null && !brokered && requests.length === 0 && delivered.length === 0)
		return `armario: not available on ${params.harness}, which takes no MCP servers; the agent had only its own tools`;
	const shadow = params.shadow;
	const shadowSomething = (shadow?.delivered.length ?? 0) > 0 || (shadow?.skills.length ?? 0) > 0;
	// A run that got nothing, asked nothing and was suggested nothing teaches nothing, unless the shadow predictor would
	// have handed something over: that comparison is kept, without changing a word of what the orchestrator sees.
	const quiet = delivered.length === 0 && mochilaOffered.length === 0 && requests.length === 0 && suggestedSkills.length === 0;
	if (quiet && !shadowSomething) return brokered ? "armario: nothing handed over or asked for" : "";
	try {
		params.armario.record({
			at: new Date().toISOString(),
			slot: params.slot,
			harness: params.harness,
			words: params.words,
			offered: [...new Set([...params.offer, ...mochilaOffered])],
			predicted,
			asked: params.asked.filter((name) => !lowerPredicted.has(name.toLowerCase())),
			delivered,
			used: seen.used,
			unknown,
			tools: seen.tools,
			ok: params.reply.ok,
			...(brokered ? { brokered: true, requested, suggestedSkills, readSkills } : {}),
			...(shadow ? { shadow } : {}),
		});
	} catch {
		// Not learning from one run is better than losing its answer.
	}
	if (quiet) return brokered ? "armario: nothing handed over or asked for" : "";
	const dropped = params.choice.delivered.filter((name) => {
		const lower = name.toLowerCase();
		if (brokeredMochila.has(lower) || deliveredLower.has(lower)) return false;
		return true;
	});
	const line = armarioLine({ delivered, used: seen.used, unknown, requested, readSkills, instructions });
	return dropped.length ? `${line}; not available on ${params.harness}: ${dropped.join(", ")}` : line;
}

interface Request {
	readonly id?: string | number | null;
	readonly method?: unknown;
	readonly params?: Record<string, unknown>;
}

/** This conversation as the user sees it, from what PODA put in the environment of the orchestrator. */
export function podaConversationName(env: NodeJS.ProcessEnv): string {
	const cli = env.PODA_ORCH_CLI || "the orchestrator";
	const session = env.PODA_ORCH_SESSION ? `session ${env.PODA_ORCH_SESSION}` : "a new session (its id exists after this answer; the user sees it with /uso)";
	return `${cli}, ${session}; PODA screen ${env.PODA_TERMINAL_ID ?? "unknown"}, turn ${env.PODA_TURN_ID ?? "unknown"}`;
}

/** The loop of the server: one JSON object a line, in and out. Resolves when the input is over and its agents were stopped, or its limit passed. */
export function runDelegateServer(io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly options: DelegateToolOptions }): Promise<void> {
	const options: DelegateToolOptions = { ...io.options, active: new Set<PodaAgentCall>(), runs: new Map(), started: { count: 0 }, recalled: { at: null, needs: new Map<string, number>() }, busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 }, testing: io.options.testing ?? { count: 0 }, accountSpend: io.options.accountSpend ?? new Map<string, number>(), needPredictions: io.options.needPredictions ?? new Map(), predictionHits: io.options.predictionHits ?? new Set(), armarioTurn: io.options.armarioTurn ?? {} };
	const send = (message: object, left?: (err?: Error | null) => void): void => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, left);
	// The orchestrator may be gone while an agent is still being stopped: an answer that nobody reads must not end the server.
	io.output.on("error", () => {});
	const pending = new Set<Promise<void>>();
	/** Calls not answered yet, by the id of their request, so that the orchestrator can cancel one. */
	const calls = new Map<string | number, AbortController>();
	const handle = async (request: Request): Promise<void> => {
		const reply = (result: unknown): void => (request.id !== undefined ? send({ id: request.id, result }) : undefined);
		switch (request.method) {
			case "initialize":
				return reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "idu-pi", version: "poda-terminal" } });
			case "ping":
				return reply({});
			case "tools/list":
				return reply({ tools: [podaDoTool({ workingDir: options.workingDir })] });
			case "tools/call": {
				const name = request.params?.name;
				if (name !== PODA_DO_TOOL.name) return reply(text(`Unknown tool: ${String(name)}`, true));
				const cancel = new AbortController();
				const id = request.id ?? null;
				if (id !== null) calls.set(id, cancel);
				let awaitingWrite = false;
				try {
					// Whatever goes wrong, a request that waits gets an answer: without one the orchestrator would wait for ever.
					const { result, carried } = await answerDelegateCall(request.params?.arguments, options, { signal: cancel.signal });
					// A request that was cancelled gets no answer.
					if (cancel.signal.aborted || request.id === undefined) {
						carried?.release();
						return;
					}
					// That the pipe took it says nothing of who reads it: the screen waits for the receipt.
					awaitingWrite = true;
					try {
						send({ id: request.id, result }, (err) => {
							try {
								if (err) {
									carried?.release();
									return;
								}
								// The answer counts as given only after the response was sent and the request was not cancelled.
								if (!cancel.signal.aborted) markAnswerDelivered(result);
							} finally {
								if (id !== null && calls.get(id) === cancel) calls.delete(id);
							}
						});
					} catch (err) {
						awaitingWrite = false;
						carried?.release();
						throw err;
					}
				} finally {
					// A response already handed to the pipe stays registered until its write callback runs.
					if (!awaitingWrite && id !== null && calls.get(id) === cancel) calls.delete(id);
				}
			}
			case "notifications/cancelled":
				return calls.get(request.params?.requestId as string | number)?.abort();
			default:
				if (typeof request.method === "string" && request.method.startsWith("notifications/")) return;
				if (request.id !== undefined) send({ id: request.id, error: { code: -32601, message: `Method not found: ${String(request.method)}` } });
		}
	};
	return new Promise((finish) => {
		// A line is long when it is long, wherever the chunks end.
		const lines = new PodaLineBuffer(MAX_INPUT_CHARS);
		io.input.setEncoding?.("utf8");
		io.input.on("data", (chunk: string | Buffer) => {
			const { lines: complete, overflow } = lines.push(chunk.toString());
			for (const raw of complete) {
				const line = raw.trim();
				if (!line) continue;
				let request: Request | null = null;
				try {
					request = JSON.parse(line) as Request | null;
				} catch {
					send({ id: null, error: { code: -32700, message: "Parse error" } });
				}
				if (!request || typeof request !== "object" || Array.isArray(request)) continue;
				// Several delegations may run at once: a long one does not hold the others.
				const running: Promise<void> = handle(request).catch(() => undefined).finally(() => pending.delete(running));
				pending.add(running);
			}
			if (overflow) send({ id: null, error: { code: -32600, message: "Request too large" } });
		});
		let leaving = false;
		const leave = (): void => {
			if (leaving) return;
			leaving = true;
			// Calls in flight are cancelled first; what it started does not keep spending, and nothing more starts.
			for (const call of calls.values()) call.abort();
			calls.clear();
			const all = stopAllRuns(options).then(() => Promise.all(pending));
			void within(all, (options.waits?.closeMs ?? CLOSE_MS) + CLOSE_PAUSE_MS).then(() => finish(), () => finish());
		};
		// A pipe that breaks closes without ending.
		for (const over of ["end", "close", "error"]) io.input.on(over, leave);
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	if (process.env.IDU_WORKER === "true") {
		console.error("PODA no abre idu_do dentro de un trabajador de idu-pi (regla de un solo orquestador).");
		process.exit(2);
	}
	// Before anything starts: the agents get the user's environment, not the clean orchestrator's.
	restoreParentEnv();
	const inbox = takeUserInbox();
	// Read once and removed from the environment so that no agent started from here inherits them.
	const nativeMessages = process.env.PODA_DO_NATIVE_MSGS === "1";
	const sources = sourcesFromEnv(process.env);
	const manos = process.env.PODA_DO_MANOS === "1";
	delete process.env.PODA_DO_NATIVE_MSGS;
	delete process.env.PODA_DO_SOURCES;
	delete process.env.PODA_DO_MANOS;
	// PODA can end without closing anything, and the CLI may then go on with its turn: nobody would see what the agents do.
	whenOwnerEnds(process.env, () => process.stdin.destroy());
	const workingDir = process.env.PODA_DO_CWD || process.cwd();
	const parent = `poda-terminal:${process.env.PODA_TERMINAL_ID ?? "unknown"}:${process.env.PODA_TURN_ID ?? "unknown"}`;
	void runDelegateServer({
		input: process.stdin,
		output: process.stdout,
		options: {
			port: idupiAgentPort(),
			workingDir,
			clean: process.env.PODA_DO_CLEAN !== "0",
			parent,
			floor: process.env.PODA_DO_FLOOR === "critico" ? "critico" : "normal",
			conversation: podaConversationName(process.env),
			waits: { waitMs: waitMsOf(process.env.PODA_ORCH_CLI) },
			memory: { recent: () => filePodaProjectMemory(workingDir).recent?.() ?? [], current: { cli: process.env.PODA_ORCH_CLI, id: process.env.PODA_ORCH_SESSION } },
			ledger: pricedLedger(filePodaDelegationLedger()),
			namedSlots: namedSlotsFromEnv(process.env),
			sources,
			manos,
			...(inbox ? { inbox } : {}),
			...(nativeMessages ? { nativeMessages } : {}),
		},
	}).then(() => process.exit(0));
}
