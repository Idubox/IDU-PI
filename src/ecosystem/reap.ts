import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";

import { getIduHome } from "../config-defaults.js";
import { recordDecision, type DecisionRecord } from "../decision-ledger.js";
import { readJsonFile, writeJsonAtomic } from "../json-file.js";
import { killProcessTree } from "../process-utils.js";
import { parseStart } from "../process-start.js";
import { killRecordedProcess } from "../poda/terminal/process-kill.js";
import { createNativeOsAdapter } from "./adapters/index.js";
import { normalizeExePath, sameProcess } from "./identity.js";
import { getEcosystemDir, getLiveSnapshot, getLiveSnapshotPath } from "./probe.js";
import { loadRegistryState } from "./registry.js";
import {
	buildMachineStatusSnapshot,
	collectProcessTreePids,
	type ClassificationThresholds,
	type ClassifiedProcess,
	type MachineStatusSnapshot,
	type ProcessCategory,
} from "./status.js";
import type {
	ExternalClaimProvider,
	HarnessExecutableMap,
	KnownEcosystemService,
} from "./providers.js";
import type { LiveSnapshot, OsAdapter, ProcessIdentity, SupportedPlatform } from "./types.js";

/**
 * Safe reap engine.
 *
 * Reclamation is the only ecosystem operation that destroys something, so the
 * design is deliberately two-phase:
 *
 *   1. `planReap` reads one machine snapshot and produces an expiring,
 *      opaque-token plan. The plan is persisted so a CLI invocation and an MCP
 *      call can validate the same intent across processes.
 *   2. `applyReap` re-validates every target against a fresh snapshot and live
 *      identity inspection before touching it, then walks a graceful kill
 *      ladder. Anything that changed since the plan was made is skipped, not
 *      guessed at.
 *
 * A plan may only ever contain processes that are safe to lose. Protected OS
 * processes, live owners, stale-heartbeat owners, ecosystem services, the
 * human's foreground applications, other users' processes, and the caller's own
 * tree are excluded by category before a target is even considered.
 */

export const REAP_PLAN_SCHEMA_VERSION = 1;
export const REAP_DEFAULT_TTL_MS = 8 * 60 * 1000;
export const REAP_MIN_TTL_MS = 5 * 60 * 1000;
export const REAP_MAX_TTL_MS = 10 * 60 * 1000;
export const REAP_DEFAULT_GRACE_MS = 1_000;

export type ReapScope = "residual" | "unclaimed" | "third-party" | "anomaly";

export const REAP_SCOPES: readonly ReapScope[] = [
	"residual",
	"unclaimed",
	"third-party",
	"anomaly",
];

const SCOPE_CATEGORY: Record<ReapScope, ProcessCategory> = {
	residual: "owned-residual",
	unclaimed: "unclaimed-agent",
	"third-party": "third-party",
	anomaly: "suspicious-anomaly",
};

/**
 * Categories a plan must never target, whatever scope was requested.
 * `alive-stale-heartbeat` is a liveness, not a category, and is guarded
 * separately below.
 */
const NEVER_TARGETED_CATEGORIES: readonly ProcessCategory[] = [
	"protected",
	"owned-live",
	"ecosystem-service",
	"user-active-heavy",
];

const NEVER_TARGETED_REASONS: Record<ProcessCategory, string> = {
	protected:
		"OS, session, security, shared-runtime, other-user, and caller-tree processes are never reclaimed",
	"owned-live": "A live owner still holds a claim on this process",
	"owned-residual": "Reclaimable: the owning session ended or its identity died",
	"ecosystem-service": "Shared services other tools depend on are never reclaimed",
	"unclaimed-agent": "Agent process with no registry claim; only reclaimable when explicitly scoped",
	"user-active-heavy": "The human is using this application right now",
	"suspicious-anomaly": "Advisory evidence only; reclaimable only when explicitly scoped",
	"third-party": "User-scope process with no role; reclaimable only when explicitly scoped",
};

export interface ReapTarget {
	/** Stable, human-readable identity hash: `pid-<pid>-<8 hex>`. */
	targetId: string;
	pid: number;
	identity: ProcessIdentity;
	category: ProcessCategory;
	rssBytes: number;
	reason: string;
	stopHint?: string;
	optInRequired: boolean;
}

export interface ReapNeverTargeted {
	category: ProcessCategory;
	count: number;
	reason: string;
}

export interface ReapPlan {
	schemaVersion: 1;
	planToken: string;
	scope: ReapScope;
	createdAt: string;
	expiresAt: string;
	ttlMs: number;
	sessionFingerprint: string;
	platform: SupportedPlatform;
	bootId: string;
	ramFreeBytes: number | null;
	targets: ReapTarget[];
	neverTargeted: ReapNeverTargeted[];
	warnings: string[];
}

export interface PlanReapOptions {
	iduHome?: string;
	adapter?: OsAdapter;
	scope?: ReapScope;
	now?: number | (() => number);
	ttlMs?: number;
	callerPid?: number;
	sessionFingerprint?: string;
	/** Injected snapshot for embedding and tests; skips a second OS probe. */
	snapshot?: MachineStatusSnapshot;
	providers?: ExternalClaimProvider[];
	harnessExecutables?: HarnessExecutableMap;
	serviceCatalog?: readonly KnownEcosystemService[];
	thresholds?: Partial<ClassificationThresholds>;
	currentUser?: string | null;
}

export type ReapKillMethod = "stop-hint" | "graceful" | "force";

export interface ReapTargetOutcome {
	targetId: string;
	pid: number;
	category: ProcessCategory;
	rssBytes: number;
	reason: string;
	methods?: ReapKillMethod[];
}

export interface ReapKeptAlive {
	category: ProcessCategory;
	count: number;
	reason: string;
}

export interface ReapApplyReport {
	ok: boolean;
	planToken: string;
	reason?: string;
	ramFreeBeforeBytes: number;
	ramFreeAfterBytes: number;
	freedBytes: number;
	terminated: ReapTargetOutcome[];
	skipped: ReapTargetOutcome[];
	keptAliveSummary: ReapKeptAlive[];
}

/**
 * The kill ladder is injected so unit tests never touch a real process and so
 * embedded callers can supply a platform-specific terminator.
 */
export interface ReapTerminator {
	/** Runs a whitelisted stop hint (for example `gradlew --stop`). */
	runStopHint(hint: string, target: ReapTarget): Promise<boolean>;
	/** Requests a graceful termination (SIGTERM / `taskkill /PID`). */
	requestGracefulStop(target: ReapTarget): Promise<boolean>;
	/** Last resort: force-kills the process tree. */
	requestTreeKill(target: ReapTarget): Promise<boolean>;
}

export interface ApplyReapOptions {
	planToken: string;
	include?: string[];
	iduHome?: string;
	adapter?: OsAdapter;
	terminator?: ReapTerminator;
	now?: number | (() => number);
	graceMs?: number;
	sessionFingerprint?: string;
	recordLedger?: (record: DecisionRecord) => void;
	projectId?: string;
	providers?: ExternalClaimProvider[];
	harnessExecutables?: HarnessExecutableMap;
	serviceCatalog?: readonly KnownEcosystemService[];
	thresholds?: Partial<ClassificationThresholds>;
	currentUser?: string | null;
	callerPid?: number;
}

function resolveClock(now: number | (() => number) | undefined): () => number {
	if (typeof now === "function") return now;
	return () => now ?? Date.now();
}

function delay(ms: number): Promise<void> {
	if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
	return new Promise((resolveDelay) => {
		const timer = setTimeout(resolveDelay, ms);
		timer.unref?.();
	});
}

/** TTLs shorter than five minutes invite accidents; longer than ten invite drift. */
export function clampReapTtl(ttlMs: number | undefined): number {
	const value =
		typeof ttlMs === "number" && Number.isFinite(ttlMs) && ttlMs > 0
			? ttlMs
			: REAP_DEFAULT_TTL_MS;
	return Math.min(REAP_MAX_TTL_MS, Math.max(REAP_MIN_TTL_MS, value));
}

/**
 * Identity of the session that created the plan. A plan minted by one session
 * must never be applied by another, even on the same machine.
 */
export function currentReapSessionFingerprint(): string {
	for (const key of ["IDU_SESSION_ID", "IDU_MCP_SESSION_ID", "OPENCODE_SESSION_ID"]) {
		const value = process.env[key]?.trim();
		if (value) return `${key.toLowerCase()}:${value}`;
	}
	return `pid:${process.pid}`;
}

export function isValidPlanToken(token: string): boolean {
	return /^[a-f0-9]{64}$/.test(token.trim());
}

export function getReapPlanDir(iduHome?: string): string {
	return join(getEcosystemDir(iduHome), "reap-plans");
}

export function getReapPlanPath(planToken: string, iduHome?: string): string {
	return join(getReapPlanDir(iduHome), `${planToken}.json`);
}

export function loadReapPlan(
	planToken: string,
	options: { iduHome?: string } = {},
): ReapPlan | null {
	const token = typeof planToken === "string" ? planToken.trim() : "";
	// The token is hashed content, never a caller-controlled path fragment.
	if (!isValidPlanToken(token)) return null;
	const plan = readJsonFile<ReapPlan>(getReapPlanPath(token, options.iduHome));
	if (!plan || plan.schemaVersion !== REAP_PLAN_SCHEMA_VERSION) return null;
	if (plan.planToken !== token || !Array.isArray(plan.targets)) return null;
	if (
		typeof plan.scope !== "string" ||
		!REAP_SCOPES.includes(plan.scope as ReapScope) ||
		typeof plan.expiresAt !== "string" ||
		typeof plan.sessionFingerprint !== "string"
	) {
		return null;
	}
	for (const target of plan.targets) {
		if (
			!target ||
			typeof target.targetId !== "string" ||
			typeof target.pid !== "number" ||
			!target.identity ||
			typeof target.identity.pid !== "number" ||
			typeof target.identity.startTime !== "string" ||
			typeof target.identity.exePath !== "string"
		) {
			return null;
		}
	}
	// The token is the content hash. A plan file edited after minting no longer
	// matches its own name and is treated as unknown, never as an instruction.
	const expected = computePlanToken({
		scope: plan.scope as ReapScope,
		expiresAt: plan.expiresAt,
		sessionFingerprint: plan.sessionFingerprint,
		targets: plan.targets,
	});
	if (expected !== token) return null;
	return plan;
}

function normalizeOsUser(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const parts = trimmed.split(/[\\/]/);
	return (parts[parts.length - 1] ?? trimmed).toLowerCase();
}

function isOtherUserProcess(
	proc: Pick<ClassifiedProcess, "osUser">,
	currentUser: string | null,
): boolean {
	const processUser = normalizeOsUser(proc.osUser);
	const me = normalizeOsUser(currentUser);
	return Boolean(processUser && me && processUser !== me);
}

function processIdentity(proc: ClassifiedProcess): ProcessIdentity {
	return {
		bootId: proc.bootId,
		pid: proc.pid,
		startTime: proc.startTime,
		exePath: proc.exePath,
	};
}

function buildTargetId(identity: ProcessIdentity, platform: SupportedPlatform): string {
	const digest = createHash("sha256")
		.update(
			[
				identity.bootId,
				String(identity.pid),
				identity.startTime,
				normalizeExePath(identity.exePath, platform),
			].join("\u0000"),
		)
		.digest("hex")
		.slice(0, 8);
	return `pid-${identity.pid}-${digest}`;
}

function computePlanToken(input: {
	scope: ReapScope;
	expiresAt: string;
	sessionFingerprint: string;
	targets: readonly ReapTarget[];
}): string {
	const canonical = JSON.stringify({
		scope: input.scope,
		expiresAt: input.expiresAt,
		sessionFingerprint: input.sessionFingerprint,
		targets: [...input.targets]
			.sort((left, right) => left.targetId.localeCompare(right.targetId))
			.map((target) => ({
				targetId: target.targetId,
				category: target.category,
				identity: {
					bootId: target.identity.bootId,
					pid: target.identity.pid,
					startTime: target.identity.startTime,
					exePath: target.identity.exePath,
				},
				// The stop hint is executed and the opt-in flag decides whether a
				// kill requires an explicit include. Mutating either in the saved
				// plan must invalidate its token.
				stopHint: target.stopHint ?? null,
				optInRequired: target.optInRequired === true,
			})),
	});
	return createHash("sha256").update(canonical).digest("hex");
}

interface StopHintBinding {
	identity: ProcessIdentity;
	stopHint: string;
}

/**
 * Stop hints stay attached to the exact process identity that registered
 * them. A bare PID is not enough: once the PID is recycled, the hint belongs
 * to a process that is already gone.
 */
function stopHintsByIdentity(iduHome: string): StopHintBinding[] {
	const hints: StopHintBinding[] = [];
	try {
		const state = loadRegistryState({ iduHome });
		for (const claim of state.claims.values()) {
			const identity = claim.identity;
			if (claim.releasedAt || !identity || !claim.stopHint) continue;
			if (!identity.startTime || !identity.exePath) continue;
			hints.push({ identity, stopHint: claim.stopHint });
		}
	} catch {
		/* a broken registry degrades to "no stop hints", never to a failed plan */
	}
	return hints;
}

function findStopHint(
	hints: readonly StopHintBinding[],
	identity: ProcessIdentity,
	platform: SupportedPlatform,
): string | undefined {
	return hints.find((hint) => sameProcess(hint.identity, identity, platform))?.stopHint;
}

function summarizeNeverTargeted(snapshot: MachineStatusSnapshot): ReapNeverTargeted[] {
	return NEVER_TARGETED_CATEGORIES.map((category) => ({
		category,
		count: snapshot.counts[category] ?? 0,
		reason: NEVER_TARGETED_REASONS[category],
	}));
}

/**
 * Builds an expiring reap plan from one machine snapshot.
 *
 * The default scope is `residual`: the only category that is safe to reclaim
 * without a human naming it, because its owning session is already gone. Every
 * other scope is opt-in twice: once by scope, and again per target on apply.
 */
export async function planReap(options: PlanReapOptions = {}): Promise<ReapPlan> {
	const nowFn = resolveClock(options.now);
	const nowMs = nowFn();
	const iduHome = options.iduHome ?? getIduHome();
	const scope = options.scope ?? "residual";
	if (!REAP_SCOPES.includes(scope)) {
		throw new Error(
			`Unknown reap scope '${String(scope)}'. Expected one of: ${REAP_SCOPES.join(", ")}.`,
		);
	}
	const ttlMs = clampReapTtl(options.ttlMs);
	const sessionFingerprint = options.sessionFingerprint ?? currentReapSessionFingerprint();
	const callerPid = options.callerPid ?? process.pid;

	const snapshot =
		options.snapshot ??
		(await buildMachineStatusSnapshot({
			iduHome,
			adapter: options.adapter,
			fresh: true,
			now: nowFn,
			providers: options.providers,
			harnessExecutables: options.harnessExecutables,
			serviceCatalog: options.serviceCatalog,
			thresholds: options.thresholds,
			currentUser: options.currentUser,
			callerPid,
			includeProcesses: true,
		}));

	const platform = snapshot.platform;
	const callerTree = collectProcessTreePids(snapshot.processes, callerPid);
	const hints = stopHintsByIdentity(iduHome);
	const wantedCategory = SCOPE_CATEGORY[scope];
	const warnings = [...snapshot.warnings];
	const targets: ReapTarget[] = [];

	for (const proc of snapshot.processes) {
		if (proc.category !== wantedCategory) continue;
		// Defense in depth: the classifier already refuses to reach these tiers,
		// but a plan must be safe even when fed a hand-built snapshot.
		if (NEVER_TARGETED_CATEGORIES.includes(proc.category)) continue;
		if (proc.liveness === "alive-stale-heartbeat") continue;
		if (callerTree.has(proc.pid)) continue;
		if (isOtherUserProcess(proc, snapshot.currentUser)) continue;

		const identity = processIdentity(proc);
		if (!identity.startTime || !identity.exePath) {
			warnings.push(
				`pid ${proc.pid} has no complete identity and cannot be revalidated before a kill; excluded from the plan`,
			);
			continue;
		}

		targets.push({
			targetId: buildTargetId(identity, platform),
			pid: proc.pid,
			identity,
			category: proc.category,
			rssBytes: proc.rssBytes,
			reason: proc.reason,
			stopHint: findStopHint(hints, identity, platform),
			optInRequired: scope !== "residual",
		});
	}
	targets.sort((left, right) => left.pid - right.pid);

	const createdAt = new Date(nowMs).toISOString();
	const expiresAt = new Date(nowMs + ttlMs).toISOString();
	const planToken = computePlanToken({ scope, expiresAt, sessionFingerprint, targets });
	const plan: ReapPlan = {
		schemaVersion: REAP_PLAN_SCHEMA_VERSION,
		planToken,
		scope,
		createdAt,
		expiresAt,
		ttlMs,
		sessionFingerprint,
		platform,
		bootId: snapshot.bootId,
		ramFreeBytes: snapshot.live?.memory.availableBytes ?? null,
		targets,
		neverTargeted: summarizeNeverTargeted(snapshot),
		warnings,
	};

	// Persisted atomically so `--apply <token>` can validate the same intent
	// from another process, and so an expired plan cannot be re-minted silently.
	writeJsonAtomic(getReapPlanPath(planToken, iduHome), plan);
	return plan;
}

/**
 * Parses a stop hint into a safe, shell-free command. Only a bare canonical
 * `gradle --stop` / `gradlew --stop` is accepted: any path separator, drive
 * letter, relative prefix, or `.bat`/`.cmd` suffix could name an arbitrary
 * executable and is rejected outright.
 */
export function parseSafeStopHint(hint: string): { command: string; args: string[] } | null {
	const trimmed = (hint ?? "").trim();
	if (!trimmed) return null;
	// A stop hint is executed, so it is parsed, never passed through a shell.
	if (/[;&|<>`$(){}\r\n]/.test(trimmed)) return null;
	const tokens = trimmed.split(/\s+/);
	if (tokens.length !== 2 || tokens[1] !== "--stop") return null;
	const command = tokens[0].replace(/^"+|"+$/g, "");
	if (!/^gradlew?$/i.test(command)) return null;
	return { command, args: ["--stop"] };
}

export interface ReapCommandExecution {
	cwd?: string;
	stdio: "ignore";
	timeout: number;
	shell: false;
	windowsHide?: boolean;
}

export type ReapCommandRunner = (
	command: string,
	args: string[],
	options: ReapCommandExecution,
) => unknown;

/**
 * Real kill ladder. Every rung is best-effort: a failed graceful request still
 * escalates, and a failed force request is reported as a surviving process by
 * the caller instead of being hidden.
 */
export function createDefaultReapTerminator(
	options: {
		platform?: SupportedPlatform;
		timeoutMs?: number;
		/** Test seam; production always uses execFileSync with shell disabled. */
		execFileImpl?: ReapCommandRunner;
	} = {},
): ReapTerminator {
	const platform = options.platform ?? (process.platform as SupportedPlatform);
	const timeoutMs = options.timeoutMs ?? 30_000;
	const execFile: ReapCommandRunner =
		options.execFileImpl ??
		((command, args, execOptions) => execFileSync(command, args, execOptions));

	return {
		async runStopHint(hint: string) {
			const parsed = parseSafeStopHint(hint);
			if (!parsed) return false;
			try {
				// Never reach the command through a shell: the parsed command is
				// a bare executable name and the only argument is --stop.
				execFile(parsed.command, parsed.args, {
					stdio: "ignore",
					timeout: timeoutMs,
					shell: false,
					windowsHide: true,
				});
				return true;
			} catch {
				return false;
			}
		},
		async requestGracefulStop(target: ReapTarget) {
			try {
				if (platform === "win32") {
					execFileSync("taskkill", ["/PID", String(target.pid)], {
						stdio: "ignore",
						timeout: 10_000,
						windowsHide: true,
					});
				} else {
					process.kill(target.pid, "SIGTERM");
				}
				return true;
			} catch {
				return false;
			}
		},
		async requestTreeKill(target: ReapTarget) {
			try {
				// Compared and ended while it is held open: its number may be of another process since it was inspected.
				if (platform === "win32") return await killRecordedProcess(target.pid, parseStart(target.identity.startTime));
				killProcessTree(target.pid);
				return true;
			} catch {
				return false;
			}
		},
	};
}

function outcomeFor(target: ReapTarget, reason: string): ReapTargetOutcome {
	return {
		targetId: target.targetId,
		pid: target.pid,
		category: target.category,
		rssBytes: target.rssBytes,
		reason,
	};
}

interface RevalidationContext {
	adapter: OsAdapter;
	snapshot: MachineStatusSnapshot;
	processes: ReadonlyMap<number, ClassifiedProcess>;
	callerTree: ReadonlySet<number>;
	platform: SupportedPlatform;
}

/**
 * Re-checks one planned target against the live machine. Returns the exact
 * reason it must be skipped, or null when it is still exactly the process the
 * plan captured and still safe to reclaim.
 */
async function revalidateTarget(
	target: ReapTarget,
	context: RevalidationContext,
): Promise<string | null> {
	const current = context.processes.get(target.pid);
	if (!current) {
		return "Process vanished: its pid is no longer present in the process table";
	}

	switch (current.category) {
		case "protected":
			return "Process is now protected; a plan may never reclaim it";
		case "owned-live":
			return "Process is now owned-live: a live owner still holds its claim";
		case "ecosystem-service":
			return "Process is now an ecosystem-service that other tools depend on";
		case "user-active-heavy":
			return "Process is now user-active-heavy: the human is using it";
		default:
			break;
	}
	if (current.liveness === "alive-stale-heartbeat") {
		return "Heartbeat is stale but the process identity is alive; never reclaimed on wall clock alone";
	}
	if (context.callerTree.has(target.pid)) {
		return "Process belongs to the caller's own process tree";
	}
	if (isOtherUserProcess(current, context.snapshot.currentUser)) {
		return "Process belongs to another OS user";
	}

	const listedIdentity: ProcessIdentity = {
		bootId: current.bootId,
		pid: current.pid,
		startTime: current.startTime,
		exePath: current.exePath,
	};
	if (!sameProcess(target.identity, listedIdentity, context.platform)) {
		return "Process identity changed since the plan was created (PID recycled or executable replaced)";
	}

	const observed = await context.adapter.inspectProcess(target.pid);
	if (!observed) {
		return "Process vanished: live identity inspection found no such process";
	}
	if (!sameProcess(target.identity, observed, context.platform)) {
		return "Process identity changed since the plan was created (PID recycled or executable replaced)";
	}
	return null;
}

interface KillLadderContext {
	adapter: OsAdapter;
	terminator: ReapTerminator;
	graceMs: number;
	platform: SupportedPlatform;
}

async function runKillLadder(
	target: ReapTarget,
	context: KillLadderContext,
): Promise<{ terminated: boolean; reason: string; methods: ReapKillMethod[] }> {
	const methods: ReapKillMethod[] = [];
	const isGone = async (): Promise<boolean> => {
		const observed = await context.adapter.inspectProcess(target.pid);
		return !observed || !sameProcess(target.identity, observed, context.platform);
	};

	if (target.stopHint) {
		const ran = await context.terminator.runStopHint(target.stopHint, target);
		if (ran) {
			methods.push("stop-hint");
			await delay(context.graceMs);
			if (await isGone()) {
				return {
					terminated: true,
					reason: "Terminated through its whitelisted stop hint",
					methods,
				};
			}
		}
	}

	if (await context.terminator.requestGracefulStop(target)) {
		methods.push("graceful");
		await delay(context.graceMs);
		if (await isGone()) {
			return { terminated: true, reason: "Terminated after a graceful stop request", methods };
		}
	}

	if (await context.terminator.requestTreeKill(target)) {
		methods.push("force");
		await delay(context.graceMs);
		if (await isGone()) {
			return { terminated: true, reason: "Terminated by force after the grace period", methods };
		}
	}

	return { terminated: false, reason: "Process survived the kill ladder", methods };
}

type LedgerWriter = (record: DecisionRecord) => void;

function audit(
	write: LedgerWriter,
	projectId: string,
	decision: string,
	targetId: string,
	rationale: string,
): void {
	try {
		write({
			projectId,
			decidedBy: "idu_machine_reap",
			decision,
			targetKind: "machine-reap",
			targetId,
			rationale,
		});
	} catch {
		/* the audit trail is best effort; a read-only ledger must not block a reap */
	}
}

/**
 * Applies one plan token. Nothing is killed until the plan itself is valid, the
 * session matches, and every individual target has been revalidated against the
 * live machine. Both terminated and skipped targets are written to the durable
 * decision ledger.
 */
export async function applyReap(options: ApplyReapOptions): Promise<ReapApplyReport> {
	const nowFn = resolveClock(options.now);
	const nowMs = nowFn();
	const iduHome = options.iduHome ?? getIduHome();
	const planToken = typeof options.planToken === "string" ? options.planToken.trim() : "";
	const writeLedger: LedgerWriter = options.recordLedger ?? recordDecision;
	const projectId = options.projectId ?? "machine-ecosystem";

	const rejection = (reason: string): ReapApplyReport => {
		audit(writeLedger, projectId, `Refused reap plan: ${reason}`, planToken, reason);
		// A rejected apply touches nothing, so the cheap cached reading is the
		// honest measurement: before and after are the same moment.
		const cached = readJsonFile<LiveSnapshot>(getLiveSnapshotPath(iduHome));
		const available = cached?.memory?.availableBytes ?? 0;
		return {
			ok: false,
			planToken,
			reason,
			ramFreeBeforeBytes: available,
			ramFreeAfterBytes: available,
			freedBytes: 0,
			terminated: [],
			skipped: [],
			keptAliveSummary: [],
		};
	};

	if (!isValidPlanToken(planToken)) {
		return rejection("Refused: the plan token is not a valid reap plan identifier.");
	}

	const plan = loadReapPlan(planToken, { iduHome });
	if (!plan) {
		return rejection(`Refused: unknown reap plan token '${planToken}'.`);
	}

	const expiresMs = Date.parse(plan.expiresAt);
	if (!Number.isFinite(expiresMs)) {
		return rejection("Refused: the reap plan carries no valid expiry timestamp.");
	}
	if (nowMs > expiresMs) {
		return rejection(
			`Refused: the reap plan expired at ${plan.expiresAt}. Run 'machine reap --plan' again.`,
		);
	}

	const fingerprint = options.sessionFingerprint ?? currentReapSessionFingerprint();
	if (plan.sessionFingerprint !== fingerprint) {
		return rejection(
			"Refused: the reap plan belongs to a different session; re-plan from this session.",
		);
	}

	const includeSet = new Set(
		(options.include ?? []).map((value) => String(value).trim()).filter(Boolean),
	);
	if (plan.scope !== "residual" && includeSet.size === 0) {
		return rejection(
			`Refused: scope '${plan.scope}' requires an explicit include list of target IDs.`,
		);
	}

	const adapter = options.adapter ?? createNativeOsAdapter();
	const callerPid = options.callerPid ?? process.pid;
	const snapshot = await buildMachineStatusSnapshot({
		iduHome,
		adapter,
		fresh: true,
		now: nowFn,
		providers: options.providers,
		harnessExecutables: options.harnessExecutables,
		serviceCatalog: options.serviceCatalog,
		thresholds: options.thresholds,
		currentUser: options.currentUser,
		callerPid,
		includeProcesses: true,
	});

	const ramFreeBefore = snapshot.live?.memory.availableBytes ?? 0;
	const platform = snapshot.platform;
	const context: RevalidationContext = {
		adapter,
		snapshot,
		processes: new Map(snapshot.processes.map((proc) => [proc.pid, proc])),
		callerTree: collectProcessTreePids(snapshot.processes, callerPid),
		platform,
	};
	const terminator = options.terminator ?? createDefaultReapTerminator({ platform });
	const graceMs = options.graceMs ?? REAP_DEFAULT_GRACE_MS;

	const terminated: ReapTargetOutcome[] = [];
	const skipped: ReapTargetOutcome[] = [];

	for (const target of plan.targets) {
		const selected =
			plan.scope === "residual"
				? includeSet.size === 0 || includeSet.has(target.targetId)
				: includeSet.has(target.targetId);
		if (!selected) {
			skipped.push(
				outcomeFor(
					target,
					plan.scope === "residual"
						? "Excluded by the caller include filter"
						: "Target requires explicit include opt-in; no include entry was provided",
				),
			);
			continue;
		}
		if (target.optInRequired && !includeSet.has(target.targetId)) {
			skipped.push(outcomeFor(target, "Target requires explicit include opt-in"));
			continue;
		}

		const skipReason = await revalidateTarget(target, context);
		if (skipReason) {
			skipped.push(outcomeFor(target, skipReason));
			continue;
		}

		const ladder = await runKillLadder(target, { adapter, terminator, graceMs, platform });
		if (ladder.terminated) {
			terminated.push({ ...outcomeFor(target, ladder.reason), methods: ladder.methods });
		} else {
			skipped.push(outcomeFor(target, ladder.reason));
		}
	}

	let ramFreeAfter = ramFreeBefore;
	try {
		const after = await getLiveSnapshot({ iduHome, adapter, fresh: true, now: nowFn });
		ramFreeAfter = after.memory.availableBytes;
	} catch {
		/* the pre-reap reading remains the honest floor */
	}
	const freedBytes = Math.max(0, ramFreeAfter - ramFreeBefore);

	for (const outcome of terminated) {
		audit(
			writeLedger,
			projectId,
			`Terminated ${outcome.category} process ${outcome.pid}: ${outcome.reason}`,
			outcome.targetId,
			`plan ${planToken}; ladder ${outcome.methods?.join(" -> ") ?? "unknown"}; resident ${outcome.rssBytes} bytes`,
		);
	}
	for (const outcome of skipped) {
		audit(
			writeLedger,
			projectId,
			`Skipped ${outcome.category} process ${outcome.pid}: ${outcome.reason}`,
			outcome.targetId,
			`plan ${planToken}; the process was deliberately left alive`,
		);
	}
	audit(
		writeLedger,
		projectId,
		`Applied reap plan ${planToken}: ${terminated.length} terminated, ${skipped.length} skipped, ${freedBytes} bytes freed`,
		planToken,
		`scope ${plan.scope}; session ${plan.sessionFingerprint}`,
	);

	// A plan is single-use. Removing it after a successful apply makes replay
	// impossible instead of merely harmless. Best effort: a read-only home must
	// not turn a completed reap into a failure.
	try {
		rmSync(getReapPlanPath(planToken, iduHome), { force: true });
	} catch {
		/* the token is already invalidated by the applied audit trail */
	}

	return {
		ok: true,
		planToken,
		ramFreeBeforeBytes: ramFreeBefore,
		ramFreeAfterBytes: ramFreeAfter,
		freedBytes,
		terminated,
		skipped,
		keptAliveSummary: summarizeNeverTargeted(snapshot),
	};
}
