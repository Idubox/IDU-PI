/**
 * PODA v0.1 — real Pi executor running inside a hardened Docker container.
 *
 * Pi, its native tools and its native session are real. The model provider is
 * a fictitious broker upstream; the worker receives only a short-lived
 * capability token and an internal-network broker address. There is no host
 * fallback: if Docker cannot create or start the container, execution fails.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { runDocker, type Docker } from "../lab.js";
import { PODA_DOCKER_CLOSE_TIMEOUT_MS, podaContainerConfirmedGone, withPodaDockerDeadline } from "./p07-5-docker-close.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";
import type { PodaExecutorAdapter, PodaExecutorPlan, PodaExecutorResponse } from "./types.js";
import type { PodaReasoningProfile, PodaReasoningProfileEvidence } from "./p07-5-reasoning-profile.js";
import type { PodaContextUsageObservation, PodaNativeCompactionEvent } from "./p07-5-context-compaction-contract.js";
import type { PodaPiRequestObservation } from "./p07-5-request-telemetry.js";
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
} from "./p07-5-pi-turn-core.js";

// What moved to the shared Pi turn core stays importable from here.
export {
	aggregatePodaPiUsage,
	PODA_DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST,
	PODA_PI_LAUNCH_ISOLATION_FLAGS,
	resolvePodaMaxOutputTokensPerRequest,
	snapshotWorkspaceFiles,
	type PodaPiToolEvent,
	type PodaPiUsageAggregate,
} from "./p07-5-pi-turn-core.js";

export interface PodaDockerPiExecutorOptions {
	readonly missionId: string;
	readonly workspacePath: string;
	readonly workspaceMountPath?: string;
	readonly missionDir: string;
	readonly brokerBaseUrl: string;
	readonly brokerNetwork: string;
	readonly workerToken: string;
	readonly upstreamMode?: "fake_script" | "real_provider";
	readonly modelAlias: string;
	readonly tools: readonly string[];
	/** Per-request output token ceiling for Pi; defaults to the legacy minimal value only when omitted. */
	readonly maxOutputTokensPerRequest?: number;
	/** Modular reasoning capability/configuration profile; mission-scoped and optional for legacy callers. */
	readonly reasoningProfile?: PodaReasoningProfile;
	readonly piPackageDir: string;
	readonly expectedPiVersion?: string;
	readonly imageTag?: string;
	readonly memoryMount?: { readonly source: string; readonly target: string } | null;
	/** Read-only approved dependency tree mounted into the workspace (e.g. node_modules). */
	readonly dependencyMount?: { readonly source: string; readonly target: string } | null;
	readonly maxWallClockMs: number;
	/** Remaining native-activity budget for the current turn; enforced reactively during streaming. */
	readonly remainingNativeActivityEvents?: () => number;
	readonly abortSignal?: AbortSignal;
	readonly docker?: Docker;
	readonly nowFn?: () => string;
	readonly onToolEvent?: (event: PodaPiToolEvent & { readonly turn: number }) => void;
	readonly onSessionEvent?: (event: {
		readonly turn: number;
		readonly sessionId: string;
		readonly event: "created" | "resumed";
	}) => void;
}

export interface PodaDockerContainerSummary {
	readonly containerId: string;
	readonly containerName: string;
	readonly imageRef: string;
	readonly imageId: string | null;
	readonly user: string;
	readonly envKeys: readonly string[];
	readonly networkMode: string;
	readonly readonlyRootfs: boolean;
	readonly capDropAll: boolean;
	readonly noNewPrivileges: boolean;
	readonly privileged: boolean;
	readonly pidsLimit: number | null;
	readonly memoryBytes: number | null;
	readonly nanoCpus: number | null;
	readonly mounts: readonly { destination: string; readOnly: boolean }[];
	readonly dockerSocketMounted: boolean;
	readonly hostHomeMounted: boolean;
	readonly running: boolean | null;
	readonly exitCode: number | null;
}

export interface PodaDockerPiTurnEvidence {
	readonly schemaVersion: 1;
	readonly launchIsolationFlags?: readonly string[];
	readonly turn: number;
	readonly nativeActivityEventsObserved?: number;
	readonly nativeActivityEventSemantics?: string;
	readonly piRetryEffectiveConfig?: PodaExecutorResponse["piRetryEffectiveConfig"];
	readonly maxOutputTokensPerRequest?: number | null;
	readonly lastAssistantStopReason?: string | null;
	readonly lastAssistantRawStopReason?: string | null;
	readonly lastAssistantFinishReason?: string | null;
	readonly assistantVisibleTextBytes?: number | null;
	readonly observedReasoningTokens?: number | null;
	readonly toolCallEventsObserved?: number | null;
	readonly reasoningProfile?: PodaReasoningProfileEvidence | null;
	readonly requestTelemetry?: readonly PodaPiRequestObservation[];
	readonly nativeCompactionEvents?: readonly PodaNativeCompactionEvent[];
	readonly contextObservation?: PodaContextUsageObservation | null;
	readonly sessionId: string;
	readonly resumed: boolean;
	readonly containerName: string;
	readonly image: P07ImmutableLocalImage;
	readonly before: PodaDockerContainerSummary | null;
	readonly after: PodaDockerContainerSummary | null;
	readonly exitCode: number | null;
	readonly abortedReason: string | null;
	readonly descendantProcessesObserved: boolean;
	readonly dockerTopAfterStopFailed: boolean;
	readonly containerRemoved: boolean;
	readonly sessionFiles: readonly { readonly name: string; readonly sizeBytes: number }[];
	readonly changedFiles: readonly string[];
	readonly toolEvents: readonly PodaPiToolEvent[];
	readonly modelResponsesSimulated: boolean;
	readonly upstreamMode: "fake_script" | "real_provider";
	readonly hostFallbackUsed: false;
}

function summarizeInspect(
	inspect: Record<string, unknown> | null,
	containerName: string,
): PodaDockerContainerSummary | null {
	if (!inspect) return null;
	const config = (inspect.Config ?? {}) as Record<string, unknown>;
	const host = (inspect.HostConfig ?? {}) as Record<string, unknown>;
	const state = (inspect.State ?? {}) as Record<string, unknown>;
	const mounts = Array.isArray(inspect.Mounts)
		? (inspect.Mounts as Array<Record<string, unknown>>)
		: [];
	const env = Array.isArray(config.Env) ? (config.Env as unknown[]).map(String) : [];
	const securityOpt = Array.isArray(host.SecurityOpt)
		? (host.SecurityOpt as unknown[]).map(String)
		: [];
	const capDrop = Array.isArray(host.CapDrop) ? (host.CapDrop as unknown[]).map(String) : [];
	return {
		containerId: String(inspect.Id ?? ""),
		containerName,
		imageRef: String(config.Image ?? ""),
		imageId: typeof inspect.Image === "string" ? inspect.Image : null,
		user: String(config.User ?? ""),
		envKeys: env.map((entry) => entry.split("=")[0] ?? "").sort(),
		networkMode: String(host.NetworkMode ?? ""),
		readonlyRootfs: host.ReadonlyRootfs === true,
		capDropAll: capDrop.some((value) => value.toUpperCase() === "ALL"),
		noNewPrivileges: securityOpt.some((value) => /no-new-privileges/i.test(value)),
		privileged: host.Privileged === true,
		pidsLimit: typeof host.PidsLimit === "number" ? host.PidsLimit : null,
		memoryBytes: typeof host.Memory === "number" ? host.Memory : null,
		nanoCpus: typeof host.NanoCpus === "number" ? host.NanoCpus : null,
		mounts: mounts.map((mount) => ({
			destination: String(mount.Destination ?? ""),
			readOnly: mount.RW === false,
		})),
		dockerSocketMounted: mounts.some((mount) =>
			String(mount.Destination ?? "").includes("docker.sock"),
		),
		hostHomeMounted: mounts.some((mount) => {
			const destination = String(mount.Destination ?? "");
			return destination === "/root" || destination === "/home" || destination.startsWith("/host-home");
		}),
		running: typeof state.Running === "boolean" ? state.Running : null,
		exitCode: typeof state.ExitCode === "number" ? state.ExitCode : null,
	};
}

async function inspectContainer(
	docker: Docker,
	name: string,
): Promise<Record<string, unknown> | null> {
	const res = await docker(["inspect", name], { maxOut: 200_000 });
	if (res.code !== 0) return null;
	try {
		const parsed = JSON.parse(res.out) as Array<Record<string, unknown>>;
		return parsed[0] ?? null;
	} catch {
		return null;
	}
}

interface DockerCaptureResult {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly spawnError: string | null;
}

function runDockerCapture(
	args: string[],
	options: {
		readonly onStdout?: (chunk: string) => void;
		readonly onStderr?: (chunk: string) => void;
		readonly abortSignal?: AbortSignal;
	},
): { promise: Promise<DockerCaptureResult>; kill: () => void } {
	const child = spawn("docker", args, {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	let stdout = "";
	let stderr = "";
	let spawnError: string | null = null;
	child.stdout?.setEncoding("utf8");
	child.stderr?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => {
		stdout += chunk;
		options.onStdout?.(chunk);
	});
	child.stderr?.on("data", (chunk: string) => {
		stderr += chunk;
		options.onStderr?.(chunk);
	});
	const kill = (): void => {
		try {
			child.kill("SIGKILL");
		} catch {
			// already gone
		}
	};
	if (options.abortSignal) {
		if (options.abortSignal.aborted) kill();
		else options.abortSignal.addEventListener("abort", kill, { once: true });
	}
	const promise = new Promise<DockerCaptureResult>((resolveExit) => {
		child.on("error", (err) => {
			spawnError = err.message;
			resolveExit({ code: null, stdout, stderr, spawnError });
		});
		child.on("close", (code) => {
			if (options.abortSignal) options.abortSignal.removeEventListener("abort", kill);
			resolveExit({ code, stdout, stderr, spawnError });
		});
	});
	return { promise, kill };
}

export class PodaDockerPiExecutor implements PodaExecutorAdapter {
	public readonly adapterId = "poda-docker-pi:p07-5";
	public readonly harness = "pi";
	public readonly cliVersion: string;
	public readonly dryRunSafe = false;
	public readonly canApproveSecurity = false as const;
	public readonly maxOutputTokensPerRequest: number;
	public readonly reasoningProfile: PodaReasoningProfile;
	public readonly turnEvidence: PodaDockerPiTurnEvidence[] = [];
	private turnCounter = 0;
	private imagePromise: Promise<P07ImmutableLocalImage> | null = null;
	private packageEvidence: ReturnType<typeof validatePiPackage> | null = null;

	public constructor(private readonly options: PodaDockerPiExecutorOptions) {
		this.maxOutputTokensPerRequest = resolvePodaMaxOutputTokensPerRequest(options.maxOutputTokensPerRequest);
		const pkg = validatePiPackage(options.piPackageDir, options.expectedPiVersion ?? "1.10.0");
		this.packageEvidence = pkg;
		this.cliVersion = pkg.version;
		this.reasoningProfile = resolvePodaPiReasoningProfile({
			...(options.reasoningProfile ? { reasoningProfile: options.reasoningProfile } : {}),
			modelAlias: options.modelAlias,
			...(options.upstreamMode ? { upstreamMode: options.upstreamMode } : {}),
			piVersion: pkg.version,
		});
		mkdirSync(this.sessionDir, { recursive: true });
		mkdirSync(this.options.workspacePath, { recursive: true });
		this.resetAgentDir();
	}

	/**
	 * Pi trusts its own configuration directory, and the agent's tools can write
	 * to it. Every process starts from the controller's files only.
	 */
	private resetAgentDir(): void {
		resetPodaPiAgentDir({
			agentDir: this.agentDir,
			brokerBaseUrl: this.options.brokerBaseUrl,
			realProvider: this.isRealProvider,
			modelAlias: this.options.modelAlias,
			reasoningProfile: this.reasoningProfile,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
		});
	}

	public get piPackageEvidence(): ReturnType<typeof validatePiPackage> | null {
		return this.packageEvidence;
	}

	private get agentDir(): string {
		return join(this.options.missionDir, "pi-agent");
	}

	private get sessionDir(): string {
		return join(this.options.missionDir, "pi-session");
	}

	private get docker(): Docker {
		return this.options.docker ?? runDocker;
	}

	private get isRealProvider(): boolean {
		return this.options.upstreamMode === "real_provider";
	}

	private async resolveImage(): Promise<P07ImmutableLocalImage> {
		if (!this.imagePromise) {
			this.imagePromise = resolveP07ImmutableLocalImage(this.options.imageTag ?? "node:24", this.docker);
		}
		return this.imagePromise;
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		const startedMs = Date.now();
		this.turnCounter += 1;
		const turn = this.turnCounter;
		const sessionId =
			plan.resumed && plan.nativeSessionId ? plan.nativeSessionId : randomUUID();
		const containerName = `poda-p07-5-pi-${this.options.missionId.replace(/[^a-z0-9-]/gi, "-").slice(0, 28)}-t${turn}-${randomUUID().slice(0, 6)}`;
		const workspaceBefore = snapshotWorkspaceFiles(this.options.workspacePath);
		let turnAbortRef: AbortController | null = null;
		let killContainerRef: (() => void) | null = null;
		const workspaceMount = this.options.workspaceMountPath ?? "/workspace";
		const reader = createPodaPiTurnReader({
			turn,
			resumed: plan.resumed,
			remainingActivityBudget:
				typeof this.options.remainingNativeActivityEvents === "function"
					? this.options.remainingNativeActivityEvents()
					: null,
			mapToolPath: (rawPath) =>
				rawPath === workspaceMount || rawPath.startsWith(`${workspaceMount}/`)
					? rawPath.slice(workspaceMount.length).replace(/^\/+/, "")
					: rawPath.startsWith("/memory/")
						? rawPath
						: rawPath.startsWith("/")
							? "<external-path>"
							: rawPath,
			onActivityLimit: () => {
				try { turnAbortRef?.abort(); } catch { /* ignore */ }
				killContainerRef?.();
			},
			...(this.options.onToolEvent ? { onToolEvent: this.options.onToolEvent } : {}),
			...(this.options.onSessionEvent ? { onSessionEvent: this.options.onSessionEvent } : {}),
		});
		let piRetryEffectiveConfig: PodaExecutorResponse["piRetryEffectiveConfig"] = null;
		let containerCreated = false;
		let before: PodaDockerContainerSummary | null = null;
		let after: PodaDockerContainerSummary | null = null;
		let exitCode: number | null = null;
		let dockerTopAfterStopFailed = false;
		let containerRemoved = false;
		let captureKill: (() => void) | null = null;

		try {
			this.resetAgentDir();
			piRetryEffectiveConfig = await verifyPodaPiRetryDisabled({
				piPackageDir: this.options.piPackageDir,
				workspacePath: this.options.workspacePath,
				agentDir: this.agentDir,
			});
			const image = await this.resolveImage();
			const mounts: Array<{ source: string; target: string; readOnly: boolean }> = [
				{ source: this.options.piPackageDir, target: "/opt/pi", readOnly: true },
				{ source: this.options.workspacePath, target: "/workspace", readOnly: false },
				{ source: this.agentDir, target: "/config", readOnly: false },
				{ source: this.sessionDir, target: "/session", readOnly: false },
			];
			if (this.options.memoryMount) {
				mounts.push({
					source: this.options.memoryMount.source,
					target: this.options.memoryMount.target,
					readOnly: true,
				});
			}
			if (this.options.dependencyMount) {
				mounts.push({
					source: this.options.dependencyMount.source,
					target: this.options.dependencyMount.target,
					readOnly: true,
				});
			}
			const command = [
				"node",
				"/opt/pi/dist/bundle/cli.js",
				...podaPiTurnArgs({
					modelAlias: this.options.modelAlias,
					thinking: this.reasoningProfile.requested.effort,
					agentDir: "/config",
					sessionDir: "/session",
					sessionId,
					tools: this.options.tools,
					prompt: plan.prompt,
				}),
			];
			const created = await this.docker(
				buildP07HardenedDockerCreateArgs({
					name: containerName,
					runId: this.options.missionId,
					imageRef: image.immutableRef,
					networkMode: this.options.brokerNetwork,
					networkAliases: ["worker"],
					mounts,
					extraEnv: {
						PODA_WORKER_TOKEN: this.options.workerToken,
						PODA_MISSION_ID: this.options.missionId,
						PI_OFFLINE: "1",
						PI_SKIP_VERSION_CHECK: "1",
					},
					command,
					tmpfsSizeMb: 64,
					pidsLimit: 128,
					memoryMb: 768,
					cpus: 1,
				}),
			);
			if (created.code !== 0) {
				throw new Error(`Pi container create failed: ${created.out.slice(-600)}`);
			}
			containerCreated = true;
			before = summarizeInspect(await inspectContainer(this.docker, containerName), containerName);
			if (!before) throw new Error("Pi container inspect before start failed");

			const timeoutMs = Math.max(1, this.options.maxWallClockMs);
			const turnAbort = new AbortController();
			turnAbortRef = turnAbort;
			killContainerRef = () => {
				void this.docker(["kill", "--signal", "SIGKILL", containerName]);
			};
			const onExternalAbort = (): void => {
				reader.noteAbort("external_abort");
				turnAbort.abort();
				killContainerRef?.();
			};
			if (this.options.abortSignal) {
				if (this.options.abortSignal.aborted) onExternalAbort();
				else this.options.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
			}
			const timer = setTimeout(() => {
				reader.noteAbort("turn_wall_clock");
				turnAbort.abort();
				void this.docker(["kill", "--signal", "SIGKILL", containerName]);
			}, timeoutMs);

			const capture = runDockerCapture(["start", "-a", containerName], {
				onStdout: (chunk) => reader.push(chunk),
				abortSignal: turnAbort.signal,
			});
			captureKill = capture.kill;
			const result = await capture.promise;
			clearTimeout(timer);
			reader.end();
			if (this.options.abortSignal) {
				this.options.abortSignal.removeEventListener("abort", onExternalAbort);
			}
			exitCode = result.code;
			if (result.spawnError) throw new Error(`docker start failed: ${result.spawnError}`);

			after = summarizeInspect(await inspectContainer(this.docker, containerName), containerName);
		} catch (err) {
			reader.noteAbort("execution_error");
			const message = err instanceof Error ? err.message : String(err);
			if (containerCreated) {
				await this.docker(["kill", "--signal", "SIGKILL", containerName]).catch(() => {});
			}
			const workspaceAfter = snapshotWorkspaceFiles(this.options.workspacePath);
			const changedFiles = diffSnapshots(workspaceBefore, workspaceAfter);
			return {
				ok: false,
				provenance: "real_stock_executor",
				outcomeUnknown: true,
				nativeSessionId: reader.observedSessionId ?? sessionId,
				summary: `[simulated model] Docker Pi execution failed without host fallback: ${message}`,
				changedFiles,
				commitRef: null,
				observedCacheWarmth: "unknown",
				observedPrefixTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				observedInputTokens: 0,
				observedOutputTokens: 0,
				observedGrossTokens: 0,
				observedNewTokens: 0,
				processTermination: "preventive_gate_blocked",
				interruptionCause: reader.abortReason,
				capsuleIsolation: "stock_with_residuals",
				capsuleResiduals: this.isRealProvider
					? ["docker_desktop_shared_kernel"]
					: ["docker_desktop_shared_kernel", "fictitious_model_upstream"],
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				latencyMs: Date.now() - startedMs,
				agentProcessesStarted: containerCreated ? 1 : 0,
				streamStepEventsObserved: reader.nativeActivityEvents,
				streamEventKind: "unknown",
				piRetryEffectiveConfig,
				maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
				...reader.telemetry(this.reasoningProfile),
				observedModelInferences: null,
				inferenceCountSemantics: "unknown",
			};
		} finally {
			if (captureKill) captureKill();
			if (containerCreated) {
				await withPodaDockerDeadline(this.docker, PODA_DOCKER_CLOSE_TIMEOUT_MS, async (call) => {
					await call(["kill", "--signal", "SIGKILL", containerName]);
					const top = await call(["top", containerName]);
					dockerTopAfterStopFailed = top.code !== 0;
					await call(["rm", "-f", containerName]);
					containerRemoved = podaContainerConfirmedGone(await call(["inspect", containerName]));
				});
			}
		}

		const workspaceAfter = snapshotWorkspaceFiles(this.options.workspacePath);
		const changedFiles = diffSnapshots(workspaceBefore, workspaceAfter);
		const summaryText = reader.summaryText();
		const aggregate = reader.usage();
		const inputTokens = aggregate.inputTokens;
		const outputTokens = aggregate.outputTokens;
		const cachedTokens = aggregate.cachedTokens;
		const cacheWriteTokens = aggregate.cacheWriteTokens;
		const abortReason = reader.abortReason;
		const aborted = abortReason !== null;
		const ok = !aborted && exitCode === 0;
		const processTermination = aborted
			? "reactive_limit_abort"
			: exitCode === 0
				? "completed"
				: "nonzero_exit";
		const sessionFiles = this.readSessionFiles();
		const telemetry = reader.telemetry(this.reasoningProfile);
		const evidence: PodaDockerPiTurnEvidence = {
			schemaVersion: 1,
			launchIsolationFlags: PODA_PI_LAUNCH_ISOLATION_FLAGS,
			turn,
			piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
			...telemetry,
			sessionId,
			resumed: plan.resumed,
			containerName,
			image: await this.resolveImage(),
			before,
			after,
			exitCode,
			abortedReason: abortReason,
			descendantProcessesObserved: reader.descendantProcessesObserved,
			dockerTopAfterStopFailed,
			containerRemoved,
			sessionFiles,
			changedFiles,
			toolEvents: reader.toolEvents,
			modelResponsesSimulated: !this.isRealProvider,
			upstreamMode: this.options.upstreamMode ?? "fake_script",
			hostFallbackUsed: false,
		};
		this.turnEvidence.push(evidence);
		const responseLabel = this.isRealProvider
			? "[CommandCode via PODA broker]"
			: "[simulated model responses through PODA broker]";

		return {
			ok,
			provenance: "real_stock_executor",
			outcomeUnknown: aborted,
			nativeSessionId: reader.observedSessionId ?? sessionId,
			summary: `${responseLabel} ${summaryText || `Pi exited ${exitCode ?? "unknown"}`}`.slice(0, 900),
			changedFiles,
			commitRef: null,
			observedCacheWarmth: "unknown",
			observedPrefixTokens: null,
			observedCacheReadTokens: cachedTokens,
			observedCacheWriteTokens: cacheWriteTokens,
			observedInputTokens: inputTokens,
			observedOutputTokens: outputTokens,
			// Pi reports additive exclusive input plus separate cacheRead/cacheWrite.
			// Gross includes cache reads/writes; new excludes only cache reads.
			observedGrossTokens: aggregate.grossTokens,
			observedNewTokens: aggregate.newTokens,
			processTermination,
			interruptionCause: abortReason,
			capsuleIsolation: "stock_with_residuals",
			capsuleResiduals: this.isRealProvider
				? ["docker_desktop_shared_kernel"]
				: ["docker_desktop_shared_kernel", "fictitious_model_upstream", "simulated_model_cache_not_provider_cache"],
			meteredCostUsd: 0,
			apiEquivalentUsd: 0,
			latencyMs: Date.now() - startedMs,
			agentProcessesStarted: 1,
			streamStepEventsObserved: reader.nativeActivityEvents,
			streamEventKind: "pi_turn_end",
			piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
			...telemetry,
			observedModelInferences: null,
			inferenceCountSemantics: "unknown",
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

export function resolvePiPackagePath(value: string): string {
	return resolve(value);
}
