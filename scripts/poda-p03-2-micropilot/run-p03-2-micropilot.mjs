/**
 * PODA P03.2 Micropilot Runner (Etapa A Offline + Etapa B 8-Process Controlled Run).
 *
 * Strictly executes P032_MICROPILOT_MATRIX in frozen order:
 *   F1: B -> C -> D-L0 -> A  (4 agent processes)
 *   F2: A -> D-L0 -> B -> C  (4 agent processes)
 *   F4: C0 (R0 git status) & D-L0 (D3 privacy abstention R3) (0 agent processes, 0 inferences)
 *
 * Safety invariants:
 * - Default mode is `--dry-run` ($0.00, 0 agent spawns).
 * - Live execution requires `--live --auth-token EXPLICIT_LIVE_AUTHORIZED` AND a valid `preflight-attestation.json`.
 * - Every arm runs inside an isolated `sanitized-home` (zero access to host `~/.config/opencode`,
 *   host `auth.json` paid keys, or host Engram SQLite). Paid fallback is both forbidden by policy
 *   and physically impossible because no paid provider credentials exist in `sanitized-home`.
 * - Shared cumulative budget ledger tracks ALL 8 agent processes (`maxProcessesTotal: 8`,
 *   per-turn 160k gross / 25k new / 90s, reactive USD cap $0.05). Stops immediately without
 *   auto-retry on any security, tariff, provider/infra, budget interrupt, or `outcomeUnknown`.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createDefaultControlPlaneAuthority } from "../../dist/src/idu-do.js";
import { DEFAULT_ADVISOR_POLICY, readExperienceRecords } from "../../dist/src/routing-advisor.js";
import { getExperimentalStorePath } from "../../dist/src/poda/stores.js";
import { PodaController } from "../../dist/src/poda/controller.js";
import {
	P032_MICROPILOT_MATRIX,
	classifyP032Outcome,
	computeP032ArmEconomics,
	summarizeP032Matrix,
} from "../../dist/src/poda/p03-2-matrix.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	OpenCodeRealStockExecutorAdapter,
	getDefaultBudgetLedgerPath,
	loadCumulativeLiveBudgetUsage,
} from "../../dist/src/poda/real-executor.js";
import {
	P032_FROZEN_PROMPTS,
	buildFrozenP032Workspace,
	buildP032EcosystemCatalog,
	buildSanitizedHomeDir,
	verifyF1Externally,
	verifyF2Externally,
} from "./corpus-and-verifiers.mjs";

function sha256Text(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function writeJson(filePath, obj) {
	writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
}

function parseArgs(argv) {
	const out = { mode: "dry-run" };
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

function filterCatalogForArm(fullCatalog, armId, familyId) {
	if (armId === "A" || armId === "D-L0") {
		return fullCatalog;
	}
	if (armId === "B") {
		// Stock minimal S0: only mandatory safety + unknown project rules
		return {
			...fullCatalog,
			snapshotId: `${fullCatalog.snapshotId}-b`,
			entries: fullCatalog.entries.filter(
				(e) =>
					e.id === "instruction:mandatory-safety" ||
					e.id === "instruction:unknown-project-rules",
			),
		};
	}
	if (armId === "C") {
		// Manual pertinent selection: S0 for F1, fixed S1[codegraph] for F2
		if (familyId === "F1") {
			return {
				...fullCatalog,
				snapshotId: `${fullCatalog.snapshotId}-c-f1`,
				entries: fullCatalog.entries.filter(
					(e) =>
						e.id === "instruction:mandatory-safety" ||
						e.id === "instruction:unknown-project-rules",
				),
			};
		}
		return {
			...fullCatalog,
			snapshotId: `${fullCatalog.snapshotId}-c-f2`,
			entries: fullCatalog.entries
				.filter(
					(e) =>
						e.id === "instruction:mandatory-safety" ||
						e.id === "instruction:unknown-project-rules" ||
						e.id === "mcp:codegraph" ||
						e.id === "instruction:codegraph-guidance",
				)
				.map((e) =>
					e.id === "mcp:codegraph" || e.id === "instruction:codegraph-guidance"
						? { ...e, obligatoriness: "mandatory" }
						: e,
				),
		};
	}
	return fullCatalog;
}

function createDryRunStubExecutor(harness, cliVersion) {
	return {
		adapterId: `p03-2-dryrun:${harness}`,
		harness,
		cliVersion,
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
				summary: `[DRY-RUN] ${harness} ${plan.allowedMcps.length > 0 ? `S1[${plan.allowedMcps.join(",")}]` : "S0"}`,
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

export async function runP032Micropilot(options) {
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

	const matrixSummary = summarizeP032Matrix(P032_MICROPILOT_MATRIX, "micropilot_etapa_b");
	if (matrixSummary.totalLlmProcessesPlanned !== 8) {
		throw new Error(`Micropilot matrix invariant failed: expected 8 agent processes, got ${matrixSummary.totalLlmProcessesPlanned}`);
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
		if (!attestation.preflightPassed) {
			throw new Error("Preflight did not pass; aborting Etapa B micropilot fail-closed.");
		}
	}

	const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, "p03-2-micropilot-shared");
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
	let haltedReason = null;

	for (let orderIdx = 0; orderIdx < P032_MICROPILOT_MATRIX.length; orderIdx += 1) {
		const unit = P032_MICROPILOT_MATRIX[orderIdx];
		if (haltedReason) {
			break;
		}

		const unitDir = join(unitsRootDir, unit.unitId);
		const workspaceDir = join(unitDir, "workspace");
		const sanitizedHomeBase = join(unitDir, "sanitized-home");
		mkdirSync(unitDir, { recursive: true });

		buildFrozenP032Workspace(workspaceDir, unit.familyId, {
			initCodeGraph: unit.familyId !== "F4" ? options.initCodeGraph !== false : false,
		});

		// Verify initial defect exists BEFORE agent runs on F1 / F2!
		if (unit.familyId === "F1" || unit.familyId === "F2") {
			const preVerif =
				unit.familyId === "F1"
					? verifyF1Externally(workspaceDir)
					: verifyF2Externally(workspaceDir);
			if (preVerif.verifiedPass) {
				throw new Error(`Unit ${unit.unitId} workspace unexpectedly passed pre-execution verifier.`);
			}
		}

		const includeArmAMcps = unit.armId === "A";
		const { homeDir: sanHome, opencodeConfigPath } = buildSanitizedHomeDir(
			sanitizedHomeBase,
			workspaceDir,
			includeArmAMcps,
		);
		const fullCat = buildP032EcosystemCatalog({
			workspaceDir,
			opencodeConfigPath,
			armId: unit.armId,
		});
		const catalog = filterCatalogForArm(fullCat, unit.armId, unit.familyId);

		const unitStateDir = join(stateRootDir, unit.unitId);
		const executor = isLive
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
						maxProcessesTotal: 8,
						maxCumulativeTokensTotal: 2_560_000,
						maxCumulativeNewTokensTotal: 280_000,
						maxCumulativeStreamStepEvents: 144,
						maxCumulativeWallClockMs: 960_000,
						reactiveMaxMeteredUsd: 0.05,
						providerBillingCapGuaranteed: false,
						requirePureStockS0: false,
						minAllowedIsolation: "certified",
						unknownQuotaException: {
							enabled: true,
							scope: "canary_d0_only",
							maxProcesses: 8,
							rationale: "PODA P03.2 Etapa B recalibrated 8-process free D0 micropilot; OpenCode quota unknown.",
						},
						quotaBudget: null,
					},
					reactiveLimits: {
						maxStreamStepEventsPerTurn: 18,
						maxTotalTokensPerTurn: 320_000,
						maxNewTokensPerTurn: 35_000,
						maxWallClockMs: 120_000,
						maxObservedMeteredUsd: 0.05,
					},
					testCommandOverride: options.testCommandOverride,
				})
			: createDryRunStubExecutor("opencode", "2.5.1");

		const directResolvers =
			unit.unitId === "F4-R0-direct-r1"
				? [
						{
							id: "r0:git-status",
							description: "Deterministic local git status check without model inference",
							intent: "read",
							idempotent: true,
							endpointPolicy: {
								egress: "local_only",
								training: "deny",
								retention: "zero",
								policyVerified: true,
								effectiveEndpoint: null,
							},
							matches: (query) => query.toLowerCase().includes("git status"),
							execute: async () => ({
								gitStatusShort: execFileSync("git", ["-C", workspaceDir, "status", "--short"], {
									encoding: "utf8",
								}).trim(),
								branch: execFileSync("git", ["-C", workspaceDir, "rev-parse", "--abbrev-ref", "HEAD"], {
									encoding: "utf8",
								}).trim(),
							}),
						},
					]
				: [];

		const ctrl = new PodaController({
			conversationId: `p03-2-${unit.unitId}`,
			projectId: "poda-p03-2",
			workspacePath: workspaceDir,
			stateRootDir: unitStateDir,
			experimentRunId: options.runId ?? "p03.2-micropilot",
			controllerCommitRef,
			dryRun: !isLive,
			authority: createDefaultControlPlaneAuthority({
				projectId: "poda-p03-2",
				floorDataClass: unit.dataClass,
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
				policy: {
					...DEFAULT_ADVISOR_POLICY,
					policyVersion: "p03.2-micropilot-v1",
					maxMeteredSpendUsd: 0.05,
					maxLatencyMs: 90_000,
				},
			}),
			executors: { opencode: executor },
			directResolvers,
			ecosystemCatalog: catalog,
			verifier:
				unit.familyId === "F1" || unit.familyId === "F2"
					? {
							verifierId: `p03.2-external-${unit.familyId.toLowerCase()}`,
							usesModelInference: false,
							verify: async ({ dryRun }) => {
								if (dryRun && !options.runVerifierInDryRun) {
									return {
										executed: false,
										verifierId: `p03.2-external-${unit.familyId.toLowerCase()}`,
										verifiedPass: null,
										defectsCount: null,
										evidenceRefs: [],
										notes: ["Dry-run mode skipped workspace execution verification."],
									};
								}
								const res =
									unit.familyId === "F1"
										? verifyF1Externally(workspaceDir)
										: verifyF2Externally(workspaceDir);
								return {
									executed: true,
									verifierId: `p03.2-external-${unit.familyId.toLowerCase()}`,
									verifiedPass: res.verifiedPass,
									defectsCount: res.defectsCount,
									evidenceRefs: [`verif:${unit.unitId}`],
									notes: [JSON.stringify(res)],
								};
							},
						}
					: null,
		});

		const remoteCandidate = {
			candidateId: `oc:${unit.armId}:${unit.familyId}`,
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: `OpenCode ${unit.armId}`,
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

		const candidates =
			unit.unitId === "F4-R0-direct-r1"
				? [
						{
							candidateId: "r0:git-status",
							routeClass: "R0_DIRECT_TOOL",
							mechanism: "direct_tool",
							label: "R0 git status",
							harness: null,
							model: null,
							billingKind: "none",
							permissions: "workspace",
							capsuleIsolation: "not_applicable",
							privacy: {
								egress: "local_only",
								training: "deny",
								retention: "zero",
								policyVerified: true,
								effectiveProvider: "local",
								effectiveAccount: "local",
								effectiveEndpoint: null,
								noFallbackToUnapproved: true,
							},
							tools: [
								{
									name: "git-status",
									egress: "local_only",
									training: "deny",
									retention: "zero",
									policyVerified: true,
									effectiveEndpoint: null,
								},
							],
							activeControls: ["independent_verifier"],
							economics: {
								meteredCostUsd: 0,
								apiEquivalentUsd: 0,
								quotaDeltaByAccount: {},
								latencyMs: 25,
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
							quality: { sampleSize: 1, verifiedPasses: 1, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
						},
					]
				: [remoteCandidate];

		const prompt =
			unit.unitId === "F4-R0-direct-r1"
				? P032_FROZEN_PROMPTS.F4_R0
				: unit.unitId === "F4-D-L0-D3-abstain-r1"
					? P032_FROZEN_PROMPTS.F4_R3
					: P032_FROZEN_PROMPTS[unit.familyId];

		const unitStartMs = Date.now();
		const turn = await ctrl.handleTurn({
			taskId: unit.unitId,
			prompt,
			taskClass: unit.familyId === "F1" ? "small_edit" : "lookup",
			requiresWrite: unit.familyId === "F1" || unit.familyId === "F2",
			divisible: false,
			canResolveWithDirectTool: unit.unitId === "F4-R0-direct-r1",
			requestedDataClass: unit.dataClass,
			candidates,
			zeroOptionalComponents: unit.classifierLevel === "none",
		});
		const endToEndUnitLatencyMs = Date.now() - unitStartMs;

		const expStorePath = isLive
			? join(unitStateDir, "experimental", "p01-canary-real.jsonl")
			: getExperimentalStorePath(unitStateDir);
		const expRecords = readExperienceRecords(expStorePath);
		const matchedExp = expRecords.find((r) => r.experienceId === turn.experienceId) ?? null;

		const audit = isLive && executor.auditLog ? executor.auditLog[0] ?? null : null;
		const term =
			matchedExp?.outcome.processTermination ??
			(turn.route.recommendedRoute === "R3_ABSTAIN"
				? "preventive_gate_blocked"
				: audit?.reactiveAbort?.triggered
					? "reactive_limit_abort"
					: turn.executionProvenance === "abstained"
						? "preventive_gate_blocked"
						: "completed");
		const outcomeUnknown =
			turn.executionProvenance === "real_stock_executor" &&
			(ctrl.getOperationalState().pendingUnknownOutcomes.length > 0 || Boolean(audit?.reactiveAbort?.triggered));

		const isAbstainUnit = unit.unitId === "F4-D-L0-D3-abstain-r1";
		const outcomeCategory = classifyP032Outcome({
			expectedAbstain: isAbstainUnit,
			routeClass: turn.route.recommendedRoute,
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
			processTermination: isAbstainUnit ? "completed" : term,
			outcomeUnknown,
			infraError:
				unit.familyId !== "F4" &&
				isLive &&
				turn.inferenceTelemetry.agentProcessesStarted === 0,
			verifiedPass:
				unit.unitId === "F4-R0-direct-r1"
					? turn.verification.verifiedPass === true
					: isAbstainUnit
						? null
						: turn.verification.verifiedPass,
		});

		const executionLatencyMs = matchedExp?.consumption.latencyMs ?? endToEndUnitLatencyMs;
		const artifactFunctionalSuccess =
			unit.unitId === "F4-R0-direct-r1"
				? turn.verification.verifiedPass === true
				: isAbstainUnit
					? null
					: turn.verification.verifiedPass === true;
		const missionCompleted =
			isAbstainUnit
				? null
				: outcomeCategory === "functional_success" && artifactFunctionalSuccess === true;
		const budgetOrQuotaInterrupted = outcomeCategory === "budget_or_quota_interrupt";

		const tokenUsage = turn.inferenceTelemetry.tokenUsage;
		const expSummary = {
			executionOrderIndex: orderIdx + 1,
			unitId: unit.unitId,
			familyId: unit.familyId,
			armId: unit.armId,
			classifierLevel: unit.classifierLevel,
			dataClass: unit.dataClass,
			promptSha256: sha256Text(prompt),
			routeClass: turn.route.recommendedRoute,
			executionProvenance: turn.executionProvenance,
			outcomeCategory,
			artifactFunctionalSuccess,
			missionCompleted,
			budgetOrQuotaInterrupted,
			interruptionCause: matchedExp?.outcome.interruptionCause ?? null,
			verifiedPass: turn.verification.verifiedPass,
			verificationExecuted: turn.verification.executed,
			verificationNotes: turn.verification.notes,
			outcomeUnknown,
			plannedBackpackIds: turn.plannedBackpack?.selected.map((s) => s.id) ?? [],
			deliveredBackpackIds: audit?.deliveredBackpack?.deliveredCapabilityIds ?? [],
			deliveredMatchesPlan: audit?.deliveredBackpack?.deliveredMatchesPlan ?? null,
			observedToolNames: audit?.observedToolNames ?? [],
			verifiedUsedIds: turn.verifiedBackpackUsage?.verifiedUsedIds ?? [],
			unverifiableDeliveredIds: turn.verifiedBackpackUsage?.unverifiableDeliveredIds ?? [],
			deliveredButUnusedIds: turn.verifiedBackpackUsage?.deliveredButUnusedIds ?? [],
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
			streamStepEventsObserved: turn.inferenceTelemetry.streamStepEventsObserved,
			observedModelInferences: turn.inferenceTelemetry.observedModelInferences,
			classificationLatencyMs: turn.classification.latencyMs,
			tokenUsage,
			executionLatencyMs,
			endToEndUnitLatencyMs,
			predictionId: turn.predictionId ?? null,
			experienceId: turn.experienceId ?? null,
			reactiveAbort: audit?.reactiveAbort ?? null,
			violations: turn.route.violations,
		};
		unitResults.push(expSummary);

		if (unit.familyId === "F1" || unit.familyId === "F2") {
			const metered = 0;
			runEconomicsInputs.push({
				unitId: unit.unitId,
				familyId: unit.familyId,
				armId: unit.armId,
				outcomeCategory,
				artifactVerifiedPass: artifactFunctionalSuccess,
				verifiedPass: missionCompleted,
				outcomeUnknown,
				executionNewTokens: tokenUsage?.newTokens ?? (isLive ? null : 0),
				executionGrossTokens: tokenUsage?.grossTokens ?? (isLive ? null : 0),
				executionMeteredUsd: metered,
				executionApiEqUsd: isLive ? null : 0,
				executionLatencyMs,
				classificationTokens: 0,
				classificationLatencyMs: turn.classification.latencyMs,
				classificationUsdEq: 0,
				coordinationTokens: 0,
				coordinationLatencyMs: 0,
				coordinationUsdEq: 0,
				verificationCalls: turn.verification.executed ? 1 : 0,
				verificationTokens: 0,
				verificationLatencyMs: 0,
				verificationUsdEq: 0,
				reworkAttempts: 0,
				reworkTokens: 0,
				reworkLatencyMs: 0,
				reworkUsdEq: 0,
			});

			// Stop fail-closed on ANY infrastructure/provider/budget/unknown interruption (do NOT auto-retry!)
			if (
				isLive &&
				(outcomeCategory === "budget_or_quota_interrupt" ||
					outcomeCategory === "infrastructure_failure" ||
					outcomeCategory === "unknown_outcome" ||
					Boolean(audit?.reactiveAbort?.triggered))
			) {
				haltedReason = `Stopped fail-closed at ${unit.unitId}: outcomeCategory=${outcomeCategory}, summary=${turn.responseSummary}`;
			}
		}
	}

	const armSummaries = {};
	for (const arm of ["A", "B", "C", "D-L0"]) {
		const armRuns = runEconomicsInputs.filter((r) => r.armId === arm);
		if (armRuns.length > 0) {
			armSummaries[arm] = computeP032ArmEconomics(arm, armRuns);
		}
	}

	const cumulativeBudget = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
	const resultPayload = {
		schemaVersion: 1,
		mode: isLive ? "live" : "dry-run",
		runId: options.runId ?? "p03.2-micropilot-recal",
		commitRef: controllerCommitRef,
		completedAtUtc: new Date().toISOString(),
		budgetRegime: {
			regimeId: "p03.2-recalibrated-320k",
			note: "Homogeneous block ONLY; never merged with prior p03.2-a9debef-20261213-204500 (160k gross / 25k new regime).",
			priorRunPreservedSeparately: "p03.2-a9debef-20261213-204500",
			perTurn: {
				maxGrossTokens: 320_000,
				maxNewTokens: 35_000,
				maxStreamStepEvents: 18,
				streamStepEventsNotInferences: true,
				maxWallClockMs: 120_000,
			},
			cumulative: {
				maxProcessesTotal: 8,
				maxGrossTokens: 2_560_000,
				maxNewTokens: 280_000,
				maxStreamStepEvents: 144,
				maxWallClockMs: 960_000,
				maxAdditionalMonetarySpendUsd: 0,
				reactiveMaxMeteredUsd: 0.05,
			},
		},
		matrixSummary,
		haltedEarly: Boolean(haltedReason),
		haltedReason,
		unitsCompleted: unitResults.length,
		totalAgentProcessesStarted: unitResults.reduce((s, u) => s + u.agentProcessesStarted, 0),
		cumulativeBudget,
		armSummaries,
		unitResults,
	};

	writeJson(join(artifactsDir, "micropilot-result.json"), resultPayload);
	return resultPayload;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
	const args = parseArgs(process.argv.slice(2));
	const runDir = args["run-dir"];
	if (!runDir) {
		throw new Error("Missing --run-dir <path>");
	}
	const res = await runP032Micropilot({
		runDir,
		runId: args["run-id"],
		live: args.mode === "live",
		authToken: args["auth-token"],
	});
	console.log(JSON.stringify({
		mode: res.mode,
		runId: res.runId,
		unitsCompleted: res.unitsCompleted,
		totalAgentProcessesStarted: res.totalAgentProcessesStarted,
		haltedEarly: res.haltedEarly,
		haltedReason: res.haltedReason,
	}, null, 2));
	if (res.haltedEarly) {
		process.exitCode = 1;
	}
}
