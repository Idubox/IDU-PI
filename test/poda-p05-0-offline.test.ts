import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import {
	BackpackCompilerRegistry,
	DEFAULT_BACKPACK_COMPILER_REGISTRY,
} from "../src/poda/backpack-compiler.js";
import {
	evaluateBackpackSwitchDecision,
	HARNESS_RESUME_CAPABILITIES,
	planTaskBackpack,
} from "../src/poda/backpack-planner.js";
import { PodaController } from "../src/poda/controller.js";
import {
	discoverEcosystemCatalog,
	type EcosystemCapabilityEntry,
} from "../src/poda/ecosystem-catalog.js";
import {
	buildP05PiCommandCodeContinuityPilotSpec,
	buildP05TraditionalIduPiFairComparisonSpec,
} from "../src/poda/p05-continuity-pilot-prep.js";
import {
	PiExtensionCockpitAdapter,
	PodaCockpitIsolationError,
	PodaCockpitNativeInferenceBlockedError,
	type PiBeforeAgentStartEvent,
	type PiExtensionContext,
	type PiExtensionHostApi,
	type PiInputEvent,
	type PiInputEventResult,
} from "../src/poda/pi-cockpit-extension.js";
import {
	EXPLICIT_LIVE_AUTH_TOKEN,
	REAL_HARNESS_DRIVERS,
	RealStockExecutorAdapter,
} from "../src/poda/real-executor.js";
import {
	acquireSessionExecutionLock,
	getAuthorizedSessionStoreDir,
	SessionExecutionLockError,
} from "../src/poda/stores.js";
import type { PodaExecutorAdapter, PodaExecutorPlan, PodaExecutorResponse } from "../src/poda/types.js";
import {
	computeCacheSwitchEconomics,
	DEFAULT_ADVISOR_POLICY,
	type RouteCandidate,
} from "../src/routing-advisor.js";
import { cleanupWorkerCapsule, prepareWorkerCapsule } from "../src/worker-capsule.js";

function makeTempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function makeCandidate(
	overrides: Partial<RouteCandidate> & { candidateId: string; harness: string; model: string },
): RouteCandidate {
	return {
		candidateId: overrides.candidateId,
		routeClass: overrides.routeClass ?? "R1_SINGLE_EXECUTOR",
		mechanism: overrides.mechanism ?? "new_stock_session",
		label: overrides.label ?? `${overrides.harness}/${overrides.model}`,
		harness: overrides.harness,
		model: overrides.model,
		billingKind: overrides.billingKind ?? "free",
		permissions: overrides.permissions ?? "workspace",
		capsuleIsolation: overrides.capsuleIsolation ?? "certified",
		privacy: overrides.privacy ?? {
			egress: "remote_endpoint",
			training: "deny",
			retention: "zero",
			policyVerified: true,
			explicitRemoteAuthorization: true,
			effectiveProvider: overrides.harness,
			effectiveAccount: "acct-sim",
			effectiveEndpoint: `https://api.${overrides.harness}.example`,
			noFallbackToUnapproved: true,
		},
		tools: overrides.tools ?? [],
		activeControls: overrides.activeControls ?? ["independent_verifier"],
		economics: overrides.economics ?? {
			meteredCostUsd: 0,
			apiEquivalentUsd: 0.002,
			quotaDeltaByAccount: {},
			latencyMs: 250,
			overhead: {
				startupMs: 20,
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
		quality: overrides.quality ?? {
			sampleSize: 15,
			verifiedPasses: 15,
			verifiedFailures: 0,
			reworkRate: 0,
			meanDefects: 0,
			fromSyntheticFixtures: true,
		},
	};
}

class OfflineSimulatedExecutor implements PodaExecutorAdapter {
	public readonly adapterId: string;
	public readonly harness: string;
	public readonly cliVersion = "offline-sim-1.0";
	public readonly dryRunSafe = true;
	public readonly canApproveSecurity = false as const;
	public readonly seenPlans: PodaExecutorPlan[] = [];
	public nextOutcomeUnknown = false;
	public nextChangedFiles: string[] = [];

	constructor(harness: string) {
		this.harness = harness;
		this.adapterId = `sim:${harness}`;
	}

	public async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
		this.seenPlans.push(plan);
		const unknown = this.nextOutcomeUnknown;
		this.nextOutcomeUnknown = false;
		const changed = [...this.nextChangedFiles];
		this.nextChangedFiles = [];

		if (plan.authorizedSessionDir) {
			mkdirSync(plan.authorizedSessionDir, { recursive: true });
			writeFileSync(
				join(plan.authorizedSessionDir, `${plan.sessionId}.marker`),
				JSON.stringify({ sessionId: plan.sessionId, resumed: plan.resumed }),
				"utf8",
			);
		}

		const nativeId =
			plan.nativeSessionId ??
			(this.harness === "opencode"
				? `ses_${plan.sessionId.replace(/[^A-Za-z0-9]/g, "").slice(0, 12)}`
				: `native-${this.harness}-${plan.sessionId.slice(-8)}`);

		return {
			ok: !unknown,
			provenance: "simulated_adapter",
			outcomeUnknown: unknown,
			nativeSessionId: nativeId,
			summary: unknown
				? `Interrupted before terminal event on ${this.harness} (${plan.sessionId}).`
				: `Executed turn via ${this.harness} (resumed=${plan.resumed}, session=${plan.sessionId}).`,
			changedFiles: changed,
			commitRef: null,
			observedCacheWarmth: plan.resumed ? "observed_warm" : "observed_cold",
			observedCacheReuseRatio: plan.resumed ? 0.65 : 0.1,
			firstStepCacheReuseRatio: plan.resumed ? 0.72 : 0.0,
			cacheReuseDenominatorKind: this.harness === "pi" ? "pi_additive" : "opencode_additive",
			observedPrefixTokens: 12000,
			observedCacheReadTokens: plan.resumed ? 7800 : 1200,
			observedCacheWriteTokens: 400,
			observedInputTokens: 2000,
			observedOutputTokens: 500,
			observedReasoningTokens: null,
			observedGrossTokens: 10700,
			observedNewTokens: 2900,
			processTermination: unknown ? "nonzero_exit" : "completed",
			interruptionCause: unknown ? "simulated_crash_before_terminal_event" : null,
			meteredCostUsd: 0,
			additionalMonetarySpendUsd: 0,
			apiEquivalentUsd: 0.002,
			quotaDelta: null,
			latencyMs: 35,
		};
	}
}

test("P05.0 Scenarios 1-3: 3-turn compatible continuity, controller restart, and external workspace mutation catch-up", async () => {
	const root = makeTempDir("poda-p05-s123-");
	try {
		const workspace = join(root, "ws");
		const stateDir = join(root, "state");
		mkdirSync(workspace, { recursive: true });

		const simPi = new OfflineSimulatedExecutor("pi");
		const simOpenCode = new OfflineSimulatedExecutor("opencode");
		const candPi = makeCandidate({
			candidateId: "pi-sim",
			harness: "pi",
			model: "deepseek-v4.1-flash",
		});
		const candOther = makeCandidate({
			candidateId: "oc-sim",
			harness: "opencode",
			model: "deepseek-v4.1-flash-free",
		});

		const baseCfg = {
			conversationId: "p05-conv-1",
			projectId: "proj-p05",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				floorDataClass: "D0",
				maxAllowedIntent: "write",
			}),
			executors: { pi: simPi, opencode: simOpenCode },
		};

		const ctrl1 = new PodaController(baseCfg);
		const t1 = await ctrl1.handleTurn({
			taskId: "t1",
			prompt: "Inspect src/index.ts cleanly",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		assert.equal(t1.route.sessionContinuityOutcome, "new_session_no_prior");
		const sessId1 = simPi.seenPlans[0].sessionId;
		assert.ok(simPi.seenPlans[0].authorizedSessionDir);
		assert.equal(existsSync(join(simPi.seenPlans[0].authorizedSessionDir!, `${sessId1}.marker`)), true);

		// Turn 2: compatible reuse on same session
		const t2 = await ctrl1.handleTurn({
			taskId: "t2",
			prompt: "Apply safe fix to src/index.ts",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		assert.equal(t2.route.sessionContinuityOutcome, "compatible_reuse");
		assert.equal(t2.route.reusedSessionId, sessId1);
		assert.equal(t2.inferenceTelemetry.tokenUsage?.firstStepCacheReuseRatio, 0.72);
		assert.equal(t2.inferenceTelemetry.tokenUsage?.cacheReuseRatio, 0.65);

		// Simulate controller restart from persisted OperationalState
		const ctrlRestarted = new PodaController(baseCfg);
		const t3 = await ctrlRestarted.handleTurn({
			taskId: "t3",
			prompt: "Add regression check for src/index.ts",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		assert.equal(t3.route.sessionContinuityOutcome, "compatible_reuse");
		assert.equal(t3.route.reusedSessionId, sessId1);

		// External mutation happens via another executor between turns of piSessionId
		simOpenCode.nextChangedFiles = ["src/other.ts"];
		const ctrlMulti = new PodaController({
			...baseCfg,
			conversationId: "p05-conv-mut",
		});
		const s1 = await ctrlMulti.handleTurn({
			taskId: "m1",
			prompt: "Turn 1 on Pi",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		const piSessionId = ctrlMulti.getOperationalState().activeSessionId!;
		await ctrlMulti.handleTurn({
			taskId: "m2",
			prompt: "External mutation on OpenCode",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candOther],
		});
		ctrlMulti.getOperationalState().activeSessionId = piSessionId;
		const piRec = ctrlMulti.getOperationalState().sessions[piSessionId];
		assert.equal(piRec.lastActiveTurn, 1);
		assert.equal(ctrlMulti.getOperationalState().workspaceDeltas.length, 1);
		const resumedPi = await ctrlMulti.handleTurn({
			taskId: "m3",
			prompt: "Continue original Pi task after external file change",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		assert.equal(s1.route.reusedSessionId, null);
		assert.equal(resumedPi.route.reusedSessionId, piSessionId);
		assert.ok(resumedPi.route.absenceCatchup);
		assert.equal(resumedPi.route.absenceCatchup!.missedEvents.length, 1);
		assert.deepEqual(resumedPi.route.absenceCatchup!.missedEvents[0].changedFiles, ["src/other.ts"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.0 Scenarios 4-5: authorized hot backpack switch, harness matrix limits, and revocation/sensitivity blocks", async () => {
	const root = makeTempDir("poda-p05-s45-");
	try {
		const workspace = join(root, "ws");
		const stateDir = join(root, "state");
		const homeDir = join(root, "home");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(homeDir, { recursive: true });
		const eco = discoverEcosystemCatalog({
			projectId: "proj-switch",
			workspacePath: workspace,
			homeDir,
		});
		const byId = new Map<string, EcosystemCapabilityEntry>(
			eco.entries.map((e: EcosystemCapabilityEntry) => [e.id, e]),
		);

		assert.equal(HARNESS_RESUME_CAPABILITIES.pi.supportsResumeWithHotMcpMutation, true);
		assert.equal(HARNESS_RESUME_CAPABILITIES.codex.supportsResumeWithHotMcpMutation, false);
		assert.equal(HARNESS_RESUME_CAPABILITIES.opencode.supportsResumeWithHotSkillMutation, true);
		assert.equal(HARNESS_RESUME_CAPABILITIES.claude.supportsResumeWithHotSkillMutation, false);

		const simPi = new OfflineSimulatedExecutor("pi");
		const candPi = makeCandidate({ candidateId: "pi-s", harness: "pi", model: "deepseek-v4.1-flash" });

		const ctrl = new PodaController({
			conversationId: "p05-switch",
			projectId: "proj-switch",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: true },
			}),
			ecosystemCatalog: eco,
			executors: { pi: simPi },
		});

		const turn1 = await ctrl.handleTurn({
			taskId: "sw1",
			prompt: "Edit src/a.ts",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		const sess1 = ctrl.getOperationalState().activeSessionId!;

		const turn2 = await ctrl.handleTurn({
			taskId: "sw2",
			prompt: "Analyze dependencies using codegraph call graph and update src/a.ts",
			taskClass: "architecture",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			allowHotBackpackSwitch: true,
			candidates: [candPi],
		});
		assert.equal(turn2.route.sessionContinuityOutcome, "authorized_hot_backpack_switch");
		assert.equal(turn2.route.backpackSwitchDecision?.action, "authorized_hot_backpack_switch");
		assert.equal(turn2.route.reusedSessionId, sess1);
		assert.notEqual(turn1.plannedBackpack?.backpackFingerprint, turn2.plannedBackpack?.backpackFingerprint);

		// Codex fails closed to mandatory_fresh_session even with allowHotBackpackSwitch: true
		const codexSwitchEval = evaluateBackpackSwitchDecision({
			existing: {
				sessionId: "codex-old",
				nativeSessionId: "019d8000-0000-7000-8000-000000000001",
				projectId: "proj-switch",
				harness: "codex",
				model: "gpt-5.3-codex",
				effort: "medium",
				effectiveDataClass: "D0",
				grantedIntent: "read",
				activeCapabilityIds: ["methodology:direct-minimal"],
				backpackFingerprint: "fp-old",
			},
			targetHarness: "codex",
			targetProjectId: "proj-switch",
			targetModel: "gpt-5.3-codex",
			targetEffort: "medium",
			targetDataClass: "D0",
			targetIntent: "read",
			allowHotBackpackSwitch: true,
			catalogById: byId,
			plannedBackpack: await planTaskBackpack({
				taskId: "codex-check",
				projectId: "proj-switch",
				prompt: "Inspect codegraph call graph dependencies",
				taskClass: "architecture",
				effectiveDataClass: "D0",
				effectiveIntent: "read",
				targetHarness: "codex",
				catalog: eco,
			}),
		});
		assert.equal(codexSwitchEval.action, "mandatory_fresh_session");
		assert.equal(codexSwitchEval.hotSwitchSupportedByHarness, false);

		// Capability/permission revocation check: write -> read refuses reusing prior write session!
		const authWrite = createDefaultControlPlaneAuthority({ floorDataClass: "D1", maxAllowedIntent: "write" });
		const ctrlRevoke = new PodaController({
			conversationId: "p05-revoke",
			projectId: "proj-switch",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: authWrite,
			ecosystemCatalog: eco,
			executors: { pi: simPi },
		});
		await ctrlRevoke.handleTurn({
			taskId: "rev1",
			prompt: "Edit private D1 token logic cleanly",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			allowHotBackpackSwitch: true,
			candidates: [candPi],
		});
		const sessBeforeRevoke = ctrlRevoke.getOperationalState().activeSessionId!;

		const ctrlReadOnly = new PodaController({
			conversationId: "p05-revoke",
			projectId: "proj-switch",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({ floorDataClass: "D0", maxAllowedIntent: "read" }),
			ecosystemCatalog: eco,
			executors: { pi: simPi },
		});
		const revTurn2 = await ctrlReadOnly.handleTurn({
			taskId: "rev2",
			prompt: "Just read public README",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			allowHotBackpackSwitch: true,
			candidates: [candPi],
		});
		assert.equal(revTurn2.route.sessionContinuityOutcome, "forced_fresh_session_forbidden_prior");
		assert.notEqual(ctrlReadOnly.getOperationalState().activeSessionId, sessBeforeRevoke);

		const downgradeCheck = evaluateBackpackSwitchDecision({
			existing: {
				sessionId: "priv-d2",
				nativeSessionId: "ses_priv",
				projectId: "proj-switch",
				harness: "opencode",
				model: "m1",
				effort: null,
				effectiveDataClass: "D2",
				grantedIntent: "read",
				activeCapabilityIds: [],
				backpackFingerprint: "fp1",
			},
			targetHarness: "codex",
			targetProjectId: "proj-switch",
			targetModel: "m2",
			targetDataClass: "D0",
			targetIntent: "read",
			allowHotBackpackSwitch: true,
		});
		assert.equal(downgradeCheck.action, "abstain_security_or_incompatibility");
		assert.equal(downgradeCheck.sensitiveDowngradeBlocked, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.0 Scenario 6: Executor switch with verified CrossExecutorHandoffArtifact, semantic coverage gate & privacy blocking", async () => {
	const root = makeTempDir("poda-p05-handoff-");
	try {
		const workspace = join(root, "ws");
		const stateDir = join(root, "state");
		mkdirSync(workspace, { recursive: true });

		const simOpenCode = new OfflineSimulatedExecutor("opencode");
		const simCodex = new OfflineSimulatedExecutor("codex");
		const recordedNotes: string[] = [];

		const candOc = makeCandidate({
			candidateId: "oc-cand",
			harness: "opencode",
			model: "deepseek-v4.1-flash",
		});
		const candCodexRestricted = makeCandidate({
			candidateId: "codex-d2",
			harness: "codex",
			model: "gpt-5.3-codex",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				explicitRemoteAuthorization: true,
				effectiveProvider: "openai",
				effectiveAccount: "plus",
				effectiveEndpoint: "https://api.openai.com/v1",
				noFallbackToUnapproved: true,
			},
		});
		const candCodexD0Only = makeCandidate({
			candidateId: "codex-d0-only",
			harness: "codex",
			model: "gpt-free",
			capsuleIsolation: "stock_with_residuals",
			privacy: {
				egress: "remote_endpoint",
				training: "allow",
				retention: "unknown",
				policyVerified: false,
				explicitRemoteAuthorization: false,
				effectiveProvider: "free",
				effectiveAccount: "free",
				effectiveEndpoint: "https://free.example",
				noFallbackToUnapproved: true,
			},
		});

		const ctrl = new PodaController({
			conversationId: "p05-handoff",
			projectId: "proj-h",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				floorDataClass: "D1",
				maxAllowedIntent: "write",
				policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: true },
			}),
			executors: { opencode: simOpenCode, codex: simCodex },
			semanticMemory: {
				providerId: "engram-ro-sim",
				injectedIntoExecutors: false,
				async search() {
					return [{ id: "obs-42", summary: "Use deterministic checksums for store recovery.", dataClass: "D0" }];
				},
				async recordNote(p) {
					recordedNotes.push(p.summary);
				},
			},
		});

		simOpenCode.nextChangedFiles = ["src/auth.ts"];
		await ctrl.handleTurn({
			taskId: "h1",
			prompt: "Implement user@private.com validator in C:\\Users\\secret\\auth.ts",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			acceptedDecisions: ["Keep pure TS validator cleanly decoupled"],
			taskRestrictions: ["Never log email addresses in telemetry"],
			candidates: [candOc],
		});

		assert.equal(recordedNotes.length, 1);

		const abortedHandoffTurn = await ctrl.handleTurn({
			taskId: "h2-truncated",
			prompt: "Verify auth refactor via Codex",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			handoffPolicy: {
				maxChars: 80,
				requiredCategories: ["original_requirements", "restrictions_and_policies", "changes_made"],
			},
			candidates: [candCodexRestricted],
		});
		assert.equal(abortedHandoffTurn.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(abortedHandoffTurn.route.crossExecutorHandoff?.coverage.complete, false);
		assert.equal(simCodex.seenPlans.length, 0);

		const blockedPrivacyTurn = await ctrl.handleTurn({
			taskId: "h2-priv-block",
			prompt: "Verify auth refactor on D0-only Codex",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candCodexD0Only],
		});
		assert.equal(blockedPrivacyTurn.route.recommendedRoute, "R3_ABSTAIN");
		assert.equal(simCodex.seenPlans.length, 0);

		const validSwitchTurn = await ctrl.handleTurn({
			taskId: "h2-valid",
			prompt: "Review validator changes",
			taskClass: "small_edit",
			requiresWrite: false,
			divisible: false,
			canResolveWithDirectTool: false,
			acceptedDecisions: ["Keep pure TS validator cleanly decoupled"],
			taskRestrictions: ["Never log emails in telemetry"],
			relevantFacts: ["src/auth.ts updated in Turn 1"],
			pendingTasks: ["Run unit tests"],
			candidates: [candCodexRestricted],
		});
		assert.equal(validSwitchTurn.route.sessionContinuityOutcome, "executor_switch");
		assert.equal(validSwitchTurn.route.backpackSwitchDecision?.action, "executor_switch");
		const handoff = validSwitchTurn.route.crossExecutorHandoff!;
		assert.equal(handoff.transferAuthorized, true);
		assert.equal(handoff.coverage.complete, true);
		assert.equal(handoff.engramPolicy.onDemandReadOnlyForWorkers, true);
		assert.equal(handoff.engramPolicy.controllerOwnsWrites, true);
		assert.equal(handoff.compactPromptBlock.includes("user@private.com"), false);
		assert.equal(handoff.compactPromptBlock.includes("C:\\Users\\secret"), false);
		assert.ok(simCodex.seenPlans[0].prompt.includes("[PODA CROSS-SESSION HANDOFF]"));
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.0 Scenario 7: interrupted unknown_outcome recovery, concurrent session lock, and retention cleanup", async () => {
	const root = makeTempDir("poda-p05-lock-");
	try {
		const workspace = join(root, "ws");
		const stateDir = join(root, "state");
		mkdirSync(workspace, { recursive: true });
		const simPi = new OfflineSimulatedExecutor("pi");
		const candPi = makeCandidate({ candidateId: "pi-sim", harness: "pi", model: "deepseek-v4.1-flash" });

		const lock1 = acquireSessionExecutionLock(stateDir, "sess-concurrent", {
			ownerPid: process.pid,
			isPidAliveFn: () => true,
		});
		assert.equal(lock1.status.acquired, true);
		assert.throws(
			() =>
				acquireSessionExecutionLock(stateDir, "sess-concurrent", {
					ownerPid: process.pid + 1,
					isPidAliveFn: () => true,
				}),
			(err: unknown) => err instanceof SessionExecutionLockError && err.status.blockedByActivePid === process.pid,
		);
		lock1.release();

		const deadLock = acquireSessionExecutionLock(stateDir, "sess-dead", {
			ownerPid: 999999,
			isPidAliveFn: () => false,
		});
		const reclaimed = acquireSessionExecutionLock(stateDir, "sess-dead", {
			ownerPid: process.pid,
			isPidAliveFn: () => false,
		});
		assert.equal(reclaimed.status.acquired, true);
		deadLock.release();
		reclaimed.release();

		const ctrl1 = new PodaController({
			conversationId: "p05-unk",
			projectId: "proj-u",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				floorDataClass: "D0",
				maxAllowedIntent: "write",
			}),
			executors: { pi: simPi },
		});
		simPi.nextOutcomeUnknown = true;
		await ctrl1.handleTurn({
			taskId: "unk-task-1",
			prompt: "Mutate config cleanly",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [candPi],
		});
		assert.equal(ctrl1.getOperationalState().pendingUnknownOutcomes.length, 1);

		const ctrl2 = new PodaController({
			conversationId: "p05-unk",
			projectId: "proj-u",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({
				floorDataClass: "D0",
				maxAllowedIntent: "write",
			}),
			executors: { pi: simPi },
		});
		assert.equal(ctrl2.getOperationalState().pendingUnknownOutcomes.length, 1);
		assert.equal(simPi.seenPlans.length, 1);
		assert.equal(ctrl2.resolvePendingUnknownOutcome("unk-task-1"), true);
		assert.equal(ctrl2.getOperationalState().pendingUnknownOutcomes.length, 0);

		const oldSessId = "poda-sess-old";
		const oldDir = getAuthorizedSessionStoreDir(stateDir, "pi", oldSessId);
		mkdirSync(oldDir, { recursive: true });
		writeFileSync(join(oldDir, "sess.jsonl"), "{}\n", "utf8");
		ctrl2.getOperationalState().sessions[oldSessId] = {
			...ctrl2.getOperationalState().sessions[ctrl2.getOperationalState().activeSessionId!],
			sessionId: oldSessId,
			authorizedSessionDir: oldDir,
			lastActiveAt: "2020-01-01T00:00:00.000Z",
		};
		const pruneReport = ctrl2.pruneSessions(
			{
				maxSessionsPerConversation: 2,
				maxIdleAgeMs: 60_000,
				preserveActiveSession: true,
				deleteAuthorizedSessionDirsOnPrune: true,
			},
			Date.parse("2026-12-14T12:00:00.000Z"),
		);
		assert.deepEqual(pruneReport.prunedSessionIds, [oldSessId]);
		assert.equal(existsSync(oldDir), false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.0 Scenario 8: PI_BACKPACK_COMPILER, separated PI_CODING_AGENT_SESSION_DIR, and cockpit dir guard", async () => {
	const root = makeTempDir("poda-p05-picapsule-");
	try {
		const workspace = join(root, "ws");
		const homeDir = join(root, "home");
		const iduHome = join(root, "idu");
		const sessionStoreDir = join(root, "state", "sessions", "pi", "poda-sess-pi1");
		const cockpitDir = join(root, "cockpit-pi-agent");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(homeDir, { recursive: true });
		mkdirSync(cockpitDir, { recursive: true });

		assert.equal(DEFAULT_BACKPACK_COMPILER_REGISTRY.get("pi")?.implemented, true);
		const eco = discoverEcosystemCatalog({
			projectId: "proj-switch",
			workspacePath: workspace,
			homeDir,
		});
		const plan = await planTaskBackpack({
			taskId: "pi-compile-1",
			projectId: "proj-pi",
			prompt: "Inspect codegraph call dependencies cleanly",
			taskClass: "architecture",
			effectiveDataClass: "D0",
			effectiveIntent: "read",
			targetHarness: "pi",
			catalog: eco,
		});

		const reg = new BackpackCompilerRegistry();
		const compiled = reg.compile({
			harness: "pi",
			runId: "pi-run-1",
			sessionId: "poda-sess-pi1",
			plan,
			catalog: eco,
			homeDir,
			iduHome,
			isolatePiAgentDir: true,
			piSessionDir: sessionStoreDir,
			cockpitPiAgentDir: cockpitDir,
		});
		assert.equal(compiled.compilerId, "poda-backpack-compiler:pi:v1");
		assert.equal(compiled.capsule.authorizedSessionDir, sessionStoreDir);
		assert.notEqual(compiled.capsule.envOverrides.PI_CODING_AGENT_DIR, sessionStoreDir);
		assert.equal(existsSync(sessionStoreDir), true);

		assert.equal(cleanupWorkerCapsule(compiled.capsule.capsuleDir, iduHome), true);
		assert.equal(existsSync(compiled.capsule.capsuleDir!), false);
		assert.equal(existsSync(sessionStoreDir), true);

		assert.throws(
			() =>
				prepareWorkerCapsule({
					harness: "pi",
					runId: "pi-collide",
					iduHome,
					homeDir,
					isolatePiAgentDir: true,
					piSessionDir: sessionStoreDir,
					cockpitPiAgentDir: join(iduHome, "runtime", "capsules", "pi-collide", "pi-agent-dir"),
				}),
			/Pi capsule isolation violation/,
		);

		const baseAttestation = {
			harness: "pi",
			provider: "commandcode",
			model: "deepseek-v4.1-flash",
			endpoint: "https://api.commandcode.example",
			account: "acct",
			billingKind: "subscription" as const,
			tariffVerifiedAt: "2026-12-14T10:00:00.000Z",
			attestationSource: "operator_verified_preflight" as const,
			preflightEvidenceRef: "preflight-offline-test",
			noFallbackToUnapproved: true as const,
			disallowPaidFallback: true as const,
			internalDataTiersNotContractualProof: true as const,
		};

		const driverArgsWithSess = REAL_HARNESS_DRIVERS.pi.transformBuiltArgs!(
			["--mode", "json", "--session-id", "poda-sess-pi1", "-p", "hello"],
			{
				harness: "pi",
				cliVersion: "1.10.0",
				workspacePath: workspace,
				dataClass: "D0",
				modelAttestation: baseAttestation,
				preventiveLimits: {
					allowLiveExecution: false,
					liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
					allowedDataClasses: ["D0"],
					maxProcessesTotal: 1,
					maxCumulativeTokensTotal: 1000,
					maxCumulativeStreamStepEvents: 5,
					maxCumulativeWallClockMs: 5000,
					reactiveMaxMeteredUsd: 0,
					providerBillingCapGuaranteed: false,
					requirePureStockS0: true,
					unknownQuotaException: null,
				},
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 5,
					maxTotalTokensPerTurn: 1000,
					maxWallClockMs: 5000,
					maxObservedMeteredUsd: 0,
				},
				quotaKnown: false,
				isolatePiAgentDir: true,
			},
			compiled.capsule,
		);
		assert.equal(driverArgsWithSess.includes("--no-session"), false);
		assert.equal(driverArgsWithSess.includes("--session-dir"), true);
		assert.equal(driverArgsWithSess.includes("--session-id"), true);

		const liveAdapter = new RealStockExecutorAdapter({
			harness: "pi",
			cliVersion: "1.10.0",
			workspacePath: workspace,
			dataClass: "D0",
			sessionLockStateRootDir: join(root, "state"),
			modelAttestation: baseAttestation,
			preventiveLimits: {
				allowLiveExecution: false,
				liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
				allowedDataClasses: ["D0"],
				maxProcessesTotal: 1,
				maxCumulativeTokensTotal: 1000,
				maxCumulativeStreamStepEvents: 5,
				maxCumulativeWallClockMs: 5000,
				reactiveMaxMeteredUsd: 0,
				providerBillingCapGuaranteed: false,
				requirePureStockS0: true,
				unknownQuotaException: null,
			},
			reactiveLimits: {
				maxStreamStepEventsPerTurn: 5,
				maxTotalTokensPerTurn: 1000,
				maxWallClockMs: 5000,
				maxObservedMeteredUsd: 0,
			},
			quotaKnown: false,
		});
		assert.equal(liveAdapter.dryRunSafe, false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("P05.0 Scenario 9: PiExtensionCockpitAdapter intercepts input cleanly, blocks native LLM, and handles cancellation/unavailability", async () => {
	const root = makeTempDir("poda-p05-cockpit-");
	try {
		const workspace = join(root, "ws");
		const stateDir = join(root, "state");
		const cockpitDir = join(root, "pi-cockpit-isolated");
		const homeDir = join(root, "home");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(cockpitDir, { recursive: true });
		mkdirSync(homeDir, { recursive: true });

		assert.throws(
			() =>
				new PiExtensionCockpitAdapter({
					cockpitPiAgentDir: join(homeDir, ".pi", "agent"),
					homeDir,
					controller: null,
					buildTurnInput: () => ({
						taskClass: "small_edit",
						requiresWrite: false,
						divisible: false,
						canResolveWithDirectTool: false,
						candidates: [],
					}),
				}),
			PodaCockpitIsolationError,
		);

		const makeHarness = () => {
			let onInput:
				| ((e: PiInputEvent, c: PiExtensionContext) => Promise<PiInputEventResult> | PiInputEventResult)
				| null = null;
			let onBeforeAgent: ((e: PiBeforeAgentStartEvent, c: PiExtensionContext) => unknown) | null = null;
			const statuses: Array<{ k: string; v: string | undefined }> = [];
			const widgets: Array<{ k: string; v: string[] | undefined }> = [];
			const notifications: string[] = [];
			let abortedCount = 0;

			const piApi: PiExtensionHostApi = {
				on(event: string, handler: (...args: any[]) => any) {
					if (event === "input") onInput = handler;
					if (event === "before_agent_start") onBeforeAgent = handler;
				},
			};
			const ctx: PiExtensionContext = {
				cwd: workspace,
				hasUI: true,
				ui: {
					setStatus(k, v) {
						statuses.push({ k, v });
					},
					setWidget(k, v) {
						widgets.push({ k, v });
					},
					notify(msg) {
						notifications.push(msg);
					},
				},
				abort() {
					abortedCount += 1;
				},
			};
			return {
				piApi,
				ctx,
				fireInput: (text: string) => onInput!({ type: "input", text, source: "interactive" }, ctx),
				fireBeforeAgent: (prompt: string) =>
					onBeforeAgent!({ type: "before_agent_start", systemPrompt: "", prompt }, ctx),
				getAbortedCount: () => abortedCount,
				statuses,
				widgets,
				notifications,
			};
		};

		const hOffline = makeHarness();
		const offlineCockpit = new PiExtensionCockpitAdapter({
			cockpitPiAgentDir: cockpitDir,
			homeDir,
			controller: null,
			buildTurnInput: () => ({
				taskClass: "small_edit",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: [],
			}),
		});
		offlineCockpit.attach(hOffline.piApi);
		const offlineRes = await hOffline.fireInput("Do something without PODA");
		assert.equal(offlineRes.action, "handled");
		assert.equal(offlineCockpit.getStatusSnapshot().podaAvailable, false);
		assert.throws(
			() => hOffline.fireBeforeAgent("Sneak into Pi native LLM"),
			PodaCockpitNativeInferenceBlockedError,
		);
		assert.equal(hOffline.getAbortedCount(), 1);

		const simPi = new OfflineSimulatedExecutor("pi");
		const simOc = new OfflineSimulatedExecutor("opencode");
		const candPi = makeCandidate({ candidateId: "pi-cand", harness: "pi", model: "deepseek-v4.1-flash" });
		const candOc = makeCandidate({ candidateId: "oc-cand", harness: "opencode", model: "qwen-coder" });
		const ctrl = new PodaController({
			conversationId: "p05-cockpit-conv",
			projectId: "proj-cockpit",
			workspacePath: workspace,
			stateRootDir: stateDir,
			dryRun: true,
			authority: createDefaultControlPlaneAuthority({ floorDataClass: "D0" }),
			executors: { pi: simPi, opencode: simOc },
		});
		const candidatesById = new Map<string, RouteCandidate>([
			[candPi.candidateId, candPi],
			[candOc.candidateId, candOc],
		]);

		const hOnline = makeHarness();
		const onlineCockpit = new PiExtensionCockpitAdapter({
			cockpitPiAgentDir: cockpitDir,
			homeDir,
			controller: ctrl,
			candidatesById,
			buildTurnInput: (_prompt, turnNumber) => ({
				taskId: `cockpit-t${turnNumber}`,
				taskClass: "small_edit",
				requiresWrite: false,
				divisible: false,
				canResolveWithDirectTool: false,
				candidates: turnNumber === 1 ? [candPi] : [candOc],
			}),
		});
		onlineCockpit.attach(hOnline.piApi);

		const r1 = await hOnline.fireInput("First prompt via Pi executor");
		assert.equal(r1.action, "handled");
		assert.equal(onlineCockpit.getStatusSnapshot().activeHarness, "pi");

		const r2 = await hOnline.fireInput("Second prompt switched seamlessly to OpenCode");
		assert.equal(r2.action, "handled");
		assert.equal(onlineCockpit.getStatusSnapshot().activeHarness, "opencode");
		assert.equal(onlineCockpit.getStatusSnapshot().continuityOutcome, "executor_switch");
		assert.equal(ctrl.getConversationHistory().records.length, 2);

		onlineCockpit.requestCancel("User pressed Ctrl+C");
		const r3 = await hOnline.fireInput("Should stay blocked while cancelled");
		assert.equal(r3.action, "handled");
		assert.equal(ctrl.getConversationHistory().records.length, 2);
		assert.equal(onlineCockpit.getStatusSnapshot().cancelled, true);

		const econUnknown = computeCacheSwitchEconomics({
			prefixTokens: null,
			currentPricing: {
				provider: "p",
				model: "m1",
				inputUsdPerMTok: 0.5,
				cacheReadUsdPerMTok: 0.1,
				cacheWriteUsdPerMTok: null,
				cacheWriteMode: "unknown",
				effortChangeInvalidatesCache: "unknown",
				pricingVerifiedAt: null,
			},
			targetPricing: {
				provider: "p",
				model: "m2",
				inputUsdPerMTok: 0.5,
				cacheReadUsdPerMTok: 0.1,
				cacheWriteUsdPerMTok: null,
				cacheWriteMode: "unknown",
				effortChangeInvalidatesCache: "unknown",
				pricingVerifiedAt: null,
			},
		});
		assert.equal(econUnknown.cacheLossUsdEq, null);

		const pilotPrep = buildP05PiCommandCodeContinuityPilotSpec();
		assert.equal(pilotPrep.dryRunOnly, true);
		assert.equal(pilotPrep.authorizedLiveSpendUsd, 0);
		assert.equal(pilotPrep.executedInferences, 0);

		const compPrep = buildP05TraditionalIduPiFairComparisonSpec();
		assert.equal(compPrep.dryRunOnly, true);
		assert.equal(compPrep.authorizedLiveSpendUsd, 0);
		assert.equal(compPrep.arms[0].usesPersistentWorkerSessions, true);
		assert.equal(compPrep.arms[0].usesCoordinatedEngram, true);
		assert.equal(compPrep.arms[0].usesRealDelegationWhenComposite, true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
