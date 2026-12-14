import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	P043A2_FROZEN_MATRIX,
	P043A2_PI_FROZEN_BUDGET,
	createCommandCodePiExecutorForP043A2,
	executeP043A2PiPilot,
	runP043A2PiPreflight,
} from "../src/poda/p04-3-a-2-pi-pilot.js";
import { EXPLICIT_LIVE_AUTH_TOKEN } from "../src/poda/real-executor.js";
import { parseCmdcCreditsPayload } from "../src/quota.js";
import { readExperienceRecords } from "../src/routing-advisor.js";

test("P04.3-A.2 #1: Pi isolated capsule strips foreign API keys, omits auth.json/AGENTS.md, validates turn_end telemetry & records startup/first-event latencies", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a2-cap-"));
	const prevGemini = process.env.GEMINI_API_KEY;
	process.env.GEMINI_API_KEY = "foreign-gemini-key-must-be-stripped";
	try {
		const fakeHome = join(root, "home");
		const ws = join(root, "ws");
		mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		mkdirSync(ws, { recursive: true });
		writeFileSync(join(fakeHome, ".pi", "agent", "AGENTS.md"), "GLOBAL SECRET INSTRUCTIONS", "utf8");
		writeFileSync(join(fakeHome, ".pi", "agent", "auth.json"), JSON.stringify({ google: { key: "x" } }), "utf8");
		writeFileSync(
			join(fakeHome, ".pi", "agent", "models.json"),
			JSON.stringify({
				providers: {
					commandcode: {
						baseUrl: "https://api.commandcode.ai/provider/v1",
						api: "openai-completions",
						models: [{ id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", input: ["text"], reasoning: false, contextWindow: 128000, maxTokens: 32000 }],
					},
				},
			}),
			"utf8",
		);
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "secret-pi-cc-token-never-log" }), "utf8");

		const t0 = Date.now();
		const qBefore = parseCmdcCreditsPayload({ windowLimits: { limited: true, fiveHour: { used: 0, cap: 14, resetAt: 0 }, weekly: { used: 1, cap: 35, resetAt: t0 + 300_000_000 } } }, t0);
		const qAfter = parseCmdcCreditsPayload({ windowLimits: { limited: true, fiveHour: { used: 0.01, cap: 14, resetAt: t0 + 18_001_000 }, weekly: { used: 1.01, cap: 35, resetAt: t0 + 300_000_000 } } }, t0 + 1000);
		let qCall = 0;

		const childScript = `
			const fs = require("node:fs");
			const path = require("node:path");
			const dir = process.env.PI_CODING_AGENT_DIR;
			if (!dir) process.exit(2);
			if (process.env.COMMANDCODE_API_KEY !== "secret-pi-cc-token-never-log") process.exit(3);
			if (process.env.GEMINI_API_KEY) process.exit(4);
			if (fs.existsSync(path.join(dir, "auth.json"))) process.exit(5);
			if (fs.existsSync(path.join(dir, "AGENTS.md"))) process.exit(6);
			const models = JSON.parse(fs.readFileSync(path.join(dir, "models.json"), "utf8"));
			if (models.providers.commandcode.apiKey !== "$COMMANDCODE_API_KEY") process.exit(7);
			console.log(JSON.stringify({ type: "session", id: "pi_sess_01" }));
			console.log(JSON.stringify({ type: "tool_execution_start", toolName: "read", args: { path: "src/tax.ts" } }));
			console.log(JSON.stringify({
				type: "turn_end",
				message: {
					role: "assistant",
					provider: "commandcode",
					model: "deepseek/deepseek-v4.1-flash",
					usage: { input: 300, output: 120, cacheRead: 900, cacheWrite: 0, totalTokens: 1320, cost: { total: 0, totalFromProvider: false } }
				},
				toolResults: []
			}));
		`;

		const exec = createCommandCodePiExecutorForP043A2({
			workspacePath: ws,
			budgetLedgerPath: join(root, "budget.json"),
			preflightEvidenceRef: "test:p043a2-cap",
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			quotaReader: async () => (qCall++ === 0 ? qBefore : qAfter),
			testCommandOverride: { command: process.execPath, args: ["-e", childScript] },
		});

		const res = await exec.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "p1-s1",
			resumed: false,
			parentSessionId: null,
			absenceCatchup: null,
			identity: {
				projectId: "p",
				workspacePath: ws,
				accountKey: "commandcode",
				model: "commandcode/deepseek/deepseek-v4.1-flash",
				harness: "pi",
				cliVersion: "1.10.0",
				toolConfigHash: "s0",
				effectivePolicyHash: "p04.3-a.2",
				capsuleIsolation: "stock_with_residuals",
				fingerprintSha256: "fp-pi-p1",
			},
			prompt: "Fix",
			allowedMcps: [],
			dryRun: false,
		});

		assert.equal(res.ok, true);
		assert.equal(res.streamEventKind, "pi_turn_end");
		assert.equal(res.inferenceCountSemantics, "step_events_not_proven_1to1_model_calls");
		assert.equal(res.observedModelInferences, null);
		assert.equal(res.streamStepEventsObserved, 1);
		assert.equal(res.observedGrossTokens, 1320);
		assert.equal(res.observedNewTokens, 420);
		assert.equal(res.observedCacheReuseRatio, 0.75);
		assert.ok(typeof res.capsuleInitMs === "number" && res.capsuleInitMs >= 0);
		assert.ok(typeof res.timeToFirstObservableEventMs === "number" && res.timeToFirstObservableEventMs >= 0);
		assert.equal(exec.auditLog[0].capsuleCleanedUp, true);
		assert.deepEqual(exec.auditLog[0].observedToolNames, ["read"]);
		assert.equal(readdirSync(join(root, "idu", "runtime", "capsules")).length, 0);
		assert.equal(JSON.stringify(exec.auditLog).includes("secret-pi-cc-token-never-log"), false);
		assert.ok(exec.auditLog[0].args.includes("--no-prompt-templates"));
		assert.ok(exec.auditLog[0].args.includes("--no-themes"));
		assert.ok(exec.auditLog[0].args.includes("--no-approve"));
		assert.ok(exec.auditLog[0].args.includes("--no-session"));
		assert.ok(exec.auditLog[0].args.includes("--no-mcp"));
	} finally {
		if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
		else process.env.GEMINI_API_KEY = prevGemini;
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.2 #2: Unexpected provider fallback in Pi stream triggers reactive kill and marks outcomeUnknown", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a2-fb-"));
	try {
		const fakeHome = join(root, "home");
		const ws = join(root, "ws");
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		mkdirSync(ws, { recursive: true });
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-k" }), "utf8");

		const t0 = Date.now();
		const qSnap = parseCmdcCreditsPayload({ windowLimits: { limited: true, fiveHour: { used: 0, cap: 14, resetAt: 0 }, weekly: { used: 1, cap: 35, resetAt: t0 + 300_000_000 } } }, t0);
		const badStream = `
			console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", provider: "google", model: "gemini-2.5-flash" } }));
			setTimeout(() => {}, 5000);
		`;
		const exec = createCommandCodePiExecutorForP043A2({
			workspacePath: ws,
			budgetLedgerPath: join(root, "budget.json"),
			preflightEvidenceRef: "test:fb",
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			quotaReader: async () => qSnap,
			testCommandOverride: { command: process.execPath, args: ["-e", badStream] },
		});
		const res = await exec.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "p1-fb",
			resumed: false,
			parentSessionId: null,
			absenceCatchup: null,
			identity: {
				projectId: "p",
				workspacePath: ws,
				accountKey: "commandcode",
				model: "commandcode/deepseek/deepseek-v4.1-flash",
				harness: "pi",
				cliVersion: "1.10.0",
				toolConfigHash: "s0",
				effectivePolicyHash: "p04.3-a.2",
				capsuleIsolation: "stock_with_residuals",
				fingerprintSha256: "fp-fb",
			},
			prompt: "Fix",
			allowedMcps: [],
			dryRun: false,
		});
		assert.equal(res.ok, false);
		assert.equal(res.outcomeUnknown, true);
		assert.equal(exec.auditLog[0].reactiveAbort.limitKind, "unexpected_model_fallback");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.2 #3: Pi preflight blocks insufficient monthly headroom and prepares unexecuted native cmdc descriptor", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a2-pf-fail-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-pf-key" }), "utf8");

		const pf = await runP043A2PiPreflight({
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			getPiVersion: () => "1.10.0",
			probeIsolatedPiListModels: () => ({
				status: 0,
				stdout: "provider     model\ncommandcode  deepseek/deepseek-v4.1-flash  128K 32K no no\n",
				durationMs: 390,
			}),
			probeHttpStatus: async (url, _b, m) => {
				if (url.includes("/provider/v1/models")) return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, rttMs: 95 };
				if (url.includes("/v1/billing/subscriptions")) return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
				if (url.includes("/v1/billing/credits")) {
					return {
						status: 200,
						json: {
							credits: { monthlyCredits: 2.0, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
							windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1, cap: 35 } },
						},
					};
				}
				if (url.includes("/chat/completions") && m === "POST") return { status: 400 };
				return { status: 404 };
			},
		});
		assert.equal(pf.eligible, false);
		assert.ok(pf.blockingReasons.some((r) => r.includes("below conservative safety floor")));
		assert.equal(pf.nativeCmdcBackupDescriptor.preparedOnlyNeverExecuted, true);
		assert.equal(pf.nativeCmdcBackupDescriptor.cli, "cmdc v1.96.1");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P04.3-A.2 #4: Dry preflight spawns 0 processes; simulated P1->P2 executes frozen predictions, records startupMs & timeToFirstObservableEventMs, and segregates from OpenCode", async () => {
	const root = mkdtempSync(join(tmpdir(), "poda-p043a2-pilot-"));
	try {
		const fakeHome = join(root, "home");
		mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
		writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-pilot-key" }), "utf8");

		const sharedDeps = {
			homeDir: fakeHome,
			iduHome: join(root, "idu"),
			getPiVersion: () => "1.10.0",
			probeIsolatedPiListModels: () => ({
				status: 0,
				stdout: "provider     model\ncommandcode  deepseek/deepseek-v4.1-flash  128K 32K no no\n",
				durationMs: 410,
			}),
			probeHttpStatus: async (url: string, _b?: string, m?: "GET" | "POST") => {
				if (url.includes("/provider/v1/models")) return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, rttMs: 92 };
				if (url.includes("/v1/billing/subscriptions")) return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
				if (url.includes("/v1/billing/credits")) {
					return {
						status: 200,
						json: {
							credits: { monthlyCredits: 36.36, purchasedCredits: 0, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
							windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1.07, cap: 35 } },
						},
					};
				}
				if (url.includes("/chat/completions") && m === "POST") return { status: 400 };
				return { status: 404 };
			},
		};

		const drySummary = await executeP043A2PiPilot({
			runId: "p043a2-dry",
			commitRef: "abc",
			outputDir: join(root, "dry"),
			preflightDeps: sharedDeps,
		});
		assert.equal(drySummary.blockId, "P04.3-A.2");
		assert.equal(drySummary.conditionsSegregatedFromOpenCode, true);
		assert.equal(drySummary.processesStarted, 0);
		assert.equal(drySummary.preflight.eligible, true);
		assert.equal(drySummary.armResults.every((a) => a.status === "excluded_preflight"), true);

		const simSummary = await executeP043A2PiPilot({
			runId: "p043a2-sim",
			commitRef: "abc",
			outputDir: join(root, "sim"),
			preflightDeps: sharedDeps,
			allowSimulatedExecution: true,
			executorFactory: () => ({
				adapterId: "sim-pi",
				harness: "pi",
				cliVersion: "1.10.0",
				canApproveSecurity: false,
				dryRunSafe: true,
				execute: async () => ({
					ok: true,
					summary: "Simulated Pi",
					provenance: "simulated_adapter",
					nativeSessionId: null,
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: null,
					observedCacheReadTokens: 600,
					observedCacheWriteTokens: 0,
					observedInputTokens: 200,
					observedOutputTokens: 100,
					observedGrossTokens: 900,
					observedNewTokens: 300,
					streamEventKind: "pi_turn_end",
					streamStepEventsObserved: 1,
					observedModelInferences: null,
					inferenceCountSemantics: "step_events_not_proven_1to1_model_calls",
					meteredCostUsd: null,
					additionalMonetarySpendUsd: 0,
					apiEquivalentUsd: 0.001,
					latencyMs: 850,
					capsuleInitMs: 12,
					timeToFirstObservableEventMs: 320,
					changedFiles: [],
					commitRef: null,
				}),
			}),
		});

		assert.equal(P043A2_FROZEN_MATRIX.length, 2);
		assert.equal(P043A2_PI_FROZEN_BUDGET.totalMaxProcesses, 2);
		assert.equal(simSummary.armResults[0].status, "executed");
		assert.equal(simSummary.armResults[1].status, "executed");
		assert.equal(simSummary.armResults[0].capsuleInitMs, 12);
		assert.equal(simSummary.armResults[0].timeToFirstObservableEventMs, 320);
		assert.ok(simSummary.armResults[0].shadowPrediction?.frozenBeforeExecution);
		assert.ok(simSummary.armResults[1].shadowDeviation);

		const p2Exps = readExperienceRecords(join(root, "sim", "state-P2", "experimental", "experiences.jsonl"));
		assert.equal(p2Exps.length, 1);
		assert.equal(p2Exps[0].consumption.overhead.startupMs, 12);
		assert.equal(p2Exps[0].consumption.timeToFirstObservableEventMs, 320);
		assert.equal(existsSync(join(root, "sim", "SUMMARY.json")), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
