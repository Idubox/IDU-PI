import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import { createExperienceRecord, DEFAULT_ADVISOR_POLICY, type ExperienceRecord, type RouteCandidate } from "../src/routing-advisor.js";
import { PodaController } from "../src/poda/controller.js";
import { discoverEcosystemCatalog } from "../src/poda/ecosystem-catalog.js";
import { P043A3_VARIANT_REGISTRY, materializeP043A3VariantWorkspace } from "../src/poda/p04-3-a-3-revised-pilot.js";
import {
	P043A5_REPAIR_FROZEN_BUDGET,
	prepareP043A5RepairValidation,
} from "../src/poda/p04-3-a-5-repair-validation.js";
import type { P043A2PiPreflightDeps } from "../src/poda/p04-3-a-2-pi-pilot.js";
import {
	appendHistoricalEvidenceCorrection,
	buildP043A2PiLiveCorrectionRecord,
	buildP043A4CompactionCorrectionRecord,
	readHistoricalEvidenceCorrections,
	verifyHistoricalEvidenceCorrectionIntegrity,
} from "../src/poda/prediction-circuit.js";
import {
	ALL_STRUCTURAL_CONTEXT_CATEGORIES,
	evaluateStructuralContextCoverage,
	formatStructuralImpactBrief,
	resolveStructuralImpact,
	selectStructuralContextDelivery,
	type StructuralContextCategory,
} from "../src/poda/structural-resolver.js";
import {
	buildShadowLearningRecommendation,
	buildSupervisedExperienceCorpus,
	createShadowDeviationRecord,
	evaluatePredictorVsFixedRules,
	extractSeparatedUpwardLearningReport,
	predictTaskOutcome,
	runChronologicalOfflineReplay,
} from "../src/poda/supervised-learning.js";
import type { PodaExecutorAdapter, PodaExecutorPlan } from "../src/poda/types.js";

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore windows handle lock during test cleanup
	}
}

function makeHealthyPreflightDeps(rootDir: string): P043A2PiPreflightDeps {
	const fakeHome = join(rootDir, "home");
	mkdirSync(join(fakeHome, ".commandcode"), { recursive: true });
	writeFileSync(join(fakeHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "cc-test-key" }), "utf8");
	return {
		homeDir: fakeHome,
		iduHome: join(rootDir, "idu-preflight"),
		getPiVersion: () => "1.10.0",
		probeIsolatedPiListModels: () => ({
			status: 0,
			stdout: "provider model\ncommandcode  deepseek/deepseek-v4.1-flash  128K  32K  no  no\n",
			durationMs: 95,
		}),
		probeHttpStatus: async (url, _b, m) => {
			if (url.includes("/provider/v1/models")) {
				return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, rttMs: 20 };
			}
			if (url.includes("/v1/billing/subscriptions")) {
				return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
			}
			if (url.includes("/chat/completions") && m === "POST") return { status: 400 };
			if (url.includes("/v1/billing/credits")) {
				return {
					status: 200,
					json: {
						credits: {
							monthlyCredits: 36.3,
							purchasedCredits: 0,
							freeCredits: 0,
							creditThreshold: 0,
							belowThreshold: false,
						},
						windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1, cap: 35 } },
					},
				};
			}
			return { status: 404 };
		},
	};
}

function makePiExp(overrides: {
	id: string;
	recordedAt: string;
	modality: string | null;
	taskFamily?: string | null;
	resolverVersion?: string | null;
	compressorVersion?: string | null;
	backpackFingerprint?: string | null;
	sessionState?: "fresh" | "resumed" | "hot_switched" | "unknown" | null;
	verifiedPass?: boolean | null;
	input?: number;
	output?: number;
	reasoning?: number;
	reasoningUncertain?: boolean;
	latencyMs?: number;
}): ExperienceRecord {
	const input = overrides.input ?? 5000;
	const output = overrides.output ?? 1500;
	const reasoning = overrides.reasoning ?? 500;
	const lowerNew = input + output;
	const lowerGross = lowerNew + 10_000;
	const uncertain = overrides.reasoningUncertain ?? false;
	return createExperienceRecord({
		experienceId: overrides.id,
		recordedAt: overrides.recordedAt,
		sourceKind: "observed_production",
		task: {
			taskId: `task-${overrides.id}`,
			taskClass: "multi_module",
			dataClass: "D0",
			divisible: false,
			requiresWrite: true,
			taskFamily: overrides.taskFamily ?? null,
		},
		configuration: {
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			cliVersion: "1.10.0",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			effectiveProvider: "commandcode",
			effectiveEndpoint: "https://api.commandcode.ai/provider/v1",
			effectiveAccount: "commandcode",
			capsuleIsolation: "certified",
			configHash: "cfg-1",
			policyVersion: "p04.3-a.5",
			modality: overrides.modality,
			resolverVersion: overrides.resolverVersion ?? null,
			compressorVersion: overrides.compressorVersion ?? null,
			backpackFingerprint: overrides.backpackFingerprint ?? null,
			sessionState: overrides.sessionState ?? "fresh",
		},
		capabilities: {
			enabledMcps: [],
			usedMcps: [],
			enabledSkills: [],
			usedSkills: [],
			enabledInstructions: [],
			usedInstructions: [],
			optionalAuditorsEnabled: [],
			optionalAuditorsUsed: [],
			enabledMediators: [],
			usedMediators: [],
			enabledClassifiers: [],
			usedClassifiers: [],
			enabledProxies: [],
			usedProxies: [],
			mandatoryControls: ["independent_verifier"],
		},
		consumption: {
			meteredCostUsd: null,
			additionalMonetarySpendUsd: 0,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			quotaAttribution: "not_applicable",
			latencyMs: overrides.latencyMs ?? 40_000,
			timeToFirstObservableEventMs: 350,
			tokens: {
				inputTokens: input,
				outputTokens: output,
				reasoningTokens: reasoning,
				cacheReadTokens: 10_000,
				cacheWriteTokens: 0,
				grossTokens: lowerGross,
				newTokens: lowerNew,
				exactGrossTokens: uncertain ? null : lowerGross + reasoning,
				exactNewTokens: uncertain ? null : lowerNew + reasoning,
				grossTokensBounds: { lowerInclusive: lowerGross, conservativeUpperDisjoint: lowerGross + reasoning },
				newTokensBounds: { lowerInclusive: lowerNew, conservativeUpperDisjoint: lowerNew + reasoning },
				reasoningInclusionUncertain: uncertain,
				cacheReuseRatio: 0.7,
				semantics: "pi_additive",
				reasoningAccountingMode: uncertain ? "unknown" : "additive_disjoint",
			},
			overhead: {
				startupMs: 1,
				startupUsdEq: null,
				sessionSwitchUsdEq: null,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: null,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: null,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		outcome: {
			verifiedPass: overrides.verifiedPass === undefined ? true : overrides.verifiedPass,
			visiblePass: overrides.verifiedPass === undefined ? true : overrides.verifiedPass,
			hiddenPass: null,
			defectsCount: overrides.verifiedPass === false ? 1 : 0,
			reworkAttempts: 0,
			delegationsCompleted: 0,
			blockedAttempts: 0,
			failureClass: null,
			verificationExecuted: true,
			processTermination: "completed",
			missionCompleted: overrides.verifiedPass === undefined ? true : overrides.verifiedPass,
			interruptionCause: null,
		},
		evidence: {
			runId: `run-${overrides.id}`,
			commitRef: "ef6c2e1",
			diffLinesAdded: 10,
			diffLinesRemoved: 2,
			evidenceRefs: ["test"],
			limitations: [],
		},
	});
}

test("P04.3-A.5 #1: formatStructuralImpactBrief preserves typeOnlyImports and all 9 structural categories across all 3 variants", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a5-cov-all-"));
	try {
		for (const vid of ["v2-base-tax", "v2-shipping-depth5", "v2-ledger-cycle"] as const) {
			const ws = join(dir, vid);
			materializeP043A3VariantWorkspace(ws, vid);
			const spec = P043A3_VARIANT_REGISTRY[vid];
			const res = resolveStructuralImpact({
				workspacePath: ws,
				targetSymbol: spec.targetSymbol,
				targetFileHint: spec.targetFile,
				mode: "ast_only",
				missionRequirements: { requiredCategories: ALL_STRUCTURAL_CONTEXT_CATEGORIES },
			});
			assert.deepEqual(res.typeOnlyImportFiles, spec.expectedImpactReport.typeOnlyImports);
			assert.ok(
				res.compactContextArtifact.includes(`typeOnlyImports: ${JSON.stringify(spec.expectedImpactReport.typeOnlyImports)}`),
				`${vid} compact brief must render explicit typeOnlyImports`,
			);

			const cov = evaluateStructuralContextCoverage(res, res.compactContextArtifact, {
				requiredCategories: ALL_STRUCTURAL_CONTEXT_CATEGORIES,
			});
			assert.equal(cov.deliveredArtifactKind, "compact_brief");
			assert.equal(cov.sufficientForMission, true);
			assert.equal(cov.semanticCoverageRatio, 1);
			assert.equal(cov.requiredCoverageRatio, 1);
			assert.deepEqual(cov.omittedCategories, []);
			assert.deepEqual(cov.unknownCategories, []);
			assert.equal(cov.recommendedAction, "deliver_compact_brief");
			// Verified empty `[]` on v2-ledger-cycle MUST be tracked explicitly as verified_empty, distinct from unknown/omitted!
			if (vid === "v2-ledger-cycle") {
				assert.ok(cov.verifiedEmptyCategories.includes("directReexporterFiles"));
				assert.ok(cov.verifiedEmptyCategories.includes("transitiveBarrelFiles"));
				assert.ok(cov.preservedNonEmptyCategories.includes("typeOnlyImportFiles"));
			}
		}
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.5 #2: Coverage audit distinguishes omitted, truncated, unknown, verified empty, task requirements, and drives controller prompt/abstention", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a5-omission-"));
	try {
		const ws = join(dir, "ws");
		materializeP043A3VariantWorkspace(ws, "v2-ledger-cycle");
		const spec = P043A3_VARIANT_REGISTRY["v2-ledger-cycle"];
		const astRes = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: spec.targetSymbol,
			targetFileHint: spec.targetFile,
			mode: "ast_only",
		});

		// 1. Accidental omission of `typeOnlyImportFiles` or `directReexporterFiles` (verified empty!) NEVER passes as empty `[]`!
		const omittedBrief = formatStructuralImpactBrief(astRes, {
			omitCategories: ["typeOnlyImportFiles", "directReexporterFiles"],
		});
		const omittedCov = evaluateStructuralContextCoverage(astRes, omittedBrief, {
			requiredCategories: ALL_STRUCTURAL_CONTEXT_CATEGORIES,
		});
		assert.equal(omittedCov.sufficientForMission, false);
		assert.ok(omittedCov.omittedCategories.includes("typeOnlyImportFiles"));
		assert.ok(omittedCov.omittedCategories.includes("directReexporterFiles"));
		assert.equal(omittedCov.verifiedEmptyCategories.includes("directReexporterFiles"), false);
		assert.equal(omittedCov.recommendedAction, "expand_selectively");

		// Delivery selector recovers omitted required category cleanly via selective expansion when within brief budget
		const recovered = selectStructuralContextDelivery(
			astRes,
			{ requiredCategories: ["definitionFiles", "typeOnlyImportFiles", "transitiveCallerFiles", "ambiguities"], maxBriefChars: 520 },
			{ omitCategories: ["typeOnlyImportFiles"] },
		);
		assert.equal(recovered.resolutionAction, "expand_selectively");
		assert.equal(recovered.coverage.sufficientForMission, true);
		assert.ok(recovered.deliverableText?.includes(`typeOnlyImports: ["src/ledger/types-only.ts"]`));

		// 2. Character-limit truncation triggers `truncatedDuringCompaction`, rejects compact, falls back to authorized full JSON (if cap allows) OR abstains!
		const truncBrief = formatStructuralImpactBrief(astRes, { maxBriefChars: 140 });
		const truncCov = evaluateStructuralContextCoverage(astRes, truncBrief);
		assert.equal(truncCov.truncatedDuringCompaction, true);
		assert.equal(truncCov.sufficientForMission, false);

		const fullFallback = selectStructuralContextDelivery(
			astRes,
			{
				requiredCategories: ["definitionFiles", "typeOnlyImportFiles", "transitiveCallerFiles"],
				maxBriefChars: 140,
			},
		);
		assert.equal(fullFallback.resolutionAction, "deliver_authorized_full_artifact");
		assert.equal(fullFallback.coverage.sufficientForMission, true);
		assert.ok(fullFallback.deliverableText?.includes('"authorized_full_structural_impact"'));

		const hardCappedAbstain = selectStructuralContextDelivery(astRes, {
			requiredCategories: ["definitionFiles", "typeOnlyImportFiles"],
			maxBriefChars: 140,
			hardMaxDeliverableChars: 200,
		});
		assert.equal(hardCappedAbstain.resolutionAction, "abstain_insufficient_context");
		assert.equal(hardCappedAbstain.deliverableText, null);

		// 3. Different task requirements: `testFilesUsingSymbol` omitted when mission doesn't require it still preserves `sufficientForMission: true`!
		const partialReqBrief = formatStructuralImpactBrief(astRes, {
			omitCategories: ["testFilesUsingSymbol", "intraFileCallers"],
		});
		const taskSpecificCov = evaluateStructuralContextCoverage(astRes, partialReqBrief, {
			requiredCategories: ["definitionFiles", "directExternalCallerFiles", "transitiveCallerFiles", "typeOnlyImportFiles", "ambiguities"],
		});
		assert.equal(taskSpecificCov.sufficientForMission, true);
		assert.deepEqual(taskSpecificCov.omittedCategories, ["intraFileCallers", "testFilesUsingSymbol"]);

		// 4. Unknown vs verified empty on CodeGraph CLI engine (CodeGraph does NOT inspect import type -> `null`, never `[]`!)
		mkdirSync(join(ws, ".codegraph"), { recursive: true });
		writeFileSync(join(ws, ".codegraph", "codegraph.db"), "mock", "utf8");
		const mockCgCli = (args: string[]) => {
			if (args[0] === "--version") return "1.6.7";
			if (args[0] === "status") {
				return JSON.stringify({
					initialized: true,
					pendingChanges: { added: 0, modified: 0, removed: 0 },
					rebuildInProgress: false,
					worktreeMismatch: null,
					index: { state: "complete", filesNeedingReindex: 0, filesWithParseErrors: 0 },
				});
			}
			if (args[0] === "callers") {
				return JSON.stringify({
					ambiguous: false,
					definitions: [{
						definition: { name: "applyLedgerAdjustment", kind: "function", filePath: "src/ledger/core.ts", startLine: 5 },
						callers: [{ name: "normalizeEntry", kind: "function", filePath: "src/ledger/normalizer.ts", relationships: ["calls"] }],
					}],
				});
			}
			return JSON.stringify({
				ambiguous: false,
				affected: [
					{ name: "stepCycleB", kind: "function", filePath: "src/ledger/reconciler.ts", startLine: 3 },
					{ name: "runLedgerCycle", kind: "function", filePath: "src/ledger/app-runner.ts", startLine: 3 },
				],
			});
		};
		const cgRequiringTypes = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: spec.targetSymbol,
			mode: "codegraph_only",
			missionRequirements: { requiredCategories: ["definitionFiles", "transitiveCallerFiles", "typeOnlyImportFiles"] },
			runCodeGraphCli: mockCgCli,
		});
		assert.equal(cgRequiringTypes.typeOnlyImportFiles, null);
		assert.equal(cgRequiringTypes.contextCoverage?.unknownRequiredCategories.includes("typeOnlyImportFiles"), true);
		assert.equal(cgRequiringTypes.contextCoverage?.recommendedAction, "abstain_insufficient_context");

		const cgCallersOnly = resolveStructuralImpact({
			workspacePath: ws,
			targetSymbol: spec.targetSymbol,
			mode: "codegraph_only",
			missionRequirements: { requiredCategories: ["definitionFiles", "transitiveCallerFiles", "ambiguities"] },
			runCodeGraphCli: mockCgCli,
		});
		assert.equal(cgCallersOnly.contextCoverage?.sufficientForMission, true);
		assert.equal(cgCallersOnly.contextCoverage?.recommendedAction, "deliver_compact_brief");
		assert.ok(cgCallersOnly.contextCoverage?.unknownCategories.includes("typeOnlyImportFiles"));

		// 5. Controller R0+R1 end-to-end delivery check: verifies delivered executor prompt AND fail-closed abstention on unknown required field
		const deliveredPrompts: string[] = [];
		const ctrlDir = join(dir, "ctrl");
		const cat = discoverEcosystemCatalog({ projectId: "p043a5-ctrl", workspacePath: ws, iduHome: join(dir, "idu") });
		const mockExec: PodaExecutorAdapter = {
			adapterId: "cap-exec",
			harness: "pi",
			cliVersion: "1.10.0",
			dryRunSafe: true,
			canApproveSecurity: false,
			execute: async (plan: PodaExecutorPlan) => {
				deliveredPrompts.push(plan.prompt);
				return {
					ok: true,
					provenance: "simulated_adapter",
					outcomeUnknown: false,
					nativeSessionId: null,
					summary: "done",
					changedFiles: [],
					commitRef: null,
					observedCacheWarmth: "unknown",
					observedCacheReuseRatio: null,
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					agentProcessesStarted: 0,
					latencyMs: 5,
				};
			},
		};
		const ctrl = new PodaController({
			conversationId: "conv-a5-ctrl",
			projectId: "p043a5-ctrl",
			workspacePath: ws,
			stateRootDir: ctrlDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({ projectId: "p043a5-ctrl", floorDataClass: "D0", maxAllowedIntent: "write", policy: DEFAULT_ADVISOR_POLICY }),
			ecosystemCatalog: cat,
			executors: { pi: mockExec },
		});
		const cand: RouteCandidate = {
			candidateId: "pi:sim",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "Pi Sim",
			harness: "pi",
			model: "commandcode/deepseek/deepseek-v4.1-flash",
			billingKind: "subscription",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: { egress: "remote_endpoint", training: "unknown", retention: "unknown", policyVerified: true, effectiveProvider: "commandcode", effectiveAccount: "commandcode", effectiveEndpoint: "https://api.commandcode.ai/provider/v1", noFallbackToUnapproved: true },
			tools: [],
			activeControls: ["independent_verifier"],
			economics: { meteredCostUsd: 0, apiEquivalentUsd: 0, quotaDeltaByAccount: {}, latencyMs: 100, overhead: { startupMs: 0, startupUsdEq: null, sessionSwitchUsdEq: null, cacheLossUsdEq: null, toolSurfaceUsdEq: null, classificationUsdEq: 0, auditAndReviewUsdEq: 0, expectedReworkUsdEq: null, coordinationIncludedInParentTelemetry: true } },
			quality: { sampleSize: 0, verifiedPasses: 0, verifiedFailures: 0, reworkRate: null, meanDefects: null },
		};

		const okTurn = await ctrl.handleTurn({
			prompt: spec.prompt,
			taskClass: "multi_module",
			taskFamily: "v2-ledger-cycle",
			modalityHint: "poda_resolve",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			structuralPreResolve: {
				targetSymbol: spec.targetSymbol,
				targetFileHint: spec.targetFile,
				mode: "ast_only",
				requiredCategories: ALL_STRUCTURAL_CONTEXT_CATEGORIES,
			},
		});
		assert.equal(okTurn.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(deliveredPrompts.length, 1);
		assert.ok(deliveredPrompts[0].includes('typeOnlyImports: ["src/ledger/types-only.ts"]'));
		assert.equal(okTurn.structuralContextCoverage?.sufficientForMission, true);

		// Now CodeGraph alone when mission requires `typeOnlyImportFiles` -> controller abstains R3 BEFORE executor launch!
		const abstainedTurn = await ctrl.handleTurn({
			prompt: spec.prompt,
			taskClass: "multi_module",
			taskFamily: "v2-ledger-cycle",
			modalityHint: "poda_resolve",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			structuralPreResolve: {
				targetSymbol: spec.targetSymbol,
				mode: "codegraph_only",
				runCodeGraphCli: mockCgCli,
				requiredCategories: ["definitionFiles", "typeOnlyImportFiles"],
			},
		});
		assert.equal(abstainedTurn.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(deliveredPrompts.length, 1);
		assert.equal(abstainedTurn.structuralContextCoverage?.unknownRequiredCategories.includes("typeOnlyImportFiles"), true);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.5 #3: Upward learning classifies B3-RESOLVE miss as context_compaction distinct from AST/model/verifier and preserves FAIL", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a5-upward-"));
	try {
		const b3Exp = makePiExp({
			id: "exp-5e0084a4-9942-455e-bd60-472affd70d4d",
			recordedAt: "2026-12-14T10:02:45.780Z",
			modality: "poda_resolve",
			taskFamily: "v2-ledger-cycle",
			verifiedPass: false,
			reasoningUncertain: true,
			latencyMs: 86_367,
		});
		const p043a4Corr = buildP043A4CompactionCorrectionRecord(b3Exp.experienceId, () => "2026-12-14T10:15:00.000Z");
		assert.equal(verifyHistoricalEvidenceCorrectionIntegrity(p043a4Corr), true);
		assert.equal(p043a4Corr.preservedOriginalVerdict.verifiedPass, false);
		assert.equal(p043a4Corr.doesNotFlipFailToPass, true);
		assert.ok(p043a4Corr.findings.some((f) => f.category === "context_compaction_information_loss"));
		assert.ok(p043a4Corr.findings.some((f) => /MUST NOT be attributed solely to the compaction defect/i.test(f.summary)));

		const p043a2Corr = buildP043A2PiLiveCorrectionRecord(() => "2026-12-14T08:00:00.000Z");
		const p2AstExp = makePiExp({
			id: "exp-c1b1af09-7495-4c0a-b670-218db71ea88f",
			recordedAt: "2026-12-14T07:50:00.000Z",
			modality: "poda_resolve",
			verifiedPass: false,
		});
		const p1SpecModelExp = {
			...makePiExp({
				id: "exp-d8b64533-b219-4264-b8fb-8a1a8a9779d9",
				recordedAt: "2026-12-14T07:45:00.000Z",
				modality: "stock_s0",
				verifiedPass: false,
			}),
			task: {
				taskId: "P043A2-PI-LIVE-01-P1-turn-1",
				taskClass: "multi_module" as const,
				dataClass: "D0" as const,
				divisible: false,
				requiresWrite: true,
			},
		};

		const corpus = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: [b3Exp, p2AstExp, p1SpecModelExp],
			historicalCorrections: [p043a4Corr, p043a2Corr],
		});
		assert.equal(corpus.normalizedEntries.find((e) => e.record.experienceId === b3Exp.experienceId)?.failureAttribution, "context_compaction");
		assert.equal(corpus.normalizedEntries.find((e) => e.record.experienceId === p2AstExp.experienceId)?.failureAttribution, "tool_or_resolver");
		assert.equal(corpus.normalizedEntries.find((e) => e.record.experienceId === p1SpecModelExp.experienceId)?.failureAttribution, "verifier_or_spec");

		const separated = extractSeparatedUpwardLearningReport({
			experiences: [b3Exp, p2AstExp],
			historicalCorrections: [p043a4Corr, p043a2Corr],
		});
		assert.equal(separated.preservesHistoricalFailuresUntouched, true);
		const b3Entry = separated.entries.find((e) => e.experienceId === b3Exp.experienceId)!;
		assert.equal(b3Entry.verifiedPass, false);
		assert.equal(b3Entry.attribution, "context_compaction");
		assert.equal(b3Entry.contextCompactionLosses.length, 1);
		assert.deepEqual(b3Entry.podaResolverFailures, []);

		const storePath = join(dir, "hist-corr.jsonl");
		appendHistoricalEvidenceCorrection(storePath, p043a4Corr);
		assert.equal(readHistoricalEvidenceCorrections(storePath).records.length, 1);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.5 #4: Predictor prevents Stock/RESOLVE mixing, avoids over-fragmentation with explicit downgrade, and evaluates bounded MAE without lower-bound masquerading", () => {
	// 1. Stock (n=3) + RESOLVE (n=1) MUST NOT merge into exact_harness_provider_model for RESOLVE!
	const stock1 = makePiExp({ id: "s1", recordedAt: "2026-12-14T01:00:00.000Z", modality: "stock_s0", taskFamily: "v2-base-tax", input: 16000, output: 3000, reasoning: 1400, reasoningUncertain: true, latencyMs: 60_000 });
	const stock2 = makePiExp({ id: "s2", recordedAt: "2026-12-14T02:00:00.000Z", modality: "stock_s0", taskFamily: "v2-shipping-depth5", input: 7400, output: 2100, reasoning: 600, reasoningUncertain: true, latencyMs: 44_000 });
	const stock3 = makePiExp({ id: "s3", recordedAt: "2026-12-14T03:00:00.000Z", modality: "stock_s0", taskFamily: "v2-ledger-cycle", input: 8100, output: 2100, reasoning: 775, reasoningUncertain: true, latencyMs: 45_000 });
	const res1 = makePiExp({ id: "r1", recordedAt: "2026-12-14T04:00:00.000Z", modality: "poda_resolve", taskFamily: "v2-base-tax", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", input: 5000, output: 1600, reasoning: 650, reasoningUncertain: true, latencyMs: 37_000 });
	const res2 = makePiExp({ id: "r2", recordedAt: "2026-12-14T05:00:00.000Z", modality: "poda_resolve", taskFamily: "v2-shipping-depth5", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", input: 3200, output: 1500, reasoning: 285, reasoningUncertain: true, latencyMs: 49_000 });
	const res3 = makePiExp({ id: "r3", recordedAt: "2026-12-14T06:00:00.000Z", modality: "poda_resolve", taskFamily: "v2-ledger-cycle", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", verifiedPass: false, input: 5200, output: 1800, reasoning: 458, reasoningUncertain: true, latencyMs: 86_000 });

	const partialCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [stock1, stock2, stock3, res1],
	});
	const resolveNoMixPred = predictTaskOutcome(partialCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "pi",
		provider: "commandcode",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		taskFamily: "v2-ledger-cycle",
		resolverVersion: "structural-resolver/v2",
		compressorVersion: "impact-brief/v2",
		minEvidenceSamples: 3,
	});
	assert.equal(resolveNoMixPred.sufficientEvidence, false);
	assert.equal(resolveNoMixPred.eligibleOutcomeSampleSize, 1);

	// 2. Same modality across distinct taskFamilies avoids over-fragmentation (n=3 pooled within `poda_resolve`) with explicit downgrade + uncertainty!
	const fullCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [stock1, stock2, stock3, res1, res2, res3],
	});
	const resolvePooledPred = predictTaskOutcome(fullCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "pi",
		provider: "commandcode",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		taskFamily: "unseen-variant-holdout",
		resolverVersion: "structural-resolver/v2",
		compressorVersion: "impact-brief/v2",
		minEvidenceSamples: 3,
	});
	assert.equal(resolvePooledPred.sufficientEvidence, true);
	assert.equal(resolvePooledPred.eligibleOutcomeSampleSize, 3);
	assert.equal(resolvePooledPred.matchPrecision, "exact_harness_provider_model");
	assert.equal(resolvePooledPred.groupingScope, "same_modality_broadened_context");
	assert.ok(resolvePooledPred.precisionDowngradeReasons.length > 0);
	assert.ok(resolvePooledPred.explicitUncertaintyWarnings.length > 0);
	// Bounded Pi tokens keep exact point `newTokens: null` while exposing `newTokensBounds`!
	assert.equal(resolvePooledPred.newTokens, null);
	assert.ok(resolvePooledPred.newTokensBounds);

	// Exact full stratum match when >= minSamples share identical context axes
	const exactContextCorpus = buildSupervisedExperienceCorpus({
		includeHistoricalT01ToT02b: false,
		experiences: [
			res1,
			makePiExp({ id: "r1b", recordedAt: "2026-12-14T04:10:00.000Z", modality: "poda_resolve", taskFamily: "v2-base-tax", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", backpackFingerprint: "bp-1", sessionState: "fresh", reasoningUncertain: false }),
			makePiExp({ id: "r1c", recordedAt: "2026-12-14T04:20:00.000Z", modality: "poda_resolve", taskFamily: "v2-base-tax", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", backpackFingerprint: "bp-1", sessionState: "fresh", reasoningUncertain: false }),
			makePiExp({ id: "r1d", recordedAt: "2026-12-14T04:30:00.000Z", modality: "poda_resolve", taskFamily: "v2-base-tax", resolverVersion: "structural-resolver/v2", compressorVersion: "impact-brief/v2", backpackFingerprint: "bp-1", sessionState: "fresh", reasoningUncertain: false }),
		],
	});
	const fullStratumPred = predictTaskOutcome(exactContextCorpus, {
		taskClass: "multi_module",
		dataClass: "D0",
		routeClass: "R1_SINGLE_EXECUTOR",
		harness: "pi",
		provider: "commandcode",
		model: "commandcode/deepseek/deepseek-v4.1-flash",
		modality: "poda_resolve",
		taskFamily: "v2-base-tax",
		resolverVersion: "structural-resolver/v2",
		compressorVersion: "impact-brief/v2",
		backpackFingerprint: "bp-1",
		sessionState: "fresh",
		minEvidenceSamples: 3,
	});
	assert.equal(fullStratumPred.matchPrecision, "exact_stratum_full");
	assert.equal(fullStratumPred.groupingScope, "exact_context_stratum");
	assert.deepEqual(fullStratumPred.precisionDowngradeReasons, []);

	// 3. Bounded MAE evaluation NEVER masquerades lower bound as exact MAE!
	const boundedOnlyReplay = runChronologicalOfflineReplay({
		includeHistoricalT01ToT02b: false,
		experiences: [
			makePiExp({ id: "b1", recordedAt: "2026-12-14T01:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
			makePiExp({ id: "b2", recordedAt: "2026-12-14T02:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
			makePiExp({ id: "b3", recordedAt: "2026-12-14T03:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
			makePiExp({ id: "b4", recordedAt: "2026-12-14T04:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
		],
		minSamplesForEstimates: 3,
	});
	const boundedEval = evaluatePredictorVsFixedRules(boundedOnlyReplay);
	assert.equal(boundedEval.sufficientPredictionSteps, 1);
	assert.equal(boundedEval.exactTokenErrorSteps, 0);
	assert.equal(boundedEval.boundedTokenErrorSteps, 1);
	assert.equal(boundedEval.observedExactNewTokenMae, null);
	assert.equal(boundedEval.observedNewTokenMae, null);
	// Predicted midpoint 6250 lies strictly inside [6000, 6500] -> interval distance MAE = 0, lower/upper MAEs = 250!
	assert.equal(boundedEval.observedNewTokenIntervalMae, 0);
	assert.equal(boundedEval.observedNewTokenLowerBoundMae, 250);
	assert.equal(boundedEval.observedNewTokenUpperBoundMae, 250);

	// ShadowDeviationRecord also tracks bounded outcome without setting exact `newTokens`
	const shadow = buildShadowLearningRecommendation({
		conversationId: "conv-bound",
		turnNumber: 4,
		taskId: "task-b4",
		recordedAt: "2026-12-14T04:00:00.000Z",
		taskClass: "multi_module",
		dataClass: "D0",
		requiresMcpIsolation: false,
		actualRouteClass: "R1_SINGLE_EXECUTOR",
		actualMechanism: "new_stock_session",
		actualCandidateId: "pi:cc",
		actualHarness: "pi",
		actualProvider: "commandcode",
		actualModel: "commandcode/deepseek/deepseek-v4.1-flash",
		actualEffort: "medium",
		actualBackpackFingerprint: null,
		actualModality: "stock_s0",
		corpus: buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: [
				makePiExp({ id: "b1", recordedAt: "2026-12-14T01:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
				makePiExp({ id: "b2", recordedAt: "2026-12-14T02:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
				makePiExp({ id: "b3", recordedAt: "2026-12-14T03:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
			],
		}),
	});
	const dev = createShadowDeviationRecord({
		shadow,
		experience: makePiExp({ id: "b4", recordedAt: "2026-12-14T04:00:00.000Z", modality: "stock_s0", input: 5000, output: 1000, reasoning: 500, reasoningUncertain: true }),
		executionProvenance: "real_stock_executor",
	});
	assert.equal(dev.observedOutcome.tokensBoundedOnly, true);
	assert.equal(dev.observedOutcome.newTokens, null);
	assert.equal(dev.predictionComparison.newTokensActualMinusPredictedMedian, null);
	assert.equal(dev.predictionComparison.newTokensIntervalDistanceError, 0);
});

test("P04.3-A.5 #5: Small single-unit repair validation stays dry-run by default ($0.00, 0 model processes, does not repeat 6 prior processes)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a5-prep-test-"));
	try {
		await assert.rejects(
			() =>
				prepareP043A5RepairValidation({
					runId: "P043A5-UNAUTH",
					commitRef: "head",
					outputDir: join(dir, "unauth"),
					executeLive: true,
				}),
			/Refusing P04\.3-A\.5 live execution/i,
		);

		const deps = makeHealthyPreflightDeps(dir);
		const summary = await prepareP043A5RepairValidation({
			runId: "P043A5-PREP-01",
			commitRef: "prep-head",
			outputDir: join(dir, "out"),
			preflightDeps: deps,
		});

		assert.equal(P043A5_REPAIR_FROZEN_BUDGET.totalMaxProcesses, 1);
		assert.equal(summary.blockId, "P04.3-A.5");
		assert.equal(summary.dryRunOnly, true);
		assert.equal(summary.repeatsPriorSixProcesses, false);
		assert.equal(summary.targetUnitId, "B3-R5-RESOLVE");
		assert.equal(summary.targetVariantId, "v2-ledger-cycle");
		assert.equal(summary.processesStarted, 0);
		assert.equal(summary.additionalMonetarySpendUsd, 0);
		assert.equal(summary.verifiedPass, null);
		assert.equal(summary.offlineRepairCheck.resolverOk, true);
		assert.equal(summary.offlineRepairCheck.freshnessOk, true);
		assert.equal(summary.offlineRepairCheck.invariantValid, true);
		assert.equal(summary.offlineRepairCheck.typeOnlyImportsMatched, true);
		assert.deepEqual(summary.offlineRepairCheck.observedTypeOnlyImportFiles, ["src/ledger/types-only.ts"]);
		assert.equal(summary.offlineRepairCheck.briefContainsTypeOnlyLine, true);
		assert.equal(summary.offlineRepairCheck.coverageReport.sufficientForMission, true);
		assert.equal(summary.controllerDryCheckPassed, true);
		assert.equal(summary.liveSemanticPreservation.effectiveTypeOnlyImportsPreservedInPrompt, true);
		assert.equal(summary.liveSemanticPreservation.nineCategoryCoverage?.sufficientForMission, true);
		assert.equal(summary.predictiveAudit.shadowPredictionChecksumBeforeExecVerified, true);
	} finally {
		safeRm(dir);
	}
});
