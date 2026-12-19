import { safeGitEnv } from "./git-safe.js";
import { execFileSync } from "node:child_process";
import { arbitrateAndRecord } from "./arbitration-run.js";
import { looksLikeHighRiskMitigation, normalizeThreshold } from "./arbitration.js";
import { getIduHome, IDU_HOME } from "./config.js";
import { listDecisions, recordDecision } from "./decision-ledger.js";
import {
	buildMachineAudit,
	buildMachineCheck,
	captureProcessIdentity,
} from "./ecosystem/handshake.js";
import { applyReap, planReap, REAP_SCOPES, type ReapScope } from "./ecosystem/reap.js";
import {
	addClaim,
	heartbeatSession,
	loadRegistryState,
	registerSession,
	releaseAllSessionClaims,
	releaseClaim,
} from "./ecosystem/registry.js";
import {
	buildDiskMapPayload,
	DISK_MAP_FOCUSES,
	startDiskMapServer,
	type DiskMapFocus,
} from "./ecosystem/disk/map.js";
import { openDiskIndex } from "./ecosystem/disk/index.js";
import { applyDiskPlan } from "./ecosystem/disk/plan.js";
import {
	queryColdCandidates,
	queryDuplicatedKnownFolders,
	queryLargestDirectories,
	queryStaleGitRepos,
	queryToolCaches,
} from "./ecosystem/disk/query.js";
import {
	auditStartupEntries,
	collectHostStartupEntries,
	collectRunningProcesses,
} from "./ecosystem/startup.js";
import { buildMachineStatusSnapshot } from "./ecosystem/status.js";
import type { EcosystemClaimKind } from "./ecosystem/types.js";
import { listFleets, resolveEffectiveFleet } from "./fleets.js";
import { CrossCliProcessManager } from "./process-manager.js";
import { runPostflight, runPreflight, type ChangeMode } from "./quality.js";
import { buildPassiveCatalogSnapshot } from "./capability-catalog.js";
import { createDefaultControlPlaneAuthority, executeIduDo, type IduDoAction } from "./idu-do.js";
import { loadTrustLedger, McpSecurityCore } from "./mcp-security-core.js";
import { DEFAULT_DELEGATE_TIMEOUT_MS } from "./timeouts.js";

/**
 * One handler per registered MCP tool.
 *
 * The dispatcher used to be a chain of `if (name === ...)` blocks inside
 * `handleMcpMethod`. A tool added to `TOOLS` without a matching branch was
 * listed to every client and answered 'Unknown tool' at runtime, which read
 * like a client mistake instead of a server defect. With the handlers in a
 * table, `TOOL_HANDLERS` is the single place a name becomes callable, and
 * check-tool-handlers.mjs compares it against `TOOLS` on every verify.
 */

const manager = CrossCliProcessManager.getInstance();

type HandlerArgs = Record<string, unknown>;

function toolError(text: string): unknown {
	return { isError: true, content: [{ type: "text", text }] };
}

function toolText(payload: unknown): unknown {
	return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function machineHandshakeDisabled(): boolean {
	const value = process.env.IDU_SKIP_MACHINE_HANDSHAKE;
	return value === "1" || value?.toLowerCase() === "true";
}

function machineSessionId(): string {
	for (const candidate of [
		process.env.IDU_SESSION_ID,
		process.env.IDU_MCP_SESSION_ID,
		process.env.OPENCODE_SESSION_ID,
	]) {
		if (candidate && candidate.trim()) return candidate.trim();
	}
	return `mcp-${process.pid}`;
}

/**
 * Session IDs this MCP process may act on. The server's own machine session is
 * implicit; any session it explicitly registers is added for the lifetime of
 * the process. A release for any other ID is a spoofing attempt.
 */
const ownedSessions = new Set<string>([machineSessionId()]);

/**
 * Machine handshake is a piggyback, never a precondition: the cached probe is
 * cheap, and any failure leaves the original response untouched.
 */
async function attachMachineCheck(
	payload: Record<string, unknown>,
	cwd: string,
): Promise<void> {
	if (machineHandshakeDisabled()) return;
	try {
		payload.machineCheck = await buildMachineCheck({
			sessionId: machineSessionId(),
			harness: "mcp",
			projectPath: cwd,
			iduHome: getIduHome(),
			probe: "cached",
		});
	} catch {
		/* a machine-check failure must never break status or preflight */
	}
}

async function attachMachineAudit(payload: Record<string, unknown>): Promise<void> {
	if (machineHandshakeDisabled()) return;
	try {
		payload.machineAudit = await buildMachineAudit({
			sessionId: machineSessionId(),
			iduHome: getIduHome(),
			probe: "cached",
		});
	} catch {
		/* best effort */
	}
}

export async function handleStatus(args: HandlerArgs): Promise<unknown> {
	const cwd = String(args.project_path || args.projectPath || process.cwd());
	let branch = "unknown";
	let dirtyFiles: string[] = [];
	try {
		branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", windowsHide: true }).trim();
		const statusOut = execFileSync("git", ["status", "--porcelain", "--ignore-submodules=dirty"], { cwd, env: safeGitEnv(cwd), encoding: "utf8", windowsHide: true }).trim();
		dirtyFiles = statusOut ? statusOut.split("\n").map((l) => l.trim()) : [];
	} catch {
		// Git unavailable or not initialized
	}
	const effectiveFleet = resolveEffectiveFleet({ workingDir: cwd });
	const availableFleets = listFleets().map((f) => f.name);
	const payload: Record<string, unknown> = {
		ok: true,
		cwd,
		branch,
		isClean: dirtyFiles.length === 0,
		dirtyFileCount: dirtyFiles.length,
		dirtyFiles: dirtyFiles.slice(0, 20),
		iduHome: IDU_HOME,
		activeFleet: effectiveFleet.fleetName,
		fleetSource: effectiveFleet.source,
		availableFleets,
	};
	await attachMachineCheck(payload, cwd);
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify(payload, null, 2),
			},
		],
	};
}

export async function handlePreflight(args: HandlerArgs): Promise<unknown> {
	const request = String(args.request || "");
	const expectedFiles = Array.isArray(args.expected_files) ? args.expected_files.map(String) : [];
	const changeMode = (args.change_mode as ChangeMode) || "modification";
	const cwd = args.working_dir ? String(args.working_dir) : args.cwd ? String(args.cwd) : undefined;
	const result = { ...runPreflight({ request, expectedFiles, changeMode, cwd }) } as unknown as Record<
		string,
		unknown
	>;
	await attachMachineCheck(result, cwd ?? process.cwd());
	return {
		content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
	};
}

export async function handlePostflight(args: HandlerArgs): Promise<unknown> {
	const taskId = String(args.task_id || "unspecified");
	const expectedFiles = Array.isArray(args.expected_files) ? args.expected_files.map(String) : [];
	const cwd = args.working_dir ? String(args.working_dir) : args.cwd ? String(args.cwd) : undefined;
	const result = { ...runPostflight({ taskId, expectedFiles, cwd }) } as unknown as Record<
		string,
		unknown
	>;
	await attachMachineAudit(result);
	return {
		content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
	};
}

export async function handleDecisionRecord(args: HandlerArgs): Promise<unknown> {
	const recorded = recordDecision({
		projectId: String(args.project_id || "default"),
		decidedBy: String(args.decided_by || "agent"),
		decision: String(args.decision || ""),
		targetKind: String(args.target_kind || "general"),
		targetId: String(args.target_id || "default"),
		rationale: args.rationale ? String(args.rationale) : undefined,
		profileRef: args.profile_ref ? String(args.profile_ref) : undefined,
	});
	return {
		content: [{ type: "text", text: JSON.stringify({ ok: true, recorded }, null, 2) }],
	};
}

export async function handleDecisionList(args: HandlerArgs): Promise<unknown> {
	const projectId = args.project_id ? String(args.project_id) : undefined;
	const limit = typeof args.limit === "number" ? args.limit : 20;
	const list = listDecisions({ projectId, limit });
	return {
		content: [{ type: "text", text: JSON.stringify(list, null, 2) }],
	};
}

export async function handleCapabilities(args: HandlerArgs): Promise<unknown> {
	// only_quota implies the quota read: asking for "just the quota" and
	// getting a payload without it would be a worse lie than a big one.
	const onlyQuota = args.only_quota === true;
	const fleet = args.fleet ? String(args.fleet) : undefined;
	const projectPath = args.project_path
		? String(args.project_path)
		: args.projectPath
			? String(args.projectPath)
			: undefined;
	const caps = await manager.getCapabilities({
		includeQuota: onlyQuota || args.include_quota === true,
		freshQuota: args.fresh_quota === true,
		fleet,
		projectPath,
	});
	const payload = onlyQuota ? { quota: caps.quota ?? [] } : caps;
	return {
		content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
	};
}

export const DEFAULT_MCP_WAIT_SLICE_MS = 30_000;

export interface McpWorkerNotificationParams {
	level: "info" | "warning" | "error";
	logger: string;
	data: {
		event: "worker_completed";
		runId: string;
		profile: string;
		status: string;
		exitCode: number | null;
		durationMs?: number;
		summary: string;
		notice?: string;
	};
}

export type WorkerNotificationSink = (params: McpWorkerNotificationParams) => void;

let workerNotificationSink: WorkerNotificationSink | null = null;
const activeRunWatchers = new Map<string, NodeJS.Timeout>();

export function setWorkerNotificationSink(sink: WorkerNotificationSink | null): void {
	workerNotificationSink = sink;
}

export function stopAllRunWatchers(): void {
	for (const timer of activeRunWatchers.values()) {
		clearInterval(timer);
	}
	activeRunWatchers.clear();
}

export function watchRunCompletion(
	runId: string,
	options: { pollIntervalMs?: number; maxWatchMs?: number } = {},
): void {
	if (!workerNotificationSink || !runId || activeRunWatchers.has(runId)) return;
	const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? 2_000);
	const deadline = Date.now() + Math.max(1_000, options.maxWatchMs ?? DEFAULT_DELEGATE_TIMEOUT_MS + 60_000);

	const checkOnce = (): void => {
		const status = manager.getStatus(runId);
		if (!status || Date.now() >= deadline) {
			const t = activeRunWatchers.get(runId);
			if (t) clearInterval(t);
			activeRunWatchers.delete(runId);
			return;
		}
		if (status.status !== "running" && status.status !== "pending") {
			const t = activeRunWatchers.get(runId);
			if (t) clearInterval(t);
			activeRunWatchers.delete(runId);
			const result = manager.getResult(runId, false);
			const sink = workerNotificationSink;
			if (!sink) return;
			const summary = (result?.summary ?? status.resultSummary ?? status.error ?? status.status).slice(0, 400);
			sink({
				level: status.status === "completed" ? "info" : "warning",
				logger: "idu-pi/worker",
				data: {
					event: "worker_completed",
					runId,
					profile: result?.profile ?? status.request?.profile ?? "unknown",
					status: status.status,
					exitCode: result?.exitCode ?? status.exitCode ?? null,
					durationMs: result?.durationMs,
					summary,
					...(status.notice ? { notice: status.notice } : {}),
				},
			});
		}
	};

	const timer = setInterval(checkOnce, pollIntervalMs);
	timer.unref?.();
	activeRunWatchers.set(runId, timer);
	checkOnce();
}

export async function handleDelegate(args: HandlerArgs): Promise<unknown> {
	const task = String(args.task || "");
	const profile = String(args.profile || "");
	const fleet = args.fleet ? String(args.fleet) : undefined;
	const workingDir = args.working_dir ? String(args.working_dir) : (args.cwd ? String(args.cwd) : undefined);
	const asyncExec = Boolean(args.async);
	const timeoutMs = typeof args.timeout_ms === "number" ? args.timeout_ms : undefined;
	const contextFiles = Array.isArray(args.context_files) ? args.context_files.map(String) : [];
	const verbose = Boolean(args.verbose);
	const sessionId = args.session_id ? String(args.session_id) : undefined;
	const parentSessionId = args.parent_session_id ? String(args.parent_session_id) : undefined;
	const fork = Boolean(args.fork);
	const force = Boolean(args.force);
	const allowEngramWrite = Boolean(args.allow_engram_write);
	const allowedMcps = Array.isArray(args.allowed_mcps) ? args.allowed_mcps.map(String) : undefined;
	const stock = Boolean(args.stock) || Boolean(allowedMcps && allowedMcps.length > 0);

	const result = await manager.delegate(
		{
			task,
			profile,
			fleet,
			// profile is a required arg here, so the caller always
			// named it: never inherit the session's profile.
			profileExplicit: true,
			force,
			workingDir,
			parentOrchestrator: "orchestrator",
			timeoutMs,
			contextFiles,
			verbose,
			sessionId,
			parentSessionId,
			fork,
			allowEngramWrite,
			...(stock ? { stock } : {}),
			...(allowedMcps ? { allowedMcps } : {}),
			...(args.repo !== undefined ? { repo: String(args.repo) } : {}),
			...(args.tools !== undefined ? { tools: String(args.tools) } : {}),
		},
		asyncExec,
	);

	if (asyncExec && result.status === "running" && result.runId) {
		watchRunCompletion(result.runId);
	}

	return {
		content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
	};
}

export async function handleDelegateParallel(args: HandlerArgs): Promise<unknown> {
	const defaultFleet = args.fleet ? String(args.fleet) : undefined;
	const tasks = Array.isArray(args.tasks) ? (args.tasks as Array<Record<string, unknown>>) : [];
	const promises = tasks.map((t) =>
		manager.delegate(
			{
				task: String(t.task || ""),
				profile: String(t.profile || ""),
				profileExplicit: true,
				fleet: t.fleet ? String(t.fleet) : defaultFleet,
				workingDir: t.working_dir ? String(t.working_dir) : undefined,
				parentOrchestrator: "orchestrator",
				verbose: Boolean(t.verbose),
				sessionId: t.session_id ? String(t.session_id) : undefined,
				parentSessionId: t.parent_session_id ? String(t.parent_session_id) : undefined,
				fork: Boolean(t.fork),
				allowEngramWrite: Boolean(t.allow_engram_write ?? args.allow_engram_write),
				...(() => {
					const itemAllowed = Array.isArray(t.allowed_mcps)
						? t.allowed_mcps.map(String)
						: Array.isArray(args.allowed_mcps)
							? args.allowed_mcps.map(String)
							: undefined;
					const itemStock =
						Boolean(t.stock ?? args.stock) || Boolean(itemAllowed && itemAllowed.length > 0);
					return {
						...(itemStock ? { stock: itemStock } : {}),
						...(itemAllowed ? { allowedMcps: itemAllowed } : {}),
					};
				})(),
				...(t.repo !== undefined ? { repo: String(t.repo) } : {}),
				...(t.tools !== undefined ? { tools: String(t.tools) } : {}),
			},
			true,
		),
	);
	// One refused task must not hide the run ids of the ones already launched.
	const settled = await Promise.allSettled(promises);
	const firstFailure = settled.find((s) => s.status === "rejected");
	if (firstFailure && !settled.some((s) => s.status === "fulfilled")) throw firstFailure.reason;
	const results = settled.map((s, i) => {
		if (s.status === "rejected") {
			const error = s.reason instanceof Error ? s.reason.message : String(s.reason);
			return { profile: String(tasks[i].profile || ""), status: "failed", error };
		}
		if (s.value.status === "running" && s.value.runId) watchRunCompletion(s.value.runId);
		return s.value;
	});
	return {
		content: [{ type: "text", text: JSON.stringify(results, null, 2) }],
	};
}

export async function handleWorkerStatus(args: HandlerArgs): Promise<unknown> {
	const runId = String(args.run_id || "");
	const status = manager.getStatus(runId);
	if (!status) {
		return {
			isError: true,
			content: [{ type: "text", text: `Run ID "${runId}" not found in ~/.idu/sessions.` }],
		};
	}
	return {
		content: [{ type: "text", text: JSON.stringify(status, null, 2) }],
	};
}

export async function handleWorkerResult(args: HandlerArgs): Promise<unknown> {
	const runId = String(args.run_id || "");
	const verbose = Boolean(args.verbose);
	const res = manager.getResult(runId, verbose);
	if (!res) {
		return {
			isError: true,
			content: [{ type: "text", text: `Run ID "${runId}" not found in ~/.idu/sessions.` }],
		};
	}
	return {
		content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
	};
}

export async function handleWorkerWait(args: HandlerArgs): Promise<unknown> {
	const timeoutMs =
		typeof args.timeout_ms === "number" ? args.timeout_ms : DEFAULT_MCP_WAIT_SLICE_MS;
	const verbose = Boolean(args.verbose);
	const rawRunIds = Array.isArray(args.run_ids)
		? args.run_ids.map(String).map((s) => s.trim()).filter(Boolean)
		: [];
	if (rawRunIds.length > 0) {
		const multi = await manager.waitForAnyCompletion(rawRunIds, timeoutMs, verbose);
		return {
			content: [{ type: "text", text: JSON.stringify(multi, null, 2) }],
		};
	}
	const runId = String(args.run_id || "");
	const res = await manager.waitForCompletion(runId, timeoutMs, verbose);
	if (!res) {
		return {
			isError: true,
			content: [{ type: "text", text: `Run ID "${runId}" not found in ~/.idu/sessions.` }],
		};
	}
	return {
		content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
	};
}

export async function handleSessionList(args: HandlerArgs): Promise<unknown> {
	const sessions = manager.listSessions();
	return {
		content: [{ type: "text", text: JSON.stringify(sessions, null, 2) }],
	};
}

export async function handleArbitrate(args: HandlerArgs): Promise<unknown> {
	const rawOptions = Array.isArray(args.options) ? args.options : [];
	const optionsList: Array<{ id: string; description: string; isHighRiskMitigation?: boolean }> = [];
	for (let idx = 0; idx < rawOptions.length; idx++) {
		const opt = rawOptions[idx];
		if (typeof opt === "string") {
			const sep = opt.indexOf(":");
			if (sep !== -1) {
				optionsList.push({
					id: opt.slice(0, sep).trim(),
					description: opt.slice(sep + 1).trim(),
					isHighRiskMitigation: looksLikeHighRiskMitigation(opt),
				});
			} else {
				optionsList.push({ id: opt, description: opt });
			}
		} else if (typeof opt === "object" && opt !== null) {
			const obj = opt as Record<string, unknown>;
			optionsList.push({
				id: String(obj.id || `opt_${idx + 1}`),
				description: String(obj.description || obj.id || `Option ${idx + 1}`),
				isHighRiskMitigation: obj.isHighRiskMitigation === true,
			});
		}
	}

	if (optionsList.length === 0) {
		return {
			isError: true,
			content: [{ type: "text", text: "At least one option is required for idu_arbitrate." }],
		};
	}

	const stateSummary = String(args.state_summary || args.stateSummary || "Workspace arbitration");
	const threshold = normalizeThreshold(args.threshold);
	const cwd = args.working_dir ? String(args.working_dir) : args.cwd ? String(args.cwd) : undefined;

	const decision = await arbitrateAndRecord({
		label: "idu_arbitrate",
		decidedByPrefix: "idu_arbitrate",
		stateSummary,
		options: optionsList,
		confidenceThreshold: threshold,
		cwd,
		offline: args.offline === true,
	});

	return {
		content: [{ type: "text", text: JSON.stringify(decision, null, 2) }],
	};
}

const MACHINE_STATUS_SECTIONS = [
	"summary",
	"hardware",
	"live",
	"processes",
	"residuals",
	"sessions",
	"ports",
	"flags",
	"warnings",
] as const;

type MachineStatusSection = (typeof MACHINE_STATUS_SECTIONS)[number];

/**
 * The full process table is the only expensive section, so it is opt-in. A
 * status call from an orchestration turn should stay a few hundred bytes.
 */
const DEFAULT_MACHINE_STATUS_SECTIONS: readonly MachineStatusSection[] = [
	"summary",
	"hardware",
	"live",
	"residuals",
	"sessions",
	"ports",
	"flags",
	"warnings",
];

export async function handleMachineStatus(args: HandlerArgs): Promise<unknown> {
	const requested = Array.isArray(args.include) ? args.include.map(String) : [];
	const unknownSections = requested.filter(
		(section) => !MACHINE_STATUS_SECTIONS.includes(section as MachineStatusSection),
	);
	if (unknownSections.length > 0) {
		return toolError(
			`Unknown machine status section(s): ${unknownSections.join(", ")}. ` +
				`Valid sections: ${MACHINE_STATUS_SECTIONS.join(", ")}.`,
		);
	}
	const sections =
		requested.length > 0
			? new Set(requested as MachineStatusSection[])
			: new Set(DEFAULT_MACHINE_STATUS_SECTIONS);
	const iduHome = getIduHome();
	const projectPath = args.project_path ? String(args.project_path) : undefined;

	const snapshot = await buildMachineStatusSnapshot({
		iduHome,
		fresh: args.fresh === true,
	});

	const payload: Record<string, unknown> = {
		ok: true,
		schemaVersion: snapshot.schemaVersion,
		classifierVersion: snapshot.classifierVersion,
		capturedAt: snapshot.capturedAt,
		platform: snapshot.platform,
		bootId: snapshot.bootId,
		iduHome,
		sections: [...sections],
	};
	if (projectPath) payload.projectPath = projectPath;

	if (sections.has("summary")) {
		payload.summary = {
			currentUser: snapshot.currentUser,
			counts: snapshot.counts,
			activeSessions: snapshot.activeSessions.length,
			unreleasedClaimsCount: snapshot.unreleasedClaimsCount,
			residualProcesses: snapshot.residuals.length,
			residualClaims: snapshot.residualClaims.length,
			ramFreeBytes: snapshot.live?.memory.availableBytes ?? null,
			ramUsedPercent: snapshot.live?.memory.usedPercent ?? null,
			warningCount: snapshot.warnings.length,
		};
	}
	if (sections.has("hardware")) payload.hardware = snapshot.hardware;
	if (sections.has("live")) payload.live = snapshot.live;
	if (sections.has("processes")) payload.processes = snapshot.processes;
	if (sections.has("residuals")) {
		payload.residuals = snapshot.residuals;
		payload.residualClaims = snapshot.residualClaims;
	}
	if (sections.has("sessions")) payload.activeSessions = snapshot.activeSessions;
	if (sections.has("ports")) payload.listeningPorts = snapshot.listeningPorts;
	if (sections.has("flags")) payload.flags = snapshot.flags;
	if (sections.has("warnings")) payload.warnings = snapshot.warnings;

	return toolText(payload);
}

export async function handleMachineClaim(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	const iduHome = getIduHome();
	const registryOptions = { iduHome };
	const requestedSessionId = args.session_id ? String(args.session_id) : undefined;

	try {
		if (action === "register" || action === "heartbeat") {
			if (!requestedSessionId) {
				return toolError(`idu_machine_claim action '${action}' requires session_id.`);
			}
			const existing =
				action === "heartbeat"
					? heartbeatSession(requestedSessionId, registryOptions)
					: null;
			const session =
				existing ??
				registerSession(
					{
						sessionId: requestedSessionId,
						harness: process.env.IDU_HARNESS ?? "mcp",
						projectPath: process.cwd(),
					},
					registryOptions,
				);
			ownedSessions.add(requestedSessionId);
			return toolText({ ok: true, action, session });
		}

		if (action === "claim") {
			if (!requestedSessionId) {
				return toolError("idu_machine_claim action 'claim' requires session_id.");
			}
			const sessionId = requestedSessionId;
			const kind = String(args.kind ?? "");
			if (kind !== "process" && kind !== "port" && kind !== "artifact") {
				return toolError(
					"idu_machine_claim action 'claim' requires kind: process | port | artifact.",
				);
			}
			const purpose = args.purpose ? String(args.purpose) : "";
			if (!purpose) {
				return toolError("idu_machine_claim action 'claim' requires purpose.");
			}

			const pid = typeof args.pid === "number" ? args.pid : undefined;
			if (pid !== undefined && (!Number.isInteger(pid) || pid <= 0)) {
				return toolError("idu_machine_claim pid must be a positive integer.");
			}
			const port = typeof args.port === "number" ? args.port : undefined;
			if (port !== undefined && (!Number.isInteger(port) || port <= 0 || port > 65_535)) {
				return toolError("idu_machine_claim port must be an integer between 1 and 65535.");
			}
			const ttlMs = typeof args.ttl_ms === "number" ? args.ttl_ms : undefined;
			if (ttlMs !== undefined && (!Number.isInteger(ttlMs) || ttlMs <= 0)) {
				return toolError("idu_machine_claim ttl_ms must be a positive integer.");
			}
			const identity =
				pid !== undefined
					? ((await captureProcessIdentity(pid)) ?? {
							bootId: "unknown",
							pid,
							startTime: "",
							exePath: "",
						})
					: undefined;

			// The claim needs an owning session; check it in on demand, exactly
			// like the CLI does, so a claim can never be orphaned by accident.
			if (!loadRegistryState(registryOptions).sessions.has(sessionId)) {
				registerSession(
					{ sessionId, harness: process.env.IDU_HARNESS ?? "mcp", projectPath: process.cwd() },
					registryOptions,
				);
				ownedSessions.add(sessionId);
			}

			const claim = addClaim(
				{
					sessionId,
					kind: kind as EcosystemClaimKind,
					purpose,
					identity,
					port,
					path: args.path ? String(args.path) : undefined,
					regenerable: args.regenerable === true ? true : undefined,
					stopHint: args.stop_hint ? String(args.stop_hint) : undefined,
					ttlMs,
				},
				registryOptions,
			);
			return toolText({ ok: true, action, claim });
		}

		if (action === "release") {
			const sessionId = requestedSessionId ?? machineSessionId();
			if (!requestedSessionId) ownedSessions.add(sessionId);
			if (!ownedSessions.has(sessionId)) {
				return toolError(
					`idu_machine_claim action 'release' refused for session '${sessionId}': not_owner (this MCP server never registered it).`,
				);
			}
			const claimId = args.claim_id ? String(args.claim_id) : undefined;
			if (claimId) {
				const result = releaseClaim(claimId, sessionId, registryOptions);
				return toolText({ ok: result.ok, action, result });
			}
			const released = releaseAllSessionClaims(sessionId, registryOptions);
			return toolText({ ok: true, action, released });
		}

		return toolError(`Unknown idu_machine_claim action '${action}'.`);
	} catch (err) {
		return toolError(
			`idu_machine_claim failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

export async function handleMachineReap(args: HandlerArgs): Promise<unknown> {
	const mode = String(args.mode ?? "");
	const iduHome = getIduHome();
	const include = Array.isArray(args.include) ? args.include.map(String) : [];

	try {
		if (mode === "plan") {
			const scopeRaw = args.scope ? String(args.scope) : "residual";
			if (!REAP_SCOPES.includes(scopeRaw as ReapScope)) {
				return toolError(
					`Unknown reap scope '${scopeRaw}'. Expected one of: ${REAP_SCOPES.join(", ")}.`,
				);
			}
			const plan = await planReap({ iduHome, scope: scopeRaw as ReapScope });
			return toolText({ ok: true, plan });
		}

		if (mode === "apply") {
			const planToken = args.plan_token ? String(args.plan_token) : "";
			if (!planToken) {
				return toolError("idu_machine_reap mode 'apply' requires plan_token.");
			}
			const report = await applyReap({ planToken, include, iduHome });
			// A refused plan returns the full report so the caller can see why
			// nothing was touched, and never reads as a successful reap.
			if (!report.ok) return toolError(JSON.stringify(report, null, 2));
			return toolText(report);
		}

		return toolError(`Unknown idu_machine_reap mode '${mode}'.`);
	} catch (err) {
		return toolError(
			`idu_machine_reap failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

export async function handleMachineDiskMap(args: HandlerArgs): Promise<unknown> {
	const iduHome = getIduHome();
	const focusRaw = args.focus ? String(args.focus) : "ambiguous";
	if (!DISK_MAP_FOCUSES.includes(focusRaw as DiskMapFocus)) {
		return toolError(
			`Unknown focus '${focusRaw}'. Expected one of: ${DISK_MAP_FOCUSES.join(", ")}.`,
		);
	}
	const nodeIds = Array.isArray(args.node_ids) ? args.node_ids.map(String) : undefined;
	const coldDays = typeof args.cold_days === "number" ? args.cold_days : undefined;
	if (coldDays !== undefined && (!Number.isInteger(coldDays) || coldDays <= 0)) {
		return toolError("idu_machine_disk_map cold_days must be a positive integer.");
	}
	const idleTimeoutMs = typeof args.idle_timeout_ms === "number" ? args.idle_timeout_ms : undefined;
	if (idleTimeoutMs !== undefined && (!Number.isInteger(idleTimeoutMs) || idleTimeoutMs < 1_000)) {
		return toolError("idu_machine_disk_map idle_timeout_ms must be an integer >= 1000.");
	}
	const exportOnly = args.export_only === true;
	const openBrowser = args.open_browser !== false;

	try {
		if (exportOnly) {
			const payload = await buildDiskMapPayload({
				iduHome,
				focus: focusRaw as DiskMapFocus,
				nodeIds,
				coldDays,
			});
			return toolText({ ok: true, mode: "export", payload });
		}

		const running = await startDiskMapServer({
			iduHome,
			focus: focusRaw as DiskMapFocus,
			nodeIds,
			coldDays,
			idleTimeoutMs,
			openBrowser,
			unref: true,
			source: "mcp",
		});

		return toolText({
			ok: true,
			mode: "server",
			url: running.url,
			port: running.port,
			expiresAt: running.expiresAt,
			browserOpened: running.browserOpened,
			nodeCount: running.payload.nodes.length,
			totalBytes: running.payload.totalBytes,
			coldVaultMount: running.payload.coldVaultMount,
			excludedCount: running.payload.excludedCount,
		});
	} catch (err) {
		return toolError(
			`idu_machine_disk_map failed: ${err instanceof Error ? err.message : String(err)}`,
		);
	}
}

export async function handleProject(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	if (action === "status") return handleStatus(args);
	if (action === "preflight") {
		if (!args.request || !String(args.request).trim()) {
			return toolError("Missing required parameter: 'request' for idu_project(action='preflight').");
		}
		return handlePreflight(args);
	}
	if (action === "postflight") {
		if (!args.task_id || !String(args.task_id).trim()) {
			return toolError("Missing required parameter: 'task_id' for idu_project(action='postflight').");
		}
		if (!Array.isArray(args.expected_files)) {
			return toolError(
				"Missing required parameter: 'expected_files' (string array) for idu_project(action='postflight').",
			);
		}
		return handlePostflight(args);
	}
	if (action === "capabilities") return handleCapabilities(args);
	if (action === "sessions") return handleSessionList(args);
	return toolError(
		`Unknown idu_project action '${action}'. Expected: status | preflight | postflight | capabilities | sessions.`,
	);
}

export async function handleWorker(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	const hasRunId = Boolean(args.run_id && String(args.run_id).trim());
	const hasRunIds =
		Array.isArray(args.run_ids) && args.run_ids.some((id) => Boolean(String(id).trim()));
	if (action === "wait") {
		if (!hasRunId && !hasRunIds) {
			return toolError("idu_worker action 'wait' requires 'run_id' or non-empty 'run_ids'.");
		}
		return handleWorkerWait(args);
	}
	if (!hasRunId) {
		return toolError(`idu_worker action '${action || "?"}' requires 'run_id'.`);
	}
	if (action === "status") return handleWorkerStatus(args);
	if (action === "result") return handleWorkerResult(args);
	return toolError(`Unknown idu_worker action '${action}'. Expected: status | wait | result.`);
}

export async function handleDelegateDomain(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "run");
	if (action === "run") {
		if (!args.task || !String(args.task).trim()) {
			return toolError("idu_delegate action 'run' requires 'task'.");
		}
		if (!args.profile || !String(args.profile).trim()) {
			return toolError("idu_delegate action 'run' requires 'profile' (e.g. 'explore-1', 'audit-1').");
		}
		return handleDelegate(args);
	}
	if (action === "parallel") {
		if (!Array.isArray(args.tasks) || args.tasks.length === 0) {
			return toolError("idu_delegate action 'parallel' requires non-empty 'tasks' array.");
		}
		return handleDelegateParallel(args);
	}
	return toolError(`Unknown idu_delegate action '${action}'. Expected: run | parallel.`);
}

export async function handleDecide(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	if (action === "record") {
		const missing = ["project_id", "decision", "decided_by", "target_kind", "target_id"].filter(
			(k) => !args[k] || !String(args[k]).trim(),
		);
		if (missing.length > 0) {
			return toolError(`idu_decide action 'record' requires: ${missing.join(", ")}.`);
		}
		return handleDecisionRecord(args);
	}
	if (action === "list") return handleDecisionList(args);
	if (action === "arbitrate") {
		if (!Array.isArray(args.options) || args.options.length === 0) {
			return toolError("idu_decide action 'arbitrate' requires non-empty 'options' array.");
		}
		return handleArbitrate(args);
	}
	return toolError(`Unknown idu_decide action '${action}'. Expected: record | list | arbitrate.`);
}

export async function handleMachineInspect(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	const iduHome = getIduHome();
	if (action === "status") return handleMachineStatus(args);
	if (action === "reap_plan") {
		return handleMachineReap({ ...args, mode: "plan" });
	}
	if (action === "disk_map") return handleMachineDiskMap(args);
	if (action === "disk_query") {
		const coldDays = typeof args.cold_days === "number" ? args.cold_days : 180;
		const focus = args.focus ? String(args.focus) : "all";
		const handle = openDiskIndex({ iduHome });
		try {
			const payload: Record<string, unknown> = { ok: true, dbPath: handle.dbPath, focus };
			if (focus === "all" || focus === "ambiguous") {
				payload.largestDirectories = queryLargestDirectories(handle.db, { limit: 20, minBytes: 1 });
			}
			if (focus === "all" || focus === "ambiguous" || focus === "duplicates") {
				payload.duplicatedKnownFolders = queryDuplicatedKnownFolders(handle.db);
			}
			if (focus === "all" || focus === "ambiguous" || focus === "caches") {
				payload.toolCaches = queryToolCaches(handle.db, { limit: 50 });
			}
			if (focus === "all" || focus === "ambiguous" || focus === "cold") {
				payload.staleGitRepos = await queryStaleGitRepos(handle.db, {});
				payload.coldCandidates = queryColdCandidates(handle.db, { olderThanDays: coldDays, limit: 50 });
			}
			return toolText(payload);
		} finally {
			handle.close();
		}
	}
	if (action === "startup_audit") {
		try {
			const [entries, processes] = await Promise.all([
				collectHostStartupEntries(),
				collectRunningProcesses(),
			]);
			const items = auditStartupEntries(entries, processes);
			return toolText({ ok: true, count: items.length, items });
		} catch (err) {
			return toolError(
				`idu_machine_inspect startup_audit failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	}
	return toolError(
		`Unknown idu_machine_inspect action '${action}'. Expected: status | reap_plan | disk_map | disk_query | startup_audit.`,
	);
}

export async function handleMachineLease(args: HandlerArgs): Promise<unknown> {
	return handleMachineClaim(args);
}

export async function handleMachineReapDomain(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "");
	const iduHome = getIduHome();
	if (action === "apply") {
		if (!args.plan_token || !String(args.plan_token).trim()) {
			return toolError(
				"idu_machine_reap action 'apply' requires 'plan_token' obtained from idu_machine_inspect(action='reap_plan').",
			);
		}
		return handleMachineReap({ ...args, mode: "apply" });
	}
	if (action === "disk_apply") {
		const planToken = args.plan_token ? String(args.plan_token).trim() : "";
		if (!planToken) {
			return toolError(
				"idu_machine_reap action 'disk_apply' requires 'plan_token' obtained from idu_machine_inspect(action='disk_map').",
			);
		}
		const report = applyDiskPlan({ planToken, iduHome });
		if (!report.ok) return toolError(JSON.stringify(report, null, 2));
		return toolText(report);
	}
	return toolError(`Unknown idu_machine_reap action '${action}'. Expected: apply | disk_apply.`);
}

export const TOOL_HANDLERS: Record<string, (args: HandlerArgs) => Promise<unknown>> = {
	idu_project: handleProject,
	idu_worker: handleWorker,
	idu_delegate: handleDelegateDomain,
	idu_decide: handleDecide,
	idu_machine_inspect: handleMachineInspect,
	idu_machine_lease: handleMachineLease,
	idu_machine_reap: handleMachineReapDomain,
};

export async function handleIduDo(args: HandlerArgs): Promise<unknown> {
	const action = String(args.action ?? "") as IduDoAction;
	const validActions: readonly IduDoAction[] = [
		"resolve_direct",
		"invoke",
		"retrieve",
		"discover",
		"prepare_specialist",
	];
	if (!validActions.includes(action)) {
		return toolError(`Unknown idu_do action '${action}'. Expected: ${validActions.join(" | ")}.`);
	}
	const authority = createDefaultControlPlaneAuthority({
		isWorker: process.env.IDU_WORKER === "true",
	});
	const catalog = buildPassiveCatalogSnapshot({ providers: [], capabilities: [] });
	const securityCore = new McpSecurityCore({
		ledger: loadTrustLedger(),
		approvalAuthority: null, // Live approval stays disabled without out-of-band independent authority.
	});
	const result = await executeIduDo(
		{
			action,
			taskId: typeof args.task_id === "string" && args.task_id.trim() ? args.task_id.trim() : "mcp-idu-do",
			query: typeof args.query === "string" ? args.query : undefined,
			capabilityId: typeof args.capability_id === "string" ? args.capability_id : undefined,
			capabilityIds: Array.isArray(args.capability_ids)
				? args.capability_ids.map((x) => String(x))
				: undefined,
			providerId: typeof args.provider_id === "string" ? args.provider_id : undefined,
			deterministicOnly: Boolean(args.deterministic_only),
			arguments:
				args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
					? (args.arguments as Record<string, unknown>)
					: undefined,
			specialist:
				typeof args.harness === "string" && typeof args.run_id === "string"
					? {
							harness: args.harness,
							runId: args.run_id,
							allowedMcps: Array.isArray(args.allowed_mcps)
								? args.allowed_mcps.map((x) => String(x))
								: undefined,
						}
					: undefined,
		},
		{
			authority,
			catalog,
			securityCore,
		},
	);
	return result.ok ? toolText(result) : toolError(JSON.stringify(result, null, 2));
}

/**
 * Opt-in experimental handlers kept separate from canonical `TOOL_HANDLERS`
 * so the 7-tool canonical surface remains untouched by default.
 */
export const EXPERIMENTAL_TOOL_HANDLERS: Record<string, (args: HandlerArgs) => Promise<unknown>> = {
	idu_do: handleIduDo,
};
