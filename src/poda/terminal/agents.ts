/**
 * PODA terminal — the agents it can talk to.
 *
 * PODA does not run a model itself. A message goes to one agent of the fleet
 * through idu-pi, which here is only a tool: it picks the account, checks the
 * data tier and starts the CLI. The text is sent exactly as it was typed.
 */
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadIduConfig } from "../../config.js";
import { inferProfileRole, listFleets, resolveEffectiveFleet, ROLE_SLOT_DEFAULTS } from "../../fleets.js";
import { CrossCliProcessManager, isSafeLogPath, RunStartCancelledError } from "../../process-manager.js";
import { redactSecretsInText } from "../../security-scan.js";
import { extractCleanSummary } from "../../summary.js";
import { extractUsage } from "../../usage.js";
import { routeFleetByTier } from "../../tier-routing.js";
import { accountQuota, pauseProblem, quotaSource, slotProblem } from "../../slot-availability.js";
import { resolveDelegationSlot } from "../../fleets.js";
import { listWorkerMcpOffer, resolveWorkerMcpLaunch, takesExtraMcps } from "../../worker-capsule.js";
import { MEMORIA_PI_TOOLS, MEMORIA_SERVER, memoriaAvailable, memoriaLaunch, withMemoria } from "../memory/memoria-launch.js";
import { logToolUsage, runActivity } from "./activity.js";
import { readBounded } from "./info.js";
import { endRun, STOP_CONFIRM_MS, stopMemory, within, type PodaStopOutcome } from "./run-stop.js";
import { spentAny, type PodaRunOutcome } from "./delegations.js";
import { stoppedByUser } from "./user-stops.js";
import { ARMARIO_PI_TOOLS, ARMARIO_SERVER, armarioBrokerArgs, listArmarioSkills } from "./armario-broker.js";
import { readMochila, withMochila } from "./mochila.js";
import { canonicalHarnessName } from "../../session-policy.js";
import { TOKEN_ACCOUNTING_WITH_SUBAGENTS, accountInput, accountOutput, tokenAccount, type TokenAccount } from "./token-accounting.js";
import { readTurnUsage } from "./turn-usage.js";
import type { DelegateResult, IduProfile, QuotaSnapshot, RunRecord, UsageReport } from "../../types.js";

/** How long a listing waits for the quota of the fleet, and how long one reading serves the next listings. */
const AVAILABILITY_WAIT_MS = 3_000;
const AVAILABILITY_REUSE_MS = 30_000;
/** A CLI that ends with an error before this, having done nothing, never got to work. */
const START_FAILURE_MS = 1_000;
let availabilityCache: { readonly workingDir: string; readonly at: number; readonly problems: Map<string, { reason: string; blocks: boolean }>; readonly checks: Promise<void> } | null = null;

export interface PodaAgentInfo {
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly effort: string | null;
	readonly role: string;
	/** False: the agent can only read. */
	readonly canWrite: boolean;
	/** The measurable quota account behind its profile, when it has one. */
	readonly account?: string | null;
}

export interface PodaAgentReply {
	readonly ok: boolean;
	readonly text: string;
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly sessionId: string | null;
	readonly durationMs: number;
	readonly tokens: { readonly input: number | null; readonly output: number | null } | null;
	/** Disjoint categories, when its CLI reported usage. */
	readonly account?: TokenAccount | null;
	/** Calls to native subagents whose spend the CLI did not report. */
	readonly unreported?: number;
	/** The profile that ran, as idu-pi's record keeps it: `model` alone does not say which provider served it. */
	readonly profile?: { readonly harness: string; readonly provider?: string; readonly model?: string };
	/** What idu-pi decided on the way: data tier, a change of agent or of effort. */
	readonly notes: readonly string[];
	/** The log of the run, where its tool calls are. */
	readonly logPath?: string;
	/** The MCP servers the capsule really got: fewer than handed over when another CLI took the run. */
	readonly delivered?: readonly string[];
	/** idu-pi's id of the run, when it started: what joins PODA's record to idu-pi's. */
	readonly runId?: string | null;
	/** The slot that really ran: another one when idu-pi moved the run. */
	readonly ranSlot?: string;
	/** What idu-pi said about this run itself (a change of agent or effort, a notice). `notes` may also hold what others said at the same time. */
	readonly own?: readonly string[];
	/** After a `cancel`, or a stop of the user: what became of the agent. Without it, nobody confirmed that it ended. */
	readonly stop?: PodaStopOutcome;
	/** The user stopped it from PODA's screen: it did not fail. */
	readonly stoppedBy?: "user";
	/** How the run ended by itself, as idu-pi's record says. */
	readonly outcome?: PodaRunOutcome;
	/** What it had written when it was stopped. */
	readonly partial?: string;
}

export { endRun, type PodaStopOutcome } from "./run-stop.js";

/** What an agent at work is doing, read when it is asked for. */
export interface PodaAgentGlance {
	/** When it last wrote something, in milliseconds. */
	readonly lastActivityAt: number | null;
	/** The last lines of its activity, as `runActivity` gives them. */
	readonly activity: readonly string[];
	/** What it has used so far, when its CLI says so while it works. */
	readonly tokens: PodaAgentReply["tokens"];
	/** The agent that really works, when idu-pi put another in the place of the one asked for. */
	readonly instead?: { readonly slot: string; readonly who: string };
}

/** The armario tool a clean agent carries, to ask for more while it works. */
export interface PodaArmarioTool {
	/** The harness whose configuration the servers are started from: the one the offer was read for. */
	readonly harness: string;
	readonly servers: readonly string[];
	readonly suggested: readonly string[];
	/** Mochila servers chosen for this task: listed as suggested in the armario, never handed directly. */
	readonly suggestedServers?: readonly string[];
	/** Where the agent's requests are written. */
	readonly logPath: string;
	readonly readOnly: boolean;
}

const ARMARIO_BROKER_SCRIPT = fileURLToPath(new URL("./armario-broker.js", import.meta.url));

export interface PodaAgentCall {
	/** Stops this agent and no other. `done` then says, in `stop`, whether it was confirmed. */
	cancel(): void;
	readonly done: Promise<PodaAgentReply>;
	/** What it is doing now. Null when that cannot be read. */
	glance?(): PodaAgentGlance | null;
	/** Tries again to stop an agent whose stop was not confirmed. One that had ended by itself comes with its answer. */
	retryStop?(): Promise<PodaStopRetry>;
}

export interface PodaStopRetry {
	readonly outcome: PodaStopOutcome;
	/** Only when it had ended without this stop, and what it left could be read. */
	readonly reply?: PodaAgentReply;
}

/** A log is read up to here, from its end, to tell what an agent at work is doing. */
const GLANCE_LOG_BYTES = 4_000_000;
const GLANCE_ACTIVITY = 60;

export interface PodaAgentPort {
	list(workingDir: string): readonly PodaAgentInfo[];
	/** The MCP servers a clean capsule of this harness could receive. */
	offer?(harness: string): readonly string[];
	/**
	 * Why some slots should not take a run now: no quota left, little left, or an account or CLI blocked. Read from what idu-pi
	 * already knows (its quota readings and blocks), never by asking a CLI that would spend for it.
	 */
	availability?(workingDir: string): Promise<ReadonlyMap<string, { readonly reason: string; readonly blocks: boolean }>>;
	/** Of those, the ones the armario tool can start while the agent works: the ones started by a command, not a URL. */
	brokerable?(harness: string): readonly string[];
	/** The names of the skills the armario tool can hand over in this folder. */
	skills?(workingDir: string): readonly string[];
	/** The profile that idu-pi would really run for this task: it may route it to another fleet, where the same slot has other permissions. */
	/** Gives a slot of the project's fleet another model, the way `idu-pi fleet set-agent` does. Runs already started keep theirs. */
	setModel?(params: { readonly slot: string; readonly model: string; readonly workingDir: string; readonly previous: string }): Promise<{ readonly ok: boolean; readonly message: string }>;
	/**
	 * Updates any configurable field of a slot through `idu-pi fleet set-agent` (model, effort, harness, permissions, role).
	 * A new role gives the slot a name of that role, told in `slot`, and keeps the permissions it had.
	 */
	configureAgent?(params: { readonly slot: string; readonly workingDir: string; readonly model?: string; readonly effort?: string; readonly harness?: string; readonly permissions?: string; readonly role?: string; /** The agent as the user saw it: if the name is now of another one, nothing changes. */ readonly seen?: Pick<PodaAgentInfo, "harness" | "model" | "canWrite"> }): Promise<{ readonly ok: boolean; readonly message: string; readonly slot?: string }>;
	/** Lists named fleets and which one is active in this folder. */
	fleets?(workingDir: string): { readonly active: string; readonly source: string; readonly items: readonly { readonly name: string; readonly count: number; readonly tier: string | null; readonly active: boolean }[] };
	/** Switches the active fleet globally, binds one to this project, or unbinds the project. */
	useFleet?(params: { readonly name: string; readonly scope: "global" | "bind" | "unbind"; readonly workingDir: string }): Promise<{ readonly ok: boolean; readonly message: string }>;
	/** Updates a fleet's data tier (`critico`, `normal`, `libre`, or `none`). */
	setFleetTier?(params: { readonly name: string; readonly tier: "critico" | "normal" | "libre" | "none"; readonly workingDir: string }): Promise<{ readonly ok: boolean; readonly message: string }>;
	/** Runs one real ping turn via `idu-pi fleet ping` to test model/CLI compatibility. */
	pingModel?(params: { readonly model: string; readonly harness?: string; readonly workingDir: string }): Promise<{ readonly ok: boolean; readonly message: string }>;
	resolveProfile?(params: { readonly slot: string; readonly task: string; readonly files: readonly string[]; readonly fleet?: string; readonly workingDir: string }): { readonly canWrite: boolean; readonly fleet: string } | { readonly error: string };
	send(params: {
		readonly slot: string;
		readonly text: string;
		readonly sessionId: string | null;
		/** A clean capsule: no MCP, skill or extension that the agent was not asked for. */
		readonly clean: boolean;
		readonly workingDir: string;
		readonly onProgress: (progress: { readonly elapsedMs: number; readonly bytes: number }) => void;
		/** Files the agent is told to read. */
		readonly contextFiles?: readonly string[];
		/** Who asked, written in the run: `poda-terminal:<screen>:<turn>`. It is how a run is told to be this screen's. */
		readonly parent?: string;
		/** A fleet to go up to, never down: the data floor of what the user said. */
		readonly fleet?: string;
		/** MCP servers handed to a clean capsule. */
		readonly resources?: readonly string[];
		/** The armario tool for a clean capsule. */
		readonly armario?: PodaArmarioTool;
	}): PodaAgentCall;
}

/**
 * What a run produced, reasoning included. OpenCode keeps reasoning apart from its output (its own code: output = visible
 * tokens), and so does any run whose reasoning was measured as separate. Codex and Pi already count it inside the output.
 */
export function podaReplyTokens(usage: UsageReport | undefined, harness = usage?.harness ?? ""): PodaAgentReply["tokens"] {
	return tokensOfAccount(tokenAccount(harness, usage));
}

function tokensOfAccount(account: TokenAccount | null): PodaAgentReply["tokens"] {
	return account ? { input: accountInput(account), output: accountOutput(account) } : null;
}

/**
 * What one run spent, once: Claude's whole log gives `modelUsage` (native subagents and helper models included)
 * through `everyone`; without a whole log, or for other CLIs, the CLI's own usage report is used as before.
 */
function accountOfRun(params: { readonly harness: string; readonly usage?: UsageReport | null; readonly log: string; readonly whole: boolean; readonly resumed?: boolean | null }): TokenAccount | null {
	const { harness, usage, log, whole } = params;
	if (canonicalHarnessName(harness.trim().toLowerCase()) === "claude" && whole) {
		const turn = readTurnUsage("claude", log.split(/\r?\n/), { resumed: typeof params.resumed === "boolean" ? params.resumed : null });
		const all = turn.everyone ?? turn.account;
		// Older Claude records left the subagents out: another version keeps them out of the same average.
		if (all) return turn.accumulated ? all : { ...all, version: TOKEN_ACCOUNTING_WITH_SUBAGENTS };
	}
	return tokenAccount(harness, usage ?? (whole ? extractUsage(log, harness) : undefined));
}

/** Native subagent calls whose spend the CLI does not report (OpenCode `subagent`/`task`, Command Code `agent`). */
function unreportedSubagentsIn(harness: string, log: string, whole: boolean): number | undefined {
	if (!whole || !log) return undefined;
	const name = canonicalHarnessName(harness.trim().toLowerCase());
	if (name !== "opencode" && name !== "commandcode") return undefined;
	const calls = readTurnUsage(name, log.split(/\r?\n/)).calls;
	const count = name === "opencode" ? (calls["subagent"] ?? 0) + (calls["task"] ?? 0) : calls["agent"] ?? 0;
	return count > 0 ? count : undefined;
}

const HARNESS_ALIASES: Readonly<Record<string, string>> = {
	agy: "antigravity",
	antigravity: "antigravity",
	cmdc: "commandcode",
	commandcode: "commandcode",
	claude: "claude",
	opencode: "opencode",
	mcode: "mcode",
	kimi: "kimi",
	pi: "pi",
	codex: "codex",
	gentle: "gentle-shell",
	"gentle-shell": "gentle-shell",
	qwen: "qwen",
};

/** What `@name` means: an exact slot, a role (`@audit`), or a CLI (`@claude`). A CLI picks a slot that can write first. */
export function resolvePodaAgent(ref: string, agents: readonly PodaAgentInfo[], preferWrite = true): { readonly agent: PodaAgentInfo } | { readonly error: string } {
	const name = ref.trim().toLowerCase();
	const exact = agents.find((agent) => agent.slot.toLowerCase() === name);
	if (exact) return { agent: exact };
	const role = agents.find((agent) => agent.slot.toLowerCase().startsWith(`${name}-`));
	if (role) return { agent: role };
	const harness = HARNESS_ALIASES[name];
	if (harness) {
		const ofHarness = agents.filter((agent) => canonicalHarnessName(agent.harness) === harness);
		const pick = ofHarness.find((agent) => agent.canWrite === preferWrite) ?? ofHarness[0];
		return pick ? { agent: pick } : { error: `Tu flota no tiene ningún agente de ${name}.` };
	}
	return { error: `No conozco a @${ref}. Escribe /agentes para ver los que hay.` };
}

function effortOf(value: unknown): string | null {
	return typeof value === "string" && value ? value : null;
}

const consoleSinks = new Set<string[]>();
let restoreConsole: (() => void) | null = null;

/**
 * idu-pi reports its decisions on stderr, which would write over a screen in raw mode. The console is replaced once for
 * everyone that needs it and given back when the last one leaves. What it says cannot be told apart by caller, so each one gets all of it.
 */
export function captureConsole(): { readonly notes: string[]; release(): void } {
	const notes: string[] = [];
	consoleSinks.add(notes);
	if (consoleSinks.size === 1) {
		const original = { error: console.error, warn: console.warn };
		const capture = (...parts: unknown[]): void => {
			const line = parts.map(String).join(" ").replace(/^\[(?:info|warn)\]\s*/, "");
			for (const sink of consoleSinks) sink.push(line);
		};
		console.error = capture;
		console.warn = capture;
		restoreConsole = () => {
			console.error = original.error;
			console.warn = original.warn;
		};
	}
	return {
		notes,
		release: () => {
			consoleSinks.delete(notes);
			if (consoleSinks.size === 0) {
				restoreConsole?.();
				restoreConsole = null;
			}
		},
	};
}

/** idu-pi's own command line, from this build: it takes its turn to save the fleet like any other idu-pi command. */
const IDUPI_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cli.js");

/** What the port needs of idu-pi to run an agent, and how long it waits. Tests give their own. */
export interface PodaPortDeps {
	readonly manager?: Pick<CrossCliProcessManager, "delegate" | "getStatus" | "getResult" | "waitForCompletion">;
	/** How long a cancelled agent that is still starting is waited for. */
	readonly startMs?: number;
	readonly end?: typeof endRun;
}

export function idupiAgentPort(deps: PodaPortDeps = {}): PodaAgentPort {
	return {
		setModel: ({ slot, model, workingDir, previous }) =>
			new Promise((done) => {
				// A slot or model that begins like a flag would be read as one (`--test-terminals` starts paid work).
				if (!/^\w[\w.-]*$/.test(slot) || !/^\w[\w.:/#@+-]*$/.test(model) || model.length > 200) return done({ ok: false, message: "ese nombre de modelo no es válido" });
				// The fleet this folder really uses: the command alone would change the active one.
				let fleet: string;
				try {
					const effective = resolveEffectiveFleet({ workingDir });
					fleet = effective.fleetName;
					// The slot the user saw: if the fleet changed since the list was read, another slot would be changed.
					const profile = effective.config.profiles[slot];
					const now = [profile?.provider, profile?.model].filter(Boolean).join("/") || "modelo por defecto";
					if (now !== previous) return done({ ok: false, message: `la flota cambió desde que se abrió la lista (${slot} usa ${now}); vuelve a abrir /agentes` });
				} catch (err) {
					return done({ ok: false, message: err instanceof Error ? err.message : String(err) });
				}
				if (fleet.startsWith("local:")) return done({ ok: false, message: "esta carpeta usa su propia flota (.idu/ del proyecto): cámbiala allí" });
				execFile(process.execPath, [IDUPI_CLI, "fleet", "set-agent", slot, "--model", model, "--fleet", fleet], { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
					const said = `${stderr || ""}\n${stdout || ""}`.trim().split("\n").filter(Boolean).at(-1) ?? "";
					done(error ? { ok: false, message: said || error.message } : { ok: true, message: said });
				});
			}),
		configureAgent: ({ slot, workingDir, model, effort, harness, permissions, role, seen }) =>
			new Promise((done) => {
				if (!/^\w[\w.-]*$/.test(slot)) return done({ ok: false, message: "nombre de agente inválido" });
				if (model && (!/^\w[\w.:/#@+-]*$/.test(model) || model.length > 200)) return done({ ok: false, message: "ese nombre de modelo no es válido" });
				if (effort && !/^(off|minimal|low|medium|high|xhigh|max|default)$/.test(effort)) return done({ ok: false, message: "nivel de esfuerzo inválido" });
				if (harness && !/^[a-z][\w-]*$/i.test(harness)) return done({ ok: false, message: "CLI inválida" });
				if (permissions && permissions !== "read-only" && permissions !== "workspace") return done({ ok: false, message: "permisos inválidos" });
				if (role && !Object.hasOwn(ROLE_SLOT_DEFAULTS, role)) return done({ ok: false, message: "función desconocida" });
				let fleet: string;
				let keeps: string | undefined;
				try {
					const effective = resolveEffectiveFleet({ workingDir });
					fleet = effective.fleetName;
					const profile = effective.config.profiles[slot];
					const uses = [profile?.provider, profile?.model].filter(Boolean).join("/") || "modelo por defecto";
					if (seen && (profile?.harness !== seen.harness || uses !== seen.model || (profile.permissions === "workspace") !== seen.canWrite)) {
						return done({ ok: false, message: `la flota cambió desde que se abrió la lista y ${slot} ya no es el que viste; usa /recargar y vuelve a abrir /agentes` });
					}
					if (role) keeps = profile?.permissions === "workspace" ? "workspace" : "read-only";
				} catch (err) {
					return done({ ok: false, message: err instanceof Error ? err.message : String(err) });
				}
				if (fleet.startsWith("local:")) return done({ ok: false, message: "esta carpeta usa su propia flota (.idu/ del proyecto): cámbiala allí" });
				const args = [IDUPI_CLI, "fleet", "set-agent", slot, "--fleet", fleet];
				if (model) args.push("--model", model);
				if (effort) args.push("--effort", effort);
				if (harness) args.push("--harness", harness);
				if (role) args.push("--role", role, "--rename");
				const allowed = permissions ?? keeps;
				if (allowed) args.push("--permissions", allowed);
				execFile(process.execPath, args, { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
					const said = `${stderr || ""}\n${stdout || ""}`.trim().split("\n").filter(Boolean).at(-1) ?? "";
					const saved = /^Actualizado "([^"]+)"/m.exec(stdout || "")?.[1];
					done(error ? { ok: false, message: said || error.message } : { ok: true, message: said, ...(saved ? { slot: saved } : {}) });
				});
			}),
		fleets: (workingDir) => {
			const effective = resolveEffectiveFleet({ workingDir });
			const all = listFleets();
			return {
				active: effective.fleetName,
				source: effective.source,
				items: all.map((entry) => ({
					name: entry.name,
					count: entry.agentCount,
					tier: entry.tier ?? null,
					active: entry.name === effective.fleetName,
				})),
			};
		},
		useFleet: ({ name, scope, workingDir }) =>
			new Promise((done) => {
				if (scope !== "unbind" && (!/^[a-zA-Z0-9][\w.-]*$/.test(name) || name.length > 80)) return done({ ok: false, message: "nombre de flota inválido" });
				const args =
					scope === "unbind"
						? [IDUPI_CLI, "fleet", "unbind", "--cwd", workingDir]
						: scope === "bind"
							? [IDUPI_CLI, "fleet", "bind", name, "--cwd", workingDir]
							: [IDUPI_CLI, "fleet", "use", name];
				execFile(process.execPath, args, { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
					const said = `${stderr || ""}\n${stdout || ""}`.trim().split("\n").filter(Boolean).at(-1) ?? "";
					done(error ? { ok: false, message: said || error.message } : { ok: true, message: said });
				});
			}),
		setFleetTier: ({ name, tier, workingDir }) =>
			new Promise((done) => {
				if (!/^[a-zA-Z0-9][\w.-]*$/.test(name) || name.length > 80) return done({ ok: false, message: "nombre de flota inválido" });
				if (!["critico", "normal", "libre", "none"].includes(tier)) return done({ ok: false, message: "nivel de datos inválido" });
				execFile(process.execPath, [IDUPI_CLI, "fleet", "tier", name, tier], { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 30_000 }, (error, stdout, stderr) => {
					const said = `${stderr || ""}\n${stdout || ""}`.trim().split("\n").filter(Boolean).join(" · ");
					done(error ? { ok: false, message: said || error.message } : { ok: true, message: said });
				});
			}),
		pingModel: ({ model, harness, workingDir }) =>
			new Promise((done) => {
				if (!/^\w[\w.:/#@+-]*$/.test(model) || model.length > 200) return done({ ok: false, message: "modelo inválido" });
				const args = [IDUPI_CLI, "fleet", "ping", "--model", model, "--refresh"];
				if (harness && /^[a-z][\w-]*$/i.test(harness)) args.push("--harnesses", harness);
				execFile(process.execPath, args, { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 120_000 }, (error, stdout, stderr) => {
					const out = `${stdout || ""}\n${stderr || ""}`.trim();
					done(error ? { ok: false, message: out || error.message } : { ok: true, message: out || "ok" });
				});
			}),
		resolveProfile: ({ slot, task, files, fleet, workingDir }) => {
			try {
				const routing = routeFleetByTier({ task, profileName: slot, ...(fleet ? { fleet } : {}), workingDir, contextFiles: [...files] });
				const resolved = resolveDelegationSlot(routing.effective.config.profiles, slot);
				if (!resolved) return { error: `${slot} does not exist in the fleet "${routing.effective.fleetName}", where this task would run.` };
				return { canWrite: resolved.profile.permissions === "workspace", fleet: routing.effective.fleetName };
			} catch (err) {
				return { error: err instanceof Error ? err.message : String(err) };
			}
		},
		availability: async (workingDir) => {
			// One reading at a time, shared by the listings that come while it runs or shortly after.
			const now = Date.now();
			if (!availabilityCache || availabilityCache.workingDir !== workingDir || now - availabilityCache.at > AVAILABILITY_REUSE_MS) {
				const problems = new Map<string, { reason: string; blocks: boolean }>();
				const checks = (async () => {
					let profiles: [string, IduProfile][];
					try {
						profiles = Object.entries(resolveEffectiveFleet({ workingDir }).config.profiles);
					} catch {
						return;
					}
					// Before any reading, which may take longer than whoever asks waits.
					for (const [slot, profile] of profiles) {
						const paused = pauseProblem(profile);
						if (paused) problems.set(slot, paused);
					}
					// Each account is read once, one after the other, so that the readings do not overwrite each other in idu-pi's cache,
					// and a reading that failed is not tried again for every slot of the same account.
					const readings = new Map<string, Promise<QuotaSnapshot | null>>();
					const readOnce = (profile: IduProfile): Promise<QuotaSnapshot | null> => {
						const key = quotaSource(profile);
						if (!key) return Promise.resolve(null);
						let reading = readings.get(key);
						if (!reading) {
							reading = accountQuota(profile).catch(() => null);
							readings.set(key, reading);
						}
						return reading;
					};
					for (const [slot, profile] of profiles) {
						try {
							// No CLI version: asking for it starts the CLI. A quarantine by version is then left to the run itself.
							const problem = await slotProblem(slot, profile, () => undefined, readOnce);
							if (problem) problems.set(slot, problem);
						} catch {
							// Unknown is not a problem: the run will say.
						}
					}
				})();
				availabilityCache = { workingDir, at: now, problems, checks };
			}
			const { problems, checks } = availabilityCache;
			// A listing never waits long for this: what is known by then is what is said.
			await Promise.race([checks, new Promise((resume) => setTimeout(resume, AVAILABILITY_WAIT_MS))]);
			return new Map(problems);
		},
		list: (workingDir) => {
			const { config } = resolveEffectiveFleet({ workingDir });
			return Object.entries(config.profiles).map(([slot, profile]) => ({
				slot,
				harness: profile.harness,
				model: [profile.provider, profile.model].filter(Boolean).join("/") || "modelo por defecto",
				effort: effortOf(profile.effort),
				role: inferProfileRole(slot, profile),
				canWrite: profile.permissions === "workspace",
				account: quotaSource(profile),
			}));
		},
		// A CLI that takes PODA's own servers reads PODA's memoria instead of the user's Engram, and the servers of PODA's mochila.
		offer: (harness) => withMochila(withMemoria(listWorkerMcpOffer(harness), takesExtraMcps(harness) && memoriaAvailable()), takesExtraMcps(harness)),
		brokerable: (harness) => withMochila(withMemoria(listWorkerMcpOffer(harness).filter((name) => resolveWorkerMcpLaunch(harness, name) !== null), takesExtraMcps(harness) && memoriaAvailable()), takesExtraMcps(harness)),
		skills: (workingDir) => listArmarioSkills(workingDir).map((skill) => skill.name),
		send: ({ slot, text, sessionId, clean, workingDir, onProgress, contextFiles, parent, fleet, resources, armario }) => {
			const manager = deps.manager ?? CrossCliProcessManager.getInstance();
			const startedAt = Date.now();
			let runId: string | null = null;
			let cancelled = false;
			// Memoria is PODA's, not one of the user's servers: it goes to the capsule as PODA's own, and the rest as the user's.
			const wantsMemoria = clean && (resources ?? []).some((name) => name.toLowerCase() === MEMORIA_SERVER);
			// Servers of the mochila are never handed to a CLI: they are only reachable through PODA's armario.
			const mochilaNames = new Set(clean ? readMochila().filter((item) => item.kind === "server").map((item) => item.name.toLowerCase()) : []);
			const userResources = (resources ?? []).filter((name) => name.toLowerCase() !== MEMORIA_SERVER && !mochilaNames.has(name.toLowerCase()));
			/** Aborted by a cancel: idu-pi then starts no process, unless it already had. */
			const starting = new AbortController();
			/** Resolves when the run has an id or it is known that it will have none. */
			let startKnown: () => void = () => {};
			const startSettled = new Promise<void>((done) => (startKnown = done));
			/** How the start ended when no process came of it: cancelled in time, or by its own error. */
			let neverRan: "stopped" | "finished" | null = null;
			let startError = "";
			let askCancel: () => void = () => {};
			const cancelAsked = new Promise<void>((done) => (askCancel = done));
			const memory = stopMemory();
			const tryStop = async (): Promise<PodaStopOutcome> => {
				if (!runId) await within(startSettled, deps.startMs ?? STOP_CONFIRM_MS);
				const id = runId;
				if (id) return (deps.end ?? endRun)({ read: () => manager.getStatus(id), memory });
				// Still starting: nobody knows yet whether something will run.
				return neverRan ?? "unconfirmed";
			};
			/** The stop going on, or the last one: two at a time would only get in each other's way. */
			let ending: Promise<PodaStopOutcome> | null = null;
			let endingNow = false;
			const stop = (again = false): Promise<PodaStopOutcome> => {
				if (!ending || (again && !endingNow)) {
					endingNow = true;
					ending = tryStop()
						.catch((): PodaStopOutcome => "unconfirmed")
						.finally(() => (endingNow = false));
				}
				return ending;
			};
			const logData = (path: string | undefined): { readonly log: string; readonly whole: boolean } => {
				if (!path || !isSafeLogPath(path)) return { log: "", whole: false };
				try {
					const { text, whole } = readBounded(path, "end", GLANCE_LOG_BYTES);
					return { log: text, whole };
				} catch {
					return { log: "", whole: false };
				}
			};
			const logOf = (): { readonly record: RunRecord; readonly log: string; readonly whole: boolean } | null => {
				const record = runId ? manager.getStatus(runId) : null;
				if (!record) return null;
				const { log, whole } = logData(record.logPath);
				return { record, log, whole };
			};
			const accountIn = (read: { readonly record: RunRecord; readonly log: string; readonly whole: boolean }): TokenAccount | null =>
				accountOfRun({
					harness: read.record.profile.harness,
					usage: read.record.usage,
					log: read.log,
					whole: read.whole,
					resumed: typeof read.record.isResumed === "boolean" ? read.record.isResumed : null,
				});
			const tokensIn = (read: { readonly record: RunRecord; readonly log: string; readonly whole: boolean }): PodaAgentReply["tokens"] => tokensOfAccount(accountIn(read));
			const known = (): { harness: string; model: string } => {
				try {
					const profile = resolveEffectiveFleet({ workingDir }).config.profiles[slot];
					return { harness: profile?.harness ?? "", model: [profile?.provider, profile?.model].filter(Boolean).join("/") };
				} catch {
					return { harness: "", model: "" };
				}
			};
			// A run that failed or was stopped says nothing of what its capsule got: nothing is counted as handed over.
			const failed = (message: string, notes: readonly string[] = [], outcome: PodaRunOutcome = runId ? "unknown" : "not_started"): PodaAgentReply => ({
				ok: false,
				text: message,
				slot,
				...known(),
				sessionId,
				durationMs: Date.now() - startedAt,
				tokens: null,
				notes,
				delivered: [],
				runId,
				outcome,
			});
			/** Whether a run that failed ever got to work: no token, no tool and no thought, and ended at once or refused by its provider. */
			const neverWorked = (result: DelegateResult): boolean => {
				if (spentAny(podaReplyTokens(result.usage))) return false;
				try {
					const read = logOf();
					if (read && runActivity(read.log, 1).length > 0) return false;
					return (result.durationMs ?? Number.POSITIVE_INFINITY) < START_FAILURE_MS || read?.record.failureOrigin === "provider_or_account";
				} catch {
					return false;
				}
			};
			/** Only the three fields that say who is paid; nothing when idu-pi's record cannot be read. */
			const profileRan = (id: string | null): Pick<PodaAgentReply, "profile"> => {
				try {
					const ran = id ? manager.getStatus(id)?.profile : undefined;
					return ran ? { profile: { harness: ran.harness, ...(ran.provider ? { provider: ran.provider } : {}), ...(ran.model ? { model: ran.model } : {}) } } : {};
				} catch {
					return {};
				}
			};
			const roleOfSlot = (name: string): string => name.replace(/-\d+$/, "").toLowerCase();
			const toolUsageOf = (result: DelegateResult): { readonly reported: boolean; readonly used: boolean } => {
				try {
					if (!result.logPath) return { reported: false, used: false };
					return logToolUsage(readBounded(result.logPath, "end", GLANCE_LOG_BYTES).text);
				} catch {
					return { reported: false, used: false };
				}
			};
			const idleTimeout = (result: DelegateResult): boolean => result.status === "timeout" && (result.errorClass === "IDLE_TIMEOUT" || /\b(?:inactivity|idle limit)\b/i.test(result.error ?? ""));
			const outcomeOfResult = (result: DelegateResult): PodaRunOutcome => {
				const role = roleOfSlot(result.profile || slot);
				if (result.status === "completed" && !result.error) {
					if (result.partial) return "incomplete";
					if (role === "audit" || role === "explore") {
						const usage = toolUsageOf(result);
						if (usage.reported && !usage.used) return "incomplete";
					}
					return "finished";
				}
				if (result.status === "timeout") {
					if (result.partial) return "incomplete";
					// An inactivity cut that produced nothing is availability, not a bad result.
					if (idleTimeout(result)) return "not_started";
					return neverWorked(result) ? "not_started" : "failed";
				}
				return neverWorked(result) ? "not_started" : "failed";
			};
			const fromResult = (result: DelegateResult, notes: readonly string[]): PodaAgentReply => {
				const read = logData(result.logPath);
				const account = accountOfRun({
					harness: result.harness,
					usage: result.usage,
					log: read.log,
					whole: read.whole,
					resumed: typeof result.isResumed === "boolean" ? result.isResumed : runId ? manager.getStatus(runId)?.isResumed ?? null : null,
				});
				const unreported = unreportedSubagentsIn(result.harness, read.log, read.whole);
				return {
					ok: result.status === "completed" && !result.error,
					outcome: outcomeOfResult(result),
					text: result.status === "completed" ? result.summary : result.error || result.summary || `La ejecución terminó como ${result.status}.`,
					slot,
					harness: result.harness,
					model: result.model ?? "",
					sessionId: result.sessionId,
					durationMs: result.durationMs ?? Date.now() - startedAt,
					tokens: tokensOfAccount(account),
					account,
					...(unreported !== undefined ? { unreported } : {}),
					...profileRan(result.runId ?? runId),
					runId: result.runId ?? runId,
					...(result.profile ? { ranSlot: result.profile } : {}),
					own: [result.fallback, result.effortNote, result.notice].filter((note): note is string => typeof note === "string" && note !== ""),
					...(result.logPath ? { logPath: result.logPath } : {}),
					// Without the capsule's manifest, nothing is confirmed as handed over.
					delivered: [
						...(result.capsule?.resolvedMcps ?? []),
						// PODA's own memoria is not in the manifest: it arrived if the CLI that ran takes extra servers.
						...(result.capsule && takesExtraMcps(canonicalHarnessName(result.harness ?? "")) && wantsMemoria ? [MEMORIA_SERVER] : []),
					],
					// idu-pi already said most of this on stderr: only what it did not say is added.
					notes: [
						...notes,
						...[result.fallback, result.effortNote, result.notice].filter((note): note is string => note !== undefined && note !== "" && !notes.some((known) => known.includes(note))),
					],
				};
			};
			/** What one that did not finish had written, and what it had used. */
			const leftBehind = (): Partial<PodaAgentReply> => {
				try {
					const read = logOf();
					if (!read) return {};
					const unreported = unreportedSubagentsIn(read.record.profile.harness, read.log, read.whole);
					return {
						partial: redactSecretsInText(extractCleanSummary(read.log, read.record.profile.harness)).trim(),
						tokens: tokensIn(read),
						account: accountIn(read),
						...(unreported !== undefined ? { unreported } : {}),
						...profileRan(runId),
						logPath: read.record.logPath,
					};
				} catch {
					// What it left cannot be read: the stop is still said.
					return {};
				}
			};
			/** The answer of a run that is over. For idu-pi, one that the user stopped is one more that failed: only the screen knows. */
			const endedReply = async (result: DelegateResult, notes: readonly string[]): Promise<PodaAgentReply> => {
				const reply = fromResult(result, notes);
				if (result.status === "completed" || !reply.runId || !(await stoppedByUser(reply.runId))) return reply;
				const left = leftBehind();
				return { ...reply, ...left, tokens: left.tokens ?? reply.tokens, ok: false, text: `Lo detuviste tú.${left.partial ? `\n\nLo que había escrito:\n${left.partial}` : ""}`, stop: "stopped", stoppedBy: "user", outcome: "stopped" };
			};
			/** The answer of one that ended without this call stopping it, or null when it cannot be read. */
			const finishedReply = async (notes: readonly string[]): Promise<PodaAgentReply | null> => {
				if (!runId) return neverRan === "finished" ? { ...failed(startError, notes), stop: "finished" } : null;
				try {
					const result = manager.getResult(runId);
					return result ? { stop: "finished", ...(await endedReply(result, notes)) } : null;
				} catch {
					return null;
				}
			};
			const done = (async (): Promise<PodaAgentReply> => {
				const { notes, release } = captureConsole();
				// A stop is only reported when the run really ended: killing a process can fail.
				const stopped = async (): Promise<PodaAgentReply> => {
					const outcome = await stop();
					const own = outcome === "finished" ? await finishedReply(notes) : null;
					if (own) return own;
					// The user and the orchestrator may have stopped it at once: that the user did is what must be known.
					const byUser = outcome === "stopped" && runId !== null && (await stoppedByUser(runId));
					return {
						...failed(outcome === "unconfirmed" ? `No pude confirmar que ${slot} se detuviera (${runId ? `ejecución ${runId}` : "aún estaba arrancando"}). Puede seguir trabajando y gastando: cancélala con idu-pi.` : "Cancelado.", notes),
						...leftBehind(),
						stop: outcome,
						outcome: outcome === "stopped" ? "stopped" : "unknown",
						...(byUser ? { stoppedBy: "user" } : {}),
					};
				};
				try {
					const armarioLaunch =
						clean && armario
							? {
									command: process.execPath,
									args: armarioBrokerArgs(ARMARIO_BROKER_SCRIPT, {
										...armario,
										suggested: [...armario.suggested, ...(armario.suggestedServers ?? [])],
										homeDir: homedir(),
										workingDir,
									}),
								}
							: null;
					const extraMcps: Record<string, { command: string; args: string[]; env?: Record<string, string>; cwd?: string; tools?: string[]; preapproved?: boolean }> = {
						...(armarioLaunch && armario
							? {
									[ARMARIO_SERVER]: {
										...armarioLaunch,
										tools: [...ARMARIO_PI_TOOLS],
										// The armario of a read-only agent refuses whatever does not only read, so Codex need not ask for it.
										// A writing agent's Codex already runs without approvals.
										preapproved: armario.readOnly,
									},
								}
							: {}),
						// Memoria only reads, so no agent needs to ask before using it.
						...(wantsMemoria ? { [MEMORIA_SERVER]: { ...memoriaLaunch(workingDir), tools: [...MEMORIA_PI_TOOLS], preapproved: true } } : {}),
					};
					const broker = Object.keys(extraMcps).length ? { extraMcps } : {};
					const delegating = manager.delegate(
						{ task: text, profile: slot, profileExplicit: true, workingDir, sessionId: sessionId ?? undefined, parentOrchestrator: parent ?? "poda-terminal", stock: clean, ...(clean && userResources.length ? { allowedMcps: [...userResources], optionalMcps: true } : {}), ...broker, ...(fleet ? { fleet } : {}), ...(contextFiles?.length ? { contextFiles: [...contextFiles] } : {}) },
						true,
						{
							// Nobody follows it once this process is gone: it must not go on spending alone.
							ownerPid: process.pid,
							signal: starting.signal,
							onSpawn: (id) => {
								runId = id;
								startKnown();
							},
						},
					);
					// It may end long after nobody waits for it: a run that it still started is then known, and can be stopped.
					const started = delegating.then(
						(first) => {
							const late = cancelled && !runId;
							runId = first.runId;
							startKnown();
							if (late) void stop(true);
						},
						(err: unknown) => {
							if (!runId) neverRan = err instanceof RunStartCancelledError ? "stopped" : "finished";
							startError = err instanceof Error ? err.message : String(err);
							startKnown();
							throw err;
						},
					);
					// A cancel does not wait for a start that never ends.
					await Promise.race([started, cancelAsked.then(() => stop())]);
					if (cancelled) return await stopped();
					for (;;) {
						const result = await manager.waitForCompletion(runId!, 1500);
						if (cancelled) return await stopped();
						if (!result) return failed("idu-pi perdió el registro de esta ejecución.", notes);
						onProgress({ elapsedMs: Date.now() - startedAt, bytes: result.bytesEmitted ?? 0 });
						if (!result.stillRunning) return await endedReply(result, notes);
					}
				} catch (err) {
					if (cancelled) return await stopped();
					const message = err instanceof Error ? err.message : String(err);
					// idu-pi failed after its process began: nobody would follow that agent, so it is not left alone.
					return { ...failed(message, notes, runId && !startError ? "unknown" : "not_started"), ...(runId && startError ? { stop: await stop() } : {}) };
				} finally {
					release();
				}
			})();
			return {
				cancel: () => {
					if (cancelled) return;
					cancelled = true;
					starting.abort();
					void stop();
					askCancel();
				},
				done,
				glance: () => {
					const read = logOf();
					if (!read) return null;
					let written = Date.parse(read.record.lastActivityAt ?? "");
					try {
						written = Math.max(Number.isFinite(written) ? written : 0, statSync(read.record.logPath).mtimeMs);
					} catch {
						// Only what the record says.
					}
					const { profile, request } = read.record;
					const instead = request?.profile && request.profile !== slot ? { slot: request.profile, who: [profile.harness, [profile.provider, profile.model].filter(Boolean).join("/")].filter(Boolean).join(" · ") } : null;
					return { lastActivityAt: Number.isFinite(written) ? written : null, activity: runActivity(read.log, GLANCE_ACTIVITY), tokens: tokensIn(read), ...(instead ? { instead } : {}) };
				},
				retryStop: async () => {
					const outcome = await stop(true);
					const reply = outcome === "finished" ? await finishedReply([]) : null;
					return { outcome: reply?.stoppedBy === "user" ? "stopped" : outcome, ...(reply ? { reply } : {}) };
				},
			};
		},
	};
}

/** Whether the CLIs of the fleet are installed is checked by idu-pi when it starts one. */
export function podaKnownClis(): readonly string[] {
	return Object.keys(loadIduConfig().clis);
}
