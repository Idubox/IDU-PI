import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerArgs } from "../src/cmdline.js";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import {
	buildP02ContinuityMatrixSpec,
	describeIduPiReusableContinuityAndMemoryArchitecture,
	P02_1_PROVISIONAL_CODEX_BUDGET,
} from "../src/poda/canary-p02.js";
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
import type { IduConfig, QuotaSnapshot } from "../src/types.js";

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

		const codexCfg = makeCodexConfig(dir, dir);
		const extraOverrides = REAL_HARNESS_DRIVERS.codex.buildExtraCodexConfigOverrides!(codexCfg);
		assert.deepEqual(extraOverrides, ['service_tier="fast"']);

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
			"P02.1 Correction #1: --dangerously-bypass-approvals-and-sandbox MUST be eliminated",
		);
		assert.deepEqual(safeArgs.slice(0, 5), [
			"--sandbox",
			"workspace-write",
			"--ask-for-approval",
			"never",
			"exec",
		]);
		assert.ok(safeArgs.includes("--ignore-user-config"));
		assert.equal(
			safeArgs.includes("--ignore-rules"),
			false,
			"Must NOT force --ignore-rules unconditionally (would strip mandatory project execpolicy .rules)",
		);
		assert.ok(safeArgs.includes('service_tier="fast"'));
		assert.ok(safeArgs.includes('model_reasoning_effort="medium"'));
		assert.ok(safeArgs.includes("gpt-6.3-astra"));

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
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
