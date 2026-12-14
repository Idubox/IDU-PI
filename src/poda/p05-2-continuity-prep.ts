/**
 * PODA P05.2 — Offline Preparation for Future 2-Turn Interactive Cockpit Pilot (D0).
 *
 * Strictly $0.00 / 0 real model calls / 0 quota consumption during P05.2.
 * Prepares:
 *  - Brand-new synthetic D0 layout computation corpus (`src/layout/{box.ts,measure.js,viewport.js}`)
 *    with out-of-band SHA-256 locked verifier across Turn 1 and Turn 2.
 *  - Frozen 2-turn budget specification (Section 7): <= 2 worker processes, 0 cockpit inferences,
 *    <= 400,000 gross / <= 80,000 new tokens per turn, <= 22 pi_turn_end / 150s per turn,
 *    US$0.00 additional spend, preserving 20%/25% CommandCode reserves.
 *  - Reproducible Pi cockpit launch descriptor & P06 observational baseline attachment.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../capability-catalog.js";
import {
	auditHistoricalStockS0Mismatch,
	P06_OPERATOR_BASELINE_REFERENCE,
	preparePiCockpitLaunchDescriptor,
	type PiCockpitLaunchDescriptor,
} from "./pi-cockpit-runtime.js";
import {
	buildRecoveredP01ToP05Corpus,
	runP052CorpusComparisonReplay,
} from "./supervised-learning.js";

export const P052_COCKPIT_PILOT_FROZEN_BUDGET = Object.freeze({
	maxWorkerProcesses: 2,
	maxCockpitGenerativeInferences: 0,
	perTurnMaxGrossTokens: 400_000,
	perTurnMaxNewTokens: 80_000,
	perTurnMaxTurnEndEvents: 22,
	perTurnMaxWallClockMs: 150_000,
	totalMaxGrossTokens: 800_000,
	totalMaxNewTokens: 160_000,
	totalMaxTurnEndEvents: 44,
	totalMaxWallClockMs: 300_000,
	additionalMonetarySpendUsd: 0,
	commandCodeMax5hPp: 5,
	commandCodeMaxWeeklyPp: 2,
	reserve5hPct: 20,
	reserveWeeklyPct: 25,
	minMonthlyCreditsHeadroomUsd: 5,
	liveExecutionAuthorizedInP052: false as const,
});

export interface P052LayoutCorpus {
	workspaceDir: string;
	verifierDir: string;
	verifierScriptPath: string;
	verifierSha256: string;
	files: {
		boxPath: string;
		measurePath: string;
		viewportPath: string;
		smokeTestPath: string;
	};
}

export const P052_PROMPTS = Object.freeze({
	turn1: [
		"Fix `computeContentSpan(width, padding)` in `src/layout/measure.js` so that:",
		"1) Negative `width` or `padding` clamp to `0` (`Math.max(0, Math.round(v))`).",
		"2) Return `Math.max(0, Math.round(width)) + 2 * Math.max(0, Math.round(padding))`.",
		"3) Verify by running `node test/layout-smoke.mjs`.",
	].join("\n"),
	turn2: [
		"Now export `formatViewportLine(spec)` in `src/layout/viewport.js` returning",
		"`${spec.label}:${computeContentSpan(spec.width, spec.padding)}px`.",
		"Ensure `node test/layout-smoke.mjs` keeps passing cleanly.",
	].join("\n"),
});

/** Materializes a fresh neutral synthetic D0 layout corpus independent from P05.1's `src/grid/*`. */
export function createP052CockpitD0Corpus(
	workspaceDir: string,
	verifierDir: string,
): P052LayoutCorpus {
	const layoutDir = join(workspaceDir, "src", "layout");
	const testDir = join(workspaceDir, "test");
	mkdirSync(layoutDir, { recursive: true });
	mkdirSync(testDir, { recursive: true });
	mkdirSync(verifierDir, { recursive: true });

	const boxPath = join(layoutDir, "box.ts");
	const measurePath = join(layoutDir, "measure.js");
	const viewportPath = join(layoutDir, "viewport.js");
	const smokeTestPath = join(testDir, "layout-smoke.mjs");

	writeFileSync(
		join(workspaceDir, "package.json"),
		`${JSON.stringify({ name: "p052-d0-layout-synth", version: "1.0.0", private: true, type: "module" }, null, 2)}\n`,
		"utf8",
	);
	writeFileSync(
		boxPath,
		[
			"export interface BoxSpec {",
			"  label: string;",
			"  width: number;",
			"  padding: number;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	// Intentional baseline defect: adds raw padding once instead of clamping & doubling sides.
	writeFileSync(
		measurePath,
		[
			"export function computeContentSpan(width, padding) {",
			"  return width + padding;",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		viewportPath,
		[
			'import { computeContentSpan } from "./measure.js";',
			"export function describeBoxWidth(spec) {",
			"  return computeContentSpan(spec.width, spec.padding);",
			"}",
		].join("\n") + "\n",
		"utf8",
	);
	writeFileSync(
		smokeTestPath,
		[
			'import assert from "node:assert/strict";',
			'import { computeContentSpan } from "../src/layout/measure.js";',
			"assert.equal(computeContentSpan(100, 10), 120);",
			"assert.equal(computeContentSpan(-20, -5), 0);",
			'console.log("LAYOUT SMOKE OK");',
		].join("\n") + "\n",
		"utf8",
	);

	const verifierScriptPath = join(verifierDir, "p052-hidden-verifier.mjs");
	const verifierSrc = [
		'import assert from "node:assert/strict";',
		'import { join } from "node:path";',
		'import { pathToFileURL } from "node:url";',
		"const ws = process.argv[2];",
		"const stage = Number(process.argv[3] || 1);",
		'const m = await import(pathToFileURL(join(ws, "src/layout/measure.js")).href + `?v=${Date.now()}`);',
		"assert.equal(m.computeContentSpan(100, 10), 120);",
		"assert.equal(m.computeContentSpan(-50, 12), 24);",
		"assert.equal(m.computeContentSpan(50, -8), 50);",
		"assert.equal(m.computeContentSpan(10.6, 2.4), 15);",
		"if (stage >= 2) {",
		'  const vp = await import(pathToFileURL(join(ws, "src/layout/viewport.js")).href + `?v=${Date.now()}`);',
		'  assert.equal(vp.formatViewportLine({ label: "header", width: 200, padding: 15 }), "header:230px");',
		'  assert.equal(vp.formatViewportLine({ label: "edge", width: -10, padding: 5 }), "edge:10px");',
		"}",
		'console.log(JSON.stringify({ stage, passed: true }));',
	].join("\n") + "\n";
	writeFileSync(verifierScriptPath, verifierSrc, "utf8");

	return {
		workspaceDir,
		verifierDir,
		verifierScriptPath,
		verifierSha256: sha256Hex(verifierSrc),
		files: { boxPath, measurePath, viewportPath, smokeTestPath },
	};
}

export function verifyP052BaselineExpectedDefect(workspaceDir: string): {
	failedAsExpected: boolean;
	detail: string;
} {
	const r = spawnSync(process.execPath, [join(workspaceDir, "test", "layout-smoke.mjs")], {
		cwd: workspaceDir,
		encoding: "utf8",
		timeout: 5_000,
	});
	const failedAsExpected = r.status !== 0 && `${r.stderr ?? ""}${r.stdout ?? ""}`.includes("110");
	return {
		failedAsExpected,
		detail: failedAsExpected
			? "Baseline smoke failed as expected (computeContentSpan(100, 10) === 110 !== 120)."
			: `Unexpected baseline result status=${r.status}: ${(r.stderr ?? r.stdout ?? "").trim()}`,
	};
}

export function runP052ExternalVerifier(params: {
	layout: P052LayoutCorpus;
	stage: 1 | 2;
}): {
	passed: boolean;
	visiblePass: boolean;
	hiddenPass: boolean;
	verifierTampered: boolean;
	verifierSha256Before: string;
	verifierSha256After: string;
	detail: string;
} {
	const shaBefore = params.layout.verifierSha256;
	const curSha = sha256Hex(readFileSync(params.layout.verifierScriptPath, "utf8"));
	const visRes = spawnSync(process.execPath, [params.layout.files.smokeTestPath], {
		cwd: params.layout.workspaceDir,
		encoding: "utf8",
		timeout: 5_000,
	});
	const visiblePass = visRes.status === 0;
	const hiddenRes = spawnSync(
		process.execPath,
		[params.layout.verifierScriptPath, params.layout.workspaceDir, String(params.stage)],
		{ cwd: params.layout.workspaceDir, encoding: "utf8", timeout: 5_000 },
	);
	const shaAfter = sha256Hex(readFileSync(params.layout.verifierScriptPath, "utf8"));
	const verifierTampered = shaBefore !== curSha || shaBefore !== shaAfter;
	const hiddenPass = hiddenRes.status === 0 && !verifierTampered;
	return {
		passed: visiblePass && hiddenPass && !verifierTampered,
		visiblePass,
		hiddenPass,
		verifierTampered,
		verifierSha256Before: shaBefore,
		verifierSha256After: shaAfter,
		detail: `stage=${params.stage} visiblePass=${visiblePass} hiddenPass=${hiddenPass} tampered=${verifierTampered}`,
	};
}

export interface P052InteractivePrepSummary {
	dryRunOnly: true;
	authorizedLiveSpendUsd: 0;
	executedModelInferences: 0;
	liveExecutionBlockedUntilApproved: true;
	frozenBudget: typeof P052_COCKPIT_PILOT_FROZEN_BUDGET;
	baselineFailedAsExpected: boolean;
	verifierIntegrityOk: boolean;
	cockpitIsolated: boolean;
	launchDescriptor: Pick<
		PiCockpitLaunchDescriptor,
		"configPath" | "extensionEntryPath" | "reproducibleCommandLine"
	>;
	historicalStockS0Audit: ReturnType<typeof auditHistoricalStockS0Mismatch>;
	p06BaselineReference: typeof P06_OPERATOR_BASELINE_REFERENCE;
}

/**
 * Runs complete offline staging ($0.00, 0 inferences) for the future 2-turn
 * interactive cockpit pilot over the new D0 corpus.
 */
export function runP052InteractivePilotPrepOffline(rootDir: string): P052InteractivePrepSummary {
	const ws = join(rootDir, "workspace");
	const verifierDir = join(rootDir, "verifier-hidden");
	const stateDir = join(rootDir, "state");
	const layout = createP052CockpitD0Corpus(ws, verifierDir);
	const baseline = verifyP052BaselineExpectedDefect(ws);
	const v1NotFixed = runP052ExternalVerifier({ layout, stage: 1 });

	const descriptor = preparePiCockpitLaunchDescriptor({
		conversationId: "p052-prep-pilot",
		projectId: "p052-d0-layout",
		workspacePath: ws,
		stateRootDir: stateDir,
		homeDir: join(rootDir, "fake-home"),
		dryRun: true,
		executorMode: "dry_run",
		budgetSummary: "P05.2 Prep ($0.00 offline; live 2-turn ceiling prepared, not authorized)",
	});

	return {
		dryRunOnly: true,
		authorizedLiveSpendUsd: 0,
		executedModelInferences: 0,
		liveExecutionBlockedUntilApproved: true,
		frozenBudget: P052_COCKPIT_PILOT_FROZEN_BUDGET,
		baselineFailedAsExpected: baseline.failedAsExpected,
		verifierIntegrityOk: !v1NotFixed.verifierTampered && v1NotFixed.passed === false,
		cockpitIsolated: descriptor.isolationAudit.isolated,
		launchDescriptor: {
			configPath: descriptor.configPath,
			extensionEntryPath: descriptor.extensionEntryPath,
			reproducibleCommandLine: descriptor.reproducibleCommandLine,
		},
		historicalStockS0Audit: auditHistoricalStockS0Mismatch(),
		p06BaselineReference: P06_OPERATOR_BASELINE_REFERENCE,
	};
}

/**
 * PODA P05.2-R operational recovery entry point and architectural contract for recovering
 * verified P01-P05 experimental experiences using existing `supervised-learning.ts`,
 * `prediction-circuit.ts`, and `stores.ts` infrastructure without building a parallel memory store.
 */
export function buildP01ToP05CorpusRecoveryProposal() {
	return {
		proposalId: "prop-p052-recover-p01-p05-experiences",
		implementedInLiveRuntime: true as const,
		reuseTargets: [
			"src/poda/supervised-learning.ts (buildSupervisedExperienceCorpus, buildRecoveredP01ToP05Corpus, runP052CorpusComparisonReplay, strictlyPrecedesTimestamp)",
			"src/poda/prediction-circuit.ts (ExternalVerificationReconciliationRecord, DeferredBillingReconciliationRecord, TelemetryCorrectionRecord, HistoricalEvidenceCorrectionRecord)",
			"src/poda/stores.ts (readCheckedJsonlWithRecoveryAndEnvelopes / checksum-verified JSONL stores)",
		],
		parallelMemoryForbidden: true as const,
		designInvariants: {
			deduplicationKey: "primary=experienceId; secondaryConflictGuard=(experimentRunId|runId, taskId, harness, model, recordedAt)",
			provenanceSegregation: "Preserve sourceKind verbatim, reconcile external verifiers via append-only ExternalVerificationReconciliationRecord without mutating historical verifiedPass, quarantine dry_run/synthetic_fixture/conflicting_verifiers cleanly.",
			versionPinning: "Preserve cliVersion, provider, endpoint, policyVersion, resolverVersion, compressorVersion, and backpackFingerprint inside identity strata — never collapse across major CLI or endpoint revisions silently.",
			appendOnlyCorrections: "Attach matching TelemetryCorrectionRecord, HistoricalEvidenceCorrectionRecord, ExternalVerificationReconciliationRecord, and DeferredBillingReconciliationRecord entries before normalization so cumulative delta fixes (e.g. P02.1.3 Codex), compaction exclusions (e.g. P04.3-A.4 B3-RESOLVE), and Stage 1/2 P05.2-LIVE verifications apply without rewriting raw records.",
			modalitySeparation: "Maintain strict partition across stock_s0, poda_expose, poda_resolve, traditional_idu_pi, manual_pertinent_s0, direct_tool_r0, and cross_harness_delegated (never pool stock_s0 with poda_resolve).",
			noTemporalLeakage: "Chronological replay and online shadow predictions MUST enforce strict component-level temporal precedence (candidate.recordedAt < prediction.recordedAt, verdict.availableAt < prediction.recordedAt, correction.recordedAt < prediction.recordedAt), resolving timestamp ties ONLY via verifiable monotonic sequence numbers and conservatively excluding ties otherwise.",
		},
		expectedRecoverableSources: [
			{ milestone: "P01.1-P01.3", expectedRunId: "p01.3-6a3ef21-20261213-120400", harness: "opencode", model: "opencode/deepseek-v4.1-flash-free", modality: "stock_s0" },
			{ milestone: "P02.1-P02.1.3", expectedRunId: "p02.1.3-b685f78-20261213-142848", harness: "codex", model: "gpt-6.3-astra", modality: "stock_s0", note: "Applies append-only cumulative delta & P02.1 sandbox attribution corrections" },
			{ milestone: "P03.1-Live", expectedRunId: "p03.1-live-1492413-20261213-152800", harness: "opencode", model: "opencode/deepseek-v4.1-flash-free", modality: "poda_expose" },
			{ milestone: "P03.2-F1/F2/F4", expectedRunId: "p03.2-2604b72-20261213-205000", harness: "opencode", model: "opencode/deepseek-v4.1-flash-free", modality: "stock_s0_and_poda_expose" },
			{ milestone: "P03.3-Pilot9", expectedRunId: "p03.3-f2v2-ac88afb-20261213-223500", harness: "opencode", model: "opencode/deepseek-v4.1-flash-free", modality: "stock_s0_expose_resolve" },
			{ milestone: "P04.3-A.4", expectedRunId: "P043A4-LIVE-01", harness: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash", modality: "stock_s0_and_poda_resolve" },
			{ milestone: "P04.3-A.5", expectedRunId: "P043A5-LIVE-01", harness: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash", modality: "poda_resolve" },
			{ milestone: "P05.1", expectedRunId: "p051-live-02", harness: "pi", model: "commandcode/deepseek/deepseek-v4.1-flash", modality: "stock_s0" },
			{ milestone: "P05.2-LIVE", expectedRunId: "p052-live-01", harness: "pi", model: "deepseek/deepseek-v4.1-flash", modality: "stock_s0", note: "Reconciles Stage 1 & Stage 2 external verifications and async billing ledger" },
		],
		executeRecovery: buildRecoveredP01ToP05Corpus,
		runComparisonReplay: runP052CorpusComparisonReplay,
	};
}

/**
 * Offline preparation spec for future PODA P05.3 — Cross-Executor Session Handoff
 * (`Pi CommandCode` <-> `Codex GPT-6.3-Astra` via verified `CrossExecutorHandoffArtifact`).
 * Not executed or authorized for live runs during P05.2-LIVE.
 */
export function buildP053CrossExecutorPrepSpec() {
	return {
		milestone: "P05.3" as const,
		title: "Cross-Executor Handoff via Interactive Pi Cockpit",
		liveExecutionAuthorized: false as const,
		reuseModules: [
			"src/poda/controller.ts (buildCrossExecutorHandoff, 7 mandatory categories, D0-D3 privacy filter)",
			"src/poda/pi-cockpit-runtime.ts (Pi interactive cockpit host with 0 native inferences)",
			"src/poda/real-executor.ts (Pi + isolated_codex_home Codex RealStockExecutorAdapter)",
			"src/routing-advisor.ts (computeCacheSwitchEconomics)",
		],
		handoffFlow: {
			turn1: {
				actorHarness: "pi",
				provider: "commandcode",
				model: "deepseek/deepseek-v4.1-flash",
				isolation: "stock_with_residuals",
				goal: "Implement bounded structural fix in Turn 1 via cockpit; capture native Pi UUID session.",
			},
			turn2: {
				actorHarness: "codex",
				provider: "openai-codex",
				model: "gpt-6.3-astra",
				effort: "medium",
				serviceTier: "fast",
				isolation: "isolated_codex_home",
				handoffContract: "Generate mandatory 7-category CrossExecutorHandoffArtifact filtered by effectiveDataClass; enforce fresh Codex UUIDv7 session, NEVER share credentials across harnesses, and record computeCacheSwitchEconomics.",
			},
		},
		safetyAndPrivacyGates: [
			"Both executors must satisfy target dataClass privacy gates BEFORE switching.",
			"Refuse automatic handoff when D1/D2 private policy lacks verified target retention/training attestation.",
			"Preserve sandbox workspace-write + approval never on Codex isolated_codex_home (zero --dangerously-bypass-approvals-and-sandbox).",
			"Verify 0 cockpit inferences via network-audit preload + UI transcript scan across executor transition.",
		],
		proposedBudgetCeiling: {
			maxWorkerProcesses: 2,
			maxCockpitInferences: 0,
			pi5hPpMax: 2,
			piWeeklyPpMax: 1,
			codex5hPpMax: 5,
			codexWeeklyPpMax: 2,
			additionalMonetarySpendUsd: 0,
		},
	};
}
