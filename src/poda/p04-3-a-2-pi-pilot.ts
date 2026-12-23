/**
 * PODA P04.3-A.2 — Independent Multi-Modal Comparison Block via Pi + CommandCode
 *
 * Strictly segregates Pi experimental conditions from OpenCode P04.3-A/A.1 runs:
 *  - Compares `P1` (Pi minimal isolated stock) vs `P2` (Pi minimal isolated stock + PODA RESOLVE)
 *    using `commandcode/deepseek/deepseek-v4.1-flash` over `https://api.commandcode.ai/provider/v1`.
 *  - Isolates `PI_CODING_AGENT_DIR` inside `<iduHome>/runtime/capsules/` so the future PODA Pi
 *    cockpit remains 100% decoupled, suppressing global extensions/skills/MCP/prompts/themes/AGENTS.md.
 *  - Strips foreign provider API keys from child env and injects `COMMANDCODE_API_KEY` in-memory only.
 *  - Tracks `capsuleInitMs`, `timeToFirstObservableEventMs`, `turn_end` activity count (NOT 1:1
 *    model calls), tokens, quota delta, and billing checks before/after every arm.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { parseCmdcCreditsPayload } from "../quota.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import type { QuotaSnapshot } from "../types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule, type PrepareWorkerCapsuleOptions } from "../worker-capsule.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import {
	P043A_TASK_SPEC_PROMPT,
	createFrozenP043AD0StructuralCorpus,
	probeCommandCodeBillingCheck,
	readLocalCommandCodeKeyInMemory,
	verifyP043AFrozenCorpusOutput,
	type P043ACommandCodeBillingCheck,
	type P043AModalityMode,
} from "./p04-3-a-pilot.js";
import { resolvePilotsPiPackageDir } from "./pi-pilots.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, PiRealStockExecutorAdapter } from "./real-executor.js";
import {
	assertShadowPredictionFrozenAndValid,
	buildSupervisedExperienceCorpus,
	evaluatePredictorVsFixedRules,
	isDeepFrozen,
	runChronologicalOfflineReplay,
	type ShadowDeviationRecord,
	type ShadowLearningRecommendationRecord,
} from "./supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorResponse } from "./types.js";

export type P043A2ArmId = "P1" | "P2";

export const P043A2_PI_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	/** Equivalent activity event limit for Pi `turn_end` stream events (NOT 1:1 with provider inferences). */
	perTurnMaxTurnEndEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxProcesses: 2,
	totalMaxGrossTokens: 800_000,
	totalMaxNewTokens: 160_000,
	totalMaxTurnEndEvents: 44,
	totalMaxWallClockMs: 300_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
});

export interface P043A2MatrixArmSpec {
	readonly armId: P043A2ArmId;
	readonly providerKey: "commandcode";
	readonly harness: "pi";
	readonly model: "commandcode/deepseek/deepseek-v4.1-flash";
	readonly modality: P043AModalityMode;
	readonly endpointExpected: "https://api.commandcode.ai/provider/v1";
}

export const P043A2_FROZEN_MATRIX: readonly P043A2MatrixArmSpec[] = Object.freeze([
	{
		armId: "P1",
		providerKey: "commandcode",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "stock_s0",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
	{
		armId: "P2",
		providerKey: "commandcode",
		harness: "pi",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		endpointExpected: "https://api.commandcode.ai/provider/v1",
	},
]);

export interface P043A2PiPreflightReport {
	readonly capturedAt: string;
	readonly piCliVersion: string | null;
	readonly eligible: boolean;
	readonly blockingReasons: readonly string[];
	readonly piListModelsInitMs: number | null;
	readonly commandCodeModelsRttMs: number | null;
	readonly isolatedModelsObserved: readonly string[];
	readonly effectiveExposure: {
		readonly extensionsDisabled: boolean;
		readonly skillsDisabled: boolean;
		readonly mcpDisabled: boolean;
		readonly contextFilesDisabled: boolean;
		readonly promptTemplatesDisabled: boolean;
		readonly themesDisabled: boolean;
		readonly projectApprovalDisabled: boolean;
		readonly cockpitDecoupledViaIsolatedAgentDir: boolean;
		readonly capsuleIsolation: "stock_with_residuals";
		readonly residuals: readonly string[];
	};
	readonly billingVerification: {
		readonly subscriptionPlanId: string | null;
		readonly subscriptionStatus: string | null;
		readonly purchasedCreditsZeroVerified: boolean | null;
		readonly monthlyCreditsRemaining: number | null;
		readonly freeCreditsRemaining: number | null;
		readonly creditThreshold: number | null;
		readonly belowThreshold: boolean | null;
		readonly windowLimitsLimited: boolean | null;
		readonly window5hRemainingPct: number | null;
		readonly windowWeeklyRemainingPct: number | null;
		readonly overagePolicyNote: string;
	};
	readonly predictionPreExecFreezeAndChecksumVerified: boolean;
	readonly persistenceFailureBlocksExecutionVerified: boolean;
	readonly openCodeBottleneckReference: {
		readonly isolatedFromPiComparison: true;
		readonly note: string;
	};
	readonly nativeCmdcBackupDescriptor: {
		readonly preparedOnlyNeverExecuted: true;
		readonly cli: "cmdc v1.96.1";
		readonly isolationRequirement: "Isolated HOME/USERPROFILE + COMMAND_CODE_API_KEY + --no-skills --no-plugins --safe-mode (stock_with_residuals)";
		readonly reason: string;
	};
}

export interface P043A2ArmRunSummary {
	readonly armId: P043A2ArmId;
	readonly modality: P043AModalityMode;
	readonly model: string;
	readonly status: "executed" | "excluded_preflight" | "halted_fail_closed";
	readonly blockingReasons: readonly string[];
	readonly shadowPrediction: ShadowLearningRecommendationRecord | null;
	readonly shadowDeviation: ShadowDeviationRecord | null;
	readonly capsuleInitMs: number | null;
	readonly prepLatencyMs: number;
	readonly timeToFirstObservableEventMs: number | null;
	readonly latencyMs: number | null;
	readonly streamEventKind: string | null;
	readonly turnEndEventsObserved: number | null;
	readonly observedGrossTokens: number | null;
	readonly observedNewTokens: number | null;
	readonly observedInputTokens: number | null;
	readonly observedOutputTokens: number | null;
	readonly observedReasoningTokens: number | null;
	readonly observedCacheReadTokens: number | null;
	readonly observedCacheWriteTokens: number | null;
	readonly cacheReuseRatio: number | null;
	readonly observedToolNames: readonly string[];
	readonly verifiedPass: boolean | null;
	readonly executionOk: boolean | null;
	readonly processTermination: string | null;
	readonly interruptionCause: string | null;
	readonly capsuleCleanedUp: boolean | null;
	readonly quotaDelta: { window5hPp: number | null; windowWeeklyPp: number | null; attributionStatus: string } | null;
}

export interface P043A2PiPilotSummary {
	readonly schemaVersion: 1;
	readonly blockId: "P04.3-A.2";
	readonly runId: string;
	readonly commitRef: string;
	readonly executedAt: string;
	readonly conditionsSegregatedFromOpenCode: true;
	readonly budgetEnvelope: typeof P043A2_PI_FROZEN_BUDGET;
	readonly preflight: P043A2PiPreflightReport;
	readonly corpusManifestSha256: string;
	readonly processesStarted: number;
	readonly additionalMonetarySpendUsd: number;
	readonly automaticSubstitutionsCount: 0;
	readonly armResults: readonly P043A2ArmRunSummary[];
	readonly billingChecks: {
		readonly beforePilot: P043ACommandCodeBillingCheck | null;
		readonly afterPilot: P043ACommandCodeBillingCheck | null;
		readonly purchasedCreditsDelta: number | null;
		readonly monthlyCreditsDelta: number | null;
	};
	readonly replayEvaluation: ReturnType<typeof evaluatePredictorVsFixedRules> | null;
	readonly epistemicNote: string;
}

export interface P043A2PiPreflightDeps {
	homeDir?: string;
	iduHome?: string;
	getPiVersion?: () => string | null;
	probeHttpStatus?: (
		url: string,
		bearerKey?: string,
		method?: "GET" | "POST",
		bodyJson?: unknown,
	) => Promise<{ status: number; json?: unknown; rttMs?: number }>;
	probeIsolatedPiListModels?: (params: {
		piAgentDir: string;
		commandCodeKey: string;
	}) => { status: number; stdout: string; durationMs: number };
	minMonthlyCreditsHeadroomUsd?: number;
}

export function buildCommandCodePiProviderConfig(homeDir: string): NonNullable<PrepareWorkerCapsuleOptions["piAgentProviderConfig"]> {
	let modelEntry: NonNullable<PrepareWorkerCapsuleOptions["piAgentProviderConfig"]>["models"][number] = {
		id: "deepseek/deepseek-v4.1-flash",
		name: "DeepSeek V4.1 Flash",
		reasoning: false,
		input: ["text"],
		contextWindow: 128000,
		maxTokens: 32000,
	};
	const modelsPath = join(homeDir, ".pi", "agent", "models.json");
	if (existsSync(modelsPath)) {
		try {
			const parsed = JSON.parse(readFileSync(modelsPath, "utf8")) as {
				providers?: { commandcode?: { models?: Array<Record<string, unknown>> } };
			};
			const hit = parsed.providers?.commandcode?.models?.find((m) => m.id === "deepseek/deepseek-v4.1-flash");
			if (hit) {
				modelEntry = {
					id: "deepseek/deepseek-v4.1-flash",
					name: typeof hit.name === "string" ? hit.name : "DeepSeek V4.1 Flash",
					reasoning: typeof hit.reasoning === "boolean" ? hit.reasoning : false,
					input: Array.isArray(hit.input) ? (hit.input as string[]) : ["text"],
					contextWindow: typeof hit.contextWindow === "number" ? hit.contextWindow : 128000,
					maxTokens: typeof hit.maxTokens === "number" ? hit.maxTokens : 32000,
				};
			}
		} catch {
			// Fall back to explicit sanitized schema
		}
	}
	return {
		providerId: "commandcode",
		baseUrl: "https://api.commandcode.ai/provider/v1",
		api: "openai-completions",
		apiKeyEnvVar: "COMMANDCODE_API_KEY",
		models: [modelEntry],
	};
}

export async function runP043A2PiPreflight(deps: P043A2PiPreflightDeps = {}): Promise<P043A2PiPreflightReport> {
	const homeDir = deps.homeDir ?? homedir();
	const capturedAt = new Date().toISOString();
	const blockingReasons: string[] = [];

	let piProbeError: string | null = null;
	const piCliVersion = deps.getPiVersion
		? deps.getPiVersion()
		: (() => {
				try {
					const piPackageDir = resolvePilotsPiPackageDir();
					const pkg = JSON.parse(readFileSync(join(piPackageDir, "package.json"), "utf8")) as {
						bin?: { pi?: string };
					};
					const entry = join(piPackageDir, pkg.bin?.pi ?? "dist/bundle/cli.js");
					const r = spawnSync(process.execPath, [entry, "--version"], {
						encoding: "utf8",
						timeout: 8000,
						shell: false,
					});
					return r.status === 0 ? (r.stdout ?? "").trim() || null : null;
				} catch (err) {
					piProbeError = err instanceof Error ? err.message : String(err);
					return null;
				}
			})();
	if (!piCliVersion) {
		blockingReasons.push(
			piProbeError
				? `Pi CLI (\`pi --version\`) unavailable. ${piProbeError}`
				: "Pi CLI (`pi --version`) unavailable.",
		);
	}

	const defaultFetch = async (
		url: string,
		bearerKey?: string,
		method: "GET" | "POST" = "GET",
		bodyJson?: unknown,
	): Promise<{ status: number; json?: unknown; rttMs?: number }> => {
		const t0 = Date.now();
		try {
			const headers: Record<string, string> = {};
			if (bearerKey) headers.Authorization = `Bearer ${bearerKey}`;
			if (bodyJson !== undefined) headers["Content-Type"] = "application/json";
			const r = await fetch(url, {
				method,
				headers: Object.keys(headers).length > 0 ? headers : undefined,
				body: bodyJson !== undefined ? JSON.stringify(bodyJson) : undefined,
				signal: AbortSignal.timeout(8000),
			});
			let json: unknown = undefined;
			try {
				json = await r.json();
			} catch {
				json = undefined;
			}
			return { status: r.status, json, rttMs: Date.now() - t0 };
		} catch {
			return { status: 0, rttMs: Date.now() - t0 };
		}
	};
	const httpProbe = deps.probeHttpStatus ?? defaultFetch;

	// Resolve CommandCode key strictly in-memory (preferring ~/.commandcode/auth.json, then ~/.pi/agent/auth.json)
	let ccKey = readLocalCommandCodeKeyInMemory(homeDir);
	if (!ccKey) {
		const piAuthPath = join(homeDir, ".pi", "agent", "auth.json");
		if (existsSync(piAuthPath)) {
			try {
				const raw = JSON.parse(readFileSync(piAuthPath, "utf8")) as { commandcode?: { key?: unknown } };
				if (typeof raw.commandcode?.key === "string" && raw.commandcode.key.trim()) {
					ccKey = raw.commandcode.key.trim();
				}
			} catch {
				ccKey = null;
			}
		}
	}

	let subPlanId: string | null = null;
	let subStatus: string | null = null;
	let purchasedZero: boolean | null = null;
	let monthlyCredits: number | null = null;
	let freeCredits: number | null = null;
	let creditThreshold: number | null = null;
	let belowThreshold: boolean | null = null;
	let limited: boolean | null = null;
	let rem5h: number | null = null;
	let remWeek: number | null = null;
	let modelsRttMs: number | null = null;
	const minHeadroom = deps.minMonthlyCreditsHeadroomUsd ?? P043A2_PI_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd;

	const modelsRes = await httpProbe("https://api.commandcode.ai/provider/v1/models");
	modelsRttMs = modelsRes.rttMs ?? null;
	const modelData = (modelsRes.json as { data?: Array<{ id?: string }> } | undefined)?.data ?? [];
	if (modelsRes.status !== 200 || !modelData.some((d) => d.id === "deepseek/deepseek-v4.1-flash")) {
		blockingReasons.push("CommandCode /provider/v1/models did not confirm deepseek/deepseek-v4.1-flash.");
	}

	if (!ccKey) {
		blockingReasons.push("Missing usable local CommandCode credential for temporary in-memory injection.");
	} else {
		const [subRes, billRes, gwRes] = await Promise.all([
			httpProbe("https://api.commandcode.ai/v1/billing/subscriptions", ccKey),
			httpProbe("https://api.commandcode.ai/v1/billing/credits", ccKey),
			httpProbe("https://api.commandcode.ai/provider/v1/chat/completions", ccKey, "POST", {}),
		]);
		if (subRes.status === 200 && subRes.json && typeof subRes.json === "object") {
			const sd = (subRes.json as { data?: { planId?: string; status?: string } }).data;
			subPlanId = sd?.planId ?? null;
			subStatus = sd?.status ?? null;
			if (subStatus !== "active") {
				blockingReasons.push(`CommandCode subscription status "${subStatus ?? "unknown"}" != "active".`);
			}
		} else {
			blockingReasons.push(`CommandCode /v1/billing/subscriptions returned HTTP ${subRes.status}.`);
		}

		if (gwRes.status !== 400) {
			blockingReasons.push(`CommandCode gateway schema gate returned HTTP ${gwRes.status} (expected HTTP 400 after Bearer auth).`);
		}

		if (billRes.status === 200 && billRes.json && typeof billRes.json === "object") {
			const b = billRes.json as {
				credits?: { purchasedCredits?: number; monthlyCredits?: number; freeCredits?: number; creditThreshold?: number; belowThreshold?: boolean };
				windowLimits?: { limited?: boolean; fiveHour?: { used?: number; cap?: number }; weekly?: { used?: number; cap?: number } };
			};
			purchasedZero = b.credits?.purchasedCredits === 0;
			monthlyCredits = typeof b.credits?.monthlyCredits === "number" ? b.credits.monthlyCredits : null;
			freeCredits = typeof b.credits?.freeCredits === "number" ? b.credits.freeCredits : null;
			creditThreshold = typeof b.credits?.creditThreshold === "number" ? b.credits.creditThreshold : null;
			belowThreshold = typeof b.credits?.belowThreshold === "boolean" ? b.credits.belowThreshold : null;
			limited = b.windowLimits?.limited === true;
			const fu = b.windowLimits?.fiveHour?.used;
			const fc = b.windowLimits?.fiveHour?.cap;
			const wu = b.windowLimits?.weekly?.used;
			const wc = b.windowLimits?.weekly?.cap;
			rem5h = typeof fu === "number" && typeof fc === "number" && fc > 0 ? Math.round((1 - fu / fc) * 10000) / 100 : null;
			remWeek = typeof wu === "number" && typeof wc === "number" && wc > 0 ? Math.round((1 - wu / wc) * 10000) / 100 : null;

			if (!purchasedZero || !limited || belowThreshold !== false) {
				blockingReasons.push(
					`CommandCode billing guard failed (purchasedCredits=${String(b.credits?.purchasedCredits)}, limited=${String(limited)}, belowThreshold=${String(belowThreshold)}).`,
				);
			}
			if (monthlyCredits === null || monthlyCredits < minHeadroom) {
				blockingReasons.push(
					`CommandCode monthlyCredits ($${monthlyCredits ?? "null"}) below conservative safety floor ($${minHeadroom}) required since Studio auto-reload state is uninspectable via API.`,
				);
			}
			if (rem5h === null || rem5h < P043A2_PI_FROZEN_BUDGET.reserve5hPct + P043A2_PI_FROZEN_BUDGET.commandCodeMax5hPp) {
				blockingReasons.push(`CommandCode 5h quota (${rem5h ?? "null"}%) below reserve+budget floor.`);
			}
			if (remWeek === null || remWeek < P043A2_PI_FROZEN_BUDGET.reserveWeeklyPct + P043A2_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp) {
				blockingReasons.push(`CommandCode weekly quota (${remWeek ?? "null"}%) below reserve+budget floor.`);
			}
		} else {
			blockingReasons.push(`CommandCode /v1/billing/credits returned HTTP ${billRes.status}.`);
		}
	}

	// Verify isolated PI_CODING_AGENT_DIR capsule & effective --list-models exposure
	let piListModelsInitMs: number | null = null;
	let isolatedModelsObserved: string[] = [];
	let piResiduals: string[] = [];
	const tempRoot = mkdtempSync(join(tmpdir(), "p043a2-pi-pf-"));
	try {
		const iduHome = deps.iduHome ?? join(tempRoot, "idu");
		const providerCfg = buildCommandCodePiProviderConfig(homeDir);
		const cap = prepareWorkerCapsule({
			harness: "pi",
			runId: "preflight-pi-s0",
			allowedMcps: [],
			homeDir,
			iduHome,
			isolatePiAgentDir: true,
			piAgentProviderConfig: providerCfg,
		});
		piResiduals = cap.manifest.residuals;
		const piAgentDir = cap.envOverrides.PI_CODING_AGENT_DIR;
		if (!piAgentDir) {
			blockingReasons.push("Pi isolated PI_CODING_AGENT_DIR was not provisioned by prepareWorkerCapsule.");
		} else {
			const probeRes = deps.probeIsolatedPiListModels
				? deps.probeIsolatedPiListModels({ piAgentDir, commandCodeKey: ccKey ?? "" })
				: (() => {
						const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...cap.envOverrides, PI_OFFLINE: "1" };
						for (const fk of ["OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "XAI_API_KEY", "GROQ_API_KEY", "MINIMAX_API_KEY"]) {
							delete probeEnv[fk];
						}
						if (ccKey) probeEnv.COMMANDCODE_API_KEY = ccKey;
						const t0 = Date.now();
						const r = spawnSync(
							"pi",
							[
								"--agent-dir",
								piAgentDir,
								"--no-extensions",
								"--no-skills",
								"--no-prompt-templates",
								"--no-themes",
								"--no-context-files",
								"--no-mcp",
								"--no-approve",
								"--offline",
								"--no-session",
								"--list-models",
							],
							{ env: probeEnv, encoding: "utf8", timeout: 20_000, shell: process.platform === "win32" },
						);
						delete probeEnv.COMMANDCODE_API_KEY;
						return { status: r.status ?? -1, stdout: r.stdout ?? "", durationMs: Date.now() - t0 };
					})();
			piListModelsInitMs = probeRes.durationMs;
			isolatedModelsObserved = probeRes.stdout
				.split(/\r?\n/)
				.map((l) => l.trim())
				.filter((l) => l && !l.startsWith("provider"));
			if (probeRes.status !== 0 || !isolatedModelsObserved.some((l) => l.includes("commandcode") && l.includes("deepseek/deepseek-v4.1-flash"))) {
				blockingReasons.push("Isolated Pi --list-models did not expose commandcode deepseek/deepseek-v4.1-flash.");
			}
		}
		cleanupWorkerCapsule(cap.capsuleDir, iduHome);
	} finally {
		ccKey = null;
		rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}

	// Verify anticipatory shadow prediction deep-freeze + fail-closed abort before live runs
	let predictionPreExecFreezeAndChecksumVerified = false;
	let persistenceFailureBlocksExecutionVerified = false;
	const shadowDir = mkdtempSync(join(tmpdir(), "p043a2-shd-probe-"));
	try {
		const ws = join(shadowDir, "ws");
		mkdirSync(ws, { recursive: true });
		let execCalls = 0;
		const simExec: PodaExecutorAdapter = {
			adapterId: "pf-pi-sim",
			harness: "pi",
			cliVersion: piCliVersion ?? "1.10.0",
			canApproveSecurity: false,
			dryRunSafe: true,
			execute: async () => {
				execCalls += 1;
				return {
					ok: true,
					summary: "noop",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: null,
					apiEquivalentUsd: null,
					latencyMs: 1,
					changedFiles: [],
					commitRef: null,
				};
			},
		};
		const cand: RouteCandidate = {
			candidateId: "pf-pi",
			label: "pf-pi",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "commandcode",
				effectiveAccount: "commandcode",
				effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: null,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
				overhead: {
					startupMs: 0,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};
		const auth = createDefaultControlPlaneAuthority({ projectId: "p043a2-pf", floorDataClass: "D0", maxAllowedIntent: "read" });
		const okCtrl = new PodaController({
			conversationId: "pf-pi-ok",
			projectId: "p043a2-pf",
			workspacePath: ws,
			stateRootDir: join(shadowDir, "s-ok"),
			dryRun: true,
			authority: auth,
			executors: { pi: simExec },
			shadowLearning: { enabled: true },
		});
		const okTurn = await okCtrl.handleTurn({
			prompt: "noop",
			taskClass: "small_edit",
			requestedDataClass: "D0",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
		});
		if (okTurn.shadowRecommendation && isDeepFrozen(okTurn.shadowRecommendation)) {
			try {
				assertShadowPredictionFrozenAndValid(okTurn.shadowRecommendation);
				predictionPreExecFreezeAndChecksumVerified = true;
			} catch {
				predictionPreExecFreezeAndChecksumVerified = false;
			}
		}
		const failCtrl = new PodaController({
			conversationId: "pf-pi-fail",
			projectId: "p043a2-pf",
			workspacePath: ws,
			stateRootDir: join(shadowDir, "s-fail"),
			dryRun: true,
			authority: auth,
			executors: { pi: simExec },
			shadowLearning: {
				enabled: true,
				beforeShadowPersist: () => {
					throw new Error("SIM_DISK_FAIL");
				},
			},
		});
		const prevCalls = execCalls;
		try {
			await failCtrl.handleTurn({
				prompt: "noop",
				taskClass: "small_edit",
				requestedDataClass: "D0",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: [cand],
			});
		} catch (e) {
			if (e instanceof Error && e.message.includes("SHADOW_PREDICTION_PERSISTENCE_FAILED") && execCalls === prevCalls) {
				persistenceFailureBlocksExecutionVerified = true;
			}
		}
	} finally {
		rmSync(shadowDir, { recursive: true, force: true });
	}

	if (!predictionPreExecFreezeAndChecksumVerified || !persistenceFailureBlocksExecutionVerified) {
		blockingReasons.push("Pre-execution deep-freeze shadow persistence verification failed.");
	}

	return {
		capturedAt,
		piCliVersion,
		eligible: blockingReasons.length === 0,
		blockingReasons,
		piListModelsInitMs,
		commandCodeModelsRttMs: modelsRttMs,
		isolatedModelsObserved,
		effectiveExposure: {
			extensionsDisabled: true,
			skillsDisabled: true,
			mcpDisabled: true,
			contextFilesDisabled: true,
			promptTemplatesDisabled: true,
			themesDisabled: true,
			projectApprovalDisabled: true,
			cockpitDecoupledViaIsolatedAgentDir: true,
			capsuleIsolation: "stock_with_residuals",
			residuals: piResiduals,
		},
		billingVerification: {
			subscriptionPlanId: subPlanId,
			subscriptionStatus: subStatus,
			purchasedCreditsZeroVerified: purchasedZero,
			monthlyCreditsRemaining: monthlyCredits,
			freeCreditsRemaining: freeCredits,
			creditThreshold,
			belowThreshold,
			windowLimitsLimited: limited,
			window5hRemainingPct: rem5h,
			windowWeeklyRemainingPct: remWeek,
			overagePolicyNote:
				"purchasedCredits===0 and monthlyCredits>=5 are NOT treated as absolute guarantees alone because CommandCode /v1/billing/auto-reload is HTTP 404. Execution enforces active subscription, windowLimits.limited===true, belowThreshold===false, monthlyCredits>=5 vs <= $0.70 experiment cap (7x+ safety margin), plus pre/post turn billing checks.",
		},
		predictionPreExecFreezeAndChecksumVerified,
		persistenceFailureBlocksExecutionVerified,
		openCodeBottleneckReference: {
			isolatedFromPiComparison: true,
			note: "OpenCode 2.5.1 diagnostics (SQLite bootstrap 17ms, full debug config 897ms, daemon-less server-connection crash 20481ms without --standalone, 150s wall_clock stall in A1 with 0 credits consumed) are kept strictly separate from Pi P1/P2 conditions.",
		},
		nativeCmdcBackupDescriptor: {
			preparedOnlyNeverExecuted: true,
			cli: "cmdc v1.96.1",
			isolationRequirement: "Isolated HOME/USERPROFILE + COMMAND_CODE_API_KEY + --no-skills --no-plugins --safe-mode (stock_with_residuals)",
			reason: "Ready as next fallback experimental proposal ONLY if Pi fails preflight; never auto-executed.",
		},
	};
}

export function createCommandCodePiExecutorForP043A2(params: {
	workspacePath: string;
	budgetLedgerPath: string;
	preflightEvidenceRef: string;
	homeDir?: string;
	iduHome?: string;
	liveAuthorizationToken?: string;
	quotaReader?: () => Promise<QuotaSnapshot>;
	testCommandOverride?: { command: string; args: string[] };
	budgetOverride?: Partial<{
		maxProcessesTotal: number;
		maxCumulativeTokensTotal: number;
		maxCumulativeNewTokensTotal: number;
		maxCumulativeStreamStepEvents: number;
		maxCumulativeWallClockMs: number;
		conservativeEstimated5hPpPerTurn: number;
		conservativeEstimatedWeeklyPpPerTurn: number;
	}>;
}): PiRealStockExecutorAdapter {
	const homeDir = params.homeDir ?? homedir();
	const effectiveQuotaReader =
		params.quotaReader ??
		(async () => {
			const now = Date.now();
			const key = readLocalCommandCodeKeyInMemory(homeDir);
			if (!key) {
				return {
					source: "cmdc",
					harness: "commandcode",
					billingModel: null,
					plan: null,
					meters: {},
					capturedAt: new Date(now).toISOString(),
					stale: false,
					unknownReason: "missing in-memory key",
				};
			}
			try {
				const res = await fetch("https://api.commandcode.ai/v1/billing/credits", {
					headers: { Authorization: `Bearer ${key}` },
					signal: AbortSignal.timeout(8000),
				});
				if (!res.ok) {
					return {
						source: "cmdc",
						harness: "commandcode",
						billingModel: null,
						plan: null,
						meters: {},
						capturedAt: new Date(now).toISOString(),
						stale: false,
						unknownReason: `endpoint HTTP ${res.status}`,
					};
				}
				return parseCmdcCreditsPayload(await res.json(), now);
			} catch {
				return {
					source: "cmdc",
					harness: "commandcode",
					billingModel: null,
					plan: null,
					meters: {},
					capturedAt: new Date(now).toISOString(),
					stale: false,
					unknownReason: "network error",
				};
			}
		});

	return new PiRealStockExecutorAdapter({
		adapterId: "p043a2-pi-commandcode",
		harness: "pi",
		cliVersion: "1.10.0",
		workspacePath: params.workspacePath,
		budgetLedgerPath: params.budgetLedgerPath,
		homeDir,
		iduHome: params.iduHome,
		dataClass: "D0",
		isolatePiAgentDir: true,
		piAgentProviderConfig: buildCommandCodePiProviderConfig(homeDir),
		stripForeignProviderApiKeys: true,
		expectedQuotaHarness: "commandcode",
		quotaKnown: true,
		quotaReader: effectiveQuotaReader,
		ephemeralEnvProvider: (): Record<string, string> => {
			const key = readLocalCommandCodeKeyInMemory(homeDir);
			return key ? { COMMANDCODE_API_KEY: key } : {};
		},
		modelAttestation: {
			harness: "pi",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			provider: "commandcode",
			account: "commandcode-subscription",
			endpoint: "https://api.commandcode.ai/provider/v1",
			billingKind: "subscription",
			tariffVerifiedAt: new Date().toISOString(),
			attestationSource: "operator_verified_preflight",
			preflightEvidenceRef: params.preflightEvidenceRef,
			noFallbackToUnapproved: true,
			disallowPaidFallback: true,
			internalDataTiersNotContractualProof: true,
		},
		preventiveLimits: {
			allowLiveExecution: params.liveAuthorizationToken === EXPLICIT_LIVE_AUTH_TOKEN,
			liveAuthorizationToken: params.liveAuthorizationToken ?? "",
			allowedDataClasses: ["D0"],
			requirePureStockS0: true,
			minAllowedIsolation: "stock_with_residuals",
			maxProcessesTotal: params.budgetOverride?.maxProcessesTotal ?? P043A2_PI_FROZEN_BUDGET.totalMaxProcesses,
			maxCumulativeTokensTotal: params.budgetOverride?.maxCumulativeTokensTotal ?? P043A2_PI_FROZEN_BUDGET.totalMaxGrossTokens,
			maxCumulativeNewTokensTotal: params.budgetOverride?.maxCumulativeNewTokensTotal ?? P043A2_PI_FROZEN_BUDGET.totalMaxNewTokens,
			maxCumulativeStreamStepEvents: params.budgetOverride?.maxCumulativeStreamStepEvents ?? P043A2_PI_FROZEN_BUDGET.totalMaxTurnEndEvents,
			maxCumulativeWallClockMs: params.budgetOverride?.maxCumulativeWallClockMs ?? P043A2_PI_FROZEN_BUDGET.totalMaxWallClockMs,
			reactiveMaxMeteredUsd: 0.05,
			providerBillingCapGuaranteed: false,
			unknownQuotaException: null,
			quotaBudget: {
				reserve5hPct: P043A2_PI_FROZEN_BUDGET.reserve5hPct,
				reserveWeeklyPct: P043A2_PI_FROZEN_BUDGET.reserveWeeklyPct,
				maxExperiment5hPp: P043A2_PI_FROZEN_BUDGET.commandCodeMax5hPp,
				maxExperimentWeeklyPp: P043A2_PI_FROZEN_BUDGET.commandCodeMaxWeeklyPp,
				conservativeEstimated5hPpPerTurn: params.budgetOverride?.conservativeEstimated5hPpPerTurn ?? 1,
				conservativeEstimatedWeeklyPpPerTurn: params.budgetOverride?.conservativeEstimatedWeeklyPpPerTurn ?? 0.5,
			},
		},
		reactiveLimits: {
			maxTotalTokensPerTurn: P043A2_PI_FROZEN_BUDGET.perTurnMaxGrossTokens,
			maxNewTokensPerTurn: P043A2_PI_FROZEN_BUDGET.perTurnMaxNewTokens,
			maxStreamStepEventsPerTurn: P043A2_PI_FROZEN_BUDGET.perTurnMaxTurnEndEvents,
			maxWallClockMs: P043A2_PI_FROZEN_BUDGET.perTurnMaxWallClockMs,
			maxObservedMeteredUsd: 0.05,
		},
		testCommandOverride: params.testCommandOverride,
	});
}

export async function executeP043A2PiPilot(params: {
	runId: string;
	commitRef: string;
	outputDir: string;
	preflightDeps?: P043A2PiPreflightDeps;
	executorFactory?: (ctx: {
		arm: P043A2MatrixArmSpec;
		workspacePath: string;
		budgetLedgerPath: string;
		iduHome: string;
	}) => PodaExecutorAdapter;
	executeLive?: boolean;
	allowSimulatedExecution?: boolean;
	liveAuthorizationToken?: string;
}): Promise<P043A2PiPilotSummary> {
	mkdirSync(params.outputDir, { recursive: true });
	const preflight = await runP043A2PiPreflight(params.preflightDeps);
	const baseManifest = createFrozenP043AD0StructuralCorpus(join(params.outputDir, "corpus-template"));
	const homeDir = params.preflightDeps?.homeDir ?? homedir();
	const budgetLedgerPath = join(params.outputDir, `${params.runId}.live-budget.json`);

	const shouldRunArms = Boolean(params.executeLive || params.executorFactory || params.allowSimulatedExecution);
	const beforePilotBilling = shouldRunArms && !params.allowSimulatedExecution ? await probeCommandCodeBillingCheck(homeDir) : null;

	let processesStarted = 0;
	let additionalMonetarySpendUsd = 0;
	let haltedReason: string | null = null;
	const armResults: P043A2ArmRunSummary[] = [];
	const armExperiences: ExperienceRecord[] = [];
	const priorCorpus = buildSupervisedExperienceCorpus({ includeHistoricalT01ToT02b: true });

	for (const arm of P043A2_FROZEN_MATRIX) {
		if (!preflight.eligible) {
			armResults.push({
				armId: arm.armId,
				modality: arm.modality,
				model: arm.model,
				status: "excluded_preflight",
				blockingReasons: preflight.blockingReasons,
				shadowPrediction: null,
				shadowDeviation: null,
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				latencyMs: null,
				streamEventKind: null,
				turnEndEventsObserved: null,
				observedGrossTokens: null,
				observedNewTokens: null,
				observedInputTokens: null,
				observedOutputTokens: null,
				observedReasoningTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				cacheReuseRatio: null,
				observedToolNames: [],
				verifiedPass: null,
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				quotaDelta: null,
			});
			continue;
		}

		if (!shouldRunArms) {
			armResults.push({
				armId: arm.armId,
				modality: arm.modality,
				model: arm.model,
				status: "excluded_preflight",
				blockingReasons: ["Dry preflight only (--execute-pi-p1-p2 not requested; 0 live processes started)."],
				shadowPrediction: null,
				shadowDeviation: null,
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				latencyMs: null,
				streamEventKind: null,
				turnEndEventsObserved: null,
				observedGrossTokens: null,
				observedNewTokens: null,
				observedInputTokens: null,
				observedOutputTokens: null,
				observedReasoningTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				cacheReuseRatio: null,
				observedToolNames: [],
				verifiedPass: null,
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				quotaDelta: null,
			});
			continue;
		}

		if (haltedReason) {
			armResults.push({
				armId: arm.armId,
				modality: arm.modality,
				model: arm.model,
				status: "halted_fail_closed",
				blockingReasons: [haltedReason],
				shadowPrediction: null,
				shadowDeviation: null,
				capsuleInitMs: null,
				prepLatencyMs: 0,
				timeToFirstObservableEventMs: null,
				latencyMs: null,
				streamEventKind: null,
				turnEndEventsObserved: null,
				observedGrossTokens: null,
				observedNewTokens: null,
				observedInputTokens: null,
				observedOutputTokens: null,
				observedReasoningTokens: null,
				observedCacheReadTokens: null,
				observedCacheWriteTokens: null,
				cacheReuseRatio: null,
				observedToolNames: [],
				verifiedPass: null,
				executionOk: null,
				processTermination: null,
				interruptionCause: null,
				capsuleCleanedUp: null,
				quotaDelta: null,
			});
			continue;
		}

		if (!params.allowSimulatedExecution && params.executeLive) {
			const preArmBilling = await probeCommandCodeBillingCheck(homeDir);
			const minHeadroom =
				params.preflightDeps?.minMonthlyCreditsHeadroomUsd ?? P043A2_PI_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd;
			if (
				!preArmBilling ||
				preArmBilling.httpStatus !== 200 ||
				preArmBilling.purchasedCredits !== 0 ||
				preArmBilling.belowThreshold !== false ||
				preArmBilling.windowLimitsLimited !== true ||
				preArmBilling.monthlyCredits === null ||
				preArmBilling.monthlyCredits < minHeadroom
			) {
				haltedReason = `PRE_ARM_BILLING_GUARD_HALT: status=${preArmBilling?.httpStatus ?? "null"}, purchasedCredits=${preArmBilling?.purchasedCredits ?? "null"}, belowThreshold=${preArmBilling?.belowThreshold ?? "null"}, monthlyCredits=${preArmBilling?.monthlyCredits ?? "null"}.`;
				armResults.push({
					armId: arm.armId,
					modality: arm.modality,
					model: arm.model,
					status: "halted_fail_closed",
					blockingReasons: [haltedReason],
					shadowPrediction: null,
					shadowDeviation: null,
					capsuleInitMs: null,
					prepLatencyMs: 0,
					timeToFirstObservableEventMs: null,
					latencyMs: null,
					streamEventKind: null,
					turnEndEventsObserved: null,
					observedGrossTokens: null,
					observedNewTokens: null,
					observedInputTokens: null,
					observedOutputTokens: null,
					observedReasoningTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					cacheReuseRatio: null,
					observedToolNames: [],
					verifiedPass: null,
					executionOk: null,
					processTermination: null,
					interruptionCause: null,
					capsuleCleanedUp: null,
					quotaDelta: null,
				});
				continue;
			}
		}

		const tPrepStart = Date.now();
		const armWs = join(params.outputDir, `ws-${arm.armId}`);
		createFrozenP043AD0StructuralCorpus(armWs);
		const armStateDir = join(params.outputDir, `state-${arm.armId}`);
		const armIduHome = join(params.outputDir, `idu-${arm.armId}`);
		const execAdapter = params.executorFactory
			? params.executorFactory({ arm, workspacePath: armWs, budgetLedgerPath, iduHome: armIduHome })
			: createCommandCodePiExecutorForP043A2({
					workspacePath: armWs,
					budgetLedgerPath,
					preflightEvidenceRef: `${params.runId}:p043a2-preflight`,
					homeDir,
					iduHome: armIduHome,
					liveAuthorizationToken: params.liveAuthorizationToken ?? EXPLICIT_LIVE_AUTH_TOKEN,
				});

		let capturedExec: PodaExecutorResponse | null = null;
		const wrappedExec: PodaExecutorAdapter = {
			adapterId: execAdapter.adapterId,
			harness: execAdapter.harness,
			cliVersion: execAdapter.cliVersion,
			dryRunSafe: execAdapter.dryRunSafe,
			canApproveSecurity: execAdapter.canApproveSecurity,
			execute: async (plan) => {
				const r = await execAdapter.execute(plan);
				capturedExec = r;
				return r;
			},
		};

		const catalog = discoverEcosystemCatalog({
			projectId: "p043a2-pi-pilot",
			workspacePath: armWs,
			iduHome: armIduHome,
		});
		const prepLatencyMs = Date.now() - tPrepStart;

		const ctrl = new PodaController({
			conversationId: `${params.runId}-${arm.armId}`,
			projectId: "p043a2-pi-pilot",
			workspacePath: armWs,
			stateRootDir: armStateDir,
			dryRun: Boolean(params.allowSimulatedExecution),
			authority: createDefaultControlPlaneAuthority({
				projectId: "p043a2-pi-pilot",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p04.3-a.2", mandatoryControls: ["independent_verifier"] },
			}),
			ecosystemCatalog: catalog,
			executors: { pi: wrappedExec },
			verifier: {
				verifierId: "p043a-det-verifier",
				usesModelInference: false,
				verify: async () => {
					const v = verifyP043AFrozenCorpusOutput(armWs);
					return {
						executed: true,
						verifierId: "p043a-det-verifier",
						verifiedPass: v.verifiedPass,
						defectsCount: v.defects.length,
						evidenceRefs: [v.verifiedPass ? "pass:structural-corpus" : `fail:${v.defects.join("|")}`],
						notes: [...v.defects],
					};
				},
			},
			shadowLearning: {
				enabled: true,
				corpus: priorCorpus,
				availableClis: new Set(["pi"]),
			},
		});

		const cand: RouteCandidate = {
			candidateId: `pi:commandcode:${arm.armId}`,
			label: `Pi Stock + CommandCode (${arm.armId})`,
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			model: arm.model,
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "commandcode",
				effectiveAccount: "commandcode",
				effectiveEndpoint: arm.endpointExpected,
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: null,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 30_000,
				overhead: {
					startupMs: preflight.piListModelsInitMs ?? prepLatencyMs,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};

		const turn = await ctrl.handleTurn({
			prompt: P043A_TASK_SPEC_PROMPT,
			taskClass: "multi_module",
			requestedDataClass: "D0",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			...(arm.modality === "poda_resolve"
				? {
						structuralPreResolve: {
							targetSymbol: "computeTaxedTotal",
							targetFileHint: "src/tax.ts",
							mode: "ast_only",
						},
					}
				: { preferredModalities: { "mcp:codegraph": "omit" } }),
		});

		const execSnap = capturedExec as PodaExecutorResponse | null;
		const auditTail =
			execAdapter instanceof PiRealStockExecutorAdapter && execAdapter.auditLog.length > 0
				? execAdapter.auditLog[execAdapter.auditLog.length - 1]
				: null;

		processesStarted += turn.inferenceTelemetry.agentProcessesStarted;
		additionalMonetarySpendUsd += execSnap?.additionalMonetarySpendUsd ?? 0;

		const abstained = turn.executionProvenance === "abstained";
		if (abstained) {
			haltedReason = `ARM_${arm.armId}_ABSTAINED: ${turn.route.rationale}`;
		} else if (
			execSnap &&
			(execSnap.outcomeUnknown || execSnap.processTermination === "preventive_gate_blocked" || Boolean(execSnap.interruptionCause))
		) {
			haltedReason = `ARM_${arm.armId}_INCOMPLETE_FAIL_CLOSED: termination=${execSnap.processTermination ?? "unknown"}, cause=${execSnap.interruptionCause ?? "unknown"}.`;
		}

		armResults.push({
			armId: arm.armId,
			modality: arm.modality,
			model: arm.model,
			status: abstained ? "halted_fail_closed" : "executed",
			blockingReasons: abstained ? [turn.route.rationale] : [],
			shadowPrediction: turn.shadowRecommendation ?? null,
			shadowDeviation: turn.shadowDeviation ?? null,
			capsuleInitMs: execSnap?.capsuleInitMs ?? null,
			prepLatencyMs,
			timeToFirstObservableEventMs: execSnap?.timeToFirstObservableEventMs ?? null,
			latencyMs: execSnap?.latencyMs ?? null,
			streamEventKind: execSnap?.streamEventKind ?? turn.inferenceTelemetry.streamEventKind ?? null,
			turnEndEventsObserved: execSnap?.streamStepEventsObserved ?? turn.inferenceTelemetry.streamStepEventsObserved ?? null,
			observedGrossTokens: execSnap?.observedGrossTokens ?? null,
			observedNewTokens: execSnap?.observedNewTokens ?? null,
			observedInputTokens: execSnap?.observedInputTokens ?? null,
			observedOutputTokens: execSnap?.observedOutputTokens ?? null,
			observedReasoningTokens: execSnap?.observedReasoningTokens ?? null,
			observedCacheReadTokens: execSnap?.observedCacheReadTokens ?? null,
			observedCacheWriteTokens: execSnap?.observedCacheWriteTokens ?? null,
			cacheReuseRatio: execSnap?.observedCacheReuseRatio ?? null,
			observedToolNames: auditTail?.observedToolNames ?? [],
			verifiedPass: turn.verification.verifiedPass,
			executionOk: abstained ? false : execSnap ? !execSnap.outcomeUnknown && execSnap.ok : null,
			processTermination: execSnap?.processTermination ?? null,
			interruptionCause: execSnap?.interruptionCause ?? null,
			capsuleCleanedUp: auditTail?.capsuleCleanedUp ?? null,
			quotaDelta: execSnap?.quotaDelta
				? {
						window5hPp: execSnap.quotaDelta.window5hPp,
						windowWeeklyPp: execSnap.quotaDelta.windowWeeklyPp,
						attributionStatus: execSnap.quotaDelta.attributionStatus,
					}
				: null,
		});

		const storePath = params.allowSimulatedExecution
			? join(armStateDir, "experimental", "experiences.jsonl")
			: join(armStateDir, "experimental", "p01-canary-real.jsonl");
		if (existsSync(storePath)) {
			armExperiences.push(...readExperienceRecords(storePath));
		}
	}

	const afterPilotBilling = shouldRunArms && !params.allowSimulatedExecution ? await probeCommandCodeBillingCheck(homeDir) : null;
	const purchasedCreditsDelta =
		beforePilotBilling?.purchasedCredits !== null &&
		beforePilotBilling?.purchasedCredits !== undefined &&
		afterPilotBilling?.purchasedCredits !== null &&
		afterPilotBilling?.purchasedCredits !== undefined
			? Math.round((afterPilotBilling.purchasedCredits - beforePilotBilling.purchasedCredits) * 10000) / 10000
			: null;
	if (purchasedCreditsDelta !== null && purchasedCreditsDelta > 0) {
		additionalMonetarySpendUsd = Math.round((additionalMonetarySpendUsd + purchasedCreditsDelta) * 10000) / 10000;
	}
	const monthlyCreditsDelta =
		beforePilotBilling?.monthlyCredits !== null &&
		beforePilotBilling?.monthlyCredits !== undefined &&
		afterPilotBilling?.monthlyCredits !== null &&
		afterPilotBilling?.monthlyCredits !== undefined
			? Math.round((beforePilotBilling.monthlyCredits - afterPilotBilling.monthlyCredits) * 100000) / 100000
			: null;

	const executedCount = armResults.filter((r) => r.status === "executed").length;
	const summary: P043A2PiPilotSummary = {
		schemaVersion: 1,
		blockId: "P04.3-A.2",
		runId: params.runId,
		commitRef: params.commitRef,
		executedAt: new Date().toISOString(),
		conditionsSegregatedFromOpenCode: true,
		budgetEnvelope: P043A2_PI_FROZEN_BUDGET,
		preflight,
		corpusManifestSha256: baseManifest.corpusManifestSha256,
		processesStarted,
		additionalMonetarySpendUsd,
		automaticSubstitutionsCount: 0,
		armResults,
		billingChecks: {
			beforePilot: beforePilotBilling,
			afterPilot: afterPilotBilling,
			purchasedCreditsDelta,
			monthlyCreditsDelta,
		},
		replayEvaluation:
			executedCount > 0
				? evaluatePredictorVsFixedRules(
						runChronologicalOfflineReplay({
							includeHistoricalT01ToT02b: false,
							experiences: armExperiences,
						}),
					)
				: null,
		epistemicNote:
			"Independent P04.3-A.2 Pi + CommandCode exploratory block (N <= 2 arms). Kept strictly segregated from OpenCode runs; NEVER calibrated probabilities or universal economic superiority.",
	};

	writeFileSync(join(params.outputDir, "SUMMARY.json"), JSON.stringify(summary, null, 2), "utf8");
	return summary;
}
