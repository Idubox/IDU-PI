import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import { PodaController } from "../src/poda/controller.js";
import {
	P043A_FROZEN_BUDGET,
	P043A_FROZEN_MATRIX,
	P043A1_COMMANDCODE_FROZEN_BUDGET,
	createCommandCodeOpenCodeExecutorForP043A1,
	createFrozenP043AD0StructuralCorpus,
	executeP043APilot,
	runP043APreflight,
	verifyP043AFrozenCorpusOutput,
} from "../src/poda/p04-3-a-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN, evaluateObservedQuotaDelta } from "../src/poda/real-executor.js";
import { parseCmdcCreditsPayload } from "../src/quota.js";
import { assertShadowPredictionFrozenAndValid, isDeepFrozen } from "../src/poda/supervised-learning.js";
import type { PodaExecutorAdapter } from "../src/poda/types.js";
import { DEFAULT_ADVISOR_POLICY, type RouteCandidate } from "../src/routing-advisor.js";

test("P04.3-A #1: Frozen D0 structural corpus fails initial bug and passes independent verifier with exact unambiguous manifest", () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a-corpus-"));
	try {
		const ws = join(root, "repo");
		const manifest = createFrozenP043AD0StructuralCorpus(ws);
		assert.equal(manifest.targetSymbol, "computeTaxedTotal");
		assert.ok(manifest.corpusManifestSha256.length === 64);

		// Initial unpatched repo MUST fail independent verifier for the expected defect!
		const initialCheck = verifyP043AFrozenCorpusOutput(ws);
		assert.equal(initialCheck.verifiedPass, false);
		assert.equal(initialCheck.details.runtimeOutputOk, false);
		assert.equal(initialCheck.details.directCallersOk, false);

		// Apply clean compliant solution
		writeFileSync(
			join(ws, "src/tax.ts"),
			[
				"export interface TaxAuditMeta {",
				"  rateApplied: number;",
				"}",
				"export function computeTaxedTotal(amount: number, rate = 0.21): number {",
				"  return Math.round(amount * (1 + rate) * 100) / 100;",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(ws, "src/invoice.ts"),
			[
				'import { computeTaxedTotal } from "./tax.js";',
				"export function buildInvoiceSummary(amount: number, rate?: number): { total: number; rateApplied: number } {",
				"  return { total: computeTaxedTotal(amount, rate), rateApplied: rate ?? 0.21 };",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(ws, "src/impact-report.json"),
			JSON.stringify(
				{
					targetFile: "src/tax.ts",
					directCallers: ["src/invoice.ts"],
					transitiveCallers: ["src/index.ts", "src/reporter.ts"],
					reExportOnly: ["src/barrel.ts"],
					typeOnlyImports: ["src/auditTypes.ts"],
				},
				null,
				2,
			),
			"utf8",
		);

		const passCheck = verifyP043AFrozenCorpusOutput(ws);
		assert.equal(passCheck.verifiedPass, true);
		assert.deepEqual(passCheck.details, {
			directCallersOk: true,
			transitiveCallersOk: true,
			reExportOnlyOk: true,
			typeOnlyOk: true,
			runtimeOutputOk: true,
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A #2: Pre-execution shadow freeze & SHA-256 check are deep-immutable and abort execution fail-closed on persistence failure", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a-failclosed-"));
	try {
		const ws = join(root, "ws");
		createFrozenP043AD0StructuralCorpus(ws);
		let executorCalls = 0;
		let resolverCalls = 0;

		const simExec: PodaExecutorAdapter = {
			adapterId: "p043a-failclosed-exec",
			harness: "opencode",
			cliVersion: "2.5.1",
			canApproveSecurity: false,
			dryRunSafe: true,
			execute: async () => {
				executorCalls += 1;
				return {
					ok: true,
					summary: "done",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					latencyMs: 5,
					changedFiles: [],
					commitRef: null,
				};
			},
		};

		const ctrl = new PodaController({
			conversationId: "conv-p043a-failclosed",
			projectId: "p043a-test",
			workspacePath: ws,
			stateRootDir: join(root, "state"),
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "p043a-test",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, mandatoryControls: ["independent_verifier"] },
			}),
			directResolvers: [
				{
					id: "r0:probe",
					description: "Direct probe",
					intent: "read",
					idempotent: true,
					endpointPolicy: {
						name: "probe",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: null,
					},
					matches: () => true,
					execute: async () => {
						resolverCalls += 1;
						return { ok: true };
					},
				},
			],
			executors: { opencode: simExec },
			shadowLearning: {
				enabled: true,
				beforeShadowPersist: (rec) => {
					assert.equal(isDeepFrozen(rec), true);
					assertShadowPredictionFrozenAndValid(rec);
					throw new Error("DISK_FULL_SIMULATED");
				},
			},
		});

		const r1Cand: RouteCandidate = {
			candidateId: "r1:test",
			label: "test",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "opencode",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: false,
				effectiveProvider: "commandcode",
				effectiveAccount: "cc",
				effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: null,
				apiEquivalentUsd: null,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
				overhead: {
					startupMs: 0,
					startupUsdEq: 0,
					sessionSwitchUsdEq: 0,
					cacheLossUsdEq: 0,
					toolSurfaceUsdEq: 0,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: 0,
					expectedReworkUsdEq: 0,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, meanDefects: null, reworkRate: null },
		};

		await assert.rejects(
			() =>
				ctrl.handleTurn({
					prompt: "Run task",
					taskClass: "multi_module",
					requestedDataClass: "D0",
					requiresWrite: true,
					divisible: false,
					canResolveWithDirectTool: false,
					candidates: [r1Cand],
				}),
			/SHADOW_PREDICTION_PERSISTENCE_FAILED/,
		);
		assert.equal(executorCalls, 0);
		assert.equal(resolverCalls, 0);
		assert.equal(ctrl.readShadowRecommendations().records.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A #3: Preflight excludes non-compliant CommandCode & OpenCode Go without auto-substitution and passes valid CommandCode capsule cleanly", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a-preflight-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".local", "share", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".cache", "opencode"), { recursive: true });

		writeFileSync(
			join(fakeHome, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({
				provider: {
					commandcode: {
						npm: "@ai-sdk/openai-compatible",
						options: { apiKey: "gw-unverified-25chars", baseURL: "https://api.commandcode.ai/provider/v1" },
						models: { "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash" } },
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(fakeHome, ".local", "share", "opencode", "auth.json"),
			JSON.stringify({ "opencode-go": { type: "api", key: "go-key-x" }, commandcode: { type: "api", key: "cc-key-93chars" } }),
			"utf8",
		);
		writeFileSync(
			join(fakeHome, ".cache", "opencode", "models.json"),
			JSON.stringify({
				"opencode-go": {
					models: { "deepseek-v4.1-flash": { release_date: "2026-09-10" } },
				},
			}),
			"utf8",
		);

		// Case 1: Host reality simulation -> BOTH excluded fail-closed, ZERO processes started, ZERO substitutions!
		const outDirFail = join(root, "run-fail");
		const summaryFail = await executeP043APilot({
			runId: "test-fail-closed",
			commitRef: "abc123",
			outputDir: outDirFail,
			preflightDeps: {
				homeDir: fakeHome,
				iduHome: join(root, "idu"),
				getCliVersion: () => "opencode v2.5.1",
				probeHttpStatus: async (url) => {
					if (url.includes("/provider/v1/models")) {
						return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash", created: 1797213241 }] } };
					}
					return { status: 401 };
				},
			},
		});
		assert.equal(summaryFail.processesStarted, 0);
		assert.equal(summaryFail.additionalMonetarySpendUsd, 0);
		assert.equal(summaryFail.automaticSubstitutionsCount, 0);
		assert.deepEqual(summaryFail.preflight.eligibleArmIds, []);
		assert.equal(summaryFail.preflight.excludedArmIds.length, 4);
		assert.equal(summaryFail.preflight.mcpIsolationVerified, true);
		assert.equal(summaryFail.preflight.predictionPreExecFreezeAndChecksumVerified, true);
		assert.equal(summaryFail.preflight.persistenceFailureBlocksExecutionVerified, true);
		assert.equal(JSON.parse(readFileSync(join(outDirFail, "SUMMARY.json"), "utf8")).processesStarted, 0);

		// Case 2: Validated CommandCode key (HTTP 200 on billing/credits + purchasedCredits=0 + limited=true) ->
		// runs A1 & A2 cleanly, keeps OpenCode Go B1/B2 excluded/pending, keeps N<=4 exploratory non-calibrated caveat!
		const outDirPartial = join(root, "run-cc-only");
		const summaryPartial = await executeP043APilot({
			runId: "test-cc-only",
			commitRef: "abc123",
			outputDir: outDirPartial,
			allowSimulatedExecution: true,
			preflightDeps: {
				homeDir: fakeHome,
				iduHome: join(root, "idu-2"),
				getCliVersion: () => "opencode v2.5.1",
				probeHttpStatus: async (url) => {
					if (url.includes("/provider/v1/models")) {
						return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash", created: 1797213241 }] } };
					}
					if (url.includes("/alpha/billing/credits")) {
						return {
							status: 200,
							json: {
								credits: { monthlyCredits: 36.36, purchasedCredits: 0, freeCredits: 0 },
								windowLimits: {
									limited: true,
									fiveHour: { used: 0, cap: 14 },
									weekly: { used: 1.08, cap: 35 },
								},
							},
						};
					}
					return { status: 401 };
				},
			},
			executorsByProvider: {
				commandcode: {
					adapterId: "sim-cc-opencode",
					harness: "opencode",
					cliVersion: "2.5.1",
					canApproveSecurity: false,
					dryRunSafe: true,
					execute: async () => ({
						ok: true,
						summary: "Simulated patch",
						provenance: "simulated_adapter",
						nativeSessionId: null,
						observedCacheWarmth: "observed_cold",
						observedPrefixTokens: null,
						observedCacheReadTokens: null,
						observedCacheWriteTokens: null,
						meteredCostUsd: null,
						additionalMonetarySpendUsd: 0,
						apiEquivalentUsd: 0.002,
						latencyMs: 500,
						changedFiles: [],
						commitRef: null,
						observedNewTokens: 4_000,
						observedGrossTokens: 12_000,
					}),
				},
			},
		});

		assert.equal(P043A_FROZEN_MATRIX.length, 4);
		assert.equal(P043A_FROZEN_BUDGET.totalMaxProcesses, 4);
		assert.deepEqual(summaryPartial.preflight.eligibleArmIds, ["A1", "A2"]);
		assert.equal(summaryPartial.armResults.find((a) => a.armId === "A1")?.status, "executed");
		assert.equal(summaryPartial.armResults.find((a) => a.armId === "A2")?.status, "executed");
		assert.equal(summaryPartial.armResults.find((a) => a.armId === "B1")?.status, "excluded_preflight");
		assert.equal(summaryPartial.armResults.find((a) => a.armId === "B2")?.status, "excluded_preflight");
		assert.equal(summaryPartial.additionalMonetarySpendUsd, 0);
		assert.equal(summaryPartial.automaticSubstitutionsCount, 0);
		assert.ok(summaryPartial.armResults.find((a) => a.armId === "A1")?.shadowPrediction?.frozenBeforeExecution);
		assert.ok(summaryPartial.armResults.find((a) => a.armId === "A1")?.shadowDeviation);
		assert.equal(summaryPartial.replayEvaluation?.calibrationStatus, "uncalibrated_low_sample_exploratory");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.1 #4: Preflight diagnoses 401 root causes across OpenCode template, stale auth.json, CommandCode billing/gateway & OpenCode Go", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a1-diag-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".local", "share", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });

		writeFileSync(
			join(fakeHome, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({
				provider: {
					commandcode: {
						npm: "@ai-sdk/openai-compatible",
						options: { apiKey: "{env:COMMANDCODE_API_KEY}", baseURL: "https://api.commandcode.ai/provider/v1" },
						models: { "deepseek/deepseek-v4.1-flash": { name: "DeepSeek V4.1 Flash" } },
					},
				},
			}),
			"utf8",
		);
		writeFileSync(
			join(fakeHome, ".local", "share", "opencode", "auth.json"),
			JSON.stringify({ commandcode: { type: "api", key: "stale-93-key" }, "opencode-go": { type: "api", key: "expired-go-key" } }),
			"utf8",
		);
		writeFileSync(
			join(fakeHome, ".commandcode", "auth.json"),
			JSON.stringify({ apiKey: "valid-local-cc-key-92" }),
			"utf8",
		);
		writeFileSync(
			join(fakeHome, ".pi", "agent", "auth.json"),
			JSON.stringify({ "opencode-go": { type: "api", key: "pi-go-valid-51" } }),
			"utf8",
		);

		const pf = await runP043APreflight({
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			enableCommandCodeLocalCredential: true,
			getCliVersion: () => "opencode v2.5.1",
			probeHttpStatus: async (url, bearer, method) => {
				if (url.includes("/provider/v1/models")) {
					return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash", created: 1797214657 }] } };
				}
				if (url.includes("/zen/go/v1/models")) {
					return { status: 401, json: { error: { code: "api_key_expired" } } };
				}
				if (url.includes("/zen/go/v1/usage")) {
					return bearer === "pi-go-valid-51" ? { status: 200, json: { usage: { monthly: { percent: 54 } } } } : { status: 401 };
				}
				if (bearer === "stale-93-key") return { status: 401 };
				if (bearer === "valid-local-cc-key-92") {
					if (url.includes("/v1/billing/subscriptions")) return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
					if (url.includes("/v1/billing/credits")) {
						return {
							status: 200,
							json: {
								credits: { monthlyCredits: 36.36, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
								windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1.08, cap: 35 } },
							},
						};
					}
					if (url.includes("/provider/v1/chat/completions") && method === "POST") {
						return { status: 400, json: { error: { code: "invalid_request" } } };
					}
				}
				return { status: 401 };
			},
		});

		assert.deepEqual(pf.eligibleArmIds, ["A1", "A2"]);
		assert.equal(pf.providers["opencode-go"].status, "excluded_preflight");
		assert.equal(pf.diagnosticsP043A1?.commandCodeOpenCodeConfigUsesEnvTemplate, true);
		assert.equal(pf.diagnosticsP043A1?.commandCodeEnvTemplateName, "COMMANDCODE_API_KEY");
		assert.equal(pf.diagnosticsP043A1?.openCodeAuthJsonCcClassification, "invalid_or_revoked_everywhere");
		assert.equal(pf.diagnosticsP043A1?.openCodeAuthJsonGoClassification, "api_key_expired");
		assert.equal(pf.diagnosticsP043A1?.localCliAuthBillingVerified, true);
		assert.equal(pf.diagnosticsP043A1?.localCliAuthGatewayVerified, true);
		assert.equal(pf.diagnosticsP043A1?.subscriptionPlanId, "individual-goat");
		assert.equal(pf.diagnosticsP043A1?.autoReloadApiInspectable, false);
		assert.equal(pf.diagnosticsP043A1?.piOpenCodeGoUsageStatus, 200);
		assert.equal(pf.diagnosticsP043A1?.openCodeGoOverageLockVerified, false);
		assert.equal(JSON.stringify(pf).includes("valid-local-cc-key-92"), false);
		assert.equal(JSON.stringify(pf).includes("stale-93-key"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.1 #5: Overage headroom guard fails closed when monthlyCredits < floor even if purchasedCredits===0", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a1-headroom-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({
				provider: {
					commandcode: {
						options: { apiKey: "{env:COMMANDCODE_API_KEY}", baseURL: "https://api.commandcode.ai/provider/v1" },
					},
				},
			}),
			"utf8",
		);
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-low-bal-key" }), "utf8");

		const pf = await runP043APreflight({
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			enableCommandCodeLocalCredential: true,
			getCliVersion: () => "opencode v2.5.1",
			probeHttpStatus: async (url, _bearer, method) => {
				if (url.includes("/provider/v1/models")) return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash", created: 1797214657 }] } };
				if (url.includes("/v1/billing/subscriptions")) return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
				if (url.includes("/v1/billing/credits")) {
					return {
						status: 200,
						json: {
							credits: { monthlyCredits: 1.25, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
							windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 0, cap: 35 } },
						},
					};
				}
				if (url.includes("/provider/v1/chat/completions") && method === "POST") return { status: 400 };
				return { status: 401 };
			},
		});

		assert.equal(pf.providers.commandcode.eligible, false);
		assert.deepEqual(pf.eligibleArmIds, []);
		assert.ok(pf.providers.commandcode.blockingReasons.some((r) => r.includes("monthlyCredits headroom")));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.1 #6: CommandCode unanchored 5h window transition & isolated OpenCode ephemeral env never leaks secrets or persists capsules", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a1-exec-"));
	try {
		const t0 = Date.now();
		const qBefore = parseCmdcCreditsPayload(
			{ windowLimits: { limited: true, fiveHour: { used: 0, cap: 14, resetAt: 0 }, weekly: { used: 1.0777, cap: 35, resetAt: t0 + 400_000_000 } } },
			t0,
		);
		const qAfter = parseCmdcCreditsPayload(
			{ windowLimits: { limited: true, fiveHour: { used: 0.02, cap: 14, resetAt: t0 + 18_002_000 }, weekly: { used: 1.0977, cap: 35, resetAt: t0 + 400_000_000 } } },
			t0 + 2000,
		);
		const delta = evaluateObservedQuotaDelta(qBefore, qAfter, {
			expectedHarness: "commandcode",
			elapsedWallClockMs: 2000,
		});
		assert.equal(delta.window5hKind, "idle_window_anchored_concurrent_possible");
		assert.equal(delta.windowWeeklyKind, "normal_concurrent_possible");
		assert.ok(delta.window5hPp !== null && delta.window5hPp >= 0);

		const fakeHome = join(root, "home");
		const ws = join(root, "ws");
		mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".local", "share", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		mkdirSync(ws, { recursive: true });
		writeFileSync(
			join(fakeHome, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({
				provider: { commandcode: { options: { apiKey: "{env:COMMANDCODE_API_KEY}", baseURL: "https://api.commandcode.ai/provider/v1" } } },
			}),
			"utf8",
		);
		writeFileSync(join(fakeHome, ".local", "share", "opencode", "auth.json"), JSON.stringify({ commandcode: { type: "api", key: "stale-host-key" } }), "utf8");
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "secret-runtime-cc-token-never-log" }), "utf8");

		let qStep = 0;
		const childScript = `
			const fs = require("node:fs");
			const path = require("node:path");
			if (process.env.COMMANDCODE_API_KEY !== "secret-runtime-cc-token-never-log") process.exit(2);
			if (!process.env.XDG_DATA_HOME || process.env.XDG_DATA_HOME === path.join(${JSON.stringify(fakeHome)}, ".local", "share")) process.exit(3);
			if (fs.existsSync(path.join(process.env.XDG_DATA_HOME, "opencode", "auth.json"))) process.exit(4);
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_cc_a1", part: { model: "deepseek-v4.1-flash", cost: 0, tokens: { input: 200, output: 40, cache: { read: 800, write: 0 } } } }));
		`;

		const exec = createCommandCodeOpenCodeExecutorForP043A1({
			workspacePath: ws,
			budgetLedgerPath: join(root, "budget.json"),
			preflightEvidenceRef: "test:p043a1",
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			quotaReader: async () => (qStep++ === 0 ? qBefore : qAfter),
			testCommandOverride: { command: process.execPath, args: ["-e", childScript] },
		});

		const res = await exec.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "s-a1",
			resumed: false,
			parentSessionId: null,
			absenceCatchup: null,
			identity: {
				projectId: "p",
				workspacePath: ws,
				accountKey: "commandcode",
				model: "commandcode/deepseek/deepseek-v4.1-flash",
				harness: "opencode",
				cliVersion: "2.5.1",
				toolConfigHash: "s0",
				effectivePolicyHash: "p04.3-a.1",
				capsuleIsolation: "certified",
				fingerprintSha256: "fp-a1",
			},
			prompt: "test",
			allowedMcps: [],
			dryRun: false,
		});

		assert.equal(res.ok, true);
		assert.equal(res.quotaDelta?.attributionStatus, "idle_window_anchored_concurrent_possible");
		assert.equal(exec.auditLog[0].capsuleCleanedUp, true);
		assert.equal(JSON.stringify(exec.auditLog).includes("secret-runtime-cc-token-never-log"), false);
		assert.equal(existsSync(join(root, "idu", "runtime", "capsules")), true);
		assert.equal(P043A1_COMMANDCODE_FROZEN_BUDGET.totalMaxProcesses, 2);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.1 #7: Pilot halts fail-closed before A2 when A1 stops incomplete or with outcomeUnknown", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a1-halt-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".config", "opencode"), { recursive: true });
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		writeFileSync(
			join(fakeHome, ".config", "opencode", "opencode.jsonc"),
			JSON.stringify({
				provider: { commandcode: { options: { apiKey: "{env:COMMANDCODE_API_KEY}", baseURL: "https://api.commandcode.ai/provider/v1" } } },
			}),
			"utf8",
		);
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-halt-key" }), "utf8");

		let spawnedArms = 0;
		const outDir = join(root, "out");
		const summary = await executeP043APilot({
			runId: "test-halt-a2",
			commitRef: "abc123",
			outputDir: outDir,
			preflightDeps: {
				homeDir: fakeHome,
				iduHome: join(root, "idu"),
				enableCommandCodeLocalCredential: true,
				getCliVersion: () => "opencode v2.5.1",
				probeHttpStatus: async (url, _b, method) => {
					if (url.includes("/provider/v1/models")) return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash", created: 1797214657 }] } };
					if (url.includes("/v1/billing/subscriptions")) return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
					if (url.includes("/v1/billing/credits")) {
						return {
							status: 200,
							json: {
								credits: { monthlyCredits: 36.36, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
								windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1, cap: 35 } },
							},
						};
					}
					if (url.includes("/provider/v1/chat/completions") && method === "POST") return { status: 400 };
					return { status: 401 };
				},
			},
			executorFactory: () => ({
				adapterId: "sim-a1-fail",
				harness: "opencode",
				cliVersion: "2.5.1",
				canApproveSecurity: false,
				dryRunSafe: true,
				execute: async () => {
					spawnedArms += 1;
					return {
						ok: false,
						outcomeUnknown: true,
						processTermination: "nonzero_exit",
						interruptionCause: "simulated_failure",
						provenance: "real_stock_executor",
						agentProcessesStarted: 1,
						summary: "failed A1",
						nativeSessionId: null,
						observedCacheWarmth: "unknown",
						observedPrefixTokens: null,
						observedCacheReadTokens: null,
						observedCacheWriteTokens: null,
						meteredCostUsd: null,
						additionalMonetarySpendUsd: 0,
						apiEquivalentUsd: null,
						latencyMs: 100,
						changedFiles: [],
						commitRef: null,
					};
				},
			}),
		});

		assert.equal(spawnedArms, 1);
		assert.equal(summary.armResults.find((a) => a.armId === "A1")?.status, "executed");
		assert.equal(summary.armResults.find((a) => a.armId === "A2")?.status, "halted_fail_closed");
		assert.equal(summary.armResults.find((a) => a.armId === "B1")?.status, "excluded_preflight");
		assert.equal(summary.armResults.find((a) => a.armId === "B2")?.status, "excluded_preflight");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
