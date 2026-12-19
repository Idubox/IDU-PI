import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPassiveCatalogSnapshot } from "../src/capability-catalog.js";
import { ClassifierRegistry } from "../src/classifier-registry.js";
import {
	buildDeliveredBackpackReport,
	buildVerifiedBackpackUsageReport,
	planTaskBackpack,
} from "../src/poda/backpack-planner.js";
import {
	buildClassifierSafeCatalogView,
	discoverEcosystemCatalog,
	loadEcosystemCatalog,
	saveEcosystemCatalog,
} from "../src/poda/ecosystem-catalog.js";
import {
	appendPredictionDeviation,
	appendPredictionRecord,
	computePredictionDeviation,
	createDelayedDefectDeviation,
	createPredictionRecord,
	readPredictionDeviations,
	readPredictionRecords,
	verifyPredictionRecordIntegrity,
} from "../src/poda/prediction-circuit.js";
import type { ExperienceRecord } from "../src/routing-advisor.js";

test("P03.0 Passive ecosystem catalog discovers all 7 domains without executing/installing, excludes credentials, imports Phase 3A catalog, and marks unannotated instructions as unknown obligatoriness", () => {
	const root = mkdtempSync(join(tmpdir(), "p03-catalog-"));
	const workspace = join(root, "proj");
	const home = join(root, "home");
	const iduHome = join(home, ".idu");
	mkdirSync(join(workspace, ".agents", "skills", "bug-hunter"), { recursive: true });
	mkdirSync(join(home, ".codex", "skills", "unused-blender"), { recursive: true });
	mkdirSync(iduHome, { recursive: true });

	try {
		// Credential files that MUST NEVER be indexed!
		writeFileSync(join(workspace, ".env"), "OPENAI_API_KEY=sk-secret-value-1234567890\n", "utf8");
		writeFileSync(
			join(home, ".codex", "auth.json"),
			JSON.stringify({ auth_mode: "chatgpt", tokens: { refresh_token: "rt-never-index-me" } }),
			"utf8",
		);

		// Unmarked CLAUDE.md -> obligatoriness MUST stay "unknown" (never auto-pruned!)
		writeFileSync(join(workspace, "CLAUDE.md"), "# Project mandatory constraints\nNever skip tests.\n", "utf8");
		// Segmented AGENTS.md with conditional codegraph + optional persona + unmarked prose
		writeFileSync(
			join(workspace, "AGENTS.md"),
			[
				"Always preserve backwards compatibility.",
				"<!-- gentle-ai:codegraph-guidance -->",
				"Use codegraph_explore before grep.",
				"<!-- /gentle-ai:codegraph-guidance -->",
				"<!-- gentle-ai:persona -->",
				"Chat tone rules.",
				"<!-- /gentle-ai:persona -->",
			].join("\n"),
			"utf8",
		);

		// Skills
		writeFileSync(
			join(workspace, ".agents", "skills", "bug-hunter", "SKILL.md"),
			"---\nname: bug-hunter\ndescription: Systematic debugging for duration parser bugs and regressions\n---\n# Bug Hunter\n",
			"utf8",
		);
		writeFileSync(
			join(home, ".codex", "skills", "unused-blender", "SKILL.md"),
			"---\nname: unused-blender\ndescription: 3D Cycles rendering in Blender\n---\n# Blender\n",
			"utf8",
		);

		// Codex config.toml with model + effort + MCPs (including idu-pi which MUST be deniedForWorkers)
		writeFileSync(
			join(home, ".codex", "config.toml"),
			[
				'model = "gpt-6.3-astra"',
				'model_reasoning_effort = "medium"',
				'service_tier = "fast"',
				"[mcp_servers.codegraph]",
				'command = "codegraph"',
				'args = ["serve"]',
				"[mcp_servers.idu-pi]",
				'command = "idu-pi"',
				'args = ["mcp"]',
			].join("\n"),
			"utf8",
		);

		// IDU-PI profiles.json
		writeFileSync(
			join(iduHome, "profiles.json"),
			JSON.stringify({
				profiles: {
					"work-1": { harness: "opencode", model: "opencode/deepseek-v4.1-flash-free", effort: "low", permissions: "workspace" },
				},
			}),
			"utf8",
		);

		// Existing Phase 3A passive catalog snapshot
		const phase3aCatalog = buildPassiveCatalogSnapshot({
			providers: [
				{
					providerId: "local-tools",
					kind: "local_cli",
					transport: "in_process",
					secretRefs: [],
					pinnedVersion: "1.0.0",
					spawnPolicy: "none",
					idleTimeoutMs: 0,
				},
			],
			capabilities: [
				{
					id: "node-test-runner",
					kind: "local_cli",
					providerId: "local-tools",
					name: "node-test-runner",
					pinnedVersion: "1.0.0",
					description: "Runs node --test deterministically",
					inputSchema: { type: "object", properties: {} },
					intent: "read",
					idempotent: true,
					endpointPolicy: {
						name: "node-test-runner",
						egress: "local_only",
						training: "deny",
						retention: "zero",
						policyVerified: true,
						effectiveEndpoint: null,
					},
					declaredPermissions: { filesystem: "read_workspace", network: "none", subprocess: true },
					trustState: "approved",
				},
			],
		});

		const catalog = discoverEcosystemCatalog({
			projectId: "proj-p03",
			workspacePath: workspace,
			homeDir: home,
			iduHome,
			existingCapabilityCatalog: phase3aCatalog,
		});

		assert.equal(catalog.guarantees.passiveOnly, true);
		assert.equal(catalog.guarantees.autoExecuteDiscovered, false);
		assert.equal(catalog.guarantees.autoInstallDiscovered, false);
		assert.equal(catalog.guarantees.credentialsIndexed, false);
		assert.equal(catalog.guarantees.unknownObligatorinessAutoPruned, false);

		// All domains represented!
		const domains = new Set(catalog.entries.map((e) => e.domain));
		for (const d of [
			"cli_model_profile",
			"mcp_server",
			"direct_tool",
			"skill",
			"instruction",
			"memory",
			"methodology",
			"auditor_or_strategy",
		] as const) {
			assert.ok(domains.has(d), `Expected domain "${d}" in passive catalog`);
		}

		// Credential paths explicitly skipped and NEVER serialized!
		assert.ok(catalog.skippedCredentialPaths.some((p) => p.endsWith(".env")));
		assert.ok(catalog.skippedCredentialPaths.some((p) => p.endsWith("auth.json")));
		const catalogPath = join(root, "catalog.json");
		saveEcosystemCatalog(catalogPath, catalog);
		const rawSaved = readFileSync(catalogPath, "utf8");
		assert.equal(rawSaved.includes("sk-secret-value-1234567890"), false);
		assert.equal(rawSaved.includes("rt-never-index-me"), false);

		// Reload atomic integrity round-trip
		const loaded = loadEcosystemCatalog(catalogPath);
		assert.equal(loaded.corrupted, false);
		assert.equal(loaded.catalog?.catalogHashSha256, catalog.catalogHashSha256);

		// Unmarked CLAUDE.md MUST have obligatoriness === "unknown"
		const claudeMd = catalog.entries.find((e) => e.name === "CLAUDE.md");
		assert.ok(claudeMd);
		assert.equal(claudeMd.obligatoriness, "unknown");

		// idu-pi MCP MUST be denied for workers and revoked!
		const iduMcp = catalog.entries.find((e) => e.id === "mcp:idu-pi");
		assert.ok(iduMcp);
		assert.equal(iduMcp.deniedForWorkers, true);
		assert.equal(iduMcp.trustState, "revoked");

		// Classifier-safe view strips absolute paths and excludes entries exceeding D2!
		const safeView = buildClassifierSafeCatalogView(catalog, "D2");
		assert.equal(JSON.stringify(safeView).includes(workspace), false);
		assert.equal(safeView.some((v) => v.id === "auditor:cross-harness-review"), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P03.0 Deterministic backpack planner preserves unknown-obligatoriness instructions, prunes irrelevant skills, refuses unsafe session reuse, works without classifiers/orchestrators, and separates planned/delivered/verified usage", async () => {
	const root = mkdtempSync(join(tmpdir(), "p03-backpack-"));
	const workspace = join(root, "proj");
	const home = join(root, "home");
	mkdirSync(join(workspace, ".agents", "skills", "bug-hunter"), { recursive: true });
	mkdirSync(join(home, ".codex", "skills", "unused-blender"), { recursive: true });
	mkdirSync(join(home, ".codex"), { recursive: true });

	try {
		writeFileSync(join(workspace, "GEMINI.md"), "# Unknown obligatoriness project guide\nKeep exports typed.\n", "utf8");
		writeFileSync(
			join(workspace, ".agents", "skills", "bug-hunter", "SKILL.md"),
			"---\nname: bug-hunter\ndescription: Systematic debugging for duration parser bug and regression tests\n---\n# Bug Hunter\n",
			"utf8",
		);
		writeFileSync(
			join(home, ".codex", "skills", "unused-blender", "SKILL.md"),
			"---\nname: unused-blender\ndescription: 3D rendering in Blender Cycles\n---\n# Blender\n",
			"utf8",
		);
		writeFileSync(
			join(home, ".codex", "config.toml"),
			'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "medium"\nservice_tier = "fast"\n',
			"utf8",
		);

		const catalog = discoverEcosystemCatalog({
			projectId: "proj-p03",
			workspacePath: workspace,
			homeDir: home,
		});

		// 1. Deterministic pre-launch planning WITHOUT semantic classifier or parent orchestrator!
		const plan = await planTaskBackpack({
			taskId: "t-fix-duration",
			projectId: "proj-p03",
			prompt: "Fix bug in duration parser and run regression tests",
			taskClass: "small_edit",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			targetHarness: "codex",
			isWorkerExecution: true,
			catalog,
			allowOptionalClassifier: false,
		});

		assert.equal(plan.abstainRequired, false);
		assert.equal(plan.proposals.requiresParentOrchestrator, false);
		assert.equal(plan.proposals.requiresSemanticClassifier, false);
		assert.equal(plan.proposals.methodologyId, "methodology:direct-minimal");
		assert.equal(plan.proposals.model, "gpt-6.3-astra");
		assert.equal(plan.proposals.effort, "medium");
		assert.equal(plan.proposals.auditLevel, "deterministic_verifier");
		assert.equal(plan.classifierUsed.invoked, false);

		const selectedIds = new Set(plan.selected.map((s) => s.id));
		// Mandatory independent verifier included
		assert.ok(selectedIds.has("auditor:independent-verifier"));
		// Unknown-obligatoriness GEMINI.md MUST NOT be pruned automatically!
		const geminiSel = plan.selected.find((s) => s.name === "GEMINI.md");
		assert.ok(geminiSel);
		assert.equal(geminiSel.reason, "preserved_unknown_obligatoriness_no_auto_prune");
		// Relevant project skill selected; irrelevant Blender skill pruned!
		assert.ok(selectedIds.has("skill:bug-hunter"));
		assert.equal(selectedIds.has("skill:unused-blender"), false);
		assert.ok(
			plan.rejected.some((r) => r.id === "skill:unused-blender" && r.reasonCode === "NOT_NEEDED_FOR_TASK"),
		);
		// Worker-denied capabilities (engram-coordinated-write, traditional orchestrator) MUST NOT enter worker backpack!
		assert.equal(selectedIds.has("memory:engram-coordinated-write"), false);
		assert.equal(selectedIds.has("strategy:traditional-idu-pi-orchestrator"), false);

		// 2. Session continuity safety: REFUSE to reuse an existing session retaining now-forbidden capability or permission!
		const unsafeSessionPlan = await planTaskBackpack({
			taskId: "t-readonly-d2",
			projectId: "proj-p03",
			prompt: "Inspect status safely under D2 read-only",
			taskClass: "lookup",
			effectiveDataClass: "D2",
			effectiveIntent: "read",
			targetHarness: "codex",
			isWorkerExecution: true,
			catalog,
			existingSession: {
				sessionId: "sess-prior-write",
				nativeSessionId: "01a27073-98af-7652-8643-92a50f06f458",
				projectId: "proj-p03",
				harness: "codex",
				model: "gpt-6.3-astra",
				effort: "medium",
				effectiveDataClass: "D0",
				grantedIntent: "write", // Now forbidden under read-only!
				activeCapabilityIds: ["auditor:independent-verifier", "cli:codex:gpt-6.3-astra:medium"], // Max D1 -> now forbidden under D2!
				backpackFingerprint: "old-fp",
			},
		});
		assert.equal(
			unsafeSessionPlan.sessionContinuity.status,
			"refused_forbidden_capability_or_permission",
		);
		assert.ok(
			unsafeSessionPlan.sessionContinuity.offendingCapabilityIds.some((o) =>
				o.includes("permission:intent:write>read"),
			),
		);
		assert.ok(
			unsafeSessionPlan.sessionContinuity.offendingCapabilityIds.some((o) =>
				o.includes("DATA_CLASS_EXCEEDED"),
			),
		);

		// Compatible session reuse succeeds when capabilities & permissions remain authorized!
		const compatibleSessionPlan = await planTaskBackpack({
			taskId: "t-fix-duration-2",
			projectId: "proj-p03",
			prompt: "Fix bug in duration parser and run regression tests",
			taskClass: "small_edit",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			targetHarness: "codex",
			isWorkerExecution: true,
			catalog,
			existingSession: {
				sessionId: "sess-clean",
				nativeSessionId: "01a27073-98af-7652-8643-92a50f06f458",
				projectId: "proj-p03",
				harness: "codex",
				model: "gpt-6.3-astra",
				effort: "medium",
				effectiveDataClass: "D0",
				grantedIntent: "write",
				activeCapabilityIds: plan.selected.map((s) => s.id),
				backpackFingerprint: plan.backpackFingerprint,
			},
		});
		assert.equal(compatibleSessionPlan.sessionContinuity.status, "reuse_compatible_session");

		// 3. Optional ClassifierRegistry compatibility (works cleanly when enabled on ambiguous prompt; built-in L0!)
		const reg = new ClassifierRegistry();
		const withClassifier = await planTaskBackpack({
			taskId: "t-ambiguous",
			projectId: "proj-p03",
			prompt: "handle item",
			taskClass: "lookup",
			effectiveDataClass: "D0",
			effectiveIntent: "read",
			targetHarness: "codex",
			isWorkerExecution: true,
			catalog,
			classifierRegistry: reg,
			allowOptionalClassifier: true,
		});
		assert.equal(withClassifier.abstainRequired, false);

		// 4. Three-way separation: planned vs delivered vs verified usage!
		const delivered = buildDeliveredBackpackReport({
			plan,
			capsuleIsolation: "stock_with_residuals",
			effectivelyDeliveredIds: [
				"auditor:independent-verifier",
				"skill:bug-hunter",
				"residual:codex-builtin-4-skills",
			],
		});
		assert.equal(delivered.deliveredMatchesPlan, false);
		assert.ok(delivered.unexpectedResidualIds.includes("residual:codex-builtin-4-skills"));
		assert.ok(delivered.plannedButNotDeliveredIds.some((id) => id.includes("gemini.md")));

		const verifiedUsage = buildVerifiedBackpackUsageReport({
			delivered,
			experienceId: "exp-demo-1",
			verifiedUsedIds: ["auditor:independent-verifier"],
			unverifiableIds: ["residual:codex-builtin-4-skills"],
			evidenceSource: "codex_rollout",
		});
		assert.deepEqual(verifiedUsage.verifiedUsedIds, ["auditor:independent-verifier"]);
		assert.deepEqual(verifiedUsage.deliveredButUnusedIds, ["skill:bug-hunter"]);
		assert.deepEqual(verifiedUsage.unverifiableDeliveredIds, ["residual:codex-builtin-4-skills"]);
		assert.equal(verifiedUsage.autonomousLearningApplied, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P03.0 Predictive circuit creates immutable checksummed PredictionRecord (null when n=0), computes signed ExperienceRecord deviations, and records delayed post-completion defects append-only", async () => {
	const root = mkdtempSync(join(tmpdir(), "p03-predict-"));
	const workspace = join(root, "proj");
	mkdirSync(workspace, { recursive: true });

	try {
		const catalog = discoverEcosystemCatalog({ projectId: "proj-p03", workspacePath: workspace });
		const plan = await planTaskBackpack({
			taskId: "t-pred-1",
			projectId: "proj-p03",
			prompt: "Fix bug in src/duration.mjs",
			taskClass: "small_edit",
			effectiveDataClass: "D0",
			effectiveIntent: "write",
			catalog,
		});

		// 1. Insufficient evidence (n=0) MUST NOT invent numeric predictions — all stay strictly null!
		const zeroEvPred = createPredictionRecord({
			taskId: "t-pred-1",
			projectId: "proj-p03",
			plan,
			dataClass: "D0",
			requiresWrite: true,
			predictedImpact: "Edits single parser module",
			evidenceSampleSize: 0,
			// Even if caller supplies guessed numbers with n=0, contract refuses to fabricate!
			estimates: { grossTokens: 50_000, latencyMs: 10_000 },
			expectedPassRate: 0.9,
		});
		assert.equal(zeroEvPred.evidenceSufficientForNumericEstimates, false);
		assert.equal(zeroEvPred.estimates.grossTokens, null);
		assert.equal(zeroEvPred.estimates.latencyMs, null);
		assert.equal(zeroEvPred.expectedQuality.expectedPassRate, null);
		assert.equal(zeroEvPred.expectedQuality.confidenceGrade, "none");
		assert.equal(verifyPredictionRecordIntegrity(zeroEvPred), true);
		assert.equal(Object.isFrozen(zeroEvPred), true);
		assert.equal(Object.isFrozen(zeroEvPred.estimates), true);

		// 2. Evidence-backed prediction (n=3) records explicit estimates + preserves unknown fields as null!
		const backedPred = createPredictionRecord({
			taskId: "t-pred-2",
			projectId: "proj-p03",
			plan,
			dataClass: "D0",
			requiresWrite: true,
			predictedImpact: "Edits duration parser + adds regression test",
			evidenceSampleSize: 3,
			confidenceGrade: "exploratory_low_n",
			estimates: {
				grossTokens: 55_000,
				newTokens: 12_000,
				window5hPp: 2,
				windowWeeklyPp: 0,
				additionalMonetarySpendUsd: 0,
				latencyMs: 40_000,
				// meteredCostUsd & apiEquivalentUsd left unknown -> null!
			},
			expectedPassRate: 0.85,
			rejectedAlternatives: [
				{ alternativeId: "r2-multi-agent", kind: "route", reason: "Single-file edit; multi-agent overhead unjustified." },
			],
		});
		assert.equal(backedPred.evidenceSufficientForNumericEstimates, true);
		assert.equal(backedPred.estimates.meteredCostUsd, null);
		assert.equal(backedPred.estimates.apiEquivalentUsd, null);
		assert.equal(backedPred.estimates.grossTokens, 55_000);
		assert.ok(backedPred.rejectedAlternatives.some((a) => a.alternativeId === "r2-multi-agent"));

		// Integrity check catches tampering!
		const tampered = { ...backedPred, estimates: { ...backedPred.estimates, grossTokens: 1 } };
		assert.equal(verifyPredictionRecordIntegrity(tampered), false);

		// 3. Persist append-only predictions + immediate ExperienceRecord deviation + delayed post-completion defect!
		const predPath = join(root, "predictions.jsonl");
		const devPath = join(root, "prediction-deviations.jsonl");
		appendPredictionRecord(predPath, zeroEvPred);
		appendPredictionRecord(predPath, backedPred);

		const readPreds = readPredictionRecords(predPath);
		assert.equal(readPreds.corruptedLines, 0);
		assert.equal(readPreds.records.length, 2);

		const observedExperience: ExperienceRecord = {
			schemaVersion: 1,
			experienceId: "exp-real-p0213",
			recordedAt: "2026-12-13T17:29:51.000Z",
			sourceKind: "observed_production",
			task: { taskId: "t-pred-2", taskClass: "small_edit", dataClass: "D0", divisible: false, requiresWrite: true },
			configuration: {
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: "new_stock_session",
				harness: "codex",
				cliVersion: "0.177.3",
				model: "gpt-6.3-astra",
				billingKind: "subscription",
				effectiveProvider: "openai-chatgpt",
				effectiveEndpoint: "https://chatgpt.com/backend-api/codex/responses",
				effectiveAccount: "chatgpt-plus-codex-operator",
				capsuleIsolation: "stock_with_residuals",
				configHash: "abc",
				policyVersion: "poda-advisor/v0.2",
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
				quotaDeltaByAccount: { "chatgpt-plus-codex-operator": { window5hPp: 2, windowWeeklyPp: 0 } },
				quotaAttribution: "observed_account_delta_concurrent_possible",
				latencyMs: 37_374,
				tokens: {
					inputTokens: 53_940,
					outputTokens: 508,
					reasoningTokens: 0,
					cacheReadTokens: 42_496,
					cacheWriteTokens: null,
					grossTokens: 54_448,
					newTokens: 11_952,
					cacheReuseRatio: 0.7878,
					semantics: "codex_inclusive",
				},
				overhead: {
					startupMs: null,
					startupUsdEq: null,
					sessionSwitchUsdEq: null,
					cacheLossUsdEq: null,
					toolSurfaceUsdEq: null,
					classificationUsdEq: 0,
					auditAndReviewUsdEq: null,
					expectedReworkUsdEq: null,
					coordinationIncludedInParentTelemetry: true,
				},
			},
			outcome: {
				verifiedPass: true,
				visiblePass: true,
				hiddenPass: true,
				defectsCount: 0,
				reworkAttempts: 0,
				delegationsCompleted: 0,
				blockedAttempts: 0,
				failureClass: null,
			},
			evidence: {
				runId: "p02.1.3-b685f78-20261213-142848",
				commitRef: "b685f7878eae0e513ef70af98759c5c43f91adf2",
				diffLinesAdded: 12,
				diffLinesRemoved: 2,
				evidenceRefs: [],
				limitations: [],
			},
		};

		const immediateDev = computePredictionDeviation({
			prediction: backedPred,
			experience: observedExperience,
			accountKey: "chatgpt-plus-codex-operator",
		});
		assert.equal(immediateDev.discoveryTiming, "immediate_post_execution");
		assert.equal(immediateDev.deltas.grossTokensDelta, -552);
		assert.equal(immediateDev.deltas.newTokensDelta, -48);
		assert.equal(immediateDev.deltas.window5hPpDelta, 0);
		assert.equal(immediateDev.deltas.latencyMsDelta, -2626);
		assert.equal(immediateDev.autonomousLearningApplied, false);
		assert.equal(immediateDev.autoEditForbidden, true);

		// Delayed defect discovered AFTER task completion!
		const delayedDev = createDelayedDefectDeviation({
			predictionId: backedPred.predictionId,
			experienceId: observedExperience.experienceId,
			taskId: backedPred.taskId,
			defectsDiscovered: 1,
			defectSummary: "Edge case for floating-point milliseconds discovered during downstream integration.",
		});
		assert.equal(delayedDev.discoveryTiming, "post_completion_delayed");
		assert.equal(delayedDev.verifiedPassActual, false);
		assert.equal(delayedDev.deltas.grossTokensDelta, null);
		assert.equal(delayedDev.autonomousLearningApplied, false);

		appendPredictionDeviation(devPath, immediateDev);
		appendPredictionDeviation(devPath, delayedDev);
		const readDevs = readPredictionDeviations(devPath);
		assert.equal(readDevs.corruptedLines, 0);
		assert.equal(readDevs.records.length, 2);
		assert.equal(readDevs.records[0].discoveryTiming, "immediate_post_execution");
		assert.equal(readDevs.records[1].discoveryTiming, "post_completion_delayed");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
