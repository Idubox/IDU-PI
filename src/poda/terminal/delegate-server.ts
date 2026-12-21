/**
 * PODA terminal — the one tool of the orchestrator: `idu_do`.
 *
 * A small MCP server over standard input and output. The orchestrator says what it needs and who should do it; this runs that agent of the
 * idu-pi fleet, waits for it, and gives back only its answer and what it cost. Nothing else of idu-pi is exposed.
 */
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, rmSync, statSync, type Dirent } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getIduHome } from "../../config-defaults.js";
import { safeGitEnv } from "../../git-safe.js";
import { takesExtraMcps } from "../../worker-capsule.js";
import { filePodaProjectMemory } from "./project-memory.js";
import { asksAboutConversations, recallText, wantsRecall, type PodaRememberedSession } from "./recall.js";
import { cleanNotes, filePodaDelegationLedger, needHash, needKey, wordHashes, type PodaDelegationLabel, type PodaDelegationLedger, type PodaDelegationRecord, type PodaShadowChoice } from "./delegations.js";
import { agentStandings, auditedRun, bestByRole, countDefects, overconsumption, couldBeEven, roleOf, shadowChoice, shortTokens, spentBy, standingNote, usualSpend, type PodaAgentStanding } from "./learning.js";
import { PodaLineBuffer } from "./process-kill.js";
import { idupiAgentPort, type PodaAgentCall, type PodaAgentInfo, type PodaAgentPort, type PodaArmarioTool, resolvePodaAgent } from "./agents.js";
import { armarioLine, attributeUse, chooseArmario, chooseSkills, needWords, observeTools, predictArmario, predictSkills, readArmario, recordArmario, type ArmarioRecord } from "./armario.js";
import { readArmarioRequests, type ArmarioRequest } from "./armario-broker.js";
import { runActivity } from "./activity.js";
import { restoreParentEnv } from "./parent-env.js";

export const PODA_DO_TOOL = Object.freeze({
	name: "idu_do",
	description:
		"`look`: PODA shows a file or folder of the project at once, no agent. `need` with `agent`: an agent of the fleet does the whole task (it sees nothing else) and answers. `agent`: a slot (work-1), a role (work, audit, explore, design, arch, consult) or a CLI. With neither: the project and the agents. A clean agent can ask PODA's armario for servers, skills and instructions.",
	inputSchema: {
		type: "object",
		properties: {
			look: { type: "string", description: "A file or folder of the project, relative to it ('.' is the project): shown at once, no agent." },
			need: { type: "string", description: "What the agent has to do, complete." },
			agent: { type: "string", description: "Slot, role or CLI." },
			files: { type: "array", items: { type: "string" }, description: "Files the agent should read." },
			resources: { type: "array", items: { type: "string" }, description: "MCP servers the agent needs that it was not given." },
			skills: { type: "array", items: { type: "string" }, description: "Skills from PODA's armario to pass to the agent." },
			context: { type: "string", description: "Optional short handoff context (repo state, prior decisions, constraints) sent separately from `need`." },
			maxSeconds: { type: "number", description: "Optional time budget in seconds; cancels the delegation if exceeded." },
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
/** An answer is cut here: the rest would only fill the context of the orchestrator. */
const MAX_REPLY_CHARS = 60_000;
const MAX_INPUT_CHARS = 2_000_000;
const MAX_RESOURCES = 8;
const MAX_SKILLS = 8;
const MIN_BUDGET_SECONDS = 5;
const MAX_AUDIT_CHARS = 220;
/** A run log is read up to here, from its end, to find the tools the agent called. */
const MAX_LOG_BYTES = 20_000_000;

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

const NO_LEDGER: PodaDelegationLedger = { record: () => {} };

const defaultArmarioStore: ArmarioStore = {
	history: () => readArmario(),
	record: (record) => recordArmario(record),
	readLog: readLogTail,
	requestLog: () => join(getIduHome(), "poda", "requests", `${Date.now()}-${randomUUID()}.jsonl`),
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
	/** Set when the orchestrator is gone: nothing more is started. */
	readonly closed?: { value: boolean };
	/** Runs at work now whose profile, as idu-pi resolved it, can write. */
	readonly writing?: { count: number };
	/** Where every delegation is recorded. Without it, nothing is: PODA's own server and extension pass its file. */
	readonly ledger?: PodaDelegationLedger;
	/** The random source of the shadow choice. Tests pass their own. */
	readonly random?: () => number;
}

interface AnsweredRequest {
	readonly slot: string;
	readonly result: Promise<DelegateToolResult>;
	/** False while the agent works. */
	done: boolean;
	ok: boolean;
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
}

/** The recent record, or nothing. Never throws. */
function pastOf(options: DelegateToolOptions): readonly PodaDelegationRecord[] {
	try {
		return options.ledger?.history?.() ?? [];
	} catch {
		return [];
	}
}

/** What the fleet can take now, as PODA knows it. Never throws and never waits long. */
async function statusOf(options: DelegateToolOptions): Promise<TableStatus> {
	let problems: ReadonlyMap<string, { readonly reason: string; readonly blocks: boolean }> = new Map();
	try {
		problems = (await options.port.availability?.(options.workingDir)) ?? new Map();
	} catch {
		// Unknown: the listing says nothing about quota.
	}
	const past = pastOf(options);
	return {
		problems,
		...(options.busy ? { busy: options.busy } : {}),
		left: Math.max(0, MAX_PER_TURN - (options.started?.count ?? 0)),
		...(past.length ? { standings: agentStandings(past, Date.now()) } : {}),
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
		"A role alone (work, audit, explore, design, arch, consult) picks its first slot that is available.",
		...(best.length ? ["Learned from earlier delegations (yours to weigh, nothing is changed by it):", ...best] : []),
		...(port ? armarioTable(agents, port) : []),
	].join("\n");
}

/** A file the agent may be told to read: inside the folder of the project, links followed. */
export function containedPath(workingDir: string, file: string): string | null {
	if (file.length > MAX_PATH_CHARS || /[\x00-\x1f\x7f]/.test(file)) return null;
	const base = resolve(workingDir);
	const target = resolve(base, file);
	const inside = (root: string, path: string): boolean => {
		const from = relative(root, path);
		return from === "" || (!from.startsWith("..") && !isAbsolute(from));
	};
	if (!inside(base, target)) return null;
	// A folder that is not there has no links to follow: the lexical check was all there is.
	if (!existsSync(base)) return target;
	try {
		// The part that exists decides: a file that is not there yet, under a link that leaves the project, is outside it.
		let existing = target;
		while (!existsSync(existing)) {
			const parent = dirname(existing);
			if (parent === existing) return null;
			existing = parent;
		}
		if (!inside(realpathSync(base), realpathSync(existing))) return null;
	} catch {
		return null;
	}
	return target;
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
/** What the listing names of the project's top folder. */
const SNAPSHOT_MAX_ENTRIES = 30;
const GIT_TIMEOUT_MS = 3_000;

/**
 * `look`: a file or folder of the project, read by PODA itself. No agent starts and nothing is spent, so a small check costs
 * what reading it costs. Never throws.
 */
export function lookAt(workingDir: string, path: string): DelegateToolResult {
	const target = containedPath(workingDir, path);
	if (!target) return text(`${path} is not inside the project.`, true);
	try {
		if (!existsSync(target)) return text(`${path} does not exist in the project.`, true);
		const stat = statSync(target);
		if (stat.isDirectory()) {
			const found = sortedEntries(target);
			if (found.entries.length === 0) return text(`${path}: empty folder.`);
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
			return text([`${path}: ${countOf(found)} entries`, ...shown, ...(rest > 0 || found.more ? [`[${found.more ? "at least " : ""}${rest} more]`] : [])].join("\n"));
		}
		// A pipe or a device would block the read, and is not something to show. Opened without blocking, and checked again
		// once open: what is there now may not be what was looked at.
		if (!stat.isFile()) return text(`${path} is not a regular file: not shown.`, true);
		const fd = openSync(target, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
		let body: Buffer;
		let size: number;
		try {
			const opened = fstatSync(fd);
			if (!opened.isFile()) return text(`${path} is not a regular file: not shown.`, true);
			size = opened.size;
			body = Buffer.alloc(Math.min(size, MAX_REPLY_CHARS));
			body = body.subarray(0, readSync(fd, body, 0, body.length, 0));
		} finally {
			closeSync(fd);
		}
		if (body.subarray(0, 8_000).includes(0)) return text(`${path} · ${size} B · binary, not shown.`);
		return text(`${path} · ${size} B${size > body.length ? ` (the first ${body.length} B)` : ""}\n\n${body.toString("utf8")}`);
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

/** Runs one call of the tool. Never throws. */
export async function callDelegateTool(args: unknown, options: DelegateToolOptions): Promise<DelegateToolResult> {
	const input = typeof args === "object" && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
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
		return lookAt(options.workingDir, input.look.trim());
	}
	if (!agentRef) {
		const recall = need ? recallFor(need, options) : null;
		if (recall && options.recalled) options.recalled.at ??= Date.now();
		const status = await statusOf(options);
		return text(
			[`Project: ${options.workingDir}`, ...projectSnapshot(options.workingDir), ...(options.conversation ? [`This conversation: ${options.conversation}`] : []), ...(recall ? ["", recall] : []), "", agentTable(agents, options.clean ? options.port : undefined, status)].join("\n"),
		);
	}
	const ledger = options.ledger ?? NO_LEDGER;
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
	const chosen = resolvePodaAgent(agentRef, agents);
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
	const found = resolvePodaAgent(agentRef, agents);
	if ("error" in found) return text(`${found.error}\n\n${agentTable(agents)}`, true);
	// The profile that counts is the one that will really run: idu-pi may send this task to another fleet, where the same slot can write.
	let canWrite = found.agent.canWrite;
	const floorFleet = options.floor === "critico" ? "critico" : undefined;
	const final = options.port.resolveProfile?.({ slot: found.agent.slot, task: need, files: inside as string[], ...(floorFleet ? { fleet: floorFleet } : {}), workingDir: options.workingDir });
	if (final) {
		if ("error" in final) return text(final.error, true);
		canWrite = final.canWrite;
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
	// The armario tool: what was not handed over, the agent can still ask for while it works.
	const tool = armario ? armarioTool({ armario, port: options.port, harness: found.agent.harness, slot: found.agent.slot, workingDir: options.workingDir, delivered: choice.delivered, words, history, readOnly: !canWrite, explicitSkills: canonicalSkills }) : null;

	// The same request to an agent that reads, sent this turn: its answer, without starting another. Copies sent together all
	// wait for the one that runs and get its answer; when none did, the first copy sent after the answer gets it too. The copy
	// after that was sent on purpose, and goes.
	const key = [needKey(need), ...[...(inside as string[])].sort(), "", ...[...canonicalAsked, ...canonicalSkills].map((name) => name.toLowerCase()).sort()].join("\u0000");
	const earlier = canWrite ? undefined : options.answered?.get(key);
	if (earlier && (!earlier.done || (earlier.ok && !earlier.servedAgain))) {
		const previous = await earlier.result;
		earlier.servedAgain = true;
		ledger.record({ ...base(found.agent.slot, ["repeat"]), kind: "held" });
		const said = previous.content[0]?.text ?? "";
		return text(`Already asked in this turn: ${earlier.slot} answered it, and no agent was started for this copy. To run it again anyway, send the same request once more.\n\n${said}`, previous.isError === true);
	}
	if (options.closed?.value) return text("The orchestrator is gone: nothing was started.", true);

	const started = options.started ?? { count: 0 };
	if ((options.active?.size ?? 0) >= MAX_AT_ONCE) return text(`Too many delegations at once (${MAX_AT_ONCE}). Wait for one to finish.`, true);
	if (started.count >= MAX_PER_TURN) return text(`This turn already started ${MAX_PER_TURN} delegations. Answer with what you have.`, true);
	started.count += 1;
	const run = runAgent({
		options,
		found: found.agent,
		need: handoffContext ? `[Context]\n${handoffContext}\n\n[Task]\n${need}` : need,
		inside: inside as string[],
		choice,
		tool,
		armario,
		words,
		offer,
		asked: canonicalAsked,
		history,
		writes: canWrite,
		agents,
		...(maxSeconds !== undefined ? { maxSeconds } : {}),
		// Only a request for a role leaves PODA a choice: one that names an agent or a CLI is the orchestrator's.
		byRole: !agents.some((agent) => agent.slot.toLowerCase() === agentRef.toLowerCase()) && agents.some((agent) => agent.slot.toLowerCase().startsWith(`${agentRef.toLowerCase()}-`)),
		// An audit sent while work is still being written cannot say which work it reviewed.
		writerBusy: (options.writing?.count ?? 0) > 0 || [...(options.busy?.keys() ?? [])].some((slot) => agents.find((agent) => agent.slot === slot)?.canWrite === true),
		record: (fields) => ledger.record({ ...base(found.agent.slot, fields.labels), ...fields.run, kind: "run" }),
		// A run that could not start gives back its place in the turn.
		unstarted: () => {
			started.count = Math.max(0, started.count - 1);
		},
	});
	if (!canWrite && options.answered) {
		const entry: AnsweredRequest = { slot: found.agent.slot, result: run, done: false, ok: false, servedAgain: false };
		options.answered.set(key, entry);
		void run.then((result) => {
			entry.done = true;
			entry.ok = result.isError !== true;
		});
	}
	return run;
}

/**
 * What one finished run teaches against the record: whether it spent far more than its kind usually does, and, for an audit,
 * how many problems it found in the last work done in this screen. Said to the orchestrator and kept. Never throws.
 */
function learnFromPast(params: {
	readonly options: DelegateToolOptions;
	readonly agent: PodaAgentInfo;
	readonly reply: { readonly ok: boolean; readonly text: string; readonly harness: string; readonly slot: string; readonly ranSlot?: string; readonly tokens: PodaDelegationRecord["tokens"] };
	readonly startedMs: number;
	/** What the audit was asked: it may name the work it reviews. Used here only, never kept. */
	readonly need: string;
	readonly writerBusy: boolean;
}): { labels: PodaDelegationLabel[]; lines: string[]; fields: Partial<PodaDelegationRecord> } {
	const labels: PodaDelegationLabel[] = [];
	const lines: string[] = [];
	const fields: { audited?: string; defects?: number } = {};
	try {
		const past = pastOf(params.options);
		if (past.length === 0) return { labels, lines, fields };
		const { reply } = params;
		const ranSlot = reply.ranSlot ?? (reply.slot || params.agent.slot);
		const harness = reply.harness || params.agent.harness;
		const role = roleOf(ranSlot);
		const usual = usualSpend(past, role, harness);
		const ratio = reply.ok ? overconsumption(spentBy(reply), usual) : null;
		if (ratio !== null && usual !== null) {
			labels.push("overconsumed");
			lines.push(`this run spent ${ratio.toFixed(1)}× what ${role} runs on ${harness} usually spend (${shortTokens(usual)} tokens). It counts against ${ranSlot}; a narrower request or files to read would cost less.`);
		}
		if (reply.ok && role === "audit" && !params.writerBusy) {
			const work = auditedRun(past, params.options.parent, params.startedMs, params.need);
			if (work?.runId) {
				const defects = countDefects(reply.text);
				fields.audited = work.runId;
				fields.defects = defects;
				if (defects > 0) {
					labels.push("defects");
					lines.push(`${defects} problem${defects === 1 ? "" : "s"} reported in the work of ${work.ranSlot ?? work.slot} (run ${work.runId}); counted against it.`);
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
	/** Whether the profile that runs can write: what idu-pi resolved, not only what the slot says. */
	readonly writes: boolean;
	readonly writerBusy: boolean;
	readonly agents: readonly PodaAgentInfo[];
	readonly byRole: boolean;
	readonly maxSeconds?: number;
	readonly record: (fields: { readonly labels: PodaDelegationLabel[]; readonly run: Partial<PodaDelegationRecord> }) => void;
	readonly unstarted: () => void;
}): Promise<DelegateToolResult> {
	const { options, found: agent, need, choice, tool, armario, words, offer, history } = params;
	const found = { agent };
	const inside = params.inside;
	const canonicalAsked = params.asked;
	const labels: PodaDelegationLabel[] = [];
	const startedMs = Date.now();
	// As idu-pi resolved it: where the run may write and the slot's own profile may not, no agent of the list is like it.
	const shadow = shadowStart({ options, agents: params.agents, agent: { slot: agent.slot, canWrite: params.writes }, byRole: params.byRole });
	const busy = options.busy;
	busy?.set(agent.slot, (busy.get(agent.slot) ?? 0) + 1);
	if (params.writes && options.writing) options.writing.count += 1;
	const release = (): void => {
		if (params.writes && options.writing) options.writing.count = Math.max(0, options.writing.count - 1);
		const left = (busy?.get(agent.slot) ?? 1) - 1;
		if (left > 0) busy?.set(agent.slot, left);
		else busy?.delete(agent.slot);
	};

	let call: PodaAgentCall;
	try {
		call = options.port.send({
		slot: found.agent.slot,
		text: need,
		sessionId: null,
		clean: options.clean,
		workingDir: options.workingDir,
		contextFiles: inside as string[],
		...(choice.delivered.length ? { resources: choice.delivered } : {}),
		...(tool ? { armario: tool } : {}),
		onProgress: () => {},
		...(options.parent ? { parent: options.parent } : {}),
		...(options.floor === "critico" ? { fleet: "critico" } : {}),
		});
	} catch (err) {
		release();
		params.unstarted();
		params.record({ labels, run: { ok: false } });
		return text(err instanceof Error ? err.message : String(err), true);
	}
	options.active?.add(call);
	let timedOutByBudget = false;
	const budgetTimer =
		params.maxSeconds !== undefined
			? setTimeout(() => {
					timedOutByBudget = true;
					call.cancel();
				}, params.maxSeconds * 1000)
			: null;
	budgetTimer?.unref?.();
	try {
		const reply = await call.done;
		// idu-pi could not start it: nothing worked, so the turn keeps its place and the note is still to be said.
		if (!reply.ok && !reply.runId) params.unstarted();
		const tokens = reply.tokens ? ` · ${reply.tokens.input ?? "?"} tokens in, ${reply.tokens.output ?? "?"} out` : "";
		// Only what idu-pi said of this run: what it printed may be about another run working at the same time.
		const notes = cleanNotes(reply.own ?? []);
		// idu-pi gave the run to another agent: the orchestrator learns it here, and the record says who really worked.
		if (reply.ranSlot && reply.ranSlot !== found.agent.slot) labels.push("rerouted");
		let head = `${found.agent.slot} (${reply.harness || found.agent.harness} · ${reply.model || found.agent.model}) · ${Math.max(1, Math.round(reply.durationMs / 1000))} s${tokens}${reply.runId ? ` · run ${reply.runId}` : ""}`;
		for (const note of notes) head += `\nidu-pi: ${note}`;
		const learnedHere = learnFromPast({ options, agent, reply, startedMs, need, writerBusy: params.writerBusy });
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
		const learned = armario ? learnFromRun({ armario, reply: { ...reply, preReadLog: readLogOnce() }, slot: found.agent.slot, harness: reply.harness || found.agent.harness, words, offer, choice, asked: canonicalAsked, history, tool }) : "";
		if (learned) head += `\n${learned}`;
		const auditLine = formatAuditLine(reply.logPath, readLogOnce());
		if (auditLine) head += `\n${auditLine}`;
		// A run idu-pi could not start chose nothing.
		const shadowPick = !reply.ok && !reply.runId ? null : shadow();
		params.record({
			labels,
			run: {
				runId: reply.runId ?? null,
				ranSlot: reply.ranSlot ?? (reply.slot || agent.slot),
				harness: reply.harness || agent.harness,
				model: reply.model,
				ok: !timedOutByBudget && reply.ok,
				durationMs: reply.durationMs,
				tokens: reply.tokens,
				delivered: reply.delivered ?? [],
				notes,
				wrote: params.writes,
				...learnedHere.fields,
				...(shadowPick ? { shadow: shadowPick } : {}),
			},
		});
		if (timedOutByBudget) {
			return text(`${head}\n\nBudget limit reached (${params.maxSeconds}s): delegation cancelled.`, true);
		}
		return text(`${head}\n\n${reply.text}`, !reply.ok);
	} catch (err) {
		// It started and may have written before it failed: a correction of this turn must still see it among the writers.
		const shadowPick = shadow();
		params.record({ labels, run: { ok: false, wrote: params.writes, ...(shadowPick ? { shadow: shadowPick } : {}) } });
		return text(err instanceof Error ? err.message : String(err), true);
	} finally {
		if (budgetTimer) clearTimeout(budgetTimer);
		options.active?.delete(call);
		release();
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
}): PodaArmarioTool | null {
	if (!params.port.brokerable || !params.armario.requestLog || !takesExtraMcps(params.harness)) return null;
	try {
		// What was handed over stays in the armario too: if another CLI takes the run without it, the agent can still ask.
		const servers = params.port.brokerable(params.harness);
		const skills = params.port.skills?.(params.workingDir) ?? [];
		const predicted = chooseSkills(predictSkills({ words: params.words, skills, harness: params.harness, history: params.history, slot: params.slot }));
		const suggested = [...new Set([...(params.explicitSkills ?? []), ...predicted])];
		return { harness: params.harness, servers, suggested, logPath: params.armario.requestLog(), readOnly: params.readOnly };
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
}): string {
	const { predicted } = params.choice;
	// Another CLI may have taken the run without some of them: only what the capsule got could be used. A port that does
	// not say what the capsule got leaves every one of them unknown.
	const confirmed = params.reply.delivered !== undefined;
	const got = new Set((params.reply.delivered ?? params.choice.delivered).map((name) => name.toLowerCase()));
	const delivered = params.choice.delivered.filter((name) => got.has(name.toLowerCase()));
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
	// A run that got nothing, asked nothing and was suggested nothing teaches nothing.
	if (delivered.length === 0 && requests.length === 0 && suggestedSkills.length === 0) return brokered ? "armario: nothing handed over or asked for" : "";
	try {
		params.armario.record({
			at: new Date().toISOString(),
			slot: params.slot,
			harness: params.harness,
			words: params.words,
			offered: params.offer,
			predicted,
			asked: params.asked.filter((name) => !lowerPredicted.has(name.toLowerCase())),
			delivered,
			used: seen.used,
			unknown,
			tools: seen.tools,
			ok: params.reply.ok,
			...(brokered ? { brokered: true, requested, suggestedSkills, readSkills } : {}),
		});
	} catch {
		// Not learning from one run is better than losing its answer.
	}
	const dropped = params.choice.delivered.filter((name) => !deliveredLower.has(name.toLowerCase()));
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

/** The loop of the server: one JSON object a line, in and out. Resolves when the input ends. */
export function runDelegateServer(io: { readonly input: NodeJS.ReadableStream; readonly output: NodeJS.WritableStream; readonly options: DelegateToolOptions }): Promise<void> {
	const active = new Set<PodaAgentCall>();
	const options: DelegateToolOptions = { ...io.options, active, started: { count: 0 }, recalled: { at: null, needs: new Map<string, number>() }, busy: new Map(), answered: new Map(), closed: { value: false }, writing: { count: 0 } };
	const send = (message: object): void => void io.output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	const pending = new Set<Promise<void>>();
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
				return reply(await callDelegateTool(request.params?.arguments, options));
			}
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
		io.input.on("end", () => {
			// The orchestrator is gone: what it started does not keep spending, and nothing more starts.
			if (options.closed) options.closed.value = true;
			for (const call of active) call.cancel();
			void Promise.all(pending).then(() => finish());
		});
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	// Before anything starts: the agents get the user's environment, not the clean orchestrator's.
	restoreParentEnv();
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
			memory: { recent: () => filePodaProjectMemory(workingDir).recent?.() ?? [], current: { cli: process.env.PODA_ORCH_CLI, id: process.env.PODA_ORCH_SESSION } },
			ledger: filePodaDelegationLedger(),
		},
	}).then(() => process.exit(0));
}
