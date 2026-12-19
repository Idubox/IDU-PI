import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultControlPlaneAuthority } from "../src/idu-do.js";
import {
	readExperienceRecords,
	readExperienceVerificationRecords,
	type RouteCandidate,
} from "../src/routing-advisor.js";
import {
	cleanupP01CanaryFixture,
	createP01SyntheticCanaryFixture,
	describeP01CanaryPlan,
	runP01ExternalVerifier,
	verifyP01BaselineExpectedDefect,
} from "../src/poda/canary-p01.js";
import { PodaController } from "../src/poda/controller.js";
import {
	computeCacheReuseMetrics,
	computeObservedGrossTokens,
	computeObservedNewTokens,
	createEmptyCumulativeUsage,
	EXPLICIT_LIVE_AUTH_TOKEN,
	getDefaultBudgetLedgerPath,
	OpenCodeRealStockExecutorAdapter,
	validatePreventiveGates,
	type LiveModelAttestation,
	type RealStockExecutorConfig,
} from "../src/poda/real-executor.js";
import { buildSessionIdentity } from "../src/poda/stores.js";
import type { PodaExecutorPlan } from "../src/poda/types.js";

const SAMPLE_ATTESTATION: LiveModelAttestation = {
	harness: "opencode",
	model: "opencode/deepseek-v4.1-flash-free",
	provider: "opencode",
	account: "opencode-zen-free",
	endpoint: "https://opencode.ai/zen/v1",
	billingKind: "free",
	tariffVerifiedAt: "2026-12-13T00:00:00.000Z",
	attestationSource: "operator_verified_preflight",
	preflightEvidenceRef: "opencode models + operator preflight tariff check",
	noFallbackToUnapproved: true,
	disallowPaidFallback: true,
	internalDataTiersNotContractualProof: true,
};

function makePlan(overrides?: Partial<PodaExecutorPlan>): PodaExecutorPlan {
	return {
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "new_stock_session",
		mediation: "none",
		sessionId: "p01-sess-1",
		resumed: false,
		parentSessionId: null,
		identity: buildSessionIdentity({
			projectId: "p01-canary",
			workspacePath: "/tmp/p01",
			accountKey: "opencode-zen-free",
			model: SAMPLE_ATTESTATION.model,
			harness: "opencode",
			cliVersion: "2.5.1",
			toolConfigHash: "s0",
			effectivePolicyHash: "pol-1",
			capsuleIsolation: "certified",
		}),
		prompt: "Fix bug in src/duration.mjs",
		absenceCatchup: null,
		allowedMcps: [],
		dryRun: false,
		...overrides,
	};
}

function makeConfig(
	workspacePath: string,
	homeDir: string,
	overrides?: Partial<RealStockExecutorConfig>,
): RealStockExecutorConfig {
	return {
		harness: "opencode",
		cliVersion: "2.5.1",
		workspacePath,
		homeDir,
		iduHome: join(homeDir, ".idu"),
		dataClass: "D0",
		modelAttestation: SAMPLE_ATTESTATION,
		preventiveLimits: {
			allowLiveExecution: true,
			liveAuthorizationToken: EXPLICIT_LIVE_AUTH_TOKEN,
			allowedDataClasses: ["D0"],
			maxProcessesTotal: 2,
			maxCumulativeTokensTotal: 80_000,
			maxCumulativeStreamStepEvents: 12,
			maxCumulativeWallClockMs: 240_000,
			reactiveMaxMeteredUsd: 0.05,
			providerBillingCapGuaranteed: false,
			requirePureStockS0: true,
			unknownQuotaException: {
				enabled: true,
				scope: "canary_d0_only",
				maxProcesses: 2,
				rationale: "OpenCode does not expose headless quota; bounded to 2 D0 canary processes.",
			},
		},
		reactiveLimits: {
			maxStreamStepEventsPerTurn: 6,
			maxTotalTokensPerTurn: 40_000,
			maxWallClockMs: 15_000,
			maxObservedMeteredUsd: 0.05,
		},
		quotaKnown: false,
		...overrides,
	};
}

test("P01 Preventive gates enforce S0-only, explicit live auth, D0-only, zero fallback, and bounded unknown-quota exception", () => {
	const cfg = makeConfig("/tmp/p01", "/tmp/home");

	// Valid D0 canary config with bounded unknown-quota exception passes.
	const ok = validatePreventiveGates({
		plan: makePlan(),
		config: cfg,
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(ok.allowed, true);
	assert.equal(ok.appliedUnknownQuotaException, true);

	// 1. Unknown quota WITHOUT bounded exception fails closed (NEVER 0 or unlimited!).
	const noExc = validatePreventiveGates({
		plan: makePlan(),
		config: {
			...cfg,
			preventiveLimits: { ...cfg.preventiveLimits, unknownQuotaException: null },
		},
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(noExc.allowed, false);
	assert.ok(noExc.violations.some((v) => v.code === "QUOTA_UNKNOWN_FAIL_CLOSED"));

	// 2. Exceeding exception maxProcesses fails closed.
	const excExceeded = validatePreventiveGates({
		plan: makePlan(),
		config: cfg,
		cumulativeUsage: { ...createEmptyCumulativeUsage(), processesStarted: 2 },
	});
	assert.equal(excExceeded.allowed, false);

	// 3. Dry-run plan or missing explicit auth token fails closed.
	const dryBlocked = validatePreventiveGates({
		plan: makePlan({ dryRun: true }),
		config: cfg,
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(dryBlocked.allowed, false);

	// 4. Non-D0 data class fails closed in P01.
	const d1Blocked = validatePreventiveGates({
		plan: makePlan(),
		config: { ...cfg, dataClass: "D1" },
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(d1Blocked.allowed, false);
	assert.ok(d1Blocked.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN"));

	// 5. Non-S0 (MCP or idu_do mediation) fails closed in P01.
	const mcpBlocked = validatePreventiveGates({
		plan: makePlan({ allowedMcps: ["codegraph"], mediation: "idu_do" }),
		config: cfg,
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(mcpBlocked.allowed, false);
	assert.ok(mcpBlocked.violations.some((v) => v.code === "SECURITY_PERMISSION_MISMATCH"));

	// 6. Missing external preflightEvidenceRef fails closed (cannot rely on executor self-declaration).
	const noPreflightRef = validatePreventiveGates({
		plan: makePlan(),
		config: {
			...cfg,
			modelAttestation: { ...SAMPLE_ATTESTATION, preflightEvidenceRef: "" },
		},
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(noPreflightRef.allowed, false);
	assert.ok(noPreflightRef.violations.some((v) => v.code === "PRIVACY_MISSING_ENDPOINT_IDENTITY"));

	// 7. Resuming an OpenCode session without a valid native `ses...` ID fails closed!
	const badResume = validatePreventiveGates({
		plan: makePlan({ resumed: true, nativeSessionId: "poda-sess-not-native" }),
		config: cfg,
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(badResume.allowed, false);
	assert.ok(badResume.violations.some((v) => v.code === "SECURITY_MISSING_MANDATORY_CONTROL"));

	const validResume = validatePreventiveGates({
		plan: makePlan({ resumed: true, nativeSessionId: "ses_valid_123" }),
		config: cfg,
		cumulativeUsage: createEmptyCumulativeUsage(),
	});
	assert.equal(validResume.allowed, true);
});

test("P01 Cache reuse ratio distinguishes observed_warm, observed_cold, unknown, and OpenCode vs Codex denominators", () => {
	// OpenCode additive: 3000 / (1000 + 3000 + 0) = 0.75
	const ocWarm = computeCacheReuseMetrics(
		{
			inputTokens: 1000,
			outputTokens: 200,
			reasoningTokens: 150,
			cacheReadTokens: 3000,
			cacheWriteTokens: 0,
			totalTokens: 4350,
		},
		"opencode",
	);
	assert.equal(ocWarm.cacheWarmth, "observed_warm");
	assert.equal(ocWarm.cacheReuseRatio, 0.75);
	assert.equal(ocWarm.denominatorKind, "opencode_additive");

	// OpenCode cold: cacheRead === 0 -> observed_cold, ratio = 0
	const ocCold = computeCacheReuseMetrics(
		{
			inputTokens: 1000,
			outputTokens: 100,
			reasoningTokens: null,
			cacheReadTokens: 0,
			cacheWriteTokens: 500,
			totalTokens: 1600,
		},
		"opencode",
	);
	assert.equal(ocCold.cacheWarmth, "observed_cold");
	assert.equal(ocCold.cacheReuseRatio, 0);

	// Unknown cacheReadTokens -> unknown, ratio = null (NEVER 0!)
	const unk = computeCacheReuseMetrics(
		{
			inputTokens: 1000,
			outputTokens: 100,
			reasoningTokens: null,
			cacheReadTokens: null,
			cacheWriteTokens: null,
			totalTokens: 1100,
		},
		"opencode",
	);
	assert.equal(unk.cacheWarmth, "unknown");
	assert.equal(unk.cacheReuseRatio, null);

	// Codex inclusive: input_tokens (4000) includes cached_input_tokens (3000) -> 0.75
	const codexWarm = computeCacheReuseMetrics(
		{
			inputTokens: 4000,
			outputTokens: 200,
			reasoningTokens: null,
			cacheReadTokens: 3000,
			cacheWriteTokens: null,
			totalTokens: 4200,
		},
		"codex",
	);
	assert.equal(codexWarm.cacheWarmth, "observed_warm");
	assert.equal(codexWarm.cacheReuseRatio, 0.75);
	assert.equal(codexWarm.denominatorKind, "codex_inclusive");
});

test("P01 Simulated OpenCode child process validates S0 cleanup, step_finish semantics, cache reuse ratio, and real vs simulated store segregation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p01-fake-oc-"));
	try {
		const fakeScript = [
			`console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_fake_p01", part: { model: "deepseek-v4.1-flash-free", tokens: { input: 500, output: 100, reasoning: 80, cache: { read: 1500, write: 0 } } } }));`,
			`console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_fake_p01", part: { model: "deepseek-v4.1-flash-free", tokens: { input: 500, output: 100, reasoning: 70, cache: { read: 1500, write: 0 } } } }));`,
		].join("\n");

		const budgetLedgerPath = getDefaultBudgetLedgerPath(join(dir, "poda-state"), "conv-p01-real-sim");
		const adapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "home"), {
				budgetLedgerPath,
				preventiveLimits: {
					...makeConfig(dir, join(dir, "home")).preventiveLimits,
					maxProcessesTotal: 1, // Allows 1 process total across restarts!
				},
				testCommandOverride: { command: process.execPath, args: ["-e", fakeScript] },
			}),
		);

		const ctrl = new PodaController({
			conversationId: "conv-p01-real-sim",
			projectId: "p01-canary",
			workspacePath: dir,
			stateRootDir: join(dir, "poda-state"),
			dryRun: false, // Controlled non-dry-run using fake Node child process ($0.00)!
			authority: createDefaultControlPlaneAuthority({
				projectId: "p01-canary",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { opencode: adapter },
		});

		const cand: RouteCandidate = {
			candidateId: "r1-opencode-s0",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "OpenCode S0",
			harness: "opencode",
			model: SAMPLE_ATTESTATION.model,
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "deny",
				retention: "zero",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-zen-free",
				effectiveEndpoint: SAMPLE_ATTESTATION.endpoint,
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0.01,
				quotaDeltaByAccount: {},
				latencyMs: 1_000,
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

		const turn = await ctrl.handleTurn({
			prompt: "fix duration parser",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [cand],
			zeroOptionalComponents: true,
		});

		assert.equal(turn.executionProvenance, "real_stock_executor");
		assert.equal(turn.inferenceTelemetry.plannedExecutorRuns, 1);
		assert.equal(turn.inferenceTelemetry.agentProcessesStarted, 1);
		assert.equal(turn.inferenceTelemetry.streamStepEventsObserved, 2);
		// Condition 4 + P01.2 #6: step_finish events are NOT assumed 1:1 with model calls ->
		// observedModelInferences AND totalModelInferences MUST both stay `null` (never substituted with step events)!
		assert.equal(turn.inferenceTelemetry.observedModelInferences, null);
		assert.equal(turn.inferenceTelemetry.totalModelInferences, null);
		assert.equal(
			turn.inferenceTelemetry.inferenceCountSemantics,
			"step_events_not_proven_1to1_model_calls",
		);
		// P01.2 #2: Fine-grained token breakdown persisted directly without coercing unknown to 0!
		assert.ok(turn.inferenceTelemetry.tokenUsage);
		assert.equal(turn.inferenceTelemetry.tokenUsage.inputTokens, 1000);
		assert.equal(turn.inferenceTelemetry.tokenUsage.outputTokens, 200);
		assert.equal(turn.inferenceTelemetry.tokenUsage.cacheReadTokens, 3000);
		assert.equal(turn.inferenceTelemetry.tokenUsage.cacheWriteTokens, 0);
		// P03.1.1 Anomaly #5: opencode/deepseek-v4.1-flash-free emits additive disjoint reasoning (+150).
		assert.equal(turn.inferenceTelemetry.tokenUsage.grossTokens, 4350);
		assert.equal(turn.inferenceTelemetry.tokenUsage.newTokens, 1350);
		assert.equal(turn.inferenceTelemetry.tokenUsage.semantics, "opencode_additive");

		const sess = ctrl.getOperationalState().sessions[ctrl.getOperationalState().activeSessionId!];
		assert.equal(sess.nativeSessionId, "ses_fake_p01");
		assert.equal(sess.cache.cacheWarmth, "observed_warm");
		assert.equal(sess.cache.observedCacheReuseRatio, 0.75);
		assert.equal(adapter.auditLog[0].capsuleCleanedUp, true);

		// Condition 12: Real runs land in p01-canary-real.jsonl (sourceKind=observed_production),
		// strictly separated from simulated experiences.jsonl!
		const realStore = join(dir, "poda-state", "experimental", "p01-canary-real.jsonl");
		const simStore = join(dir, "poda-state", "experimental", "experiences.jsonl");
		assert.equal(existsSync(realStore), true);
		assert.equal(existsSync(simStore), false);
		assert.equal(readExperienceRecords(realStore)[0].sourceKind, "observed_production");

		// Check 4: Restarting with a BRAND NEW adapter instance preserves cumulative budget counters
		// (processes, tokens, step events, wallClockMs) and refuses a 2nd launch when maxProcessesTotal=1!
		const restartedAdapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "home"), {
				budgetLedgerPath,
				preventiveLimits: {
					...makeConfig(dir, join(dir, "home")).preventiveLimits,
					maxProcessesTotal: 1,
				},
				testCommandOverride: { command: process.execPath, args: ["-e", fakeScript] },
			}),
		);
		const persisted = restartedAdapter.getCumulativeUsage();
		assert.equal(persisted.processesStarted, 1);
		assert.equal(persisted.streamStepEventsObserved, 2);
		assert.ok(persisted.totalTokensObserved >= 4200);
		assert.ok(persisted.cumulativeWallClockMs >= 0);

		const refusedAfterRestart = await restartedAdapter.execute(makePlan());
		assert.equal(refusedAfterRestart.ok, false);
		assert.equal(refusedAfterRestart.agentProcessesStarted, 0);
		assert.match(refusedAfterRestart.summary, /Cumulative maxProcessesTotal \(1\) reached/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P01 Reactive limits kill child process tree on step-event overflow, unexpected model fallback, and external AbortSignal while cleaning capsule and recording outcomeUnknown", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p01-reactive-"));
	try {
		// 1. Reactive step-event overflow kill.
		const runawayScript = `
			let i = 0;
			const id = setInterval(() => {
				i += 1;
				console.log(JSON.stringify({ type: "step_finish", part: { model: "deepseek-v4.1-flash-free", tokens: { input: 100, output: 20, cache: { read: 0, write: 0 } } } }));
				if (i >= 20) clearInterval(id);
			}, 15);
		`;
		const stepAdapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "h1"), {
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 2,
					maxTotalTokensPerTurn: 40_000,
					maxWallClockMs: 10_000,
					maxObservedMeteredUsd: 0.05,
				},
				testCommandOverride: { command: process.execPath, args: ["-e", runawayScript] },
			}),
		);
		const stepRes = await stepAdapter.execute(makePlan());
		assert.equal(stepRes.ok, false);
		assert.equal(stepRes.outcomeUnknown, true);
		assert.equal(stepAdapter.auditLog[0].reactiveAbort.limitKind, "stream_step_events");
		assert.equal(stepAdapter.auditLog[0].capsuleCleanedUp, true);

		// 2. Reactive unexpected paid model fallback detection kill (Condition 6).
		const fallbackScript = `
			console.log(JSON.stringify({ type: "step_finish", part: { model: "anthropic/claude-opus-paid", tokens: { input: 100, output: 20 } } }));
			setTimeout(() => {}, 5000);
		`;
		const fbAdapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "h2"), {
				testCommandOverride: { command: process.execPath, args: ["-e", fallbackScript] },
			}),
		);
		const fbRes = await fbAdapter.execute(makePlan());
		assert.equal(fbRes.ok, false);
		assert.equal(fbRes.outcomeUnknown, true);
		assert.equal(fbAdapter.auditLog[0].reactiveAbort.limitKind, "unexpected_model_fallback");
		assert.equal(fbAdapter.auditLog[0].capsuleCleanedUp, true);

		// 3. External AbortSignal terminates child + grandchild process tree cleanly on Windows (Condition 11).
		const ac = new AbortController();
		const treeScript = `
			const { spawn } = require("node:child_process");
			spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
			setTimeout(() => {}, 30000);
		`;
		const abortAdapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "h3"), {
				abortSignal: ac.signal,
				testCommandOverride: { command: process.execPath, args: ["-e", treeScript] },
			}),
		);
		setTimeout(() => ac.abort(), 120);
		const abortStart = Date.now();
		const abortRes = await abortAdapter.execute(makePlan());
		assert.ok(Date.now() - abortStart < 5_000, "Process tree must terminate promptly on AbortSignal");
		assert.equal(abortRes.ok, false);
		assert.equal(abortRes.outcomeUnknown, true);
		assert.equal(abortAdapter.auditLog[0].reactiveAbort.limitKind, "external_abort");
		assert.equal(abortAdapter.auditLog[0].capsuleCleanedUp, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P01 Synthetic D0 canary fixture + isolated external verifier detects failures, verifies fixes, and catches verifier tampering", () => {
	const fixture = createP01SyntheticCanaryFixture();
	try {
		assert.equal(fixture.isolationBoundary.verifierOutsideRepo, true);
		assert.equal(fixture.isolationBoundary.osKernelSandboxActive, false);

		// Baseline defect check confirms failure is due to the exact synthetic defect (not infra).
		const baselineDefect = verifyP01BaselineExpectedDefect(fixture);
		assert.equal(baselineDefect.validBaselineFailure, true);
		assert.equal(baselineDefect.infrastructureError, null);
		assert.equal(baselineDefect.observed2mReturnValue, 2000);
		assert.equal(baselineDefect.zeroInputRejectedBeforeFix, false);

		// Initial buggy fixture fails visible & hidden tests cleanly.
		const before = runP01ExternalVerifier(fixture);
		assert.equal(before.passed, false);
		assert.equal(before.verifierTampered, false);
		assert.equal(before.visibleTestsPassed, false);
		assert.equal(before.hiddenTestsPassed, false);

		// Apply Step 2 implementation fix ONLY (without regression test yet):
		// Intermediate verifier (`requireRegressionTest: false`) MUST pass while full verifier stays false!
		const fixedCode = readFileSync(join(fixture.repoDir, "src", "duration.mjs"), "utf8")
			.replace(
				'if (unit === "ms") return value;',
				'if (value <= 0) throw new RangeError("Must be positive");\n  if (unit === "ms") return value;',
			)
			.replace('if (unit === "m") return value * 1000;', 'if (unit === "m") return value * 60 * 1000;');
		writeFileSync(join(fixture.repoDir, "src", "duration.mjs"), fixedCode, "utf8");

		const intermediate = runP01ExternalVerifier(fixture, { requireRegressionTest: false });
		assert.equal(intermediate.passed, true);
		assert.equal(intermediate.requireRegressionTest, false);
		assert.equal(intermediate.visibleTestsPassed, true);
		assert.equal(intermediate.hiddenTestsPassed, true);
		assert.equal(intermediate.regressionTestAdded, false);

		const prematureFinal = runP01ExternalVerifier(fixture, { requireRegressionTest: true });
		assert.equal(prematureFinal.passed, false);

		// Step 3: add regression test -> full verifier passes!
		const updatedTest =
			readFileSync(join(fixture.repoDir, "test", "duration.test.mjs"), "utf8") +
			`\ntest("parseDurationMs rejects zero and negative inputs", () => {\n  assert.throws(() => parseDurationMs("0s"), RangeError);\n  assert.throws(() => parseDurationMs("-5s"), RangeError);\n});\n`;
		writeFileSync(join(fixture.repoDir, "test", "duration.test.mjs"), updatedTest, "utf8");

		const after = runP01ExternalVerifier(fixture);
		assert.equal(after.passed, true);
		assert.equal(after.verifierTampered, false);
		assert.equal(after.visibleTestsPassed, true);
		assert.equal(after.hiddenTestsPassed, true);
		assert.equal(after.regressionTestAdded, true);
		assert.deepEqual(after.unexpectedFiles, []);

		// Tampering with external verifier is caught via SHA-256 integrity check!
		chmodSync(fixture.verifierScriptPath, 0o644);
		writeFileSync(fixture.verifierScriptPath, "console.log('{}');", "utf8");
		const tampered = runP01ExternalVerifier(fixture);
		assert.equal(tampered.passed, false);
		assert.equal(tampered.verifierTampered, true);

		// Canary plan renders exact 5-step commands + manual abort procedure.
		const plan = describeP01CanaryPlan({ repoDir: fixture.repoDir, model: SAMPLE_ATTESTATION.model });
		assert.match(plan.step1_r0_direct, /git -C/);
		assert.match(plan.step2_r1_new_opencode, /opencode run --format json/);
		assert.match(plan.step3_r1_resume_opencode, /--session/);
		assert.ok(plan.manualAbortProcedure.length >= 4);
	} finally {
		cleanupP01CanaryFixture(fixture);
	}
	assert.equal(existsSync(fixture.rootDir), false);
});

test("P01.2 Supervised recalibration: separates gross vs new token limits, decouples controller budget interrupts from model failure, appends post-verification links, and blocks concrete D3 candidates with PRIVACY_D3_FORBIDDEN", async () => {
	// 1. Provider-aware gross vs new token accounting without double-counting (unknown !== 0).
	assert.equal(
		computeObservedGrossTokens(
			{
				inputTokens: 11705,
				outputTokens: 688,
				reasoningTokens: 120,
				cacheReadTokens: 36096,
				cacheWriteTokens: 0,
				totalTokens: 12393,
			},
			"opencode",
		),
		48489,
	);
	assert.equal(
		computeObservedNewTokens(
			{
				inputTokens: 11705,
				outputTokens: 688,
				reasoningTokens: 120,
				cacheReadTokens: 36096,
				cacheWriteTokens: 0,
				totalTokens: 12393,
			},
			"opencode",
		),
		12393,
	);
	// Codex inclusive semantics: inputTokens (10000) ALREADY includes cacheReadTokens (7500) -> no double-counting!
	assert.equal(
		computeObservedGrossTokens(
			{
				inputTokens: 10000,
				outputTokens: 500,
				reasoningTokens: null,
				cacheReadTokens: 7500,
				cacheWriteTokens: 0,
				totalTokens: 10500,
			},
			"codex",
		),
		10500,
	);
	assert.equal(
		computeObservedNewTokens(
			{
				inputTokens: 10000,
				outputTokens: 500,
				reasoningTokens: null,
				cacheReadTokens: 7500,
				cacheWriteTokens: 0,
				totalTokens: 10500,
			},
			"codex",
		),
		3000,
	);
	// Unknown stays null, NEVER 0.
	assert.equal(
		computeObservedGrossTokens(
			{
				inputTokens: null,
				outputTokens: null,
				reasoningTokens: null,
				cacheReadTokens: null,
				cacheWriteTokens: null,
				totalTokens: null,
			},
			"opencode",
		),
		null,
	);
	assert.equal(
		computeObservedNewTokens(
			{
				inputTokens: null,
				outputTokens: null,
				reasoningTokens: null,
				cacheReadTokens: null,
				cacheWriteTokens: null,
				totalTokens: null,
			},
			"opencode",
		),
		null,
	);

	// 2. Reactive `new_tokens` kill fires independently while ExperienceRecord decouples
	//    controller budget interruption from model functional failure, and supports append-only post-verification!
	const dir = mkdtempSync(join(tmpdir(), "p01-recal-"));
	try {
		const budgetLedgerPath = getDefaultBudgetLedgerPath(join(dir, "poda-state"), "p01-recal-conv");
		// Emits 3000 uncached input + 500 output = 3500 new tokens (> maxNewTokensPerTurn=2000),
		// even though gross tokens (3500) is well under maxTotalTokensPerTurn (80000)!
		const newTokenOverflowScript = `
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_recal_test", part: { model: "deepseek-v4.1-flash-free", cost: 0, tokens: { input: 3000, output: 500, reasoning: 110, cache: { read: 0, write: 0 } } } }));
			setTimeout(() => {}, 5000);
		`;
		const adapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "home"), {
				budgetLedgerPath,
				preventiveLimits: {
					...makeConfig(dir, join(dir, "home")).preventiveLimits,
					maxCumulativeTokensTotal: 160_000,
					maxCumulativeNewTokensTotal: 50_000,
				},
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 6,
					maxTotalTokensPerTurn: 80_000,
					maxNewTokensPerTurn: 2_000,
					maxWallClockMs: 10_000,
					maxObservedMeteredUsd: 0.05,
				},
				testCommandOverride: { command: process.execPath, args: ["-e", newTokenOverflowScript] },
			}),
		);

		const ctrl = new PodaController({
			conversationId: "p01-recal-conv",
			projectId: "p01-synthetic-d0",
			workspacePath: dir,
			stateRootDir: join(dir, "poda-state"),
			experimentRunId: "p01.2-unit-run",
			controllerCommitRef: "deadbeef1234",
			dryRun: false,
			authority: createDefaultControlPlaneAuthority({
				projectId: "p01-synthetic-d0",
				floorDataClass: "D0",
				maxAllowedIntent: "write",
				autoEscalateDataFloorFromQuery: false,
			}),
			executors: { opencode: adapter },
		});

		const concreteRemoteCand: RouteCandidate = {
			candidateId: "r1-opencode-s0",
			routeClass: "R1_SINGLE_EXECUTOR",
			mechanism: "new_stock_session",
			label: "OpenCode S0",
			harness: "opencode",
			model: SAMPLE_ATTESTATION.model,
			billingKind: "free",
			permissions: "workspace",
			capsuleIsolation: "certified",
			privacy: {
				egress: "remote_endpoint",
				training: "unknown",
				retention: "unknown",
				policyVerified: true,
				effectiveProvider: "opencode",
				effectiveAccount: "opencode-default-stored",
				effectiveEndpoint: "https://opencode.ai/inference/openai/v1/chat/completions",
				noFallbackToUnapproved: true,
			},
			tools: [],
			activeControls: ["independent_verifier"],
			economics: {
				meteredCostUsd: 0,
				apiEquivalentUsd: 0.01,
				quotaDeltaByAccount: {},
				latencyMs: 1000,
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

		const t1 = await ctrl.handleTurn({
			prompt: "fix duration parser",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			candidates: [concreteRemoteCand],
			zeroOptionalComponents: true,
		});

		assert.equal(adapter.auditLog[0].reactiveAbort.limitKind, "new_tokens");
		assert.equal(t1.inferenceTelemetry.observedModelInferences, null);
		assert.equal(t1.inferenceTelemetry.totalModelInferences, null);
		assert.equal(t1.inferenceTelemetry.streamStepEventsObserved, 1);
		assert.equal(t1.inferenceTelemetry.tokenUsage?.reasoningTokens, 110);
		// P03.1.1 Anomaly #5: opencode/deepseek-v4.1-flash-free emits additive disjoint reasoning (+110).
		assert.equal(t1.inferenceTelemetry.tokenUsage?.newTokens, 3610);
		assert.equal(adapter.getCumulativeUsage().newTokensObserved, 3610);

		const realStore = join(dir, "poda-state", "experimental", "p01-canary-real.jsonl");
		const expRecs = readExperienceRecords(realStore);
		assert.equal(expRecs.length, 1);
		const exp1 = expRecs[0];
		assert.equal(exp1.experienceId, t1.experienceId);
		// Must NOT misattribute controller budget interrupt as a model verification failure!
		assert.equal(exp1.outcome.verifiedPass, null);
		assert.equal(exp1.outcome.verificationExecuted, false);
		assert.equal(exp1.outcome.processTermination, "reactive_limit_abort");
		assert.equal(exp1.outcome.missionCompleted, false);
		assert.equal(exp1.outcome.interruptionCause, "controller_reactive_limit:new_tokens");
		assert.equal(exp1.outcome.functionalQualityStatus, "unverified");
		assert.equal(exp1.outcome.failureClass, "controller_budget_interrupt");
		assert.equal(exp1.evidence.experimentRunId, "p01.2-unit-run");
		assert.equal(exp1.evidence.commitRef, "deadbeef1234");
		assert.equal(exp1.consumption.tokens?.reasoningTokens, 110);

		// Append-only post-verification links cleanly without mutating the original ExperienceRecord!
		const verRec = ctrl.recordPostVerificationEvidence({
			linkedExperienceId: exp1.experienceId,
			taskId: "p01-recal-conv-turn-1",
			verifierId: "p01-external-verifier:final",
			requireRegressionTest: false,
			passed: true,
			visiblePass: true,
			hiddenPass: true,
			regressionTestAdded: false,
			verifierTampered: false,
			verifierSha256Before: "abc",
			verifierSha256After: "abc",
			changedFiles: ["src/duration.mjs"],
			unexpectedFiles: [],
			notes: [],
		});
		const verStore = join(dir, "poda-state", "experimental", "p01-canary-verifications.jsonl");
		const verRecs = readExperienceVerificationRecords(verStore);
		assert.equal(verRecs.length, 1);
		assert.equal(verRecs[0].verificationRecordId, verRec.verificationRecordId);
		assert.equal(verRecs[0].linkedExperienceId, exp1.experienceId);
		// Original experience record remains untouched/immutable!
		assert.equal(readExperienceRecords(realStore)[0].outcome.verifiedPass, null);

		// 3. Concrete D3 abstention actively rejects `concreteRemoteCand` with PRIVACY_D3_FORBIDDEN!
		const t2 = await ctrl.handleTurn({
			prompt: "rotate production secrets",
			taskClass: "small_edit",
			requiresWrite: true,
			divisible: false,
			canResolveWithDirectTool: false,
			requestedDataClass: "D3",
			candidates: [concreteRemoteCand],
			zeroOptionalComponents: true,
		});
		assert.equal(t2.route.recommendedRoute, "R3_ABSTAIN");
		assert.ok(
			t2.route.violations.some((v) => v.code === "PRIVACY_D3_FORBIDDEN"),
			"Expected PRIVACY_D3_FORBIDDEN when evaluating a concrete D0-eligible remote candidate under D3",
		);
		assert.equal(t2.inferenceTelemetry.agentProcessesStarted, 0);
		assert.equal(t2.inferenceTelemetry.observedModelInferences, 0);
		assert.equal(t2.inferenceTelemetry.totalModelInferences, 0);

		// 4. P01.3 simultaneous reactive limit telemetry: when a single step_finish breaches BOTH
		//    step-events AND gross tokens simultaneously, primary trigger kills immediately AND
		//    `exceededLimits` records ALL co-exceeded limits without weakening interruption!
		const dualBreachScript = `
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_dual", part: { model: "deepseek-v4.1-flash-free", cost: 0, tokens: { input: 5000, output: 500, cache: { read: 85000, write: 0 } } } }));
			console.log(JSON.stringify({ type: "step_finish", sessionID: "ses_dual", part: { model: "deepseek-v4.1-flash-free", cost: 0, tokens: { input: 5000, output: 500, cache: { read: 85000, write: 0 } } } }));
			setTimeout(() => {}, 5000);
		`;
		const dualAdapter = new OpenCodeRealStockExecutorAdapter(
			makeConfig(dir, join(dir, "h-dual"), {
				reactiveLimits: {
					maxStreamStepEventsPerTurn: 1,
					maxTotalTokensPerTurn: 100_000,
					maxNewTokensPerTurn: 25_000,
					maxWallClockMs: 10_000,
					maxObservedMeteredUsd: 0.05,
				},
				testCommandOverride: { command: process.execPath, args: ["-e", dualBreachScript] },
			}),
		);
		const dualRes = await dualAdapter.execute(makePlan());
		assert.equal(dualRes.ok, false);
		assert.equal(dualRes.outcomeUnknown, true);
		assert.equal(dualAdapter.auditLog[0].reactiveAbort.limitKind, "stream_step_events");
		const breachKinds = dualAdapter.auditLog[0].reactiveAbort.exceededLimits.map((b) => b.limitKind);
		assert.deepEqual(breachKinds, ["stream_step_events", "total_tokens"]);
		assert.match(
			dualRes.interruptionCause ?? "",
			/controller_reactive_limit:stream_step_events\[simultaneous:stream_step_events\+total_tokens\]/,
		);
		assert.equal(dualAdapter.auditLog[0].capsuleCleanedUp, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
