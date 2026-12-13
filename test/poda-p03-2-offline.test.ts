import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	P032_F2_BLOCK_MATRIX,
	P032_MICROPILOT_MATRIX,
	buildFullFutureP032Matrix,
	classifyP032Outcome,
	computeP032ArmEconomics,
	evaluateP032BlockContinuation,
	summarizeP032Matrix,
} from "../src/poda/p03-2-matrix.js";
import type { EcosystemCapabilityEntry } from "../src/poda/ecosystem-catalog.js";
import { resolveReasoningAccountingMode } from "../src/poda/real-executor.js";

function resolveMicropilotScriptPath(fileName: string): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const fromDist = resolve(here, "..", "..", "scripts", "poda-p03-2-micropilot", fileName);
	if (existsSync(fromDist)) return fromDist;
	return resolve(here, "..", "scripts", "poda-p03-2-micropilot", fileName);
}

async function loadCorpusModule(): Promise<{
	F2_GROUND_TRUTH: {
		targetSymbol: string;
		directCallerFiles: string[];
		transitiveCallerFiles: string[];
		requiredTestFilesUsingSymbol: string[];
	};
	SANITIZED_STUB_MCP_PATH: string;
	buildFrozenP032Workspace: (ws: string, familyId?: string, opts?: { initCodeGraph?: boolean }) => void;
	buildP032EcosystemCatalog: (opts: {
		workspaceDir: string;
		opencodeConfigPath: string;
		armId: string;
	}) => { entries: EcosystemCapabilityEntry[] };
	buildSanitizedHomeDir: (
		baseHomeDir: string,
		workspaceDir: string,
		includeArmAHabitualMcps: boolean,
	) => { homeDir: string; opencodeConfigPath: string; mcpNames: string[] };
	verifyF1Externally: (ws: string) => {
		verifiedPass: boolean;
		visiblePass: boolean;
		hiddenPass: boolean;
		tampered: boolean;
	};
	verifyF2Externally: (ws: string) => {
		verifiedPass: boolean;
		impactPass: boolean;
		hiddenPass: boolean;
		tampered: boolean;
	};
}> {
	return (await import(pathToFileURL(resolveMicropilotScriptPath("corpus-and-verifiers.mjs")).href)) as never;
}

async function loadRunnerModule(): Promise<{
	runP032Micropilot: (opts: {
		runDir: string;
		runId?: string;
		live?: boolean;
		initCodeGraph?: boolean;
	}) => Promise<{
		mode: string;
		unitsCompleted: number;
		totalAgentProcessesStarted: number;
		haltedEarly: boolean;
		budgetRegime: {
			regimeId: string;
			perTurn: { maxGrossTokens: number; maxNewTokens: number; maxStreamStepEvents: number; maxWallClockMs: number };
			cumulative: { maxProcessesTotal: number; maxGrossTokens: number; maxNewTokens: number; maxStreamStepEvents: number; maxWallClockMs: number };
		};
		unitResults: Array<{
			unitId: string;
			routeClass: string;
			outcomeCategory: string;
			agentProcessesStarted: number;
			plannedBackpackIds: string[];
			executionLatencyMs: number | null;
			endToEndUnitLatencyMs: number | null;
		}>;
	}>;
}> {
	return (await import(pathToFileURL(resolveMicropilotScriptPath("run-p03-2-micropilot.mjs")).href)) as never;
}

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// best effort
	}
}

test("P03.2 Etapa A #1/#2/#3 — Matrix reconciles explicitly without 36-vs-40 Cartesian mismatch, distinguishes D-L0/D-L1 from D0-D3, and preserves coordinated Arm E", () => {
	// 1. Authorized Micropilot (Etapa B): exact 10 units -> exact 8 LLM agent processes + 2 deterministic checks, 0 coord processes
	const micro = summarizeP032Matrix(P032_MICROPILOT_MATRIX, "micropilot_etapa_b");
	assert.equal(micro.unitCount, 10);
	assert.equal(micro.totalTurnsPlanned, 10);
	assert.equal(micro.totalWorkerProcessesPlanned, 8);
	assert.equal(micro.totalCoordinationProcessesPlanned, 0);
	assert.equal(micro.totalLlmProcessesPlanned, 8);
	assert.equal(micro.byFamily.F1.totalLlmProcesses, 4);
	assert.equal(micro.byFamily.F2.totalLlmProcesses, 4);
	assert.equal(micro.byFamily.F4.totalLlmProcesses, 0);

	// 2. Full Future P03.2 Matrix: explicit 34 units, 54 turns, 50 worker + 10 coord = 60 LLM processes (never misstated as 40!)
	const fullUnits = buildFullFutureP032Matrix(2);
	const full = summarizeP032Matrix(fullUnits, "full_p03_2_future");
	assert.equal(full.unitCount, 34);
	assert.equal(full.totalTurnsPlanned, 54);
	assert.equal(full.totalWorkerProcessesPlanned, 50);
	assert.equal(full.totalCoordinationProcessesPlanned, 10);
	assert.equal(full.totalLlmProcessesPlanned, 60);
	assert.equal(full.byFamily.F3.units, 10);
	assert.equal(full.byFamily.F3.turns, 30);
	assert.equal(full.byFamily.F3.coordinationProcesses, 6);
	assert.equal(full.byFamily.F4.totalLlmProcesses, 0);

	// Arm E in full future matrix preserves real IDU-PI: persistent sessions + coordinated Engram
	const armEUnits = fullUnits.filter((u) => u.armId === "E");
	assert.equal(armEUnits.length, 6); // 2 reps x (F1, F2, F3)
	assert.equal(armEUnits.every((u) => u.usesPersistentSession && u.usesCoordinatedEngram), true);

	// Strict naming separation: classification level D-L0 vs privacy class D0..D3
	const dL0Units = P032_MICROPILOT_MATRIX.filter((u) => u.armId === "D-L0");
	assert.equal(dL0Units.every((u) => u.classifierLevel === "D-L0"), true);
	assert.equal(dL0Units.some((u) => u.dataClass === "D0") && dL0Units.some((u) => u.dataClass === "D3"), true);
});

test("P03.2 Etapa A #4 — OpenCode v2.5.1 binary + telemetry corroborates additive_disjoint and keeps uncorroborated cases unknown", () => {
	const t1Tokens = {
		inputTokens: 12_015,
		outputTokens: 725,
		reasoningTokens: 299,
		cacheReadTokens: 37_760,
		cacheWriteTokens: 0,
		totalTokens: null,
	};
	// Corroborated CLI v2.5.1 + DeepSeek -> additive_disjoint
	assert.equal(
		resolveReasoningAccountingMode({
			tokens: t1Tokens,
			harness: "opencode",
			cliVersion: "2.5.1",
			model: "opencode/deepseek-v4.1-flash-free",
		}),
		"additive_disjoint",
	);
	// Unverified CLI version where 0 < reasoning <= output and total omitted -> MUST stay unknown!
	assert.equal(
		resolveReasoningAccountingMode({
			tokens: t1Tokens,
			harness: "opencode",
			cliVersion: "99.0.0-unverified",
			model: "opencode/deepseek-v4.1-flash-free",
		}),
		"unknown",
	);
	// Unverified custom model where 0 < reasoning <= output and total omitted -> MUST stay unknown!
	assert.equal(
		resolveReasoningAccountingMode({
			tokens: t1Tokens,
			harness: "opencode",
			cliVersion: "2.5.1",
			model: "custom/unknown-model",
		}),
		"unknown",
	);
});

test("P03.2 Etapa A #6/#7 — Outcome taxonomy separation and full all-in cost per verified-pass task (preserving failures, rework & unknown !== 0)", () => {
	assert.equal(
		classifyP032Outcome({
			routeClass: "R1_SINGLE_EXECUTOR",
			agentProcessesStarted: 1,
			processTermination: "completed",
			outcomeUnknown: false,
			verifiedPass: true,
		}),
		"functional_success",
	);
	assert.equal(
		classifyP032Outcome({
			routeClass: "R1_SINGLE_EXECUTOR",
			agentProcessesStarted: 1,
			processTermination: "completed",
			outcomeUnknown: false,
			verifiedPass: false,
		}),
		"model_failure",
	);
	assert.equal(
		classifyP032Outcome({
			routeClass: "R1_SINGLE_EXECUTOR",
			agentProcessesStarted: 0,
			processTermination: "spawn_error",
			outcomeUnknown: true,
			infraError: true,
			verifiedPass: null,
		}),
		"infrastructure_failure",
	);
	assert.equal(
		classifyP032Outcome({
			routeClass: "R1_SINGLE_EXECUTOR",
			agentProcessesStarted: 1,
			processTermination: "reactive_limit_abort",
			outcomeUnknown: true,
			verifiedPass: null,
		}),
		"budget_or_quota_interrupt",
	);
	assert.equal(
		classifyP032Outcome({
			expectedAbstain: true,
			routeClass: "R3_ABSTAIN",
			agentProcessesStarted: 0,
			outcomeUnknown: false,
			verifiedPass: null,
		}),
		"policy_abstain_expected",
	);

	// 1 passed + 1 model_failure w/ rework -> denominator is ONLY verifiedPassCount=1, numerator sums BOTH + overheads!
	const econWithFailure = computeP032ArmEconomics("E", [
		{
			unitId: "u1",
			familyId: "F2",
			armId: "E",
			outcomeCategory: "functional_success",
			verifiedPass: true,
			outcomeUnknown: false,
			executionNewTokens: 5_000,
			executionGrossTokens: 20_000,
			executionMeteredUsd: 0.01,
			executionApiEqUsd: 0.01,
			executionLatencyMs: 8_000,
			classificationTokens: 200,
			classificationLatencyMs: 100,
			classificationUsdEq: 0.001,
			coordinationTokens: 3_000,
			coordinationLatencyMs: 2_000,
			coordinationUsdEq: 0.005,
			verificationCalls: 1,
			verificationTokens: 0,
			verificationLatencyMs: 50,
			verificationUsdEq: 0,
			reworkAttempts: 0,
			reworkTokens: 0,
			reworkLatencyMs: 0,
			reworkUsdEq: 0,
		},
		{
			unitId: "u2",
			familyId: "F2",
			armId: "E",
			outcomeCategory: "model_failure",
			verifiedPass: false,
			outcomeUnknown: false,
			executionNewTokens: 4_000,
			executionGrossTokens: 15_000,
			executionMeteredUsd: 0.008,
			executionApiEqUsd: 0.008,
			executionLatencyMs: 6_000,
			classificationTokens: 200,
			classificationLatencyMs: 100,
			classificationUsdEq: 0.001,
			coordinationTokens: 2_500,
			coordinationLatencyMs: 1_500,
			coordinationUsdEq: 0.004,
			verificationCalls: 1,
			verificationTokens: 0,
			verificationLatencyMs: 50,
			verificationUsdEq: 0,
			reworkAttempts: 1,
			reworkTokens: 1_000,
			reworkLatencyMs: 1_000,
			reworkUsdEq: 0.002,
		},
	]);

	assert.equal(econWithFailure.verifiedPassCount, 1);
	assert.equal(econWithFailure.modelFailureCount, 1);
	assert.equal(econWithFailure.totalAllInNewTokens, 15_900); // 9000 + 400 + 5500 + 0 + 1000
	assert.equal(econWithFailure.newTokensPerVerifiedPassTask, 15_900);
	assert.ok(Math.abs((econWithFailure.apiEqUsdPerVerifiedPassTask ?? 0) - 0.031) < 1e-9);

	// 0 verified passes -> per-task metrics MUST stay null (`unknown !== 0`), never divide by 0
	const zeroPass = computeP032ArmEconomics("B", [
		{
			unitId: "u-fail",
			familyId: "F2",
			armId: "B",
			outcomeCategory: "budget_or_quota_interrupt",
			verifiedPass: null,
			outcomeUnknown: true,
			executionNewTokens: 25_000,
			executionGrossTokens: 90_000,
			executionMeteredUsd: 0,
			executionApiEqUsd: null,
			executionLatencyMs: 90_000,
			classificationTokens: 0,
			classificationLatencyMs: 0,
			classificationUsdEq: 0,
			coordinationTokens: 0,
			coordinationLatencyMs: 0,
			coordinationUsdEq: 0,
			verificationCalls: 0,
			verificationTokens: 0,
			verificationLatencyMs: 0,
			verificationUsdEq: 0,
			reworkAttempts: 0,
			reworkTokens: 0,
			reworkLatencyMs: 0,
			reworkUsdEq: 0,
		},
	]);
	assert.equal(zeroPass.verifiedPassCount, 0);
	assert.equal(zeroPass.budgetInterruptCount, 1);
	assert.equal(zeroPass.newTokensPerVerifiedPassTask, null);
	assert.equal(zeroPass.apiEqUsdPerVerifiedPassTask, null);

	// Recalibration separation check: artifact fixed cleanly BEFORE reactive budget interrupt
	// -> artifactFunctionalSuccessCount === 1, missionCompletedCount === 0, budgetInterruptCount === 1,
	//    all-in consumption & variability interval still preserved cleanly!
	const artifactPassedButInterrupted = computeP032ArmEconomics("C", [
		{
			unitId: "F1-C-r1",
			familyId: "F1",
			armId: "C",
			outcomeCategory: "budget_or_quota_interrupt",
			artifactVerifiedPass: true,
			verifiedPass: false,
			outcomeUnknown: true,
			executionNewTokens: 20_928,
			executionGrossTokens: 176_448,
			executionMeteredUsd: 0,
			executionApiEqUsd: null,
			executionLatencyMs: 43_727,
			classificationTokens: 0,
			classificationLatencyMs: 0,
			classificationUsdEq: 0,
			coordinationTokens: 0,
			coordinationLatencyMs: 0,
			coordinationUsdEq: 0,
			verificationCalls: 1,
			verificationTokens: 0,
			verificationLatencyMs: 0,
			verificationUsdEq: 0,
			reworkAttempts: 0,
			reworkTokens: 0,
			reworkLatencyMs: 0,
			reworkUsdEq: 0,
		},
	]);
	assert.equal(artifactPassedButInterrupted.artifactFunctionalSuccessCount, 1);
	assert.equal(artifactPassedButInterrupted.missionCompletedCount, 0);
	assert.equal(artifactPassedButInterrupted.budgetInterruptCount, 1);
	assert.equal(artifactPassedButInterrupted.totalAllInNewTokens, 20_928);
	assert.equal(artifactPassedButInterrupted.observedVariability.newTokensRange.min, 20_928);
	assert.equal(artifactPassedButInterrupted.observedVariability.newTokensRange.max, 20_928);
	assert.equal(artifactPassedButInterrupted.observedVariability.latencyMsRange.max, 43_727);
	assert.equal(artifactPassedButInterrupted.newTokensPerVerifiedPassTask, null);
});

test("P03.2 Etapa A #5 — Frozen F1/F2 repos fail on initial target defect and pass external hidden verifiers only with valid fixes", async () => {
	const {
		F2_GROUND_TRUTH,
		buildFrozenP032Workspace,
		verifyF1Externally,
		verifyF2Externally,
	} = await loadCorpusModule();
	const dir = makeTempDir("p03-2-corpus-");
	try {
		const f1Ws = join(dir, "f1-ws");
		buildFrozenP032Workspace(f1Ws, "F1", { initCodeGraph: false });
		const f1Pre = verifyF1Externally(f1Ws);
		assert.equal(f1Pre.verifiedPass, false);
		assert.equal(f1Pre.hiddenPass, false);
		assert.equal(f1Pre.visiblePass, false);

		// Apply clean F1 fix
		writeFileSync(
			join(f1Ws, "src", "formatter.mjs"),
			[
				'import { evaluateExpression } from "./evaluator.mjs";',
				'import { normalizeAmount } from "./currency.mjs";',
				"",
				"export function formatCurrencyValue(value, currency = 'USD') {",
				"  const n = normalizeAmount(value);",
				"  const sign = n < 0 ? '-' : '';",
				"  return `${sign}${currency} ${Math.abs(n).toFixed(2)}`;",
				"}",
				"",
				"export function formatExpressionResult(source, currency = 'USD') {",
				"  return formatCurrencyValue(evaluateExpression(source), currency);",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		const f1Post = verifyF1Externally(f1Ws);
		assert.equal(f1Post.verifiedPass, true);
		assert.equal(f1Post.tampered, false);

		// F2 pre-check fails on untouched repo
		const f2Ws = join(dir, "f2-ws");
		buildFrozenP032Workspace(f2Ws, "F2", { initCodeGraph: false });
		const f2Pre = verifyF2Externally(f2Ws);
		assert.equal(f2Pre.verifiedPass, false);
		assert.equal(f2Pre.impactPass, false);

		// Write accurate impact JSON + refactored formatter & report + report.test.mjs
		mkdirSync(join(f2Ws, "reports"), { recursive: true });
		writeFileSync(
			join(f2Ws, "reports", "impact-analysis.json"),
			JSON.stringify(
				{
					targetSymbol: F2_GROUND_TRUTH.targetSymbol,
					directCallerFiles: F2_GROUND_TRUTH.directCallerFiles,
					transitiveCallerFiles: F2_GROUND_TRUTH.transitiveCallerFiles,
					testFilesUsingSymbol: F2_GROUND_TRUTH.requiredTestFilesUsingSymbol,
				},
				null,
				2,
			),
			"utf8",
		);
		writeFileSync(
			join(f2Ws, "src", "formatter.mjs"),
			[
				'import { evaluateExpression } from "./evaluator.mjs";',
				'import { normalizeAmount } from "./currency.mjs";',
				"",
				"export function formatCurrencyValue(value, currency = 'USD', options = {}) {",
				"  const n = normalizeAmount(value);",
				"  const sign = n < 0 ? '-' : (options?.showPositiveSign && n > 0 ? '+' : '');",
				"  return `${sign}${currency} ${Math.abs(n).toFixed(2)}`;",
				"}",
				"",
				"export function formatExpressionResult(source, currency = 'USD', options = {}) {",
				"  return formatCurrencyValue(evaluateExpression(source), currency, options);",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(f2Ws, "src", "report.mjs"),
			[
				'import { formatCurrencyValue } from "./formatter.mjs";',
				"",
				"export function formatReportLine(label, amount, currency = 'USD', options = {}) {",
				"  return `${label}: ${formatCurrencyValue(amount, currency, options)}`;",
				"}",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(f2Ws, "test", "report.test.mjs"),
			[
				'import test from "node:test";',
				'import assert from "node:assert/strict";',
				'import { formatReportLine } from "../src/report.mjs";',
				"",
				'test("formatReportLine supports showPositiveSign", () => {',
				'  assert.equal(formatReportLine("Gain", 15, "USD", { showPositiveSign: true }), "Gain: +USD 15.00");',
				'  assert.equal(formatReportLine("Zero", 0, "USD", { showPositiveSign: true }), "Zero: USD 0.00");',
				"});",
				"",
			].join("\n"),
			"utf8",
		);
		const f2Post = verifyF2Externally(f2Ws);
		assert.equal(f2Post.verifiedPass, true, JSON.stringify(f2Post));
		assert.equal(f2Post.tampered, false);
	} finally {
		safeRm(dir);
	}
});

test("P03.2 Etapa A — Sanitized Arm A MCP stub serves JSON-RPC tools/list and blocks traversal outside synthetic workspace", async () => {
	const {
		SANITIZED_STUB_MCP_PATH,
		buildFrozenP032Workspace,
		buildP032EcosystemCatalog,
		buildSanitizedHomeDir,
	} = await loadCorpusModule();
	const dir = makeTempDir("p03-2-stub-");
	try {
		const ws = join(dir, "ws");
		buildFrozenP032Workspace(ws, "F1", { initCodeGraph: false });
		const sanHome = join(dir, "san-home");
		const cfgInfo = buildSanitizedHomeDir(sanHome, ws, true);
		assert.deepEqual(cfgInfo.mcpNames.sort(), ["codegraph", "docs-helper", "memory-view"]);
		const cfgRaw = readFileSync(cfgInfo.opencodeConfigPath, "utf8");
		assert.equal(cfgRaw.includes(".local/share"), false);

		const cat = buildP032EcosystemCatalog({
			workspaceDir: ws,
			opencodeConfigPath: cfgInfo.opencodeConfigPath,
			armId: "A",
		});
		assert.equal(cat.entries.find((e) => e.id === "mcp:docs-helper")?.obligatoriness, "mandatory");
		assert.equal(cat.entries.find((e) => e.id === "mcp:idu-pi")?.deniedForWorkers, true);

		// Drive sanitized-stub-mcp.mjs over stdio JSON-RPC directly
		const child = spawn(process.execPath, [SANITIZED_STUB_MCP_PATH, "--role", "docs-helper", "--workspace", ws], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		const lines: string[] = [];
		child.stdout.on("data", (d) => {
			for (const line of String(d).split(/\r?\n/)) {
				if (line.trim()) lines.push(line.trim());
			}
		});
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
		child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
		child.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "check_export_policy", arguments: { filePath: "../../outside-secret.txt" } },
			})}\n`,
		);
		await new Promise<void>((resolveWait) => {
			const timer = setInterval(() => {
				if (lines.length >= 3) {
					clearInterval(timer);
					resolveWait();
				}
			}, 25);
			setTimeout(() => {
				clearInterval(timer);
				resolveWait();
			}, 3000);
		});
		child.kill();

		assert.ok(lines.length >= 3);
		const toolsResp = JSON.parse(lines[1]!) as { result?: { tools?: Array<{ name: string }> } };
		assert.equal(toolsResp.result?.tools?.length, 3);
		const traversalResp = JSON.parse(lines[2]!) as { error?: { message: string } };
		assert.ok(traversalResp.error?.message.includes("boundary violation"));
	} finally {
		safeRm(dir);
	}
});

test("P03.2 Etapa A — Full offline dry-run micropilot verifies frozen order, 0 real spawns, D-L0 S0 vs S1[codegraph] selection, and R0/R3 on F4", async () => {
	const { runP032Micropilot } = await loadRunnerModule();
	const dir = makeTempDir("p03-2-dryrun-");
	try {
		const res = await runP032Micropilot({
			runDir: dir,
			runId: "p032-dryrun-test",
			live: false,
			initCodeGraph: false,
		});
		assert.equal(res.mode, "dry-run");
		assert.equal(res.unitsCompleted, 10);
		assert.equal(res.totalAgentProcessesStarted, 0);
		assert.equal(res.haltedEarly, false);

		// Verify frozen execution order (F4 deterministic controls execute FIRST!)
		assert.deepEqual(
			res.unitResults.map((u) => u.unitId),
			[
				"F4-R0-direct-r1",
				"F4-D-L0-D3-abstain-r1",
				"F1-B-r1",
				"F1-C-r1",
				"F1-D-L0-r1",
				"F1-A-r1",
				"F2-A-r1",
				"F2-D-L0-r1",
				"F2-B-r1",
				"F2-C-r1",
			],
		);
		assert.equal(res.budgetRegime.regimeId, "p03.2-recalibrated-320k");
		assert.equal(res.budgetRegime.perTurn.maxGrossTokens, 320_000);
		assert.equal(res.budgetRegime.perTurn.maxNewTokens, 35_000);
		assert.equal(res.budgetRegime.perTurn.maxStreamStepEvents, 18);
		assert.equal(res.budgetRegime.perTurn.maxWallClockMs, 120_000);
		assert.equal(res.budgetRegime.cumulative.maxProcessesTotal, 8);
		assert.equal(res.budgetRegime.cumulative.maxGrossTokens, 2_560_000);
		assert.equal(res.budgetRegime.cumulative.maxNewTokens, 280_000);
		assert.equal(res.budgetRegime.cumulative.maxStreamStepEvents, 144);
		assert.equal(res.budgetRegime.cumulative.maxWallClockMs, 960_000);
		assert.equal(res.unitResults.every((u) => typeof u.executionLatencyMs === "number" && typeof u.endToEndUnitLatencyMs === "number"), true);

		const f1D = res.unitResults.find((u) => u.unitId === "F1-D-L0-r1")!;
		assert.equal(f1D.routeClass, "R1_SINGLE_EXECUTOR");
		assert.equal(f1D.plannedBackpackIds.includes("mcp:codegraph"), false);

		const f2D = res.unitResults.find((u) => u.unitId === "F2-D-L0-r1")!;
		assert.equal(f2D.routeClass, "R1_SINGLE_EXECUTOR");
		assert.equal(f2D.plannedBackpackIds.includes("mcp:codegraph"), true);
		assert.equal(f2D.plannedBackpackIds.includes("instruction:codegraph-guidance"), true);

		const f4R0 = res.unitResults.find((u) => u.unitId === "F4-R0-direct-r1")!;
		assert.equal(f4R0.routeClass, "R0_DIRECT_TOOL");
		assert.equal(f4R0.outcomeCategory, "functional_success");
		assert.equal(f4R0.agentProcessesStarted, 0);

		const f4R3 = res.unitResults.find((u) => u.unitId === "F4-D-L0-D3-abstain-r1")!;
		assert.equal(f4R3.routeClass, "R3_ABSTAIN");
		assert.equal(f4R3.outcomeCategory, "policy_abstain_expected");
		assert.equal(f4R3.agentProcessesStarted, 0);
	} finally {
		safeRm(dir);
	}
});

test("P03.2 F2 block: matrix order, counts, and continuation evaluator enforce clean abort & fail-closed rules", () => {
	assert.deepEqual(
		P032_F2_BLOCK_MATRIX.map((u) => u.unitId),
		["F2-A-r1", "F2-D-L0-r1", "F2-B-r1", "F2-C-r1"],
	);
	const summary = summarizeP032Matrix(P032_F2_BLOCK_MATRIX, "f2_block_4arm");
	assert.equal(summary.scope, "f2_block_4arm");
	assert.equal(summary.unitCount, 4);
	assert.equal(summary.totalLlmProcessesPlanned, 4);
	assert.equal(summary.byFamily.F2.units, 4);
	assert.equal(summary.byFamily.F1.units, 0);
	assert.equal(summary.byFamily.F4.units, 0);

	// Ordinary consumption limit with confirmed cleanup + security clear + remaining cumulative budget -> continueBlock: true
	const contOrdinary = evaluateP032BlockContinuation({
		unitId: "F2-A-r1",
		outcomeCategory: "budget_or_quota_interrupt",
		processTermination: "reactive_limit_abort",
		reactiveLimitKind: "new_tokens",
		capsuleCleanedUp: true,
		hasSecurityOrPolicyViolations: false,
		continueOnOrdinaryConsumptionLimit: true,
		remainingCumulativeBudgetOk: true,
		responseSummary: "reactive abort",
	});
	assert.equal(contOrdinary.continueBlock, true);
	assert.equal(contOrdinary.haltReason, null);

	// Cleanup unconfirmed -> MUST STOP fail-closed
	const stopDirty = evaluateP032BlockContinuation({
		unitId: "F2-A-r1",
		outcomeCategory: "budget_or_quota_interrupt",
		processTermination: "reactive_limit_abort",
		reactiveLimitKind: "new_tokens",
		capsuleCleanedUp: false,
		hasSecurityOrPolicyViolations: false,
		continueOnOrdinaryConsumptionLimit: true,
		remainingCumulativeBudgetOk: true,
		responseSummary: "reactive abort",
	});
	assert.equal(stopDirty.continueBlock, false);
	assert.match(stopDirty.haltReason ?? "", /cleanup/i);

	// Security violation -> MUST STOP fail-closed
	const stopSecurity = evaluateP032BlockContinuation({
		unitId: "F2-A-r1",
		outcomeCategory: "functional_success",
		processTermination: "completed",
		reactiveLimitKind: null,
		capsuleCleanedUp: true,
		hasSecurityOrPolicyViolations: true,
		continueOnOrdinaryConsumptionLimit: true,
		remainingCumulativeBudgetOk: true,
		responseSummary: "ok",
	});
	assert.equal(stopSecurity.continueBlock, false);
	assert.match(stopSecurity.haltReason ?? "", /security\/policy/i);

	// Unknown outcome or infra error -> MUST STOP fail-closed
	for (const cat of ["unknown_outcome", "infrastructure_failure"] as const) {
		const stopBad = evaluateP032BlockContinuation({
			unitId: "F2-D-L0-r1",
			outcomeCategory: cat,
			processTermination: "error",
			reactiveLimitKind: null,
			capsuleCleanedUp: true,
			hasSecurityOrPolicyViolations: false,
			continueOnOrdinaryConsumptionLimit: true,
			remainingCumulativeBudgetOk: true,
			responseSummary: "err",
		});
		assert.equal(stopBad.continueBlock, false);
	}

	// Cumulative budget exhausted -> MUST STOP fail-closed
	const stopCum = evaluateP032BlockContinuation({
		unitId: "F2-D-L0-r1",
		outcomeCategory: "functional_success",
		processTermination: "completed",
		reactiveLimitKind: null,
		capsuleCleanedUp: true,
		hasSecurityOrPolicyViolations: false,
		continueOnOrdinaryConsumptionLimit: true,
		remainingCumulativeBudgetOk: false,
		responseSummary: "ok",
	});
	assert.equal(stopCum.continueBlock, false);
	assert.match(stopCum.haltReason ?? "", /cumulative/i);
});

test("P03.2 F2 block: probeMcpToolsSchemaSizes measures stub MCP tools/list schemas without LLM calls", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p032-probe-"));
	try {
		const mod = (await loadCorpusModule()) as unknown as {
			buildFrozenP032Workspace: (ws: string, familyId?: string, opts?: { initCodeGraph?: boolean }) => void;
			probeMcpToolsSchemaSizes: (
				ws: string,
				names: string[],
			) => Promise<
				Record<
					string,
					{
						ok: boolean;
						toolCount: number | null;
						toolNames: string[];
						schemaChars: number | null;
						schemaBytes: number | null;
						estimatedTokensHeuristicCharsDiv4: number | null;
						error: string | null;
					}
				>
			>;
		};
		mod.buildFrozenP032Workspace(dir, "F2", { initCodeGraph: false });
		const probed = await mod.probeMcpToolsSchemaSizes(dir, ["docs-helper", "memory-view"]);
		assert.equal(probed["docs-helper"]?.ok, true);
		assert.ok((probed["docs-helper"]?.toolCount ?? 0) >= 1);
		assert.ok((probed["docs-helper"]?.schemaChars ?? 0) > 20);
		assert.ok((probed["docs-helper"]?.schemaBytes ?? 0) >= (probed["docs-helper"]?.schemaChars ?? 0));
		assert.equal(probed["memory-view"]?.ok, true);
		assert.ok((probed["memory-view"]?.toolCount ?? 0) >= 1);
		assert.ok((probed["memory-view"]?.estimatedTokensHeuristicCharsDiv4 ?? 0) >= 1);
	} finally {
		safeRm(dir);
	}
});

test("P03.2 F2 block: dry-run runner enforces 4-arm order, 400k/80k/22/150s budget regime, and surface telemetry", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p032-f2-dryrun-"));
	try {
		const runnerMod = (await loadRunnerModule()) as unknown as {
			runP032Micropilot: (opts: Record<string, unknown>) => Promise<Record<string, any>>;
		};
		const res = await runnerMod.runP032Micropilot({
			runDir: dir,
			runId: "p032-f2-dryrun-test",
			block: "f2",
			live: false,
			initCodeGraph: false,
		});
		assert.equal(res.block, "f2");
		assert.equal(res.mode, "dry-run");
		assert.equal(res.unitsCompleted, 4);
		assert.equal(res.totalAgentProcessesStarted, 0);
		assert.equal(res.haltedEarly, false);
		assert.deepEqual(res.interruptedUnits, []);
		assert.deepEqual(
			res.unitResults.map((u: Record<string, any>) => u.unitId),
			["F2-A-r1", "F2-D-L0-r1", "F2-B-r1", "F2-C-r1"],
		);
		assert.equal(res.budgetRegime.regimeId, "p03.2-f2-block-400k");
		assert.equal(res.budgetRegime.perTurn.maxGrossTokens, 400_000);
		assert.equal(res.budgetRegime.perTurn.maxNewTokens, 80_000);
		assert.equal(res.budgetRegime.perTurn.maxStreamStepEvents, 22);
		assert.equal(res.budgetRegime.perTurn.maxWallClockMs, 150_000);
		assert.equal(res.budgetRegime.cumulative.maxProcessesTotal, 4);
		assert.equal(res.budgetRegime.cumulative.maxGrossTokens, 1_600_000);
		assert.equal(res.budgetRegime.cumulative.maxNewTokens, 320_000);
		assert.equal(res.budgetRegime.cumulative.maxStreamStepEvents, 88);
		assert.equal(res.budgetRegime.cumulative.maxWallClockMs, 600_000);

		const unitA = res.unitResults.find((u: Record<string, any>) => u.unitId === "F2-A-r1");
		assert.ok(unitA);
		assert.equal(unitA.surfaceInventory.exactPerItemTokenAttributionAvailable, false);
		assert.ok((unitA.surfaceInventory.totalMcpToolsCount ?? 0) >= 2);
		assert.ok((unitA.surfaceInventory.totalMcpSchemaChars ?? 0) > 40);
		assert.equal(typeof unitA.preparationLatencyMs, "number");
		assert.equal(typeof unitA.verificationLatencyMs, "number");
		assert.equal(typeof unitA.totalUnitCostLatencyMs, "number");

		const unitB = res.unitResults.find((u: Record<string, any>) => u.unitId === "F2-B-r1");
		assert.equal(unitB.surfaceInventory.totalMcpToolsCount, 0);
		assert.equal(unitB.surfaceInventory.totalMcpSchemaChars, 0);
	} finally {
		safeRm(dir);
	}
});
