import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	readFileSync,
	realpathSync,
	mkdirSync,
	createWriteStream,
	unlinkSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	IDU_HOME,
	IDU_LOGS_DIR,
	IDU_RUNTIME_DIR,
	IDU_SESSIONS_DIR,
	ensureIduDirectories,
	loadIduConfig,
} from "./config.js";
import { listFleets, resolveDelegationSlot, resolveEffectiveFleet, ROLE_NAMES } from "./fleets.js";
import { routeFleetByTier } from "./tier-routing.js";
import { ATTACK_NOTICE, buildLabTask, isOwnProject, LAB_NOTICE, labSlotRefusal, prepareLabRequest } from "./lab.js";
import { checkActiveSddAttempt } from "./sdd-guard.js";
import { getRunnerScriptPath, isProcessAlive, killProcessTree } from "./process-utils.js";
import { acquireSessionLock } from "./session-lock.js";
import { findSessionTier, loadSessionTree, upsertSessionTreeEntry } from "./session-tree.js";
export { loadSessionTree, upsertSessionTreeEntry } from "./session-tree.js";
import {
	canonicalHarnessName,
	checkSessionHarnessAffinity,
	resolveHardCapMs,
	resolveSessionProfile,
	shouldCountTurn,
} from "./session-policy.js";
import { aliasToUuid, findOwnerSessionEntry, getSessionKey, isUuid } from "./session-ids.js";
import { describeOutcome, extractCleanSummary, extractSummaryOutcome } from "./summary.js";
import { buildWorkerArgs, checkCliAvailable, findPiMcpAdapterPath, unwrapCmdExecutable } from "./cmdline.js";
import { extractUsage } from "./usage.js";
import { redactSecretsInText } from "./security-scan.js";
import {
	buildPiReadOnlyEngramMcpConfig,
	extractMemoryCandidates,
	hasCodexEngramServer,
	WORKER_ENGRAM_READONLY_DIRECTIVE,
} from "./worker-memory.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule, takesExtraMcps, type PreparedWorkerCapsule } from "./worker-capsule.js";
import { readQuotaSnapshots } from "./quota.js";
import { fitOpenCodeEffort } from "./opencode-efforts.js";
import { chooseAvailableSlot, slotProblem } from "./slot-availability.js";
import { evaluateDelegationAdmission } from "./ecosystem/admission.js";
import { captureCliFingerprint } from "./cli-fingerprint.js";
import { checkAndRunVersionCanary } from "./cli-canary.js";
import { collectBoundedGitContext } from "./brief.js";
import {
	ACCOUNT_BREAKER_MAX_MS,
	evaluateRemediationsForDispatch,
	isNoRulesActive,
	loadRemediations,
	openAccountBreaker,
	openVersionQuarantine,
	releaseHarnessQuarantines,
	resolveAccountKey,
	resolveModelKey,
	namesModelProblem,
} from "./remediations.js";
import type {
	CapabilitiesResult,
	DelegateRequest,
	DelegateResult,
	IduProfile,
	RunRecord,
	RunStatus,
	RunnerSpec,
	SessionTreeEntry,
} from "./types.js";

// Imported for local use and re-exported so the existing import path keeps
// working. The implementation moved out to break a cycle with the quota layer.
import { writeJsonAtomic } from "./json-file.js";
import { DEFAULT_DELEGATE_TIMEOUT_MS, STARTUP_GRACE_MS } from "./timeouts.js";
import { errorMessage } from "./errors.js";
import { sweepStaleRunTmp } from "./run-tmp.js";
export { writeJsonAtomic } from "./json-file.js";

/**
 * Returns a disk-safe copy of `RunRecord` with secrets redacted across
 * `request.task`, `args[]`, `resultSummary`, and `error` so persisted
 * `~/.idu/sessions/<runId>.json` files never store live credentials.
 */
export function sanitizeRunRecordForDisk(record: RunRecord): RunRecord {
	return {
		...record,
		request: record.request
			? {
					...record.request,
					task:
						typeof record.request.task === "string"
							? redactSecretsInText(record.request.task)
							: record.request.task,
				}
			: record.request,
		args: Array.isArray(record.args)
			? record.args.map((arg) => (typeof arg === "string" ? redactSecretsInText(arg) : arg))
			: record.args,
		...(record.resultSummary !== undefined
			? { resultSummary: redactSecretsInText(record.resultSummary) }
			: {}),
		...(record.error !== undefined ? { error: redactSecretsInText(record.error) } : {}),
	};
}

export function writeSessionRecordAtomic(sessionPath: string, record: RunRecord): void {
	writeJsonAtomic(sessionPath, sanitizeRunRecordForDisk(record));
}

/** The profile's name goes into file names, and a project may choose it. */
export function generateRunId(profile: string): string {
	const now = new Date();
	const datePart = now.toISOString().replace(/[-:T]/g, "").slice(0, 14);
	const rand = Math.random().toString(36).slice(2, 6);
	const slug = profile.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 64);
	return `IDU-${datePart}-${slug}-${rand}`;
}

/** When a run started, taken from its id; empty for an id that does not say. */
function runStamp(runId: string): string {
	return /^IDU-(\d{14})-/.exec(runId)?.[1] ?? "";
}

function isPathInsideDir(dirPath: string, targetPath: string): boolean {
	const rel = relative(dirPath, targetPath);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function resolveSafeSessionPath(runId: string): string | null {
	if (typeof runId !== "string") return null;
	const trimmed = runId.trim();
	if (!trimmed || trimmed.startsWith(".") || /[\\/\0]/.test(trimmed) || trimmed.includes("..")) {
		return null;
	}
	const sessionsRoot = resolve(IDU_SESSIONS_DIR);
	const candidate = resolve(sessionsRoot, `${trimmed}.json`);
	if (dirname(candidate) !== sessionsRoot || basename(candidate) !== `${trimmed}.json`) {
		return null;
	}
	if (existsSync(candidate)) {
		try {
			const realRoot = realpathSync(sessionsRoot);
			const realTarget = realpathSync(candidate);
			if (!isPathInsideDir(realRoot, realTarget)) return null;
		} catch {
			return null;
		}
	}
	return candidate;
}

export function isSafeLogPath(logPath: string): boolean {
	if (typeof logPath !== "string" || !logPath.trim() || logPath.includes("\0")) return false;
	const allowedRoots = [IDU_LOGS_DIR, IDU_SESSIONS_DIR, IDU_HOME].map((dir) => resolve(dir));
	const target = resolve(logPath);
	if (!allowedRoots.some((root) => isPathInsideDir(root, target))) {
		return false;
	}
	if (existsSync(target)) {
		try {
			const realTarget = realpathSync(target);
			return allowedRoots.some((root) => existsSync(root) && isPathInsideDir(realpathSync(root), realTarget));
		} catch {
			return false;
		}
	}
	return true;
}

/**
 * What to do with requested MCP servers a stock capsule could not inject. They are refused rather than loading the
 * global collection, except when idu-pi moved the run to another CLI and the caller said they are optional: the capsule
 * already leaves them out, so the work goes on without them and the caller is told.
 */
export function missingMcpsDecision(params: { readonly missing: readonly string[]; readonly harness: string; readonly movedToAnotherCli: boolean; readonly optional: boolean }): { readonly refusal?: string; readonly note?: string } {
	if (params.missing.length === 0) return {};
	if (params.movedToAnotherCli && params.optional)
		return { note: `${params.harness} no tiene ${params.missing.join(", ")}: el agente empieza sin ${params.missing.length === 1 ? "ese servidor" : "esos servidores"}.` };
	return { refusal: `Stock capsule cannot selectively inject requested MCP(s) for harness "${params.harness}": ${params.missing.join(", ")}. Refusing to fall back to the global MCP collection.` };
}

/** The start of a run was cancelled in time: no process was started for it. */
export class RunStartCancelledError extends Error {
	public constructor() {
		super("Cancelled before it started.");
	}
}

/** Follows the start of a run, which can take long: an account or a version may be checked first. */
export interface RunStartControl {
	/** Once aborted, the run is not started, unless it already was. */
	readonly signal?: AbortSignal;
	/** Called as soon as the process of the run exists, before anything else can fail. */
	readonly onSpawn?: (runId: string) => void;
}

export class CrossCliProcessManager {
	private static instance: CrossCliProcessManager;

	private constructor() {
		ensureIduDirectories();
		try {
			sweepStaleRunTmp();
		} catch {
			// Best effort: stale run temp folders never block delegation.
		}
	}

	public static getInstance(): CrossCliProcessManager {
		if (!CrossCliProcessManager.instance) {
			CrossCliProcessManager.instance = new CrossCliProcessManager();
		}
		return CrossCliProcessManager.instance;
	}

	public async getCapabilities(options: {
		includeQuota?: boolean;
		freshQuota?: boolean;
		fleet?: string;
		projectPath?: string;
	} = {}): Promise<CapabilitiesResult> {
		const config = loadIduConfig();
		const effective = resolveEffectiveFleet({
			fleet: options.fleet,
			workingDir: options.projectPath,
		});
		const availableFleets = listFleets().map((f) => f.name);

		const installedClis = Object.entries(config.clis).map(([name, def]) => ({
			name,
			command: def.command,
			available: checkCliAvailable(def.command),
		}));

		const result: CapabilitiesResult = {
			installedClis,
			activeFleet: effective.fleetName,
			fleetSource: effective.source,
			availableFleets,
			profiles: effective.config.profiles,
			// Reported as always-on regardless of what ~/.idu/config.json holds.
			// Echoing the file here would let `idu status` print DISABLED while
			// delegation was still being refused, which is the kind of small lie
			// that turns into a real incident later.
			oneOrchestratorRule: {
				enabled: true,
				allowRecursiveDelegation: false,
				configurable: false,
			},
		};

		// Opt-in, and cached. Two of the quota sources run a model, so this is
		// never filled as a side effect of asking what the harness can do. Note
		// that "no probe" is not "no work": checkCliAvailable above shells out to
		// `where`/`which` for every configured CLI, which is a preexisting cost
		// of discovery and not part of the quota layer.
		if (options.includeQuota) {
			result.quota = await readQuotaSnapshots({ fresh: options.freshQuota === true });
		}

		return result;
	}

	public listSessions(): SessionTreeEntry[] {
		const tree = loadSessionTree();
		return Object.values(tree).sort(
			(a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime(),
		);
	}

	public async delegate(request: DelegateRequest, asyncExecution = false, start: RunStartControl = {}): Promise<DelegateResult> {
		const config = loadIduConfig();

		// 1. ONE ORCHESTRATOR RULE: refuse to delegate from inside a worker.
		//
		// This is a CONVENTION ENFORCED AGAINST MISTAKES, not a security
		// boundary, and the earlier comment here called it "fail-closed", which
		// was simply false. IDU_WORKER is an environment variable the worker
		// itself owns. It can unset it, set it to "false", or never propagate it,
		// and the guard cannot tell the difference. Measured on 2026-10-01: a
		// delegated Pi worker that ran `$env:IDU_WORKER="false"` before calling
		// this CLI spawned a nested worker, no complaint. Editing
		// ~/.idu/config.json used to switch the rule off outright, which is why
		// neither key is read here any more.
		//
		// What it does buy, which is worth having: a worker that has no idea it
		// inherited the marker cannot walk into a loop by accident, and the
		// refusal lands in the run log where a post-mortem can find it.
		//
		// The MCP filter hides the same tools, but it is not a second defence:
		// isWorkerProcess() in mcp-server.ts is this same predicate, so a worker
		// that clears the variable gets the full catalogue and calls through.
		// Both surfaces rest on one cooperative identity contract. SECURITY.md
		// carries the measured numbers.
		//
		// Closing this against a worker that controls its own shell means taking
		// authority away from that worker (a supervisor process with
		// authenticated IPC, or a separate OS user), not a sharper predicate
		// here. See SECURITY.md for the full list of what the loop costs.
		if (process.env.IDU_WORKER === "true") {
			throw new Error(
				`ONE ORCHESTRATOR RULE VIOLATION: Current process is already an active worker (IDU_RUN_ID: ${process.env.IDU_RUN_ID}). Recursive sub-delegation is disallowed.`,
			);
		}

		const lab = request.repo !== undefined;
		const ownProject = isOwnProject(request.repo);
		if (lab) request = prepareLabRequest(request);
		else if (request.tools !== undefined) throw new Error("tools solo sirve en el laboratorio: úsalo junto con repo.");

		// 2. Resolve the session owner BEFORE resolving the profile, so a
		// resume without an explicit --profile can inherit the session's own
		// profile instead of falling back to a global default that belongs to
		// a different harness.
		const workingDir = resolve(request.workingDir || process.cwd());
		const tree = loadSessionTree();

		// A Claude alias is persisted under its deterministic UUID, so looking up
		// the raw alias alone silently misses the session and drops profile
		// inheritance. Accept both spellings.
		const ownerEntry = findOwnerSessionEntry(tree, workingDir, request.sessionId);
		if (ownerEntry?.tier === "libre" || ownerEntry?.lab) {
			throw new Error("Esa sesión vivió en el laboratorio aislado y sus contenedores ya se borraron. Empieza una nueva con repo.");
		}

		// A session resumed by role stays with the slot that holds it.
		const role = request.profile.trim().toLowerCase();
		if (ROLE_NAMES.includes(role) && ownerEntry?.profile.startsWith(`${role}-`)) request = { ...request, profile: ownerEntry.profile };
		let profileName = request.profile;
		const resolution = resolveSessionProfile(request.profile, ownerEntry, {
			profileExplicit: request.profileExplicit,
			fork: request.fork,
		});
		profileName = resolution.profileName;

		// 3. Validate profile against active/requested fleet (supporting legacy aliases cleanly)
		// 3b. DATA TIER GATE: pick the fleet whose models may see this task's data,
		// or refuse. A resumed, forked or child session keeps its tier, because a
		// bare "continue" carries none of the words that made it critical.
		const routing = routeFleetByTier({
			task: request.task,
			profileName,
			fleet: request.fleet,
			workingDir,
			contextFiles: request.contextFiles,
			sessionTier: () => findSessionTier(tree, [request.sessionId, request.parentSessionId]),
			isolated: lab ? (ownProject ? "project" : "public") : undefined,
		});
		const effectiveFleet = routing.effective;
		if (routing.tier) {
			console.error(`[info] nivel de datos "${routing.tier}": ${routing.reason}.`);
		}
		const resolvedAgent = resolveDelegationSlot(effectiveFleet.config.profiles, profileName);
		if (!resolvedAgent) {
			const loc =
				effectiveFleet.fleetName === "default"
					? "~/.idu/profiles.json"
					: `fleet "${effectiveFleet.fleetName}" (${effectiveFleet.filePath})`;
			throw new Error(
				`Profile "${profileName}" not found in ${loc}. Available profiles: ${Object.keys(effectiveFleet.config.profiles).join(", ")}. A role alone also works: ${ROLE_NAMES.join(", ")}.`,
			);
		}
		if (resolvedAgent.aliasedFrom) {
			console.error(
				`[info] alias "${resolvedAgent.aliasedFrom}" resolved to canonical slot "${resolvedAgent.resolvedName}" (fleet "${effectiveFleet.fleetName}").`,
			);
			profileName = resolvedAgent.resolvedName;
		}
		// The lab has no time caps, and the record must say so: getStatus reads them too.
		let profile: IduProfile = lab
			? { ...resolvedAgent.profile, permissions: "read-only", streams: false, timeoutMs: 0, idleTimeoutMs: 0, hardCapMs: 0 }
			: resolvedAgent.profile;
		const labRefusal = lab ? labSlotRefusal(profile, ownProject) : null;
		if (labRefusal) {
			throw new Error(`Delegación bloqueada: ${labRefusal} (flota "${effectiveFleet.fleetName}", agente "${profileName}").`);
		}
		if (resolution.inherited) {
			console.error(
				`[info] resuming session "${request.sessionId}" without --profile: inheriting its profile "${profileName}" (harness "${profile.harness}") over the default "${request.profile}".`,
			);
		}

		// 3c. AVAILABILITY: leave an account that is spent or blocked before paying
		// for its failure. A session stays with the CLI that holds it.
		let fallback: string | undefined;
		if (!lab && !request.sessionId && !request.parentSessionId && !isNoRulesActive({ noRules: request.noRules })) {
			const choice = await chooseAvailableSlot({
				profiles: effectiveFleet.config.profiles,
				profileName,
				tier: routing.tier,
				// A run that carries servers of its own, such as PODA's armario, is better on a CLI that can take them.
				...(request.extraMcps && Object.keys(request.extraMcps).length > 0 ? { prefer: (slot: IduProfile) => takesExtraMcps(slot.harness) } : {}),
				problemOf: (name, slot) =>
					slotProblem(name, slot, () => {
						const built = buildWorkerArgs(slot, "version", [], config, { allowEngramWrite: false });
						const cli = unwrapCmdExecutable(built.command, built.args);
						return captureCliFingerprint(cli.command, cli.args, { skipVersionProbe: false }).cliVersion;
					}),
			}).catch(() => null); // A check that fails never stops a delegation.
			if (choice?.refusal) throw new Error(choice.refusal);
			if (choice?.fallback) {
				({ profileName, profile, fallback } = choice);
				console.error(`[info] cambio de agente ${fallback}.`);
			}
		}

		// 3d. EFFORT: an effort the model lacks ends the run at once, so it is fitted first.
		const fitted = await fitOpenCodeEffort(profile, { command: config.clis.opencode?.command ?? "opencode" });
		profile = fitted.profile;
		if (fitted.note) console.error(`[info] ${fitted.note}.`);

		// 4. SDD WORK UNIT IMPLEMENTATION GUARD: Enforce local implementation ownership
		if (profile.permissions === "workspace") {
			const sddCheck = checkActiveSddAttempt(workingDir, request.task);
			if (sddCheck.blocked) {
				throw new Error(
					`SDD WORK UNIT IMPLEMENTATION VIOLATION: ${sddCheck.reason} Delegating workspace mutation (profile: "${profileName}") to an external CLI worker is blocked. Primary implementation must be performed locally by the active orchestrator or local SDD phase subagents (sdd-apply). Use read-only/advisory profiles (e.g. "arch-1" or "audit-1") for external review.`,
				);
			}
		}

		// 5. Resolve session continuity and hierarchy (The Universal Triad: id / resume / fork)

		let requestedSessionId = request.sessionId?.trim();
		let parentSessionId = request.parentSessionId?.trim();
		let isResumed = false;
		let effectiveSessionId: string;

		const isClaude = profile.harness === "claude" || profile.harness === "claude-code";

		if (requestedSessionId) {
			// For Claude, session ID must be a valid UUID v4; if alias given, map deterministically
			if (isClaude && !isUuid(requestedSessionId)) {
				requestedSessionId = aliasToUuid(requestedSessionId);
			}
			if (isClaude && parentSessionId && !isUuid(parentSessionId)) {
				parentSessionId = aliasToUuid(parentSessionId);
			}

			const sessionKey = getSessionKey(workingDir, requestedSessionId);
			const sessionExists = Boolean(tree[sessionKey]);

			if (request.fork) {
				// Fork: Create a new session branching from requestedSessionId
				parentSessionId = requestedSessionId;
				effectiveSessionId = isClaude
					? randomUUID()
					: `fork-${requestedSessionId.slice(0, 8)}-${randomUUID().slice(0, 6)}`;
				isResumed = false;
			} else if (sessionExists) {
				// Resume: Continue existing conversation in workingDir
				effectiveSessionId = requestedSessionId;
				isResumed = true;
			} else {
				// New session with user-specified or pre-allocated UUID
				effectiveSessionId = requestedSessionId;
				isResumed = false;
			}
		} else {
			// Fresh session: generate new UUID v4
			effectiveSessionId = randomUUID();
			isResumed = false;
		}

		// 6. Resolve native CLI session IDs if present (e.g. OpenCode ses_... IDs)
		// An alias may be stored under its UUID by the CLI that owns the session.
		const existingEntry = findOwnerSessionEntry(tree, workingDir, requestedSessionId);
		const nativeSessionId = existingEntry?.nativeSessionId;

		// 6b. Session affinity guard (Option A).
		// A session is owned by the harness that created it. Resuming it
		// under a different harness silently drops the native session id and
		// inflates the turn count, which is how a run against the wrong CLI
		// ends up reported as a real conversational turn. Refused BEFORE
		// spawn, so nothing is billed and no state is written.
		const affinityError = checkSessionHarnessAffinity(
			existingEntry,
			requestedSessionId ?? "",
			{ harness: profile.harness, profileName },
			request.force,
		);
		if (affinityError) {
			throw new Error(affinityError);
		}
		if (
			existingEntry?.harness &&
			profile.harness &&
			existingEntry.harness !== profile.harness &&
			request.force
		) {
			console.error(
				`[warn] --force: resuming session "${requestedSessionId}" (harness "${existingEntry.harness}") under a different harness "${profile.harness}". Native session continuity is lost.`,
			);
		}

		let parentNativeSessionId: string | undefined;
		if (parentSessionId) {
			parentNativeSessionId = findOwnerSessionEntry(tree, workingDir, parentSessionId)?.nativeSessionId;
		}

		// 7. Build command line with session flags
		const allowEngramWrite = request.allowEngramWrite === true;
		const canonicalHarness = canonicalHarnessName(profile.harness.trim().toLowerCase());
		let baseTask = request.task;
		// For shell-less read-only workers (`pi` / `gentle-shell`), auto-inject
		// compact host-side git metadata ($0) when the task mentions git/commits
		// so they never burn 500k+ tokens manually parsing `.git/logs/HEAD`.
		if (
			profile.permissions !== "workspace" &&
			(canonicalHarness === "pi" || canonicalHarness === "gentle-shell") &&
			!baseTask.includes("Git Context (host-provided") &&
			/\b(?:commit|merge|diff|branch|rama|git\s+show|[0-9a-f]{7,40})\b/i.test(baseTask)
		) {
			const gitCtx = collectBoundedGitContext(workingDir, baseTask);
			if (gitCtx) {
				baseTask = `${baseTask}\n\n${gitCtx}`;
			}
		}
		const effectiveTask = lab
			? buildLabTask(request.repo!, request.task)
			: !allowEngramWrite && !baseTask.includes("[IDU Memory Policy]")
				? `${baseTask}\n\n${WORKER_ENGRAM_READONLY_DIRECTIVE}`
				: baseTask;
		const runId = generateRunId(fallback ? profileName : request.profile);
		const stockMode = Boolean(request.stock || (request.allowedMcps && request.allowedMcps.length > 0));
		let capsule: PreparedWorkerCapsule | undefined;
		if (stockMode) {
			const extraMcps = request.extraMcps
				? Object.fromEntries(Object.entries(request.extraMcps).map(([name, launch]) => [name, { command: launch.command, args: launch.args, ...(launch.preapproved ? { preapproved: true } : {}) }]))
				: undefined;
			capsule = prepareWorkerCapsule({
				harness: canonicalHarness,
				runId,
				allowedMcps: request.allowedMcps,
				allowEngramWrite,
				...(extraMcps ? { extraMcps } : {}),
			});
			if (capsule.manifest.isolation === "unsupported") {
				cleanupWorkerCapsule(capsule.capsuleDir);
				throw new Error(
					`Stock capsule (--stock) is not supported for harness "${canonicalHarness}". Supported: codex, claude, pi, gentle-shell, opencode, antigravity, mcode, kimi, qwen, commandcode (partial).`,
				);
			}
			const missing = missingMcpsDecision({ missing: capsule.manifest.missingMcps, harness: canonicalHarness, movedToAnotherCli: Boolean(fallback), optional: Boolean(request.optionalMcps) });
			if (missing.refusal) {
				cleanupWorkerCapsule(capsule.capsuleDir);
				throw new Error(missing.refusal);
			}
			if (missing.note) console.error(`[info] ${missing.note}`);
			if (
				capsule.mcpConfigPath &&
				(canonicalHarness === "pi" || canonicalHarness === "gentle-shell") &&
				!findPiMcpAdapterPath()
			) {
				const servers = capsule.manifest.resolvedMcps;
				console.error(
					`[info] pi-mcp-adapter no est� instalado: ${canonicalHarness} empieza sin ${servers.length ? servers.join(", ") : "los MCP de la c�psula"} (--no-mcp).`,
				);
			}
		}

		let readOnlyEngramMcpPath: string | undefined;
		let enforceCodexEngramReadOnly = false;
		if (!allowEngramWrite && !stockMode) {
			if (canonicalHarness === "pi" || canonicalHarness === "gentle-shell") {
				try {
					readOnlyEngramMcpPath =
						buildPiReadOnlyEngramMcpConfig({ harness: canonicalHarness }) ?? undefined;
				} catch {
					// Best-effort: `--exclude-tools` and policy directive still apply.
				}
			} else if (canonicalHarness === "codex") {
				enforceCodexEngramReadOnly = hasCodexEngramServer();
			}
		}
		let command: string;
		let args: string[];
		try {
			const { command: rawCommand, args: rawArgs } = buildWorkerArgs(
				profile,
				effectiveTask,
				request.contextFiles,
				config,
				{
					sessionId: effectiveSessionId,
					parentSessionId,
					nativeSessionId,
					parentNativeSessionId,
					isResumed,
					fork: Boolean(request.fork),
					allowEngramWrite,
					readOnlyEngramMcpPath,
					enforceCodexEngramReadOnly,
					stock: stockMode,
					workingDir,
					capsuleMcpConfigPath: capsule?.mcpConfigPath,
					capsuleConfigPath: capsule?.capsuleConfigPath,
					capsuleSkillsDir: capsule?.capsuleSkillsDir,
					capsuleAgyGeminiDir: capsule?.capsuleAgyGeminiDir,
					capsuleAllowedMcps: capsule?.capsuleAllowedMcps,
					capsuleCodexMcpOverrides: capsule?.codexMcpOverrides,
					...(request.extraMcps ? { extraReadOnlyTools: Object.values(request.extraMcps).flatMap((launch) => launch.tools ?? []) } : {}),
				},
			);
			const unwrapped = lab
				? { command: process.execPath, args: [join(dirname(getRunnerScriptPath()), "lab-runner.js"), runId, ownProject ? workingDir : request.repo!, request.tools ?? "", canonicalHarness, ...rawArgs] }
				: unwrapCmdExecutable(rawCommand, rawArgs);
			command = unwrapped.command;
			args = unwrapped.args;
		} catch (buildErr) {
			cleanupWorkerCapsule(capsule?.capsuleDir);
			throw buildErr;
		}

		const startedAt = new Date().toISOString();
		const logPath = join(IDU_LOGS_DIR, `${runId}.log`);
		const sessionPath = join(IDU_SESSIONS_DIR, `${runId}.json`);
		const pidPath = join(IDU_RUNTIME_DIR, `${runId}.pid`);
		const runnerPidPath = join(IDU_RUNTIME_DIR, `${runId}.runner.pid`);
		const specPath = join(IDU_RUNTIME_DIR, `${runId}.spec.json`);

		const record: RunRecord = {
			runId,
			sessionId: effectiveSessionId,
			parentSessionId,
			isResumed,
			request: {
				...request,
				workingDir,
				profile: profileName,
				fleet: effectiveFleet.fleetName,
			},
			...(routing.tier ? { tier: routing.tier, tierReason: routing.reason } : {}),
			...(fallback ? { fallback } : {}),
			...(fitted.note ? { effortNote: fitted.note } : {}),
			...(lab ? { notice: ownProject ? ATTACK_NOTICE : LAB_NOTICE } : {}),
			profile,
			command,
			args,
			status: "running",
			exitCode: null,
			startedAt,
			logPath,
		};

		// Fast, cached, best-effort machine admission. This is advisory only: it
		// never refuses or alters the delegation contract, and it is skipped when
		// no cached snapshot exists (mock/test mode) or when explicitly disabled.
		try {
			const admission = evaluateDelegationAdmission({
				profileName,
				requestedWorkers: 1,
			});
			if (admission) record.admission = admission;
		} catch {
			/* admission is advisory and must never break delegation */
		}
		if (capsule) {
			record.capsule = capsule.manifest;
		}

		// 7.5 Pre-run SHA256 binary canary (fires at most 1 minimal probe ONLY when
		// a CLI binary's SHA256 actually changes) + TTL remediation evaluation
		// (fail-open; bypassed completely by --no-rules / IDU_NO_RULES=1).
		const noRules = isNoRulesActive({ noRules: request.noRules });
		const baseTimeoutMs = request.timeoutMs ?? profile.timeoutMs ?? config.defaultTimeoutMs;
		const cliFp = captureCliFingerprint(command, args, { skipVersionProbe: false });

		// An account already waiting is not asked again: the run is refused below, and a probe would only lengthen its wait.
		let accountWaiting = false;
		try {
			const breakers = loadRemediations().doc.accountBreakers;
			accountWaiting = Boolean(breakers[resolveAccountKey(profile)] ?? breakers[resolveModelKey(profile)]);
		} catch {
			/* fail-open */
		}
		if (
			!noRules &&
			!lab &&
			!accountWaiting &&
			!start.signal?.aborted &&
			cliFp.cliBinarySha256 &&
			process.env.IDU_SKIP_VERSION_CANARY !== "1" &&
			process.env.NODE_ENV !== "test"
		) {
			try {
				await checkAndRunVersionCanary({
					harness: canonicalHarness,
					fingerprint: cliFp,
					canaryProbe: async ({ prompt }) => {
						const canaryBuilt = buildWorkerArgs(
							{ ...profile, permissions: "read-only" },
							prompt,
							[],
							config,
							{ allowEngramWrite: false },
						);
						const unwrapped = unwrapCmdExecutable(canaryBuilt.command, canaryBuilt.args);
						return await new Promise((resolveProbe) => {
							let out = "";
							let done = false;
							const probeChild = spawn(unwrapped.command, unwrapped.args, {
								cwd: workingDir,
								env: {
									...process.env,
									IDU_WORKER: "true",
									IDU_ALLOW_DELEGATION: "false",
									IDU_NO_RULES: "1",
									IDU_WORKER_ENGRAM_WRITE: "false",
									ENGRAM_READ_ONLY: "1",
								},
								stdio: ["ignore", "pipe", "pipe"],
								shell: false,
								windowsHide: true,
							});
							const timer = setTimeout(() => {
								if (done) return;
								done = true;
								try {
									if (probeChild.pid) killProcessTree(probeChild.pid, "version canary timeout");
								} catch {
									/* best effort */
								}
								resolveProbe({ stdout: out, exitCode: null, error: "Version canary timed out after 30s" });
							}, 30_000);
							probeChild.stdout?.on("data", (chunk: Buffer) => {
								out += chunk.toString("utf8");
							});
							probeChild.on("error", (err) => {
								if (done) return;
								done = true;
								clearTimeout(timer);
								resolveProbe({ stdout: out, exitCode: null, error: err.message });
							});
							probeChild.on("close", (code) => {
								if (done) return;
								done = true;
								clearTimeout(timer);
								resolveProbe({ stdout: out, exitCode: code });
							});
						});
					},
					onQuarantineNeeded: (ev) => {
						openVersionQuarantine({
							harness: ev.harness,
							cliVersion: ev.cliVersion,
							cliBinarySha256: ev.cliBinarySha256,
							errorClass: ev.errorClass,
							reason: ev.reason,
						});
					},
					onCanaryPassed: (ev) => {
						releaseHarnessQuarantines(ev.harness);
					},
					// Out of quota or logged out: the account waits, and the other accounts on this CLI keep working.
					onAccountProblem: (ev) => {
						// A bare 403 may be this profile's own setup: only an error that names the model makes that model wait.
						if (ev.errorClass === "MODEL_NOT_IN_PLAN" && !namesModelProblem(ev.reason)) return;
						openAccountBreaker({
							accountKey: ev.errorClass === "MODEL_NOT_IN_PLAN" ? resolveModelKey(profile) : resolveAccountKey(profile),
							errorClass: ev.errorClass,
							reason: `${ev.errorClass} observed by the version canary of ${ev.harness}: ${ev.reason}`.slice(0, 500),
							...(ev.errorClass === "QUOTA_EXHAUSTED" && /\b(?:week|month)ly\b/i.test(ev.reason) ? { retryAfterMs: ACCOUNT_BREAKER_MAX_MS } : {}),
						});
					},
				});
			} catch {
				/* fail-open: canary infrastructure errors never break normal delegation */
			}
		}

		const remediationVerdict = evaluateRemediationsForDispatch({
			profileName,
			profile,
			cliVersion: cliFp.cliVersion,
			baseTimeoutMs,
			floorTimeoutMs: profile.timeoutMs ?? config.defaultTimeoutMs,
			hardMaxTimeoutMs: profile.hardCapMs ?? undefined,
			noRules,
		});
		if (remediationVerdict.blockedBy) {
			cleanupWorkerCapsule(capsule?.capsuleDir);
			const b = remediationVerdict.blockedBy;
			const label =
				b.kind === "account_breaker"
					? `Account circuit breaker "${b.accountKey}"`
					: `CLI version quarantine "${b.harness}@${b.cliVersion}"`;
			throw new Error(
				`${label} is active until ${b.expiresAt}: ${b.reason}. Re-run with --no-rules (or IDU_NO_RULES=1) to bypass.`,
			);
		}
		record.activeRuleSetHash = remediationVerdict.activeRuleSetHash;
		if (remediationVerdict.matchedRuleIds.length > 0) {
			record.matchedRuleIds = remediationVerdict.matchedRuleIds;
		}

		// 8. Acquire session concurrency lock (prevent race conditions on the same session in workingDir)
		let sessionLock: ReturnType<typeof acquireSessionLock>;
		try {
			sessionLock = acquireSessionLock(effectiveSessionId, workingDir, process.pid);
		} catch (lockErr) {
			cleanupWorkerCapsule(capsule?.capsuleDir);
			throw lockErr;
		}

		// 9. Setup environment overrides with ONE ORCHESTRATOR RULE markers
		const runnerEnv: Record<string, string> = {
			...(capsule?.envOverrides ?? {}),
			IDU_WORKER: "true",
			IDU_PARENT: request.parentOrchestrator || "idu-router",
			IDU_ALLOW_DELEGATION: "false",
			IDU_WORKER_ENGRAM_WRITE: allowEngramWrite ? "true" : "false",
			...(!allowEngramWrite ? { ENGRAM_READ_ONLY: "1" } : {}),
			...(noRules ? { IDU_NO_RULES: "1" } : {}),
			IDU_RUN_ID: runId,
			IDU_PROFILE: profileName,
			IDU_FLEET: effectiveFleet.fleetName,
			IDU_SESSION_ID: effectiveSessionId,
		};

		const effectiveTimeoutMs = request.timeoutMs ?? remediationVerdict.effectiveTimeoutMs;
		const effectiveIdleTimeoutMs = profile.idleTimeoutMs ?? (profile.streams ? 300_000 : 0);
		// Shared with getStatus on purpose: the reader and the runner must agree
		// on what the cap is, or reading a run can end it.
		const effectiveHardCapMs = resolveHardCapMs({
			requestTimeoutMs: request.timeoutMs,
			profileHardCapMs: profile.hardCapMs,
			profileTimeoutMs: effectiveTimeoutMs,
		});
		const startupGraceMs = profile.startupGraceMs ?? Math.max(effectiveIdleTimeoutMs, STARTUP_GRACE_MS);

		// 10. Build runner spec
		const spec: RunnerSpec = {
			runId,
			sessionId: effectiveSessionId,
			parentSessionId,
			harness: profile.harness,
			command,
			args,
			workingDir,
			env: runnerEnv,
			logPath,
			sessionPath,
			pidPath,
			runnerPidPath,
			specPath,
			lockPath: sessionLock.lockPath,
			lockToken: sessionLock.token,
			startedAt,
			timeoutMs: effectiveTimeoutMs,
			idleTimeoutMs: effectiveIdleTimeoutMs,
			hardCapMs: effectiveHardCapMs,
			startupGraceMs,
			streams: profile.streams,
			verbose: request.verbose,
			noRules,
			...(lab ? { lab } : {}),
			...(capsule?.capsuleDir ? { capsuleDir: capsule.capsuleDir } : {}),
		};

		// 11. Spawn detached runner daemon. Until it runs, only this process can free
		// the session, so every failure from here on releases the lock.
		const runnerScript = getRunnerScriptPath();
		let runnerProcess: ChildProcess;
		try {
			ensureIduDirectories();
			writeJsonAtomic(specPath, spec);
			writeSessionRecordAtomic(sessionPath, record);
			if (start.signal?.aborted) throw new RunStartCancelledError();
			runnerProcess = spawn(process.execPath, [runnerScript, "--spec", specPath], {
				cwd: workingDir,
				detached: true,
				stdio: "ignore",
				windowsHide: true,
			});
			// A failed start is told by an event, and an event nobody hears ends idu-pi.
			// Never wait after a good start: the record below must be written before the runner writes its own.
			if (!runnerProcess.pid) {
				const reason = await new Promise<Error>((done) => runnerProcess.once("error", done));
				throw existsSync(workingDir) ? reason : new Error(`No pude empezar: la carpeta ${workingDir} no existe.`);
			}
			runnerProcess.unref();
			start.onSpawn?.(runId);
		} catch (spawnErr) {
			cleanupWorkerCapsule(capsule?.capsuleDir);
			try {
				unlinkSync(specPath);
			} catch {
				/* best effort */
			}
			sessionLock.release();
			record.status = "failed";
			record.error = errorMessage(spawnErr);
			record.completedAt = new Date().toISOString();
			writeSessionRecordAtomic(sessionPath, record);
			throw spawnErr;
		}

		record.runnerPid = runnerProcess.pid;
		writeSessionRecordAtomic(sessionPath, record);
		if (runnerProcess.pid) {
			sessionLock.updatePid?.(runnerProcess.pid);
		}

		if (asyncExecution) {
			return {
				runId,
				sessionId: effectiveSessionId,
				parentSessionId,
				isResumed,
				fleet: effectiveFleet.fleetName,
				...(routing.tier ? { tier: routing.tier, tierReason: routing.reason } : {}),
				...(fallback ? { fallback } : {}),
				profile: profileName,
				harness: profile.harness,
				model: profile.model,
				status: "running",
				exitCode: null,
				summary: "Worker started in background.",
				startedAt,
				logPath,
				...(capsule ? { capsule: capsule.manifest } : {}),
			};
		}

		const waitTimeout = (effectiveHardCapMs > 0 ? effectiveHardCapMs : effectiveTimeoutMs) || DEFAULT_DELEGATE_TIMEOUT_MS;
		const result = await this.waitForCompletion(runId, waitTimeout, request.verbose);
		return result || this.buildResult(record, "", "", Boolean(request.verbose));
	}

	public getStatus(runId: string): RunRecord | null {
		const sessionPath = resolveSafeSessionPath(runId);
		if (!sessionPath || !existsSync(sessionPath)) return null;

		let record: RunRecord | null = null;
		try {
			record = JSON.parse(readFileSync(sessionPath, "utf8")) as RunRecord;
		} catch {
			return null;
		}
		if (record && typeof record.runId === "string" && record.runId.trim() && record.runId !== runId.trim()) {
			return null;
		}

		// One clock reading and one cap for the whole function. Sampling `now`
		// twice could let the recovery gate and the health block disagree across
		// a cap boundary, producing a record that says `running` and
		// `interrupted` at the same time.
		const observedAt = Date.now();
		const startTime = record ? new Date(record.startedAt).getTime() : NaN;
		const capMs = record
			? resolveHardCapMs({
					requestTimeoutMs: record.request?.timeoutMs,
					profileHardCapMs: record.profile?.hardCapMs,
					profileTimeoutMs: record.profile?.timeoutMs,
				})
			: 0;
		// isFinite matters: a corrupt or future startedAt yields a negative
		// elapsed time, and that must never read as "past the cap".
		const pastCap = capMs > 0 && Number.isFinite(startTime) && observedAt - startTime > capMs;

		if (record && (record.status === "running" || record.status === "pending")) {
			const runnerAlive = record.runnerPid ? isProcessAlive(record.runnerPid) : false;
			const workerAlive = record.pid ? isProcessAlive(record.pid) : false;
			const anyPidRecorded = Boolean(record.runnerPid || record.pid);
			// A run that never recorded a pid produced no evidence of death, and the
			// old gate demanded a pid before it would look at anything, so such a
			// record stayed `running` forever. Measured: one from 63 hours earlier,
			// with no pid and no log left, still claimed to be running. The clock is
			// the only signal available for that case, exactly as it is for health.

			// One rule, matching the one health already uses. Past the cap the clock
			// decides on its own: the runner enforces that cap, so a run beyond it
			// cannot still be working, and pids that survive are somebody else
			// entirely. Inside the cap, every recorded pid gone is positive
			// evidence of death. A run with no pid at all inside the cap is the one
			// case left open, and it is left open on purpose: absence of evidence
			// is not evidence of death.
			const unreconcilable = pastCap || (anyPidRecorded && !runnerAlive && !workerAlive);
			if (unreconcilable) {
				let recoveredCode: number | null = null;
				let logText = "";
				if (isSafeLogPath(record.logPath) && existsSync(record.logPath)) {
					try {
						logText = readFileSync(record.logPath, "utf8");
						const match = logText.match(/=== PROCESS CLOSED WITH CODE (\d+|null) ===/);
						if (match) {
							recoveredCode = match[1] === "null" ? 1 : parseInt(match[1], 10);
						}
					} catch {
						// best effort
					}
				}

				if (recoveredCode !== null) {
					record.exitCode = recoveredCode;
					const recoveredOutcome = extractSummaryOutcome(logText, record.profile?.harness || "", {
						task: record.request?.task,
					});
					const clean = redactSecretsInText(recoveredOutcome.summary);
					if (recoveredOutcome.protocolError) {
						const safeProtoErr = redactSecretsInText(recoveredOutcome.protocolError);
						record.status = "failed";
						record.anomalyCode = recoveredOutcome.anomalyCode;
						record.error = record.error ? `${record.error}; ${safeProtoErr}` : safeProtoErr;
						record.resultSummary = clean || safeProtoErr;
					} else if (recoveredCode === 0 && recoveredOutcome.emptyOutput) {
						const emptyMsg = "Worker exited 0 without producing any assistant output";
						record.status = "failed";
						record.anomalyCode = "EMPTY_TERMINAL_RESULT";
						record.error = record.error || emptyMsg;
						record.resultSummary = emptyMsg;
					} else {
						record.status = recoveredCode === 0 ? "completed" : "failed";
						record.resultSummary = redactSecretsInText(describeOutcome(recoveredOutcome)) || `Process exited with code ${recoveredCode}`;
						if (recoveredOutcome.incomplete) record.incomplete = true;
					}
					// Persist usage here too, not only in buildResult. This is the
					// recovery path for a worker that died before the normal
					// completion handler ran, and without it the numbers would
					// only exist for runs that finished cleanly.
					const recoveredUsage = extractUsage(logText, record.profile?.harness || "");
					if (recoveredUsage.captured) record.usage = recoveredUsage;
				} else {
					record.status = "failed";
					// Say which of the two cases this was. "Unexpectedly" is honest for a
					// worker whose processes vanished, and vague for a record that never
					// had a pid to lose; conflating them is the same kind of imprecision
					// this recovery path exists to remove.
					record.error = record.error
						|| (pastCap
							? "Run is past its hard cap and left no exit marker behind"
							: "Worker process terminated unexpectedly");
				}
				record.completedAt = record.completedAt || new Date().toISOString();
				writeSessionRecordAtomic(sessionPath, record);
			}
		}

		if (record) {
			const now = observedAt;
			record.elapsedMs = (record.completedAt ? new Date(record.completedAt).getTime() : now) - startTime;
			if (record.lastActivityAt) {
				record.secondsSinceLastActivity = Math.round((now - new Date(record.lastActivityAt).getTime()) / 1000);
			}
			if (record.status === "running") {
				// Two independent signals, because neither one alone is sound.
				//
				// Log silence is not death. `lastActivityAt` only advances when
				// the log grows, and a worker streaming a reasoning model can emit
				// nothing for many minutes while it genuinely works. That is why
				// `idle_warning` was removed as a verdict instead of kept.
				//
				// Process liveness is not identity either, which is the harder
				// lesson. Windows recycles pids aggressively and low numbers land
				// on long-lived system processes. Measured on 2026-10-02: a run
				// from 159 hours earlier reported running and healthy because its
				// recorded pids 1200 and 4780 were by then csrss and svchost. A
				// live pid is evidence that *something* holds that number, not
				// that the worker we started still does.
				//
				// The clock is what holds. A worker cannot outrun the cap its own
				// profile sets, and that check needs no pid at all, so it decides
				// alone once the cap is passed. Pids are consulted only while the
				// run is still inside its cap, where a match means something.
				let alive = false;
				if (!pastCap) {
					alive =
						(record.runnerPid ? isProcessAlive(record.runnerPid) : false) ||
						(record.pid ? isProcessAlive(record.pid) : false);
				}
				// Past the cap nothing but the clock is trusted. Inside the cap a
				// recorded pid set that is entirely gone is positive evidence of
				// death, while a record carrying no pid at all is missing evidence,
				// not a dead worker, and keeps whatever its author claimed.
				const anyPidRecorded = Boolean(record.runnerPid || record.pid);
				const dead = pastCap || (anyPidRecorded && !alive);
				record.health = dead ? "interrupted" : "healthy";
			} else if (record.status === "completed") {
				record.health = "completed";
			} else if (record.status === "pending") {
				// A run that has not started yet is neither finished nor broken, and
				// falling through to `interrupted` is how a queued worker got
				// reported as a dead one. Found by adversarial review.
				record.health = "pending";
			} else {
				record.health = "interrupted";
			}
		}

		return record ? sanitizeRunRecordForDisk(record) : record;
	}

	public getResult(runId: string, verbose = false): DelegateResult | null {
		const status = this.getStatus(runId);
		if (!status) return null;

		let stdout = "";
		let stderr = "";
		if (isSafeLogPath(status.logPath) && existsSync(status.logPath)) {
			stdout = redactSecretsInText(readFileSync(status.logPath, "utf8"));
		}

		return this.buildResult(status, stdout, stderr, verbose);
	}

	public async waitForCompletion(
		runId: string,
		timeoutMs = DEFAULT_DELEGATE_TIMEOUT_MS,
		verbose = false,
	): Promise<DelegateResult | null> {
		const start = Date.now();
		const boundedTimeout = Math.max(0, timeoutMs);
		while (Date.now() - start < boundedTimeout) {
			const status = this.getStatus(runId);
			if (!status) return null;
			if (status.status !== "running" && status.status !== "pending") {
				return this.getResult(runId, verbose);
			}
			const remaining = boundedTimeout - (Date.now() - start);
			if (remaining <= 0) break;
			await new Promise((r) => setTimeout(r, Math.min(1_500, remaining)));
		}
		const current = this.getStatus(runId);
		if (!current) return null;
		if (current.status === "running" || current.status === "pending") {
			const res = verbose
				? this.getResult(runId, true)
				: this.buildResult(current, "", "", false);
			if (!res) return null;
			res.stillRunning = true;
			res.waitTimedOut = true;
			res.health = current.health;
			if (!verbose) {
				res.summary = `Worker is still ${current.status}.`;
			}
			return res;
		}
		return this.getResult(runId, verbose);
	}

	/**
	 * Waits in a bounded slice across multiple run IDs and returns as soon as
	 * ANY worker reaches a terminal status (or when `timeoutMs` expires).
	 */
	public async waitForAnyCompletion(
		runIds: readonly string[],
		timeoutMs = DEFAULT_DELEGATE_TIMEOUT_MS,
		verbose = false,
	): Promise<{
		completed: DelegateResult[];
		running: Array<{
			runId: string;
			profile: string;
			status: RunRecord["status"];
			health?: RunRecord["health"];
			durationMs: number;
			lastActivityAt?: string;
			bytesEmitted?: number;
		}>;
		notFound: string[];
		stillRunningCount: number;
		waitTimedOut: boolean;
	}> {
		const uniqueIds = [...new Set(runIds.map((id) => id.trim()).filter(Boolean))];
		const start = Date.now();
		const boundedTimeout = Math.max(0, timeoutMs);

		const snapshot = () => {
			const completed: DelegateResult[] = [];
			const running: Array<{
				runId: string;
				profile: string;
				status: RunRecord["status"];
				health?: RunRecord["health"];
				durationMs: number;
				lastActivityAt?: string;
				bytesEmitted?: number;
			}> = [];
			const notFound: string[] = [];

			for (const id of uniqueIds) {
				const st = this.getStatus(id);
				if (!st) {
					notFound.push(id);
					continue;
				}
				if (st.status !== "running" && st.status !== "pending") {
					const res = this.getResult(id, verbose);
					if (res) completed.push(res);
					continue;
				}
				const startedMs = new Date(st.startedAt).getTime();
				running.push({
					runId: st.runId,
					profile: st.request?.profile || "unknown",
					status: st.status,
					...(st.health ? { health: st.health } : {}),
					durationMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0,
					...(st.lastActivityAt ? { lastActivityAt: st.lastActivityAt } : {}),
					...(st.bytesEmitted !== undefined ? { bytesEmitted: st.bytesEmitted } : {}),
				});
			}
			return { completed, running, notFound };
		};

		for (;;) {
			const cur = snapshot();
			if (cur.completed.length > 0 || cur.running.length === 0) {
				return {
					...cur,
					stillRunningCount: cur.running.length,
					waitTimedOut: false,
				};
			}
			const remaining = boundedTimeout - (Date.now() - start);
			if (remaining <= 0) {
				return {
					...cur,
					stillRunningCount: cur.running.length,
					waitTimedOut: true,
				};
			}
			await new Promise((r) => setTimeout(r, Math.min(1_500, remaining)));
		}
	}

	private buildResult(
		record: RunRecord,
		stdout: string,
		stderr: string,
		verbose = false,
	): DelegateResult {
		const safeStdout = redactSecretsInText(stdout);
		const safeStderr = redactSecretsInText(stderr);
		const start = new Date(record.startedAt).getTime();
		const end = record.completedAt ? new Date(record.completedAt).getTime() : Date.now();
		const rawSummary = record.resultSummary || extractCleanSummary(safeStdout, record.profile.harness);
		const cleanSummary = redactSecretsInText(rawSummary);
		const safeError = record.error ? redactSecretsInText(record.error) : undefined;
		const interrupted = record.status === "timeout" || record.status === "failed";
		const isPartial = (interrupted || record.incomplete === true) && Boolean(cleanSummary);

		let summaryText = cleanSummary || safeError || `Worker status: ${record.status}`;
		if (interrupted && safeError && cleanSummary) {
			summaryText = `[${record.status.toUpperCase()}: ${safeError}]\n\n${cleanSummary}`;
		}

		// Token usage, normalised across harness conventions. This is what the
		// harness reported, not an estimate: a field it never emits stays null.
		const usage = extractUsage(safeStdout, record.profile.harness);

		const res: DelegateResult = {
			runId: record.runId,
			sessionId: record.sessionId,
			parentSessionId: record.parentSessionId,
			isResumed: record.isResumed,
			...(record.request.fleet ? { fleet: record.request.fleet } : {}),
			...(record.tier ? { tier: record.tier, tierReason: record.tierReason } : {}),
			...(record.fallback ? { fallback: record.fallback } : {}),
			...(record.effortNote ? { effortNote: record.effortNote } : {}),
			...(record.request.repo ? { repo: record.request.repo, notice: record.notice ?? LAB_NOTICE } : {}),
			profile: record.request.profile,
			harness: record.profile.harness,
			model: record.profile.model,
			status: record.status,
			exitCode: record.exitCode,
			summary: summaryText,
			startedAt: record.startedAt,
			completedAt: record.completedAt,
			durationMs: end - start,
			logPath: record.logPath,
			error: safeError,
			partial: isPartial,
			resumeHint: (interrupted || record.incomplete) && !record.request.repo ? record.sessionId : undefined,
			lastActivityAt: record.lastActivityAt,
			bytesEmitted: record.bytesEmitted,
			...(record.health ? { health: record.health } : {}),
			...(record.anomalyCode ? { anomalyCode: record.anomalyCode } : {}),
			...(record.errorClass ? { errorClass: record.errorClass } : {}),
			...(record.failureOrigin ? { failureOrigin: record.failureOrigin } : {}),
		};
		if (record.resourceFootprint) res.resourceFootprint = record.resourceFootprint;
		if (record.admission) res.admission = record.admission;
		if (record.capsule) res.capsule = record.capsule;
		// A hostile repo could write its own "memories"; none leave the lab.
		const candidates = record.request.repo ? [] : extractMemoryCandidates(cleanSummary || safeStdout);
		const memoryCandidates = candidates.map((candidate) => ({
			...candidate,
			provenance: {
				runId: record.runId,
				profile: record.request.profile,
				harness: record.profile.harness,
				...(record.profile.model ? { model: record.profile.model } : {}),
				...(record.request.workingDir ? { workingDir: record.request.workingDir } : {}),
				capturedAt: record.completedAt || new Date().toISOString(),
				trustLevel: "untrusted_worker_candidate" as const,
			},
		}));
		if (memoryCandidates.length > 0) res.memoryCandidates = memoryCandidates;
		if (usage.captured) res.usage = usage;
		if (verbose) {
			res.stdout = safeStdout.trim();
			res.stderr = safeStderr.trim();
		}
		return res;
	}

	/**
	 * What the delegations actually consumed, read back from the persisted
	 * records.
	 *
	 * `perHarness` keeps the totals separate on purpose: a subscription plan
	 * and a metered API bill are different currencies and must never be added
	 * into one number. A harness that reported nothing shows `tokens: null`,
	 * not zero, so "free" and "unreported" stay distinguishable.
	 */
	public summarizeUsage(limit = 50): {
		runs: number;
		byHarness: Record<
			string,
			{ runs: number; inputTokens: number; outputTokens: number; reasoningTokens: number; unreported: number }
		>;
	} {
		const byHarness: Record<
			string,
			{ runs: number; inputTokens: number; outputTokens: number; reasoningTokens: number; unreported: number }
		> = {};

		const records = this.listSessions()
			// A session lists its oldest run first, and the id carries the second it started.
			.flatMap((entry) => [...entry.runs].reverse())
			.sort((a, b) => runStamp(b).localeCompare(runStamp(a)))
			.slice(0, limit)
			.map((runId) => this.getStatus(runId))
			.filter((r): r is RunRecord => Boolean(r));

		for (const record of records) {
			const harness = record.profile?.harness || "unknown";
			const bucket = (byHarness[harness] ??= {
				runs: 0,
				inputTokens: 0,
				outputTokens: 0,
				reasoningTokens: 0,
				unreported: 0,
			});
			bucket.runs += 1;
			const u = record.usage;
			if (!u?.captured) {
				bucket.unreported += 1;
				continue;
			}
			bucket.inputTokens += u.tokens.inputTokens ?? 0;
			bucket.outputTokens += u.tokens.outputTokens ?? 0;
			bucket.reasoningTokens += u.tokens.reasoningTokens ?? 0;
		}

		return { runs: records.length, byHarness };
	}
}
