/**
 * PODA P05.0 — Decoupled Pi v1.10.0 Cockpit Adapter (`kind: "pi_extension"`).
 *
 * Architectural guarantees:
 * 1. Implements `PodaCockpitAdapter` cleanly over existing `PodaController` with
 *    zero direct LLM inference from the Pi cockpit host itself.
 * 2. Intercepts `input` events via Pi's verified `InputEventResult = { action: "handled" }`
 *    contract and forwards messages to `PodaController.runTurn()`.
 * 3. Guards `before_agent_start` (defense-in-depth fail-closed) to abort & block any
 *    unauthorized native Pi LLM loop (including when PODA controller is unavailable).
 * 4. Preserves cockpit conversation state independent of whichever executor/model/harness
 *    PODA selects per turn, and updates status/widget telemetry cleanly.
 * 5. Enforces strict directory separation between cockpit `PI_CODING_AGENT_DIR` and
 *    worker capsules (never sharing global `~/.pi/agent` or worker capsule dirs).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { RouteCandidate } from "../routing-advisor.js";
import type { PodaController } from "./controller.js";
import { HARNESS_RESUME_CAPABILITIES } from "./backpack-planner.js";
import { scanDirectoryForCredentialLeaks } from "./stores.js";
import type {
	PodaCockpitAdapter,
	PodaConversationTurn,
	PodaTurnInput,
	SubtractiveAnalysisReport,
} from "./types.js";

/** Structural slice of Pi v1.10.0 `InputEvent` (`@earendil-works/pi-coding-agent`). */
export interface PiInputEvent {
	type: "input";
	text: string;
	images?: unknown[];
	source: "interactive" | "rpc" | "extension";
	streamingBehavior?: "steer" | "followUp";
}

/** Structural slice of Pi v1.10.0 `InputEventResult`. */
export type PiInputEventResult =
	| { action: "continue" }
	| { action: "transform"; text: string; images?: unknown[] }
	| { action: "handled" };

/** Structural slice of Pi v1.10.0 `BeforeAgentStartEvent`. */
export interface PiBeforeAgentStartEvent {
	type: "before_agent_start";
	systemPrompt: string;
	prompt?: string;
}

/** Structural slice of Pi v1.10.0 `ExtensionUIContext`. */
export interface PiExtensionUiContext {
	setStatus(key: string, text: string | undefined): void;
	setWidget(key: string, content: string[] | undefined): void;
	notify?(message: string, type?: "info" | "warning" | "error"): void;
}

/** Structural slice of Pi v1.10.0 `ExtensionContext`. */
export interface PiExtensionContext {
	cwd?: string;
	hasUI?: boolean;
	ui: PiExtensionUiContext;
	abort?(): void;
}

/** Structural slice of Pi v1.10.0 `ExtensionAPI`. */
export interface PiExtensionHostApi {
	on(
		event: "input",
		handler: (event: PiInputEvent, ctx: PiExtensionContext) => Promise<PiInputEventResult> | PiInputEventResult,
	): void;
	on(
		event: "before_agent_start",
		handler: (event: PiBeforeAgentStartEvent, ctx: PiExtensionContext) => Promise<unknown> | unknown,
	): void;
	on(
		event: "before_provider_request" | "context" | "session_start",
		handler: (event: any, ctx: PiExtensionContext) => Promise<any> | any,
	): void;
	on(event: string, handler: (...args: any[]) => any): void;
	setActiveTools?(toolNames: string[]): void;
	registerCommand?(
		name: string,
		options: {
			description?: string;
			handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
		},
	): void;
	appendEntry?(customType: string, data?: unknown): void;
}

export class PodaCockpitNativeInferenceBlockedError extends Error {
	public readonly code = "COCKPIT_NATIVE_INFERENCE_FORBIDDEN" as const;
	constructor(message: string) {
		super(message);
		this.name = "PodaCockpitNativeInferenceBlockedError";
	}
}

export class PodaCockpitIsolationError extends Error {
	public readonly code = "COCKPIT_WORKER_DIR_COLLISION" as const;
	constructor(message: string) {
		super(message);
		this.name = "PodaCockpitIsolationError";
	}
}

export interface PiCockpitStatusSnapshot {
	cockpitId: string;
	/** Cockpit host harness (`"pi"`), strictly distinct from executor harness & provider. */
	cockpitHarness: "pi";
	conversationId: string;
	podaAvailable: boolean;
	activeHarness: string | null;
	activeProvider: string | null;
	activeModel: string | null;
	activeSessionId: string | null;
	continuityOutcome: string | null;
	backpackFingerprint: string | null;
	grossTokens: number | null;
	newTokens: number | null;
	firstStepCacheReuseRatio: number | null;
	cacheReuseRatio: number | null;
	observedModelInferences: number | null;
	meteredCostUsd: number | null;
	pendingUnknownOutcomes: number;
	cancelled: boolean;
	lastFailureReason: string | null;
}

/**
 * Materializes a zero-credential, non-routable isolated `PI_CODING_AGENT_DIR`
 * for the PODA Pi cockpit host:
 *  - removes any `auth.json` if present (cockpit MUST hold zero generative credentials),
 *  - writes `{ providers: {} }` in `models.json` (no usable fallback models/endpoints),
 *  - disables packages, skills, prompts, and themes (`settings.json`),
 *  - verifies zero secret patterns inside the directory.
 */
export function createIsolatedCockpitAgentDir(
	cockpitPiAgentDir: string,
	homeDir?: string,
): { dir: string; credentialLeaks: number } {
	assertCockpitAgentDirIsolated({ cockpitPiAgentDir, homeDir });
	const dir = resolve(cockpitPiAgentDir);
	mkdirSync(dir, { recursive: true });
	const authJsonPath = join(dir, "auth.json");
	if (existsSync(authJsonPath)) {
		rmSync(authJsonPath, { force: true });
	}
	const modelsPath = join(dir, "models.json");
	const settingsPath = join(dir, "settings.json");
	writeFileSync(modelsPath, `${JSON.stringify({ providers: {} }, null, 2)}\n`, "utf8");
	writeFileSync(
		settingsPath,
		`${JSON.stringify(
			{
				quietStartup: true,
				packages: [],
				extensions: [],
				skills: [],
				prompts: [],
				themes: [],
			},
			null,
			2,
		)}\n`,
		"utf8",
	);
	try {
		chmodSync(dir, 0o700);
		chmodSync(modelsPath, 0o600);
		chmodSync(settingsPath, 0o600);
	} catch {
		// Best effort on NTFS
	}
	const leaks = scanDirectoryForCredentialLeaks(dir);
	return { dir, credentialLeaks: leaks.length };
}

export const COCKPIT_STRIPPED_PROVIDER_ENV_KEYS = [
	"OPENAI_API_KEY",
	"OPENAI_ORG_ID",
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_OAUTH_TOKEN",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"COMMANDCODE_API_KEY",
	"DEEPSEEK_API_KEY",
	"OPENCODE_API_KEY",
	"OPENROUTER_API_KEY",
	"XAI_API_KEY",
	"GROQ_API_KEY",
	"MISTRAL_API_KEY",
	"MINIMAX_API_KEY",
	"MOONSHOT_API_KEY",
	"ZAI_API_KEY",
	"KIMI_API_KEY",
	"NVIDIA_API_KEY",
	"TOGETHER_API_KEY",
	"FIREWORKS_API_KEY",
	"CEREBRAS_API_KEY",
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_BEARER_TOKEN_BEDROCK",
	"AZURE_OPENAI_API_KEY",
] as const;

export function buildSanitizedCockpitEnv(
	sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
	cockpitPiAgentDir: string,
): Record<string, string> {
	const env: Record<string, string> = {};
	const stripSet = new Set<string>(COCKPIT_STRIPPED_PROVIDER_ENV_KEYS);
	for (const [k, v] of Object.entries(sourceEnv)) {
		if (v === undefined) continue;
		if (stripSet.has(k) || /(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/i.test(k)) {
			continue;
		}
		env[k] = v;
	}
	env.PI_CODING_AGENT_DIR = resolve(cockpitPiAgentDir);
	env.PI_OFFLINE = "1";
	return env;
}

export function auditCockpitIsolationEnvironment(
	cockpitPiAgentDir: string,
	sourceEnv: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
	homeDir?: string,
): {
	isolated: boolean;
	reasons: string[];
	remainingProviderEnvKeys: string[];
	sanitizedEnv: Record<string, string>;
} {
	const dir = resolve(cockpitPiAgentDir);
	const reasons: string[] = [];
	try {
		assertCockpitAgentDirIsolated({ cockpitPiAgentDir: dir, homeDir });
	} catch (err: unknown) {
		reasons.push(err instanceof Error ? err.message : String(err));
	}
	if (existsSync(join(dir, "auth.json"))) {
		reasons.push("Cockpit dir must not contain auth.json.");
	}
	try {
		const models = JSON.parse(readFileSync(join(dir, "models.json"), "utf8")) as {
			providers?: Record<string, unknown>;
		};
		if (!models.providers || Object.keys(models.providers).length > 0) {
			reasons.push("Cockpit models.json must declare zero usable providers.");
		}
	} catch {
		reasons.push("Cockpit models.json missing or unreadable.");
	}
	const sanitizedEnv = buildSanitizedCockpitEnv(sourceEnv, dir);
	const remainingProviderEnvKeys = Object.keys(sanitizedEnv).filter((k) =>
		/(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/i.test(k) ||
		(COCKPIT_STRIPPED_PROVIDER_ENV_KEYS as readonly string[]).includes(k),
	);
	if (remainingProviderEnvKeys.length > 0) {
		reasons.push(`Sanitized cockpit env retained provider keys: ${remainingProviderEnvKeys.join(", ")}`);
	}
	return {
		isolated: reasons.length === 0 && remainingProviderEnvKeys.length === 0,
		reasons,
		remainingProviderEnvKeys,
		sanitizedEnv,
	};
}

export interface PiCockpitExtensionConfig {
	cockpitPiAgentDir: string;
	homeDir?: string;
	/** Nullable so fail-closed tests can simulate unavailable/unhealthy PODA controller. */
	controller: PodaController | null;
	buildTurnInput: (prompt: string, turnNumber: number) => Omit<PodaTurnInput, "prompt"> | PodaTurnInput;
	/** Optional override candidate resolver for display provenance. */
	candidatesById?: ReadonlyMap<string, RouteCandidate>;
}

/**
 * Verifies that cockpit `PI_CODING_AGENT_DIR` is strictly separate from any
 * worker capsule directory and never collapses onto shared global `~/.pi/agent`.
 */
export function assertCockpitAgentDirIsolated(params: {
	cockpitPiAgentDir: string;
	workerPiAgentDir?: string | null;
	homeDir?: string;
}): void {
	const norm = (p: string) => {
		const r = resolve(p);
		return process.platform === "win32" ? r.toLowerCase() : r;
	};
	const cockpitNorm = norm(params.cockpitPiAgentDir);
	const globalPiNorm = norm(resolve(params.homeDir ?? homedir(), ".pi", "agent"));
	if (cockpitNorm === globalPiNorm) {
		throw new PodaCockpitIsolationError(
			`Cockpit PI_CODING_AGENT_DIR ("${params.cockpitPiAgentDir}") must stay isolated from global "${globalPiNorm}".`,
		);
	}
	if (params.workerPiAgentDir) {
		const workerNorm = norm(params.workerPiAgentDir);
		if (cockpitNorm === workerNorm) {
			throw new PodaCockpitIsolationError(
				`Cockpit PI_CODING_AGENT_DIR ("${params.cockpitPiAgentDir}") must never collide with worker capsule dir ("${params.workerPiAgentDir}").`,
			);
		}
	}
}

export class PiExtensionCockpitAdapter implements PodaCockpitAdapter {
	public readonly cockpitId = "poda:pi-extension";
	public readonly kind = "pi_extension" as const;

	private readonly config: PiCockpitExtensionConfig;
	private abortController: AbortController | null = null;
	private cancelled = false;
	private turnCounter = 0;
	private lastTurn: PodaConversationTurn | null = null;
	private lastFailureReason: string | null = null;
	public readonly renderedWidgets: Array<{ status: string; widget: string[] }> = [];
	public readonly interceptedNativeStartBlocks: string[] = [];

	constructor(config: PiCockpitExtensionConfig) {
		assertCockpitAgentDirIsolated({
			cockpitPiAgentDir: config.cockpitPiAgentDir,
			homeDir: config.homeDir,
		});
		this.config = config;
	}

	public getCockpitPiAgentDir(): string {
		return resolve(this.config.cockpitPiAgentDir);
	}

	public requestCancel(reason = "Cancelled by operator from Pi cockpit"): void {
		this.cancelled = true;
		this.lastFailureReason = reason;
		this.abortController?.abort();
	}

	public resetCancel(): void {
		this.cancelled = false;
		this.lastFailureReason = null;
	}

	public getStatusSnapshot(): PiCockpitStatusSnapshot {
		const ctrl = this.config.controller;
		const opState = ctrl ? ctrl.getOperationalState() : null;
		const turn = this.lastTurn;
		const tok = turn?.inferenceTelemetry.tokenUsage ?? null;
		const activeSess =
			opState?.activeSessionId && opState.sessions[opState.activeSessionId]
				? opState.sessions[opState.activeSessionId]
				: null;
		const candId = turn?.route.selectedCandidateId ?? null;
		const cand = candId ? this.config.candidatesById?.get(candId) : undefined;
		return {
			cockpitId: this.cockpitId,
			cockpitHarness: "pi",
			conversationId: opState?.conversationId ?? "unavailable",
			podaAvailable: Boolean(ctrl),
			activeHarness: activeSess?.identity.harness ?? cand?.harness ?? null,
			activeProvider: cand?.privacy.effectiveProvider ?? null,
			activeModel: activeSess?.identity.model ?? cand?.model ?? null,
			activeSessionId: opState?.activeSessionId ?? null,
			continuityOutcome: turn?.route.sessionContinuityOutcome ?? null,
			backpackFingerprint: turn?.plannedBackpack?.backpackFingerprint ?? activeSess?.backpackFingerprint ?? null,
			grossTokens: tok?.grossTokens ?? null,
			newTokens: tok?.newTokens ?? null,
			firstStepCacheReuseRatio: tok?.firstStepCacheReuseRatio ?? null,
			cacheReuseRatio: tok?.cacheReuseRatio ?? null,
			observedModelInferences: turn?.inferenceTelemetry.observedModelInferences ?? null,
			meteredCostUsd: null,
			pendingUnknownOutcomes: opState?.pendingUnknownOutcomes.length ?? 0,
			cancelled: this.cancelled,
			lastFailureReason: this.lastFailureReason,
		};
	}

	public renderTurnResult(turn: PodaConversationTurn): string {
		const tok = turn.inferenceTelemetry.tokenUsage;
		const firstCache =
			tok?.firstStepCacheReuseRatio !== null && tok?.firstStepCacheReuseRatio !== undefined
				? `${(tok.firstStepCacheReuseRatio * 100).toFixed(1)}%`
				: "unknown";
		const fullCache =
			tok?.cacheReuseRatio !== null && tok?.cacheReuseRatio !== undefined
				? `${(tok.cacheReuseRatio * 100).toFixed(1)}%`
				: "unknown";
		return [
			`[PODA Cockpit (Pi) | conv=${turn.conversationId} | turn=${turn.turnNumber} | dryRun=${turn.dryRun}]`,
			`  route:       ${turn.route.recommendedRoute} (${turn.route.sessionContinuityOutcome ?? "n/a"}) session=${turn.route.reusedSessionId ?? "new"}`,
			`  backpack:    ${turn.plannedBackpack?.backpackFingerprint ?? "none"} (${turn.plannedBackpack?.selected.map((s) => s.id).join(", ") || "stock-s0"})`,
			`  tokens:      gross=${tok?.grossTokens ?? "unknown"} new=${tok?.newTokens ?? "unknown"} firstStepCache=${firstCache} fullCache=${fullCache}`,
			`  telemetry:   observedModelInferences=${turn.inferenceTelemetry.observedModelInferences ?? "unknown"} (${turn.inferenceTelemetry.inferenceCountSemantics})`,
			`  summary:     ${turn.responseSummary}`,
		].join("\n");
	}

	public renderAblationReport(report: SubtractiveAnalysisReport): string {
		return `[PODA Cockpit Ablation | conv=${report.conversationId} | status=${report.learningStatus} | proposals=${report.proposals.length}]`;
	}

	private updateUi(ctx: PiExtensionContext): void {
		const snap = this.getStatusSnapshot();
		const statusLine = snap.podaAvailable
			? `PODA[cockpit=${snap.cockpitHarness}]:exec=${snap.activeHarness ?? "idle"}|prov=${snap.activeProvider ?? "unknown"}|model=${snap.activeModel ?? "none"} sess=${snap.activeSessionId ?? "new"} unk=${snap.pendingUnknownOutcomes}${snap.cancelled ? " [CANCELLED]" : ""}`
			: `PODA[cockpit=${snap.cockpitHarness}]:UNAVAILABLE (fail-closed; native LLM blocked)`;
		const widgetLines = [
			`PODA Cockpit (${snap.cockpitId}, hostHarness=${snap.cockpitHarness}) | conv=${snap.conversationId} | poda=${snap.podaAvailable ? "online" : "OFFLINE"}`,
			`ExecHarness=${snap.activeHarness ?? "none"} Provider=${snap.activeProvider ?? "unknown"} Model=${snap.activeModel ?? "none"}`,
			`Session=${snap.activeSessionId ?? "none"} Continuity=${snap.continuityOutcome ?? "n/a"} Backpack=${snap.backpackFingerprint ?? "none"}`,
			`Usage: gross=${snap.grossTokens ?? "unknown"} new=${snap.newTokens ?? "unknown"} firstStepCache=${snap.firstStepCacheReuseRatio ?? "unknown"} fullCache=${snap.cacheReuseRatio ?? "unknown"} pendingUnknown=${snap.pendingUnknownOutcomes}`,
			...(snap.lastFailureReason ? [`Notice: ${snap.lastFailureReason}`] : []),
		];
		ctx.ui.setStatus("poda-cockpit", statusLine);
		ctx.ui.setWidget("poda-cockpit-panel", widgetLines);
		this.renderedWidgets.push({ status: statusLine, widget: widgetLines });
	}

	/**
	 * Binds Pi v1.10.0 extension hooks with strict fail-closed defense-in-depth:
	 * - `input` intercepts ALL non-slash prompts inside a guaranteed outer try/catch
	 *   and ALWAYS returns `{ action: "handled" }` (even if controller is unavailable
	 *   or throws — preventing Pi's `ExtensionRunner.emitInput` catch block from
	 *   falling back to `{ action: "continue" }`).
	 * - `before_agent_start`, `context`, `before_provider_request`, and `session_start`
	 *   clear active tools, neutralize payloads, call `ctx.abort?.()`, AND signal
	 *   `PodaCockpitNativeInferenceBlockedError` rather than relying solely on exceptions
	 *   in `before_agent_start` (which Pi's `ExtensionRunner.emitBeforeAgentStart` catches!).
	 */
	public attach(pi: PiExtensionHostApi): void {
		pi.on("session_start", (_event, ctx) => {
			try {
				pi.setActiveTools?.([]);
				this.updateUi(ctx);
			} catch {
				// Never propagate from startup hook
			}
		});

		pi.on("input", async (event, ctx): Promise<PiInputEventResult> => {
			try {
				if (event.text.trim().startsWith("/poda-")) {
					return { action: "continue" };
				}
				// Fail closed whenever PODA controller is unavailable: NEVER fall back to Pi's native LLM!
				if (!this.config.controller) {
					this.lastFailureReason =
						"PODA controller unavailable: blocked native Pi inference fail-closed.";
					this.updateUi(ctx);
					ctx.ui.notify?.(this.lastFailureReason, "error");
					return { action: "handled" };
				}

				if (this.cancelled) {
					this.lastFailureReason =
						"Turn blocked: cockpit cancellation active (call resetCancel or /poda-resume before dispatching).";
					this.updateUi(ctx);
					ctx.ui.notify?.(this.lastFailureReason, "warning");
					return { action: "handled" };
				}

				const opState = this.config.controller.getOperationalState();
				if (opState.pendingUnknownOutcomes.length > 0) {
					const pending = opState.pendingUnknownOutcomes[0];
					ctx.ui.notify?.(
						`Pending unknown outcome on task "${pending.taskId}" (${pending.capabilityOrHarness}); never auto-retrying.`,
						"warning",
					);
				}

				this.abortController = new AbortController();
				this.turnCounter += 1;
				try {
					const partial = this.config.buildTurnInput(event.text, this.turnCounter);
					const turn = await this.config.controller.handleTurn({
						...partial,
						prompt: event.text,
					});
					if (this.abortController.signal.aborted) {
						this.lastFailureReason = "Operation aborted by operator.";
					} else {
						this.lastFailureReason = null;
					}
					this.lastTurn = turn;
					pi.appendEntry?.("poda-cockpit-turn", {
						turnNumber: turn.turnNumber,
						experienceId: turn.experienceId,
						route: turn.route.recommendedRoute,
						reusedSessionId: turn.route.reusedSessionId,
					});
					this.updateUi(ctx);
					ctx.ui.notify?.(this.renderTurnResult(turn), "info");
				} catch (err: unknown) {
					this.lastFailureReason =
						err instanceof Error ? err.message : String(err);
					this.updateUi(ctx);
					ctx.ui.notify?.(`PODA fail-closed error: ${this.lastFailureReason}`, "error");
				} finally {
					this.abortController = null;
				}
				return { action: "handled" };
			} catch (outerErr: unknown) {
				// Critical: Pi ExtensionRunner falls back to `continue` if `input` throws!
				this.lastFailureReason =
					outerErr instanceof Error ? outerErr.message : String(outerErr);
				try {
					this.updateUi(ctx);
				} catch {
					// Best-effort UI notice
				}
				return { action: "handled" };
			}
		});

		pi.on("context", (_event, ctx) => {
			try {
				pi.setActiveTools?.([]);
				ctx.abort?.();
			} catch {
				// Ignore
			}
			return { messages: [] };
		});

		pi.on("before_provider_request", (_event, ctx) => {
			const msg = `Blocked unauthorized native Pi provider HTTP payload inside cockpit "${this.cockpitId}".`;
			this.interceptedNativeStartBlocks.push("before_provider_request");
			this.lastFailureReason = msg;
			try {
				ctx.abort?.();
			} catch {
				// `abort()` may throw outside command context; neutralize payload unconditionally below.
			}
			try {
				this.updateUi(ctx);
			} catch {
				// Ignore
			}
			// Nullify payload as defense-in-depth (alongside zero auth.json & empty models.json)
			return { blockedByPodaCockpit: true, messages: [] };
		});

		pi.on("before_agent_start", (event, ctx) => {
			// Defense-in-depth: strip tools + abort agent run + report block (never rely on throw alone).
			const msg = `Blocked unauthorized native Pi LLM turn ("before_agent_start" intercepted; cockpit "${this.cockpitId}" owns routing through PODA controller only).`;
			this.interceptedNativeStartBlocks.push(event.prompt ?? "(custom)");
			this.lastFailureReason = msg;
			try {
				pi.setActiveTools?.([]);
				ctx.abort?.();
			} catch {
				// `abort()` may not be available in all contexts
			}
			try {
				this.updateUi(ctx);
			} catch {
				// Ignore
			}
			throw new PodaCockpitNativeInferenceBlockedError(msg);
		});

		pi.registerCommand?.("poda-status", {
			description: "Display current PODA cockpit session, backpack, and telemetry snapshot",
			handler: (_args, ctx) => {
				this.updateUi(ctx);
				ctx.ui.notify?.(JSON.stringify(this.getStatusSnapshot(), null, 2), "info");
			},
		});

		pi.registerCommand?.("poda-cancel", {
			description: "Abort active PODA cockpit turn request",
			handler: (_args, ctx) => {
				this.requestCancel("Cancelled via /poda-cancel");
				this.updateUi(ctx);
				ctx.ui.notify?.("PODA turn cancelled.", "warning");
			},
		});
	}
}

export function getVerifiedCockpitHarnessMatrix() {
	return { ...HARNESS_RESUME_CAPABILITIES };
}
