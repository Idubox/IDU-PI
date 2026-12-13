/**
 * PODA P03.3 F2-v2 Offline Comparative Runner (STRICTLY DRY-RUN in P03.3-Offline: US$0.00, 0 model spawns).
 *
 * Exercises all 3 frozen comparable arms (`B` | `D-L0-EXPOSE` | `D-L0-RESOLVE`):
 *   - `F2v2-B-r1`:           S0 stock minimal (0 MCPs, zero CodeGraph instruction leakage)
 *   - `F2v2-D-L0-EXPOSE-r1`: S1[codegraph] + codegraph-guidance exposed
 *   - `F2v2-D-L0-RESOLVE-r1`: R0 deterministic resolution (`resolveStructuralImpact`) + R1 stock S0 capsule
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDefaultControlPlaneAuthority } from "../../dist/src/idu-do.js";
import { PodaController } from "../../dist/src/poda/controller.js";
import { P033_F2V2_BLOCK_MATRIX, summarizeP032Matrix } from "../../dist/src/poda/p03-2-matrix.js";
import { DEFAULT_ADVISOR_POLICY } from "../../dist/src/routing-advisor.js";
import {
	P033_F2V2_PROMPT,
	buildF2v2SanitizedHomeDir,
	buildFrozenF2v2Workspace,
	buildP033EcosystemCatalog,
	verifyF2v2Externally,
} from "./f2v2-corpus-and-verifiers.mjs";

export async function runP033F2v2DryRun(options) {
	if (options.live === true) {
		throw new Error("P03.3-Offline prohibits live execution (US$0.00, zero model inferences authorized).");
	}
	const runDir = resolve(options.runDir);
	const artifactsDir = join(runDir, "artifacts");
	const stateRootDir = join(runDir, "poda-state");
	const unitsRootDir = join(runDir, "units");
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(stateRootDir, { recursive: true });
	mkdirSync(unitsRootDir, { recursive: true });

	const matrixSummary = summarizeP032Matrix(P033_F2V2_BLOCK_MATRIX, "f2v2_block_3arm");
	const unitResults = [];

	for (const unit of P033_F2V2_BLOCK_MATRIX) {
		const unitDir = join(unitsRootDir, unit.unitId);
		const workspaceDir = join(unitDir, "workspace");
		const guidanceDir = join(unitDir, "external-guidance");
		const sanHomeBase = join(unitDir, "sanitized-home");
		mkdirSync(unitDir, { recursive: true });

		const { codegraphGuidancePath } = buildFrozenF2v2Workspace(workspaceDir, {
			initCodeGraph: options.initCodeGraph === true,
			externalGuidanceDir: unit.armId === "B" ? null : guidanceDir,
		});
		const { opencodeConfigPath } = buildF2v2SanitizedHomeDir(sanHomeBase);
		const catalog = buildP033EcosystemCatalog({
			workspaceDir,
			opencodeConfigPath,
			codegraphGuidancePath,
			armId: unit.armId,
		});

		const capturedPrompts = [];
		const capturedAllowedMcps = [];
		const dryStub = {
			adapterId: "p03-3-dryrun:opencode",
			harness: "opencode",
			cliVersion: "2.5.1",
			dryRunSafe: true,
			canApproveSecurity: false,
			async execute(plan) {
				capturedPrompts.push(plan.prompt);
				capturedAllowedMcps.push(plan.allowedMcps);
				return {
					ok: true,
					provenance: "simulated_adapter",
					outcomeUnknown: false,
					processTermination: "completed",
					interruptionCause: null,
					capsuleIsolation: "certified",
					capsuleResiduals: [],
					nativeSessionId: `ses_dryrun_${plan.sessionId}`,
					summary: `[DRY-RUN] ${unit.unitId} mcps=${plan.allowedMcps.join(",") || "none"}`,
					changedFiles: [],
					commitRef: null,
					observedCacheWarmth: "unknown",
					observedCacheReuseRatio: null,
					firstStepCacheReuseRatio: null,
					cacheReuseDenominatorKind: "opencode_additive",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					observedInputTokens: null,
					observedOutputTokens: null,
					observedReasoningTokens: null,
					observedReasoningAccountingMode: "unknown",
					observedGrossTokens: null,
					observedNewTokens: null,
					agentProcessesStarted: 0,
					streamStepEventsObserved: 0,
					observedModelInferences: 0,
					inferenceCountSemantics: "simulated_only",
					meteredCostUsd: 0,
					additionalMonetarySpendUsd: 0,
					apiEquivalentUsd: 0,
					latencyMs: 5,
				};
			},
		};

		const ctrl = new PodaController({
			conversationId: `p03-3-${unit.unitId}`,
			projectId: "poda-p03-3",
			workspacePath: workspaceDir,
			stateRootDir: join(stateRootDir, unit.unitId),
			experimentRunId: options.runId ?? "p03.3-f2v2-dryrun",
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "poda-p03-3",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
				policy: {
					...DEFAULT_ADVISOR_POLICY,
					policyVersion: "p03.3-f2v2-v1",
					maxMeteredSpendUsd: 0.05,
					maxLatencyMs: 150_000,
				},
			}),
			executors: { opencode: dryStub },
			ecosystemCatalog: catalog,
			verifier: {
				verifierId: "p03.3-external-f2v2",
				usesModelInference: false,
				verify: async () => ({
					executed: false,
					verifierId: "p03.3-external-f2v2",
					verifiedPass: null,
					defectsCount: null,
					evidenceRefs: [],
					notes: ["Dry-run mode skipped post-execution verifier; verified zero-pass baseline separately."],
				}),
			},
		});

		const preVerif = verifyF2v2Externally(workspaceDir);
		if (preVerif.verifiedPass) {
			throw new Error(`F2-v2 workspace "${unit.unitId}" unexpectedly passed before execution.`);
		}

		const preferredModalities =
			unit.armId === "D-L0-EXPOSE"
				? { "mcp:codegraph": "expose" }
				: unit.armId === "D-L0-RESOLVE"
					? { "mcp:codegraph": "resolve" }
					: undefined;

		const turn = await ctrl.handleTurn({
			taskId: unit.unitId,
			prompt: P033_F2V2_PROMPT,
			taskClass: "multi_module",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D0",
			preferredModalities,
			structuralPreResolve:
				unit.armId === "D-L0-RESOLVE"
					? {
							targetSymbol: "formatCurrencyValue",
							mode: options.initCodeGraph ? "dual_verify" : "ast_only",
						}
					: undefined,
			candidates: [
				{
					candidateId: `oc:${unit.armId}`,
					routeClass: "R1_SINGLE_EXECUTOR",
					mechanism: "new_stock_session",
					label: `OpenCode ${unit.armId}`,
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
						effectiveAccount: "opencode-zen-public-free",
						effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
						noFallbackToUnapproved: true,
					},
					tools: [],
					activeControls: ["independent_verifier"],
					economics: {
						meteredCostUsd: 0,
						apiEquivalentUsd: 0.01,
						quotaDeltaByAccount: {},
						latencyMs: 15_000,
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
					quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
				},
			],
			zeroOptionalComponents: unit.classifierLevel === "none",
		});

		const workspaceAgentsContent = readFileSync(join(workspaceDir, "AGENTS.md"), "utf8");
		unitResults.push({
			unitId: unit.unitId,
			armId: unit.armId,
			routeClass: turn.route.recommendedRoute,
			selectedIds: turn.plannedBackpack?.selected.map((s) => s.id) ?? [],
			modalityByCapabilityId: turn.plannedBackpack?.modalityByCapabilityId ?? {},
			deliveredAllowedMcps: capturedAllowedMcps[0] ?? [],
			workspaceHasCodegraphGuidanceLeak: workspaceAgentsContent.includes("codegraph-guidance"),
			r0ArtifactInjectedInPrompt: (capturedPrompts[0] ?? "").includes("[PODA R0 STRUCTURAL_IMPACT"),
			r1PromptChars: (capturedPrompts[0] ?? "").length,
			deterministicToolProcesses: turn.inferenceTelemetry.deterministicToolProcesses,
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
		});
	}

	const payload = {
		schemaVersion: 1,
		mode: "dry-run",
		runId: options.runId ?? "p03.3-f2v2-dryrun",
		matrixSummary,
		totalAgentProcessesStarted: unitResults.reduce((s, u) => s + u.agentProcessesStarted, 0),
		unitResults,
	};
	writeFileSync(join(artifactsDir, "f2v2-dryrun-result.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
	return payload;
}
