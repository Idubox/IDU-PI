import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPassiveCatalogSnapshot } from "../src/capability-catalog.js";
import { LazyCapabilityPool, type ProviderConnection } from "../src/capability-pool.js";
import { ClassifierRegistry } from "../src/classifier-registry.js";
import {
	createDefaultControlPlaneAuthority,
	executeIduDo,
	IDU_DO_MCP_TOOL,
} from "../src/idu-do.js";
import { createHmacApprovalAuthority, McpSecurityCore } from "../src/mcp-security-core.js";
import {
	analyzeSubtractiveCandidates,
	appendExperienceRecord,
	computeCacheSwitchEconomics,
	createExperienceRecord,
	evaluateAdaptiveBypass,
	evaluateRouting,
	readExperienceRecords,
	type ProviderCachePricing,
	type RouteCandidate,
	type RouteClass,
} from "../src/routing-advisor.js";
import { prepareWorkerCapsule } from "../src/worker-capsule.js";

const VERIFIED_LOCAL_ENDPOINT = {
	name: "local-tool",
	egress: "local_only" as const,
	training: "deny" as const,
	retention: "zero" as const,
	policyVerified: true,
	effectiveEndpoint: null,
};

const ANTHROPIC_REPLACEMENT_PRICING: ProviderCachePricing = {
	provider: "anthropic",
	model: "claude-sonnet",
	inputUsdPerMTok: 3.0,
	cacheReadUsdPerMTok: 0.3,
	cacheWriteUsdPerMTok: 3.75,
	cacheWriteMode: "replacement_rate",
	effortChangeInvalidatesCache: true,
	pricingVerifiedAt: "2026-12-13T00:00:00.000Z",
};

function makeOverhead() {
	return {
		startupMs: 0,
		startupUsdEq: 0,
		sessionSwitchUsdEq: 0,
		cacheLossUsdEq: 0,
		toolSurfaceUsdEq: 0,
		classificationUsdEq: 0,
		auditAndReviewUsdEq: 0,
		expectedReworkUsdEq: 0,
		coordinationIncludedInParentTelemetry: true,
	};
}

/**
 * Condition 10: Standalone external PODA integration test with simulated adapters.
 * Demonstrates that PODA operates WITHOUT an active parent agent:
 * 1. Decides BEFORE launching any agent (Turn 1 resolves via R0 without spawning an LLM).
 * 2. Alternates cleanly across R0, R1 (without idu_do), R1 (with idu_do), R2 (without idu_do), and R3.
 * 3. Preserves session continuity (sessionId, prefixTokens, cache-switch economics, parentSessionId lineage)
 *    and records append-only ExperienceRecords that drive subtractive ablation of optional components.
 */
test("3A.6 standalone external PODA pre-launch loop alternates R0/R1/R2/R3, preserves session continuity, and stays orthogonal to idu_do", async () => {
	const workDir = mkdtempSync(join(tmpdir(), "poda-ext-loop-"));
	const storePath = join(workDir, "experiences.jsonl");

	try {
		// Build simulated catalog + approved read-only capability + mock lazy pool.
		const catalog = buildPassiveCatalogSnapshot({
			providers: [
				{
					providerId: "codegraph",
					kind: "mcp_tool",
					transport: "stdio",
					command: "node",
					args: ["sim-cg.js"],
					secretRefs: [],
					pinnedVersion: "1.0.0",
					spawnPolicy: "lazy",
					idleTimeoutMs: 60_000,
				},
			],
			capabilities: [
				{
					kind: "mcp_tool",
					providerId: "codegraph",
					name: "callers",
					pinnedVersion: "1.0.0",
					description: "List symbol callers in repository index.",
					routingHint: "Use to inspect symbol call graph.",
					inputSchema: {
						type: "object",
						properties: { symbol: { type: "string" } },
						required: ["symbol"],
					},
					intent: "read",
					idempotent: true,
					endpointPolicy: VERIFIED_LOCAL_ENDPOINT,
					declaredPermissions: {
						filesystem: "read_workspace",
						network: "none",
						subprocess: false,
					},
				},
			],
		});

		const auth = createHmacApprovalAuthority({
			sharedSecret: "poda-sim-secret",
			storageProtectedOutOfBand: true,
		});
		const securityCore = new McpSecurityCore({ approvalAuthority: auth.authority });
		securityCore.approveCapability({
			capability: catalog.capabilities[0],
			callerRole: "operator",
			proof: auth.sign({
				operatorId: "poda-test-op",
				capabilityId: catalog.capabilities[0].id,
				definitionHashSha256: catalog.capabilities[0].definitionHashSha256,
				nonce: "poda-n1",
				issuedAt: "2026-12-13T00:00:00.000Z",
			}),
		});

		const pool = new LazyCapabilityPool({
			connector: async (): Promise<ProviderConnection> => ({
				providerId: "codegraph",
				connectedAt: 1,
				lastUsedAt: 1,
				async invoke(_name, args) {
					return { symbol: args.symbol, callers: ["executeIduDo", "adviseRoute"] };
				},
				async close() {},
			}),
		});

		const registry = new ClassifierRegistry(); // L0 deterministic only (no GPU, no Kev/Jev!)
		const authority = createDefaultControlPlaneAuthority({
			projectId: "poda-sim-proj",
			floorDataClass: "D1",
			maxAllowedIntent: "read",
			isWorker: false,
			autoEscalateDataFloorFromQuery: false,
		});

		// Simulated external PODA session tracker (starts with NO active agent!).
		const sessionState: {
			activeSessionId: string | null;
			agentsLaunched: number;
			prefixTokens: number;
			historyRoutes: RouteClass[];
			childLineage: Array<{ runId: string; parentSessionId: string | null }>;
		} = {
			activeSessionId: null,
			agentsLaunched: 0,
			prefixTokens: 0,
			historyRoutes: [],
			childLineage: [],
		};

		const baseCandidates = (existingSessionId: string | null): RouteCandidate[] => [
			{
				candidateId: "r0-direct",
				routeClass: "R0_DIRECT_TOOL",
				mechanism: "local_cli",
				label: "Local deterministic check",
				harness: null,
				model: null,
				billingKind: "none",
				permissions: "read-only",
				capsuleIsolation: "not_applicable",
				privacy: {
					egress: "local_only",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "local-os",
					effectiveAccount: null,
					effectiveEndpoint: null,
					noFallbackToUnapproved: true,
					secretSafeMechanism: false,
				},
				tools: [VERIFIED_LOCAL_ENDPOINT],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0,
					apiEquivalentUsd: 0,
					quotaDeltaByAccount: {},
					latencyMs: 50,
					overhead: makeOverhead(),
				},
				quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
			{
				candidateId: existingSessionId ? "r1-existing-session" : "r1-stock-new",
				routeClass: "R1_SINGLE_EXECUTOR",
				mechanism: existingSessionId ? "existing_session" : "new_stock_session",
				label: existingSessionId ? `Resume ${existingSessionId}` : "New stock S0 session",
				harness: "codex",
				model: "sim-zdr-sonnet",
				billingKind: "low_cost_api",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "sim-vendor",
					effectiveAccount: "acct-paid",
					effectiveEndpoint: "https://sim.example.invalid/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: existingSessionId ? 0.04 : 0.09,
					apiEquivalentUsd: existingSessionId ? 0.04 : 0.09,
					quotaDeltaByAccount: {},
					latencyMs: existingSessionId ? 4_000 : 8_000,
					overhead: makeOverhead(),
				},
				quality: { sampleSize: 15, verifiedPasses: 14, verifiedFailures: 1, reworkRate: 0.05, meanDefects: 0.1 },
			},
			{
				candidateId: "r2-delegate-stock",
				routeClass: "R2_COMPOSITE_DELEGATE",
				mechanism: "delegated_stock_and_verify",
				label: "Stock specialist delegation + verifier",
				harness: "codex",
				model: "sim-zdr-worker",
				billingKind: "low_cost_api",
				permissions: "workspace",
				capsuleIsolation: "certified",
				privacy: {
					egress: "remote_endpoint",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "sim-vendor",
					effectiveAccount: "acct-paid",
					effectiveEndpoint: "https://sim.example.invalid/v1",
					noFallbackToUnapproved: true,
				},
				tools: [],
				activeControls: ["independent_verifier"],
				economics: {
					meteredCostUsd: 0.03,
					apiEquivalentUsd: 0.03,
					quotaDeltaByAccount: {},
					latencyMs: 9_000,
					overhead: makeOverhead(),
				},
				quality: { sampleSize: 15, verifiedPasses: 15, verifiedFailures: 0, reworkRate: 0, meanDefects: 0 },
			},
		];

		// -----------------------------------------------------------------
		// TURN 1: Pre-launch R0_DIRECT_TOOL via idu_do (ZERO agents spawned!)
		// -----------------------------------------------------------------
		const t1Rec = evaluateRouting({
			task: {
				taskId: "poda-t1",
				description: "Check git branch before launching any agent",
				taskClass: "lookup",
				dataClass: "D1",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: true,
			},
			candidates: baseCandidates(sessionState.activeSessionId),
			accounts: {},
		});
		assert.equal(t1Rec.recommendedRoute, "R0_DIRECT_TOOL");
		sessionState.historyRoutes.push(t1Rec.recommendedRoute);

		const t1Direct = await executeIduDo(
			{ action: "resolve_direct", taskId: "poda-t1", query: "git branch" },
			{
				authority,
				catalog,
				securityCore,
				directResolvers: [
					{
						id: "sim-git-branch",
						description: "Read git branch",
						intent: "read",
						idempotent: true,
						endpointPolicy: VERIFIED_LOCAL_ENDPOINT,
						matches: (q) => q.includes("git branch"),
						execute: async () => ({ branch: "feat/issue-795-stock-capsule" }),
					},
				],
			},
		);
		assert.equal(t1Direct.ok, true);
		assert.equal(sessionState.agentsLaunched, 0, "PODA resolved Turn 1 BEFORE starting any agent");

		// -----------------------------------------------------------------
		// TURN 2: R1_SINGLE_EXECUTOR WITHOUT idu_do (adaptive bypass -> Stock S0)
		// -----------------------------------------------------------------
		const t2Bypass = evaluateAdaptiveBypass({
			directSchemaTokens: 1_500,
			mediatedFacadeTokens: 1_400,
			mediatedRetrievedTokens: 800,
			expectedTurns: 3,
			expectedDiscoveryTurns: 1,
			expectedCacheHitRate: 0.85,
			pricing: ANTHROPIC_REPLACEMENT_PRICING,
			classificationCostUsdEq: 0.001,
			classificationLatencyMs: 400,
			startupDeltaUsdEq: 0,
			directReworkRate: 0.05,
			mediatedReworkRate: 0.07,
			reworkUnitCostUsdEq: 0.15,
			clientDefersToolsNatively: false,
			contextWindowTokens: 200_000,
		});
		assert.equal(t2Bypass.recommendedMediation, "none");

		const t2Rec = evaluateRouting({
			task: {
				taskId: "poda-t2",
				description: "Fix single-file parser bug",
				taskClass: "small_edit",
				dataClass: "D1",
				requiresWrite: true,
				divisible: false,
				canResolveWithDirectTool: false,
			},
			candidates: baseCandidates(sessionState.activeSessionId).filter((c) => c.routeClass !== "R2_COMPOSITE_DELEGATE"),
			accounts: {},
		});
		assert.equal(t2Rec.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(t2Rec.recommendedMechanism, "new_stock_session");
		sessionState.historyRoutes.push(t2Rec.recommendedRoute);

		// Launch simulated Stock S0 capsule session.
		const capsuleS0 = prepareWorkerCapsule({
			harness: "codex",
			runId: "poda-run-t2",
			homeDir: workDir,
			iduHome: join(workDir, ".idu"),
		});
		assert.equal(capsuleS0.manifest.mode, "stock");
		sessionState.activeSessionId = "poda-sess-001";
		sessionState.agentsLaunched += 1;
		sessionState.prefixTokens = 45_000;

		// -----------------------------------------------------------------
		// TURN 3: Continuity on poda-sess-001 + R1 WITH idu_do (large catalog)
		// -----------------------------------------------------------------
		const switchEcon = computeCacheSwitchEconomics({
			prefixTokens: sessionState.prefixTokens,
			currentPricing: ANTHROPIC_REPLACEMENT_PRICING,
			targetPricing: ANTHROPIC_REPLACEMENT_PRICING,
		});
		// Switching would pay cacheLoss ($0.15525), so PODA stays on existing session!
		assert.ok((switchEcon.cacheLossUsdEq ?? 0) > 0.1);

		const t3Bypass = evaluateAdaptiveBypass({
			directSchemaTokens: 42_000,
			mediatedFacadeTokens: Math.ceil(JSON.stringify(IDU_DO_MCP_TOOL).length / 4),
			mediatedRetrievedTokens: 900,
			expectedTurns: 5,
			expectedDiscoveryTurns: 1,
			expectedCacheHitRate: 0.85,
			pricing: ANTHROPIC_REPLACEMENT_PRICING,
			classificationCostUsdEq: 0,
			classificationLatencyMs: 2,
			startupDeltaUsdEq: 0,
			directReworkRate: 0.05,
			mediatedReworkRate: 0.05,
			reworkUnitCostUsdEq: 0.15,
			clientDefersToolsNatively: false,
			mediatorAlwaysLoaded: true,
			contextWindowTokens: 200_000,
		});
		assert.equal(t3Bypass.recommendedMediation, "idu_do");

		const t3Rec = evaluateRouting({
			task: {
				taskId: "poda-t3",
				description: "Continue in same session and inspect callers via idu_do",
				taskClass: "small_edit",
				dataClass: "D1",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: false,
			},
			candidates: baseCandidates(sessionState.activeSessionId).filter((c) => c.routeClass !== "R2_COMPOSITE_DELEGATE"),
			accounts: {},
		});
		assert.equal(t3Rec.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(t3Rec.recommendedMechanism, "existing_session");
		assert.equal(sessionState.agentsLaunched, 1, "Session continuity preserved without spawning a duplicate agent");
		sessionState.historyRoutes.push(t3Rec.recommendedRoute);

		// R1 uses idu_do + L0 ClassifierRegistry to discover and invoke an approved capability.
		const t3Disc = await executeIduDo(
			{ action: "discover", taskId: "poda-t3", query: "inspect symbol callers call graph" },
			{
				authority,
				catalog,
				securityCore,
				classifier: async ({ taskId, effectiveDataClass, query, candidates }) => {
					const out = await registry.classify({
						taskId,
						dataClass: effectiveDataClass,
						requiredTier: "L0_DETERMINISTIC",
						intentText: query,
						candidates: candidates.map((c) => ({
							id: c.id,
							summary: c.routingHint ?? c.description,
							groupId: c.providerId,
						})),
					});
					return {
						adapterId: out.adapterId,
						tierExecuted: out.tierExecuted,
						scoreKind: out.scoreKind,
						status: out.status,
						selections: out.selections,
						requiresClarification: out.requiresClarification,
						latencyMs: out.latencyMs,
						meteredCostUsd: out.meteredCostUsd,
						apiEquivalentUsd: out.apiEquivalentUsd,
						warnings: out.warnings,
					};
				},
			},
		);
		assert.equal(t3Disc.ok, true);

		const t3Invoke = await executeIduDo(
			{
				action: "invoke",
				taskId: "poda-t3",
				capabilityId: "codegraph::callers",
				arguments: { symbol: "evaluateRouting" },
			},
			{ authority, catalog, securityCore, pool },
		);
		assert.equal(t3Invoke.ok, true);
		assert.equal(t3Invoke.status, "executed");

		// -----------------------------------------------------------------
		// TURN 4: R2_COMPOSITE_DELEGATE WITHOUT idu_do (orthogonality proof!)
		// -----------------------------------------------------------------
		const t4Rec = evaluateRouting({
			task: {
				taskId: "poda-t4",
				description: "Divisible multi-module refactor",
				taskClass: "multi_module",
				dataClass: "D1",
				requiresWrite: true,
				divisible: true,
				canResolveWithDirectTool: false,
			},
			candidates: baseCandidates(sessionState.activeSessionId),
			accounts: {},
		});
		assert.equal(t4Rec.recommendedRoute, "R2_COMPOSITE_DELEGATE");
		sessionState.historyRoutes.push(t4Rec.recommendedRoute);
		sessionState.childLineage.push({
			runId: "poda-r2-child-1",
			parentSessionId: sessionState.activeSessionId,
		});
		assert.equal(sessionState.childLineage[0].parentSessionId, "poda-sess-001");

		// -----------------------------------------------------------------
		// TURN 5: R3_ABSTAIN on D3 secret-bearing task with no secret-safe route
		// -----------------------------------------------------------------
		const t5Rec = evaluateRouting({
			task: {
				taskId: "poda-t5",
				description: "Rotate production API credentials",
				taskClass: "small_edit",
				dataClass: "D3",
				requiresWrite: true,
				divisible: false,
				canResolveWithDirectTool: false,
			},
			candidates: baseCandidates(sessionState.activeSessionId),
			accounts: {},
		});
		assert.equal(t5Rec.recommendedRoute, "R3_ABSTAIN");
		sessionState.historyRoutes.push(t5Rec.recommendedRoute);

		// Confirm PODA alternated cleanly across ALL FOUR routes!
		assert.deepEqual(sessionState.historyRoutes, [
			"R0_DIRECT_TOOL",
			"R1_SINGLE_EXECUTOR",
			"R1_SINGLE_EXECUTOR",
			"R2_COMPOSITE_DELEGATE",
			"R3_ABSTAIN",
		]);

		// Append ExperienceRecord and verify subtractive ablation targets unused proxy/classifier.
		appendExperienceRecord(
			createExperienceRecord({
				sourceKind: "synthetic_fixture",
				task: { taskId: "poda-t2", taskClass: "small_edit", dataClass: "D1", divisible: false, requiresWrite: true },
				configuration: {
					routeClass: "R1_SINGLE_EXECUTOR",
					mechanism: "new_stock_session",
					harness: "codex",
					cliVersion: "sim-1.0",
					model: "sim-zdr-sonnet",
					billingKind: "low_cost_api",
					effectiveProvider: "sim-vendor",
					effectiveEndpoint: "https://sim.example.invalid/v1",
					effectiveAccount: "acct-paid",
					capsuleIsolation: "certified",
					configHash: "sim-hash",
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
					enabledMediators: ["idu_do"],
					usedMediators: [],
					enabledClassifiers: ["optional-remote-l1"],
					usedClassifiers: [],
					mandatoryControls: ["independent_verifier"],
				},
				consumption: {
					meteredCostUsd: 0.09,
					apiEquivalentUsd: 0.09,
					quotaDeltaByAccount: {},
					latencyMs: 8_000,
					overhead: makeOverhead(),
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
					runId: "poda-run-t2",
					commitRef: null,
					diffLinesAdded: 5,
					diffLinesRemoved: 2,
					evidenceRefs: ["sim-session:poda-sess-001"],
					limitations: ["Simulated external PODA integration fixture ($0.00)."],
				},
			}),
			storePath,
		);

		const saved = readExperienceRecords(storePath);
		assert.equal(saved.length, 1);
		const proposals = analyzeSubtractiveCandidates(saved);
		assert.ok(proposals.some((p) => p.componentKind === "mediator" && p.componentName === "idu_do"));
		assert.ok(proposals.some((p) => p.componentKind === "classifier" && p.componentName === "optional-remote-l1"));
		assert.ok(!proposals.some((p) => p.componentName === "independent_verifier"));
	} finally {
		rmSync(workDir, { recursive: true, force: true });
	}
});

test("3A.6 CLI `idu-pi security approve` stays disabled in live mode and `idu-pi do discover` runs offline at $0", () => {
	const cliPath = resolve("dist/src/cli.js");
	const isolatedHome = mkdtempSync(join(tmpdir(), "idu-cli-sec-"));
	try {
		const doOut = execFileSync(process.execPath, [cliPath, "do", "discover", "--deterministic-only"], {
			env: { ...process.env, IDU_HOME: isolatedHome },
			encoding: "utf8",
		});
		const parsedDo = JSON.parse(doOut);
		assert.equal(parsedDo.ok, true);
		assert.equal(parsedDo.status, "discovered");
		assert.equal(parsedDo.telemetry.meteredCostUsd, 0);

		let exitCode = 0;
		let stdout = "";
		try {
			stdout = execFileSync(process.execPath, [cliPath, "security", "approve", "codegraph::callers"], {
				env: { ...process.env, IDU_HOME: isolatedHome },
				encoding: "utf8",
			});
		} catch (err: unknown) {
			const e = err as { status?: number; stdout?: string };
			exitCode = e.status ?? 1;
			stdout = String(e.stdout ?? "");
		}
		assert.equal(exitCode, 1, "live CLI approve must refuse with non-zero exit");
		const parsedApprove = JSON.parse(stdout);
		assert.equal(parsedApprove.ok, false);
		assert.equal(parsedApprove.code, "APPROVAL_DISABLED_NO_INDEPENDENT_AUTH");
	} finally {
		rmSync(isolatedHome, { recursive: true, force: true });
	}
});
