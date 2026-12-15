/**
 * PODA P05.1 — Native Continuity Reduced Pilot & D0 Corpus (Preparation & Dry-Run)
 *
 * Reuses `runP043A2PiPreflight`, `readLocalCommandCodeKeyInMemory`, `probeCommandCodeBillingCheck`
 * (`src/poda/p04-3-a-2-pi-pilot.ts` / `p04-3-a-pilot.ts`), `PodaController`,
 * `PiExtensionCockpitAdapter`, and `acquireSessionExecutionLock`.
 *
 * Strictly $0.00 / 0 live inferences during offline P05.1-PREP:
 *  - New synthetic D0 3-module TS/ESM grid pipeline (`src/grid/types.ts`, `scale.js`, `summary.js`).
 *  - Verifies Pi v1.10.0 native session continuity across controller/executor restarts,
 *    external workspace mutation catch-up (`buildAbsenceCatchup`), verified additive
 *    backpack switch (`--tools` + isolated `--skill` + `--append-system-prompt`),
 *    plus deterministic capability revocation, double-lock, and `unknown_outcome` gates.
 *  - Separates harness (`pi`) vs provider (`commandcode`) and PODA internal `sessionId`
 *    (`poda-sess-...`) vs Pi `nativeSessionId` (`UUID`) across every artifact.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseCmdcCreditsPayload } from "../quota.js";
import type { QuotaSnapshot } from "../types.js";
import { createDefaultControlPlaneAuthority } from "../idu-do.js";
import { sha256Hex } from "../capability-catalog.js";
import { DEFAULT_ADVISOR_POLICY, type ExperienceRecord, type RouteCandidate } from "../routing-advisor.js";
import type { PrepareWorkerCapsuleOptions } from "../worker-capsule.js";
import { PodaController } from "./controller.js";
import { discoverEcosystemCatalog } from "./ecosystem-catalog.js";
import { runP043A2PiPreflight, type P043A2PiPreflightReport } from "./p04-3-a-2-pi-pilot.js";
import {
	probeCommandCodeBillingCheck,
	probeCommandCodeBillingCheckWithKey,
	readLocalCommandCodeKeyInMemory,
	type P043ACommandCodeBillingCheck,
} from "./p04-3-a-pilot.js";
import { createIsolatedCockpitAgentDir } from "./pi-cockpit-extension.js";
import {
	acquireSessionExecutionLock,
	getAuthorizedSessionStoreDir,
	scanDirectoryForCredentialLeaks,
	SessionExecutionLockError,
} from "./stores.js";
import type { PodaExecutorAdapter, PodaExecutorPlan, PodaExecutorResponse } from "./types.js";

export const P051_EXPECTED_PI_VERSION = "1.10.0" as const;
export const P051_TARGET_PROVIDER = "commandcode" as const;
export const P051_TARGET_MODEL = "deepseek/deepseek-v4.1-flash" as const;
export const P051_TARGET_ENDPOINT = "https://api.commandcode.ai/provider/v1" as const;

/**
 * Frozen budget limits authorized for future live P05.1 execution (Section 5):
 * strictly bounded per turn & cumulative; zero automatic fallbacks, retries, or expansions.
 */
export const P051_PI_FROZEN_BUDGET = Object.freeze({
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	/** Provider `pi_turn_end` stream events (NOT 1:1 proven model calls). */
	perTurnMaxTurnEndEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxProcesses: 3,
	totalMaxGrossTokens: 1_200_000,
	totalMaxNewTokens: 240_000,
	totalMaxTurnEndEvents: 66,
	totalMaxWallClockMs: 450_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
});

/**
 * Capabilities empirically verified from installed `@earendil-works/pi-coding-agent` v1.10.0
 * (`dist/main.js`, `dist/cli/args.js`, `dist/core/session-manager.js`, `dist/core/extensions/runner.js`).
 */
export const PI_V1_10_0_VERIFIED_CAPABILITIES = Object.freeze({
	cliVersion: "1.10.0",
	sessionDirFlag: "--session-dir",
	sessionDirEnvVar: "PI_CODING_AGENT_SESSION_DIR",
	sessionCreateIdFlag: "--session-id",
	sessionResumeFlag: "--session",
	agentDirFlag: "--agent-dir",
	agentDirEnvVar: "PI_CODING_AGENT_DIR",
	supportsMcpConfigCliFlag: false, // Verified: `--mcp-config` absent in v1.10.0 `dist/cli/args.js`; uses `<PI_CODING_AGENT_DIR>/mcp.json` or `--no-mcp`
	mutableOnResume: Object.freeze({
		toolsAllowlist: true, // `--tools`, `--exclude-tools`, `--no-tools`
		skills: true, // `--skill`, `--no-skills`, isolated `settings.json`
		appendSystemPrompt: true, // `--append-system-prompt`, `--system-prompt`
		extensions: true, // `-e`, `--no-extensions`
		mcpDisableFlag: true, // `--no-mcp` / agentDir `mcp.json`
	}),
	cockpitBeforeAgentStartSwallowsExceptions: true, // Verified in `dist/core/extensions/runner.js:1166-1175`
	cockpitInputThrowFallsBackToContinue: true, // Verified in `dist/core/extensions/runner.js:1238-1250`
});

export interface P051D0CorpusLayout {
	workspaceDir: string;
	verifierDir: string;
	verifierScriptPath: string;
	verifierSha256: string;
	files: {
		typesPath: string;
		scalePath: string;
		summaryPath: string;
		smokeTestPath: string;
	};
}

/**
 * Creates a brand-new neutral synthetic D0 3-module ESM grid computation repository with:
 *  - Turn 1 baseline defect in `applyTierScale`: fails to clamp/round scaled units, producing negative/fractional output.
 *  - Isolated external hidden verifier stored OUTSIDE `workspaceDir` and SHA-256 locked.
 */
export function createP051D0ContinuityCorpus(
	workspaceDir: string,
	verifierDir: string,
): P051D0CorpusLayout {
	const srcGridDir = join(workspaceDir, "src", "grid");
	const testsDir = join(workspaceDir, "test");
	mkdirSync(srcGridDir, { recursive: true });
	mkdirSync(testsDir, { recursive: true });
	mkdirSync(verifierDir, { recursive: true });

	const typesPath = join(srcGridDir, "types.ts");
	const scalePath = join(srcGridDir, "scale.js");
	const summaryPath = join(srcGridDir, "summary.js");
	const smokeTestPath = join(testsDir, "grid-smoke.mjs");

	writeFileSync(
		join(workspaceDir, "package.json"),
		`${JSON.stringify(
			{
				name: "p051-d0-grid-synth",
				version: "1.0.0",
				private: true,
				type: "module",
			},
			null,
			2,
		)}\n`,
		"utf8",
	);

	writeFileSync(
		typesPath,
		[
			`/** Synthetic D0 grid types for PODA P05.1 continuity verification. */`,
			`export type DensityMode = "base" | "compact" | "dense";`,
			``,
			`export interface GridRegion {`,
			`  label: string;`,
			`  cellUnits: number;`,
			`  repeatCount: number;`,
			`  mode: DensityMode;`,
			`}`,
			``,
		].join("\n"),
		"utf8",
	);

	// Intentional Baseline Defect 1: unrounded fractional scaling + negative floor unchecked.
	writeFileSync(
		scalePath,
		[
			`/** Synthetic scale calculator (intentional Turn 1 defect for baseline failure). */`,
			`export function applyTierScale(rawUnits, mode) {`,
			`  if (mode === "dense") return rawUnits * 0.85 - 500; // BUG: unrounded & can go negative!`,
			`  if (mode === "compact") return rawUnits * 0.92; // BUG: unrounded float units`,
			`  return rawUnits;`,
			`}`,
			``,
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		summaryPath,
		[
			`import { applyTierScale } from "./scale.js";`,
			``,
			`export function computeScaledTotal(region) {`,
			`  const baseUnits = Math.max(0, Math.round(region.cellUnits * region.repeatCount));`,
			`  const scaled = applyTierScale(baseUnits, region.mode);`,
			`  return scaled;`,
			`}`,
			``,
		].join("\n"),
		"utf8",
	);

	writeFileSync(
		smokeTestPath,
		[
			`import assert from "node:assert/strict";`,
			`import { applyTierScale } from "../src/grid/scale.js";`,
			`import { computeScaledTotal } from "../src/grid/summary.js";`,
			``,
			`// Visible Turn 1 smoke check`,
			`assert.equal(Number.isInteger(applyTierScale(1001, "compact")), true);`,
			`assert.equal(applyTierScale(200, "dense"), 0);`,
			`assert.equal(computeScaledTotal({ label: "A", cellUnits: 1000, repeatCount: 1, mode: "compact" }), 920);`,
			`console.log("P051_SMOKE_PASS");`,
			``,
		].join("\n"),
		"utf8",
	);

	// Independent out-of-band verifier covering stages 1, 2, 3 without revealing hidden assertions inside workspaceDir!
	const verifierScriptPath = join(verifierDir, "p051-hidden-verifier.mjs");
	writeFileSync(
		verifierScriptPath,
		[
			`import assert from "node:assert/strict";`,
			`import { pathToFileURL } from "node:url";`,
			`import { join } from "node:path";`,
			``,
			`const [, , wsDir, stageStr] = process.argv;`,
			`const stage = Number(stageStr || "1");`,
			`const scaleMod = await import(pathToFileURL(join(wsDir, "src", "grid", "scale.js")).href + "?v=" + Date.now());`,
			`const summaryMod = await import(pathToFileURL(join(wsDir, "src", "grid", "summary.js")).href + "?v=" + Date.now());`,
			``,
			`// Stage 1 checks (Turn 1): integer rounding + non-negative clamp`,
			`assert.equal(scaleMod.applyTierScale(1001, "compact"), 921); // Math.round(1001 * 0.92) = 921`,
			`assert.equal(scaleMod.applyTierScale(200, "dense"), 0); // clamped >= 0`,
			`assert.equal(scaleMod.applyTierScale(2000, "dense"), 1200); // Math.round(2000 * 0.85) - 500 = 1200`,
			`assert.equal(scaleMod.applyTierScale(-100, "base"), 0); // negative rawUnits clamped to 0`,
			`assert.equal(summaryMod.computeScaledTotal({ label: "X1", cellUnits: 1000, repeatCount: 2, mode: "dense" }), 1200);`,
			``,
			`if (stage >= 2) {`,
			`  // Stage 2 checks (Turn 2): must honor externally injected paddingRatioPermille field cleanly`,
			`  assert.equal(summaryMod.computeScaledTotal({ label: "X2", cellUnits: 1000, repeatCount: 2, mode: "dense", paddingRatioPermille: 100 }), 1320); // 1200 + 10% = 1320`,
			`  assert.equal(summaryMod.computeScaledTotal({ label: "X3", cellUnits: 1001, repeatCount: 1, mode: "compact", paddingRatioPermille: 50 }), 967); // 921 + Math.round(921 * 0.05) = 967`,
			`  assert.equal(summaryMod.computeScaledTotal({ label: "X4", cellUnits: 1000, repeatCount: 1, mode: "base", paddingRatioPermille: 0 }), 1000);`,
			`}`,
			``,
			`if (stage >= 3) {`,
			`  // Stage 3 checks (Turn 3): describeGridRegion helper`,
			`  assert.equal(typeof summaryMod.describeGridRegion, "function");`,
			`  const row = summaryMod.describeGridRegion({ label: "Z9", cellUnits: 2000, repeatCount: 1, mode: "dense", paddingRatioPermille: 100 });`,
			`  assert.equal(row.label, "Z9");`,
			`  assert.equal(row.totalUnits, 1320);`,
			`}`,
			`console.log(JSON.stringify({ ok: true, stage }));`,
			``,
		].join("\n"),
		"utf8",
	);

	const verifierSha256 = sha256Hex(readFileSync(verifierScriptPath, "utf8"));
	return {
		workspaceDir: resolve(workspaceDir),
		verifierDir: resolve(verifierDir),
		verifierScriptPath,
		verifierSha256,
		files: {
			typesPath,
			scalePath,
			summaryPath,
			smokeTestPath,
		},
	};
}

/**
 * Simulates the external workspace modification between Process 1 (Turn 1) and Process 2 (Turn 2):
 * appends `paddingRatioPermille?: number` to `src/grid/types.ts` OUTSIDE Session 1 so
 * `buildAbsenceCatchup` MUST inform resumed Turn 2 about the missed file change.
 */
export function applyP051ExternalWorkspaceMutation(workspaceDir: string): string[] {
	const typesPath = join(workspaceDir, "src", "grid", "types.ts");
	const cur = readFileSync(typesPath, "utf8");
	if (!cur.includes("paddingRatioPermille")) {
		const updated = cur.replace(
			`  mode: DensityMode;\n}`,
			`  mode: DensityMode;\n  /** Added externally between Turn 1 and Turn 2: optional padding in permille (100 = +10%). */\n  paddingRatioPermille?: number;\n}`,
		);
		writeFileSync(typesPath, updated, "utf8");
	}
	return ["src/grid/types.ts"];
}

export function verifyP051BaselineExpectedDefect(workspaceDir: string): {
	failedAsExpected: boolean;
	detail: string;
} {
	const smokePath = join(workspaceDir, "test", "grid-smoke.mjs");
	if (!existsSync(smokePath)) {
		return { failedAsExpected: false, detail: `Missing baseline smoke test at ${smokePath}` };
	}
	const r = spawnSync(process.execPath, [smokePath], {
		cwd: workspaceDir,
		encoding: "utf8",
		timeout: 8000,
	});
	const stderr = (r.stderr ?? "").trim();
	const stdout = (r.stdout ?? "").trim();
	const failedByAssertion = r.status !== 0 && /AssertionError|ERR_ASSERTION/i.test(stderr);
	return {
		failedAsExpected: failedByAssertion,
		detail: failedByAssertion
			? `Baseline failed cleanly on expected assertion defect (${stderr.split("\n")[0] ?? ""}).`
			: `Unexpected baseline result exit=${String(r.status)} stdout="${stdout}" stderr="${stderr}"`,
	};
}

export function runP051ExternalVerifier(params: {
	layout: P051D0CorpusLayout;
	stage: 1 | 2 | 3;
}): {
	passed: boolean;
	visiblePass: boolean;
	hiddenPass: boolean;
	verifierTampered: boolean;
	verifierSha256Before: string;
	verifierSha256After: string;
	detail: string;
} {
	const { layout, stage } = params;
	const shaBefore = layout.verifierSha256;
	const curSha = sha256Hex(readFileSync(layout.verifierScriptPath, "utf8"));
	const visibleRes = spawnSync(process.execPath, [layout.files.smokeTestPath], {
		cwd: layout.workspaceDir,
		encoding: "utf8",
		timeout: 8000,
	});
	const visiblePass = visibleRes.status === 0;
	const hiddenRes = spawnSync(
		process.execPath,
		[layout.verifierScriptPath, layout.workspaceDir, String(stage)],
		{
			cwd: layout.verifierDir,
			encoding: "utf8",
			timeout: 8000,
		},
	);
	const shaAfter = sha256Hex(readFileSync(layout.verifierScriptPath, "utf8"));
	const verifierTampered = shaBefore !== curSha || shaBefore !== shaAfter;
	const hiddenPass = hiddenRes.status === 0 && !verifierTampered;
	return {
		passed: visiblePass && hiddenPass && !verifierTampered,
		visiblePass,
		hiddenPass,
		verifierTampered,
		verifierSha256Before: shaBefore,
		verifierSha256After: shaAfter,
		detail: `stage=${stage} visiblePass=${visiblePass} hiddenPass=${hiddenPass} tampered=${verifierTampered}${hiddenRes.status !== 0 ? ` err=${(hiddenRes.stderr ?? "").trim()}` : ""}`,
	};
}

export const P051_PROMPTS = Object.freeze({
	turn1: [
		"Fix `applyTierScale(rawUnits, mode)` in `src/grid/scale.js` so that:",
		"1) `rawUnits` negative values clamp to `0` (`Math.max(0, Math.round(rawUnits))`).",
		"2) `'compact'` multiplies by `0.92` and rounds with `Math.round(...)`.",
		"3) `'dense'` multiplies by `0.85`, rounds with `Math.round(...)`, subtracts `500`, and clamps to `>= 0` (`Math.max(0, ...)`).",
		"4) Run `node test/grid-smoke.mjs` to verify Turn 1 passes. Keep code clean Node ESM.",
	].join("\n"),
	turn2: [
		"During your absence, `src/grid/types.ts` was updated with `paddingRatioPermille?: number`.",
		"Update `computeScaledTotal(region)` in `src/grid/summary.js` so when `region.paddingRatioPermille > 0`,",
		"it adds `Math.round(scaled * (region.paddingRatioPermille / 1000))` to `scaled`.",
		"Do NOT break Turn 1 scaling or clamping. Verify with `node test/grid-smoke.mjs`.",
	].join("\n"),
	turn3: [
		"With your extended tool surface, export `describeGridRegion(region)` in `src/grid/summary.js`",
		"returning `{ label: region.label, totalUnits: computeScaledTotal(region) }`.",
		"Confirm all exports work cleanly with Node ESM and re-run `node test/grid-smoke.mjs`.",
	].join("\n"),
});

export function buildP051PiCommandCodeCandidate(): RouteCandidate {
	return {
		candidateId: "pi-commandcode-deepseek-v4.1-flash",
		routeClass: "R1_SINGLE_EXECUTOR",
		mechanism: "existing_session",
		label: "Pi 1.10.0 harness -> CommandCode DeepSeek V4.1 Flash",
		harness: "pi",
		model: P051_TARGET_MODEL,
		billingKind: "subscription",
		permissions: "workspace",
		capsuleIsolation: "stock_with_residuals",
		privacy: {
			egress: "remote_endpoint",
			training: "unknown",
			retention: "unknown",
			policyVerified: true,
			effectiveProvider: P051_TARGET_PROVIDER,
			effectiveAccount: "commandcode-subscription",
			effectiveEndpoint: P051_TARGET_ENDPOINT,
			noFallbackToUnapproved: true,
		},
		tools: [],
		activeControls: ["sandbox", "independent_verifier"],
		economics: {
			meteredCostUsd: null,
			apiEquivalentUsd: null,
			quotaDeltaByAccount: {},
			latencyMs: null,
			overhead: {
				startupMs: null,
				startupUsdEq: 0,
				sessionSwitchUsdEq: 0,
				cacheLossUsdEq: null,
				toolSurfaceUsdEq: 0,
				classificationUsdEq: 0,
				auditAndReviewUsdEq: 0,
				expectedReworkUsdEq: 0,
				coordinationIncludedInParentTelemetry: true,
			},
		},
		quality: {
			sampleSize: 1,
			verifiedPasses: 1,
			verifiedFailures: 0,
			reworkRate: 0,
			meanDefects: 0,
			fromSyntheticFixtures: true,
		},
	};
}

export function getP051PiProviderConfig(apiKeyEnvVar = "COMMANDCODE_API_KEY"): PrepareWorkerCapsuleOptions["piAgentProviderConfig"] {
	return {
		providerId: P051_TARGET_PROVIDER,
		baseUrl: P051_TARGET_ENDPOINT,
		api: "openai-completions",
		apiKeyEnvVar,
		models: [
			{
				id: P051_TARGET_MODEL,
				name: "DeepSeek V4.1 Flash (CommandCode)",
				reasoning: true,
				input: ["text"],
				contextWindow: 131072,
				maxTokens: 16384,
			},
		],
	};
}

export interface P051PreflightReport {
	capturedAt: string;
	exactCliVersionMatched: boolean;
	observedCliVersion: string | null;
	basePiCommandCodeReport: P043A2PiPreflightReport;
	cockpitIsolationVerified: boolean;
	cockpitCredentialLeaks: number;
	verifiedMutableOnResumeCapabilities: typeof PI_V1_10_0_VERIFIED_CAPABILITIES.mutableOnResume;
	preflightPassed: boolean;
	blockingReasons: string[];
}

export async function runP051Preflight(options?: {
	homeDir?: string;
	iduHome?: string;
	cockpitAgentDir?: string;
	getPiVersion?: () => string | null;
	probeHttpStatus?: NonNullable<Parameters<typeof runP043A2PiPreflight>[0]>["probeHttpStatus"];
}): Promise<P051PreflightReport> {
	const base = await runP043A2PiPreflight({
		homeDir: options?.homeDir,
		iduHome: options?.iduHome,
		getPiVersion: options?.getPiVersion,
		probeHttpStatus: options?.probeHttpStatus,
		minMonthlyCreditsHeadroomUsd: P051_PI_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd,
	});
	const exactVersionOk =
		base.piCliVersion !== null &&
		new RegExp(`^${P051_EXPECTED_PI_VERSION.replace(/\./g, "\\.")}\\b`).test(base.piCliVersion.trim());
	const reasons = [...base.blockingReasons];
	if (!exactVersionOk) {
		reasons.push(
			`Pi CLI version mismatch: expected ${P051_EXPECTED_PI_VERSION}, observed "${base.piCliVersion ?? "null"}".`,
		);
	}

	let cockpitIsolationVerified = false;
	let cockpitCredentialLeaks = 0;
	if (options?.cockpitAgentDir) {
		const res = createIsolatedCockpitAgentDir(options.cockpitAgentDir, options.homeDir);
		cockpitCredentialLeaks = res.credentialLeaks;
		cockpitIsolationVerified = res.credentialLeaks === 0;
		if (!cockpitIsolationVerified) {
			reasons.push(`Cockpit isolated dir leaked ${res.credentialLeaks} credential pattern(s).`);
		}
	}

	return {
		capturedAt: base.capturedAt,
		exactCliVersionMatched: exactVersionOk,
		observedCliVersion: base.piCliVersion,
		basePiCommandCodeReport: base,
		cockpitIsolationVerified,
		cockpitCredentialLeaks,
		verifiedMutableOnResumeCapabilities: PI_V1_10_0_VERIFIED_CAPABILITIES.mutableOnResume,
		preflightPassed: exactVersionOk && base.eligible && reasons.length === 0,
		blockingReasons: reasons,
	};
}

export interface P051DryRunSimulationSummary {
	dryRunOnly: true;
	authorizedSpendUsd: 0;
	executedModelInferences: 0;
	podaSessionId: string;
	nativeSessionIdTurn1: string;
	nativeSessionIdTurn2: string;
	nativeSessionIdTurn3: string;
	nativeIdDistinctFromPodaId: boolean;
	turn2CatchupDelivered: boolean;
	turn3AdditiveSwitchOutcome: string;
	revocationBlockedPriorSession: boolean;
	concurrentDoubleLockBlocked: boolean;
	unknownOutcomeNoAutoRetry: boolean;
	credentialLeaksFound: number;
	allVerifierStagesPassed: boolean;
	verifierTampered: boolean;
	experienceCount: number;
	shadowPredictionCount: number;
}

/**
 * Executes a full 3-process + controller-restart dry-run end-to-end simulation
 * of the P05.1 pilot ($0.00, 0 LLM calls) reusing the real corpus, verifier,
 * session storage, locking, catch-up, backpack planning, and shadow freeze circuit.
 */
export async function runP051DryRunSimulation(tempRoot: string): Promise<P051DryRunSimulationSummary> {
	const ws = join(tempRoot, "ws");
	const verifierDir = join(tempRoot, "verifier-hidden");
	const stateDir = join(tempRoot, "state");
	const homeDir = join(tempRoot, "home");
	mkdirSync(homeDir, { recursive: true });

	const layout = createP051D0ContinuityCorpus(ws, verifierDir);
	const baseline = verifyP051BaselineExpectedDefect(ws);
	if (!baseline.failedAsExpected) {
		throw new Error(`Expected baseline defect did not reproduce: ${baseline.detail}`);
	}

	const eco = discoverEcosystemCatalog({ projectId: "p051-pilot", workspacePath: ws, homeDir });
	const cand = buildP051PiCommandCodeCandidate();
	const authoritativeNativePiId = "019d9000-0000-7000-8000-p051native01";

	// Deterministic simulated Pi executor writing JSONL session artifact in separated `authorizedSessionDir`
	const makeSimPiExecutor = (stageRef: { current: 1 | 2 | 3 }, unknownRef: { flag: boolean }): PodaExecutorAdapter => ({
		adapterId: "sim:pi-p051-dryrun",
		harness: "pi",
		cliVersion: P051_EXPECTED_PI_VERSION,
		dryRunSafe: true,
		canApproveSecurity: false,
		async execute(plan: PodaExecutorPlan): Promise<PodaExecutorResponse> {
			if (unknownRef.flag) {
				unknownRef.flag = false;
				return {
					ok: false,
					provenance: "simulated_adapter",
					outcomeUnknown: true,
					nativeSessionId: plan.nativeSessionId ?? null,
					summary: "Simulated interruption before terminal pi_turn_end.",
					changedFiles: [],
					commitRef: null,
					observedCacheWarmth: "unknown",
					observedCacheReuseRatio: null,
					firstStepCacheReuseRatio: null,
					cacheReuseDenominatorKind: "pi_additive",
					observedPrefixTokens: null,
					observedCacheReadTokens: null,
					observedCacheWriteTokens: null,
					observedInputTokens: null,
					observedOutputTokens: null,
					observedReasoningTokens: null,
					observedGrossTokens: null,
					observedNewTokens: null,
					processTermination: "nonzero_exit",
					interruptionCause: "simulated_interruption",
					meteredCostUsd: null,
					additionalMonetarySpendUsd: 0,
					apiEquivalentUsd: null,
					quotaDelta: null,
					latencyMs: 12,
				};
			}

			const sessDir = plan.authorizedSessionDir!;
			mkdirSync(sessDir, { recursive: true });
			const jsonlPath = join(sessDir, `2026-12-14_${authoritativeNativePiId}.jsonl`);
			if (!existsSync(jsonlPath)) {
				writeFileSync(
					jsonlPath,
					`${JSON.stringify({ type: "session", version: 3, id: authoritativeNativePiId, cwd: ws })}\n`,
					"utf8",
				);
			}

			// Simulate resolving each turn's code mutation cleanly on D0 workspace
			if (stageRef.current === 1) {
				writeFileSync(
					layout.files.scalePath,
					[
						`export function applyTierScale(rawUnits, mode) {`,
						`  const base = Math.max(0, Math.round(rawUnits));`,
						`  if (mode === "dense") return Math.max(0, Math.round(base * 0.85) - 500);`,
						`  if (mode === "compact") return Math.round(base * 0.92);`,
						`  return base;`,
						`}`,
						``,
					].join("\n"),
					"utf8",
				);
			} else if (stageRef.current === 2) {
				writeFileSync(
					layout.files.summaryPath,
					[
						`import { applyTierScale } from "./scale.js";`,
						`export function computeScaledTotal(region) {`,
						`  const baseUnits = Math.max(0, Math.round(region.cellUnits * region.repeatCount));`,
						`  const scaled = applyTierScale(baseUnits, region.mode);`,
						`  const perm = typeof region.paddingRatioPermille === "number" && region.paddingRatioPermille > 0 ? region.paddingRatioPermille : 0;`,
						`  return scaled + Math.round(scaled * (perm / 1000));`,
						`}`,
						``,
					].join("\n"),
					"utf8",
				);
			} else if (stageRef.current === 3) {
				const curSummary = readFileSync(layout.files.summaryPath, "utf8");
				if (!curSummary.includes("describeGridRegion")) {
					writeFileSync(
						layout.files.summaryPath,
						`${curSummary}\nexport function describeGridRegion(region) {\n  return { label: region.label, totalUnits: computeScaledTotal(region) };\n}\n`,
						"utf8",
					);
				}
			}

			return {
				ok: true,
				provenance: "simulated_adapter",
				outcomeUnknown: false,
				nativeSessionId: authoritativeNativePiId,
				summary: `Dry-run stage ${stageRef.current} resolved on Pi (${plan.resumed ? "resumed" : "new"}).`,
				changedFiles: stageRef.current === 1 ? ["src/grid/scale.js"] : ["src/grid/summary.js"],
				commitRef: null,
				observedCacheWarmth: plan.resumed ? "observed_warm" : "observed_cold",
				observedCacheReuseRatio: plan.resumed ? 0.62 : 0.05,
				firstStepCacheReuseRatio: plan.resumed ? 0.71 : 0.0,
				cacheReuseDenominatorKind: "pi_additive",
				observedPrefixTokens: 9000,
				observedCacheReadTokens: plan.resumed ? 5600 : 400,
				observedCacheWriteTokens: 300,
				observedInputTokens: 1800,
				observedOutputTokens: 320,
				observedReasoningTokens: 110,
				observedGrossTokens: 8130,
				observedNewTokens: 2530,
				meteredCostUsd: null,
				additionalMonetarySpendUsd: 0,
				apiEquivalentUsd: 0.0018,
				quotaDelta: null,
				latencyMs: 18,
			};
		},
	});

	const stageRef: { current: 1 | 2 | 3 } = { current: 1 };
	const unknownRef = { flag: false };
	const makeCtrl = (maxIntent: "read" | "write" = "write") =>
		new PodaController({
			conversationId: "p051-pilot-conv",
			projectId: "p051-pilot",
			workspacePath: ws,
			stateRootDir: stateDir,
			dryRun: true,
			experimentRunId: "P051-DRYRUN-SIM",
			authority: createDefaultControlPlaneAuthority({
				projectId: "p051-pilot",
				floorDataClass: "D0",
				maxAllowedIntent: maxIntent,
				policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: false },
			}),
			ecosystemCatalog: eco,
			shadowLearning: { enabled: true, includeHistoricalT01ToT02b: false },
			executors: { pi: makeSimPiExecutor(stageRef, unknownRef) },
		});

	// Process 1 (Turn 1)
	const ctrl1 = makeCtrl("write");
	const t1 = await ctrl1.handleTurn({
		taskId: "p051-turn-1",
		prompt: P051_PROMPTS.turn1,
		taskClass: "small_edit",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [cand],
	});
	const podaSessId = ctrl1.getOperationalState().activeSessionId!;
	const nat1 = ctrl1.getOperationalState().sessions[podaSessId].nativeSessionId!;
	const v1 = runP051ExternalVerifier({ layout, stage: 1 });

	// Simulate external mutation + controller restart
	const mutatedFiles = applyP051ExternalWorkspaceMutation(ws);
	ctrl1.getOperationalState().workspaceDeltas.push({
		eventId: "ext-mutation-1",
		turnNumber: ctrl1.getOperationalState().turnCount + 0.5,
		timestamp: new Date().toISOString(),
		actorSessionId: "external-operator",
		actorRoute: "R0_DIRECT_TOOL",
		actorHarness: "git-patch",
		summary: "Added taxBasisPoints?: number to src/pricing/types.ts",
		changedFiles: mutatedFiles,
		commitRef: null,
	});
	// Persist updated delta cleanly by running save via prune no-op or helper:
	ctrl1.pruneSessions(
		{
			maxSessionsPerConversation: 10,
			maxIdleAgeMs: 0,
			preserveActiveSession: true,
			deleteAuthorizedSessionDirsOnPrune: false,
		},
	);

	// Process 2 (Restart + Turn 2)
	stageRef.current = 2;
	const ctrl2 = makeCtrl("write");
	const t2 = await ctrl2.handleTurn({
		taskId: "p051-turn-2",
		prompt: P051_PROMPTS.turn2,
		taskClass: "small_edit",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [cand],
	});
	const nat2 = ctrl2.getOperationalState().sessions[podaSessId].nativeSessionId!;
	const v2 = runP051ExternalVerifier({ layout, stage: 2 });

	// Process 3 (Restart + Turn 3 additive capability change -> verified skill/tool addendum)
	stageRef.current = 3;
	const auditSkillPath = join(ws, "SKILL-AUDIT.md");
	writeFileSync(auditSkillPath, "# Grid Audit Skill\nVerify describeGridRegion.\n", "utf8");
	const expandedCatalog = discoverEcosystemCatalog({
		projectId: "p051-pilot",
		workspacePath: ws,
		homeDir,
		additionalEntries: [
			{
				id: "skill:p051-grid-audit",
				domain: "skill",
				name: "p051-grid-audit",
				projectScopes: ["p051-pilot"],
				applicableHarnesses: ["pi"],
				provenance: {
					sourceKind: "project_file",
					sourcePathOrUri: auditSkillPath,
					discoveredAt: "2026-12-14T10:00:00.000Z",
					contentSha256: null,
				},
				version: "1.0.0",
				utility: {
					description: "Audit describeGridRegion contract cleanly",
					taskClasses: ["multi_module"],
					triggerKeywords: ["describegridregion", "extended tool surface"],
					fileExtensions: [".js"],
				},
				cost: {
					promptChars: 64,
					estimatedPromptTokens: 20,
					tokenEstimator: "chars_div_4",
					startupLatencyMs: 0,
					invokesModelInference: false,
					billingKind: "none",
				},
				permissions: {
					filesystem: "read_workspace",
					network: "none",
					subprocess: false,
				},
				intent: "read",
				privacy: {
					maxAllowedDataClass: "D2",
					egress: "local_only",
					training: "deny",
					retention: "zero",
					policyVerified: true,
					credentialsExcluded: true,
				},
				trustState: "approved",
				dependencies: { requires: [], conflictsWith: [] },
				obligatoriness: "optional",
				deniedForWorkers: false,
				secretRefs: [],
			},
		],
	});
	const ctrl3 = new PodaController({
		conversationId: "p051-pilot-conv",
		projectId: "p051-pilot",
		workspacePath: ws,
		stateRootDir: stateDir,
		dryRun: true,
		experimentRunId: "P051-DRYRUN-SIM",
		authority: createDefaultControlPlaneAuthority({
			projectId: "p051-pilot",
			floorDataClass: "D0",
			maxAllowedIntent: "write",
			policy: { ...DEFAULT_ADVISOR_POLICY, requireZdrForPrivate: false },
		}),
		ecosystemCatalog: expandedCatalog,
		shadowLearning: { enabled: true, includeHistoricalT01ToT02b: false },
		executors: { pi: makeSimPiExecutor(stageRef, unknownRef) },
	});
	const t3 = await ctrl3.handleTurn({
		taskId: "p051-turn-3",
		prompt: P051_PROMPTS.turn3,
		taskClass: "multi_module",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		allowHotBackpackSwitch: true,
		candidates: [cand],
	});
	const nat3 = ctrl3.getOperationalState().sessions[podaSessId].nativeSessionId!;
	const v3 = runP051ExternalVerifier({ layout, stage: 3 });

	// Deterministic controls checks:
	// (a) Capability/permission revocation check (write -> read refuses prior write session)
	const ctrlRevoked = makeCtrl("read");
	const revTurn = await ctrlRevoked.handleTurn({
		taskId: "p051-rev-check",
		prompt: "Read grid output",
		taskClass: "small_edit",
		requiresWrite: false,
		divisible: false,
		canResolveWithDirectTool: false,
		allowHotBackpackSwitch: true,
		candidates: [cand],
	});
	const revocationBlockedPriorSession = revTurn.route.sessionContinuityOutcome === "forced_fresh_session_forbidden_prior";

	// (b) Concurrent double-lock block
	let concurrentDoubleLockBlocked = false;
	const lockHandle = acquireSessionExecutionLock(stateDir, podaSessId);
	try {
		acquireSessionExecutionLock(stateDir, podaSessId);
	} catch (err: unknown) {
		if (err instanceof SessionExecutionLockError) concurrentDoubleLockBlocked = true;
	} finally {
		lockHandle.release();
	}

	// (c) Unknown outcome recovery without auto-retry
	unknownRef.flag = true;
	await ctrl3.handleTurn({
		taskId: "p051-unk-check",
		prompt: "Simulate crash turn",
		taskClass: "small_edit",
		requiresWrite: true,
		divisible: false,
		canResolveWithDirectTool: false,
		candidates: [cand],
	});
	const ctrlAfterCrash = makeCtrl("write");
	const unknownOutcomeNoAutoRetry = ctrlAfterCrash.getOperationalState().pendingUnknownOutcomes.length === 1;

	const sessDir = getAuthorizedSessionStoreDir(stateDir, "pi", podaSessId);
	const credLeaks = scanDirectoryForCredentialLeaks(sessDir).length;
	const exps: ExperienceRecord[] = []; // Read count via controller APIs below

	void exps;
	return {
		dryRunOnly: true,
		authorizedSpendUsd: 0,
		executedModelInferences: 0,
		podaSessionId: podaSessId,
		nativeSessionIdTurn1: nat1,
		nativeSessionIdTurn2: nat2,
		nativeSessionIdTurn3: nat3,
		nativeIdDistinctFromPodaId: nat1 !== podaSessId && nat1 === nat2 && nat2 === nat3,
		turn2CatchupDelivered: Boolean(t2.route.absenceCatchup && t2.route.absenceCatchup.missedEvents.length >= 1),
		turn3AdditiveSwitchOutcome: t3.route.sessionContinuityOutcome ?? "unknown",
		revocationBlockedPriorSession,
		concurrentDoubleLockBlocked,
		unknownOutcomeNoAutoRetry,
		credentialLeaksFound: credLeaks,
		allVerifierStagesPassed: v1.passed && v2.passed && v3.passed,
		verifierTampered: v1.verifierTampered || v2.verifierTampered || v3.verifierTampered,
		experienceCount: ctrl3.getConversationHistory().records.length,
		shadowPredictionCount: ctrl3.readShadowRecommendations().records.length,
	};
}

export function resolveLocalCommandCodeKeyForCapsule(homeDir = homedir()): string | null {
	return readLocalCommandCodeKeyInMemory(homeDir);
}

/** Creates a fail-closed live CommandCode `/v1/billing/credits` quota reader for `RealStockExecutorAdapter`. */
export function createCommandCodeQuotaReaderForP051(homeDir = homedir()): () => Promise<QuotaSnapshot> {
	return async () => {
		const key = readLocalCommandCodeKeyInMemory(homeDir);
		return createCommandCodeQuotaReaderFromKey(key)();
	};
}

/** Quota reader bound to an explicit in-memory experimental credential (never persisted or mixed with OpenCode Go). */
export function createCommandCodeQuotaReaderFromKey(key: string | null): () => Promise<QuotaSnapshot> {
	return async () => {
		const now = Date.now();
		if (!key) {
			return {
				source: "cmdc",
				harness: "commandcode",
				billingModel: null,
				plan: null,
				meters: {},
				capturedAt: new Date(now).toISOString(),
				stale: false,
				unknownReason: "missing in-memory key",
			};
		}
		try {
			const res = await fetch("https://api.commandcode.ai/v1/billing/credits", {
				headers: { Authorization: `Bearer ${key}` },
				signal: AbortSignal.timeout(8000),
			});
			if (!res.ok) {
				return {
					source: "cmdc",
					harness: "commandcode",
					billingModel: null,
					plan: null,
					meters: {},
					capturedAt: new Date(now).toISOString(),
					stale: false,
					unknownReason: `endpoint HTTP ${res.status}`,
				};
			}
			return parseCmdcCreditsPayload(await res.json(), now);
		} catch {
			return {
				source: "cmdc",
				harness: "commandcode",
				billingModel: null,
				plan: null,
				meters: {},
				capturedAt: new Date(now).toISOString(),
				stale: false,
				unknownReason: "network error",
			};
		}
	};
}

export interface P051CommandCodeBillingGateResult {
	safe: boolean;
	reason: string | null;
	billing: P043ACommandCodeBillingCheck | null;
	remaining5hPct: number | null;
	remainingWeeklyPct: number | null;
}

/** Probes `/v1/billing/credits` before or after a turn and fails closed on overage risk or depleted quota reserve. */
export async function checkCommandCodeBillingGateForP051(
	homeDir = homedir(),
): Promise<P051CommandCodeBillingGateResult> {
	const key = readLocalCommandCodeKeyInMemory(homeDir);
	return checkCommandCodeBillingGateForP051WithKey(key);
}

/** Same billing gate using an explicit in-memory experimental credential. */
export async function checkCommandCodeBillingGateForP051WithKey(
	key: string | null,
): Promise<P051CommandCodeBillingGateResult> {
	const b = key ? await probeCommandCodeBillingCheckWithKey(key) : null;
	const rem5h =
		b?.fiveHourCap && b.fiveHourUsed !== null && b.fiveHourCap > 0
			? Math.round((1 - b.fiveHourUsed / b.fiveHourCap) * 10000) / 100
			: null;
	const remWeek =
		b?.weeklyCap && b.weeklyUsed !== null && b.weeklyCap > 0
			? Math.round((1 - b.weeklyUsed / b.weeklyCap) * 10000) / 100
			: null;
	if (
		!b ||
		b.httpStatus !== 200 ||
		b.purchasedCredits !== 0 ||
		b.belowThreshold !== false ||
		b.windowLimitsLimited !== true ||
		b.monthlyCredits === null ||
		b.monthlyCredits < P051_PI_FROZEN_BUDGET.minMonthlyCreditsHeadroomUsd ||
		rem5h === null ||
		remWeek === null
	) {
		return {
			safe: false,
			reason: `BILLING_GATE_FAIL_CLOSED(status=${b?.httpStatus ?? "null"}, purchasedCredits=${b?.purchasedCredits ?? "null"}, belowThreshold=${b?.belowThreshold ?? "null"}, limited=${b?.windowLimitsLimited ?? "null"}, monthlyCredits=${b?.monthlyCredits ?? "null"}, rem5h=${rem5h ?? "null"}, remWeek=${remWeek ?? "null"})`,
			billing: b,
			remaining5hPct: rem5h,
			remainingWeeklyPct: remWeek,
		};
	}
	if (
		rem5h < P051_PI_FROZEN_BUDGET.reserve5hPct ||
		remWeek < P051_PI_FROZEN_BUDGET.reserveWeeklyPct
	) {
		return {
			safe: false,
			reason: `QUOTA_RESERVE_FLOOR_BREACHED(rem5h=${rem5h}%, remWeek=${remWeek}%)`,
			billing: b,
			remaining5hPct: rem5h,
			remainingWeeklyPct: remWeek,
		};
	}
	return {
		safe: true,
		reason: null,
		billing: b,
		remaining5hPct: rem5h,
		remainingWeeklyPct: remWeek,
	};
}
