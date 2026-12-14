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
import { buildHistoricalExperimentalRecords } from "../offline-replay.js";
import { buildRecoveredP01ToP05Corpus } from "./supervised-learning.js";
import type { BillingKind, ExperienceRecord, ProviderCachePricing, RouteCandidate } from "../routing-advisor.js";
import { computeCacheSwitchEconomics } from "../routing-advisor.js";
import type { PodaController } from "./controller.js";
import { HARNESS_RESUME_CAPABILITIES } from "./backpack-planner.js";
import { P043A4_FROZEN_MATRIX } from "./p04-3-a-4-validation.js";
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
	setWorkingMessage?(message: string | undefined): void;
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
	sendMessage?(
		message: {
			customType: string;
			content: string;
			display?: boolean;
			details?: unknown;
		},
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	): void;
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

export interface PiCockpitExecutorAuditSummary {
	harness: string;
	provider: string;
	command: string;
	args: string[];
	declaredPiTools?: string[] | null;
	observedToolNames?: string[];
	capsuleCleanedUp?: boolean;
	deliveredBackpack?: {
		planId: string;
		deliveredMatchesPlan: boolean;
		deliveredCapabilityIds: string[];
		plannedButNotDeliveredIds: string[];
	} | null;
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
	nativeSessionId?: string | null;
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
	lastRoute?: string | null;
	lastDataClass?: string | null;
	declaredCapabilityIds?: string[];
	declaredTools?: string[];
	exposedTools?: string[];
	observedTools?: string[];
	billingObservationStatus?: string;
	historicalCorpusLoadedEntries?: number | null;
	historicalCorpusEligibleOutcomeSamples?: number | null;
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
	const authPath = join(dir, "auth.json");
	if (existsSync(authPath)) {
		// Pi v1.10.0 `AuthStorage` initializes an empty `{}` auth.json on startup before
		// loading extensions. Allow strictly empty `{}`; reject ANY provider key or secret.
		try {
			const rawAuth = JSON.parse(readFileSync(authPath, "utf8")) as unknown;
			const isStrictlyEmptyObj =
				typeof rawAuth === "object" &&
				rawAuth !== null &&
				!Array.isArray(rawAuth) &&
				Object.keys(rawAuth as Record<string, unknown>).length === 0;
			if (!isStrictlyEmptyObj) {
				reasons.push("Cockpit auth.json must remain empty (found credential entries).");
			}
		} catch {
			reasons.push("Cockpit auth.json contains unreadable or non-empty content.");
		}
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
	/** Optional pricing table for shadow `computeCacheSwitchEconomics` advisory queries. */
	pricingByCandidateId?: Readonly<Record<string, ProviderCachePricing>>;
	/** Optional budget banner summary rendered in `/poda-status` and `/poda-budget`. */
	budgetSummary?: string | null;
	/** Optional handler to recover/reload another authorized conversation after restart. */
	onResumeConversation?: (targetConversationId?: string) => PodaController | null;
	/** Optional callback returning the latest executor audit artifact for tool surface & cleanups. */
	getLastExecutorAudit?: () => PiCockpitExecutorAuditSummary | null;
	/** Optional dynamic budget summary reader (e.g. live cumulative usage). */
	getDynamicBudgetSummary?: () => string | null;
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

	private activeController: PodaController | null;

	constructor(config: PiCockpitExtensionConfig) {
		assertCockpitAgentDirIsolated({
			cockpitPiAgentDir: config.cockpitPiAgentDir,
			homeDir: config.homeDir,
		});
		this.config = config;
		this.activeController = config.controller;
	}

	private getController(): PodaController | null {
		return this.activeController;
	}

	private getLatestTurn(): PodaConversationTurn | null {
		if (this.lastTurn) return this.lastTurn;
		const ctrl = this.getController();
		if (!ctrl) return null;
		const recs = ctrl.getConversationHistory().records;
		return recs.length > 0 ? recs[recs.length - 1] : null;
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
		const ctrl = this.getController();
		const opState = ctrl ? ctrl.getOperationalState() : null;
		const turn = this.getLatestTurn();
		const tok = turn?.inferenceTelemetry.tokenUsage ?? null;
		const activeSess =
			opState?.activeSessionId && opState.sessions[opState.activeSessionId]
				? opState.sessions[opState.activeSessionId]
				: null;
		const candId = turn?.route.selectedCandidateId ?? null;
		const cand = candId ? this.config.candidatesById?.get(candId) : undefined;
		const execAudit = this.config.getLastExecutorAudit?.() ?? null;
		const declaredCapIds = (turn?.plannedBackpack?.selected ?? []).map((s) => s.id);
		const argsToolsIdx = execAudit?.args ? execAudit.args.indexOf("--tools") : -1;
		const argsToolsList =
			argsToolsIdx >= 0 && execAudit?.args?.[argsToolsIdx + 1]
				? execAudit.args[argsToolsIdx + 1].split(",").filter(Boolean)
				: [];
		const declaredTools = execAudit?.declaredPiTools ?? [];
		const exposedTools = argsToolsList.length > 0 ? argsToolsList : (cand?.tools ?? []).map((t) => t.name);
		const observedTools = execAudit?.observedToolNames ?? [];
		const billingObs = describeBillingVariationObservation({
			billingKind: cand?.billingKind ?? null,
			observedMeteredUsd: null,
		});
		return {
			cockpitId: this.cockpitId,
			cockpitHarness: "pi",
			conversationId: opState?.conversationId ?? "unavailable",
			podaAvailable: Boolean(ctrl),
			activeHarness: execAudit?.harness ?? activeSess?.identity.harness ?? cand?.harness ?? null,
			activeProvider: execAudit?.provider ?? cand?.privacy.effectiveProvider ?? null,
			activeModel: activeSess?.identity.model ?? cand?.model ?? null,
			activeSessionId: opState?.activeSessionId ?? null,
			nativeSessionId: activeSess?.nativeSessionId ?? null,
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
			lastRoute: turn?.route.recommendedRoute ?? null,
			lastDataClass: turn?.dataClass ?? opState?.stickyDataClass ?? null,
			declaredCapabilityIds: declaredCapIds,
			declaredTools,
			exposedTools,
			observedTools,
			billingObservationStatus: billingObs.classification,
			historicalCorpusLoadedEntries: turn?.shadowRecommendation?.evidenceSummary.totalCorpusEntries ?? null,
			historicalCorpusEligibleOutcomeSamples: turn?.shadowRecommendation?.evidenceSummary.targetMatchedOutcomeSamples ?? null,
		};
	}

	public renderTurnResult(turn: PodaConversationTurn, verbose = false): string {
		const tok = turn.inferenceTelemetry.tokenUsage;
		const firstCache =
			tok?.firstStepCacheReuseRatio !== null && tok?.firstStepCacheReuseRatio !== undefined
				? `${(tok.firstStepCacheReuseRatio * 100).toFixed(1)}%`
				: "unknown";
		const fullCache =
			tok?.cacheReuseRatio !== null && tok?.cacheReuseRatio !== undefined
				? `${(tok.cacheReuseRatio * 100).toFixed(1)}%`
				: "unknown";
		const statusLabel =
			turn.route.recommendedRoute === "R3_ABSTAIN"
				? "ABSTAINED"
				: turn.route.violations.length > 0
					? "BLOCKED"
					: turn.dryRun
						? "DRY-RUN"
						: "COMPLETED";
		const snap = this.getStatusSnapshot();
		const lines = [
			`[PODA Cockpit | ${statusLabel} | conv=${turn.conversationId} turn=${turn.turnNumber}]`,
			turn.responseSummary,
			`Host=${snap.cockpitHarness} -> Worker=${snap.activeHarness ?? "none"} Provider=${snap.activeProvider ?? "unknown"} Model=${snap.activeModel ?? "none"} | PODASession=${snap.activeSessionId ?? "none"} NativeSession=${snap.nativeSessionId ?? "none"}`,
			`Route: ${turn.route.recommendedRoute} (${turn.route.sessionContinuityOutcome ?? "n/a"}) | Tokens: gross=${tok?.grossTokens ?? "unknown"} new=${tok?.newTokens ?? "unknown"} cache(step1=${firstCache}, full=${fullCache})`,
		];
		if (turn.route.violations.length > 0) {
			lines.push(
				`Policy/Security Gates: ${turn.route.violations.map((v) => `${v.code}: ${v.detail}`).join(" | ")}`,
			);
		}
		if (turn.route.absenceCatchup) {
			lines.push(`Catch-Up: delivered ${turn.route.absenceCatchup.missedEvents.length} external workspace delta(s)`);
		}
		if (verbose) {
			lines.push(
				`  backpack:  ${turn.plannedBackpack?.backpackFingerprint ?? "none"} [${turn.plannedBackpack?.selected.map((s) => `${s.id}:${s.deliveryModality}`).join(", ") || "stock-s0"}]`,
				`  mediation: ${turn.mediation.mode} | dataClass=${turn.dataClass} | inferredCalls=${turn.inferenceTelemetry.observedModelInferences ?? "unknown"} (${turn.inferenceTelemetry.inferenceCountSemantics})`,
				`  rationale: ${turn.route.rationale}`,
			);
		} else {
			lines.push("Tip: run /poda-details for full telemetry & policy rationale.");
		}
		return lines.join("\n");
	}

	private renderEconomicsShadowReport(): string {
		const ctrl = this.getController();
		const turn = this.getLatestTurn();
		const opState = ctrl ? ctrl.getOperationalState() : null;
		const activeSess =
			opState?.activeSessionId && opState.sessions[opState.activeSessionId]
				? opState.sessions[opState.activeSessionId]
				: null;
		const candId = turn?.route.selectedCandidateId ?? null;
		const pricing = candId && this.config.pricingByCandidateId ? this.config.pricingByCandidateId[candId] : undefined;
		const switchEcon = pricing
			? computeCacheSwitchEconomics({
					prefixTokens: activeSess?.cache.observedPrefixTokens ?? null,
					currentPricing: pricing,
					targetPricing: pricing,
				})
			: turn?.route.cacheSwitchEconomics ?? null;

		return [
			"[PODA Continuity Economics (Shadow Advisory Only — Non-Binding)]",
			`  distinction:         ${P051_CONTINUITY_EVIDENCE.distinctionNote}`,
			`  compatibleResumeObs: Pi P05.1 Turn 2 step-1 cache=${(P051_CONTINUITY_EVIDENCE.compatibleResumeTurn2FirstStepCacheRatio * 100).toFixed(2)}% (1,916 new tokens)`,
			`  hotSwitchObs:        Pi P05.1 Turn 3 step-1 cache=${(P051_CONTINUITY_EVIDENCE.hotBackpackSwitchTurn3FirstStepCacheRatio * 100).toFixed(2)}% (6,635 new tokens; native session kept)`,
			`  universalRuleClaim:  false (single exploratory D0 pilot; NOT generalized pricing calibration)`,
			switchEcon
				? `  shadowSwitchEst:     keepCacheCostUsdEq=${switchEcon.stayPrefixCostUsdEq ?? "unknown"} switchCostUsdEq=${switchEcon.totalSwitchMarginUsdEq ?? "unknown"} requiredConfidence=${switchEcon.requiredConfidence?.toFixed(2) ?? "unknown"} unknown=[${switchEcon.unknownFields.join(",")}]`
				: "  shadowSwitchEst:     unavailable (prefix/pricing unknown; coerced unknown !== 0)",
		].join("\n");
	}

	private emitCockpitReply(
		pi: PiExtensionHostApi,
		ctx: PiExtensionContext,
		customType: string,
		content: string,
		notifyLevel: "info" | "warning" | "error" = "info",
		details?: unknown,
	): void {
		pi.sendMessage?.(
			{ customType, content, display: true, details },
			{ triggerTurn: false },
		);
		ctx.ui.notify?.(content, notifyLevel);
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
					// Unknown /poda-* slash command MUST still be swallowed fail-closed cleanly
					// (known commands are dispatched earlier by AgentSession before emitInput).
					this.emitCockpitReply(
						pi,
						ctx,
						"poda-command-unknown",
						`Unknown PODA command "${event.text.trim().split(/\s+/)[0]}". Run /poda-help for available cockpit commands.`,
						"warning",
					);
					return { action: "handled" };
				}
				const ctrl = this.getController();
				// Fail closed whenever PODA controller is unavailable: NEVER fall back to Pi's native LLM!
				if (!ctrl) {
					this.lastFailureReason =
						"PODA controller unavailable: blocked native Pi inference fail-closed.";
					this.updateUi(ctx);
					this.emitCockpitReply(pi, ctx, "poda-error", this.lastFailureReason, "error");
					return { action: "handled" };
				}

				if (this.cancelled) {
					this.lastFailureReason =
						"Turn blocked: cockpit cancellation active (run /poda-ack-cancel before dispatching a new turn).";
					this.updateUi(ctx);
					this.emitCockpitReply(pi, ctx, "poda-cancelled", this.lastFailureReason, "warning");
					return { action: "handled" };
				}

				const opState = ctrl.getOperationalState();
				if (opState.pendingUnknownOutcomes.length > 0) {
					const pending = opState.pendingUnknownOutcomes[0];
					ctx.ui.notify?.(
						`Pending unknown outcome on task "${pending.taskId}" (${pending.capabilityOrHarness}); never auto-retrying.`,
						"warning",
					);
				}

				this.abortController = new AbortController();
				this.turnCounter = Math.max(this.turnCounter, opState.turnCount) + 1;
				ctx.ui.setWorkingMessage?.("PODA routing and supervising turn (0 cockpit inferences)...");
				try {
					const partial = this.config.buildTurnInput(event.text, this.turnCounter);
					const turn = await ctrl.handleTurn({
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
					const level =
						turn.route.recommendedRoute === "R3_ABSTAIN" || turn.route.violations.length > 0
							? "warning"
							: "info";
					this.emitCockpitReply(pi, ctx, "poda-response", this.renderTurnResult(turn, false), level, {
						turnNumber: turn.turnNumber,
						route: turn.route.recommendedRoute,
						backpackFingerprint: turn.plannedBackpack?.backpackFingerprint ?? null,
					});
				} catch (err: unknown) {
					this.lastFailureReason =
						err instanceof Error ? err.message : String(err);
					this.updateUi(ctx);
					this.emitCockpitReply(
						pi,
						ctx,
						"poda-error",
						`PODA fail-closed error (native Pi blocked): ${this.lastFailureReason}`,
						"error",
					);
				} finally {
					ctx.ui.setWorkingMessage?.(undefined);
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
			description: "Display current PODA cockpit session, provider, backpack, and telemetry snapshot",
			handler: (_args, ctx) => {
				this.updateUi(ctx);
				this.emitCockpitReply(pi, ctx, "poda-status", JSON.stringify(this.getStatusSnapshot(), null, 2));
			},
		});

		pi.registerCommand?.("poda-cancel", {
			description: "Abort active PODA cockpit turn request",
			handler: (_args, ctx) => {
				this.requestCancel("Cancelled via /poda-cancel");
				ctx.ui.setWorkingMessage?.(undefined);
				this.updateUi(ctx);
				this.emitCockpitReply(
					pi,
					ctx,
					"poda-cancel",
					"PODA turn cancelled. Run /poda-ack-cancel before submitting another prompt.",
					"warning",
				);
			},
		});

		pi.registerCommand?.("poda-ack-cancel", {
			description: "Clear active cancellation guard so new prompts can dispatch",
			handler: (_args, ctx) => {
				this.resetCancel();
				this.updateUi(ctx);
				this.emitCockpitReply(pi, ctx, "poda-ack-cancel", "Cockpit cancellation cleared; ready for next turn.");
			},
		});

		pi.registerCommand?.("poda-backpack", {
			description: "Inspect planned and rejected capabilities in the active PODA backpack",
			handler: (_args, ctx) => {
				const turn = this.getLatestTurn();
				const bp = turn?.plannedBackpack;
				const content = bp
					? [
							`[PODA Backpack | fingerprint=${bp.backpackFingerprint}]`,
							`  selected (${bp.selected.length}): ${bp.selected.map((s) => `${s.id} [${s.deliveryModality}]`).join(", ") || "none"}`,
							`  rejected (${bp.rejected.length}): ${bp.rejected.map((r) => `${r.id} (${r.reasonCode})`).join(", ") || "none"}`,
							`  continuity: ${bp.sessionContinuity.status} — ${bp.sessionContinuity.reason}`,
						].join("\n")
					: "[PODA Backpack] No executed turn yet in this conversation.";
				this.emitCockpitReply(pi, ctx, "poda-backpack", content);
			},
		});

		pi.registerCommand?.("poda-budget", {
			description: "Inspect accumulated tokens, wall clock, pending unknowns, and budget ceiling",
			handler: (_args, ctx) => {
				const ctrl = this.getController();
				const history = ctrl ? ctrl.getConversationHistory().records : [];
				const op = ctrl ? ctrl.getOperationalState() : null;
				const knownGross = history.reduce((acc, r) => acc + (r.inferenceTelemetry.tokenUsage?.grossTokens ?? 0), 0);
				const knownNew = history.reduce((acc, r) => acc + (r.inferenceTelemetry.tokenUsage?.newTokens ?? 0), 0);
				const unknownTokenTurns = history.filter((r) => r.inferenceTelemetry.tokenUsage?.grossTokens == null).length;
				const dynBudget = this.config.getDynamicBudgetSummary?.();
				const content = [
					`[PODA Budget & Usage | conv=${op?.conversationId ?? "unavailable"}]`,
					`  turns=${op?.turnCount ?? 0} | activeSession=${op?.activeSessionId ?? "none"} (native=${op?.activeSessionId ? (op.sessions[op.activeSessionId]?.nativeSessionId ?? "none") : "none"}) | pendingUnknownOutcomes=${op?.pendingUnknownOutcomes.length ?? 0}`,
					`  knownTokensObserved: gross=${knownGross} new=${knownNew} (unknownTokenTurns=${unknownTokenTurns})`,
					`  budgetPolicy: ${dynBudget ?? this.config.budgetSummary ?? "dry-run / offline ($0.00, 0 model inferences)"}`,
				].join("\n");
				this.emitCockpitReply(pi, ctx, "poda-budget", content);
			},
		});

		pi.registerCommand?.("poda-economics", {
			description: "Display shadow continuity economics (P05.1 observations + computeCacheSwitchEconomics)",
			handler: (_args, ctx) => {
				this.emitCockpitReply(pi, ctx, "poda-economics", this.renderEconomicsShadowReport());
			},
		});

		pi.registerCommand?.("poda-details", {
			description: "Expand full technical telemetry, data class, tool surface distinction, and rationale for last turn",
			handler: (_args, ctx) => {
				const turn = this.getLatestTurn();
				const snap = this.getStatusSnapshot();
				const surface = classifyObservedToolSurface({
					declaredTools: snap.declaredTools ?? [],
					exposedArgsToolsFlag: (snap.exposedTools ?? []).join(",") || null,
					observedToolNames: snap.observedTools ?? [],
				});
				const content = turn
					? `${this.renderTurnResult(turn, true)}\n  toolSurfaceNote: ${surface.note}\n  historicalCorpusLoaded=${snap.historicalCorpusLoadedEntries ?? "unknown"} matchedStratumSamples=${snap.historicalCorpusEligibleOutcomeSamples ?? "unknown"}\n  lastFailureReason: ${this.lastFailureReason ?? "none"}`
					: `[PODA Details] No turns recorded yet. controllerAvailable=${Boolean(this.getController())}, lastFailure=${this.lastFailureReason ?? "none"}`;
				this.emitCockpitReply(pi, ctx, "poda-details", content);
			},
		});

		pi.registerCommand?.("poda-history", {
			description: "Show persisted PODA turns for this authorized conversation",
			handler: (_args, ctx) => {
				const ctrl = this.getController();
				if (!ctrl) {
					this.emitCockpitReply(pi, ctx, "poda-history", "PODA controller unavailable.", "error");
					return;
				}
				const recs = ctrl.getConversationHistory().records;
				const lines = recs.length === 0
					? ["[PODA History] Empty conversation."]
					: [
							`[PODA History | conv=${ctrl.getOperationalState().conversationId} | turns=${recs.length}]`,
							...recs.slice(-8).map((r) => `  #${r.turnNumber} [${r.dataClass}] ${r.route.recommendedRoute} (${r.route.sessionContinuityOutcome ?? "n/a"}): ${r.responseSummary.slice(0, 90)}`),
						];
				this.emitCockpitReply(pi, ctx, "poda-history", lines.join("\n"));
			},
		});

		pi.registerCommand?.("poda-resume", {
			description: "Recover authorized PODA conversation state from persistent store (after restart)",
			handler: (args, ctx) => {
				const targetConv = args.trim() || undefined;
				if (this.config.onResumeConversation) {
					const reloaded = this.config.onResumeConversation(targetConv);
					if (!reloaded) {
						this.emitCockpitReply(pi, ctx, "poda-resume", `Failed to recover conversation "${targetConv ?? "current"}".`, "error");
						return;
					}
					this.activeController = reloaded;
					this.lastTurn = null;
					this.cancelled = false;
					this.lastFailureReason = null;
					const op = reloaded.getOperationalState();
					this.turnCounter = op.turnCount;
					this.updateUi(ctx);
					this.emitCockpitReply(
						pi,
						ctx,
						"poda-resume",
						`Recovered authorized conversation "${op.conversationId}" (turns=${op.turnCount}, activeSession=${op.activeSessionId ?? "none"}, stickyDataClass=${op.stickyDataClass}).`,
					);
					return;
				}
				const ctrl = this.getController();
				if (!ctrl) {
					this.emitCockpitReply(pi, ctx, "poda-resume", "No controller or resume handler configured.", "error");
					return;
				}
				this.resetCancel();
				this.updateUi(ctx);
				const op = ctrl.getOperationalState();
				this.emitCockpitReply(
					pi,
					ctx,
					"poda-resume",
					`Resumed active conversation "${op.conversationId}" (turns=${op.turnCount}, activeSession=${op.activeSessionId ?? "none"}).`,
				);
			},
		});

		pi.registerCommand?.("poda-audit", {
			description: "Show bounded P05.1 historical S0 audit, P05.2-R recovered corpus inventory, tool-surface distinction, billing note, and P06 baseline reference",
			handler: (_args, ctx) => {
				const histAudit = auditHistoricalStockS0Mismatch();
				const recovered = buildRecoveredP01ToP05Corpus();
				const content = [
					"[PODA Bounded Audits & P06 Reference]",
					`  1) Historical S0 Gap (pre-recovery snapshot): loaded=${histAudit.totalLoadedRecords} (T01..T02b only), stock_s0_in_loaded=${histAudit.stockS0CountInLoadedCorpus}. ${histAudit.summary}`,
					`  2) Recovered P01-P05 Corpus (P05.2-R): total=${recovered.inventory.recoveredUniqueCount} unique entries, causalClean=${recovered.countsByBucket.observed_clean + recovered.countsByBucket.corrected_observed}, compromisedExcluded=${recovered.countsByBucket.compromised_excluded_from_causal}, incompleteOrUnknown=${recovered.countsByBucket.incomplete_or_unknown}, asyncSettledLater=$${recovered.inventory.billingLedgerSummary.totalSettledCreditsLaterUsd ?? 0} (${recovered.inventory.billingLedgerSummary.ambiguousAttributionCount} ambiguous).`,
					"  3) Tool Surface: distinguish declared (config) vs exposed (--tools CLI arg) vs invoked (observed tool_execution_start; P05.1 Turn 3 added 3 tools with 0 observed calls to them).",
					"  4) Billing Invariance: unchanged /v1/billing/credits values denote no observable delta under that plan/endpoint, NOT universal free service proof.",
					`  5) P06 Baseline Reference (${P06_OPERATOR_BASELINE_REFERENCE.epistemicKind}): ${P06_OPERATOR_BASELINE_REFERENCE.orchestratorModel} (${P06_OPERATOR_BASELINE_REFERENCE.workflow}), ${P06_OPERATOR_BASELINE_REFERENCE.monthlyPlanNote}, ${P06_OPERATOR_BASELINE_REFERENCE.weeklyQuotaDurationNote}.`,
				].join("\n");
				this.emitCockpitReply(pi, ctx, "poda-audit", content);
			},
		});

		pi.registerCommand?.("poda-help", {
			description: "List interactive PODA cockpit commands",
			handler: (_args, ctx) => {
				this.emitCockpitReply(
					pi,
					ctx,
					"poda-help",
					[
						"PODA Pi Cockpit Commands (0 cockpit inferences):",
						"  <natural language>  Send instruction through PodaController",
						"  /poda-status        Active harness, provider, model, session, tokens",
						"  /poda-backpack      Delivered & rejected backpack capabilities",
						"  /poda-budget        Accumulated consumption & ceiling",
						"  /poda-economics     Shadow continuity economics (89.59% warm vs 0% hot switch)",
						"  /poda-details       Expand last turn rationale, violations, and telemetry",
						"  /poda-history       Recent turns in authorized persistent store",
						"  /poda-resume [id]   Recover authorized conversation after restart",
						"  /poda-cancel        Abort active turn | /poda-ack-cancel to clear",
						"  /poda-audit         Historical S0 audit, tool surface & P06 baseline ref",
					].join("\n"),
				);
			},
		});
	}
}

export function getVerifiedCockpitHarnessMatrix() {
	return { ...HARNESS_RESUME_CAPABILITIES };
}

/**
 * Single exploratory continuity observations from P05.1 (`p051-live-02`, Pi 1.10.0 + CommandCode).
 * Preserved as empirical telemetry ONLY — MUST NOT be generalized into universal pricing/cache rules.
 */
export const P051_CONTINUITY_EVIDENCE = Object.freeze({
	sourceRunId: "p051-live-02",
	sourceCommit: "64e61ca4f250a2a88ceb7c324cdcccb72daf6d90",
	epistemicStatus: "single_exploratory_d0_pilot_not_universal_rule" as const,
	compatibleResumeTurn2FirstStepCacheRatio: 0.8959,
	compatibleResumeTurn2OverallCacheRatio: 0.9246,
	compatibleResumeTurn2NewTokens: 1916,
	hotBackpackSwitchTurn3FirstStepCacheRatio: 0,
	hotBackpackSwitchTurn3OverallCacheRatio: 0.6402,
	hotBackpackSwitchTurn3NewTokens: 6635,
	distinctionNote:
		"Conversational continuity persisted across both turns (same Pi nativeSessionId ad57caa1-52ef-4044-bda4-c0060af4c260), while economic prefix cache continuity stayed warm only on compatible resume (89.59%) and reset to 0.00% on Turn 3 hot tool/system-prompt switch.",
});

/**
 * Observational operator baseline documented strictly as future P06 reference.
 * NOT a controlled benchmark and NEVER mixed into P05 predictors.
 */
export const P06_OPERATOR_BASELINE_REFERENCE = Object.freeze({
	milestoneTarget: "P06",
	epistemicKind: "observational_only_not_controlled_benchmark" as const,
	orchestratorModel: "Claude Opus 5.5 High",
	workflow: "Traditional IDU-PI orchestrator with real delegation, persistent native sessions, and coordinated Engram memory",
	monthlyPlanNote: "~20,000 CLP / month subscription reported by operator",
	weeklyQuotaDurationNote: "Weekly quota typically exhausted in ~4 days of habitual operator workload",
	autoExecuteForbidden: true,
});

export interface HistoricalStockS0AuditResult {
	totalLoadedRecords: number;
	loadedSourceRange: string;
	stockS0CountInLoadedCorpus: number;
	unlabeledModalitySmallEditCount: number;
	p043a4DefinedStockS0ArmsCount: number;
	p043a4StockS0TaskClass: "multi_module";
	distinctCauses: readonly string[];
	summary: string;
}

/**
 * Bounded audit explaining why P05.1 Turn 1-3 reported 0 historical `stock_s0` samples
 * even though P04.3-A.4 contained `stock_s0` units.
 */
export function auditHistoricalStockS0Mismatch(
	loadedExperiences?: readonly ExperienceRecord[],
): HistoricalStockS0AuditResult {
	const corpus = loadedExperiences ?? buildHistoricalExperimentalRecords();
	const stockS0InLoaded = corpus.filter(
		(e) => (e.configuration.modality ?? "").toLowerCase() === "stock_s0",
	).length;
	const unlabeledSmallEdit = corpus.filter(
		(e) => !e.configuration.modality && e.task.taskClass === "small_edit",
	).length;
	const p043a4StockS0Arms = P043A4_FROZEN_MATRIX.filter((u) => u.armRole === "stock_s0").length;
	return {
		totalLoadedRecords: corpus.length,
		loadedSourceRange: "T01 (6), T02 (3), T02b (1) via buildHistoricalExperimentalRecords() + current RunId p01-canary-real.jsonl",
		stockS0CountInLoadedCorpus: stockS0InLoaded,
		unlabeledModalitySmallEditCount: unlabeledSmallEdit,
		p043a4DefinedStockS0ArmsCount: p043a4StockS0Arms,
		p043a4StockS0TaskClass: "multi_module",
		distinctCauses: [
			"historical_corpus_not_loaded: PodaController default shadowLearning loads buildHistoricalExperimentalRecords() (T01..T02b only) + current RunId JSONL, omitting saved P04.3-A.4 unit records.",
			"stratum_mismatch: P04.3-A.4 stock_s0 units used taskClass='multi_module' (B1-S0, B2-S0, B3-S0) whereas P05.1 Turn 1-2 used taskClass='small_edit' (and Turn 3 multi_module started in an isolated RunId stateDir).",
			"intentional_no_pooling_guard: supervised-learning.ts refuses pooling unlabeled T01 small_edit runs (modality=unknown) or pods_resolve runs into stock_s0 so sample size is never inflated artificially.",
		],
		summary:
			"0 compatible stock_s0 samples reflected isolated P04.3-A.4 storage, taskClass/modality strata separation, and anti-pooling guards — NOT absence of P04.3-A.4 experiments.",
	};
}

export interface ToolSurfaceDistinctionReport {
	declaredCount: number;
	declaredTools: readonly string[];
	exposedViaFlag: string | null;
	observedInvokedTools: readonly string[];
	declaredButNotObservedTools: readonly string[];
	note: string;
}

/** Strictly separates declared config tools vs CLI-exposed `--tools` surface vs actually invoked tools. */
export function classifyObservedToolSurface(params: {
	declaredTools: readonly string[];
	exposedArgsToolsFlag: string | null;
	observedToolNames: readonly string[];
}): ToolSurfaceDistinctionReport {
	const obsSet = new Set(params.observedToolNames.map((t) => t.toLowerCase()));
	const uninvoked = params.declaredTools.filter((t) => !obsSet.has(t.toLowerCase()));
	return {
		declaredCount: params.declaredTools.length,
		declaredTools: [...params.declaredTools],
		exposedViaFlag: params.exposedArgsToolsFlag,
		observedInvokedTools: [...params.observedToolNames],
		declaredButNotObservedTools: uninvoked,
		note:
			uninvoked.length > 0
				? `Declared/exposed [${params.declaredTools.join(",")}] while stream only observed [${params.observedToolNames.join(",") || "none"}]; unused tools [${uninvoked.join(",")}] cannot be claimed utilized (e.g. P05.1 Turn 3 added grep,find,ls with 0 observed calls to them).`
				: "All declared tools were observed in execution stream.",
	};
}

export function describeBillingVariationObservation(params: {
	billingKind: BillingKind | null;
	observedMeteredUsd: number | null;
	deltaCredits?: number | null;
	deltaQuota5hPp?: number | null;
	deltaQuotaWeeklyPp?: number | null;
}): {
	classification: "no_observable_variation" | "positive_spend_or_delta" | "unknown";
	provesUniversalFree: false;
	note: string;
} {
	if (
		params.observedMeteredUsd === 0 &&
		(params.deltaCredits === undefined || params.deltaCredits === 0 || params.deltaCredits === null) &&
		(params.deltaQuota5hPp === undefined || params.deltaQuota5hPp === 0 || params.deltaQuota5hPp === null)
	) {
		return {
			classification: "no_observable_variation",
			provesUniversalFree: false,
			note: "Billing/quota endpoints reported no observable variation (billingKind=" + (params.billingKind ?? "unknown") + "); this reflects lack of observable delta under that plan/endpoint timing, NEVER proof of universal zero cost.",
		};
	}
	if ((params.observedMeteredUsd ?? 0) > 0 || (params.deltaCredits ?? 0) > 0 || (params.deltaQuota5hPp ?? 0) > 0) {
		return {
			classification: "positive_spend_or_delta",
			provesUniversalFree: false,
			note: "Positive spend or quota consumption observed.",
		};
	}
	return {
		classification: "unknown",
		provesUniversalFree: false,
		note: "Billing/quota telemetry unavailable (unknown !== 0).",
	};
}
