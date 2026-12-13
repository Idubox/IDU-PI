import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildPassiveCatalogSnapshot } from "../src/capability-catalog.js";
import { LazyCapabilityPool, type ProviderConnection } from "../src/capability-pool.js";
import {
	buildEmpiricalPerformance,
	ClassifierRegistry,
	type ClassifierAdapter,
} from "../src/classifier-registry.js";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import { createHmacApprovalAuthority, McpSecurityCore } from "../src/mcp-security-core.js";
import {
	readExperienceRecords,
	summarizeExperienceForQuality,
	type ProviderCachePricing,
	type RouteCandidate,
} from "../src/routing-advisor.js";
import {
	DryRunPlanningExecutorAdapter,
	SimulatedExecutorAdapter,
	SimulatedVerifierAdapter,
	SimulatedWorkerCapabilityBroker,
} from "../src/poda/adapters.js";
import { PodaController } from "../src/poda/controller.js";
import {
	getConversationLogPath,
	getExperimentalStorePath,
	getOperationalStatePath,
} from "../src/poda/stores.js";
import type { OptionalSemanticMemoryProvider } from "../src/poda/types.js";

const LOCAL_VERIFIED_TOOL = {
	name: "local-check",
	egress: "local_only" as const,
	training: "deny" as const,
	retention: "zero" as const,
	policyVerified: true,
	effectiveEndpoint: null,
};

const PRICING_REPLACEMENT: ProviderCachePricing = {
	provider: "sim-vendor",
	model: "sim-sonnet",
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

function makeCandidate(overrides: Partial<RouteCandidate> & Pick<RouteCandidate, "candidateId" | "routeClass" | "mechanism">): RouteCandidate {
	return {
		label: overrides.candidateId,
		harness: overrides.routeClass === "R0_DIRECT_TOOL" ? null : "codex",
		model: overrides.routeClass === "R0_DIRECT_TOOL" ? null : "sim-sonnet",
		billingKind: overrides.routeClass === "R0_DIRECT_TOOL" ? "none" : "low_cost_api",
		permissions: overrides.routeClass === "R0_DIRECT_TOOL" ? "read-only" : "workspace",
		capsuleIsolation: overrides.routeClass === "R0_DIRECT_TOOL" ? "not_applicable" : "certified",
		privacy: {
			egress: overrides.routeClass === "R0_DIRECT_TOOL" ? "local_only" : "remote_endpoint",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			effectiveProvider: overrides.routeClass === "R0_DIRECT_TOOL" ? "local-os" : "sim-vendor",
			effectiveAccount: overrides.routeClass === "R0_DIRECT_TOOL" ? null : "acct-paid",
			effectiveEndpoint:
				overrides.routeClass === "R0_DIRECT_TOOL" ? null : "https://sim.example.invalid/v1",
			noFallbackToUnapproved: true,
		},
		tools: overrides.routeClass === "R0_DIRECT_TOOL" ? [LOCAL_VERIFIED_TOOL] : [],
		activeControls: ["independent_verifier"],
		economics: {
			meteredCostUsd: overrides.routeClass === "R0_DIRECT_TOOL" ? 0 : 0.05,
			apiEquivalentUsd: overrides.routeClass === "R0_DIRECT_TOOL" ? 0 : 0.05,
			quotaDeltaByAccount: {},
			latencyMs: overrides.routeClass === "R0_DIRECT_TOOL" ? 20 : 3_000,
			overhead: makeOverhead(),
		},
		quality: {
			sampleSize: 15,
			verifiedPasses: 15,
			verifiedFailures: 0,
			reworkRate: 0,
			meanDefects: 0,
		},
		...overrides,
	};
}

test("P00 Conditions 1, 2, 10, 11: operates with ZERO external classifiers/proxies/idu_do/parent and alternates R0/R1/R2/R3", async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "poda-p00-zero-"));
	try {
		const codexSim = new SimulatedExecutorAdapter({
			harness: "codex",
			cliVersion: "0.20.0",
			handler: (plan) => ({
				summary: `Executed ${plan.routeClass} on ${plan.identity.harness}`,
				changedFiles: plan.routeClass === "R1_SINGLE_EXECUTOR" ? ["src/a.ts"] : ["src/b.ts", "src/c.ts"],
				observedCacheWarmth: "unknown",
				meteredCostUsd: 0.05,
				apiEquivalentUsd: 0.05,
			}),
		});
		const verifier = new SimulatedVerifierAdapter({ usesModelInference: false });

		const controller = new PodaController({
			conversationId: "conv-zero-opt",
			projectId: "proj-poda",
			workspacePath: "/ws/proj-poda",
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-poda",
				floorDataClass: "D1",
				maxAllowedIntent: "write",
				isWorker: false,
				autoEscalateDataFloorFromQuery: false,
			}),
			classifierRegistry: null, // ZERO classifiers!
			directResolvers: [
				{
					id: "git-branch",
					description: "Read local branch",
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_TOOL,
					matches: (q) => q.includes("branch"),
					execute: async () => ({ branch: "feat/issue-795-stock-capsule" }),
				},
			],
			executors: { codex: codexSim },
			verifier,
		});

		const r0Cand = makeCandidate({ candidateId: "r0", routeClass: "R0_DIRECT_TOOL", mechanism: "local_cli" });
		const r1Cand = makeCandidate({ candidateId: "r1", routeClass: "R1_SINGLE_EXECUTOR", mechanism: "new_stock_session" });
		const r2Cand = makeCandidate({
			candidateId: "r2",
			routeClass: "R2_COMPOSITE_DELEGATE",
			mechanism: "delegated_stock_and_verify",
			economics: { meteredCostUsd: 0.02, apiEquivalentUsd: 0.02, quotaDeltaByAccount: {}, latencyMs: 4_000, overhead: makeOverhead() },
		});

		// Turn 1: R0 without any agent, classifier, proxy, or idu_do.
		const t1 = await controller.handleTurn({
			prompt: "show current branch",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			candidates: [r0Cand, r1Cand],
			zeroOptionalComponents: true,
		});
		assert.equal(t1.route.recommendedRoute, "R0_DIRECT_TOOL");
		assert.equal(t1.mediation.mode, "none");
		assert.equal(t1.inferenceTelemetry.executorCalls, 0);
		assert.equal(t1.inferenceTelemetry.totalModelInferences, 0);
		assert.equal(codexSim.receivedPlans.length, 0);

		// Turn 2: R1 single stock executor.
		const t2 = await controller.handleTurn({
			prompt: "patch small parser bug",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [r0Cand, r1Cand],
			zeroOptionalComponents: true,
		});
		assert.equal(t2.route.recommendedRoute, "R1_SINGLE_EXECUTOR");
		assert.equal(t2.mediation.mode, "none");
		assert.equal(t2.verification.executed, true);
		assert.equal(t2.inferenceTelemetry.executorCalls, 1);

		// Turn 3: R2 composite delegate + independent verifier.
		const t3 = await controller.handleTurn({
			prompt: "refactor two modules independently",
			taskClass: "multi_module",
			requiresWrite: true,
			divisible: true,
			canResolveWithDirectTool: false,
			candidates: [r1Cand, r2Cand],
			zeroOptionalComponents: true,
		});
		assert.equal(t3.route.recommendedRoute, "R2_COMPOSITE_DELEGATE");
		assert.equal(t3.verification.verifiedPass, true);

		// Turn 4: R3 abstain on D3 secret task (no secret-safe executor).
		const t4 = await controller.handleTurn({
			prompt: "rotate production secrets",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D3",
			candidates: [r1Cand],
			zeroOptionalComponents: true,
		});
		assert.equal(t4.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(t4.inferenceTelemetry.executorCalls, 0);
		assert.match(t4.redactedPrompt, /REDACTED_D3_POLICY/);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("P00 Conditions 3, 5, 6, 10: restart persistence, full session identity, harness switch, absence catch-up brief, unknown cache warmth, and 3 distinct memory planes", async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "poda-p00-cont-"));
	try {
		let semanticSearches = 0;
		const optionalEngramProvider: OptionalSemanticMemoryProvider = {
			providerId: "optional:engram-controller-side",
			injectedIntoExecutors: false,
			async search() {
				semanticSearches += 1;
				return [{ id: "obs-1", summary: "Prior architecture note", dataClass: "D1" }];
			},
		};

		const makeExecutors = () => ({
			codex: new SimulatedExecutorAdapter({
				harness: "codex",
				cliVersion: "0.20.0",
				handler: (plan) => ({
					summary: `codex handled turn (${plan.resumed ? "resumed" : "new"})`,
					changedFiles: plan.resumed ? [] : ["src/initial.ts"],
					// Resumed session does NOT fabricate warm cache -> reports "unknown"!
					observedCacheWarmth: plan.resumed ? "unknown" : "observed_cold",
					observedPrefixTokens: 32_000,
					meteredCostUsd: 0.04,
					apiEquivalentUsd: 0.04,
				}),
			}),
			pi: new SimulatedExecutorAdapter({
				harness: "pi",
				cliVersion: "1.4.0",
				handler: () => ({
					summary: "pi refactored parser while codex session was inactive",
					changedFiles: ["src/parser.ts"],
					commitRef: "abc9876",
					observedCacheWarmth: "observed_cold",
					observedPrefixTokens: 12_000,
					meteredCostUsd: 0.03,
					apiEquivalentUsd: 0.03,
				}),
			}),
		});

		const execsRun1 = makeExecutors();
		const authority = createDefaultControlPlaneAuthority({
			projectId: "proj-cont",
			floorDataClass: "D1",
			maxAllowedIntent: "write",
			isWorker: false,
			autoEscalateDataFloorFromQuery: false,
		});

		const ctrl1 = new PodaController({
			conversationId: "conv-cont-1",
			projectId: "proj-cont",
			workspacePath: "/ws/proj-cont",
			stateRootDir: stateDir,
			dryRun: true,
			authority,
			executors: execsRun1,
			semanticMemory: optionalEngramProvider,
		});

		const codexCand = makeCandidate({
			candidateId: "r1-codex",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "codex",
			model: "sim-sonnet",
		});
		const piCand = makeCandidate({
			candidateId: "r1-pi",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "pi",
			model: "sim-haiku",
		});

		// Turn 1: Start Codex session S_codex.
		const t1 = await ctrl1.handleTurn({
			prompt: "implement initial module",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
		});
		const codexSessionId = ctrl1.getOperationalState().activeSessionId!;
		assert.ok(codexSessionId);
		assert.equal(semanticSearches, 1);
		// Optional controller-side Engram is NEVER injected into executor allowedMcps!
		assert.deepEqual(execsRun1.codex.receivedPlans[0].allowedMcps, []);

		// Turn 2: Switch harness to Pi (mutates src/parser.ts while Codex session is inactive!).
		const t2 = await ctrl1.handleTurn({
			prompt: "switch to pi for parser fix",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [piCand],
			pricingByCandidateId: { "r1-pi": PRICING_REPLACEMENT },
		});
		assert.equal(t2.route.switchedFromSessionId, codexSessionId);
		assert.ok(t2.route.cacheSwitchEconomics !== null);

		// RESTART CONTROLLER FROM DISK (simulating process exit + relaunch!).
		const execsRun2 = makeExecutors();
		const ctrl2 = new PodaController({
			conversationId: "conv-cont-1",
			projectId: "proj-cont",
			workspacePath: "/ws/proj-cont",
			stateRootDir: stateDir,
			dryRun: true,
			authority,
			executors: execsRun2,
		});

		// Turn 3: Return to Codex -> full identity matches S_codex -> resumes AND delivers absence catch-up!
		const t3 = await ctrl2.handleTurn({
			prompt: "continue work in codex session",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexCand],
		});
		assert.equal(t3.route.reusedSessionId, codexSessionId);
		assert.ok(t3.route.absenceCatchup !== null, "Must deliver workspace deltas made during absence");
		assert.ok(t3.route.absenceCatchup!.missedEvents.some((e) => e.changedFiles.includes("src/parser.ts")));
		assert.ok(execsRun2.codex.receivedPlans[0].absenceCatchup !== null);
		// Resuming NEVER assumes warm cache!
		assert.equal(ctrl2.getOperationalState().sessions[codexSessionId].cache.cacheWarmth, "unknown");

		// Turn 4: Same harness (codex) but DIFFERENT model -> full identity mismatch -> NEW session minted!
		const codexOtherModel = makeCandidate({
			candidateId: "r1-codex-v2",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			harness: "codex",
			model: "sim-opus",
		});
		const t4 = await ctrl2.handleTurn({
			prompt: "use different model on codex",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [codexOtherModel],
		});
		assert.equal(t4.route.reusedSessionId, null, "Different model must NOT silently reuse previous session");
		assert.notEqual(ctrl2.getOperationalState().activeSessionId, codexSessionId);

		// Confirm 3 distinct memory planes persisted independently on disk!
		assert.equal(existsSync(getConversationLogPath(stateDir, "conv-cont-1")), true);
		assert.equal(existsSync(getOperationalStatePath(stateDir, "conv-cont-1")), true);
		assert.equal(existsSync(getExperimentalStorePath(stateDir)), true);
		assert.equal(ctrl2.getConversationHistory().records.length, 4);
		assert.ok(t1.turnNumber === 1 && t4.turnNumber === 4);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("P00 Conditions 7 & 8: privacy/permission gates block BEFORE classifier/executor; 0 executors != 0 inferences when semantic classifier runs", async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "poda-p00-gates-"));
	try {
		let classifierCalls = 0;
		const spyL1Adapter: ClassifierAdapter = {
			descriptor: {
				adapterId: "sim:zdr-l1",
				label: "Simulated ZDR L1 Classifier",
				kind: "low_cost_api",
				supportedTiers: ["L1_FAST_DISAMBIGUATION"],
				billingKind: "low_cost_api",
				accountKey: null,
				privacy: {
					egress: "remote_endpoint",
					egressVerification: "declared_remote_contract",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					effectiveProvider: "sim-vendor",
					effectiveAccount: "acct-1",
					effectiveEndpoint: "https://sim-clf.example.invalid/v1",
					intermediaries: [],
					noFallbackToUnapproved: true,
				},
				costModel: {
					startupMs: 0,
					startupUsdEq: 0,
					perCallMeteredUsd: 0.0004,
					perCallApiEquivalentUsd: 0.0004,
					expectedLatencyMs: 50,
					quotaDelta: { window5hPp: null, windowWeeklyPp: null },
				},
				empiricalPerformance: buildEmpiricalPerformance(19, 20, 0.95),
				optional: true,
			},
			async isAvailable() {
				return { available: true };
			},
			async classify(input) {
				classifierCalls += 1;
				return {
					adapterId: "sim:zdr-l1",
					tierExecuted: "L1_FAST_DISAMBIGUATION",
					scoreKind: "calibrated_probability",
					status: "selected",
					selections: [{ id: input.candidates[0].id, score: 0.92, scoreKind: "calibrated_probability" }],
					topScore: 0.92,
					latencyMs: 10,
					meteredCostUsd: 0.0004,
					apiEquivalentUsd: 0.0004,
					requiresClarification: false,
					warnings: [],
				};
			},
		};

		const registry = new ClassifierRegistry();
		registry.register(spyL1Adapter);

		const catalog = buildPassiveCatalogSnapshot({
			providers: [],
			capabilities: [
				{
					kind: "local_cli",
					providerId: "alpha",
					name: "op_a",
					pinnedVersion: "1.0",
					description: "Generic handler alpha",
					inputSchema: { type: "object", properties: {} },
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_TOOL,
					declaredPermissions: { filesystem: "none", network: "none", subprocess: false },
				},
				{
					kind: "local_cli",
					providerId: "beta",
					name: "op_b",
					pinnedVersion: "1.0",
					description: "Generic handler beta",
					inputSchema: { type: "object", properties: {} },
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_TOOL,
					declaredPermissions: { filesystem: "none", network: "none", subprocess: false },
				},
			],
		});

		const codexSim = new SimulatedExecutorAdapter({
			harness: "codex",
			cliVersion: "0.20.0",
			handler: () => ({ summary: "should not run when gated" }),
		});

		const ctrl = new PodaController({
			conversationId: "conv-gates",
			projectId: "proj-gates",
			workspacePath: "/ws/proj-gates",
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-gates",
				floorDataClass: "D1",
				maxAllowedIntent: "read",
				isWorker: false,
				autoEscalateDataFloorFromQuery: false,
			}),
			catalog,
			classifierRegistry: registry,
			directResolvers: [
				{
					id: "direct-generic",
					description: "Direct local resolver",
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_TOOL,
					matches: () => true,
					execute: async () => ({ resolved: true }),
				},
			],
			executors: { codex: codexSim },
		});

		// 1. Caller attempts sensitivity downgrade D1 -> D0: MUST fail BEFORE calling classifier or executor!
		const blocked = await ctrl.handleTurn({
			prompt: "choose generic handler",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			requestedDataClass: "D0",
			classificationTier: "L1_FAST_DISAMBIGUATION",
			candidates: [makeCandidate({ candidateId: "r0", routeClass: "R0_DIRECT_TOOL", mechanism: "local_cli" })],
		});
		assert.equal(blocked.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(blocked.classification.status, "blocked");
		assert.equal(classifierCalls, 0, "Classifier MUST NOT be invoked when control-plane gate fails");
		assert.equal(codexSim.receivedPlans.length, 0);

		// 2. Valid R0 turn where L1 semantic classifier ran: executorCalls === 0, BUT totalModelInferences === 1!
		const r0WithClf = await ctrl.handleTurn({
			prompt: "choose generic handler",
			taskClass: "lookup",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: true,
			classificationTier: "L1_FAST_DISAMBIGUATION",
			candidates: [makeCandidate({ candidateId: "r0", routeClass: "R0_DIRECT_TOOL", mechanism: "local_cli" })],
		});
		assert.equal(r0WithClf.route.recommendedRoute, "R0_DIRECT_TOOL");
		assert.equal(r0WithClf.inferenceTelemetry.executorCalls, 0);
		assert.equal(r0WithClf.inferenceTelemetry.semanticClassifierCalls, 1);
		assert.equal(r0WithClf.inferenceTelemetry.totalModelInferences, 1, "Zero executors MUST NOT be misreported as zero model inferences");
		assert.equal(codexSim.canApproveSecurity, false);
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});

test("P00 Conditions 9 & 12: simulated worker capability broker allows authorized invoke while blocking recursive prepare_specialist; subtractive proposals are read-only; CLI dry-run works at $0", async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "poda-p00-broker-"));
	try {
		const catalog = buildPassiveCatalogSnapshot({
			providers: [
				{
					providerId: "codegraph",
					kind: "mcp_tool",
					transport: "stdio",
					command: "node",
					args: ["sim.js"],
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
					description: "List callers.",
					inputSchema: { type: "object", properties: { symbol: { type: "string" } }, required: ["symbol"] },
					intent: "read",
					idempotent: true,
					endpointPolicy: LOCAL_VERIFIED_TOOL,
					declaredPermissions: { filesystem: "read_workspace", network: "none", subprocess: false },
				},
			],
		});

		const auth = createHmacApprovalAuthority({
			sharedSecret: "broker-test-secret",
			storageProtectedOutOfBand: true,
		});
		const securityCore = new McpSecurityCore({ approvalAuthority: auth.authority });
		const cap = catalog.capabilities[0];
		securityCore.approveCapability({
			capability: cap,
			callerRole: "operator",
			proof: auth.sign({
				operatorId: "op-test",
				capabilityId: cap.id,
				definitionHashSha256: cap.definitionHashSha256,
				nonce: "b-1",
				issuedAt: "2026-12-13T00:00:00.000Z",
			}),
		});

		const pool = new LazyCapabilityPool({
			connector: async (): Promise<ProviderConnection> => ({
				providerId: "codegraph",
				connectedAt: 1,
				lastUsedAt: 1,
				async invoke(_name, args) {
					return { callers: ["PodaController"], symbol: args.symbol };
				},
				async close() {},
			}),
		});

		const broker = new SimulatedWorkerCapabilityBroker({
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-broker",
				floorDataClass: "D1",
				maxAllowedIntent: "read",
				autoEscalateDataFloorFromQuery: false,
			}),
			catalog,
			securityCore,
			pool,
		});

		// Worker CAN invoke authorized read-only capability through broker.
		const okCall = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "t-1",
			action: "invoke",
			capabilityId: "codegraph::callers",
			arguments: { symbol: "handleTurn" },
		});
		assert.equal(okCall.ok, true);
		assert.equal(okCall.status, "executed");

		// Worker CANNOT escalate to recursive delegation (`prepare_specialist`)!
		const blockedDelegate = await broker.requestCapability({
			workerRunId: "worker-run-1",
			taskId: "t-2",
			action: "prepare_specialist",
		});
		assert.equal(blockedDelegate.ok, false);
		assert.equal(blockedDelegate.status, "blocked_authority");

		// Condition 12: Dry-run planning adapter + read-only subtractive proposals.
		const ctrl = new PodaController({
			conversationId: "conv-dryrun-12",
			projectId: "proj-12",
			workspacePath: stateDir,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-12",
				floorDataClass: "D1",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { codex: new DryRunPlanningExecutorAdapter({ harness: "codex" }) },
		});
		const dryTurn = await ctrl.handleTurn({
			prompt: "plan stock edit",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [
				makeCandidate({
					candidateId: "r1-dry",
					routeClass: "R1_SINGLE_EXECUTOR",
					mechanism: "new_stock_session",
					optionalCapabilities: { mcps: ["unused-mcp"] },
				}),
			],
		});
		assert.equal(dryTurn.executionProvenance, "dry_run_plan");
		assert.equal(dryTurn.inferenceTelemetry.totalModelInferences, 0);

		const ablations = ctrl.proposeSubtractiveAblations();
		assert.equal(ablations.autoEditForbidden, true);
		assert.equal(ablations.learningStatus, "observational_proposal_only");
		assert.equal(ablations.realObservationCount, 0);
		assert.ok(ablations.syntheticFixtureCount >= 1);
		assert.equal(ablations.realPerformanceEstimatesUntouched, true);
		assert.ok(ablations.proposals.some((p) => p.componentKind === "mcp" && p.componentName === "unused-mcp"));

		// Check 4: simulated/dry-run experiences MUST NOT feed real quality/performance estimates!
		const expRecords = readExperienceRecords(getExperimentalStorePath(stateDir));
		assert.ok(expRecords.length >= 1);
		assert.ok(expRecords.every((r) => r.sourceKind === "synthetic_fixture"));
		assert.equal(summarizeExperienceForQuality(expRecords).sampleSize, 0);

		// Check 6: restart after an unknown-outcome operation MUST NOT auto-re-execute!
		const unkExec1 = new SimulatedExecutorAdapter({
			harness: "codex",
			cliVersion: "0.20.0",
			handler: () => ({
				ok: false,
				outcomeUnknown: true,
				summary: "Post-dispatch pipe disconnect; remote write outcome unknown.",
			}),
		});
		const unkCtrl1 = new PodaController({
			conversationId: "conv-unk-restart",
			projectId: "proj-unk",
			workspacePath: stateDir,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-unk",
				floorDataClass: "D1",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { codex: unkExec1 },
		});
		await unkCtrl1.handleTurn({
			prompt: "apply non-idempotent update",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [makeCandidate({ candidateId: "r1-unk", routeClass: "R1_SINGLE_EXECUTOR", mechanism: "new_stock_session" })],
		});
		assert.equal(unkCtrl1.getOperationalState().pendingUnknownOutcomes.length, 1);
		assert.equal(unkCtrl1.getOperationalState().pendingUnknownOutcomes[0].retrySafe, false);

		// Restart fresh controller from disk -> MUST surface pendingUnknownOutcomes and execute 0 calls!
		const unkExec2 = new SimulatedExecutorAdapter({
			harness: "codex",
			cliVersion: "0.20.0",
			handler: () => ({ summary: "MUST NEVER AUTO-RE-EXECUTE ON RESTART" }),
		});
		const unkCtrl2 = new PodaController({
			conversationId: "conv-unk-restart",
			projectId: "proj-unk",
			workspacePath: stateDir,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				projectId: "proj-unk",
				floorDataClass: "D1",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { codex: unkExec2 },
		});
		assert.equal(unkCtrl2.getOperationalState().pendingUnknownOutcomes.length, 1);
		assert.equal(unkExec2.receivedPlans.length, 0, "Restart must NEVER auto-re-execute unknown-outcome operations");

		// Verify CLI `idu-pi poda --turn ... --json` runs dry-run at $0 without touching global config.
		const cliPath = resolve("dist/src/cli.js");
		const out = execFileSync(
			process.execPath,
			[cliPath, "poda", "--conversation", "cli-smoke", "--state-dir", join(stateDir, "cli"), "--turn", "check git status", "--direct", "--json"],
			{ env: { ...process.env, IDU_HOME: join(stateDir, "home") }, encoding: "utf8" },
		);
		const parsed = JSON.parse(out);
		assert.equal(parsed.dryRun, true);
		assert.equal(parsed.route.recommendedRoute, "R0_DIRECT_TOOL");
		assert.equal(parsed.inferenceTelemetry.totalModelInferences, 0);
		assert.ok(readFileSync(getConversationLogPath(join(stateDir, "cli"), "cli-smoke"), "utf8").includes("cli-smoke"));
	} finally {
		rmSync(stateDir, { recursive: true, force: true });
	}
});
