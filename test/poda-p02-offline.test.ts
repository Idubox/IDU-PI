import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerArgs } from "../src/cmdline.js";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import {
	buildP02ContinuityMatrixSpec,
	describeIduPiReusableContinuityAndMemoryArchitecture,
	P02_1_2_ISOLATED_CODEX_PROFILE_SPEC,
	P02_1_PROVISIONAL_CODEX_BUDGET,
} from "../src/poda/canary-p02.js";
import { parseCodexRolloutJsonl } from "../src/poda/codex-rollout.js";
import { PodaController } from "../src/poda/controller.js";
import {
	CodexRealStockExecutorAdapter,
	createEmptyCumulativeUsage,
	evaluateObservedQuotaDelta,
	EXPLICIT_LIVE_AUTH_TOKEN,
	getDefaultBudgetLedgerPath,
	OpenCodeRealStockExecutorAdapter,
	REAL_HARNESS_DRIVERS,
	validateLiveQuotaSnapshot,
	validatePreventiveGates,
	type LiveModelAttestation,
	type RealStockExecutorConfig,
} from "../src/poda/real-executor.js";
import { buildSessionIdentity } from "../src/poda/stores.js";
import type { PodaExecutorPlan } from "../src/poda/types.js";
import { readExperienceRecords, type RouteCandidate } from "../src/routing-advisor.js";
import { aliasToUuid, isUuid } from "../src/session-ids.js";
import type { IduConfig, QuotaSnapshot } from "../src/types.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../src/worker-capsule.js";

const CODEX_ATTESTATION: LiveModelAttestation = {
	harness: "codex",
	model: "gpt-6.3-astra",
	effort: "medium",
	serviceTier: "fast",
	provider: "openai-chatgpt",
	account: "codex-plus-chatgpt",
	endpoint: "https://chatgpt.com/backend-api/codex/responses",
	billingKind: "subscription",
	tariffVerifiedAt: "2026-12-13T16:00:00.000Z",
	attestationSource: "operator_verified_preflight",
	preflightEvidenceRef: "codex --version 0.177.3 + ~/.codex/config.toml + src/quota.ts",
	noFallbackToUnapproved: true,
	disallowPaidFallback: true,
	internalDataTiersNotContractualProof: true,
};

function makeQuotaSnapshot(overrides?: {
	rem5h?: number;
	remWeek?: number;
	resets5h?: string;
	resetsWeek?: string;
	capturedAt?: string;
	stale?: boolean;
	unknownReason?: string | null;
	modelAvailable?: boolean;
}): QuotaSnapshot {
	return {
		source: "codex",
		harness: "codex",
		billingModel: "plan",
		plan: "plus",
		meters: {
			plan: {
				id: "plan",
				label: "ChatGPT plan",
				windows: {
					"5h": {
						remainingPercent: overrides?.rem5h ?? 100,
						resetsAt: overrides?.resets5h ?? "2026-12-13T21:00:00.000Z",
						resetsInSeconds: 18000,
						windowSeconds: 18000,
					},
					week: {
						remainingPercent: overrides?.remWeek ?? 94,
						resetsAt: overrides?.resetsWeek ?? "2026-12-19T14:00:00.000Z",
						resetsInSeconds: 512000,
						windowSeconds: 604800,
					},
				},
				models: {
					"gpt-6.3-astra": {
						available: overrides?.modelAvailable ?? true,
						note: null,
					},
				},
			},
		},
		capturedAt: overrides?.capturedAt ?? new Date().toISOString(),
		stale: overrides?.stale ?? false,
		unknownReason: overrides?.unknownReason ?? null,
	};
}

function makeCodexConfig(
	workspacePath: string,
	homeDir: string,
	overrides?: Partial<RealStockExecutorConfig>,
): RealStockExecutorConfig {
	return {
		harness: "codex",
		cliVersion: "0.177.3",
		workspacePath,
		homeDir,
		iduHome: join(homeDir, ".idu"),
		dataClass: "D0",
		quotaKnown: true,
		modelAttestation: CODEX_ATTESTATION,
		preventiveLimits: {
			allowLiveExecution: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			allowedDataClasses: ["D0"],
			maxProcessesTotal: 2,
			maxCumulativeTokensTotal: 320_000,
			maxCumulativeNewTokensTotal: 50_000,
			maxCumulativeStreamStepEvents: 24,
			maxCumulativeWallClockMs: 240_000,
			reactiveMaxMeteredUsd: 0.05,
			providerBillingCapGuaranteed: false,
			requirePureStockS0: true,
			minAllowedIsolation: "stock_with_residuals",
			unknownQuotaException: null,
			quotaBudget: { ...P02_1_PROVISIONAL_CODEX_BUDGET.quotaControls },
		},
		reactiveLimits: {
			maxStreamStepEventsPerTurn: 12,
			maxTotalTokensPerTurn: 160_000,
			maxNewTokensPerTurn: 25_000,
			maxWallClockMs: 90_000,
			maxObservedMeteredUsd: 0.05,
		},
		...overrides,
	};
}

function makeCodexPlan(overrides?: Partial<PodaExecutorPlan>): PodaExecutorPlan {
	return {
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		mediation: "none",
		sessionId: "poda-codex-sess-1",
		resumed: false,
		parentSessionId: null,
		identity: buildSessionIdentity({
			projectId: "p02-d0",
			workspacePath: "/tmp/p02",
			accountKey: "codex-plus-chatgpt",
			model: "gpt-6.3-astra",
			effort: "medium",
			serviceTier: "fast",
			harness: "codex",
			cliVersion: "0.177.3",
			toolConfigHash: "t0",
			effectivePolicyHash: "p0",
			capsuleIsolation: "stock_with_residuals",
		}),
		prompt: "Fix duration parser",
		absenceCatchup: null,
		allowedMcps: [],
		dryRun: false,
		...overrides,
	};
}

test("P02.0 Codex driver preserves stock_with_residuals, documents AGENTS.md/skills/rules without forcing --ignore-rules, separates model/effort/serviceTier, and validates UUID resume", () => {
	const dir = mkdtempSync(join(tmpdir(), "p02-codex-driver-"));
	try {
		const codexDir = join(dir, ".codex");
		mkdirSync(join(codexDir, "skills"), { recursive: true });
		mkdirSync(join(codexDir, "rules"), { recursive: true });
		writeFileSync(join(codexDir, "AGENTS.md"), "# residual instructions", "utf8");

		const codexCfg = makeCodexConfig(dir, dir, { codexWindowsSandboxMode: "unelevated" });
		const extraOverrides = REAL_HARNESS_DRIVERS.codex.buildExtraCodexConfigOverrides!(codexCfg);
		assert.deepEqual(extraOverrides, [
			'sandbox_mode="workspace-write"',
			'approval_policy="never"',
			'windows.sandbox="unelevated"',
			'service_tier="fast"',
		]);

		const minimalCfg: IduConfig = {
			version: "2.4.0",
			oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
			defaultTimeoutMs: 60_000,
			maxConcurrentWorkers: 1,
			clis: {},
		};
		const built = buildWorkerArgs(
			{
				harness: "codex",
				model: codexCfg.modelAttestation.model,
				effort: codexCfg.modelAttestation.effort ?? undefined,
				permissions: "workspace",
				timeoutMs: 60_000,
			},
			"Fix duration bug",
			[],
			minimalCfg,
			{ stock: true, homeDir: dir, capsuleCodexMcpOverrides: extraOverrides },
		);
		const safeArgs = REAL_HARNESS_DRIVERS.codex.transformBuiltArgs!(built.args, codexCfg);

		assert.equal(
			safeArgs.includes("--dangerously-bypass-approvals-and-sandbox"),
			false,
			"P02.1/P02.1.2 hard rule: --dangerously-bypass-approvals-and-sandbox MUST be eliminated",
		);
		assert.equal(
			safeArgs[0],
			"exec",
			"P02.1.2 empirical fix: subcommand -c overrides must follow `exec` (never ignored top-level --sandbox/--ask-for-approval before exec)",
		);
		assert.equal(safeArgs.includes("--ask-for-approval"), false);
		assert.ok(safeArgs.includes('sandbox_mode="workspace-write"'));
		assert.ok(safeArgs.includes('approval_policy="never"'));
		assert.ok(safeArgs.includes('windows.sandbox="unelevated"'));
		assert.ok(safeArgs.includes("--ignore-user-config"));
		assert.equal(
			safeArgs.includes("--ignore-rules"),
			false,
			"Must NOT force --ignore-rules unconditionally (would strip mandatory project execpolicy .rules)",
		);
		assert.ok(safeArgs.includes('service_tier="fast"'));
		assert.ok(safeArgs.includes('model_reasoning_effort="medium"'));
		assert.ok(safeArgs.includes("gpt-6.3-astra"));

		// Verify identical subcommand -c placement on `exec resume <UUID>`!
		const builtResume = buildWorkerArgs(
			{
				harness: "codex",
				model: codexCfg.modelAttestation.model,
				effort: codexCfg.modelAttestation.effort ?? undefined,
				permissions: "workspace",
				timeoutMs: 60_000,
			},
			"Add regression test",
			[],
			minimalCfg,
			{
				stock: true,
				homeDir: dir,
				isResumed: true,
				nativeSessionId: "0194f2a4-7b1d-4d2c-9a51-6e3a2c4b9e11",
				capsuleCodexMcpOverrides: extraOverrides,
			},
		);
		const safeResumeArgs = REAL_HARNESS_DRIVERS.codex.transformBuiltArgs!(builtResume.args, codexCfg);
		assert.deepEqual(safeResumeArgs.slice(0, 3), [
			"exec",
			"resume",
			"0194f2a4-7b1d-4d2c-9a51-6e3a2c4b9e11",
		]);
		assert.ok(safeResumeArgs.includes('sandbox_mode="workspace-write"'));
		assert.ok(safeResumeArgs.includes('approval_policy="never"'));
		assert.ok(safeResumeArgs.includes('windows.sandbox="unelevated"'));
		assert.equal(safeResumeArgs.includes("--dangerously-bypass-approvals-and-sandbox"), false);

		const cfg = codexCfg;

		const residuals = REAL_HARNESS_DRIVERS.codex.collectKnownHostResiduals!(dir);
		assert.ok(residuals.some((r) => r.includes("AGENTS.md")));
		assert.ok(residuals.some((r) => r.includes("skills")));
		assert.ok(residuals.some((r) => r.includes("rules")));

		// Resume validation: Codex requires a UUID thread_id (rejects OpenCode `ses...` IDs!).
		const badResume = validatePreventiveGates({
			plan: makeCodexPlan({ resumed: true, nativeSessionId: "ses_wrong_harness" }),
			config: cfg,
			cumulativeUsage: createEmptyCumulativeUsage(),
			liveQuotaSnapshot: makeQuotaSnapshot(),
		});
		assert.equal(badResume.allowed, false);
		assert.ok(badResume.violations.some((v) => v.detail.includes("UUID thread_id")));

		const goodResume = validatePreventiveGates({
			plan: makeCodexPlan({
				resumed: true,
				nativeSessionId: "0194f2a4-7b1d-4d2c-9a51-6e3a2c4b9e11",
			}),
			config: cfg,
			cumulativeUsage: createEmptyCumulativeUsage(),
			liveQuotaSnapshot: makeQuotaSnapshot(),
		});
		assert.equal(goodResume.allowed, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P02.0 Quota safety validates freshness, model availability, conservative reserve floors, experiment caps, window resets, and anti-misattribution", () => {
	const dir = mkdtempSync(join(tmpdir(), "p02-quota-"));
	try {
		const cfg = makeCodexConfig(dir, dir);
		const nowMs = Date.parse("2026-12-13T16:10:00.000Z");

		// 1. Stale snapshot fails closed.
		const staleViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({
				capturedAt: "2026-12-13T15:00:00.000Z", // 70 minutes old > 120s max
			}),
			config: cfg,
			cumulativeUsage: createEmptyCumulativeUsage(),
			nowMs,
		});
		assert.ok(staleViolations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

		// 2. Unavailable model fails closed.
		const unavailViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({
				capturedAt: "2026-12-13T16:09:30.000Z",
				modelAvailable: false,
			}),
			config: cfg,
			cumulativeUsage: createEmptyCumulativeUsage(),
			nowMs,
		});
		assert.ok(unavailViolations.some((v) => v.code === "QUOTA_EXHAUSTED_OR_BELOW_RESERVE"));

		// 3. Conservative pre-spawn estimate protects 20% 5h reserve floor (21% - 2.5pp = 18.5% < 20% -> BLOCKED!).
		const reserveViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({
				capturedAt: "2026-12-13T16:09:30.000Z",
				rem5h: 21,
				remWeek: 90,
			}),
			config: cfg,
			cumulativeUsage: createEmptyCumulativeUsage(),
			nowMs,
		});
		assert.ok(reserveViolations.some((v) => v.detail.includes("reserve floor")));

		// 4. Experiment quota cap (5pp 5h / 2pp weekly) enforces cumulative + conservative next-turn estimate!
		//    3.0pp observed < 5pp max, YET 3.0 + 2.5 = 5.5 > 5pp -> MUST block BEFORE Turn 2 (Correction #3)!
		const expCap5hViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({ capturedAt: "2026-12-13T16:09:30.000Z" }),
			config: cfg,
			cumulativeUsage: {
				...createEmptyCumulativeUsage(),
				observed5hPpUsed: 3.0,
			},
			nowMs,
		});
		assert.ok(expCap5hViolations.some((v) => v.detail.includes("Experiment 5h quota cap")));

		//    1.2pp observed < 2pp max, YET 1.2 + 1.0 = 2.2 > 2pp -> MUST block BEFORE Turn 2!
		const expCapViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({ capturedAt: "2026-12-13T16:09:30.000Z" }),
			config: cfg,
			cumulativeUsage: {
				...createEmptyCumulativeUsage(),
				observedWeeklyPpUsed: 1.2,
			},
			nowMs,
		});
		assert.ok(expCapViolations.some((v) => v.detail.includes("Experiment weekly quota cap")));

		// 4b. Uncertain/reset post-turn quota fails closed BEFORE Turn 2 (Correction #4)!
		const uncertainViolations = validateLiveQuotaSnapshot({
			snapshot: makeQuotaSnapshot({ capturedAt: "2026-12-13T16:09:30.000Z" }),
			config: cfg,
			cumulativeUsage: {
				...createEmptyCumulativeUsage(),
				quotaBudgetUncertainReason: "Post-turn quota attribution unverified (window_reset_unattributable).",
			},
			nowMs,
		});
		assert.ok(uncertainViolations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

		// 5. Window reset mid-turn -> delta MUST be `null` (`window_reset_unattributable`), NEVER negative or bogus!
		const resetDelta = evaluateObservedQuotaDelta(
			makeQuotaSnapshot({ rem5h: 60, remWeek: 90, resets5h: "2026-12-13T17:00:00.000Z" }),
			makeQuotaSnapshot({ rem5h: 100, remWeek: 89.5, resets5h: "2026-12-13T22:00:00.000Z" }),
		);
		assert.equal(resetDelta.window5hPp, null);
		assert.equal(resetDelta.windowWeeklyPp, 0.5);
		assert.equal(resetDelta.attributionStatus, "window_reset_unattributable");

		// 6. Normal positive delta flags concurrency honesty (`observed_account_delta_concurrent_possible`).
		const normalDelta = evaluateObservedQuotaDelta(
			makeQuotaSnapshot({ rem5h: 100, remWeek: 94 }),
			makeQuotaSnapshot({ rem5h: 98.5, remWeek: 93.75 }),
		);
		assert.equal(normalDelta.window5hPp, 1.5);
		assert.equal(normalDelta.windowWeeklyPp, 0.25);
		assert.equal(normalDelta.attributionStatus, "observed_account_delta_concurrent_possible");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P02.0 Simulated Codex + OpenCode shared PodaController validates codex_inclusive no-double-count, flat subscription meteredCostUsd=null, firstStepCacheReuseRatio indicator, and P02 contracts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p02-multi-exec-"));
	try {
		const homeDir = join(dir, "home");
		mkdirSync(join(homeDir, ".codex"), { recursive: true });
		writeFileSync(join(homeDir, ".codex", "AGENTS.md"), "# host residual", "utf8");

		const budgetLedgerPath = getDefaultBudgetLedgerPath(join(dir, "poda-state"), "p02-multi");
		let quotaCall = 0;
		const codexQuotaReader = async () => {
			quotaCall += 1;
			return quotaCall === 1
				? makeQuotaSnapshot({ rem5h: 100, remWeek: 94 })
				: makeQuotaSnapshot({ rem5h: 98.2, remWeek: 93.6 });
		};

		// Simulated Codex child process emitting `thread.started` + `turn.completed` (codex_inclusive: 12000 input INCLUDES 9000 cached!).
		const fakeCodexScript = `
			console.log(JSON.stringify({ type: "thread.started", thread_id: "0194f2a4-7b1d-4d2c-9a51-6e3a2c4b9e11" }));
			console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12000, cached_input_tokens: 9000, output_tokens: 500, output_tokens_details: { reasoning_tokens: 90 } } }));
		`;
		const codexAdapter = new CodexRealStockExecutorAdapter(
			makeCodexConfig(dir, homeDir, {
				budgetLedgerPath,
				quotaReader: codexQuotaReader,
				testCommandOverride: { command: process.execPath, args: ["-e", fakeCodexScript] },
			}),
		);

		// Simulated OpenCode child process emitting 2 step_finish events (step 1: 50% cache, step 2: 90% cache -> firstStepCacheReuseRatio != aggregate!).
		const fakeOpenCodeScript = `
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_p02_oc", part: { model: "deepseek-v4.1-flash-free", cost: 0, tokens: { input: 1000, output: 100, reasoning: 20, cache: { read: 1000, write: 0 } } } }));
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_p02_oc", part: { model: "deepseek-v4.1-flash-free", cost: 0, tokens: { input: 200, output: 100, reasoning: 15, cache: { read: 1800, write: 0 } } } }));
		`;
		const openCodeAdapter = new OpenCodeRealStockExecutorAdapter({
			harness: "opencode",
			cliVersion: "2.5.1",
			workspacePath: dir,
			homeDir,
			iduHome: join(homeDir, ".idu"),
			dataClass: "D0",
			quotaKnown: false,
			modelAttestation: {
				harness: "opencode",
				model: "opencode/deepseek-v4.1-flash-free",
				provider: "opencode",
				account: "opencode-default-stored",
				endpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
				billingKind: "free",
				tariffVerifiedAt: "2026-12-13T16:00:00.000Z",
				attestationSource: "operator_verified_preflight",
				preflightEvidenceRef: "opencode models + docs",
				noFallbackToUnapproved: true,
				disallowPaidFallback: true,
				internalDataTiersNotContractualProof: true,
			},
			preventiveLimits: {
				allowLiveExecution: true,
				liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
				allowedDataClasses: ["D0"],
				maxProcessesTotal: 2,
				maxCumulativeTokensTotal: 320_000,
				maxCumulativeNewTokensTotal: 50_000,
				maxCumulativeStreamStepEvents: 24,
				maxCumulativeWallClockMs: 240_000,
				reactiveMaxMeteredUsd: 0.05,
				providerBillingCapGuaranteed: false,
				requirePureStockS0: true,
				unknownQuotaException: {
					enabled: true,
					scope: "canary_d0_only",
					maxProcesses: 2,
					rationale: "OpenCode headless quota unknown; bounded D0 test.",
				},
			},
			reactiveLimits: {
				maxStreamStepEventsPerTurn: 12,
				maxTotalTokensPerTurn: 160_000,
				maxNewTokensPerTurn: 25_000,
				maxWallClockMs: 90_000,
				maxObservedMeteredUsd: 0.05,
			},
			testCommandOverride: { command: process.execPath, args: ["-e", fakeOpenCodeScript] },
		});

		const ctrl = new PodaController({
			conversationId: "p02-multi",
			projectId: "p02-d0",
			workspacePath: dir,
			stateRootDir: join(dir, "poda-state"),
			experimentRunId: "p02.0-offline-test",
			controllerCommitRef: "6a3ef21",
			dryRun: false,
			authority: createDefaultControlPlaneAuthority({
				projectId: "p02-d0",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { codex: codexAdapter, opencode: openCodeAdapter },
		});

		const baseOverhead = {
			startupMs: 0,
			startupUsdEq: 0,
			sessionSwitchUsdEq: 0,
			cacheLossUsdEq: 0,
			toolSurfaceUsdEq: 0,
			classificationUsdEq: 0,
			auditAndReviewUsdEq: 0,
			expectedReworkUsdEq: 0,
			coordinationIncludedInParentTelemetry: true,
		};

		const codexCand: RouteCandidate = {
			candidateId: "r1-codex-s0",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "Codex S0 (stock_with_residuals)",
			harness: "codex",
			model: "gpt-6.3-astra",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "openai-chatgpt",
				effectiveAccount: "codex-plus-chatgpt",
				effectiveEndpoint: "https://chatgpt.com/backend-api/codex/responses",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: { meteredCostUsd: null, apiEquivalentUsd: 0.05, quotaDeltaByAccount: {}, latencyMs: 5000, overhead: baseOverhead },
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		};

		const ocCand: RouteCandidate = {
			candidateId: "r1-opencode-s0",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "OpenCode S0",
			harness: "opencode",
			model: "opencode/deepseek-v4.1-flash-free",
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-default-stored",
				effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: { meteredCostUsd: 0, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 5000, overhead: baseOverhead },
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		};

		// Turn 1: Codex S0 (`stock_with_residuals`, `codex_inclusive`, flat subscription -> meteredCostUsd=null, additional=0)
		const tCodex = await ctrl.handleTurn({
			prompt: "Fix bug with Codex",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
			zeroOptionalComponents: true,
		});
		assert.equal(tCodex.inferenceTelemetry.streamEventKind, "codex_turn_completed");
		assert.equal(tCodex.inferenceTelemetry.inferenceCountSemantics, "aggregated_turn_event_not_model_calls");
		assert.equal(tCodex.inferenceTelemetry.observedModelInferences, null);
		assert.equal(tCodex.inferenceTelemetry.totalModelInferences, null);
		assert.equal(tCodex.inferenceTelemetry.tokenUsage?.semantics, "codex_inclusive");
		assert.equal(tCodex.inferenceTelemetry.tokenUsage?.grossTokens, 12500);
		assert.equal(tCodex.inferenceTelemetry.tokenUsage?.newTokens, 3500);
		assert.equal(tCodex.inferenceTelemetry.tokenUsage?.cacheReuseRatio, 0.75);
		assert.equal(tCodex.inferenceTelemetry.tokenUsage?.firstStepCacheReuseRatio, null);
		assert.equal(codexAdapter.auditLog[0].capsuleIsolation, "stock_with_residuals");
		assert.equal(codexAdapter.auditLog[0].osIsolation.kernelSandboxActive, false);
		assert.equal(codexAdapter.auditLog[0].osIsolation.nativeCliSandboxFlag, "workspace-write");
		assert.equal(
			codexAdapter.auditLog[0].args.includes("--dangerously-bypass-approvals-and-sandbox"),
			false,
		);
		assert.equal(codexAdapter.auditLog[0].requestedServiceTier, "fast");
		// P02.1 Correction #6: stream did not echo service_tier -> observedServiceTier MUST stay null (unknown)!
		assert.equal(codexAdapter.auditLog[0].observedServiceTier, null);
		assert.equal(codexAdapter.getCumulativeUsage().observed5hPpUsed, 1.8);
		assert.equal(codexAdapter.getCumulativeUsage().observedWeeklyPpUsed, 0.4);

		// Turn 2: OpenCode S0 (`certified`, `opencode_additive`, captures firstStepCacheReuseRatio=0.5 vs aggregate=0.7)
		const tOc = await ctrl.handleTurn({
			prompt: "Add test with OpenCode",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [ocCand],
			zeroOptionalComponents: true,
		});
		assert.equal(tOc.inferenceTelemetry.streamEventKind, "opencode_step_finish");
		assert.equal(tOc.inferenceTelemetry.tokenUsage?.firstStepCacheReuseRatio, 0.5);
		assert.equal(tOc.inferenceTelemetry.tokenUsage?.cacheReuseRatio, 0.7);

		// Inspect persisted real experience records for both harnesses!
		const expRecs = readExperienceRecords(join(dir, "poda-state", "experimental", "p01-canary-real.jsonl"));
		assert.equal(expRecs.length, 2);
		assert.equal(expRecs[0].configuration.capsuleIsolation, "stock_with_residuals");
		assert.equal(expRecs[0].consumption.meteredCostUsd, null);
		assert.equal(expRecs[0].consumption.additionalMonetarySpendUsd, 0);
		assert.equal(expRecs[0].consumption.quotaAttribution, "observed_account_delta_concurrent_possible");
		assert.deepEqual(expRecs[0].consumption.quotaDeltaByAccount["codex-plus-chatgpt"], {
			window5hPp: 1.8,
			windowWeeklyPp: 0.4,
		});
		assert.ok(expRecs[0].evidence.limitations.some((l) => l.includes("AGENTS.md")));
		assert.equal(expRecs[1].configuration.capsuleIsolation, "certified");
		assert.equal(expRecs[1].consumption.tokens?.firstStepCacheReuseRatio, 0.5);

		// Validate P02 offline contracts (P02.1 budget, IDU-PI reuse inventory, M1-M4 spec).
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.approvalRequiredBeforeLive, true);
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.maxProcesses, 2);
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.quotaControls.maxExperiment5hPp, 5);
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.quotaControls.maxExperimentWeeklyPp, 2);
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.meteredCostUsd, null);
		assert.equal(P02_1_PROVISIONAL_CODEX_BUDGET.additionalMonetarySpendUsd, 0);

		const reuse = describeIduPiReusableContinuityAndMemoryArchitecture();
		assert.ok(reuse.reusableMechanisms.length >= 6);
		assert.ok(reuse.reusableMechanisms.every((m) => m.reusedByPoda && m.requiresParentLlm === false));

		const matrix = buildP02ContinuityMatrixSpec();
		assert.equal(matrix.regimes.length, 4);
		assert.ok(matrix.regimes.every((r) => r.assumesNewSessionIsCold === false));
		assert.equal(matrix.futureFourWayComparisonArms.length, 4);
		assert.equal(P02_1_2_ISOLATED_CODEX_PROFILE_SPEC.budgetUnchangedFromP021.maxExperiment5hPp, 5);
		assert.equal(P02_1_2_ISOLATED_CODEX_PROFILE_SPEC.budgetUnchangedFromP021.maxExperimentWeeklyPp, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P02.1.2 Quota regression with exact sanitized P02.1 records: distinguishes idle-window anchoring, real reset, anomalous shift, insufficient telemetry, and concurrent usage", () => {
	// 1. Exact sanitized P02.1 records (RunId p02.1-dd38582-20261213-132624):
	//    Pre-Step-2:  capturedAt=16:26:54.639Z, 5h=100% resetsAt=21:26:55.000Z (floating idle clock), week=94% resetsAt=2026-12-19T14:23:22.000Z
	//    Post-Step-2: capturedAt=16:27:18.784Z, 5h=97%  resetsAt=21:27:02.000Z (+7s anchor shift),     week=93% resetsAt=2026-12-19T14:23:22.000Z
	const p021Pre = makeQuotaSnapshot({
		capturedAt: "2026-12-13T16:26:54.639Z",
		rem5h: 100,
		resets5h: "2026-12-13T21:26:55.000Z",
		remWeek: 94,
		resetsWeek: "2026-12-19T14:23:22.000Z",
	});
	const p021Post = makeQuotaSnapshot({
		capturedAt: "2026-12-13T16:27:18.784Z",
		rem5h: 97,
		resets5h: "2026-12-13T21:27:02.000Z",
		remWeek: 93,
		resetsWeek: "2026-12-19T14:23:22.000Z",
	});

	const anchored = evaluateObservedQuotaDelta(p021Pre, p021Post, {
		expectedHarness: "codex",
		expectedModel: "gpt-6.3-astra",
		expectedPlan: "plus",
		elapsedWallClockMs: 23_496,
	});
	assert.equal(anchored.attributionStatus, "idle_window_anchored_concurrent_possible");
	assert.equal(anchored.window5hKind, "idle_window_anchored_concurrent_possible");
	assert.equal(anchored.windowWeeklyKind, "normal_concurrent_possible");
	assert.equal(anchored.window5hPp, 3);
	assert.equal(anchored.windowWeeklyPp, 1);

	// Even with 3pp conservatively attributed, 3 + 2.5 = 5.5 > 5pp MUST STILL BLOCK Turn 2!
	const dir = mkdtempSync(join(tmpdir(), "p0212-quota-cap-"));
	try {
		const cfg = makeCodexConfig(dir, dir);
		const postAnchoredViolations = validateLiveQuotaSnapshot({
			snapshot: p021Post,
			config: cfg,
			cumulativeUsage: {
				...createEmptyCumulativeUsage(),
				observed5hPpUsed: anchored.window5hPp!,
				observedWeeklyPpUsed: anchored.windowWeeklyPp!,
			},
			nowMs: Date.parse("2026-12-13T16:27:20.000Z"),
		});
		assert.ok(
			postAnchoredViolations.some((v) => v.detail.includes("Experiment 5h quota cap")),
			"Unchanged 5pp cap MUST still block Turn 2 when Step 2 consumed 3pp + 2.5pp estimate = 5.5pp",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 2. Real reset on active window (<100% before, resetsAt changed) -> window_reset_unattributable (fail-closed!)
	const activeReset = evaluateObservedQuotaDelta(
		makeQuotaSnapshot({
			capturedAt: "2026-12-13T16:26:54.639Z",
			rem5h: 82,
			resets5h: "2026-12-13T16:27:05.000Z",
			remWeek: 94,
			resetsWeek: "2026-12-19T14:23:22.000Z",
		}),
		makeQuotaSnapshot({
			capturedAt: "2026-12-13T16:27:18.784Z",
			rem5h: 98,
			resets5h: "2026-12-13T21:27:10.000Z",
			remWeek: 93,
			resetsWeek: "2026-12-19T14:23:22.000Z",
		}),
		{ elapsedWallClockMs: 24_000 },
	);
	assert.equal(activeReset.attributionStatus, "window_reset_unattributable");
	assert.equal(activeReset.window5hPp, null);

	// 3. Anomalous timestamp shift: backwards resetsAt -> anomalous_timestamp_shift_unattributable (fail-closed!)
	const backwardsShift = evaluateObservedQuotaDelta(
		p021Pre,
		makeQuotaSnapshot({
			capturedAt: "2026-12-13T16:27:18.784Z",
			rem5h: 97,
			resets5h: "2026-12-13T21:25:00.000Z",
			remWeek: 93,
			resetsWeek: "2026-12-19T14:23:22.000Z",
		}),
		{ elapsedWallClockMs: 23_496 },
	);
	assert.equal(backwardsShift.attributionStatus, "anomalous_timestamp_shift_unattributable");
	assert.equal(backwardsShift.window5hPp, null);

	// 4. Anomalous timestamp shift: 100% -> 100% floating clock without consumption -> fail-closed!
	const idleNoDropShift = evaluateObservedQuotaDelta(
		p021Pre,
		makeQuotaSnapshot({
			capturedAt: "2026-12-13T16:27:18.784Z",
			rem5h: 100,
			resets5h: "2026-12-13T21:27:19.000Z",
			remWeek: 94,
			resetsWeek: "2026-12-19T14:23:22.000Z",
		}),
		{ elapsedWallClockMs: 23_496 },
	);
	assert.equal(idleNoDropShift.attributionStatus, "anomalous_timestamp_shift_unattributable");
	assert.equal(idleNoDropShift.window5hPp, null);

	// 5. Anomalous capturedAt ordering (after < before) -> fail-closed!
	const reversedCaptured = evaluateObservedQuotaDelta(p021Post, p021Pre);
	assert.equal(reversedCaptured.attributionStatus, "anomalous_timestamp_shift_unattributable");
	assert.equal(reversedCaptured.window5hPp, null);

	// 6. Mismatched plan/harness or stale snapshot -> telemetry_insufficient (fail-closed!)
	const wrongPlan = evaluateObservedQuotaDelta(p021Pre, { ...p021Post, plan: "pro" });
	assert.equal(wrongPlan.attributionStatus, "telemetry_insufficient");
	assert.equal(wrongPlan.window5hPp, null);
});

test("P02.1.2 Isolated CODEX_HOME capsule uses write-isolated refresh-stripped auth, mirrors only restrictive rules, enforces workspace-write+never+windows.sandbox, disables codex_apps/plugins, preserves resume capsule, and stays non-certified", () => {
	// Place isolated test root under ~/.idu/runtime/ to test outside-%TEMP% enforcement cleanly!
	const probeRoot = join(homedir(), ".idu", "runtime", `_p0212-test-${Date.now()}-${process.pid}`);
	const fakeHome = join(probeRoot, "home");
	const fakeIduHome = join(probeRoot, "idu");
	mkdirSync(join(fakeHome, ".codex", "rules"), { recursive: true });
	mkdirSync(fakeIduHome, { recursive: true });
	const makeFakeJwt = (expSec: number) => {
		const h = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
		const p = Buffer.from(JSON.stringify({ exp: expSec })).toString("base64url");
		return `${h}.${p}.sig`;
	};
	const validExpSec = Math.floor(Date.now() / 1000) + 7200; // +2h remaining
	const authContent = JSON.stringify({
		auth_mode: "chatgpt",
		OPENAI_API_KEY: "sk-must-never-leak",
		tokens: {
			id_token: "id-tok",
			access_token: makeFakeJwt(validExpSec),
			refresh_token: "rt-must-never-enter-capsule",
			account_id: "acct-test",
		},
	});
	const srcAuth = join(fakeHome, ".codex", "auth.json");
	writeFileSync(srcAuth, authContent, "utf8");
	writeFileSync(
		join(fakeHome, ".codex", "rules", "default.rules"),
		[
			'prefix_rule(pattern=["git", "status"], decision="allow")',
			'prefix_rule(pattern=["rm", "-rf", "/"], decision="forbidden")',
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		join(fakeHome, ".codex", "config.toml"),
		'model = "gpt-6.3-astra"\n[windows]\nsandbox = "unelevated"\n[mcp_servers.engram]\ncommand = "engram"\nargs = ["mcp"]\n',
		"utf8",
	);

	try {
		// 1. Refuses CODEX_HOME inside %TEMP% when requireCodexHomeOutsideTemp=true!
		const underTempIdu = mkdtempSync(join(tmpdir(), "p0212-under-temp-"));
		try {
			const rejected = prepareWorkerCapsule({
				harness: "codex",
				runId: "r-temp",
				codexCapsuleProfile: "isolated_codex_home",
				codexCapsuleSessionKey: "sess-temp",
				homeDir: fakeHome,
				iduHome: underTempIdu,
				requireCodexHomeOutsideTemp: true,
				requireCodexAuthLink: true,
			});
			assert.equal(rejected.manifest.isolation, "unsupported");
			assert.ok(rejected.manifest.residuals.some((r) => r.includes("%TEMP%")));
		} finally {
			rmSync(underTempIdu, { recursive: true, force: true });
		}

		// 1b. Fails closed when access_token expires in <30 min (prevents refresh inside isolated capsule)!
		const expiringHome = join(probeRoot, "expiring-home");
		mkdirSync(join(expiringHome, ".codex"), { recursive: true });
		writeFileSync(
			join(expiringHome, ".codex", "auth.json"),
			JSON.stringify({
				auth_mode: "chatgpt",
				tokens: { access_token: makeFakeJwt(Math.floor(Date.now() / 1000) + 300), refresh_token: "rt" },
			}),
			"utf8",
		);
		const expRejected = prepareWorkerCapsule({
			harness: "codex",
			runId: "r-exp",
			codexCapsuleProfile: "isolated_codex_home",
			codexCapsuleSessionKey: "sess-exp",
			homeDir: expiringHome,
			iduHome: fakeIduHome,
			requireCodexHomeOutsideTemp: true,
			requireCodexAuthLink: true,
		});
		assert.equal(expRejected.manifest.isolation, "unsupported");
		assert.ok(expRejected.manifest.residuals.some((r) => r.includes("<30m")));

		// 2. Prepares isolated CODEX_HOME outside %TEMP% with write-isolated refresh-stripped auth + optional read-only Engram compatibility!
		const cap = prepareWorkerCapsule({
			harness: "codex",
			runId: "r-iso-1",
			allowedMcps: ["engram", "idu-pi"],
			allowEngramWrite: false,
			codexCapsuleProfile: "isolated_codex_home",
			codexCapsuleSessionKey: "sess-iso-1",
			codexModelConfig: { model: "gpt-6.3-astra", effort: "medium", serviceTier: "fast" },
			codexWindowsSandboxMode: "unelevated",
			codexDisableOptionalConnectors: true,
			homeDir: fakeHome,
			iduHome: fakeIduHome,
			requireCodexHomeOutsideTemp: true,
			requireCodexAuthLink: true,
			preserveForResume: true,
		});
		assert.equal(cap.codexCapsuleProfile, "isolated_codex_home");
		assert.equal(cap.preserveCapsuleForResume, true);
		assert.equal(cap.codexAuthLinkMode, "scoped_readonly_no_refresh_token");
		assert.equal(cap.manifest.isolation, "stock_with_residuals", "MUST NOT declare certified before live exposure verification");
		assert.deepEqual(cap.manifest.deniedMcps, ["idu-pi"]);
		assert.deepEqual(cap.manifest.resolvedMcps, ["engram"]);
		assert.ok(cap.capsuleDir && cap.envOverrides.CODEX_HOME === cap.capsuleDir);

		// Verify WRITE ISOLATION (separate inode!), stripped refresh_token, null OPENAI_API_KEY, OS read-only enforcement, and restrictive rules only!
		const dstAuth = join(cap.capsuleDir!, "auth.json");
		assert.notEqual(statSync(srcAuth).ino, statSync(dstAuth).ino, "MUST NOT share physical inode with ~/.codex/auth.json");
		// Verify OS-level write denial (Windows NTFS icacls DACL + POSIX 0o400)!
		assert.throws(
			() => writeFileSync(dstAuth, '{"tampered":true}', "utf8"),
			/EPERM|EACCES/,
			"Scoped auth.json MUST reject direct writes at OS ACL/mode level",
		);
		const scopedParsed = JSON.parse(readFileSync(dstAuth, "utf8"));
		assert.equal(scopedParsed.OPENAI_API_KEY, null);
		assert.equal(scopedParsed.tokens.refresh_token, "");
		assert.equal(scopedParsed.tokens.access_token.length > 10, true);

		const mirroredRulesPath = join(cap.capsuleDir!, "rules", "mandatory-restrictive.rules");
		assert.equal(existsSync(mirroredRulesPath), true);
		const mirroredRules = readFileSync(mirroredRulesPath, "utf8");
		assert.ok(mirroredRules.includes('decision="forbidden"'));
		assert.equal(mirroredRules.includes('decision="allow"'), false, "Permissive user allow shortcuts must NOT be copied");

		// Verify generated config.toml disables codex_apps/plugins/agents, keeps workspace-write+never+windows.sandbox, and forces Engram read-only!
		const cfgToml = readFileSync(join(cap.capsuleDir!, "config.toml"), "utf8");
		assert.ok(cfgToml.includes('sandbox_mode = "workspace-write"'));
		assert.ok(cfgToml.includes('approval_policy = "never"'));
		assert.ok(cfgToml.includes('sandbox = "unelevated"'));
		assert.ok(cfgToml.includes("[agents]\nenabled = false"));
		assert.ok(cfgToml.includes("apps = false"));
		assert.ok(cfgToml.includes("plugins = false"));
		assert.ok(cfgToml.includes("remote_plugin = false"));
		assert.ok(cfgToml.includes("--tools="));

		// Verify isolated_codex_home strips --ignore-user-config while preserving subcommand -c overrides!
		const isoCfg = makeCodexConfig(probeRoot, fakeHome, {
			iduHome: fakeIduHome,
			codexCapsuleProfile: "isolated_codex_home",
			codexWindowsSandboxMode: "unelevated",
		});
		const extra = REAL_HARNESS_DRIVERS.codex.buildExtraCodexConfigOverrides!(isoCfg);
		const minimalCfg: IduConfig = {
			version: "2.4.0",
			oneOrchestratorRule: { enabled: true, allowRecursiveDelegation: false },
			defaultTimeoutMs: 60_000,
			maxConcurrentWorkers: 1,
			clis: {},
		};
		const built = buildWorkerArgs(
			{ harness: "codex", model: "gpt-6.3-astra", effort: "medium", permissions: "workspace", timeoutMs: 60_000 },
			"Fix bug",
			[],
			minimalCfg,
			{ stock: true, homeDir: fakeHome, capsuleCodexMcpOverrides: extra },
		);
		const transformed = REAL_HARNESS_DRIVERS.codex.transformBuiltArgs!(built.args, isoCfg);
		assert.equal(transformed.includes("--ignore-user-config"), false);
		assert.equal(transformed.includes("--dangerously-bypass-approvals-and-sandbox"), false);
		assert.equal(transformed.includes("--ignore-rules"), false);
		assert.ok(transformed.includes('sandbox_mode="workspace-write"'));
		assert.ok(transformed.includes('approval_policy="never"'));

		// Cleanup zero-wipes scoped auth.json and removes capsuleDir WITHOUT affecting original ~/.codex/auth.json!
		assert.equal(cleanupWorkerCapsule(cap.capsuleDir, fakeIduHome), true);
		assert.equal(existsSync(cap.capsuleDir!), false);
		assert.equal(existsSync(srcAuth), true);
		assert.equal(readFileSync(srcAuth, "utf8"), authContent);
	} finally {
		rmSync(probeRoot, { recursive: true, force: true });
	}
});

test("P02.1.2 Read-only Codex rollout reader extracts 6 deduplicated internal calls, firstCallCacheReuseRatio, effective policies, and structural context without storing raw prompts or credentials", async () => {
	// Sanitized structural replay of P02.1 RunId p02.1-dd38582-20261213-132624 rollout + injected duplicate cumulative frame!
	const lines = [
		{ type: "session_meta", timestamp: "2026-12-13T16:26:56.000Z", payload: { id: "01a2703a-9077-70a2-bd4e-f8b72524f938", cli_version: "0.177.3" } },
		{ type: "turn_context", timestamp: "2026-12-13T16:26:56.100Z", payload: { model: "gpt-6.3-astra", effort: "medium", service_tier: null, approval_policy: "on-request", sandbox_policy: { type: "read-only" } } },
		{ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "X".repeat(18141) }] } },
		{ type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: `<skills_instructions> ${"(a/SKILL.md) ".repeat(67)} </skills_instructions>` }] } },
		{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `# AGENTS.md instructions <!-- idu-pi:fleet --> ${"A".repeat(13100)}` }] } },
		{ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the bug in src/duration.mjs so node --test passes and reject zero or negative values with RangeError. Do not add dependencies." }] } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:02.626Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 17719, cached_input_tokens: 9600, cache_write_input_tokens: 0, output_tokens: 190, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 17719, output_tokens: 190 } }, rate_limits: { primary: { used_percent: 0, window_minutes: 300, resets_at: 1797197218 }, secondary: { used_percent: 6, window_minutes: 10080, resets_at: 1797690202 }, credits: { has_credits: false }, plan_type: "plus" } } },
		// Duplicate cumulative frame (MUST be skipped so calls/tokens are NOT double-counted!)
		{ type: "event_msg", timestamp: "2026-12-13T16:27:02.700Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 17719, cached_input_tokens: 9600, cache_write_input_tokens: 0, output_tokens: 190, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 17719, output_tokens: 190 } } } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:06.424Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 17954, cached_input_tokens: 17792, cache_write_input_tokens: 0, output_tokens: 140, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 35673, output_tokens: 330 } } } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:09.632Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 18138, cached_input_tokens: 18048, cache_write_input_tokens: 0, output_tokens: 86, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 53811, output_tokens: 416 } } } },
		{ type: "response_item", payload: { type: "custom_tool_call_output", output: '[{"type":"input_text","text":"{\\"server\\":\\"codex_apps\\"}"}]' } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:13.053Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 18301, cached_input_tokens: 18176, cache_write_input_tokens: 0, output_tokens: 108, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 72112, output_tokens: 524 } } } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:15.251Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 29355, cached_input_tokens: 18304, cache_write_input_tokens: 0, output_tokens: 66, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 101467, output_tokens: 590 } } } },
		{ type: "event_msg", timestamp: "2026-12-13T16:27:18.059Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 29480, cached_input_tokens: 29312, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 0 }, total_token_usage: { input_tokens: 130947, output_tokens: 640 } } } },
	];

	const parsed = parseCodexRolloutJsonl(lines.map((l) => JSON.stringify(l)).join("\n"));
	assert.equal(parsed.sessionId, "01a2703a-9077-70a2-bd4e-f8b72524f938");
	assert.equal(parsed.cliVersion, "0.177.3");
	assert.equal(parsed.internalModelCallsObserved, 6, "Duplicate cumulative frame MUST be deduplicated (6 calls, not 7)");
	assert.equal(parsed.internalModelCallsCertainty, "rollout_exact");
	assert.equal(parsed.aggregatedTokens.inputTokens, 130947);
	assert.equal(parsed.aggregatedTokens.cachedInputTokens, 111232);
	assert.equal(parsed.aggregatedTokens.outputTokens, 640);
	assert.equal(parsed.aggregatedTokens.grossTokens, 131587);
	assert.equal(parsed.aggregatedTokens.newTokens, 20355);
	assert.equal(parsed.aggregatedTokens.aggregateCacheReuseRatio, 0.8494);
	assert.equal(parsed.firstCallCacheReuseRatio, 0.5418);
	// Call #5 observed input increment (29355 - 18301 = 11054) reported strictly as observed delta, NOT causal claim!
	assert.equal(parsed.perCallTokens[4].observedInputDeltaFromPreviousCall, 11054);
	assert.equal(parsed.effectivePolicies.sandboxPolicy, "read-only");
	assert.equal(parsed.effectivePolicies.approvalPolicy, "on-request");
	assert.equal(parsed.effectivePolicies.observedServiceTier, null);
	assert.equal(parsed.effectiveContext.rawContentStored, false);
	assert.equal(parsed.effectiveContext.loadedSkillRefsCount, 67);
	assert.equal(parsed.effectiveContext.loadedIduPiFleetInstructions, true);
	assert.equal(parsed.effectiveContext.loadedEngramInstructions, false);
	assert.equal(parsed.effectiveContext.codexAppsObservedInOutputs, true);
	assert.equal(parsed.effectiveContext.userTaskPromptChars, 130);
	assert.ok(parsed.notes.some((n) => n.includes("Deduplicated 1")));

	// Verify end-to-end integration with CodexRealStockExecutorAdapter (preserving isolated capsule for resume & inspecting rollout)!
	const dir = mkdtempSync(join(tmpdir(), "p0212-rollout-e2e-"));
	try {
		const fakeHome = join(dir, "home");
		const fakeIduHome = join(dir, "idu");
		mkdirSync(join(fakeHome, ".codex"), { recursive: true });
		mkdirSync(fakeIduHome, { recursive: true });
		writeFileSync(join(fakeHome, ".codex", "auth.json"), '{"auth_mode":"chatgpt"}', "utf8");

		const threadId = "01a2703a-9077-70a2-bd4e-f8b72524f938";
		// Simulated child writes a valid rollout inside process.env.CODEX_HOME/sessions/2026/12/13/ and emits stdout JSONL.
		const fakeScript = `
			const fs = require("node:fs");
			const path = require("node:path");
			const sessDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "13");
			fs.mkdirSync(sessDir, { recursive: true });
			const rollout = [
				JSON.stringify({ type: "session_meta", payload: { id: "${threadId}", cli_version: "0.177.3" } }),
				JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.3-astra", effort: "medium", service_tier: null, approval_policy: "never", sandbox_policy: { type: "workspace-write" } } }),
				JSON.stringify({ type: "event_msg", timestamp: "2026-12-13T16:30:01Z", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 5000, cached_input_tokens: 2500, output_tokens: 100 }, total_token_usage: { input_tokens: 5000, output_tokens: 100 } } } }),
			].join("\\n") + "\\n";
			fs.writeFileSync(path.join(sessDir, "rollout-2026-12-13T13-30-00-${threadId}.jsonl"), rollout, "utf8");
			console.log(JSON.stringify({ type: "thread.started", thread_id: "${threadId}" }));
			console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, cached_input_tokens: 2500, output_tokens: 100 } }));
		`;
		let q = 0;
		const adapter = new CodexRealStockExecutorAdapter(
			makeCodexConfig(dir, fakeHome, {
				iduHome: fakeIduHome,
				codexCapsuleProfile: "isolated_codex_home",
				codexWindowsSandboxMode: "unelevated",
				requireCodexHomeOutsideTemp: false,
				requireCodexAuthLink: true,
				nowMsFn: () => Date.parse("2026-12-13T16:30:01.000Z"),
				quotaReader: async () => {
					q += 1;
					return q === 1
						? makeQuotaSnapshot({ rem5h: 100, remWeek: 94, capturedAt: "2026-12-13T16:30:00.000Z", resets5h: "2026-12-13T21:30:00.000Z" })
						: makeQuotaSnapshot({ rem5h: 99, remWeek: 94, capturedAt: "2026-12-13T16:30:05.000Z", resets5h: "2026-12-13T21:30:04.000Z" });
				},
				testCommandOverride: { command: process.execPath, args: ["-e", fakeScript] },
			}),
		);

		const res = await adapter.execute(makeCodexPlan({ sessionId: "sess-rollout-1" }));
		assert.equal(res.ok, true);
		assert.equal(res.codexCapsuleProfile, "isolated_codex_home");
		assert.equal(res.observedModelInferences, 1);
		assert.equal(res.inferenceCountSemantics, "exact_provider_calls");
		assert.equal(res.firstStepCacheReuseRatio, 0.5);
		assert.equal(res.effectivePolicies?.sandboxPolicy, "workspace-write");
		assert.equal(res.effectivePolicies?.approvalPolicy, "never");
		assert.equal(res.effectivePolicies?.observedServiceTier, null);
		assert.equal(res.quotaDelta?.attributionStatus, "idle_window_anchored_concurrent_possible");
		assert.equal(res.quotaDelta?.window5hPp, 1);
		assert.equal(adapter.auditLog[0].capsulePreservedForResume, true);
		const preservedDir = adapter.getPreservedCapsuleDir("sess-rollout-1");
		assert.ok(preservedDir && existsSync(preservedDir), "Isolated CODEX_HOME MUST stay preserved for resume turns");
		assert.equal(adapter.cleanupSessionCapsule("sess-rollout-1"), true);
		assert.equal(existsSync(preservedDir!), false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P02.1.3 RFC 9562 UUIDv7 validation in isUuid() accepts v1-v8 (including real Codex UUIDv7) without weakening RFC variant bits or rejecting aliasToUuid", () => {
	// Real Codex UUIDv7 observed in P02.1.2 RunId p02.1.2-67a30ea-20261213-141301
	assert.equal(isUuid("01a27065-1c30-7543-b075-77037ddec0c2"), true);
	// Real Codex UUIDv7 observed in P02.1 RunId p02.1-dd38582-20261213-132624
	assert.equal(isUuid("01a2703a-9077-70a2-bd4e-f8b72524f938"), true);
	// RFC versions 1..8 with valid variants 8/9/a/b
	for (const ver of ["1", "2", "3", "4", "5", "6", "7", "8"]) {
		for (const variant of ["8", "9", "a", "b", "A", "B"]) {
			assert.equal(
				isUuid(`0194f2a4-7b1d-${ver}d2c-${variant}a51-6e3a2c4b9e11`),
				true,
				`Expected valid UUIDv${ver} variant ${variant}`,
			);
		}
	}
	// Invalid versions (0, 9, f) MUST be rejected!
	assert.equal(isUuid("0194f2a4-7b1d-0d2c-8a51-6e3a2c4b9e11"), false);
	assert.equal(isUuid("0194f2a4-7b1d-9d2c-8a51-6e3a2c4b9e11"), false);
	assert.equal(isUuid("0194f2a4-7b1d-fd2c-8a51-6e3a2c4b9e11"), false);
	// Invalid RFC variant nibble (0..7, c..f) MUST STILL be rejected (variant check NOT weakened)!
	for (const badVar of ["0", "1", "7", "c", "d", "e", "f"]) {
		assert.equal(
			isUuid(`01a27065-1c30-7543-${badVar}075-77037ddec0c2`),
			false,
			`Expected invalid variant ${badVar} rejected`,
		);
	}
	// Malformed / wrong harness / empty strings MUST be rejected!
	assert.equal(isUuid("ses_d9010b283ffesJ07X8f80j4dz1"), false);
	assert.equal(isUuid(""), false);
	assert.equal(isUuid("01a27065-1c30-7543-b075-77037ddec0c"), false);
	assert.equal(isUuid("01a27065-1c30-7543-b075-77037ddec0c2-extra"), false);
	// Deterministic aliasToUuid stays valid and idempotent for UUIDv7!
	assert.equal(aliasToUuid("01a27065-1c30-7543-b075-77037ddec0c2"), "01a27065-1c30-7543-b075-77037ddec0c2");
	assert.equal(isUuid(aliasToUuid("my-readable-alias")), true);
});
