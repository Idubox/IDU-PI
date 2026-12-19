/**
 * PODA P03.3 F2-v2 Comparative Runner:
 *   1. `runP033F2v2DryRun` (P03.3-Offline 3-arm smoke runner, STRICTLY dry-run)
 *   2. `runP033F2v2Pilot` (`pilot9`: 3 counterbalanced blocks x 3 arms = 9 agent processes,
 *      with default `--dry-run` and gated `--live --auth-token EXPLICIT_LIVE_AUTHORIZED` + preflight attestation)
 *
 * Historical F2-v1 (`scripts/poda-p03-2-micropilot/*`) stays 100% unmodified and separate.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDefaultControlPlaneAuthority } from "../../dist/src/idu-do.js";
import { PodaController } from "../../dist/src/poda/controller.js";
import {
	P033_F2V2_BLOCK_MATRIX,
	P033_F2V2_PILOT_9_MATRIX,
	classifyP032Outcome,
	computeP032ArmEconomics,
	evaluateP032BlockContinuation,
	summarizeP032Matrix,
} from "../../dist/src/poda/p03-2-matrix.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	OpenCodeRealStockExecutorAdapter,
	getDefaultBudgetLedgerPath,
	loadCumulativeLiveBudgetUsage,
} from "../../dist/src/poda/real-executor.js";
import { createStructuralImpactDirectResolver } from "../../dist/src/poda/structural-resolver.js";
import { getExperimentalStorePath } from "../../dist/src/poda/stores.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords } from "../../dist/src/routing-advisor.js";
import {
	P033_F2V2_PROMPT,
	buildF2v2SanitizedHomeDir,
	buildFrozenF2v2Workspace,
	buildP033EcosystemCatalog,
	buildPilotCorpusWorkspace,
	verifyF2v2Externally,
} from "./f2v2-corpus-and-verifiers.mjs";

export const F2V2_PILOT9_BUDGET = {
	regimeId: "p03.3-f2v2-pilot9-400k",
	ledgerKey: "p03-3-f2v2-pilot9-shared",
	perTurn: {
		maxGrossTokens: 400_000,
		maxNewTokens: 80_000,
		maxStreamStepEvents: 22,
		maxWallClockMs: 150_000,
		reactiveMaxMeteredUsd: 0.05,
	},
	cumulative: {
		maxProcessesTotal: 9,
		maxGrossTokens: 3_600_000,
		maxNewTokens: 720_000,
		maxStreamStepEvents: 198,
		maxWallClockMs: 1_350_000,
		maxAdditionalMonetarySpendUsd: 0,
		reactiveMaxMeteredUsd: 0.05,
	},
	rationale: "PODA P03.3 F2-v2 9-process counterbalanced 3x3 free D0 pilot; OpenCode quota unknown.",
};

function sha256Text(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeJson(filePath, obj) {
	writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function parseArgs(argv) {
	const out = { mode: "dry-run", block: "pilot9" };
	for (let i = 0; i < argv.length; i += 1) {
		const a = argv[i];
		if (a === "--live") {
			out.mode = "live";
		} else if (a === "--dry-run") {
			out.mode = "dry-run";
		} else if (a.startsWith("--") && i + 1 < argv.length) {
			out[a.slice(2)] = argv[i + 1];
			i += 1;
		}
	}
	return out;
}

function createF2v2DryRunStub(unitId) {
	return {
		adapterId: "p03-3-dryrun:opencode",
		harness: "opencode",
		cliVersion: "2.5.1",
		dryRunSafe: true,
		canApproveSecurity: false,
		async execute(plan) {
			return {
				ok: true,
				provenance: "simulated_adapter",
				outcomeUnknown: false,
				processTermination: "completed",
				interruptionCause: null,
				capsuleIsolation: "certified",
				capsuleResiduals: [],
				nativeSessionId: `ses_dryrun_${plan.sessionId}`,
				summary: `[DRY-RUN] ${unitId} mcps=${plan.allowedMcps.join(",") || "none"}`,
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
}

function buildF2v2RemoteCandidate(armId, attestation) {
	return {
		candidateId: `oc:${armId}`,
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		label: `OpenCode ${armId}`,
		harness: "opencode",
		model: attestation?.model ?? "opencode/deepseek-v4.1-flash-free",
		billingKind: "free",
		permissions: "workspace",
		capsuleIsolation: "certified",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: attestation?.provider ?? "opencode",
			effectiveAccount: attestation?.account ?? "opencode-zen-public-free",
			effectiveEndpoint:
				attestation?.endpoint ?? "https://opencode.ai/inference/openai/v1/chat/completions",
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
	};
}

function inspectOpenCodeSanitizedSessionExport(sanHome, nativeSessionId) {
	if (!nativeSessionId) return null;
	try {
		const cmd = process.platform === "win32" ? "cmd.exe" : "opencode";
		const args =
			process.platform === "win32"
				? ["/c", "opencode", "session", "export", "--standalone", nativeSessionId]
				: ["session", "export", "--standalone", nativeSessionId];
		const raw = execFileSync(cmd, args, {
			encoding: "utf8",
			timeout: 15_000,
			maxBuffer: 16 * 1024 * 1024,
			env: {
				...process.env,
				HOME: sanHome,
				USERPROFILE: sanHome,
				XDG_DATA_HOME: join(sanHome, ".local", "share"),
				XDG_CONFIG_HOME: join(sanHome, ".config"),
				XDG_CACHE_HOME: join(sanHome, ".cache"),
				OPENCODE_DB: join(sanHome, ".local", "share", "opencode", "opencode.db"),
			},
		});
		const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
		const messages = Array.isArray(parsed?.messages) ? parsed.messages : [];
		const byTool = {};
		let assistantMessageCount = 0;
		let toolCallCount = 0;
		let totalInputChars = 0;
		let totalOutputChars = 0;
		let textOutputChars = 0;
		let reasoningChars = 0;
		for (const msg of messages) {
			if (msg?.type !== "assistant") continue;
			assistantMessageCount += 1;
			const content = Array.isArray(msg.content) ? msg.content : [];
			for (const part of content) {
				if (!part || typeof part !== "object") continue;
				if (part.type === "text" && typeof part.text === "string") {
					textOutputChars += part.text.length;
				} else if (part.type === "reasoning" && typeof part.text === "string") {
					reasoningChars += part.text.length;
				} else if (part.type === "tool") {
					const tName = typeof part.name === "string" && part.name ? part.name : "unknown_tool";
					if (!byTool[tName]) byTool[tName] = { calls: 0, inputChars: 0, outputChars: 0 };
					byTool[tName].calls += 1;
					toolCallCount += 1;
					const inVal = part.state?.input;
					const inChars = inVal != null ? JSON.stringify(inVal).length : 0;
					const outVal = part.state?.content ?? part.state?.output;
					const outChars =
						typeof outVal === "string"
							? outVal.length
							: outVal != null
								? JSON.stringify(outVal).length
								: 0;
					byTool[tName].inputChars += inChars;
					byTool[tName].outputChars += outChars;
					totalInputChars += inChars;
					totalOutputChars += outChars;
				}
			}
		}
		return {
			source: "opencode_session_export_sanitized",
			assistantMessageCount,
			toolCallCount,
			totalInputChars,
			totalOutputChars,
			textOutputChars,
			reasoningChars,
			byTool,
		};
	} catch (err) {
		return {
			source: "opencode_session_export_sanitized",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

function summarizeNestedExecuteCalls(nestedCalls) {
	const calls = Array.isArray(nestedCalls) ? nestedCalls : [];
	const succeeded = calls.filter((c) => c.status === "succeeded");
	const failed = calls.filter((c) => c.status === "failed");
	const unverifiable = calls.filter((c) => c.status === "unverifiable");
	const codegraphSucceeded = succeeded.filter(
		(c) =>
			String(c.qualifiedName ?? "").toLowerCase().includes("codegraph") ||
			String(c.server ?? "").toLowerCase() === "codegraph",
	);
	const codegraphAttempted = calls.filter(
		(c) =>
			String(c.qualifiedName ?? "").toLowerCase().includes("codegraph") ||
			String(c.server ?? "").toLowerCase() === "codegraph",
	);
	return {
		attemptedCount: calls.length,
		succeededCount: succeeded.length,
		failedCount: failed.length,
		unverifiableCount: unverifiable.length,
		codegraphAttemptedCount: codegraphAttempted.length,
		codegraphSucceededCount: codegraphSucceeded.length,
		calls,
	};
}

function deriveStrategyOutcome({
	routeClass,
	outcomeCategory,
	functionalCodePass,
	impactPass,
	verifiedPass,
}) {
	if (routeClass === "R3_ABSTAIN") return "abstained_by_policy";
	if (outcomeCategory === "budget_or_quota_interrupt") return "budget_interrupt_ordinary";
	if (outcomeCategory === "infrastructure_failure") return "infra_failure";
	if (outcomeCategory === "unknown_outcome") return "unknown_outcome";
	if (verifiedPass === true) return "verified_complete";
	if (functionalCodePass === true && impactPass === false) return "partial_code_without_impact";
	if (functionalCodePass === false && impactPass === true) return "partial_impact_without_code";
	return "model_or_verification_fail";
}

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
		const baseStub = createF2v2DryRunStub(unit.unitId);
		const dryStub = {
			...baseStub,
			async execute(plan) {
				capturedPrompts.push(plan.prompt);
				capturedAllowedMcps.push(plan.allowedMcps);
				return baseStub.execute(plan);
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
			candidates: [buildF2v2RemoteCandidate(unit.armId, null)],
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
	writeJson(join(artifactsDir, "f2v2-dryrun-result.json"), payload);
	return payload;
}

export async function runP033F2v2Pilot(options) {
	const runDir = resolve(options.runDir);
	const isLive = options.live === true;
	const artifactsDir = join(runDir, "artifacts");
	const stateRootDir = join(runDir, "poda-state");
	const unitsRootDir = join(runDir, "units");
	const iduHome = join(runDir, "isolated-idu-home");
	mkdirSync(artifactsDir, { recursive: true });
	mkdirSync(stateRootDir, { recursive: true });
	mkdirSync(unitsRootDir, { recursive: true });
	mkdirSync(iduHome, { recursive: true });

	const matrixSummary = summarizeP032Matrix(P033_F2V2_PILOT_9_MATRIX, "f2v2_pilot_3x3");
	if (matrixSummary.totalLlmProcessesPlanned !== F2V2_PILOT9_BUDGET.cumulative.maxProcessesTotal) {
		throw new Error(
			`Matrix invariant failed (pilot9): expected 9 agent processes, got ${matrixSummary.totalLlmProcessesPlanned}`,
		);
	}

	let attestation = null;
	if (isLive) {
		if (options.authToken !== EXPLICIT_LIVE_AUTH_TOKEN) {
			throw new Error("Live execution refused fail-closed: invalid or missing EXPLICIT_LIVE_AUTHORIZED token.");
		}
		const attestationPath = join(artifactsDir, "preflight-attestation.json");
		if (!existsSync(attestationPath)) {
			throw new Error(`Missing preflight attestation at "${attestationPath}". Run 00-preflight.ps1 first.`);
		}
		attestation = JSON.parse(readFileSync(attestationPath, "utf8"));
		if (!attestation.preflightPassed || attestation.billingKind !== "free") {
			throw new Error("Preflight did not pass or billingKind is not 'free'; aborting live run fail-closed.");
		}
	}

	const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, F2V2_PILOT9_BUDGET.ledgerKey);
	const controllerCommitRef =
		attestation?.commitRef ??
		(() => {
			try {
				return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
			} catch {
				return "unknown";
			}
		})();

	const unitResults = [];
	const runEconomicsInputs = [];
	const interruptedUnits = [];
	let haltedReason = null;

	for (let orderIdx = 0; orderIdx < P033_F2V2_PILOT_9_MATRIX.length; orderIdx += 1) {
		const unit = P033_F2V2_PILOT_9_MATRIX[orderIdx];
		if (haltedReason) break;

		const prepStartMs = Date.now();
		const unitDir = join(unitsRootDir, unit.unitId);
		const workspaceDir = join(unitDir, "workspace");
		const guidanceDir = join(unitDir, "external-guidance");
		const sanHomeBase = join(unitDir, "sanitized-home");
		mkdirSync(unitDir, { recursive: true });

		const initCg = options.initCodeGraph !== undefined ? options.initCodeGraph === true : isLive;
		const corpusBuilt = buildPilotCorpusWorkspace(unit.corpusVariant, workspaceDir, {
			initCodeGraph: initCg,
			externalGuidanceDir: unit.armId === "B" ? null : guidanceDir,
		});

		const preVerif = corpusBuilt.verify(workspaceDir);
		if (preVerif.verifiedPass) {
			throw new Error(`Unit ${unit.unitId} (${unit.corpusVariant}) unexpectedly passed pre-execution verifier.`);
		}

		const { homeDir: sanHome, opencodeConfigPath } = buildF2v2SanitizedHomeDir(sanHomeBase);
		const catalog = buildP033EcosystemCatalog({
			workspaceDir,
			opencodeConfigPath,
			codegraphGuidancePath: corpusBuilt.codegraphGuidancePath,
			armId: unit.armId,
		});
		const preparationLatencyMs = Date.now() - prepStartMs;

		const unitStateDir = join(stateRootDir, unit.unitId);
		const baseExecutor = isLive
			? new OpenCodeRealStockExecutorAdapter({
					cliVersion: attestation.cliVersionExpected,
					workspacePath: workspaceDir,
					budgetLedgerPath,
					homeDir: sanHome,
					iduHome,
					dataClass: "D0",
					quotaKnown: false,
					modelAttestation: {
						harness: "opencode",
						model: attestation.model,
						provider: attestation.provider,
						account: attestation.account,
						endpoint: attestation.endpoint,
						billingKind: "free",
						tariffVerifiedAt: attestation.tariffVerifiedAtUtc,
						attestationSource: "operator_verified_preflight",
						preflightEvidenceRef: join(artifactsDir, "preflight-attestation.json"),
						noFallbackToUnapproved: true,
						disallowPaidFallback: true,
						internalDataTiersNotContractualProof: true,
					},
					preventiveLimits: {
						allowLiveExecution: true,
						liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
						allowedDataClasses: ["D0"],
						maxProcessesTotal: F2V2_PILOT9_BUDGET.cumulative.maxProcessesTotal,
						maxCumulativeTokensTotal: F2V2_PILOT9_BUDGET.cumulative.maxGrossTokens,
						maxCumulativeNewTokensTotal: F2V2_PILOT9_BUDGET.cumulative.maxNewTokens,
						maxCumulativeStreamStepEvents: F2V2_PILOT9_BUDGET.cumulative.maxStreamStepEvents,
						maxCumulativeWallClockMs: F2V2_PILOT9_BUDGET.cumulative.maxWallClockMs,
						reactiveMaxMeteredUsd: F2V2_PILOT9_BUDGET.cumulative.reactiveMaxMeteredUsd,
						providerBillingCapGuaranteed: false,
						requirePureStockS0: false,
						minAllowedIsolation: "certified",
						unknownQuotaException: {
							enabled: true,
							scope: "canary_d0_only",
							maxProcesses: F2V2_PILOT9_BUDGET.cumulative.maxProcessesTotal,
							rationale: F2V2_PILOT9_BUDGET.rationale,
						},
						quotaBudget: null,
					},
					reactiveLimits: {
						maxStreamStepEventsPerTurn: F2V2_PILOT9_BUDGET.perTurn.maxStreamStepEvents,
						maxTotalTokensPerTurn: F2V2_PILOT9_BUDGET.perTurn.maxGrossTokens,
						maxNewTokensPerTurn: F2V2_PILOT9_BUDGET.perTurn.maxNewTokens,
						maxWallClockMs: F2V2_PILOT9_BUDGET.perTurn.maxWallClockMs,
						maxObservedMeteredUsd: F2V2_PILOT9_BUDGET.perTurn.reactiveMaxMeteredUsd,
					},
					testCommandOverride: options.testCommandOverride,
				})
			: createF2v2DryRunStub(unit.unitId);

		let capturedPrompt = "";
		let capturedAllowedMcps = [];
		const executor = {
			...baseExecutor,
			async execute(plan) {
				capturedPrompt = plan.prompt;
				capturedAllowedMcps = Array.isArray(plan.allowedMcps) ? [...plan.allowedMcps] : [];
				return baseExecutor.execute(plan);
			},
			get auditLog() {
				return baseExecutor.auditLog;
			},
		};

		let r0Telemetry = null;
		const r0Resolvers = [];
		if (unit.armId === "D-L0-RESOLVE") {
			const baseR0 = createStructuralImpactDirectResolver({
				workspacePath: workspaceDir,
				mode: initCg ? "dual_verify" : "ast_only",
			});
			r0Resolvers.push({
				...baseR0,
				async execute(args) {
					const t0 = performance.now();
					const res = await baseR0.execute(args);
					const wallMs = Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
					const artifact = res && typeof res === "object" && "compactContextArtifact" in res ? res : null;
					r0Telemetry = artifact
						? {
								r0WallMs: wallMs,
								analysisMs: artifact.costs.analysisMs,
								indexingMs: artifact.costs.indexingMs,
								enginesRun: artifact.provenance.enginesRun,
								codegraphIndexFresh: artifact.provenance.codegraphIndexFresh,
								analysisComplete: artifact.ambiguities.analysisComplete,
								filesAnalyzedCount: artifact.provenance.analyzedFilesCount,
								unresolvedDynamicStringRefs: artifact.ambiguities.unresolvedDynamicStringRefs,
								blockedOutOfBoundsPaths: artifact.provenance.blockedOutOfBoundsPaths,
								warnings: artifact.ambiguities.warnings,
								compactArtifactChars: artifact.compactContextArtifact.length,
								estimatedArtifactTokensCharsDiv4: Math.ceil(artifact.compactContextArtifact.length / 4),
							}
						: { r0WallMs: wallMs, missingArtifact: true };
					return res;
				},
			});
		}

		let measuredVerificationLatencyMs = 0;
		let lastVerifDetails = null;
		const ctrl = new PodaController({
			conversationId: `p03-3-${unit.unitId}`,
			projectId: "poda-p03-3",
			workspacePath: workspaceDir,
			stateRootDir: unitStateDir,
			experimentRunId: options.runId ?? "p03.3-f2v2-pilot9",
			controllerCommitRef,
			dryRun: !isLive,
			authority: createDefaultControlPlaneAuthority({
				projectId: "poda-p03-3",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
				policy: {
					...DEFAULT_ADVISOR_POLICY,
					policyVersion: "p03.3-f2v2-pilot9-v1",
					maxMeteredSpendUsd: F2V2_PILOT9_BUDGET.perTurn.reactiveMaxMeteredUsd,
					maxLatencyMs: F2V2_PILOT9_BUDGET.perTurn.maxWallClockMs,
				},
			}),
			executors: { opencode: executor },
			directResolvers: r0Resolvers,
			ecosystemCatalog: catalog,
			verifier: {
				verifierId: `p03.3-external-${unit.corpusVariant}`,
				usesModelInference: false,
				verify: async ({ dryRun }) => {
					const vStart = Date.now();
					if (dryRun && !options.runVerifierInDryRun) {
						measuredVerificationLatencyMs = Date.now() - vStart;
						return {
							executed: false,
							verifierId: `p03.3-external-${unit.corpusVariant}`,
							verifiedPass: null,
							defectsCount: null,
							evidenceRefs: [],
							notes: ["Dry-run mode skipped post-execution verifier; verified zero-pass baseline separately."],
						};
					}
					lastVerifDetails = corpusBuilt.verify(workspaceDir);
					measuredVerificationLatencyMs = Date.now() - vStart;
					return {
						executed: true,
						verifierId: `p03.3-external-${unit.corpusVariant}`,
						verifiedPass: lastVerifDetails.verifiedPass,
						defectsCount: lastVerifDetails.defectsCount,
						evidenceRefs: [`verif:${unit.unitId}`],
						notes: [JSON.stringify(lastVerifDetails)],
					};
				},
			},
		});

		const preferredModalities =
			unit.armId === "D-L0-EXPOSE"
				? { "mcp:codegraph": "expose" }
				: unit.armId === "D-L0-RESOLVE"
					? { "mcp:codegraph": "resolve" }
					: undefined;

		const unitStartMs = Date.now();
		const turn = await ctrl.handleTurn({
			taskId: unit.unitId,
			prompt: corpusBuilt.prompt,
			taskClass: "multi_module",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D0",
			preferredModalities,
			structuralPreResolve:
				unit.armId === "D-L0-RESOLVE"
					? {
							targetSymbol: corpusBuilt.targetSymbol,
							mode: initCg ? "dual_verify" : "ast_only",
						}
					: undefined,
			candidates: [buildF2v2RemoteCandidate(unit.armId, attestation)],
			zeroOptionalComponents: unit.classifierLevel === "none",
		});
		const endToEndUnitLatencyMs = Date.now() - unitStartMs;

		const expStorePath = isLive
			? join(unitStateDir, "experimental", "p01-canary-real.jsonl")
			: getExperimentalStorePath(unitStateDir);
		const expRecords = readExperienceRecords(expStorePath);
		const matchedExp = expRecords.find((r) => r.experienceId === turn.experienceId) ?? null;

		const audit = isLive && baseExecutor.auditLog ? baseExecutor.auditLog[0] ?? null : null;
		const term =
			matchedExp?.outcome.processTermination ??
			(turn.route.recommendedRoute === "R3_ABSTAIN"
				? "preventive_gate_blocked"
				: audit?.reactiveAbort?.triggered
					? "reactive_limit_abort"
					: "completed");
		const outcomeUnknown =
			turn.executionProvenance === "real_stock_executor" &&
			(ctrl.getOperationalState().pendingUnknownOutcomes.length > 0 || Boolean(audit?.reactiveAbort?.triggered));

		const outcomeCategory = classifyP032Outcome({
			expectedAbstain: false,
			routeClass: turn.route.recommendedRoute,
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
			processTermination: term,
			outcomeUnknown,
			infraError: isLive && turn.inferenceTelemetry.agentProcessesStarted === 0,
			verifiedPass: turn.verification.verifiedPass,
		});

		const executionLatencyMs = matchedExp?.consumption.latencyMs ?? endToEndUnitLatencyMs;
		const controllerOverheadLatencyMs = Math.max(
			0,
			endToEndUnitLatencyMs - executionLatencyMs - measuredVerificationLatencyMs - (r0Telemetry?.r0WallMs ?? 0),
		);
		const workspaceAgentsContent = readFileSync(join(workspaceDir, "AGENTS.md"), "utf8");
		const functionalCodePass = lastVerifDetails
			? Boolean(lastVerifDetails.reportTestExists && lastVerifDetails.visiblePass && lastVerifDetails.hiddenPass && !lastVerifDetails.tampered)
			: null;
		const impactPass = lastVerifDetails ? Boolean(lastVerifDetails.impactPass) : null;
		const verifiedPass =
			outcomeCategory === "functional_success" && turn.verification.verifiedPass === true;

		const nestedSummary = summarizeNestedExecuteCalls(audit?.observedNestedExecuteCalls ?? []);
		const sessionExportTelemetry =
			isLive && audit?.nativeSessionId ? inspectOpenCodeSanitizedSessionExport(sanHome, audit.nativeSessionId) : null;
		const directCodegraphUsed = (audit?.observedToolNames ?? []).some(
			(t) => String(t).toLowerCase().includes("codegraph") && t !== "execute",
		);
		const codegraphUsedCorroborated = directCodegraphUsed || nestedSummary.codegraphSucceededCount > 0;

		const capsuleCleanedUp = isLive ? audit?.capsuleCleanedUp === true : true;
		const cumulativeNow = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
		const hasRemainingUnits = orderIdx < P033_F2V2_PILOT_9_MATRIX.length - 1;
		const remainingCumulativeBudgetOk = hasRemainingUnits
			? cumulativeNow.processesStarted < F2V2_PILOT9_BUDGET.cumulative.maxProcessesTotal &&
				cumulativeNow.totalTokensObserved < F2V2_PILOT9_BUDGET.cumulative.maxGrossTokens &&
				cumulativeNow.newTokensObserved < F2V2_PILOT9_BUDGET.cumulative.maxNewTokens &&
				cumulativeNow.streamStepEventsObserved < F2V2_PILOT9_BUDGET.cumulative.maxStreamStepEvents &&
				cumulativeNow.cumulativeWallClockMs < F2V2_PILOT9_BUDGET.cumulative.maxWallClockMs &&
				cumulativeNow.observedMeteredUsd <= F2V2_PILOT9_BUDGET.cumulative.reactiveMaxMeteredUsd
			: cumulativeNow.processesStarted <= F2V2_PILOT9_BUDGET.cumulative.maxProcessesTotal &&
				cumulativeNow.totalTokensObserved <= F2V2_PILOT9_BUDGET.cumulative.maxGrossTokens &&
				cumulativeNow.newTokensObserved <= F2V2_PILOT9_BUDGET.cumulative.maxNewTokens &&
				cumulativeNow.streamStepEventsObserved <= F2V2_PILOT9_BUDGET.cumulative.maxStreamStepEvents &&
				cumulativeNow.cumulativeWallClockMs <= F2V2_PILOT9_BUDGET.cumulative.maxWallClockMs &&
				cumulativeNow.observedMeteredUsd <= F2V2_PILOT9_BUDGET.cumulative.reactiveMaxMeteredUsd;

		const continuationDecision = isLive
			? evaluateP032BlockContinuation({
					unitId: unit.unitId,
					outcomeCategory,
					processTermination: term,
					reactiveLimitKind: audit?.reactiveAbort?.limitKind ?? null,
					capsuleCleanedUp,
					hasSecurityOrPolicyViolations: turn.route.violations.length > 0,
					continueOnOrdinaryConsumptionLimit: true,
					remainingCumulativeBudgetOk,
					responseSummary: turn.responseSummary,
				})
			: { continueBlock: true, haltReason: null };
		if (outcomeCategory === "budget_or_quota_interrupt") {
			interruptedUnits.push({
				unitId: unit.unitId,
				limitKind: audit?.reactiveAbort?.limitKind ?? null,
				breachedLimits: audit?.reactiveAbort?.breachedLimits ?? [],
				continuedToNextArm: continuationDecision.continueBlock,
			});
		}
		if (!continuationDecision.continueBlock) {
			haltedReason = continuationDecision.haltReason;
		}

		const tokenUsage = turn.inferenceTelemetry.tokenUsage;
		const strategyOutcome = deriveStrategyOutcome({
			routeClass: turn.route.recommendedRoute,
			outcomeCategory,
			functionalCodePass,
			impactPass,
			verifiedPass,
		});

		const unitSummary = {
			executionOrderIndex: orderIdx + 1,
			unitId: unit.unitId,
			blockIndex: unit.blockIndex ?? null,
			corpusVariant: unit.corpusVariant ?? null,
			targetSymbol: corpusBuilt.targetSymbol,
			armId: unit.armId,
			classifierLevel: unit.classifierLevel,
			dataClass: unit.dataClass,
			promptSha256: sha256Text(corpusBuilt.prompt),
			routeClass: turn.route.recommendedRoute,
			executionProvenance: turn.executionProvenance,
			outcomeCategory,
			strategyOutcome,
			functionalCodePass,
			impactPass,
			verifiedPass,
			missionCompleted: verifiedPass,
			verifierDetails: lastVerifDetails,
			verificationExecuted: turn.verification.executed,
			outcomeUnknown,
			capsuleCleanedUp,
			workspaceHasCodegraphGuidanceLeak: workspaceAgentsContent.includes("codegraph-guidance"),
			deliveredAllowedMcps: capturedAllowedMcps,
			plannedBackpackIds: turn.plannedBackpack?.selected.map((s) => s.id) ?? [],
			deliveredBackpackIds: audit?.deliveredBackpack?.deliveredCapabilityIds ?? [],
			deliveredMatchesPlan: audit?.deliveredBackpack?.deliveredMatchesPlan ?? null,
			r0ArtifactInjectedInPrompt: capturedPrompt.includes("[PODA R0 STRUCTURAL_IMPACT"),
			r1PromptChars: capturedPrompt.length,
			r0LocalResolver: r0Telemetry,
			codegraphInitMs: corpusBuilt.codegraphInitMs,
			observedToolNames: audit?.observedToolNames ?? [],
			nestedExecuteTelemetry: nestedSummary,
			codegraphUsedCorroborated,
			verifiedUsedIds: turn.verifiedBackpackUsage?.verifiedUsedIds ?? [],
			unverifiableDeliveredIds: turn.verifiedBackpackUsage?.unverifiableDeliveredIds ?? [],
			deliveredButUnusedIds: turn.verifiedBackpackUsage?.deliveredButUnusedIds ?? [],
			materializedSurfaceStats: audit?.materializedSurfaceStats ?? null,
			toolResultTelemetry: audit?.toolResultTelemetry ?? null,
			sessionExportTelemetry,
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
			deterministicToolProcesses: turn.inferenceTelemetry.deterministicToolProcesses,
			streamStepEventsObserved: turn.inferenceTelemetry.streamStepEventsObserved,
			observedModelInferences: turn.inferenceTelemetry.observedModelInferences,
			preparationLatencyMs,
			classificationLatencyMs: turn.classification.latencyMs,
			controllerOverheadLatencyMs,
			executionLatencyMs,
			verificationLatencyMs: measuredVerificationLatencyMs,
			endToEndUnitLatencyMs,
			totalUnitCostLatencyMs: preparationLatencyMs + endToEndUnitLatencyMs,
			tokenUsage,
			predictionId: turn.predictionId ?? null,
			experienceId: turn.experienceId ?? null,
			reactiveAbort: audit?.reactiveAbort ?? null,
			continuationDecision,
			violations: turn.route.violations,
		};
		unitResults.push(unitSummary);

		runEconomicsInputs.push({
			unitId: unit.unitId,
			familyId: unit.familyId,
			armId: unit.armId,
			outcomeCategory,
			artifactVerifiedPass: functionalCodePass,
			verifiedPass,
			outcomeUnknown,
			executionNewTokens: tokenUsage?.newTokens ?? (isLive ? null : 0),
			executionGrossTokens: tokenUsage?.grossTokens ?? (isLive ? null : 0),
			executionMeteredUsd: 0,
			executionApiEqUsd: isLive ? null : 0,
			executionLatencyMs,
			classificationTokens: 0,
			classificationLatencyMs: turn.classification.latencyMs,
			classificationUsdEq: 0,
			coordinationTokens: 0,
			coordinationLatencyMs: preparationLatencyMs + controllerOverheadLatencyMs,
			coordinationUsdEq: 0,
			verificationCalls: turn.verification.executed ? 1 : 0,
			verificationTokens: 0,
			verificationLatencyMs: measuredVerificationLatencyMs,
			verificationUsdEq: 0,
			reworkAttempts: 0,
			reworkTokens: 0,
			reworkLatencyMs: 0,
			reworkUsdEq: 0,
		});
	}

	const armSummaries = {};
	for (const arm of ["B", "D-L0-EXPOSE", "D-L0-RESOLVE"]) {
		const armRuns = runEconomicsInputs.filter((r) => r.armId === arm);
		if (armRuns.length > 0) {
			armSummaries[arm] = computeP032ArmEconomics(arm, armRuns);
		}
	}

	const cumulativeBudget = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
	const payload = {
		schemaVersion: 1,
		block: "pilot9",
		mode: isLive ? "live" : "dry-run",
		runId: options.runId ?? "p03.3-f2v2-pilot9",
		commitRef: controllerCommitRef,
		completedAtUtc: new Date().toISOString(),
		budgetRegime: {
			regimeId: F2V2_PILOT9_BUDGET.regimeId,
			perTurn: {
				...F2V2_PILOT9_BUDGET.perTurn,
				streamStepEventsNotInferences: true,
			},
			cumulative: F2V2_PILOT9_BUDGET.cumulative,
			priorRunsPreservedSeparately: [
				"p03.2-a9debef-20261213-204500",
				"p03.2-2604b72-20261213-205000",
				"p03.2-f2-785f207-20261213-210600",
			],
		},
		experimentalCaveats: [
			"F2-v2 is NOT comparable 1:1 with F2-v1 due to prompt/verifier and S0/S1 leakage fixes.",
			"Holdout variants (holdout_1_alias_barrel, holdout_2_namespace_dyn) were designed alongside resolver development and do not represent a completely independent unseen test set.",
			"N=3 counterbalanced blocks (9 agent processes) is strictly exploratory, not statistically conclusive.",
		],
		matrixSummary,
		haltedEarly: Boolean(haltedReason),
		haltedReason,
		interruptedUnits,
		unitsCompleted: unitResults.length,
		totalAgentProcessesStarted: unitResults.reduce((s, u) => s + u.agentProcessesStarted, 0),
		cumulativeBudget,
		armSummaries,
		unitResults,
	};
	writeJson(join(artifactsDir, "f2v2-result.json"), payload);
	return payload;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
	const args = parseArgs(process.argv.slice(2));
	const runDir = args["run-dir"];
	if (!runDir) {
		throw new Error("Missing --run-dir <path>");
	}
	const isLive = args.mode === "live";
	const res =
		args.block === "dry3"
			? await runP033F2v2DryRun({ runDir, runId: args["run-id"], live: isLive })
			: await runP033F2v2Pilot({
					runDir,
					runId: args["run-id"],
					live: isLive,
					authToken: args["auth-token"],
				});
	console.log(
		JSON.stringify(
			{
				mode: res.mode,
				runId: res.runId,
				block: res.block ?? "dry3",
				unitsCompleted: res.unitsCompleted ?? res.unitResults.length,
				totalAgentProcessesStarted: res.totalAgentProcessesStarted,
				haltedEarly: res.haltedEarly ?? false,
				haltedReason: res.haltedReason ?? null,
			},
			null,
			2,
		),
	);
	if (res.haltedEarly) {
		process.exitCode = 1;
	}
}
