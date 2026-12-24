#!/usr/bin/env node
import { withoutOwnPathRule } from "./git-safe.js";
import {
	appendFileSync,
	readFileSync,
	readdirSync,
	writeFileSync,
	openSync,
	closeSync,
	writeSync,
	statSync,
	unlinkSync,
	existsSync,
	readSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IDU_HOME } from "./config.js";
import type { FailureOrigin, RunnerSpec, RunRecord, SessionTreeEntry, StructuredErrorClass } from "./types.js";
import { trustedUsage } from "./cli-capabilities.js";
import { captureCliFingerprint, computeBriefHash } from "./cli-fingerprint.js";
import { isNoRulesActive, recordRunOutcomeForRemediations } from "./remediations.js";
import { removeLabSync } from "./lab.js";
import {
	writeSessionRecordAtomic,
	loadSessionTree,
	upsertSessionTreeEntry,
} from "./process-manager.js";
import { closeLeftoverServers } from "./leftover-servers.js";
import { isProcessAlive, sampleProcessRssBytes } from "./process-utils.js";
import { killChildTreeAsync, probeRunDescendants } from "./poda/terminal/process-kill.js";
import { cleanupRunTmp, prepareRunTmp, sweepStaleRunTmp } from "./run-tmp.js";
import { shouldCountTurn, canonicalHarnessName } from "./session-policy.js";
import { higherTier } from "./data-tiers.js";
import { getSessionKey, extractNativeSessionId } from "./session-ids.js";
import { describeOutcome, extractSummaryOutcome } from "./summary.js";
import { COUNTS_WHOLE_SESSION, extractUsage, usageOfRun } from "./usage.js";
import { redactSecretsInText } from "./security-scan.js";
import { errorMessage } from "./errors.js";
import { DISK_SYNC_INTERVAL_MS, STARTUP_GRACE_MS } from "./timeouts.js";
import { NAN_BASE_URL, resolveNanApiKey } from "./nan-auth.js";
import { captureProcessIdentity } from "./ecosystem/handshake.js";
import { askStartTime, parseStart, startText, type ProcessStart } from "./process-start.js";
import {
	addClaim,
	endSession,
	heartbeatSession,
	registerSession,
	releaseClaim,
} from "./ecosystem/registry.js";
import { recordProfileFootprint } from "./ecosystem/admission.js";
import { resolveEcosystemEnvOverrides } from "./ecosystem/env-overrides.js";
import {
	detectOpenCodeEngramServer,
	ensureReadOnlyEngramShim,
	mergeOpenCodeReadOnlyEngramConfig,
} from "./worker-memory.js";
import { cleanupWorkerCapsule, sweepStaleCapsules } from "./worker-capsule.js";
import {
	OPENCODE_BACKGROUND_SILENCE_MS,
	OPENCODE_FINISH_GRACE_MS,
	OPENCODE_PROBE_MIN_INTERVAL_MS,
	OpenCodeFinishTracker,
} from "./opencode-finish.js";

const ECOSYSTEM_HEARTBEAT_INTERVAL_MS = 60_000;

const OPENCODE_CLOSED_AFTER_FINISH_NOTE = "The process was closed after it had finished.";
const OPENCODE_BACKGROUND_CLOSED_NOTE =
	"The process was closed after it had finished; a background job was left waiting and was closed.";

type RunnerSpecWithTimings = RunnerSpec & {
	/** Test seam: overrides OPENCODE_FINISH_GRACE_MS for this run. */
	openCodeFinishGraceMs?: number;
	/** Test seam: overrides OPENCODE_BACKGROUND_SILENCE_MS for this run. */
	openCodeBackgroundSilenceMs?: number;
	/** Test seam: overrides OPENCODE_PROBE_MIN_INTERVAL_MS for this run. */
	openCodeProbeIntervalMs?: number;
	/** Test seam: overrides the watchdog interval for this run. */
	watchdogIntervalMs?: number;
};

function positiveMs(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function classifySpawnError(err: unknown): {
	errorClass: StructuredErrorClass;
	failureOrigin: FailureOrigin;
} {
	const code =
		err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
			? ((err as { code: string }).code || "").toUpperCase()
			: "";
	if (code === "ENOENT") {
		return { errorClass: "SPAWN_BINARY_NOT_FOUND", failureOrigin: "host_os" };
	}
	if (code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "UNKNOWN") {
		return { errorClass: "HOST_WINDOWS_FS_OR_DEFENDER", failureOrigin: "host_os" };
	}
	return { errorClass: "SPAWN_FAILED", failureOrigin: "host_os" };
}

/**
 * Builds the in-memory subprocess environment right before `spawn()` so host
 * Nan keys (`qwen`/`codex`) and child-mode flags (`pi`/`gentle-shell`) never
 * get written to disk inside `~/.idu/runtime/*.spec.json` or log headers.
 */
export function buildWorkerSpawnEnv(
	spec: Pick<RunnerSpec, "harness" | "args" | "env">,
	baseEnv: NodeJS.ProcessEnv = process.env,
	homeDir?: string,
	iduHome?: string,
	runTmpDir?: string | null,
): NodeJS.ProcessEnv {
	const merged: NodeJS.ProcessEnv = {
		...withoutOwnPathRule(baseEnv),
		...spec.env,
	};
	try {
		const envOverrides = resolveEcosystemEnvOverrides({
			iduHome,
			existingEnv: merged,
		});
		for (const [key, value] of Object.entries(envOverrides.applied)) {
			merged[key] = value;
		}
	} catch {
		// Copy-safe env overrides are best-effort and must never prevent spawning a worker.
	}
	const harness = canonicalHarnessName(spec.harness.trim().toLowerCase());
	if (harness === "qwen" && spec.args.includes(NAN_BASE_URL) && !merged.OPENAI_API_KEY?.trim()) {
		const nanKey = resolveNanApiKey({ env: merged, homeDir });
		if (nanKey) {
			merged.OPENAI_API_KEY = nanKey;
		}
	}
	if (harness === "codex" && spec.args.some((a) => a.includes('model_provider="nan"')) && !merged.NAN_API_KEY?.trim()) {
		const nanKey = resolveNanApiKey({ env: merged, homeDir });
		if (nanKey) {
			merged.NAN_API_KEY = nanKey;
		}
	}
	if (harness === "gentle-shell" || harness === "pi") {
		if (!merged.GENTLE_PI_AGENTS_CHILD) merged.GENTLE_PI_AGENTS_CHILD = "1";
		if (!merged.GENTLE_PI_AUTONOMOUS_MODE) merged.GENTLE_PI_AUTONOMOUS_MODE = "1";
	}
	if (harness === "opencode" && merged.IDU_WORKER_ENGRAM_WRITE === "false") {
		const isStockCapsule = merged.IDU_WORKER_STOCK === "1";
		const allowedMcps = (merged.IDU_WORKER_ALLOWED_MCPS ?? "")
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean);
		const engramExplicitlyAllowed = allowedMcps.includes("engram");
		const detected = isStockCapsule && !engramExplicitlyAllowed ? { configured: false } : detectOpenCodeEngramServer(homeDir);
		merged.OPENCODE_CONFIG_CONTENT = mergeOpenCodeReadOnlyEngramConfig(
			merged.OPENCODE_CONFIG_CONTENT,
			{
				overrideMcp: detected.configured,
				engramCommand: detected.command,
			},
		);
	}
	// Prepend the platform-native read-only `engram` shim (`engram.exe` on
	// Windows via built-in csc.exe, executable `engram` script on POSIX) to
	// PATH and point ENGRAM_BIN at it so ANY harness (`cmdc`, `agy`, `mcode`,
	// `codex`, `pi`, `gentle-shell`, `claude`, `qwen`) or shell command
	// invoking `engram` is enforced at the Engram MCP server boundary.
	if (merged.IDU_WORKER === "true" && merged.IDU_WORKER_ENGRAM_WRITE === "false") {
		try {
			const shimScriptPath = join(dirname(fileURLToPath(import.meta.url)), "engram-readonly-shim.js");
			const shim = ensureReadOnlyEngramShim(iduHome ?? IDU_HOME, shimScriptPath);
			if (shim) {
				const { shimDir, shimBin } = shim;
				const normShimDir = resolve(shimDir).toLowerCase();
				const pathKeys = Object.keys(merged).filter((k) => k.toLowerCase() === "path");
				const primaryPathKey = pathKeys[0] ?? "PATH";
				const currentPath = pathKeys.map((k) => merged[k]).find((v) => Boolean(v)) ?? "";

				// Only forward IDU_REAL_ENGRAM_BIN when the host explicitly supplied an
				// out-of-PATH ENGRAM_BIN; otherwise let the shim resolve `engram` on
				// stripped PATH so we do not needlessly hand the unshimmed binary path
				// to shell-capable workers.
				const explicitRealBin = merged.ENGRAM_BIN?.trim();
				if (explicitRealBin && !resolve(explicitRealBin).toLowerCase().startsWith(normShimDir)) {
					merged.IDU_REAL_ENGRAM_BIN = explicitRealBin;
				} else {
					delete merged.IDU_REAL_ENGRAM_BIN;
				}
				merged.IDU_ENGRAM_SHIM_DIR = shimDir;
				merged.ENGRAM_BIN = shimBin;

				const alreadyPrepended = currentPath
					.split(delimiter)
					.some((seg) => seg && resolve(seg).toLowerCase() === normShimDir);
				const nextPath = alreadyPrepended
					? currentPath
					: currentPath
						? `${shimDir}${delimiter}${currentPath}`
						: shimDir;
				for (const key of pathKeys) {
					if (key !== primaryPathKey) delete merged[key];
				}
				merged[primaryPathKey] = nextPath;
			}
		} catch {
			// Best-effort OS shim: never block worker startup.
		}
	}
	if (runTmpDir) {
		// Windows env names are case-insensitive: drop every spelling before setting the canonical three.
		for (const key of Object.keys(merged)) {
			if (/^(?:temp|tmp|tmpdir)$/i.test(key)) delete merged[key];
		}
		merged.TEMP = runTmpDir;
		merged.TMP = runTmpDir;
		merged.TMPDIR = runTmpDir;
	}
	return merged;
}

/**
 * Best-effort sweep of abandoned transient `*.spec.json` files older than 5 min
 * in the runtime directory so legacy specs never accumulate on disk.
 */
function sweepStaleRuntimeSpecs(runtimeDir: string, nowMs = Date.now()): void {
	const STALE_SPEC_MS = 5 * 60 * 1000;
	try {
		for (const name of readdirSync(runtimeDir)) {
			if (!name.endsWith(".spec.json")) continue;
			const fullPath = join(runtimeDir, name);
			try {
				const st = statSync(fullPath);
				if (nowMs - st.mtimeMs >= STALE_SPEC_MS) {
					unlinkSync(fullPath);
				}
			} catch {
				// best effort
			}
		}
	} catch {
		// best effort
	}
	sweepStaleCapsules(dirname(runtimeDir), nowMs);
}

function parseArgs(): string {
	const args = process.argv.slice(2);
	const specIndex = args.indexOf("--spec");
	if (specIndex === -1 || !args[specIndex + 1]) {
		console.error("Error: --spec <specPath> is required");
		process.exit(1);
	}
	return args[specIndex + 1];
}

let lastKnownSessionPath: string | null = null;

/** What the earlier runs of this conversation spent, as their records say. One that failed without a figure spent nothing that is known. */
function usageBefore(spec: RunnerSpec): (RunRecord["usage"] | undefined)[] {
	try {
		const runs = loadSessionTree()[getSessionKey(spec.workingDir, spec.sessionId)]?.runs ?? [];
		const records = runs.filter((id) => id !== spec.runId).map((id) => JSON.parse(readFileSync(join(dirname(spec.sessionPath), `${id}.json`), "utf8")) as RunRecord);
		const counted = records.filter((run) => run.usage?.captured || run.status === "completed").map((run) => run.usage);
		return counted.length > 0 ? counted : [undefined];
	} catch {
		return [undefined];
	}
}

async function runDaemon(): Promise<void> {
	const specPath = parseArgs();
	if (!existsSync(specPath)) {
		console.error(`Error: Spec file not found: ${specPath}`);
		process.exit(1);
	}

	let spec: RunnerSpecWithTimings;
	try {
		spec = JSON.parse(readFileSync(specPath, "utf8"));
	} catch (err) {
		console.error(`Error: Failed to parse spec file: ${errorMessage(err)}`);
		process.exit(1);
	}
	lastKnownSessionPath = spec.sessionPath ?? null;
	// Remove temporary runtime spec immediately after reading it into memory so
	// unredacted CLI arguments never linger on disk while the worker runs.
	try {
		unlinkSync(specPath);
	} catch {
		/* best effort; cleanupFiles also retries on exit */
	}
	sweepStaleRuntimeSpecs(dirname(specPath));
	try {
		sweepStaleRunTmp();
	} catch {
		// Best effort: a stale sweep never prevents a run.
	}

	const runnerPid = process.pid;

	if (spec.runnerPidPath) {
		try {
			writeFileSync(spec.runnerPidPath, String(runnerPid), "utf8");
		} catch {
			// best effort
		}
	}

	let record: RunRecord;
	if (existsSync(spec.sessionPath)) {
		try {
			record = JSON.parse(readFileSync(spec.sessionPath, "utf8"));
		} catch {
			record = createInitialRecord(spec, runnerPid);
		}
	} else {
		record = createInitialRecord(spec, runnerPid);
	}

	record.runnerPid = runnerPid;
	const briefHash = computeBriefHash(record.request?.task);
	if (briefHash) record.briefHash = briefHash;
	if (isNoRulesActive({ noRules: spec.noRules, env: { ...process.env, ...spec.env } })) {
		record.activeRuleSetHash = null;
	} else if (record.activeRuleSetHash === undefined) {
		record.activeRuleSetHash = "none";
	}
	const cliFingerprint = captureCliFingerprint(spec.command, spec.args);
	if (cliFingerprint.cliVersion) record.cliVersion = cliFingerprint.cliVersion;
	if (cliFingerprint.cliBinarySha256) record.cliBinarySha256 = cliFingerprint.cliBinarySha256;
	writeSessionRecordAtomic(spec.sessionPath, record);

	// Machine-wide ecosystem registry is advisory. Every call is guarded: a
	// registry failure (disk full, permissions, torn log) must never prevent
	// the worker from running or from finishing.
	const ecosystemClaimIds: string[] = [];
	const ecosystemProfile = record.request?.profile || spec.harness;
	const registerEcosystemSession = (): void => {
		try {
			registerSession({
				sessionId: spec.sessionId,
				harness: spec.harness,
				projectPath: spec.workingDir,
				parentSessionId: spec.parentSessionId,
			});
		} catch {
			/* registry unavailable: worker execution proceeds */
		}
	};
	// Asked once per process: on Windows each question starts a PowerShell, and its answer also says when the process began.
	const identities = new Map<number, ReturnType<typeof captureProcessIdentity>>();
	const identityOf = (pid: number): ReturnType<typeof captureProcessIdentity> => {
		const asked = identities.get(pid) ?? captureProcessIdentity(pid);
		identities.set(pid, asked);
		return asked;
	};
	const claimEcosystemProcess = async (pid?: number, suffix?: string): Promise<void> => {
		try {
			const identity =
				typeof pid === "number" && pid > 0
					? (await identityOf(pid)) ?? undefined
					: undefined;
			const claim = addClaim({
				sessionId: spec.sessionId,
				kind: "process",
				purpose: suffix ? `idu-worker:${ecosystemProfile}:${suffix}` : `idu-worker:${ecosystemProfile}`,
				...(identity ? { identity } : {}),
			});
			ecosystemClaimIds.push(claim.claimId);
		} catch {
			/* registry unavailable: worker execution proceeds */
		}
	};
	const releaseEcosystem = (): void => {
		try {
			for (const claimId of ecosystemClaimIds) {
				releaseClaim(claimId, spec.sessionId);
			}
			endSession(spec.sessionId);
		} catch {
			/* best effort; a later audit releases leftovers */
		}
	};
	registerEcosystemSession();
	void claimEcosystemProcess(runnerPid, "runner");

	let logFd: number;
	try {
		logFd = openSync(spec.logPath, "a");
	} catch (err) {
		record.status = "failed";
		record.error = `Failed to open log file: ${errorMessage(err)}`;
		record.completedAt = new Date().toISOString();
		writeSessionRecordAtomic(spec.sessionPath, record);
		releaseEcosystem();
		process.exit(1);
	}

	try {
		const stat = statSync(spec.logPath);
		if (stat.size === 0) {
			const header = [
				`=== IDU RUN START: ${spec.runId} ===`,
				`Time: ${spec.startedAt || new Date().toISOString()}`,
				`Session: ${spec.sessionId} (Parent: ${spec.parentSessionId || "none"})`,
				`Harness: ${spec.harness}`,
				`Command: ${spec.command} ${spec.args.join(" ")}`,
				`WorkingDir: ${spec.workingDir}`,
				`Runner PID: ${runnerPid}`,
				`===========================================`,
				"",
				"",
			].join("\n");
			writeSync(logFd, header);
		}
	} catch {
		// best effort
	}

	// Each run gets its own temporary folder before the CLI starts. If it
	// cannot be created, the run continues with the normal TEMP/TMP/TMPDIR.
	const runTmp = prepareRunTmp(spec.runId);
	if (!runTmp.dir) {
		try {
			writeSync(logFd, `\n[idu-pi] Temporary folder unavailable (${runTmp.error ?? "unknown error"}); using the normal TEMP/TMP/TMPDIR.\n`);
		} catch {
			// best effort
		}
	}

	// Never route worker args through a shell: task text and config values are
	// not shell-escaped, and unwrapCmdExecutable has already resolved any
	// .cmd/.bat shim to a real executable (or refused it) before this point.

	// The stream starts after the runner's own header/warning. Captured before
	// spawn so output the child writes immediately is still read by the tracker.
	let lastKnownLogSize = 0;
	try {
		lastKnownLogSize = statSync(spec.logPath).size;
	} catch {}

	let child: ReturnType<typeof spawn>;
	try {
		child = spawn(spec.command, spec.args, {
			cwd: spec.workingDir,
			env: buildWorkerSpawnEnv(spec, process.env, undefined, undefined, runTmp.dir),
			stdio: ["ignore", logFd, logFd],
			shell: false,
			windowsHide: true,
		});
	} catch (spawnErr) {
		const classified = classifySpawnError(spawnErr);
		record.status = "failed";
		record.errorClass = classified.errorClass;
		record.failureOrigin = classified.failureOrigin;
		record.error = errorMessage(spawnErr);
		record.completedAt = new Date().toISOString();
		writeSessionRecordAtomic(spec.sessionPath, record);
		releaseEcosystem();
		cleanupFiles(spec);
		try {
			closeSync(logFd);
		} catch {}
		process.exit(1);
	}

	const childPid = child.pid;
	if (childPid) void claimEcosystemProcess(childPid, "child");
	record.pid = childPid;
	record.status = "running";
	writeSessionRecordAtomic(spec.sessionPath, record);
	// When each process began, so that ending them later never ends a stranger with the same number. Both are alive while this asks:
	// the runner is this process, and the system keeps the number of a child until its parent knows that it ended.
	let childStartedAt: ProcessStart | null = null;
	const recordStart = async (pid: number, field: "pidStartedAt" | "runnerPidStartedAt"): Promise<void> => {
		for (let attempt = 0; attempt < 3 && !isCompleted; attempt++) {
			// Elsewhere the two are written in different ways, and asking costs little.
			const known = attempt === 0 && process.platform === "win32" ? Date.parse((await identityOf(pid))?.startTime ?? "") : Number.NaN;
			const began = Number.isFinite(known) ? known : await askStartTime(pid);
			if (isCompleted) return;
			if (began === null) continue;
			if (pid === childPid && childStartedAt === null) childStartedAt = began;
			record[field] = startText(began);
			try {
				writeSessionRecordAtomic(spec.sessionPath, record);
			} catch {
				// The next write of the record carries it.
			}
			return;
		}
	};

	if (childPid) {
		try {
			writeFileSync(spec.pidPath, String(childPid), "utf8");
		} catch {
			// best effort
		}

		// The lock is not rewritten here. `workerPid` was written but never read,
		// and a truncate-then-write let a concurrent reader see a half-written
		// lock and mistake a live one for corrupt.
	}

	const startMs = Date.now();
	let lastActivityTime = Date.now();
	let firstByteReceived = false;

	// Only OpenCode's stream has a final marker known with certainty. Other
	// harnesses keep exactly their previous watchdog behavior.
	const openCodeFinishTracker =
		canonicalHarnessName(spec.harness) === "opencode" ? new OpenCodeFinishTracker() : null;
	let logReadFd: number | null = null;
	if (openCodeFinishTracker) {
		try {
			logReadFd = openSync(spec.logPath, "r");
		} catch {
			openCodeFinishTracker.disable();
		}
	}
	const finishGraceMs = positiveMs(spec.openCodeFinishGraceMs, OPENCODE_FINISH_GRACE_MS);
	const backgroundSilenceMs = positiveMs(spec.openCodeBackgroundSilenceMs, OPENCODE_BACKGROUND_SILENCE_MS);
	const probeIntervalMs = positiveMs(spec.openCodeProbeIntervalMs, OPENCODE_PROBE_MIN_INTERVAL_MS);
	const watchdogIntervalMs = positiveMs(spec.watchdogIntervalMs, 3_000);
	let lastFinishProbeAt = Number.NEGATIVE_INFINITY;
	let finishProbeInFlight = false;

	// Child RSS footprint sampling rides the 3 s watchdog, once a minute. It is deliberately sparse and fully best-effort: a failed OS
	// probe must never alter, delay, or fail the run.
	let watchdogTicks = 0;
	let rssSamples = 0;
	let rssPeakBytes = 0;
	let rssSumBytes = 0;

	let isCompleted = false;
	let closedAfterFinishNote: string | null = null;
	let terminationRequested = false;
	/** The child was ended and it could not be known whether all that it started was. */
	let treeUnconfirmed = false;
	void recordStart(runnerPid, "runnerPidStartedAt");
	const childStartReady = childPid ? recordStart(childPid, "pidStartedAt") : Promise.resolve();
	void childStartReady;
	let watchdogTimer: NodeJS.Timeout | null = null;
	let fallbackTimer: NodeJS.Timeout | null = null;
	let ending: Promise<void> = Promise.resolve();

	const finalize = (
		exitCode: number | null,
		overrideStatus?: "completed" | "failed" | "timeout",
		errorMsg?: string,
	) => {
		if (isCompleted) return;
		isCompleted = true;

		if (watchdogTimer) clearInterval(watchdogTimer);
		if (fallbackTimer) clearTimeout(fallbackTimer);
		// The lab cleans up after itself; this covers a lab process that was killed.
		if (spec.lab) removeLabSync(spec.runId);

		const closedAfterFinish = closedAfterFinishNote;
		if (closedAfterFinish) {
			// Our own close (SIGKILL/taskkill) must not turn a finished run into a failure.
			exitCode = 0;
			overrideStatus = "completed";
		}

		record.exitCode = exitCode;
		record.completedAt = new Date().toISOString();

		if (overrideStatus) {
			record.status = overrideStatus;
		} else if (record.status !== "timeout") {
			record.status = exitCode === 0 ? "completed" : "failed";
		}

		if (closedAfterFinish) {
			record.notice = record.notice ? `${record.notice}; ${closedAfterFinish}` : closedAfterFinish;
		}

		if (errorMsg) {
			record.error = redactSecretsInText(errorMsg);
		} else if (record.error) {
			record.error = redactSecretsInText(record.error);
		}

		try {
			const closeMsg = `\n\n=== PROCESS CLOSED WITH CODE ${exitCode} ===\n`;
			writeSync(logFd, closeMsg);
		} catch {
			// best effort
		}

		try {
			closeSync(logFd);
		} catch {}
		if (logReadFd !== null) {
			try {
				closeSync(logReadFd);
			} catch {}
			logReadFd = null;
		}

		let fullOutput = "";
		try {
			const rawOutput = readFileSync(spec.logPath, "utf8");
			const redactedOutput = redactSecretsInText(rawOutput);
			if (redactedOutput !== rawOutput) {
				try {
					writeFileSync(spec.logPath, redactedOutput, "utf8");
				} catch {
					// best effort
				}
			}
			fullOutput = redactedOutput;
		} catch {
			// best effort
		}

		const summaryOutcome = extractSummaryOutcome(fullOutput, spec.harness, {
			task: record.request?.task,
		});
		if (summaryOutcome.reportedModel) {
			record.reportedModel = summaryOutcome.reportedModel;
		}
		const cleanSummary = redactSecretsInText(summaryOutcome.summary);
		if (record.status !== "timeout") {
			if (summaryOutcome.protocolError) {
				const safeProtocolError = redactSecretsInText(summaryOutcome.protocolError);
				record.status = "failed";
				record.anomalyCode = summaryOutcome.anomalyCode;
				record.errorClass = summaryOutcome.errorClass ?? "HARNESS_ERROR_ENVELOPE";
				record.failureOrigin = summaryOutcome.failureOrigin ?? "cli_protocol";
				record.error = record.error ? `${record.error}; ${safeProtocolError}` : safeProtocolError;
				record.resultSummary = cleanSummary || safeProtocolError;
			} else if (exitCode === 0 && summaryOutcome.emptyOutput) {
				const emptyMsg = "Worker exited 0 without producing any assistant output";
				record.status = "failed";
				record.anomalyCode = "EMPTY_TERMINAL_RESULT";
				record.errorClass = "EMPTY_TERMINAL_RESULT";
				record.failureOrigin = "cli_protocol";
				record.error = record.error || emptyMsg;
				record.resultSummary = emptyMsg;
			} else {
				if (record.status === "failed" && !record.errorClass) {
					record.errorClass = "NONZERO_EXIT";
					record.failureOrigin = "worker_exit";
				}
				record.resultSummary = redactSecretsInText(describeOutcome(summaryOutcome)) || `Process exited with code ${exitCode}`;
				if (summaryOutcome.incomplete) record.incomplete = true;
			}
		}

		// Persist token usage alongside the summary. This is the normal
		// completion path, so it is where the numbers are normally captured;
		// process-manager only has the recovery path.
		const reported = trustedUsage(extractUsage(fullOutput, spec.harness), spec.harness, cliFingerprint);
		const usage = record.isResumed && COUNTS_WHOLE_SESSION.has(canonicalHarnessName(spec.harness)) ? usageOfRun(reported, usageBefore(spec)) : reported;
		if (usage.captured) {
			record.usage = usage;
		}

		try {
			const tree = loadSessionTree();
			const key = getSessionKey(spec.workingDir, spec.sessionId);
			const entry: SessionTreeEntry = tree[key] || {
				sessionId: spec.sessionId,
				parentSessionId: spec.parentSessionId,
				profile: record.request?.profile || "unknown",
				harness: spec.harness,
				workingDir: spec.workingDir,
				createdAt: record.startedAt,
				lastActiveAt: record.completedAt,
				turnCount: 0,
				runs: [],
			};

			// Transactional turns: a run is only a conversational turn if the
			// subprocess actually completed. A failed or timed-out attempt is
			// still recorded in `runs` for audit, but it must not advance
			// turnCount or overwrite nativeSessionId — otherwise a dead CLI
			// (wrong binary, crashed process, rejected session) silently
			// inflates the metrics and can bind the session to a native id
			// that was never accepted.
			const runSucceeded = shouldCountTurn(exitCode, record.status);

			if (runSucceeded) {
				if (!entry.nativeSessionId && fullOutput) {
					const detectedNativeId = extractNativeSessionId(fullOutput, spec.harness);
					if (detectedNativeId) {
						entry.nativeSessionId = detectedNativeId;
					}
				}
				entry.turnCount += 1;
			}
			entry.lastActiveAt = record.completedAt;
			// Failed attempts count too: the model may already have seen the data.
			if (record.tier) entry.tier = higherTier(entry.tier, record.tier);
			if (record.request?.repo !== undefined) entry.lab = true;
			if (!entry.runs.includes(spec.runId)) {
				entry.runs.push(spec.runId);
			}
			tree[key] = entry;
			upsertSessionTreeEntry(key, entry);
		} catch {
			// best effort
		}

		if (rssSamples > 0) {
			const avgRssBytes = Math.round(rssSumBytes / rssSamples);
			record.resourceFootprint = {
				peakRssBytes: rssPeakBytes,
				avgRssBytes,
				samples: rssSamples,
			};
			// Feed the empirical per-profile memory cost back into the ecosystem
			// ledger so admission and `idu-pi optimize` can read it later.
			try {
				recordProfileFootprint({
					profile: ecosystemProfile,
					peakRssBytes: rssPeakBytes,
					avgRssBytes,
					samples: rssSamples,
				});
			} catch {
				/* footprint persistence is advisory */
			}
		}

		record.elapsedMs = Math.max(0, Date.now() - startMs);
		writeSessionRecordAtomic(spec.sessionPath, record);

		try {
			recordRunOutcomeForRemediations(record, {
				noRules: spec.noRules,
				env: { ...process.env, ...spec.env },
			});
		} catch {
			/* fail-open: remediation bookkeeping must never disrupt runner exit */
		}

		releaseEcosystem();

		cleanupFiles(spec);
		// The result is already saved, so nobody waits for this.
		void (async () => {
			// What ends the tree is a child of this process, and would be cut short with it.
			await ending;
			const note = resolve(IDU_HOME, "leftovers.log");
			if (treeUnconfirmed) {
				try {
					// The result may have been saved before this was known.
					appendFileSync(note, `${new Date().toISOString()} ${spec.runId} something that it started may still be running\n`);
				} catch {
					// best effort
				}
			}
			try {
				// Windows does not let anyone delete a folder that a process is in.
				process.chdir(dirname(fileURLToPath(import.meta.url)));
				const closed = await closeLeftoverServers(spec.runId, startMs - 1_000);
				if (closed.length > 0) appendFileSync(note, `${new Date().toISOString()} ${spec.runId} closed ${closed.join(", ")}\n`);
			} catch {
				// best effort
			}
			// Only a completed run whose process tree is confirmed gone frees its own
			// temp folder. Failed, timed-out or unconfirmed runs keep it for the sweep.
			const treeStopped = !childPid || (!isProcessAlive(childPid) && !treeUnconfirmed);
			if (runTmp.dir && record.status === "completed" && record.exitCode === 0 && treeStopped) {
				let cleaned = false;
				for (const waitMs of [0, 250, 750, 1_500]) {
					if (waitMs > 0) await new Promise((done) => setTimeout(done, waitMs));
					if (cleanupRunTmp(spec.runId)) {
						cleaned = true;
						break;
					}
				}
				if (!cleaned) {
					try {
						appendFileSync(note, `${new Date().toISOString()} ${spec.runId} run-tmp cleanup failed\n`);
					} catch {
						// best effort
					}
				}
			}
			process.exit(record.status === "completed" ? 0 : 1);
		})();
	};

	/** Ends the child with all that it started, trying again while it is there. The end of the child finishes the run; if it does not say it, this does. */
	const endTree = (status: "failed" | "timeout", reason: string): void => {
		terminationRequested = true;
		ending = (async () => {
			let ended = await killChildTreeAsync(child);
			for (let tries = 0; tries < 2 && !ended && child?.exitCode === null && child.signalCode === null; tries++) {
				await new Promise((done) => setTimeout(done, 1_000));
				ended = await killChildTreeAsync(child);
			}
			treeUnconfirmed = !ended;
			fallbackTimer = setTimeout(() => finalize(null, status, ended ? reason : `${reason} Something that it started may still be running.`), 2_000);
		})();
	};

	/** Closes a process that already finished its answer; the run stays completed. */
	const closeAfterFinish = (note: string): void => {
		if (closedAfterFinishNote || isCompleted || terminationRequested || record.status !== "running") return;
		closedAfterFinishNote = note;
		ending = (async () => {
			// Wait for the identity the runner recorded, so only the process we started is ended.
			await childStartReady.catch(() => {});
			const began = childStartedAt ?? parseStart(record.pidStartedAt);
			let ended = began === null ? false : await killChildTreeAsync(child, began);
			for (let tries = 0; tries < 2 && !ended && child?.exitCode === null && child?.signalCode === null; tries++) {
				await new Promise((done) => setTimeout(done, 1_000));
				ended = began === null ? false : await killChildTreeAsync(child, began);
			}
			treeUnconfirmed = !ended;
			if (isCompleted) return;
			if (!ended) {
				closedAfterFinishNote = `${note} Something that it started may still be running.`;
			}
			fallbackTimer = setTimeout(() => finalize(0, "completed"), 2_000);
		})();
	};

	const triggerTimeout = (
		reason: string,
		timeoutClass: "HARD_CAP_TIMEOUT" | "IDLE_TIMEOUT" | "EXECUTION_TIMEOUT",
	) => {
		if (record.status !== "running") return;
		record.status = "timeout";
		record.errorClass = timeoutClass;
		record.failureOrigin = "timeout";
		record.error = `Execution timed out: ${reason}`;
		if (process.platform === "win32") return endTree("timeout", record.error);
		if (childPid) void killChildTreeAsync(child);

		fallbackTimer = setTimeout(() => {
			finalize(null, "timeout", `Execution timed out: ${reason}`);
		}, DISK_SYNC_INTERVAL_MS);
		fallbackTimer.unref();
	};

	/** Its owner ended without stopping it: PODA was closed by the system, or failed. */
	const endWithoutOwner = (): void => {
		const reason = "The program that started this run is gone, so the run was ended.";
		record.failureOrigin = "host_os";
		record.error = reason;
		if (watchdogTimer) clearInterval(watchdogTimer);
		endTree("failed", reason);
	};

	let lastDiskSync = Date.now();
	let lastEcosystemHeartbeat = Date.now();

	watchdogTimer = setInterval(() => {
		if (isCompleted || closedAfterFinishNote) return;
		if (spec.ownerPid && !isProcessAlive(spec.ownerPid)) {
			endWithoutOwner();
			return;
		}

		const now = Date.now();
		const elapsedTotal = now - startMs;

		try {
			const currentSize = statSync(spec.logPath).size;
			if (currentSize > lastKnownLogSize) {
				const previousSize = lastKnownLogSize;
				lastActivityTime = now;
				firstByteReceived = true;
				record.lastActivityAt = new Date().toISOString();
				record.bytesEmitted = currentSize;
				lastKnownLogSize = currentSize;
				if (openCodeFinishTracker && !openCodeFinishTracker.disabled && logReadFd !== null) {
					const length = currentSize - previousSize;
					const buffer = Buffer.allocUnsafe(length);
					let read = 0;
					try {
						while (read < length) {
							const got = readSync(logReadFd, buffer, read, length - read, previousSize + read);
							if (got <= 0) break;
							read += got;
						}
					} catch {
						read = -1;
					}
					if (read === length) {
						openCodeFinishTracker.feed(buffer.toString("utf8"));
					} else {
						openCodeFinishTracker.disable();
					}
				}
			} else if (currentSize < lastKnownLogSize && openCodeFinishTracker) {
				openCodeFinishTracker.disable();
			}
		} catch {
			// best effort
		}

		if (now - lastDiskSync > DISK_SYNC_INTERVAL_MS) {
			lastDiskSync = now;
			writeSessionRecordAtomic(spec.sessionPath, record);
		}

		// The registry heartbeat rides the watchdog at roughly one beat per
		// minute; the 3 s tick itself stays as cheap as it was.
		if (now - lastEcosystemHeartbeat >= ECOSYSTEM_HEARTBEAT_INTERVAL_MS) {
			lastEcosystemHeartbeat = now;
			try {
				heartbeatSession(spec.sessionId);
			} catch {
				/* registry unavailable: worker execution proceeds */
			}
		}

		// Sample the child's RSS after ~15 s and then every minute: on Windows each
		// sample starts a process. Wrapped so a platform probe failure never
		// disrupts the run.
		if (childPid) {
			watchdogTicks += 1;
			if (watchdogTicks % 20 === 5) {
				try {
					const rss = sampleProcessRssBytes(childPid);
					if (rss !== null && rss > 0) {
						rssSamples += 1;
						rssSumBytes += rss;
						if (rss > rssPeakBytes) rssPeakBytes = rss;
					}
				} catch {
					/* best effort */
				}
			}
		}

		// A finished answer whose process lingers: before closing, look once at the live descendants. Only the proven root and
		// its proven tree are ended; shared services are left alone, and if the probe cannot be read nothing is closed.
		if (openCodeFinishTracker && record.status === "running" && !terminationRequested) {
			const kind = openCodeFinishTracker.finishKind();
			if (kind) {
				const allowedSilence = kind === "background_wait" ? backgroundSilenceMs : finishGraceMs;
				if (now - lastActivityTime >= allowedSilence && !finishProbeInFlight && now - lastFinishProbeAt >= probeIntervalMs) {
					lastFinishProbeAt = now;
					finishProbeInFlight = true;
					const seenActivity = lastActivityTime;
					const seenLogSize = lastKnownLogSize;
					const seenKind = kind;
					const probePid = childPid;
					void (async () => {
						const probe = await probeRunDescendants(probePid ?? 0, childStartedAt ?? parseStart(record.pidStartedAt));
						finishProbeInFlight = false;
						if (isCompleted || terminationRequested || closedAfterFinishNote || record.status !== "running") return;
						if (!probe.ok) return;
						if (lastActivityTime !== seenActivity) return;
						try {
							if (statSync(spec.logPath).size !== seenLogSize) return;
						} catch {
							return;
						}
						if (openCodeFinishTracker.finishKind() !== seenKind) return;
						// A live descendant that is not a server or a shared service is a tool at work, or a background job alive.
						if (probe.descendants.some((descendant) => descendant.kind === "work")) return;
						closeAfterFinish(seenKind === "background_wait" ? OPENCODE_BACKGROUND_CLOSED_NOTE : OPENCODE_CLOSED_AFTER_FINISH_NOTE);
					})().catch(() => {
						finishProbeInFlight = false;
					});
					return;
				}
			}
		}

		if (spec.hardCapMs && spec.hardCapMs > 0 && elapsedTotal > spec.hardCapMs) {
			triggerTimeout(
				`exceeded hard cap of ${spec.hardCapMs}ms (${Math.round(spec.hardCapMs / 60000)}m)`,
				"HARD_CAP_TIMEOUT",
			);
			return;
		}

		if (spec.streams && spec.idleTimeoutMs && spec.idleTimeoutMs > 0) {
			const allowedSilence = firstByteReceived
				? spec.idleTimeoutMs
				: spec.startupGraceMs || STARTUP_GRACE_MS;
			const silentDuration = now - lastActivityTime;
			if (silentDuration > allowedSilence) {
				triggerTimeout(
					`inactivity for ${silentDuration}ms without output (idle limit ${allowedSilence}ms)`,
					"IDLE_TIMEOUT",
				);
				return;
			}
		} else if (!spec.streams && spec.timeoutMs && spec.timeoutMs > 0) {
			if (elapsedTotal > spec.timeoutMs) {
				triggerTimeout(`reached timeout limit of ${spec.timeoutMs}ms`, "EXECUTION_TIMEOUT");
				return;
			}
		}
	}, watchdogIntervalMs);
	watchdogTimer.unref();

	child.on("error", (err) => {
		const classified = classifySpawnError(err);
		record.errorClass = classified.errorClass;
		record.failureOrigin = classified.failureOrigin;
		finalize(null, "failed", err.message);
	});

	child.on("close", (code) => {
		finalize(code);
	});
}

function createInitialRecord(spec: RunnerSpec, runnerPid: number): RunRecord {
	return {
		runId: spec.runId,
		sessionId: spec.sessionId,
		parentSessionId: spec.parentSessionId,
		isResumed: false,
		request: {
			task: "",
			profile: "",
			workingDir: spec.workingDir,
		},
		profile: {
			harness: spec.harness,
		},
		command: spec.command,
		args: spec.args,
		runnerPid,
		status: "running",
		exitCode: null,
		startedAt: spec.startedAt || new Date().toISOString(),
		logPath: spec.logPath,
	};
}

export function cleanupFiles(spec: RunnerSpec): void {
	if (spec.lockPath && existsSync(spec.lockPath)) {
		try {
			// Only release the lock this run still owns. A stale reclaimer may have
			// replaced it, and deleting that one would free a session another
			// process is actively running.
			const data = JSON.parse(readFileSync(spec.lockPath, "utf8"));
			const owns = spec.lockToken
				? data.token === spec.lockToken
				: typeof data.pid === "number" && data.pid === process.pid;
			if (owns) unlinkSync(spec.lockPath);
		} catch {
			// unparseable or already gone: leave it to the reclaimer
		}
	}
	if (spec.pidPath && existsSync(spec.pidPath)) {
		try {
			unlinkSync(spec.pidPath);
		} catch {}
	}
	if (spec.runnerPidPath && existsSync(spec.runnerPidPath)) {
		try {
			unlinkSync(spec.runnerPidPath);
		} catch {}
	}
	if (spec.specPath && existsSync(spec.specPath)) {
		try {
			unlinkSync(spec.specPath);
		} catch {}
	}
	if (spec.capsuleDir) {
		cleanupWorkerCapsule(spec.capsuleDir);
	}
}

// Only start the daemon when this file is the process entry point. Importing it
// (for example from a test that exercises cleanupFiles) must not spawn a run.
const isMainModule =
	Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMainModule) void runDaemon().catch((err) => {
	console.error("Fatal runner daemon error:", err);
	try {
		const specPath = parseArgs();
		let sessionPath = lastKnownSessionPath;
		if (!sessionPath && existsSync(specPath)) {
			const spec = JSON.parse(readFileSync(specPath, "utf8"));
			sessionPath = spec.sessionPath ?? null;
		}
		if (sessionPath && existsSync(sessionPath)) {
			const rec = JSON.parse(readFileSync(sessionPath, "utf8"));
			rec.status = "failed";
			rec.error = `Fatal runner daemon error: ${err?.message || err}`;
			rec.completedAt = new Date().toISOString();
			writeSessionRecordAtomic(sessionPath, rec);
		}
	} catch {
		// best effort
	}
	process.exit(1);
});
