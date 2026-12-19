/**
 * PODA v0.1 — real Pi executor running inside a hardened Docker container.
 *
 * Pi, its native tools and its native session are real. The model provider is
 * a fictitious broker upstream; the worker receives only a short-lived
 * capability token and an internal-network broker address. There is no host
 * fallback: if Docker cannot create or start the container, execution fails.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { runDocker, type Docker } from "../lab.js";
import { PODA_DOCKER_CLOSE_TIMEOUT_MS, podaContainerConfirmedGone, withPodaDockerDeadline } from "./p07-5-docker-close.js";
import {
	buildP07HardenedDockerCreateArgs,
	resolveP07ImmutableLocalImage,
	type P07ImmutableLocalImage,
} from "./p07-docker-isolation.js";
import type { PodaExecutorAdapter, PodaExecutorPlan, PodaExecutorResponse } from "./types.js";
import {
	buildPodaLegacyReasoningProfile,
	summarizePodaReasoningObservation,
	validatePodaReasoningProfile,
	type PodaReasoningProfile,
	type PodaReasoningProfileEvidence,
} from "./p07-5-reasoning-profile.js";
import {
	derivePodaContextUsageObservation,
	PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS,
	type PodaContextUsageObservation,
	type PodaNativeCompactionEvent,
} from "./p07-5-context-compaction-contract.js";
import {
	extractPodaHttpStatusFromError,
	type PodaPiRequestObservation,
	type PodaToolRefusal,
} from "./p07-5-request-telemetry.js";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", ".pnpm-store", ".codegraph"]);
const MAX_SNAPSHOT_FILES = 2500;
const MAX_HASH_BYTES = 2 * 1024 * 1024;
const PODA_PI_CONTEXT_WINDOW_TOKENS = PODA_CONFIGURED_CONTEXT_WINDOW_TOKENS;

/**
 * Legacy/minimal default per-request output ceiling. Development missions must
 * set an explicit mission-scoped value instead of inheriting this minimal value
 * indiscriminately. This is a per-request policy ceiling written to Pi
 * models.json and enforced by the broker; it is NOT a verified model capability.
 */
export const PODA_DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST = 512;

export function resolvePodaMaxOutputTokensPerRequest(value?: number | null): number {
	if (value === undefined || value === null) return PODA_DEFAULT_MAX_OUTPUT_TOKENS_PER_REQUEST;
	if (!Number.isInteger(value) || value <= 0 || value > PODA_PI_CONTEXT_WINDOW_TOKENS) {
		throw new Error(
			`maxOutputTokensPerRequest must be a positive integer no greater than the configured context window (${PODA_PI_CONTEXT_WINDOW_TOKENS})`,
		);
	}
	return value;
}

/** One native tool call of Pi. Reads keep their range, so a repeated read can be told apart. */
export interface PodaPiToolEvent {
	readonly toolName: string;
	readonly path: string | null;
	readonly isError: boolean;
	readonly offset?: number | null;
	readonly limit?: number | null;
	/** What the tool answered when it refused the call. */
	readonly error?: string;
	/** Old texts of a refused edit, to tell why they did not match. The mission result does not keep them. */
	readonly rejectedOldTexts?: readonly string[];
}

/** Old texts of an edit call, in either form that Pi accepts. */
function editOldTexts(args: Record<string, unknown> | undefined): string[] {
	const edits = Array.isArray(args?.edits) ? args.edits : [args];
	return edits.flatMap((entry) => {
		const text = (entry as { oldText?: unknown } | null | undefined)?.oldText;
		return typeof text === "string" ? [text.slice(0, 8_000)] : [];
	}).slice(0, 10);
}

function toolErrorText(result: unknown): string {
	const content = (result as { content?: unknown } | null | undefined)?.content;
	const text = Array.isArray(content) ? content.map((part) => (part as { text?: unknown } | null)?.text).find((part) => typeof part === "string") : null;
	return typeof text === "string" ? text.replace(/\s+/g, " ").slice(0, 300) : "no reason given";
}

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

/**
 * Pi 1.10.0 resources that a mission never loads. `--no-extensions` drops the
 * discovered, configured and built-in extensions (only an explicit `-e`, which
 * PODA never passes, would still load). `--no-approve` ignores the project's own
 * `.pi` settings, extensions and system prompt files, which the agent can write.
 * The executor identity of an authorization covers this list.
 */
export const PODA_PI_LAUNCH_ISOLATION_FLAGS: readonly string[] = Object.freeze([
	"--no-skills",
	"--no-prompt-templates",
	"--no-context-files",
	"--no-mcp",
	"--no-themes",
	"--no-extensions",
	"--no-approve",
]);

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

function sha256File(path: string): string | null {
	try {
		const stat = statSync(path);
		if (!stat.isFile() || stat.size > MAX_HASH_BYTES) return null;
		return createHash("sha256").update(readFileSync(path)).digest("hex");
	} catch {
		return null;
	}
}

export function snapshotWorkspaceFiles(root: string): Map<string, string | null> {
	const out = new Map<string, string | null>();
	const walk = (dir: string): void => {
		if (out.size >= MAX_SNAPSHOT_FILES) return;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (out.size >= MAX_SNAPSHOT_FILES) return;
			if (entry.isSymbolicLink()) continue;
			const abs = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				walk(abs);
				continue;
			}
			if (!entry.isFile()) continue;
			const rel = relative(root, abs).replace(/\\/g, "/");
			out.set(rel, sha256File(abs));
		}
	};
	walk(root);
	return out;
}

function diffSnapshots(
	before: Map<string, string | null>,
	after: Map<string, string | null>,
): string[] {
	const changed: string[] = [];
	for (const [path, hash] of after) {
		if (!before.has(path) || before.get(path) !== hash) changed.push(path);
	}
	for (const path of before.keys()) {
		if (!after.has(path)) changed.push(`${path} (deleted)`);
	}
	return changed.sort();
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

function validatePiPackage(packageDir: string, expectedVersion: string): {
	readonly version: string;
	readonly packageBytes: number;
	readonly fileCount: number;
	readonly entryPath: string;
} {
	const packageJsonPath = join(packageDir, "package.json");
	if (!existsSync(packageJsonPath)) {
		throw new Error(`Pi package not found at "${packageDir}" (no package.json)`);
	}
	const pkg = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
		name?: string;
		version?: string;
		engines?: { node?: string };
		bin?: Record<string, string>;
	};
	if (pkg.name !== "@earendil-works/pi-coding-agent") {
		throw new Error(`Unexpected Pi package name "${pkg.name ?? "missing"}"`);
	}
	if (!pkg.version || pkg.version !== expectedVersion) {
		throw new Error(`Pi version mismatch: expected ${expectedVersion}, found ${pkg.version ?? "missing"}`);
	}
	const entry = pkg.bin?.pi ?? "dist/bundle/cli.js";
	const entryPath = join(packageDir, entry);
	if (!existsSync(entryPath)) {
		throw new Error(`Pi entry point missing: ${entryPath}`);
	}
	let packageBytes = 0;
	let fileCount = 0;
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const abs = join(dir, entry.name);
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) walk(abs);
			else if (entry.isFile()) {
				fileCount += 1;
				try {
					packageBytes += statSync(abs).size;
				} catch {
					// best effort measurement
				}
			}
		}
	};
	walk(packageDir);
	return { version: pkg.version, packageBytes, fileCount, entryPath };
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

interface MutablePodaRequestObservation {
	schemaVersion: 1;
	requestOrdinal: number;
	responseId: string | null;
	stopReason: string | null;
	rawStopReason: string | null;
	finishReason: string | null;
	errorPresent: boolean;
	errorHttpStatus: number | null;
	publicTextPresent: boolean;
	publicTextBytes: number;
	thinkingBlockPresent: boolean;
	usage: {
		input: number | null;
		cached: number | null;
		cacheWrite: number | null;
		output: number | null;
		reasoning: number | null;
	};
	toolCalls: {
		emitted: number;
		complete: number;
		truncated: number;
		executed: number;
		rejected: number;
	};
	observedThinkingLevel: string | null;
	observedProviderThinkingLevel: string | null;
	refusals: PodaToolRefusal[];
	callIds: Set<string>;
	truncatedCallIds: Set<string>;
	executedCallIds: Set<string>;
	rejectedCallIds: Set<string>;
}

export interface PodaPiUsageAggregate {
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cachedTokens: number;
	readonly cacheWriteTokens: number;
	readonly grossTokens: number;
	readonly newTokens: number;
}

/**
 * Aggregates Pi `message_end` usage records using Pi's additive semantics:
 * `input` is already exclusive of cache reads/writes. Gross includes cache
 * reads/writes; new/uncached consumption excludes cache reads.
 */
export function aggregatePodaPiUsage(
	usages: readonly { readonly input: number; readonly output: number; readonly cached: number; readonly cacheWrite?: number }[],
): PodaPiUsageAggregate {
	const inputTokens = usages.reduce((sum, usage) => sum + usage.input, 0);
	const outputTokens = usages.reduce((sum, usage) => sum + usage.output, 0);
	const cachedTokens = usages.reduce((sum, usage) => sum + usage.cached, 0);
	const cacheWriteTokens = usages.reduce((sum, usage) => sum + (usage.cacheWrite ?? 0), 0);
	return {
		inputTokens,
		outputTokens,
		cachedTokens,
		cacheWriteTokens,
		grossTokens: inputTokens + cachedTokens + cacheWriteTokens + outputTokens,
		newTokens: inputTokens + cacheWriteTokens + outputTokens,
	};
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
	private readonly nowFn: () => string;
	private turnCounter = 0;
	private imagePromise: Promise<P07ImmutableLocalImage> | null = null;
	private packageEvidence: ReturnType<typeof validatePiPackage> | null = null;

	public constructor(private readonly options: PodaDockerPiExecutorOptions) {
		this.nowFn = options.nowFn ?? (() => new Date().toISOString());
		this.maxOutputTokensPerRequest = resolvePodaMaxOutputTokensPerRequest(options.maxOutputTokensPerRequest);
		const pkg = validatePiPackage(options.piPackageDir, options.expectedPiVersion ?? "1.10.0");
		this.packageEvidence = pkg;
		this.cliVersion = pkg.version;
		if (options.reasoningProfile) {
			const validation = validatePodaReasoningProfile(options.reasoningProfile);
			if (!validation.valid) {
				throw new Error(`invalid reasoning profile: ${validation.reasons.join("; ")}`);
			}
			if (options.reasoningProfile.model !== options.modelAlias) {
				throw new Error(
					`reasoning profile model ${options.reasoningProfile.model} differs from executor model ${options.modelAlias}`,
				);
			}
			this.reasoningProfile = options.reasoningProfile;
		} else {
			this.reasoningProfile = buildPodaLegacyReasoningProfile({
				model: options.modelAlias,
				endpointIdentity:
					options.upstreamMode === "real_provider"
						? "commandcode_provider_v1"
						: "poda-fake-upstream-openai-compatible",
				harnessVersion: pkg.version,
			});
		}
		mkdirSync(this.sessionDir, { recursive: true });
		mkdirSync(this.options.workspacePath, { recursive: true });
		this.resetAgentDir();
	}

	/**
	 * Pi trusts its own configuration directory, and the agent's tools can write
	 * to it. Every process starts from the controller's files only.
	 */
	private resetAgentDir(): void {
		rmSync(this.agentDir, { recursive: true, force: true });
		mkdirSync(this.agentDir, { recursive: true });
		this.writeModelsConfig();
		this.writePiSettingsConfig();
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

	private writeModelsConfig(): void {
		const config = {
			providers: {
				poda: {
					name: this.isRealProvider
						? "PODA operational broker (CommandCode via broker)"
						: "PODA operational broker (fictitious upstream)",
					baseUrl: this.options.brokerBaseUrl,
					api: "openai-completions",
					apiKey: "$PODA_WORKER_TOKEN",
					authHeader: true,
					models: [
						{
							id: this.options.modelAlias,
							name: this.isRealProvider ? "PODA CommandCode model" : "PODA fictitious model",
							// Pi native reasoning configuration from the mission-scoped modular profile.
							// reasoning:true enables Pi's native thinking-level controls; the profile's
							// explicit thinkingLevelMap/compat determine which parameter is emitted.
							reasoning: this.reasoningProfile.pi.modelReasoningFlag,
							thinkingLevelMap: { ...this.reasoningProfile.pi.thinkingLevelMap },
							compat: {
								supportsReasoningEffort: this.reasoningProfile.pi.compat.supportsReasoningEffort,
								thinkingFormat: this.reasoningProfile.pi.compat.thinkingFormat,
							},
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: PODA_PI_CONTEXT_WINDOW_TOKENS,
							// Mission-scoped per-request output ceiling; not a verified provider capability claim.
							maxTokens: this.maxOutputTokensPerRequest,
						},
					],
				},
			},
		};
		writeFileSync(join(this.agentDir, "models.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
	}

	private writePiSettingsConfig(): void {
		// Pi 1.10.0 defaults retry.enabled=true/maxRetries=3. PODA disables
		// automatic retries explicitly; the effective configuration is verified
		// through Pi's own SettingsManager before each turn.
		const settings = {
			retry: {
				enabled: false,
				maxRetries: 0,
				baseDelayMs: 0,
				maxAgentDelayMs: 0,
				provider: { maxRetries: 0, maxRetryDelayMs: 0 },
			},
		};
		writeFileSync(join(this.agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
	}

	private async effectivePiRetryConfig(): Promise<NonNullable<PodaExecutorResponse["piRetryEffectiveConfig"]>> {
		const modulePath = join(this.options.piPackageDir, "dist", "core", "settings-manager.js");
		const imported = (await import(pathToFileURL(modulePath).href)) as {
			SettingsManager?: {
				create: (cwd: string, agentDir?: string, options?: { projectTrusted?: boolean }) => {
					getRetrySettings: () => { enabled: boolean; maxRetries: number };
					getProviderRetrySettings: () => { maxRetries?: number | null };
				};
			};
		};
		if (!imported.SettingsManager || typeof imported.SettingsManager.create !== "function") {
			throw new Error("Pi SettingsManager is unavailable; cannot verify effective retry configuration");
		}
		const manager = imported.SettingsManager.create(this.options.workspacePath, this.agentDir, {
			// Same trust as the launch flags.
			projectTrusted: false,
		});
		const retry = manager.getRetrySettings();
		const provider = manager.getProviderRetrySettings();
		const effective = {
			enabled: retry.enabled,
			maxRetries: retry.maxRetries,
			providerMaxRetries: provider.maxRetries === undefined ? null : provider.maxRetries,
			source: "Pi SettingsManager.create(workspace, agentDir)",
		};
		if (effective.enabled !== false || effective.maxRetries !== 0 || (effective.providerMaxRetries ?? 0) !== 0) {
			throw new Error(`Pi effective retry configuration is not disabled: ${JSON.stringify(effective)}`);
		}
		return effective;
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
		const toolEvents: { -readonly [K in keyof PodaPiToolEvent]: PodaPiToolEvent[K] }[] = [];
		const toolEventsById = new Map<string, (typeof toolEvents)[number]>();
		const assistantTexts: string[] = [];
		const usages: Array<{ input: number; output: number; cached: number; cacheWrite: number }> = [];
		const seenAssistantEvents = new Set<string>();
		const seenToolCalls = new Set<string>();
		let anonymousAssistantEvents = 0;
		let anonymousToolCalls = 0;
		let nativeActivityEvents = 0;
		const remainingActivityBudget =
			typeof this.options.remainingNativeActivityEvents === "function"
				? this.options.remainingNativeActivityEvents()
				: null;
		let turnAbortRef: AbortController | null = null;
		let killContainerRef: (() => void) | null = null;
		let piRetryEffectiveConfig: PodaExecutorResponse["piRetryEffectiveConfig"] = null;
		let observedSessionId: string | null = null;
		let abortReason: string | null = null;
		let containerCreated = false;
		let before: PodaDockerContainerSummary | null = null;
		let after: PodaDockerContainerSummary | null = null;
		let exitCode: number | null = null;
		let dockerTopAfterStopFailed = false;
		let containerRemoved = false;
		let descendantProcessesObserved = false;
		let captureKill: (() => void) | null = null;
		let lineBuffer = "";
		let lastAssistantStopReason: string | null = null;
		let lastAssistantRawStopReason: string | null = null;
		let lastAssistantFinishReason: string | null = null;
		let assistantVisibleTextBytes = 0;
		let observedReasoningTokens: number | null = null;
		const requestObservations: MutablePodaRequestObservation[] = [];
		const toolCallObservationIndex = new Map<
			string,
			{ observation: MutablePodaRequestObservation; truncated: boolean }
		>();
		const nativeCompactionEvents: PodaNativeCompactionEvent[] = [];

		const snapshotRequestObservations = (): PodaPiRequestObservation[] =>
			requestObservations.map((observation) => {
				const truncated = Math.max(
					observation.toolCalls.truncated,
					observation.truncatedCallIds.size,
				);
				const executed = observation.executedCallIds.size;
				const rejected = new Set([
					...observation.rejectedCallIds,
					...observation.truncatedCallIds,
				]).size;
				return {
					schemaVersion: 1 as const,
					requestOrdinal: observation.requestOrdinal,
					responseId: observation.responseId,
					stopReason: observation.stopReason,
					rawStopReason: observation.rawStopReason,
					finishReason: observation.finishReason,
					errorPresent: observation.errorPresent,
					errorHttpStatus: observation.errorHttpStatus,
					publicTextPresent: observation.publicTextPresent,
					publicTextBytes: observation.publicTextBytes,
					thinkingBlockPresent: observation.thinkingBlockPresent,
					usage: { ...observation.usage },
					toolCalls: {
						emitted: observation.toolCalls.emitted,
						complete: Math.max(0, observation.toolCalls.emitted - truncated),
						truncated,
						executed,
						rejected,
						...(observation.refusals.length > 0 ? { refusals: [...observation.refusals] } : {}),
					},
					observedThinkingLevel: observation.observedThinkingLevel,
					observedProviderThinkingLevel: observation.observedProviderThinkingLevel,
				};
			});

		const buildContextObservation = (
			observations: readonly PodaPiRequestObservation[],
		): PodaContextUsageObservation => {
			let selected: PodaPiRequestObservation["usage"] | null = null;
			for (const observation of observations) {
				// Failed/errored HTTP responses can report artificial zero usage in
				// Pi's error message. They are not observed active context and must
				// not produce a false zero context observation.
				if (
					observation.errorPresent ||
					observation.stopReason === "error" ||
					observation.stopReason === "aborted"
				) {
					continue;
				}
				const usage = observation.usage;
				const sum = (usage.input ?? 0) + (usage.cached ?? 0) + (usage.cacheWrite ?? 0);
				if (sum <= 0) continue;
				if (usage.input !== null || usage.cached !== null || usage.cacheWrite !== null) {
					selected = usage;
				}
			}
			return derivePodaContextUsageObservation({
				latestUsage: selected
					? {
							input: selected.input,
							cached: selected.cached,
							cacheWrite: selected.cacheWrite,
						}
					: null,
				nativeCompactionEvents,
			});
		};

		const recordNativeActivity = (kind: "assistant_response" | "tool_call", key: string | null): void => {
			const seen = kind === "assistant_response" ? seenAssistantEvents : seenToolCalls;
			const identity = key && key.trim() ? key : `${kind}-anonymous-${kind === "assistant_response" ? ++anonymousAssistantEvents : ++anonymousToolCalls}`;
			if (seen.has(identity)) return;
			seen.add(identity);
			nativeActivityEvents += 1;
			if (remainingActivityBudget !== null && nativeActivityEvents > remainingActivityBudget && abortReason === null) {
				abortReason = "native_activity_limit";
				try { turnAbortRef?.abort(); } catch { /* ignore */ }
				killContainerRef?.();
			}
		};

		const handleLine = (line: string): void => {
			const trimmed = line.trim();
			if (!trimmed.startsWith("{")) return;
			let event: Record<string, unknown>;
			try {
				event = JSON.parse(trimmed) as Record<string, unknown>;
			} catch {
				return;
			}
			const type = typeof event.type === "string" ? event.type : "";
			if (type === "session" && typeof event.id === "string") {
				observedSessionId = event.id;
				this.options.onSessionEvent?.({
					turn,
					sessionId: event.id,
					event: plan.resumed ? "resumed" : "created",
				});
				return;
			}
			if (type === "compaction_start") {
				nativeCompactionEvents.push({
					type: "compaction_start",
					reason: typeof event.reason === "string" ? event.reason : null,
				});
				return;
			}
			if (type === "compaction_end") {
				const compactionResult = event.result as Record<string, unknown> | undefined;
				nativeCompactionEvents.push({
					type: "compaction_end",
					reason: typeof event.reason === "string" ? event.reason : null,
					aborted: typeof event.aborted === "boolean" ? event.aborted : null,
					willRetry: typeof event.willRetry === "boolean" ? event.willRetry : null,
					errorPresent:
						typeof event.errorMessage === "string" && event.errorMessage.trim().length > 0,
					tokensBefore:
						typeof compactionResult?.tokensBefore === "number" &&
						Number.isFinite(compactionResult.tokensBefore)
							? compactionResult.tokensBefore
							: null,
					estimatedTokensAfter:
						typeof compactionResult?.estimatedTokensAfter === "number" &&
						Number.isFinite(compactionResult.estimatedTokensAfter)
							? compactionResult.estimatedTokensAfter
							: null,
				});
				return;
			}
			if (type === "message_end") {
				const message = event.message as Record<string, unknown> | undefined;
				if (message?.role === "assistant") {
					const messageId =
						typeof message.id === "string"
							? `assistant:${message.id}`
							: typeof event.messageId === "string"
								? `assistant:${event.messageId}`
								: null;
					recordNativeActivity("assistant_response", messageId);
					const stopReason =
						typeof message.stopReason === "string" ? message.stopReason : null;
					const rawStopReason =
						typeof message.rawStopReason === "string" ? message.rawStopReason : null;
					const finishReason =
						typeof message.finishReason === "string"
							? message.finishReason
							: typeof message.finish_reason === "string"
								? message.finish_reason
								: typeof event.finish_reason === "string"
									? event.finish_reason
									: null;
					lastAssistantStopReason = stopReason;
					lastAssistantRawStopReason = rawStopReason;
					lastAssistantFinishReason = finishReason;
					const usage = message.usage as Record<string, unknown> | undefined;
					const num = (value: unknown): number | null =>
						typeof value === "number" && Number.isFinite(value) ? value : null;
					const usageRecord = {
						input: num(usage?.input),
						cached: num(usage?.cacheRead),
						cacheWrite: num(usage?.cacheWrite),
						output: num(usage?.output),
						reasoning: num(usage?.reasoning),
					};
					if (usage) {
						usages.push({
							input: Number(usage.input) || 0,
							output: Number(usage.output) || 0,
							cached: Number(usage.cacheRead) || 0,
							cacheWrite: Number(usage.cacheWrite) || 0,
						});
						if (typeof usage.reasoning === "number" && Number.isFinite(usage.reasoning)) {
							observedReasoningTokens = (observedReasoningTokens ?? 0) + usage.reasoning;
						}
					}
					const content = Array.isArray(message.content) ? message.content : [];
					let publicTextBytes = 0;
					let thinkingBlockPresent = false;
					let emittedToolCalls = 0;
					let truncatedToolCalls = 0;
					const lengthTerminated = [stopReason, rawStopReason, finishReason].some(
						(value) => value === "length",
					);
					const observation: MutablePodaRequestObservation = {
						schemaVersion: 1,
						requestOrdinal: requestObservations.length + 1,
						responseId:
							typeof message.responseId === "string" ? message.responseId : null,
						stopReason,
						rawStopReason,
						finishReason,
						errorPresent:
							(typeof message.errorMessage === "string" &&
								message.errorMessage.trim().length > 0) ||
							stopReason === "error",
						errorHttpStatus: extractPodaHttpStatusFromError(message.errorMessage),
						publicTextPresent: false,
						publicTextBytes: 0,
						thinkingBlockPresent: false,
						usage: usageRecord,
						toolCalls: {
							emitted: 0,
							complete: 0,
							truncated: 0,
							executed: 0,
							rejected: 0,
						},
						observedThinkingLevel:
							typeof message.thinkingLevel === "string"
								? message.thinkingLevel
								: null,
						observedProviderThinkingLevel:
							typeof message.providerThinkingLevel === "string"
								? message.providerThinkingLevel
								: null,
						refusals: [],
						callIds: new Set<string>(),
						truncatedCallIds: new Set<string>(),
						executedCallIds: new Set<string>(),
						rejectedCallIds: new Set<string>(),
					};
					for (const part of content as Array<Record<string, unknown>>) {
						if (part.type === "text" && typeof part.text === "string") {
							assistantTexts.push(part.text);
							const bytes = Buffer.byteLength(part.text, "utf8");
							assistantVisibleTextBytes += bytes;
							publicTextBytes += bytes;
						} else if (part.type === "thinking") {
							thinkingBlockPresent = true;
						} else if (part.type === "toolCall") {
							emittedToolCalls += 1;
							const callId = typeof part.id === "string" ? part.id : "";
							const hasArgumentsError =
								typeof part.argumentsError === "string" &&
								part.argumentsError.trim().length > 0;
							const truncated = lengthTerminated || hasArgumentsError;
							if (truncated) truncatedToolCalls += 1;
							if (callId) {
								observation.callIds.add(callId);
								if (truncated) observation.truncatedCallIds.add(callId);
								toolCallObservationIndex.set(callId, { observation, truncated });
							}
						}
					}
					observation.publicTextBytes = publicTextBytes;
					observation.publicTextPresent = publicTextBytes > 0;
					observation.thinkingBlockPresent = thinkingBlockPresent;
					observation.toolCalls.emitted = emittedToolCalls;
					observation.toolCalls.complete = emittedToolCalls - truncatedToolCalls;
					observation.toolCalls.truncated = truncatedToolCalls;
					requestObservations.push(observation);
				}
				return;
			}
			if (type === "tool_execution_start") {
				const args = event.args as Record<string, unknown> | undefined;
				const rawPath = typeof args?.path === "string" ? args.path : null;
				const path = rawPath
					? rawPath.startsWith(this.options.workspaceMountPath ?? "/workspace")
						? rawPath.slice((this.options.workspaceMountPath ?? "/workspace").length).replace(/^\/+/, "")
						: rawPath.startsWith("/memory/")
							? rawPath
							: rawPath.startsWith("/")
								? "<external-path>"
								: rawPath
					: null;
				const toolName = typeof event.toolName === "string" ? event.toolName : "unknown";
				const entry: (typeof toolEvents)[number] = { toolName, path, isError: false };
				if (toolName === "read") {
					// Without these the same file read in ranges could not be told from a repeated read.
					entry.offset = typeof args?.offset === "number" ? args.offset : null;
					entry.limit = typeof args?.limit === "number" ? args.limit : null;
				}
				if (toolName === "edit") entry.rejectedOldTexts = editOldTexts(args);
				toolEvents.push(entry);
				const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
				if (callId) toolEventsById.set(callId, entry);
				recordNativeActivity("tool_call", callId ? `tool:${callId}` : null);
				if (toolName === "bash") descendantProcessesObserved = true;
				return;
			}
			if (type === "tool_execution_end") {
				const isError = event.isError === true;
				const callId = typeof event.toolCallId === "string" ? event.toolCallId : "";
				const entry = callId ? toolEventsById.get(callId) ?? null : null;
				const toolName =
					entry?.toolName ??
					(typeof event.toolName === "string" ? event.toolName : "unknown");
				const errorText = isError ? toolErrorText(event.result) : null;
				const error = errorText === null ? {} : { error: errorText };
				if (entry) {
					entry.isError = isError;
					Object.assign(entry, error);
					if (!isError) delete entry.rejectedOldTexts;
				} else {
					toolEvents.push({ toolName, path: null, isError, ...error });
					recordNativeActivity("tool_call", callId ? `tool:${callId}` : null);
				}
				const mappedCall = callId ? toolCallObservationIndex.get(callId) : undefined;
				if (errorText !== null && !mappedCall) {
					// Without a usable call id, the request that is running is the one that asked for it.
					requestObservations.at(-1)?.refusals.push({ toolName, path: entry?.path ?? null, error: errorText });
				}
				if (callId) {
					const mapped = mappedCall;
					if (mapped) {
						// A truncated call is already the error of its request.
						if (errorText !== null && !mapped.truncated && !mapped.observation.rejectedCallIds.has(callId)) {
							mapped.observation.refusals.push({ toolName, path: entry?.path ?? null, error: errorText });
						}
						if (isError || mapped.truncated) {
							mapped.observation.rejectedCallIds.add(callId);
						} else {
							mapped.observation.executedCallIds.add(callId);
						}
						mapped.observation.toolCalls.executed =
							mapped.observation.executedCallIds.size;
						mapped.observation.toolCalls.rejected = new Set([
							...mapped.observation.rejectedCallIds,
							...mapped.observation.truncatedCallIds,
						]).size;
					}
				}
				this.options.onToolEvent?.({
					turn,
					toolName,
					path: entry?.path ?? null,
					isError,
					...(entry && "offset" in entry ? { offset: entry.offset, limit: entry.limit } : {}),
					...error,
				});
				if (toolEvents.length > 0) descendantProcessesObserved = true;
			}
		};

		try {
			this.resetAgentDir();
			piRetryEffectiveConfig = await this.effectivePiRetryConfig();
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
				"-p",
				"--mode",
				"json",
				"--provider",
				"poda",
				"--model",
				this.options.modelAlias,
				"--thinking",
				this.reasoningProfile.requested.effort,
				"--agent-dir",
				"/config",
				"--session-dir",
				"/session",
				"--session-id",
				sessionId,
				...PODA_PI_LAUNCH_ISOLATION_FLAGS,
				"-t",
				this.options.tools.join(","),
				"--",
				plan.prompt,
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
				abortReason = abortReason ?? "external_abort";
				turnAbort.abort();
				killContainerRef?.();
			};
			if (this.options.abortSignal) {
				if (this.options.abortSignal.aborted) onExternalAbort();
				else this.options.abortSignal.addEventListener("abort", onExternalAbort, { once: true });
			}
			const timer = setTimeout(() => {
				abortReason = abortReason ?? "turn_wall_clock";
				turnAbort.abort();
				void this.docker(["kill", "--signal", "SIGKILL", containerName]);
			}, timeoutMs);

			const capture = runDockerCapture(["start", "-a", containerName], {
				onStdout: (chunk) => {
					lineBuffer += chunk;
					let index = lineBuffer.indexOf("\n");
					while (index >= 0) {
						handleLine(lineBuffer.slice(0, index));
						lineBuffer = lineBuffer.slice(index + 1);
						index = lineBuffer.indexOf("\n");
					}
				},
				abortSignal: turnAbort.signal,
			});
			captureKill = capture.kill;
			const result = await capture.promise;
			clearTimeout(timer);
			if (lineBuffer.trim()) handleLine(lineBuffer);
			if (this.options.abortSignal) {
				this.options.abortSignal.removeEventListener("abort", onExternalAbort);
			}
			exitCode = result.code;
			if (result.spawnError) throw new Error(`docker start failed: ${result.spawnError}`);

			after = summarizeInspect(await inspectContainer(this.docker, containerName), containerName);
		} catch (err) {
			if (!abortReason) abortReason = "execution_error";
			const message = err instanceof Error ? err.message : String(err);
			if (containerCreated) {
				await this.docker(["kill", "--signal", "SIGKILL", containerName]).catch(() => {});
			}
			const workspaceAfter = snapshotWorkspaceFiles(this.options.workspacePath);
			const changedFiles = diffSnapshots(workspaceBefore, workspaceAfter);
			const observations = snapshotRequestObservations();
			const reasoningProfileEvidence = summarizePodaReasoningObservation({
				profile: this.reasoningProfile,
				observations,
			});
			const contextObservation = buildContextObservation(observations);
			return {
				ok: false,
				provenance: "real_stock_executor",
				outcomeUnknown: true,
				nativeSessionId: observedSessionId ?? sessionId,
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
				interruptionCause: abortReason,
				capsuleIsolation: "stock_with_residuals",
				capsuleResiduals: this.isRealProvider
					? ["docker_desktop_shared_kernel"]
					: ["docker_desktop_shared_kernel", "fictitious_model_upstream"],
				meteredCostUsd: 0,
				apiEquivalentUsd: 0,
				latencyMs: Date.now() - startedMs,
				agentProcessesStarted: containerCreated ? 1 : 0,
				streamStepEventsObserved: nativeActivityEvents,
				streamEventKind: "unknown",
				nativeActivityEventsObserved: nativeActivityEvents,
				nativeActivityEventSemantics: "unique_assistant_message_end_plus_unique_tool_call",
				piRetryEffectiveConfig,
				maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
				lastAssistantStopReason,
				lastAssistantRawStopReason,
				lastAssistantFinishReason,
				assistantVisibleTextBytes,
				observedReasoningTokens,
				toolCallEventsObserved: toolEvents.length,
				reasoningProfile: reasoningProfileEvidence,
				requestTelemetry: observations,
				nativeCompactionEvents,
				contextObservation,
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
		const summaryText = assistantTexts.filter(Boolean).join("\n").trim();
		const aggregate = aggregatePodaPiUsage(usages);
		const inputTokens = aggregate.inputTokens;
		const outputTokens = aggregate.outputTokens;
		const cachedTokens = aggregate.cachedTokens;
		const cacheWriteTokens = aggregate.cacheWriteTokens;
		const aborted = abortReason !== null;
		const ok = !aborted && exitCode === 0;
		const processTermination = aborted
			? "reactive_limit_abort"
			: exitCode === 0
				? "completed"
				: "nonzero_exit";
		const sessionFiles = this.readSessionFiles();
		const observations = snapshotRequestObservations();
		const reasoningProfileEvidence = summarizePodaReasoningObservation({
			profile: this.reasoningProfile,
			observations,
		});
		const contextObservation = buildContextObservation(observations);
		const evidence: PodaDockerPiTurnEvidence = {
			schemaVersion: 1,
			launchIsolationFlags: PODA_PI_LAUNCH_ISOLATION_FLAGS,
			turn,
			nativeActivityEventsObserved: nativeActivityEvents,
			nativeActivityEventSemantics: "unique_assistant_message_end_plus_unique_tool_call",
			piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
			lastAssistantStopReason,
			lastAssistantRawStopReason,
			lastAssistantFinishReason,
			assistantVisibleTextBytes,
			observedReasoningTokens,
			toolCallEventsObserved: toolEvents.length,
			reasoningProfile: reasoningProfileEvidence,
			requestTelemetry: observations,
			nativeCompactionEvents,
			contextObservation,
			sessionId,
			resumed: plan.resumed,
			containerName,
			image: await this.resolveImage(),
			before,
			after,
			exitCode,
			abortedReason: abortReason,
			descendantProcessesObserved,
			dockerTopAfterStopFailed,
			containerRemoved,
			sessionFiles,
			changedFiles,
			toolEvents,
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
			nativeSessionId: observedSessionId ?? sessionId,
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
			streamStepEventsObserved: nativeActivityEvents,
			streamEventKind: "pi_turn_end",
			nativeActivityEventsObserved: nativeActivityEvents,
			nativeActivityEventSemantics: "unique_assistant_message_end_plus_unique_tool_call",
			piRetryEffectiveConfig,
			maxOutputTokensPerRequest: this.maxOutputTokensPerRequest,
			lastAssistantStopReason,
			lastAssistantRawStopReason,
			lastAssistantFinishReason,
			assistantVisibleTextBytes,
			observedReasoningTokens,
			toolCallEventsObserved: toolEvents.length,
			reasoningProfile: reasoningProfileEvidence,
			requestTelemetry: observations,
			nativeCompactionEvents,
			contextObservation,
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
