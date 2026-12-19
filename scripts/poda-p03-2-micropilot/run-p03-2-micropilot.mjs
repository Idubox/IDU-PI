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
	P032_F2_BLOCK_MATRIX,
	P032_MICROPILOT_MATRIX,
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
import {
	P032_FROZEN_PROMPTS,
	buildFrozenP032Workspace,
	buildP032EcosystemCatalog,
	buildSanitizedHomeDir,
	probeMcpToolsSchemaSizes,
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
					if (!byTool[tName]) {
						byTool[tName] = { calls: 0, inputChars: 0, outputChars: 0 };
					}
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
			error: String(err?.message ?? err),
		};
	}
}

export async function runP032Micropilot(options) {
	const block = options.block ?? "micropilot";
	if (block !== "micropilot" && block !== "f2") {
		throw new Error(`Unsupported P03.2 block "${String(block)}". Expected "micropilot" or "f2".`);
	}
	const isF2Block = block === "f2";
	const selectedMatrix = isF2Block ? P032_F2_BLOCK_MATRIX : P032_MICROPILOT_MATRIX;
	const summaryScope = isF2Block ? "f2_block_4arm" : "micropilot_etapa_b";
	const expectedProcesses = isF2Block ? 4 : 8;
	const budgetCfg = isF2Block
		? {
				regimeId: "p03.2-f2-block-400k",
				ledgerKey: "p03-2-f2-block-shared",
				continueOnOrdinaryConsumptionLimit: true,
				perTurn: {
					maxGrossTokens: 400_000,
					maxNewTokens: 80_000,
					maxStreamStepEvents: 22,
					maxWallClockMs: 150_000,
					reactiveMaxMeteredUsd: 0.05,
				},
				cumulative: {
					maxProcessesTotal: 4,
					maxGrossTokens: 1_600_000,
					maxNewTokens: 320_000,
					maxStreamStepEvents: 88,
					maxWallClockMs: 600_000,
					maxAdditionalMonetarySpendUsd: 0,
					reactiveMaxMeteredUsd: 0.05,
				},
				rationale:
					"PODA P03.2 independent 4-arm F2 block (400k gross / 80k new / 22 step_finish / 150s per turn; OpenCode quota unknown).",
			}
		: {
				regimeId: "p03.2-recalibrated-320k",
				ledgerKey: "p03-2-micropilot-shared",
				continueOnOrdinaryConsumptionLimit: false,
				perTurn: {
					maxGrossTokens: 320_000,
					maxNewTokens: 35_000,
					maxStreamStepEvents: 18,
					maxWallClockMs: 120_000,
					reactiveMaxMeteredUsd: 0.05,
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
				rationale: "PODA P03.2 Etapa B recalibrated 8-process free D0 micropilot; OpenCode quota unknown.",
			};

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

	const matrixSummary = summarizeP032Matrix(selectedMatrix, summaryScope);
	if (matrixSummary.totalLlmProcessesPlanned !== expectedProcesses) {
		throw new Error(
			`Matrix invariant failed (${block}): expected ${expectedProcesses} agent processes, got ${matrixSummary.totalLlmProcessesPlanned}`,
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
		if (!attestation.preflightPassed) {
			throw new Error("Preflight did not pass; aborting live run fail-closed.");
		}
	}

	const budgetLedgerPath = getDefaultBudgetLedgerPath(stateRootDir, budgetCfg.ledgerKey);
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

	for (let orderIdx = 0; orderIdx < selectedMatrix.length; orderIdx += 1) {
		const unit = selectedMatrix[orderIdx];
		if (haltedReason) {
			break;
		}

		const prepStartMs = Date.now();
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
		const preparationLatencyMs = Date.now() - prepStartMs;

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
						maxProcessesTotal: budgetCfg.cumulative.maxProcessesTotal,
						maxCumulativeTokensTotal: budgetCfg.cumulative.maxGrossTokens,
						maxCumulativeNewTokensTotal: budgetCfg.cumulative.maxNewTokens,
						maxCumulativeStreamStepEvents: budgetCfg.cumulative.maxStreamStepEvents,
						maxCumulativeWallClockMs: budgetCfg.cumulative.maxWallClockMs,
						reactiveMaxMeteredUsd: budgetCfg.cumulative.reactiveMaxMeteredUsd,
						providerBillingCapGuaranteed: false,
						requirePureStockS0: false,
						minAllowedIsolation: "certified",
						unknownQuotaException: {
							enabled: true,
							scope: "canary_d0_only",
							maxProcesses: budgetCfg.cumulative.maxProcessesTotal,
							rationale: budgetCfg.rationale,
						},
						quotaBudget: null,
					},
					reactiveLimits: {
						maxStreamStepEventsPerTurn: budgetCfg.perTurn.maxStreamStepEvents,
						maxTotalTokensPerTurn: budgetCfg.perTurn.maxGrossTokens,
						maxNewTokensPerTurn: budgetCfg.perTurn.maxNewTokens,
						maxWallClockMs: budgetCfg.perTurn.maxWallClockMs,
						maxObservedMeteredUsd: budgetCfg.perTurn.reactiveMaxMeteredUsd,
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

		let measuredVerificationLatencyMs = 0;
		const ctrl = new PodaController({
			conversationId: `p03-2-${unit.unitId}`,
			projectId: "poda-p03-2",
			workspacePath: workspaceDir,
			stateRootDir: unitStateDir,
			experimentRunId: options.runId ?? (isF2Block ? "p03.2-f2-block" : "p03.2-micropilot"),
			controllerCommitRef,
			dryRun: !isLive,
			authority: createDefaultControlPlaneAuthority({
				projectId: "poda-p03-2",
				floorDataClass: unit.dataClass,
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
				policy: {
					...DEFAULT_ADVISOR_POLICY,
					policyVersion: isF2Block ? "p03.2-f2-block-v1" : "p03.2-micropilot-v1",
					maxMeteredSpendUsd: budgetCfg.perTurn.reactiveMaxMeteredUsd,
					maxLatencyMs: budgetCfg.perTurn.maxWallClockMs,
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
								const vStart = Date.now();
								if (dryRun && !options.runVerifierInDryRun) {
									measuredVerificationLatencyMs = Date.now() - vStart;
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
								measuredVerificationLatencyMs = Date.now() - vStart;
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
		const controllerOverheadLatencyMs = Math.max(
			0,
			endToEndUnitLatencyMs - executionLatencyMs - measuredVerificationLatencyMs,
		);
		const plannedMcpNames = (turn.plannedBackpack?.selected ?? [])
			.map((s) => catalog.entries.find((e) => e.id === s.id))
			.filter((e) => e?.domain === "mcp_server")
			.map((e) => e.name)
			.filter((n) => typeof n === "string" && n.length > 0)
			.filter((n) => n !== "codegraph" || existsSync(join(workspaceDir, ".codegraph")) || options.probeMcpSchemas === true);

		const probeStartMs = Date.now();
		const mcpSchemaProbeByServer =
			options.probeMcpSchemas === false || plannedMcpNames.length === 0
				? {}
				: await probeMcpToolsSchemaSizes(workspaceDir, plannedMcpNames);
		const experimentalProbeLatencyMs = Date.now() - probeStartMs;
		const probedServers = Object.values(mcpSchemaProbeByServer);
		const allProbesOk = probedServers.every((p) => p.ok === true);
		const surfaceInventory = {
			plannedMcpNames,
			mcpSchemaProbeByServer,
			totalMcpToolsCount:
				probedServers.length === 0
					? 0
					: allProbesOk
						? probedServers.reduce((s, p) => s + (p.toolCount ?? 0), 0)
						: null,
			totalMcpSchemaChars:
				probedServers.length === 0
					? 0
					: allProbesOk
						? probedServers.reduce((s, p) => s + (p.schemaChars ?? 0), 0)
						: null,
			totalMcpSchemaBytes:
				probedServers.length === 0
					? 0
					: allProbesOk
						? probedServers.reduce((s, p) => s + (p.schemaBytes ?? 0), 0)
						: null,
			estimatedMcpSchemaTokensHeuristicCharsDiv4:
				probedServers.length === 0
					? 0
					: allProbesOk
						? probedServers.reduce((s, p) => s + (p.estimatedTokensHeuristicCharsDiv4 ?? 0), 0)
						: null,
			materializedSurfaceStats: audit?.materializedSurfaceStats ?? null,
			exactPerItemTokenAttributionAvailable: false,
			attributionNote:
				"Exact MCP schema, capsule instruction/skill, and tool-result char/byte footprints are measured directly; provider telemetry does not itemize per-capability billed tokens.",
		};
		const sessionExportTelemetry =
			isLive && audit?.nativeSessionId && (!audit?.toolResultTelemetry || audit.toolResultTelemetry.observedOutputEvents === 0)
				? inspectOpenCodeSanitizedSessionExport(sanHome, audit.nativeSessionId)
				: null;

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

		const capsuleCleanedUp = unit.familyId === "F4" ? true : isLive ? audit?.capsuleCleanedUp === true : true;
		const cumulativeNow = loadCumulativeLiveBudgetUsage(budgetLedgerPath);
		const hasRemainingUnits = orderIdx < selectedMatrix.length - 1;
		const remainingCumulativeBudgetOk = hasRemainingUnits
			? cumulativeNow.processesStarted < budgetCfg.cumulative.maxProcessesTotal &&
				cumulativeNow.totalTokensObserved < budgetCfg.cumulative.maxGrossTokens &&
				cumulativeNow.newTokensObserved < budgetCfg.cumulative.maxNewTokens &&
				cumulativeNow.streamStepEventsObserved < budgetCfg.cumulative.maxStreamStepEvents &&
				cumulativeNow.cumulativeWallClockMs < budgetCfg.cumulative.maxWallClockMs &&
				cumulativeNow.observedMeteredUsd <= budgetCfg.cumulative.reactiveMaxMeteredUsd
			: cumulativeNow.processesStarted <= budgetCfg.cumulative.maxProcessesTotal &&
				cumulativeNow.totalTokensObserved <= budgetCfg.cumulative.maxGrossTokens &&
				cumulativeNow.newTokensObserved <= budgetCfg.cumulative.maxNewTokens &&
				cumulativeNow.streamStepEventsObserved <= budgetCfg.cumulative.maxStreamStepEvents &&
				cumulativeNow.cumulativeWallClockMs <= budgetCfg.cumulative.maxWallClockMs &&
				cumulativeNow.observedMeteredUsd <= budgetCfg.cumulative.reactiveMaxMeteredUsd;

		const continuationDecision = isLive
			? evaluateP032BlockContinuation({
					unitId: unit.unitId,
					outcomeCategory,
					processTermination: term,
					reactiveLimitKind: audit?.reactiveAbort?.limitKind ?? null,
					capsuleCleanedUp,
					hasSecurityOrPolicyViolations: turn.route.violations.length > 0,
					continueOnOrdinaryConsumptionLimit: budgetCfg.continueOnOrdinaryConsumptionLimit,
					remainingCumulativeBudgetOk,
					responseSummary: turn.responseSummary,
				})
			: { continueBlock: true, haltReason: null };
		if (budgetOrQuotaInterrupted) {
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
			capsuleCleanedUp,
			plannedBackpackIds: turn.plannedBackpack?.selected.map((s) => s.id) ?? [],
			deliveredBackpackIds: audit?.deliveredBackpack?.deliveredCapabilityIds ?? [],
			deliveredMatchesPlan: audit?.deliveredBackpack?.deliveredMatchesPlan ?? null,
			observedToolNames: audit?.observedToolNames ?? [],
			verifiedUsedIds: turn.verifiedBackpackUsage?.verifiedUsedIds ?? [],
			unverifiableDeliveredIds: turn.verifiedBackpackUsage?.unverifiableDeliveredIds ?? [],
			deliveredButUnusedIds: turn.verifiedBackpackUsage?.deliveredButUnusedIds ?? [],
			surfaceInventory,
			toolResultTelemetry: audit?.toolResultTelemetry ?? null,
			sessionExportTelemetry,
			agentProcessesStarted: turn.inferenceTelemetry.agentProcessesStarted,
			streamStepEventsObserved: turn.inferenceTelemetry.streamStepEventsObserved,
			observedModelInferences: turn.inferenceTelemetry.observedModelInferences,
			preparationLatencyMs,
			experimentalProbeLatencyMs,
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
		block,
		mode: isLive ? "live" : "dry-run",
		runId: options.runId ?? (isF2Block ? "p03.2-f2-block" : "p03.2-micropilot-recal"),
		commitRef: controllerCommitRef,
		completedAtUtc: new Date().toISOString(),
		budgetRegime: {
			regimeId: budgetCfg.regimeId,
			note: isF2Block
				? "Independent 4-arm F2 block ONLY; never merged with prior p03.2-a9debef-20261213-204500 (160k) or p03.2-2604b72-20261213-205000 (320k). Observed ranges are NOT calibrated predictive intervals."
				: "Homogeneous block ONLY; never merged with prior p03.2-a9debef-20261213-204500 (160k gross / 25k new regime).",
			priorRunsPreservedSeparately: ["p03.2-a9debef-20261213-204500", "p03.2-2604b72-20261213-205000"],
			perTurn: {
				maxGrossTokens: budgetCfg.perTurn.maxGrossTokens,
				maxNewTokens: budgetCfg.perTurn.maxNewTokens,
				maxStreamStepEvents: budgetCfg.perTurn.maxStreamStepEvents,
				streamStepEventsNotInferences: true,
				maxWallClockMs: budgetCfg.perTurn.maxWallClockMs,
			},
			cumulative: {
				maxProcessesTotal: budgetCfg.cumulative.maxProcessesTotal,
				maxGrossTokens: budgetCfg.cumulative.maxGrossTokens,
				maxNewTokens: budgetCfg.cumulative.maxNewTokens,
				maxStreamStepEvents: budgetCfg.cumulative.maxStreamStepEvents,
				maxWallClockMs: budgetCfg.cumulative.maxWallClockMs,
				maxAdditionalMonetarySpendUsd: budgetCfg.cumulative.maxAdditionalMonetarySpendUsd,
				reactiveMaxMeteredUsd: budgetCfg.cumulative.reactiveMaxMeteredUsd,
			},
		},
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
		block: args.block,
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
