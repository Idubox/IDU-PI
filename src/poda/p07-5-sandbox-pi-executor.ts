/**
 * PODA's Pi executor in its own Windows sandbox, in place of a Docker container. Pi runs in an AppContainer with no
 * network inside a Job Object. It reaches the broker only through a pipe relay fixed to the broker's own pipe, writes
 * only its workspace, its settings and session (rewritten by PODA before every turn) and its children's output, and
 * reads only its package, its scripts and the mission's memory arm. Its `bash` tool runs poda-sh, because Git for Windows' bash cannot start in an AppContainer.
 *
 * Pi's configuration, its arguments and the reading of its events are the Docker executor's (p07-5-pi-turn-core.ts):
 * only the start, the stop and the cleanup differ. There is no host fallback: a run the sandbox cannot start fails.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { PodaExecutorAdapter, PodaExecutorPlan, PodaExecutorResponse } from "./types.js";
import type { PodaReasoningProfile } from "./p07-5-reasoning-profile.js";
import {
	createPodaPiTurnReader,
	diffSnapshots,
	PODA_PI_LAUNCH_ISOLATION_FLAGS,
	podaPiTurnArgs,
	resetPodaPiAgentDir,
	resolvePodaMaxOutputTokensPerRequest,
	resolvePodaPiReasoningProfile,
	snapshotWorkspaceFiles,
	validatePiPackage,
	verifyPodaPiRetryDisabled,
	type PodaPiToolEvent,
	type PodaPiTurnReader,
} from "./p07-5-pi-turn-core.js";
import { PODA_BROKER_BASE_URL, PODA_BROKER_RELAY_ENV, writePodaBrokerRoute } from "./sandbox/broker-route.js";
import { writePodaSandboxNode } from "./sandbox/sandbox-node.js";
import {
	podaSandboxAvailable,
	prepareSandboxNode,
	prepareSandboxShell,
	runInPodaSandbox,
	type PodaSandboxReport,
	type PodaSandboxResult,
} from "./sandbox/windows-sandbox.js";
import { getIduHome } from "../config-defaults.js";

/** What a sandboxed Pi turn may use: Pi, its children and the agent's commands share it. */
const LIMITS = Object.freeze({ memoryMb: 1024, cpuPercent: 0, maxProcesses: 64 });
/** The broker's own pipe, served by its sandboxed run. */
const BROKER_TARGET = /^container:S-1-15-2-[\d-]+\/poda-[A-Za-z0-9-]{1,80}$/;

export interface PodaSandboxPiExecutorOptions {
	readonly missionId: string;
	readonly workspacePath: string;
	readonly missionDir: string;
	/** The sandboxed broker's pipe, `broker.pipeTarget()`. */
	readonly brokerPipeTarget: string;
	readonly workerToken: string;
	readonly upstreamMode?: "fake_script" | "real_provider";
	readonly modelAlias: string;
	readonly tools: readonly string[];
	readonly maxOutputTokensPerRequest?: number;
	readonly reasoningProfile?: PodaReasoningProfile;
	readonly piPackageDir: string;
	readonly expectedPiVersion?: string;
	/** The mission's memory arm, given to read; tool paths inside it are kept as `/memory/...`, as in Docker. */
	readonly memoryDir?: string | null;
	/**
	 * A plain dependency tree (see sandbox/dependency-tree.ts), given to read. Node finds it from the workspace when it
	 * is the mission folder's `node_modules`, beside the workspace.
	 */
	readonly dependencyDir?: string | null;
	readonly maxWallClockMs: number;
	/** Remaining native-activity budget for the current turn; enforced while Pi's events stream. */
	readonly remainingNativeActivityEvents?: () => number;
	readonly abortSignal?: AbortSignal;
	readonly iduHome?: string;
	readonly onToolEvent?: (event: PodaPiToolEvent & { readonly turn: number }) => void;
	readonly onSessionEvent?: (event: {
		readonly turn: number;
		readonly sessionId: string;
		readonly event: "created" | "resumed";
	}) => void;
}

/** What the sandbox did for one turn: measured by the helper and by PODA from the host, never by Pi. */
export interface PodaSandboxPiRunEvidence {
	readonly name: string | null;
	readonly sid: string | null;
	readonly appContainer: boolean;
	readonly pid: number | null;
	readonly granted: readonly { readonly path: string; readonly write: boolean }[];
	/** Names only: values are never kept. */
	readonly envKeys: readonly string[];
	readonly pipes: NonNullable<PodaSandboxReport["pipes"]>;
	readonly limits: typeof LIMITS;
	readonly shellPath: string;
	readonly exitCode: number | null;
	readonly cleaned: boolean;
	readonly grantsTakenBack: boolean;
	readonly profileDeleted: boolean;
	readonly processesLeftWhenItEnded: number | null;
	readonly processesAfterTheJobEnded: number | null;
	/** PODA stopped the run (a limit, the wall clock or an abort), so its job was closed with what was left in it. */
	readonly forcedTermination: boolean;
	readonly outputOverflow: boolean;
	/** The end of Pi's standard error, to tell why a run failed; Pi's events are on its standard output. */
	readonly stderrTail: string;
}

/** What Pi's events said about a turn: the same fields Docker's evidence keeps. */
export type PodaSandboxPiTurnTelemetry = Partial<ReturnType<PodaPiTurnReader["telemetry"]>>;

export interface PodaSandboxPiTurnEvidence extends PodaSandboxPiTurnTelemetry {
	readonly schemaVersion: 1;
	readonly isolation: "poda-sandbox";
	readonly launchIsolationFlags: readonly string[];
	readonly turn: number;
	readonly sessionId: string;
	readonly resumed: boolean;
	readonly run: PodaSandboxPiRunEvidence | null;
	readonly exitCode: number | null;
	readonly abortedReason: string | null;
	readonly descendantProcessesObserved: boolean;
	readonly sessionFiles: readonly { readonly name: string; readonly sizeBytes: number }[];
	readonly changedFiles: readonly string[];
	readonly toolEvents: readonly PodaPiToolEvent[];
	readonly modelResponsesSimulated: boolean;
	readonly upstreamMode: "fake_script" | "real_provider";
	readonly hostFallbackUsed: false;
	readonly piRetryEffectiveConfig?: PodaExecutorResponse["piRetryEffectiveConfig"];
	readonly maxOutputTokensPerRequest?: number | null;
}

/** `child` is `root` or inside it, by whole path components and in any case, as Windows compares them. */
function inside(root: string, child: string): string | null {
	const rel = relative(resolve(root), resolve(child));
	if (rel === "") return "";
	if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
	return rel;
}

export class PodaSandboxPiExecutor implements PodaExecutorAdapter {
	public readonly adapterId = "poda-sandbox-pi:p07-5";
	public readonly harness = "pi";
	public readonly cliVersion: string;
	public readonly dryRunSafe = false;
	public readonly canApproveSecurity = false as const;
	public readonly maxOutputTokensPerRequest: number;
	public readonly reasoningProfile: PodaReasoningProfile;
	public readonly turnEvidence: PodaSandboxPiTurnEvidence[] = [];
	private turnCounter = 0;
	private readonly packageEvidence: ReturnType<typeof validatePiPackage>;
	private readonly iduHome: string;

	public constructor(private readonly options: PodaSandboxPiExecutorOptions) {
		if (!podaSandboxAvailable()) throw new Error("PODA's sandbox needs Windows and poda-sandbox.exe");
		if (!BROKER_TARGET.test(options.brokerPipeTarget)) {
			throw new Error("the sandboxed Pi reaches only a sandboxed broker's pipe (container:<SID>/<name>)");
		}
		// The mission's folder holds the workspace: PODA owns it, and the package.json that ends Node's search there.
		const workspace = resolve(options.workspacePath);
		// Resolved first: `mission\.` is the mission's folder itself, not a folder of it.
		if (dirname(workspace).toLowerCase() !== resolve(options.missionDir).toLowerCase()) {
			throw new Error("the sandboxed Pi's workspace must be a folder of the mission's own folder");
		}
		// The executor's own folders are rewritten or emptied: the workspace is never one of them.
		const workspaceName = basename(workspace).toLowerCase();
		if (["pi-agent", "pi-session", "pi-sandbox", "package.json"].includes(workspaceName)) {
			throw new Error(`the sandboxed Pi's workspace cannot be the executor's own ${workspaceName}`);
		}
		this.iduHome = options.iduHome ?? getIduHome();
		this.maxOutputTokensPerRequest = resolvePodaMaxOutputTokensPerRequest(options.maxOutputTokensPerRequest);
		this.packageEvidence = validatePiPackage(options.piPackageDir, options.expectedPiVersion ?? "1.10.0");
		this.cliVersion = this.packageEvidence.version;
		this.reasoningProfile = resolvePodaPiReasoningProfile({
			...(options.reasoningProfile ? { reasoningProfile: options.reasoningProfile } : {}),
			modelAlias: options.modelAlias,
			...(options.upstreamMode ? { upstreamMode: options.upstreamMode } : {}),
			piVersion: this.packageEvidence.version,
		});
		for (const dir of [this.sessionDir, options.workspacePath, this.homeDir, this.stdioDir]) mkdirSync(dir, { recursive: true });
	}

	public get piPackageEvidence(): ReturnType<typeof validatePiPackage> {
		return this.packageEvidence;
	}

	private get agentDir(): string {
		return join(this.options.missionDir, "pi-agent");
	}

	private get sessionDir(): string {
		return join(this.options.missionDir, "pi-session");
	}

	private get runDir(): string {
		return join(this.options.missionDir, "pi-sandbox");
	}

	/** The broker route and the sandbox Node script: written by PODA, read by the run. */
	private get scriptsDir(): string {
		return join(this.runDir, "scripts");
	}

	/**
	 * Node looks for the nearest package.json above the folder it runs in and stops when it cannot read one; above a
	 * mission there is the user's home, which the run may not read. An empty one here, the only file of the mission's
	 * folder the run is given, ends the search without changing what the workspace's own files mean.
	 */
	private get packageBoundary(): string {
		return join(this.options.missionDir, "package.json");
	}

	/** Where the run's children write their output. */
	private get stdioDir(): string {
		return join(this.runDir, "stdio");
	}

	/** The home Pi and its children see: the user's is never given. */
	private get homeDir(): string {
		return join(this.runDir, "home");
	}

	private get isRealProvider(): boolean {
		return this.options.upstreamMode === "real_provider";
	}

	/**
	 * Paths as Docker's evidence keeps them: relative to the workspace, `/memory/...`, or `<external-path>`. A relative
	 * path is resolved from the workspace, where Pi runs, so `../` cannot leave it unnoticed.
	 */
	private mapToolPath(rawPath: string): string {
		const full = resolve(this.options.workspacePath, rawPath);
		const inWorkspace = inside(this.options.workspacePath, full);
		if (inWorkspace !== null) return inWorkspace.split(sep).join("/");
		if (this.options.memoryDir) {
			const inMemory = inside(this.options.memoryDir, full);
			if (inMemory !== null) return `/memory/${inMemory.split(sep).join("/")}`.replace(/\/$/, "");
		}
		return "<external-path>";
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		const startedMs = Date.now();
		this.turnCounter += 1;
		const turn = this.turnCounter;
		const sessionId = plan.resumed && plan.nativeSessionId ? plan.nativeSessionId : randomUUID();
		const workspaceBefore = snapshotWorkspaceFiles(this.options.workspacePath);
		const stop = new AbortController();
		const reader: PodaPiTurnReader = createPodaPiTurnReader({
			turn,
			resumed: plan.resumed,
			remainingActivityBudget:
				typeof this.options.remainingNativeActivityEvents === "function"
					? this.options.remainingNativeActivityEvents()
					: null,
			mapToolPath: (rawPath) => this.mapToolPath(rawPath),
			onActivityLimit: () => stop.abort(),
			...(this.options.onToolEvent ? { onToolEvent: this.options.onToolEvent } : {}),
			...(this.options.onSessionEvent ? { onSessionEvent: this.options.onSessionEvent } : {}),
		});
		let piRetryEffectiveConfig: PodaExecutorResponse["piRetryEffectiveConfig"] = null;
		let result: PodaSandboxResult | null = null;
		let started = false;
		let shellPath = "";
		let envKeys: string[] = [];
		const onExternalAbort = (): void => {
			reader.noteAbort("external_abort");
			stop.abort();
		};
		const timer = setTimeout(() => {
			reader.noteAbort("turn_wall_clock");
			stop.abort();
		}, Math.max(1, this.options.maxWallClockMs));
		let streamError: unknown = null;
		try {
			if (this.options.abortSignal) {
				if (this.options.abortSignal.aborted) onExternalAbort();
				else this.options.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
			}
			if (stop.signal.aborted) throw new Error("the turn was stopped before Pi started");
			const node = prepareSandboxNode(this.iduHome);
			shellPath = prepareSandboxShell(this.iduHome);
			resetPodaPiAgentDir({
				agentDir: this.agentDir,
				brokerBaseUrl: PODA_BROKER_BASE_URL,
				realProvider: this.isRealProvider,
				modelAlias: this.options.modelAlias,
				reasoningProfile: this.reasoningProfile,
				maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
				shellPath,
			});
			piRetryEffectiveConfig = await verifyPodaPiRetryDisabled({
				piPackageDir: this.options.piPackageDir,
				workspacePath: this.options.workspacePath,
				agentDir: this.agentDir,
			});
			if (!existsSync(this.packageBoundary)) writeFileSync(this.packageBoundary, "{}\n");
			const route = writePodaBrokerRoute(this.scriptsDir);
			const relay = `poda-pi-${randomBytes(16).toString("hex")}`;
			const env: Record<string, string> = {
				...writePodaSandboxNode(this.scriptsDir, this.stdioDir),
				[PODA_BROKER_RELAY_ENV]: `\\\\.\\pipe\\${relay}`,
				PODA_WORKER_TOKEN: this.options.workerToken,
				PODA_MISSION_ID: this.options.missionId,
				PI_OFFLINE: "1",
				PI_SKIP_VERSION_CHECK: "1",
				// The agent's commands find PODA's Node and its shell, and nothing else of the machine.
				PATH: [dirname(node), dirname(shellPath)].join(";"),
				// Node's exec and shell:true run Windows' own cmd, found through ComSpec, not through PATH.
				ComSpec: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
				HOME: this.homeDir,
				USERPROFILE: this.homeDir,
			};
			envKeys = Object.keys(env).sort();
			if (stop.signal.aborted) throw new Error("the turn was stopped before Pi started");
			const decoder = new StringDecoder("utf8");
			result = await runInPodaSandbox({
				args: [
					"--require",
					route,
					join(this.options.piPackageDir, "dist", "bundle", "cli.js"),
					...podaPiTurnArgs({
						modelAlias: this.options.modelAlias,
						thinking: this.reasoningProfile.requested.effort,
						agentDir: this.agentDir,
						sessionDir: this.sessionDir,
						sessionId,
						tools: this.options.tools,
						prompt: plan.prompt,
					}),
				],
				cwd: this.options.workspacePath,
				env,
				readDirs: [
					this.options.piPackageDir,
					this.scriptsDir,
					dirname(shellPath),
					this.packageBoundary,
					...(this.options.memoryDir ? [this.options.memoryDir] : []),
					...(this.options.dependencyDir ? [this.options.dependencyDir] : []),
				],
				// Pi locks and writes its own settings folder, as in Docker; PODA rewrites it before every turn.
				writeDirs: [this.options.workspacePath, this.agentDir, this.sessionDir, this.stdioDir, this.homeDir],
				pipes: [{ name: relay, target: this.options.brokerPipeTarget }],
				...LIMITS,
				signal: stop.signal,
				onStart: () => {
					started = true;
				},
				// Pi's events are the turn's evidence: one that cannot be read stops the turn instead of being dropped.
				onStdout: (chunk) => {
					if (streamError !== null) return;
					try {
						reader.push(decoder.write(chunk));
					} catch (err) {
						streamError = err;
						reader.noteAbort("execution_error");
						stop.abort();
					}
				},
				iduHome: this.iduHome,
			});
			if (streamError !== null) throw streamError;
			reader.push(decoder.end());
			reader.end();
		} catch (err) {
			reader.noteAbort("execution_error");
			if (typeof result?.report?.pid === "number") started = true;
			const message = err instanceof Error ? err.message : String(err);
			const usage = reader.usage();
			const changedFiles = diffSnapshots(workspaceBefore, snapshotWorkspaceFiles(this.options.workspacePath));
			this.turnEvidence.push(this.evidence({ turn, plan, sessionId, reader, result, shellPath, envKeys, changedFiles, piRetryEffectiveConfig }));
			return {
				ok: false,
				provenance: "real_stock_executor",
				outcomeUnknown: true,
				nativeSessionId: reader.observedSessionId ?? sessionId,
				summary: `${this.isRealProvider ? "[CommandCode via PODA broker]" : "[simulated model]"} sandboxed Pi execution failed without host fallback: ${message}`,
				changedFiles,
				commitRef: null,
				observedCacheWarmth: "unknown",
				observedPrefixTokens: null,
				observedCacheReadTokens: usage.cachedTokens,
				observedCacheWriteTokens: usage.cacheWriteTokens,
				// What Pi reported before the failure was spent all the same.
				observedInputTokens: usage.inputTokens,
				observedOutputTokens: usage.outputTokens,
				observedGrossTokens: usage.grossTokens,
				observedNewTokens: usage.newTokens,
				processTermination: started ? "reactive_limit_abort" : "preventive_gate_blocked",
				interruptionCause: reader.abortReason,
				capsuleIsolation: "stock_with_residuals",
				capsuleResiduals: this.residuals(false),
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				latencyMs: Date.now() - startedMs,
				agentProcessesStarted: started ? 1 : 0,
				streamStepEventsObserved: reader.nativeActivityEvents,
				streamEventKind: "unknown",
				piRetryEffectiveConfig,
				maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
				...reader.telemetry(this.reasoningProfile),
				observedModelInferences: null,
				inferenceCountSemantics: "unknown",
			};
		} finally {
			clearTimeout(timer);
			this.options.abortSignal?.removeEventListener("abort", onExternalAbort);
		}

		const changedFiles = diffSnapshots(workspaceBefore, snapshotWorkspaceFiles(this.options.workspacePath));
		const aggregate = reader.usage();
		const abortReason = reader.abortReason;
		const aborted = abortReason !== null;
		const exitCode = result.exitCode;
		// A turn whose sandbox was not fully taken back is not a good one, whatever Pi answered.
		// Nothing left is what the helper counted after the job ended; a count it did not give is not a zero.
		const cleanupFailed = !result.cleaned || result.report?.processesAfterTheJobEnded !== 0;
		// A run that ended between two looks at its report never called onStart; its report still shows it began.
		if (typeof result.report?.pid === "number") started = true;
		const ok = !aborted && exitCode === 0 && !cleanupFailed;
		this.turnEvidence.push(this.evidence({ turn, plan, sessionId, reader, result, shellPath, envKeys, changedFiles, piRetryEffectiveConfig }));
		const responseLabel = this.isRealProvider ? "[CommandCode via PODA broker]" : "[simulated model responses through PODA broker]";
		return {
			ok,
			provenance: "real_stock_executor",
			outcomeUnknown: aborted || cleanupFailed,
			nativeSessionId: reader.observedSessionId ?? sessionId,
			summary: `${responseLabel} ${cleanupFailed ? "[sandbox cleanup failed] " : ""}${reader.summaryText() || `Pi exited ${exitCode ?? "unknown"}`}`.slice(0, 900),
			changedFiles,
			commitRef: null,
			observedCacheWarmth: "unknown",
			observedPrefixTokens: null,
			observedCacheReadTokens: aggregate.cachedTokens,
			observedCacheWriteTokens: aggregate.cacheWriteTokens,
			observedInputTokens: aggregate.inputTokens,
			observedOutputTokens: aggregate.outputTokens,
			// Pi reports additive exclusive input plus separate cacheRead/cacheWrite.
			observedGrossTokens: aggregate.grossTokens,
			observedNewTokens: aggregate.newTokens,
			processTermination: aborted ? "reactive_limit_abort" : exitCode === 0 ? "completed" : "nonzero_exit",
			interruptionCause: abortReason,
			capsuleIsolation: "stock_with_residuals",
			capsuleResiduals: this.residuals(true),
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			latencyMs: Date.now() - startedMs,
			agentProcessesStarted: started ? 1 : 0,
			streamStepEventsObserved: reader.nativeActivityEvents,
			streamEventKind: "pi_turn_end",
			piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
			...reader.telemetry(this.reasoningProfile),
			observedModelInferences: null,
			inferenceCountSemantics: "unknown",
		};
	}

	/** What isolation leaves shared: the Windows kernel, and with the fictitious upstream, the model. */
	private residuals(completed: boolean): string[] {
		if (this.isRealProvider) return ["windows_appcontainer_shared_kernel"];
		return completed
			? ["windows_appcontainer_shared_kernel", "fictitious_model_upstream", "simulated_model_cache_not_provider_cache"]
			: ["windows_appcontainer_shared_kernel", "fictitious_model_upstream"];
	}

	private evidence(params: {
		readonly turn: number;
		readonly plan: PodaExecutorPlan;
		readonly sessionId: string;
		readonly reader: PodaPiTurnReader;
		readonly result: PodaSandboxResult | null;
		readonly shellPath: string;
		readonly envKeys: readonly string[];
		readonly changedFiles: readonly string[];
		readonly piRetryEffectiveConfig: PodaExecutorResponse["piRetryEffectiveConfig"];
	}): PodaSandboxPiTurnEvidence {
		const { reader, result } = params;
		const report = result?.report ?? null;
		const run: PodaSandboxPiRunEvidence | null = result
			? {
					name: report?.name ?? null,
					sid: report?.sid ?? null,
					appContainer: report?.appContainer === true,
					pid: report?.pid ?? null,
					granted: report?.granted ?? [],
					envKeys: params.envKeys,
					pipes: report?.pipes ?? [],
					limits: LIMITS,
					shellPath: params.shellPath,
					exitCode: result.exitCode,
					cleaned: result.cleaned,
					grantsTakenBack: report?.grantsTakenBack === true,
					profileDeleted: report?.profileDeleted === true,
					processesLeftWhenItEnded: report?.processesLeftWhenItEnded ?? null,
					processesAfterTheJobEnded: report?.processesAfterTheJobEnded ?? null,
					forcedTermination: reader.abortReason !== null,
					outputOverflow: result.outputOverflow,
					stderrTail: result.stderr.slice(-2_000),
				}
			: null;
		return {
			...reader.telemetry(this.reasoningProfile),
			schemaVersion: 1,
			isolation: "poda-sandbox",
			launchIsolationFlags: PODA_PI_LAUNCH_ISOLATION_FLAGS,
			turn: params.turn,
			sessionId: params.sessionId,
			resumed: params.plan.resumed,
			run,
			exitCode: result?.exitCode ?? null,
			abortedReason: reader.abortReason,
			descendantProcessesObserved: reader.descendantProcessesObserved,
			sessionFiles: this.readSessionFiles(),
			changedFiles: params.changedFiles,
			toolEvents: reader.toolEvents,
			modelResponsesSimulated: !this.isRealProvider,
			upstreamMode: this.options.upstreamMode ?? "fake_script",
			hostFallbackUsed: false,
			piRetryEffectiveConfig: params.piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
		};
	}

	private readSessionFiles(): Array<{ name: string; sizeBytes: number }> {
		if (!existsSync(this.sessionDir)) return [];
		const files: Array<{ name: string; sizeBytes: number }> = [];
		for (const entry of readdirSync(this.sessionDir, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			try {
				files.push({ name: entry.name, sizeBytes: statSync(join(this.sessionDir, entry.name)).size });
			} catch {
				// ignore
			}
		}
		return files.sort((a, b) => a.name.localeCompare(b.name));
	}
}
