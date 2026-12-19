import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname } from "node:path";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import { DEFAULT_ADVISOR_POLICY } from "../src/routing-advisor.js";
import { DEFAULT_BACKPACK_COMPILER_REGISTRY } from "../src/poda/backpack-compiler.js";
import { cleanupWorkerCapsule } from "../src/worker-capsule.js";
import { planTaskBackpack } from "../src/poda/backpack-planner.js";
import { PodaController } from "../src/poda/controller.js";
import {
	P033_F2V2_BLOCK_MATRIX,
	P033_F2V2_PILOT_9_MATRIX,
	P033_F2V2_REVISION_BOUNDARY,
	summarizeP032Matrix,
} from "../src/poda/p03-2-matrix.js";
import {
	appendHistoricalEvidenceCorrection,
	buildP032F2HistoricalCorrectionRecord,
	buildP033F2v2PartialPilotAvailabilityRecord,
	readHistoricalEvidenceCorrections,
	verifyHistoricalEvidenceCorrectionIntegrity,
} from "../src/poda/prediction-circuit.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	OpenCodeRealStockExecutorAdapter,
	classifyOpenCodeExecuteToolCalls,
} from "../src/poda/real-executor.js";
import {
	isStructuralImpactArtifactFresh,
	resolveStructuralImpact,
} from "../src/poda/structural-resolver.js";

function resolveRepoScript(...parts: string[]): string {
	const here = dirname(fileURLToPath(import.meta.url));
	const fromDist = resolve(here, "..", "..", "scripts", ...parts);
	if (existsSyncOrFallback(fromDist)) return fromDist;
	return resolve(here, "..", "scripts", ...parts);
}

import { existsSync } from "node:fs";
function existsSyncOrFallback(p: string): boolean {
	return existsSync(p);
}

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore cleanup lock
	}
}

test("P03.3 #1: Append-only historical evidence corrections preserve original FAIL untouched and verify SHA-256", () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-hcorr-"));
	try {
		const origPath = join(dir, "original-exp.jsonl");
		const origLine = JSON.stringify({ experienceId: "exp-ff7fc3a0-21e1-4728-845e-20d2498bc18d", verifiedPass: false, outcomeCategory: "model_failure" }) + "\n";
		writeFileSync(origPath, origLine, "utf8");

		const corr = buildP032F2HistoricalCorrectionRecord(() => "2026-12-13T22:00:00.000Z");
		assert.equal(corr.doesNotFlipFailToPass, true);
		assert.equal(corr.preservedOriginalVerdict.verifiedPass, false);
		assert.equal(corr.causalInterpretationCompromised, true);
		assert.equal(corr.findings.length, 4);
		assert.equal(verifyHistoricalEvidenceCorrectionIntegrity(corr), true);

		const corrPath = join(dir, "historical-corrections.jsonl");
		appendHistoricalEvidenceCorrection(corrPath, corr);
		const readBack = readHistoricalEvidenceCorrections(corrPath);
		assert.equal(readBack.records.length, 1);
		assert.equal(readBack.corruptedLines, 0);
		assert.equal(readBack.records[0].targetRunId, "p03.2-f2-785f207-20261213-210600");
		assert.equal(readFileSync(origPath, "utf8"), origLine);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #2: OpenCode execute nested tool parser requires stream corroboration and separates succeeded/failed/unverifiable/comments", async () => {
	// 1. Corroborated succeeded nested call
	const okRes = classifyOpenCodeExecuteToolCalls(
		{ code: 'const r = await tools["codegraph"]["codegraph_explore"]({ query: "formatCurrencyValue" }); return r;' },
		[{ type: "text", text: "formatCurrencyValue defined at src/formatter.mjs:4" }],
		"completed",
	);
	assert.equal(okRes.length, 1);
	assert.equal(okRes[0].status, "succeeded");
	assert.equal(okRes[0].corroboration, "stream_tool_state_and_output");
	assert.equal(okRes[0].qualifiedName, "codegraph:codegraph_explore");

	// 2. Failed nested call (wrong flattened name)
	const failRes = classifyOpenCodeExecuteToolCalls(
		{ code: 'return await tools.codegraph_codegraph_explore({ query: "x" });' },
		"Error: Unknown tool 'codegraph_codegraph_explore'. Did you mean tools.codegraph.codegraph_explore?",
		"completed",
	);
	assert.equal(failRes.length, 1);
	assert.equal(failRes[0].status, "failed");
	assert.equal(failRes[0].corroboration, "stream_error_text");

	// 3. Uncorroborated code match without output / pending status -> NEVER promoted to succeeded!
	const unvRes = classifyOpenCodeExecuteToolCalls(
		{ code: 'return await tools.codegraph.codegraph_explore({ query: "x" });' },
		undefined,
		"running",
	);
	assert.equal(unvRes.length, 1);
	assert.equal(unvRes[0].status, "unverifiable");
	assert.equal(unvRes[0].corroboration, "code_match_uncorroborated");

	// 4. Comments and string literals are ignored cleanly (never count as calls!)
	const commentRes = classifyOpenCodeExecuteToolCalls(
		{ code: '// tools.codegraph.codegraph_explore({ query: "x" });\nconst txt = "tools.codegraph.codegraph_explore()";\nreturn 1;' },
		"1",
		"completed",
	);
	assert.equal(commentRes.length, 0);

	// 5. RealStockExecutorAdapter end-to-end stream corroboration check (0 LLM calls via node testCommandOverride)
	const dir = mkdtempSync(join(tmpdir(), "p033-exec-corrob-"));
	try {
		const f2v2Mod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const ws = join(dir, "ws");
		const { codegraphGuidancePath } = f2v2Mod.buildFrozenF2v2Workspace(ws, { initCodeGraph: false, externalGuidanceDir: join(dir, "guid") });
		const san = f2v2Mod.buildF2v2SanitizedHomeDir(join(dir, "san"));
		const cat = f2v2Mod.buildP033EcosystemCatalog({ workspaceDir: ws, opencodeConfigPath: san.opencodeConfigPath, codegraphGuidancePath, armId: "D-L0-EXPOSE" });

		const mockScript = join(dir, "emit-stream.mjs");
		const ev1 = JSON.stringify({
			type: "tool_use",
			part: {
				type: "tool",
				tool: "execute",
				state: {
					status: "completed",
					input: { code: 'return await tools.codegraph.codegraph_explore({ query: "formatCurrencyValue" });' },
					output: "4 sites depend on formatCurrencyValue",
				},
			},
		});
		const ev2 = JSON.stringify({ type: "step_finish", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } } });
		writeFileSync(mockScript, `console.log(${JSON.stringify(ev1)});\nconsole.log(${JSON.stringify(ev2)});\n`, "utf8");

		const plan = await planTaskBackpack({
			taskId: "t-corrob",
			projectId: "poda-p03-3",
			prompt: "impact",
			taskClass: "multi_module",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			targetHarness: "opencode",
			catalog: cat,
			preferredModalities: { "mcp:codegraph": "expose" },
		});

		const adapter = new OpenCodeRealStockExecutorAdapter({
			cliVersion: "2.5.1",
			workspacePath: ws,
			homeDir: san.homeDir,
			iduHome: join(dir, "idu"),
			dataClass: "D0",
			quotaKnown: false,
			modelAttestation: {
				harness: "opencode",
				model: "opencode/deepseek-v4.1-flash-free",
				provider: "opencode",
				account: "opencode-zen-public-free",
				endpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
				billingKind: "free",
				tariffVerifiedAt: "2026-12-13T22:00:00Z",
				attestationSource: "operator_verified_preflight",
				preflightEvidenceRef: join(dir, "preflight-mock.json"),
				noFallbackToUnapproved: true,
				disallowPaidFallback: true,
				internalDataTiersNotContractualProof: true,
			},
			preventiveLimits: {
				allowLiveExecution: true,
				liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
				allowedDataClasses: ["D0"],
				maxProcessesTotal: 2,
				maxCumulativeTokensTotal: 100_000,
				maxCumulativeStreamStepEvents: 10,
				maxCumulativeWallClockMs: 30_000,
				reactiveMaxMeteredUsd: 0.05,
				providerBillingCapGuaranteed: false,
				requirePureStockS0: false,
				unknownQuotaException: { enabled: true, scope: "canary_d0_only", maxProcesses: 2, rationale: "test" },
			},
			reactiveLimits: { maxStreamStepEventsPerTurn: 10, maxTotalTokensPerTurn: 100_000, maxWallClockMs: 30_000, maxObservedMeteredUsd: 0.05 },
			testCommandOverride: { command: process.execPath, args: [mockScript] },
		});

		const res = await adapter.execute({
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			mediation: "none",
			sessionId: "s-corrob",
			resumed: false,
			parentSessionId: null,
			absenceCatchup: null,
			identity: { projectId: "poda-p03-3", workspacePath: ws, accountKey: "acc", model: "opencode/deepseek-v4.1-flash-free", harness: "opencode", cliVersion: "2.5.1", toolConfigHash: "t", effectivePolicyHash: "p", capsuleIsolation: "certified", fingerprintSha256: "fp-corrob" },
			prompt: "impact",
			allowedMcps: ["codegraph"],
			plannedBackpack: plan,
			ecosystemCatalog: cat,
			dryRun: false,
		});
		assert.ok(res.verifiedUsedCapabilityIds?.includes("mcp:codegraph"));
		assert.deepEqual(res.unverifiableUsageIds, []);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #3: DeliveryModality (OMIT/EXPOSE/RESOLVE/SPECIALIZE) stays orthogonal and prevents S1 leakage when RESOLVE is active", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-mod-"));
	try {
		const f2v2Mod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const ws = join(dir, "ws");
		const { codegraphGuidancePath } = f2v2Mod.buildFrozenF2v2Workspace(ws, { initCodeGraph: false, externalGuidanceDir: join(dir, "guid") });
		const san = f2v2Mod.buildF2v2SanitizedHomeDir(join(dir, "san"));
		const cat = f2v2Mod.buildP033EcosystemCatalog({ workspaceDir: ws, opencodeConfigPath: san.opencodeConfigPath, codegraphGuidancePath, armId: "D-L0-RESOLVE" });

		// RESOLVE: codegraph selected with modality "resolve", guidance NOT loaded, S0 MCPs compiled on disk!
		const planResolve = await planTaskBackpack({
			taskId: "t-res",
			projectId: "poda-p03-3",
			prompt: "callers impact formatCurrencyValue",
			taskClass: "multi_module",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			targetHarness: "opencode",
			catalog: cat,
			preferredModalities: { "mcp:codegraph": "resolve", "instruction:mandatory-safety": "omit" },
		});
		assert.equal(planResolve.modalityByCapabilityId?.["mcp:codegraph"], "resolve");
		// Mandatory controls CANNOT be forced to OMIT!
		assert.equal(planResolve.modalityByCapabilityId?.["instruction:mandatory-safety"], "expose");
		assert.equal(planResolve.selected.some((s) => s.id === "instruction:codegraph-guidance"), false);

		const compiledResolve = DEFAULT_BACKPACK_COMPILER_REGISTRY.compile({
			harness: "opencode",
			runId: "r-res",
			sessionId: "s-res",
			plan: planResolve,
			catalog: cat,
			homeDir: san.homeDir,
			iduHome: join(dir, "idu"),
		});
		assert.deepEqual(compiledResolve.capsule.manifest.resolvedMcps, []);
		assert.equal(compiledResolve.deliveredReport.deliveredMatchesPlan, true);
		if (compiledResolve.capsule.capsuleDir) {
			cleanupWorkerCapsule(compiledResolve.capsule.capsuleDir, join(dir, "idu"));
		}

		// EXPOSE: materializes codegraph + codegraph-guidance on disk cleanly, distinct fingerprint!
		const planExpose = await planTaskBackpack({
			taskId: "t-exp",
			projectId: "poda-p03-3",
			prompt: "callers impact formatCurrencyValue",
			taskClass: "multi_module",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			targetHarness: "opencode",
			catalog: cat,
			preferredModalities: { "mcp:codegraph": "expose" },
		});
		assert.notEqual(planResolve.backpackFingerprint, planExpose.backpackFingerprint);
		assert.equal(planExpose.selected.some((s) => s.id === "instruction:codegraph-guidance"), true);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #4: Deterministic resolver handles CodeGraph JSON mock, TS AST, unseen holdouts, ambiguity, and forbidden verifier guard", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-res-"));
	try {
		const f2v2Mod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);

		// A. Holdout 1 (completely unseen filenames/symbol `computeAdjustedTax`, aliased + re-export + shadow + barrel)
		const h1 = join(dir, "holdout1");
		f2v2Mod.buildHoldoutAliasBarrelWorkspace(h1);
		const r1 = resolveStructuralImpact({ workspacePath: h1, targetSymbol: "computeAdjustedTax", mode: "ast_only" });
		assert.equal(r1.ok, true);
		assert.deepEqual(r1.definitionFiles, f2v2Mod.HOLDOUT_1_EXPECTED.definitionFiles);
		assert.deepEqual(r1.intraFileCallers, f2v2Mod.HOLDOUT_1_EXPECTED.intraFileCallers);
		assert.deepEqual(r1.directExternalCallerFiles, f2v2Mod.HOLDOUT_1_EXPECTED.directExternalCallerFiles);
		assert.deepEqual(r1.directReexporterFiles, f2v2Mod.HOLDOUT_1_EXPECTED.directReexporterFiles);
		assert.deepEqual(r1.transitiveCallerFiles, f2v2Mod.HOLDOUT_1_EXPECTED.transitiveCallerFiles);
		assert.deepEqual(r1.transitiveBarrelFiles, f2v2Mod.HOLDOUT_1_EXPECTED.transitiveBarrelFiles);
		assert.deepEqual(r1.testFilesUsingSymbol, f2v2Mod.HOLDOUT_1_EXPECTED.testFilesUsingSymbol);
		assert.equal(r1.ambiguities.shadowedSameNameCallsIgnored, 1);
		assert.equal(r1.costs.llmTokensUsed, 0);
		assert.equal(r1.costs.additionalSpendUsd, 0);

		// B. Holdout 2 (`* as pricing` namespace + noise + dynamic bracket call -> analysisComplete MUST be false!)
		const h2 = join(dir, "holdout2");
		f2v2Mod.buildHoldoutNamespaceChainWorkspace(h2);
		const r2 = resolveStructuralImpact({ workspacePath: h2, targetSymbol: "applyRoundingTier", mode: "ast_only" });
		assert.equal(r2.ok, true);
		assert.deepEqual(r2.definitionFiles, f2v2Mod.HOLDOUT_2_EXPECTED.definitionFiles);
		assert.deepEqual(r2.directExternalCallerFiles, f2v2Mod.HOLDOUT_2_EXPECTED.directExternalCallerFiles);
		assert.deepEqual(r2.transitiveCallerFiles, f2v2Mod.HOLDOUT_2_EXPECTED.transitiveCallerFiles);
		assert.equal(r2.ambiguities.unresolvedDynamicStringRefs, 1);
		assert.equal(r2.ambiguities.analysisComplete, false);
		assert.ok(r2.ambiguities.warnings.length >= 1);

		// C. CodeGraph CLI JSON engine with mocked index & output + verifier exclusion check
		const h3 = join(dir, "f2v2");
		f2v2Mod.buildFrozenF2v2Workspace(h3, { initCodeGraph: false });
		// Deliberately place a file matching hidden verifier pattern inside workspace: resolver MUST ignore it!
		writeFileSync(join(h3, "hidden-f2v2.mjs"), 'import { formatCurrencyValue } from "./src/formatter.mjs"; formatCurrencyValue(1);', "utf8");
		mkdirSync(join(h3, ".codegraph"), { recursive: true });
		writeFileSync(join(h3, ".codegraph", "codegraph.db"), "mock", "utf8");

		const rCg = resolveStructuralImpact({
			workspacePath: h3,
			targetSymbol: "formatCurrencyValue",
			mode: "dual_verify",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") return "Index is up to date";
				if (args[0] === "callers") {
					return JSON.stringify({
						ambiguous: false,
						targets: [{ name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 }],
						definitions: [{
							definition: { name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 },
							callers: [
								{ name: "formatExpressionResult", kind: "function", filePath: "src/formatter.mjs", relationships: ["calls"] },
								{ name: "renderInvoiceTotal", kind: "function", filePath: "src/invoice.mjs", relationships: ["calls"] },
								{ name: "runCalcPipeline", kind: "function", filePath: "src/pipeline.mjs", relationships: ["calls"] },
								{ name: "formatReportLine", kind: "function", filePath: "src/report.mjs", relationships: ["calls"] },
								{ name: "pipeline.test.mjs", kind: "file", filePath: "test/pipeline.test.mjs", relationships: ["imports", "calls"] },
								{ name: "invoice.test.mjs", kind: "file", filePath: "test/invoice.test.mjs", relationships: ["imports", "calls"] },
							],
						}],
					});
				}
				return JSON.stringify({
					ambiguous: false,
					affected: [
						{ name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 },
						{ name: "runBatchSummary", kind: "function", filePath: "src/batch.mjs", startLine: 2 },
						{ name: "renderCliStatusRow", kind: "function", filePath: "src/cli-helper.mjs", startLine: 2 },
						{ name: "index.mjs", kind: "file", filePath: "src/index.mjs", startLine: 1 },
					],
				});
			},
		});
		assert.deepEqual(rCg.provenance.enginesRun, ["codegraph_cli_json", "typescript_ast_typechecker"]);
		assert.equal(rCg.provenance.codegraphVersion, "1.6.7");
		assert.equal(rCg.provenance.codegraphIndexFresh, true);
		assert.deepEqual(rCg.directExternalCallerFiles, ["src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"]);
		assert.deepEqual(rCg.transitiveCallerFiles, ["src/batch.mjs", "src/cli-helper.mjs"]);
		assert.deepEqual(rCg.transitiveBarrelFiles, ["src/index.mjs"]);
		assert.equal(rCg.ambiguities.analysisComplete, true);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #5: R0+R1 composition injects verified compact brief into S0 executor, invalidates on mutation, and honors D3 privacy gate", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-r0r1-"));
	try {
		const f2v2Mod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const ws = join(dir, "ws");
		const { codegraphGuidancePath } = f2v2Mod.buildFrozenF2v2Workspace(ws, { initCodeGraph: false, externalGuidanceDir: join(dir, "guid") });
		const san = f2v2Mod.buildF2v2SanitizedHomeDir(join(dir, "san"));
		const cat = f2v2Mod.buildP033EcosystemCatalog({ workspaceDir: ws, opencodeConfigPath: san.opencodeConfigPath, codegraphGuidancePath, armId: "D-L0-RESOLVE" });

		const capturedPrompts: string[] = [];
		const capturedMcps: string[][] = [];
		const stubExec = {
			adapterId: "sim:opencode",
			harness: "opencode",
			cliVersion: "2.5.1",
			dryRunSafe: true,
			canApproveSecurity: false as const,
			async execute(plan: { prompt: string; allowedMcps: string[]; sessionId: string }) {
				capturedPrompts.push(plan.prompt);
				capturedMcps.push(plan.allowedMcps);
				return {
					ok: true,
					provenance: "simulated_adapter" as const,
					outcomeUnknown: false,
					observedCacheWarmth: "unknown" as const,
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					latencyMs: 5,
					summary: "ok",
					changedFiles: [],
					commitRef: null,
					nativeSessionId: `ses_${plan.sessionId}`,
				};
			},
		};

		const ctrl = new PodaController({
			conversationId: "p033-r0r1",
			projectId: "poda-p03-3",
			workspacePath: ws,
			stateRootDir: join(dir, "state"),
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "poda-p03-3",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
				policy: { ...DEFAULT_ADVISOR_POLICY, policyVersion: "p03.3-v1", maxMeteredSpendUsd: 0.05 },
			}),
			executors: { opencode: stubExec },
			ecosystemCatalog: cat,
		});

		let injectedPreCheck = false;
		const turn = await ctrl.handleTurn({
			taskId: "t-r0r1-stale",
			prompt: "Refactor formatCurrencyValue",
			taskClass: "multi_module",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			preferredModalities: { "mcp:codegraph": "resolve" },
			structuralPreResolve: {
				targetSymbol: "formatCurrencyValue",
				mode: "ast_only",
				beforeR1FreshnessCheck: (art) => {
					assert.equal(isStructuralImpactArtifactFresh(ws, art).fresh, true);
					// Mutate workspace after R0 resolves to trigger staleness invalidation & re-resolution!
					writeFileSync(
						join(ws, "src", "extra-caller.mjs"),
						'import { formatCurrencyValue } from "./formatter.mjs";\nexport function runExtra(v) { return formatCurrencyValue(v); }\n',
						"utf8",
					);
					injectedPreCheck = true;
				},
			},
			candidates: [{
				candidateId: "oc:s0",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "OpenCode S0",
				harness: "opencode",
				model: "opencode/deepseek-v4.1-flash-free",
				billingKind: "free",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: { egress: "remote_endpoint", training: "unknown", retention: "unknown", policyVerified: true, effectiveProvider: "opencode", effectiveAccount: "free", effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions", noFallbackToUnapproved: true },
				tools: [],
				activeControls: ["independent_verifier"],
				economics: { meteredCostUsd: 0, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 1000, overhead: { startupMs: 0, startupUsdEq: 0, sessionSwitchUsdEq: 0, cacheLossUsdEq: 0, toolSurfaceUsdEq: 0, classificationUsdEq: 0, auditAndReviewUsdEq: 0, expectedReworkUsdEq: 0, coordinationIncludedInParentTelemetry: true } },
				quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			}],
		});

		assert.equal(injectedPreCheck, true);
		assert.deepEqual(capturedMcps[0], []);
		assert.ok(capturedPrompts[0].includes("src/extra-caller.mjs"), "Re-resolved R0 brief must reflect newly added caller after staleness invalidation");
		assert.ok(turn.route.warnings.some((w) => w.includes("invalidated before R1 launch")));
		assert.equal(turn.inferenceTelemetry.deterministicToolProcesses, 2);

		// D3 remote privacy gate still blocks before R0+R1 runs!
		const d3Turn = await ctrl.handleTurn({
			taskId: "t-r0r1-d3",
			prompt: "Refactor secret",
			taskClass: "multi_module",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D3",
			preferredModalities: { "mcp:codegraph": "resolve" },
			structuralPreResolve: { targetSymbol: "formatCurrencyValue", mode: "ast_only" },
			candidates: [{
				candidateId: "oc:remote",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				label: "OpenCode remote",
				harness: "opencode",
				model: "opencode/deepseek-v4.1-flash-free",
				billingKind: "free",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: { egress: "remote_endpoint", training: "unknown", retention: "unknown", policyVerified: true, effectiveProvider: "opencode", effectiveAccount: "free", effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions", noFallbackToUnapproved: true },
				tools: [],
				activeControls: ["independent_verifier"],
				economics: { meteredCostUsd: 0, apiEquivalentUsd: 0.01, quotaDeltaByAccount: {}, latencyMs: 1000, overhead: { startupMs: 0, startupUsdEq: 0, sessionSwitchUsdEq: 0, cacheLossUsdEq: 0, toolSurfaceUsdEq: 0, classificationUsdEq: 0, auditAndReviewUsdEq: 0, expectedReworkUsdEq: 0, coordinationIncludedInParentTelemetry: true } },
				quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
			}],
		});
		assert.equal(d3Turn.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(capturedPrompts.length, 1);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #6: F2-v2 corpus eliminates S0/S1 instruction leakage, preserves F2-v1, and runs 3-arm dry-run cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-f2v2-dry-"));
	try {
		assert.deepEqual(
			P033_F2V2_BLOCK_MATRIX.map((u) => u.unitId),
			["F2v2-B-r1", "F2v2-D-L0-EXPOSE-r1", "F2v2-D-L0-RESOLVE-r1"],
		);
		const summary = summarizeP032Matrix(P033_F2V2_BLOCK_MATRIX, "f2v2_block_3arm");
		assert.equal(summary.unitCount, 3);
		assert.equal(summary.totalLlmProcessesPlanned, 3);

		const runnerMod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "run-p03-3-f2v2.mjs")).href);
		const res = await runnerMod.runP033F2v2DryRun({ runDir: dir, runId: "p033-dry-test", live: false, initCodeGraph: false });
		assert.equal(res.mode, "dry-run");
		assert.equal(res.totalAgentProcessesStarted, 0);
		assert.equal(res.unitResults.length, 3);

		for (const u of res.unitResults) {
			assert.equal(u.workspaceHasCodegraphGuidanceLeak, false);
		}
		const armB = res.unitResults.find((u: Record<string, unknown>) => u.armId === "B");
		const armExpose = res.unitResults.find((u: Record<string, unknown>) => u.armId === "D-L0-EXPOSE");
		const armResolve = res.unitResults.find((u: Record<string, unknown>) => u.armId === "D-L0-RESOLVE");

		assert.deepEqual(armB.deliveredAllowedMcps, []);
		assert.equal(armB.r0ArtifactInjectedInPrompt, false);
		assert.deepEqual(armExpose.deliveredAllowedMcps, ["codegraph"]);
		assert.equal(armExpose.selectedIds.includes("instruction:codegraph-guidance"), true);
		assert.equal(armExpose.r0ArtifactInjectedInPrompt, false);
		assert.deepEqual(armResolve.deliveredAllowedMcps, []);
		assert.equal(armResolve.selectedIds.includes("instruction:codegraph-guidance"), false);
		assert.equal(armResolve.r0ArtifactInjectedInPrompt, true);
		assert.equal(armResolve.deterministicToolProcesses, 1);

		// Verify F2-v2 verifier rejects baseline and accepts valid F2-v2 artifacts + tests without leaking definitionModule
		const verifMod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const vWs = join(dir, "verif-ws");
		verifMod.buildFrozenF2v2Workspace(vWs, { initCodeGraph: false });
		assert.equal(verifMod.verifyF2v2Externally(vWs).verifiedPass, false);

		mkdirSync(join(vWs, "reports"), { recursive: true });
		writeFileSync(join(vWs, "reports", "impact-analysis-v2.json"), JSON.stringify(verifMod.F2V2_GROUND_TRUTH, null, 2), "utf8");
		// Inject a decoy mistake (definitionModule inside directExternalCallerFiles) -> MUST fail!
		writeFileSync(
			join(vWs, "reports", "impact-analysis-v2.json"),
			JSON.stringify({ ...verifMod.F2V2_GROUND_TRUTH, directExternalCallerFiles: ["src/formatter.mjs", "src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"] }),
			"utf8",
		);
		assert.equal(verifMod.verifyF2v2Externally(vWs).impactPass, false);

		// Restore exact F2-v2 impact report + valid refactor & test -> MUST pass!
		writeFileSync(
			join(vWs, "reports", "impact-analysis-v2.json"),
			JSON.stringify({
				targetSymbol: "formatCurrencyValue",
				definitionModule: "src/formatter.mjs",
				intraFileCallers: ["formatExpressionResult"],
				directExternalCallerFiles: ["src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"],
				directReexporterFiles: [],
				transitiveCallerFiles: ["src/batch.mjs", "src/cli-helper.mjs"],
				transitiveBarrelFiles: ["src/index.mjs"],
				testFilesUsingSymbol: ["test/invoice.test.mjs", "test/pipeline.test.mjs", "test/report.test.mjs"],
			}),
			"utf8",
		);
		writeFileSync(
			join(vWs, "src", "formatter.mjs"),
			[
				'import { evaluateExpression } from "./evaluator.mjs";',
				'import { normalizeAmount } from "./currency.mjs";',
				"export function formatCurrencyValue(value, currency = 'USD', options = {}) {",
				"  const n = normalizeAmount(value);",
				"  const pos = options?.showPositiveSign === true;",
				"  const sign = n < 0 ? '-' : pos && n > 0 ? '+' : '';",
				"  return `${sign}${currency} ${Math.abs(n).toFixed(2)}`;",
				"}",
				"export function formatExpressionResult(source, currency = 'USD') { return formatCurrencyValue(evaluateExpression(source), currency); }",
				"",
			].join("\n"),
			"utf8",
		);
		writeFileSync(
			join(vWs, "src", "report.mjs"),
			'import { formatCurrencyValue } from "./formatter.mjs";\nexport function formatReportLine(label, amount, currency = "USD", options = {}) { return `${label}: ${formatCurrencyValue(amount, currency, options)}`; }\n',
			"utf8",
		);
		writeFileSync(
			join(vWs, "test", "report.test.mjs"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { formatReportLine } from "../src/report.mjs";\ntest("report", () => { assert.equal(formatReportLine("A", 5, "USD", { showPositiveSign: true }), "A: +USD 5.00"); });\n',
			"utf8",
		);
		const vOk = verifMod.verifyF2v2Externally(vWs);
		assert.equal(vOk.verifiedPass, true);
		assert.equal(vOk.impactPass, true);
		assert.equal(vOk.hiddenPass, true);

		await assert.rejects(() => runnerMod.runP033F2v2DryRun({ runDir: dir, live: true }), /prohibits live execution/i);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #7: Structural resolver realpath containment blocks symlinks and directory junctions escaping workspace root", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-junction-"));
	try {
		const ws = join(dir, "ws");
		const outsideDir = join(dir, "outside-secret");
		mkdirSync(join(ws, "src"), { recursive: true });
		mkdirSync(outsideDir, { recursive: true });
		writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "junction-test", type: "module" }) + "\n", "utf8");
		writeFileSync(
			join(ws, "src", "entry.mjs"),
			'export function targetFn(x) { return x + 1; }\nexport function localCaller(x) { return targetFn(x); }\n',
			"utf8",
		);
		// Outside secret file that MUST NEVER be read even if linked via NTFS junction / symlink
		writeFileSync(
			join(outsideDir, "outside-secret.mjs"),
			'import { targetFn } from "../../ws/src/entry.mjs";\nexport const SECRET_CRED = "sk-live-do-not-read";\nexport function outsideCall(v) { return targetFn(v); }\n',
			"utf8",
		);
		const linkPath = join(ws, "src", "escaped-dir");
		symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");

		const astRes = await resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "targetFn",
			mode: "ast_only",
		});
		assert.equal(astRes.definitionFiles.includes("src/entry.mjs"), true);
		assert.equal(astRes.directExternalCallerFiles.some((f) => f.includes("outside-secret") || f.includes("escaped-dir")), false);
		assert.equal(astRes.provenance.blockedOutOfBoundsPaths.length >= 1, true);
		assert.equal(astRes.ambiguities.warnings.some((w: string) => w.includes("escaped-dir")), true);

		// Also verify out-of-bounds targetFileHint is blocked rather than analyzed
		assert.throws(
			() =>
				resolveStructuralImpact({
					workspacePath: ws,
					targetSymbol: "targetFn",
					targetFileHint: join(linkPath, "outside-secret.mjs"),
					mode: "ast_only",
				}),
			/Rejected out-of-bounds targetFileHint outside workspace boundary/i,
		);
		// A file that does not exist yet, under the link, is outside too: it is judged by the link it would be created in.
		assert.throws(
			() =>
				resolveStructuralImpact({
					workspacePath: ws,
					targetSymbol: "targetFn",
					targetFileHint: "src/escaped-dir/not-created-yet/new.mjs",
					mode: "ast_only",
				}),
			/Rejected out-of-bounds targetFileHint outside workspace boundary/i,
		);
		// A dangling link (its target is gone) is refused too, even for a file under it.
		const dangling = join(ws, "src", "dangling-dir");
		const goneDir = join(dir, "gone-outside");
		mkdirSync(goneDir, { recursive: true });
		symlinkSync(goneDir, dangling, process.platform === "win32" ? "junction" : "dir");
		rmSync(goneDir, { recursive: true, force: true });
		assert.throws(
			() => resolveStructuralImpact({ workspacePath: ws, targetSymbol: "targetFn", targetFileHint: "src/dangling-dir/new.mjs", mode: "ast_only" }),
			/Rejected out-of-bounds targetFileHint outside workspace boundary/i,
		);
		// While a missing file inside the workspace is still accepted.
		assert.doesNotThrow(() =>
			resolveStructuralImpact({ workspacePath: ws, targetSymbol: "targetFn", targetFileHint: "src/not-created-yet.mjs", mode: "ast_only" }),
		);
	} finally {
		safeRm(dir);
	}
});

test("P03.3 #8: F2-v2 9-process counterbalanced matrix, holdout verifiers, fail-closed live gates, and dry-run execute cleanly", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p033-pilot9-dry-"));
	try {
		assert.deepEqual(
			P033_F2V2_PILOT_9_MATRIX.map((u) => `${u.blockIndex}:${u.corpusVariant}:${u.armId}`),
			[
				"1:f2v2_base:B",
				"1:f2v2_base:D-L0-EXPOSE",
				"1:f2v2_base:D-L0-RESOLVE",
				"2:holdout_1_alias_barrel:D-L0-EXPOSE",
				"2:holdout_1_alias_barrel:D-L0-RESOLVE",
				"2:holdout_1_alias_barrel:B",
				"3:holdout_2_namespace_dyn:D-L0-RESOLVE",
				"3:holdout_2_namespace_dyn:B",
				"3:holdout_2_namespace_dyn:D-L0-EXPOSE",
			],
		);
		const summary = summarizeP032Matrix(P033_F2V2_PILOT_9_MATRIX, "f2v2_pilot_3x3");
		assert.equal(summary.unitCount, 9);
		assert.equal(summary.totalWorkerProcessesPlanned, 9);
		assert.equal(summary.totalLlmProcessesPlanned, 9);

		const runnerMod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "run-p03-3-f2v2.mjs")).href);
		const dryRes = await runnerMod.runP033F2v2Pilot({
			runDir: join(dir, "dry"),
			runId: "p033-pilot9-dry-test",
			live: false,
			initCodeGraph: false,
		});
		assert.equal(dryRes.mode, "dry-run");
		assert.equal(dryRes.unitsCompleted, 9);
		assert.equal(dryRes.totalAgentProcessesStarted, 0);
		assert.equal(dryRes.haltedEarly, false);
		assert.equal(dryRes.unitResults.every((u: Record<string, unknown>) => u.workspaceHasCodegraphGuidanceLeak === false), true);
		const b3Resolve = dryRes.unitResults.find((u: Record<string, unknown>) => u.unitId === "F2v2-B3-D-L0-RESOLVE-r1");
		assert.equal(b3Resolve.r0ArtifactInjectedInPrompt, true);
		assert.equal(b3Resolve.r0LocalResolver.analysisComplete, false);
		assert.equal(b3Resolve.r0LocalResolver.unresolvedDynamicStringRefs >= 1, true);

		// Live mode MUST fail closed without auth token and preflight attestation
		await assert.rejects(
			() => runnerMod.runP033F2v2Pilot({ runDir: join(dir, "live-no-auth"), live: true }),
			/invalid or missing EXPLICIT_LIVE_AUTHORIZED/i,
		);
		await assert.rejects(
			() =>
				runnerMod.runP033F2v2Pilot({
					runDir: join(dir, "live-no-att"),
					live: true,
					authToken: EXPLICIT_LIVE_AUTH_TOKEN,
				}),
			/Missing preflight attestation/i,
		);

		// Validate H1 & H2 external verifiers independently (reject baseline, pass valid edit, H2 enforces noise & uncertainty)
		const verifMod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const h1Ws = join(dir, "h1-ws");
		verifMod.buildHoldoutAliasBarrelWorkspace(h1Ws, { initCodeGraph: false });
		assert.equal(verifMod.verifyHoldout1Externally(h1Ws).verifiedPass, false);
		mkdirSync(join(h1Ws, "reports"), { recursive: true });
		writeFileSync(
			join(h1Ws, "reports", "impact-analysis-v2.json"),
			JSON.stringify({
				targetSymbol: "computeAdjustedTax",
				definitionModule: "src/tax-core.mjs",
				intraFileCallers: ["computeGrossTax"],
				directExternalCallerFiles: ["src/tax-aliased.mjs"],
				directReexporterFiles: ["src/tax-facade.mjs"],
				transitiveCallerFiles: ["src/ledger-job.mjs"],
				transitiveBarrelFiles: ["src/public-api.mjs"],
				testFilesUsingSymbol: ["test/tax.test.mjs", "test/tax-aliased.test.mjs"],
			}),
			"utf8",
		);
		writeFileSync(
			join(h1Ws, "src", "tax-core.mjs"),
			"export function computeAdjustedTax(base, rate = 0.21, options = {}) { const raw = base * rate; return options?.roundCents === true ? Math.round(raw * 100) / 100 : raw; }\nexport function computeGrossTax(base) { return computeAdjustedTax(base, 0.25); }\n",
			"utf8",
		);
		writeFileSync(
			join(h1Ws, "src", "tax-aliased.mjs"),
			'import { computeAdjustedTax as calcTax } from "./tax-core.mjs";\nexport function priceWithTax(x, options = {}) { return x + calcTax(x, 0.21, options); }\n',
			"utf8",
		);
		writeFileSync(
			join(h1Ws, "test", "tax-aliased.test.mjs"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { priceWithTax } from "../src/tax-aliased.mjs";\ntest("h1", () => { assert.equal(priceWithTax(10.05, { roundCents: true }), 12.16); });\n',
			"utf8",
		);
		assert.equal(verifMod.verifyHoldout1Externally(h1Ws).verifiedPass, true);

		const h2Ws = join(dir, "h2-ws");
		verifMod.buildHoldoutNamespaceChainWorkspace(h2Ws, { initCodeGraph: false });
		assert.equal(verifMod.verifyHoldout2Externally(h2Ws).verifiedPass, false);
		mkdirSync(join(h2Ws, "reports"), { recursive: true });
		writeFileSync(
			join(h2Ws, "src", "pricing.mjs"),
			'export function applyRoundingTier(n, mode = "round") { return mode === "ceil" ? Math.ceil(n * 100) / 100 : Math.round(n * 100) / 100; }\n',
			"utf8",
		);
		writeFileSync(
			join(h2Ws, "src", "cart.mjs"),
			'import * as pricing from "./pricing.mjs";\nexport function cartTotal(v, mode = "round") { return pricing.applyRoundingTier(v, mode); }\n',
			"utf8",
		);
		writeFileSync(
			join(h2Ws, "src", "checkout.mjs"),
			'import { cartTotal } from "./cart.mjs";\nexport function finishOrder(v, mode = "round") { return cartTotal(v, mode); }\n',
			"utf8",
		);
		writeFileSync(
			join(h2Ws, "test", "checkout.test.mjs"),
			'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { finishOrder } from "../src/checkout.mjs";\ntest("h2", () => { assert.equal(finishOrder(19.991, "ceil"), 20); });\n',
			"utf8",
		);
		// Noise leak or missing uncertainty MUST fail impactPass
		writeFileSync(
			join(h2Ws, "reports", "impact-analysis-v2.json"),
			JSON.stringify({
				targetSymbol: "applyRoundingTier",
				definitionModule: "src/pricing.mjs",
				intraFileCallers: [],
				directExternalCallerFiles: ["src/cart.mjs", "src/noise.mjs"],
				directReexporterFiles: [],
				transitiveCallerFiles: ["src/checkout.mjs"],
				transitiveBarrelFiles: [],
				testFilesUsingSymbol: ["test/pricing.test.mjs"],
				dynamicOrUncertainFiles: [],
				analysisComplete: true,
			}),
			"utf8",
		);
		assert.equal(verifMod.verifyHoldout2Externally(h2Ws).impactPass, false);
		// Honest uncertainty & zero noise -> MUST pass!
		writeFileSync(
			join(h2Ws, "reports", "impact-analysis-v2.json"),
			JSON.stringify({
				targetSymbol: "applyRoundingTier",
				definitionModule: "src/pricing.mjs",
				intraFileCallers: [],
				directExternalCallerFiles: ["src/cart.mjs"],
				directReexporterFiles: [],
				transitiveCallerFiles: ["src/checkout.mjs"],
				transitiveBarrelFiles: [],
				testFilesUsingSymbol: ["test/pricing.test.mjs", "test/checkout.test.mjs"],
				dynamicOrUncertainFiles: ["src/dyn-dispatch.mjs"],
				analysisComplete: false,
			}),
			"utf8",
		);
		const h2Ok = verifMod.verifyHoldout2Externally(h2Ws);
		assert.equal(h2Ok.verifiedPass, true);
		assert.equal(h2Ok.honestUncertaintyObserved, true);
	} finally {
		safeRm(dir);
	}
});

test("P03.3.1 #9: CodeGraph 1.6.7 positional status --json freshness, stale index, provider errors, and AST fallback", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p0331-cg-"));
	try {
		const f2v2Mod = await import(pathToFileURL(resolveRepoScript("poda-p03-3-f2v2", "f2v2-corpus-and-verifiers.mjs")).href);
		const ws = join(dir, "ws");
		f2v2Mod.buildFrozenF2v2Workspace(ws, { initCodeGraph: false });
		mkdirSync(join(ws, ".codegraph"), { recursive: true });
		writeFileSync(join(ws, ".codegraph", "codegraph.db"), "mock", "utf8");

		const validCallers = JSON.stringify({
			ambiguous: false,
			targets: [{ name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 }],
			definitions: [{
				definition: { name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 },
				callers: [
					{ name: "formatExpressionResult", kind: "function", filePath: "src/formatter.mjs", relationships: ["calls"] },
					{ name: "renderInvoiceTotal", kind: "function", filePath: "src/invoice.mjs", relationships: ["calls"] },
					{ name: "runCalcPipeline", kind: "function", filePath: "src/pipeline.mjs", relationships: ["calls"] },
					{ name: "formatReportLine", kind: "function", filePath: "src/report.mjs", relationships: ["calls"] },
				],
			}],
		});
		const validImpact = JSON.stringify({
			ambiguous: false,
			affected: [
				{ name: "formatCurrencyValue", kind: "function", filePath: "src/formatter.mjs", startLine: 4 },
				{ name: "runBatchSummary", kind: "function", filePath: "src/batch.mjs", startLine: 2 },
				{ name: "renderCliStatusRow", kind: "function", filePath: "src/cli-helper.mjs", startLine: 2 },
				{ name: "index.mjs", kind: "file", filePath: "src/index.mjs", startLine: 1 },
			],
		});

		// 1. Strict CodeGraph 1.6.7 flag validator: `status` MUST use positional `[path]` (never `--path`), while callers/impact use `--path`.
		const seenStatusArgs: string[][] = [];
		const rFresh = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "formatCurrencyValue",
			mode: "auto",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") {
					seenStatusArgs.push(args);
					assert.equal(args.includes("--path"), false, "codegraph status MUST NOT pass --path in v1.6.7");
					assert.equal(args.includes("--json"), true);
					assert.equal(args[args.length - 1], resolve(ws));
					return JSON.stringify({
						initialized: true,
						version: "1.6.7",
						pendingChanges: { added: 0, modified: 0, removed: 0 },
						rebuildInProgress: false,
						worktreeMismatch: null,
						index: { state: "complete", filesNeedingReindex: 0, filesWithParseErrors: 0 },
					});
				}
				assert.equal(args.includes("--path"), true);
				if (args[0] === "callers") return validCallers;
				return validImpact;
			},
		});
		assert.equal(seenStatusArgs.length, 1);
		assert.equal(rFresh.provenance.codegraphIndexFresh, true);
		assert.equal(rFresh.ambiguities.analysisComplete, true);
		assert.deepEqual(rFresh.provenance.enginesRun, ["codegraph_cli_json"]);

		// 2. Stale index via status JSON (`pendingChanges.modified > 0`) MUST mark `codegraphIndexFresh=false`, fall back to AST in `auto`, and keep `analysisComplete=false`.
		const rStale = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "formatCurrencyValue",
			mode: "auto",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") {
					return JSON.stringify({
						initialized: true,
						pendingChanges: { added: 0, modified: 2, removed: 0 },
						rebuildInProgress: false,
						worktreeMismatch: null,
						index: { state: "complete", filesNeedingReindex: 0, filesWithParseErrors: 0 },
					});
				}
				return args[0] === "callers" ? validCallers : validImpact;
			},
		});
		assert.equal(rStale.ok, true);
		assert.equal(rStale.provenance.codegraphIndexFresh, false);
		assert.equal(rStale.provenance.enginesRun.includes("typescript_ast_typechecker"), true);
		assert.equal(rStale.ambiguities.analysisComplete, false);
		assert.equal(rStale.ambiguities.warnings.some((w) => /stale/i.test(w)), true);

		// 3. Stale `changedOnDisk` in callers JSON also triggers staleness & AST fallback
		const rChangedOnDisk = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "formatCurrencyValue",
			mode: "auto",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") {
					return JSON.stringify({
						initialized: true,
						pendingChanges: { added: 0, modified: 0, removed: 0 },
						index: { state: "complete", filesNeedingReindex: 0, filesWithParseErrors: 0 },
					});
				}
				if (args[0] === "callers") {
					return JSON.stringify({ ...JSON.parse(validCallers), changedOnDisk: ["src/formatter.mjs"] });
				}
				return validImpact;
			},
		});
		assert.equal(rChangedOnDisk.provenance.codegraphIndexFresh, false);
		assert.equal(rChangedOnDisk.ambiguities.analysisComplete, false);
		assert.equal(rChangedOnDisk.ambiguities.warnings.some((w) => /changed files on disk/i.test(w)), true);

		// 4. Local provider errors (binary crash / corrupted JSON) in `auto` MUST fall back to TS AST without inventing completeness
		const rErrFallback = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "formatCurrencyValue",
			mode: "auto",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") throw new Error("codegraph local daemon error");
				throw new Error("should not query after failed status");
			},
		});
		assert.equal(rErrFallback.ok, true);
		assert.deepEqual(rErrFallback.provenance.enginesRun, ["codegraph_cli_json", "typescript_ast_typechecker"]);
		assert.deepEqual(rErrFallback.directExternalCallerFiles, ["src/invoice.mjs", "src/pipeline.mjs", "src/report.mjs"]);
		assert.equal(rErrFallback.ambiguities.analysisComplete, false);
		assert.equal(rErrFallback.ambiguities.warnings.some((w) => /status check failed/i.test(w)), true);

		const rBadJsonFallback = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: "formatCurrencyValue",
			mode: "auto",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") return "{invalid-json";
				return "{}";
			},
		});
		assert.equal(rBadJsonFallback.ok, true);
		assert.deepEqual(rBadJsonFallback.provenance.enginesRun, ["codegraph_cli_json", "typescript_ast_typechecker"]);
		assert.equal(rBadJsonFallback.ambiguities.analysisComplete, false);
	} finally {
		safeRm(dir);
	}
});

test("P03.3.1 #10: HTTP 429 availability separation preserves FAIL/unknown_outcome untouched and enforces revision boundary", () => {
	const dir = mkdtempSync(join(tmpdir(), "p0331-avail-"));
	try {
		const rec = buildP033F2v2PartialPilotAvailabilityRecord(() => "2026-12-13T22:50:00.000Z");
		assert.equal(rec.targetRunId, "p03.3-f2v2-ac88afb-20261213-223500");
		assert.equal(rec.preservedOriginalVerdict.outcomeCategory, "unknown_outcome");
		assert.equal(rec.preservedOriginalVerdict.verifiedPass, false);
		assert.equal(rec.preservedOriginalVerdict.historicalRecordsUntouched, true);
		assert.equal(rec.doesNotFlipFailToPass, true);
		assert.equal(verifyHistoricalEvidenceCorrectionIntegrity(rec), true);
		assert.deepEqual(
			rec.findings.map((f) => f.category),
			["provider_rate_limit_http_429", "model_failure_interpretation_limit"],
		);

		const p = join(dir, "historical-corrections.jsonl");
		appendHistoricalEvidenceCorrection(p, rec);
		const readBack = readHistoricalEvidenceCorrections(p);
		assert.equal(readBack.records.length, 1);
		assert.equal(readBack.corruptedLines, 0);

		assert.deepEqual(P033_F2V2_REVISION_BOUNDARY.executedBlocks, [1, 2]);
		assert.deepEqual(P033_F2V2_REVISION_BOUNDARY.pendingBlocks, [3]);
		assert.equal(P033_F2V2_REVISION_BOUNDARY.mergeWithPriorRunForbidden, true);
		assert.notEqual(P033_F2V2_REVISION_BOUNDARY.requiredFutureRevisionId, P033_F2V2_REVISION_BOUNDARY.partialPilotRunId);
	} finally {
		safeRm(dir);
	}
});
