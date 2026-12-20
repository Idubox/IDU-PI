/**
 * What a PODA Pi turn is, whatever isolates it: Pi's configuration for the broker, the checks before a turn, and the
 * reader of Pi's JSON events, with the native-activity limit it enforces while they stream. The Docker executor and
 * the sandbox executor differ only in how they start, stop and clean up the process.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import type { PodaExecutorResponse } from "./types.js";
import {
	buildPodaLegacyReasoningProfile,
	summarizePodaReasoningObservation,
	validatePodaReasoningProfile,
	type PodaReasoningProfile,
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

export function diffSnapshots(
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

export function validatePiPackage(packageDir: string, expectedVersion: string): {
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

/** Pi's model and reasoning settings for a turn, from the mission. */
export function resolvePodaPiReasoningProfile(params: {
	readonly reasoningProfile?: PodaReasoningProfile;
	readonly modelAlias: string;
	readonly upstreamMode?: "fake_script" | "real_provider";
	readonly piVersion: string;
}): PodaReasoningProfile {
	if (params.reasoningProfile) {
		const validation = validatePodaReasoningProfile(params.reasoningProfile);
		if (!validation.valid) {
			throw new Error(`invalid reasoning profile: ${validation.reasons.join("; ")}`);
		}
		if (params.reasoningProfile.model !== params.modelAlias) {
			throw new Error(
				`reasoning profile model ${params.reasoningProfile.model} differs from executor model ${params.modelAlias}`,
			);
		}
		return params.reasoningProfile;
	}
	return buildPodaLegacyReasoningProfile({
		model: params.modelAlias,
		endpointIdentity:
			params.upstreamMode === "real_provider" ? "commandcode_provider_v1" : "poda-fake-upstream-openai-compatible",
		harnessVersion: params.piVersion,
	});
}

export interface PodaPiAgentConfig {
	readonly agentDir: string;
	readonly brokerBaseUrl: string;
	readonly realProvider: boolean;
	readonly modelAlias: string;
	readonly reasoningProfile: PodaReasoningProfile;
	readonly maxOutputTokensPerRequest: number;
	/** The shell of Pi's `bash` tool; Pi finds its own when it is not set. */
	readonly shellPath?: string;
}

/**
 * Pi trusts its own configuration directory, and the agent's tools may write to it: every process starts from the
 * controller's files only.
 */
export function resetPodaPiAgentDir(config: PodaPiAgentConfig): void {
	rmSync(config.agentDir, { recursive: true, force: true });
	mkdirSync(config.agentDir, { recursive: true });
	const models = {
		providers: {
			poda: {
				name: config.realProvider
					? "PODA operational broker (CommandCode via broker)"
					: "PODA operational broker (fictitious upstream)",
				baseUrl: config.brokerBaseUrl,
				api: "openai-completions",
				apiKey: "$PODA_WORKER_TOKEN",
				authHeader: true,
				models: [
					{
						id: config.modelAlias,
						name: config.realProvider ? "PODA CommandCode model" : "PODA fictitious model",
						// Pi native reasoning configuration from the mission-scoped modular profile.
						// reasoning:true enables Pi's native thinking-level controls; the profile's
						// explicit thinkingLevelMap/compat determine which parameter is emitted.
						reasoning: config.reasoningProfile.pi.modelReasoningFlag,
						thinkingLevelMap: { ...config.reasoningProfile.pi.thinkingLevelMap },
						compat: {
							supportsReasoningEffort: config.reasoningProfile.pi.compat.supportsReasoningEffort,
							thinkingFormat: config.reasoningProfile.pi.compat.thinkingFormat,
						},
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: PODA_PI_CONTEXT_WINDOW_TOKENS,
						// Mission-scoped per-request output ceiling; not a verified provider capability claim.
						maxTokens: config.maxOutputTokensPerRequest,
					},
				],
			},
		},
	};
	writeFileSync(join(config.agentDir, "models.json"), `${JSON.stringify(models, null, 2)}\n`, "utf8");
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
		...(config.shellPath ? { shellPath: config.shellPath } : {}),
	};
	writeFileSync(join(config.agentDir, "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

/** Reads Pi's retry settings through Pi's own SettingsManager, and refuses any retry. */
export async function verifyPodaPiRetryDisabled(params: {
	readonly piPackageDir: string;
	readonly workspacePath: string;
	readonly agentDir: string;
}): Promise<NonNullable<PodaExecutorResponse["piRetryEffectiveConfig"]>> {
	const modulePath = join(params.piPackageDir, "dist", "core", "settings-manager.js");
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
	const manager = imported.SettingsManager.create(params.workspacePath, params.agentDir, {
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

/** Pi's command line after its entry point, the same in every isolation. */
export function podaPiTurnArgs(params: {
	readonly modelAlias: string;
	readonly thinking: string;
	readonly agentDir: string;
	readonly sessionDir: string;
	readonly sessionId: string;
	readonly tools: readonly string[];
	readonly prompt: string;
}): string[] {
	return [
		"-p",
		"--mode",
		"json",
		"--provider",
		"poda",
		"--model",
		params.modelAlias,
		"--thinking",
		params.thinking,
		"--agent-dir",
		params.agentDir,
		"--session-dir",
		params.sessionDir,
		"--session-id",
		params.sessionId,
		...PODA_PI_LAUNCH_ISOLATION_FLAGS,
		"-t",
		params.tools.join(","),
		"--",
		params.prompt,
	];
}

export interface PodaPiTurnReaderParams {
	readonly turn: number;
	readonly resumed: boolean;
	/** Native activity left for this turn; null when unlimited. */
	readonly remainingActivityBudget: number | null;
	/** A tool's path as the turn's evidence keeps it: relative to the workspace, `/memory/...`, or `<external-path>`. */
	readonly mapToolPath: (rawPath: string) => string;
	/** The turn went over its native-activity budget: the caller stops Pi. */
	readonly onActivityLimit: () => void;
	readonly onToolEvent?: (event: PodaPiToolEvent & { readonly turn: number }) => void;
	readonly onSessionEvent?: (event: { readonly turn: number; readonly sessionId: string; readonly event: "created" | "resumed" }) => void;
}

/** Reads Pi's JSON events from its standard output, as they come. */
export function createPodaPiTurnReader(params: PodaPiTurnReaderParams) {
	const toolEvents: { -readonly [K in keyof PodaPiToolEvent]: PodaPiToolEvent[K] }[] = [];
	const toolEventsById = new Map<string, (typeof toolEvents)[number]>();
	const assistantTexts: string[] = [];
	const usages: Array<{ input: number; output: number; cached: number; cacheWrite: number }> = [];
	const seenAssistantEvents = new Set<string>();
	const seenToolCalls = new Set<string>();
	let anonymousAssistantEvents = 0;
	let anonymousToolCalls = 0;
	let nativeActivityEvents = 0;
	const remainingActivityBudget = params.remainingActivityBudget;
	let observedSessionId: string | null = null;
	let abortReason: string | null = null;
	let descendantProcessesObserved = false;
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
			params.onActivityLimit();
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
			params.onSessionEvent?.({
				turn: params.turn,
				sessionId: event.id,
				event: params.resumed ? "resumed" : "created",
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
			const path = rawPath ? params.mapToolPath(rawPath) : null;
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
			params.onToolEvent?.({
				turn: params.turn,
				toolName,
				path: entry?.path ?? null,
				isError,
				...(entry && "offset" in entry ? { offset: entry.offset, limit: entry.limit } : {}),
				...error,
			});
			if (toolEvents.length > 0) descendantProcessesObserved = true;
		}
	};

	return {
		/** One piece of Pi's standard output. */
		push(chunk: string): void {
			lineBuffer += chunk;
			let index = lineBuffer.indexOf("\n");
			while (index >= 0) {
				handleLine(lineBuffer.slice(0, index));
				lineBuffer = lineBuffer.slice(index + 1);
				index = lineBuffer.indexOf("\n");
			}
		},
		/** Pi's output ended: its last line may have no newline. */
		end(): void {
			if (lineBuffer.trim()) handleLine(lineBuffer);
			lineBuffer = "";
		},
		/** Why the turn was stopped; the first reason given stays. */
		noteAbort(reason: string): void {
			abortReason = abortReason ?? reason;
		},
		get abortReason(): string | null {
			return abortReason;
		},
		get observedSessionId(): string | null {
			return observedSessionId;
		},
		get nativeActivityEvents(): number {
			return nativeActivityEvents;
		},
		get descendantProcessesObserved(): boolean {
			return descendantProcessesObserved;
		},
		get toolEvents(): PodaPiToolEvent[] {
			return toolEvents;
		},
		get nativeCompactionEvents(): PodaNativeCompactionEvent[] {
			return nativeCompactionEvents;
		},
		summaryText(): string {
			return assistantTexts.filter(Boolean).join("\n").trim();
		},
		usage(): PodaPiUsageAggregate {
			return aggregatePodaPiUsage(usages);
		},
		requestObservations: snapshotRequestObservations,
		/** What every response and turn evidence report about the turn's stream. */
		telemetry(profile: PodaReasoningProfile) {
			const observations = snapshotRequestObservations();
			return {
				nativeActivityEventsObserved: nativeActivityEvents,
				nativeActivityEventSemantics: "unique_assistant_message_end_plus_unique_tool_call" as const,
				lastAssistantStopReason,
				lastAssistantRawStopReason,
				lastAssistantFinishReason,
				assistantVisibleTextBytes,
				observedReasoningTokens,
				toolCallEventsObserved: toolEvents.length,
				reasoningProfile: summarizePodaReasoningObservation({ profile, observations }),
				requestTelemetry: observations,
				nativeCompactionEvents,
				contextObservation: buildContextObservation(observations),
			};
		},
	};
}

export type PodaPiTurnReader = ReturnType<typeof createPodaPiTurnReader>;
