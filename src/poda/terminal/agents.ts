/**
 * PODA terminal — the agents it can talk to.
 *
 * PODA does not run a model itself. A message goes to one agent of the fleet
 * through idu-pi, which here is only a tool: it picks the account, checks the
 * data tier and starts the CLI. The text is sent exactly as it was typed.
 */
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadIduConfig } from "../../config.js";
import { inferProfileRole, listFleets, resolveEffectiveFleet } from "../../fleets.js";
import { CrossCliProcessManager } from "../../process-manager.js";
import { routeFleetByTier } from "../../tier-routing.js";
import { accountQuota, quotaSource, slotProblem } from "../../slot-availability.js";
import { resolveDelegationSlot } from "../../fleets.js";
import { listWorkerMcpOffer, resolveWorkerMcpLaunch, takesExtraMcps } from "../../worker-capsule.js";
import { MEMORIA_PI_TOOLS, MEMORIA_SERVER, memoriaAvailable, memoriaLaunch, withMemoria } from "../memory/memoria-launch.js";
import { killRecordedProcess } from "./process-kill.js";
import { ARMARIO_PI_TOOLS, ARMARIO_SERVER, armarioBrokerArgs, listArmarioSkills } from "./armario-broker.js";
import { canonicalHarnessName } from "../../session-policy.js";
import type { DelegateResult, IduProfile, QuotaSnapshot, UsageReport } from "../../types.js";

/** How long a listing waits for the quota of the fleet, and how long one reading serves the next listings. */
const AVAILABILITY_WAIT_MS = 3_000;
const AVAILABILITY_REUSE_MS = 30_000;
let availabilityCache: { readonly workingDir: string; readonly at: number; readonly problems: Map<string, { reason: string; blocks: boolean }>; readonly checks: Promise<void> } | null = null;

export interface PodaAgentInfo {
	readonly slot: string;
	readonly harness: string;
	readonly model: string;
	readonly effort: string | null;
	readonly role: string;
	/** False: the agent can only read. */
	readonly canWrite: boolean;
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
}

/** The armario tool a clean agent carries, to ask for more while it works. */
export interface PodaArmarioTool {
	/** The harness whose configuration the servers are started from: the one the offer was read for. */
	readonly harness: string;
	readonly servers: readonly string[];
	readonly suggested: readonly string[];
	/** Where the agent's requests are written. */
	readonly logPath: string;
	readonly readOnly: boolean;
}

const ARMARIO_BROKER_SCRIPT = fileURLToPath(new URL("./armario-broker.js", import.meta.url));

export interface PodaAgentCall {
	cancel(): void;
	readonly done: Promise<PodaAgentReply>;
}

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
	/** Updates any configurable field of a slot through `idu-pi fleet set-agent` (model, effort, harness, permissions). */
	configureAgent?(params: { readonly slot: string; readonly workingDir: string; readonly model?: string; readonly effort?: string; readonly harness?: string; readonly permissions?: string }): Promise<{ readonly ok: boolean; readonly message: string }>;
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
export function podaReplyTokens(usage: UsageReport | undefined): PodaAgentReply["tokens"] {
	if (!usage?.captured) return null;
	const { inputTokens, outputTokens, reasoningTokens } = usage.tokens;
	const separate = canonicalHarnessName(usage.harness) === "opencode" || usage.reasoningAccountingMode === "additive_disjoint";
	const output = outputTokens !== null && separate && reasoningTokens ? outputTokens + reasoningTokens : outputTokens;
	return { input: inputTokens, output };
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

export function idupiAgentPort(): PodaAgentPort {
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
		configureAgent: ({ slot, workingDir, model, effort, harness, permissions }) =>
			new Promise((done) => {
				if (!/^\w[\w.-]*$/.test(slot)) return done({ ok: false, message: "nombre de agente inválido" });
				if (model && (!/^\w[\w.:/#@+-]*$/.test(model) || model.length > 200)) return done({ ok: false, message: "ese nombre de modelo no es válido" });
				if (effort && !/^(off|minimal|low|medium|high|xhigh|max|default)$/.test(effort)) return done({ ok: false, message: "nivel de esfuerzo inválido" });
				if (harness && !/^[a-z][\w-]*$/i.test(harness)) return done({ ok: false, message: "CLI inválida" });
				if (permissions && permissions !== "read-only" && permissions !== "workspace") return done({ ok: false, message: "permisos inválidos" });
				let fleet: string;
				try {
					fleet = resolveEffectiveFleet({ workingDir }).fleetName;
				} catch (err) {
					return done({ ok: false, message: err instanceof Error ? err.message : String(err) });
				}
				if (fleet.startsWith("local:")) return done({ ok: false, message: "esta carpeta usa su propia flota (.idu/ del proyecto): cámbiala allí" });
				const args = [IDUPI_CLI, "fleet", "set-agent", slot, "--fleet", fleet];
				if (model) args.push("--model", model);
				if (effort) args.push("--effort", effort);
				if (harness) args.push("--harness", harness);
				if (permissions) args.push("--permissions", permissions);
				execFile(process.execPath, args, { cwd: workingDir, encoding: "utf8", windowsHide: true, timeout: 60_000 }, (error, stdout, stderr) => {
					const said = `${stderr || ""}\n${stdout || ""}`.trim().split("\n").filter(Boolean).at(-1) ?? "";
					done(error ? { ok: false, message: said || error.message } : { ok: true, message: said });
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
			}));
		},
		// A CLI that takes PODA's own servers reads PODA's memoria instead of the user's Engram.
		offer: (harness) => withMemoria(listWorkerMcpOffer(harness), takesExtraMcps(harness) && memoriaAvailable()),
		brokerable: (harness) => withMemoria(listWorkerMcpOffer(harness).filter((name) => resolveWorkerMcpLaunch(harness, name) !== null), takesExtraMcps(harness) && memoriaAvailable()),
		skills: (workingDir) => listArmarioSkills(workingDir).map((skill) => skill.name),
		send: ({ slot, text, sessionId, clean, workingDir, onProgress, contextFiles, parent, fleet, resources, armario }) => {
			const manager = CrossCliProcessManager.getInstance();
			const startedAt = Date.now();
			let runId: string | null = null;
			let cancelled = false;
			// Memoria is PODA's, not one of the user's servers: it goes to the capsule as PODA's own, and the rest as the user's.
			const wantsMemoria = clean && (resources ?? []).some((name) => name.toLowerCase() === MEMORIA_SERVER);
			const userResources = (resources ?? []).filter((name) => name.toLowerCase() !== MEMORIA_SERVER);
			const stop = (): void => {
				const record = runId ? manager.getStatus(runId) : null;
				if (record) for (const pid of new Set([record.pid, record.runnerPid])) if (pid) void killRecordedProcess(pid, record.startedAt);
			};
			const known = (): { harness: string; model: string } => {
				try {
					const profile = resolveEffectiveFleet({ workingDir }).config.profiles[slot];
					return { harness: profile?.harness ?? "", model: [profile?.provider, profile?.model].filter(Boolean).join("/") };
				} catch {
					return { harness: "", model: "" };
				}
			};
			// A run that failed or was stopped says nothing of what its capsule got: nothing is counted as handed over.
			const failed = (message: string, notes: readonly string[] = []): PodaAgentReply => ({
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
			});
			const fromResult = (result: DelegateResult, notes: readonly string[]): PodaAgentReply => ({
				ok: result.status === "completed" && !result.error,
				text: result.status === "completed" ? result.summary : result.error || result.summary || `La ejecución terminó como ${result.status}.`,
				slot,
				harness: result.harness,
				model: result.model ?? "",
				sessionId: result.sessionId,
				durationMs: result.durationMs ?? Date.now() - startedAt,
				tokens: podaReplyTokens(result.usage),
				runId: result.runId ?? runId,
				...(result.profile ? { ranSlot: result.profile } : {}),
				own: [result.fallback, result.effortNote, result.notice].filter((note): note is string => typeof note === "string" && note !== ""),
				...(result.logPath ? { logPath: result.logPath } : {}),
				// Without the capsule's manifest, nothing is confirmed as handed over.
				delivered: [
					...(result.capsule?.resolvedMcps ?? []),
					// PODA's own servers are not in the manifest: memoria arrived if the CLI that ran takes them.
					...(wantsMemoria && result.capsule && takesExtraMcps(canonicalHarnessName(result.harness ?? "")) ? [MEMORIA_SERVER] : []),
				],
				// idu-pi already said most of this on stderr: only what it did not say is added.
				notes: [
					...notes,
					...[result.fallback, result.effortNote, result.notice].filter((note): note is string => note !== undefined && note !== "" && !notes.some((known) => known.includes(note))),
				],
			});
			const done = (async (): Promise<PodaAgentReply> => {
				const { notes, release } = captureConsole();
				// A stop is only reported when the run really ended: killing a process can fail.
				const stopped = async (): Promise<PodaAgentReply> => {
					for (let wait = 0; wait < 20; wait++) {
						const record = runId ? manager.getStatus(runId) : null;
						if (!runId || (record && record.status !== "running" && record.status !== "pending")) return failed("Cancelado.", notes);
						await new Promise((resume) => setTimeout(resume, 500));
					}
					return failed(`No pude confirmar que ${slot} se detuviera (ejecución ${runId}). Puede seguir trabajando y gastando: cancélala con idu-pi.`, notes);
				};
				try {
					const extraMcps = {
						...(clean && armario
							? {
									[ARMARIO_SERVER]: {
										command: process.execPath,
										args: armarioBrokerArgs(ARMARIO_BROKER_SCRIPT, { ...armario, homeDir: homedir(), workingDir }),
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
					const first = await manager.delegate(
						{ task: text, profile: slot, profileExplicit: true, workingDir, sessionId: sessionId ?? undefined, parentOrchestrator: parent ?? "poda-terminal", stock: clean, ...(clean && userResources.length ? { allowedMcps: [...userResources], optionalMcps: true } : {}), ...broker, ...(fleet ? { fleet } : {}), ...(contextFiles?.length ? { contextFiles: [...contextFiles] } : {}) },
						true,
					);
					runId = first.runId;
					if (cancelled) stop();
					for (;;) {
						const result = await manager.waitForCompletion(runId, 1500);
						if (cancelled) return await stopped();
						if (!result) return failed("idu-pi perdió el registro de esta ejecución.", notes);
						onProgress({ elapsedMs: Date.now() - startedAt, bytes: result.bytesEmitted ?? 0 });
						if (!result.stillRunning) return fromResult(result, notes);
					}
				} catch (err) {
					return failed(err instanceof Error ? err.message : String(err), notes);
				} finally {
					release();
				}
			})();
			return {
				cancel: () => {
					cancelled = true;
					stop();
				},
				done,
			};
		},
	};
}

/** Whether the CLIs of the fleet are installed is checked by idu-pi when it starts one. */
export function podaKnownClis(): readonly string[] {
	return Object.keys(loadIduConfig().clis);
}
