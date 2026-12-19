import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExperienceRecord } from "../src/routing-advisor.js";
import { extractUsage } from "../src/usage.js";
import {
	buildP043A2PiLiveCorrectionRecord,
	readHistoricalEvidenceCorrections,
	appendHistoricalEvidenceCorrection,
	verifyHistoricalEvidenceCorrectionIntegrity,
} from "../src/poda/prediction-circuit.js";
import {
	computeCacheReuseMetrics,
	computeSessionIncrementalTelemetry,
	resolveReasoningAccountingMode,
} from "../src/poda/real-executor.js";
import {
	resolveStructuralImpact,
	verifyStructuralImpactInvariants,
	type StructuralImpactResult,
} from "../src/poda/structural-resolver.js";
import {
	buildSupervisedExperienceCorpus,
	extractSeparatedUpwardLearningReport,
} from "../src/poda/supervised-learning.js";
import { createFrozenP043AD0StructuralCorpus, verifyP043AFrozenCorpusOutput } from "../src/poda/p04-3-a-pilot.js";
import {
	P043A3_VARIANT_REGISTRY,
	materializeP043A3VariantWorkspace,
	prepareP043A3RevisedPiPilot,
	verifyP043A3VariantOutput,
} from "../src/poda/p04-3-a-3-revised-pilot.js";

function safeRm(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		// ignore Windows temp handle lock
	}
}

function writeTsProject(ws: string, files: Record<string, string>): void {
	mkdirSync(ws, { recursive: true });
	writeFileSync(join(ws, "package.json"), JSON.stringify({ name: "ast-test", type: "module", private: true }), "utf8");
	writeFileSync(
		join(ws, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
		}),
		"utf8",
	);
	for (const [rel, content] of Object.entries(files)) {
		const full = join(ws, rel);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
	}
}

test("P04.3-A.3 #1: AST resolves chains of depths 1, 2, 3, 5, and 6+ over ESM .js imports and excludes unrelated sibling callers and import type", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a3-depths-"));
	try {
		writeTsProject(dir, {
			"src/d0.ts": [
				"export interface MetaInfo { tag: string; }",
				"export function coreTarget(x: number): number { return x * 2; }",
				"export function intraViaTarget(x: number): number { return coreTarget(x + 1); }",
			].join("\n"),
			"src/d1-caller.ts": [
				'import { coreTarget } from "./d0.js";',
				"export function hop1(x: number): number { return coreTarget(x); }",
				"export function unrelatedExport(s: string): string { return s.trim(); }",
			].join("\n"),
			"src/unrelated-consumer.ts": [
				'import { unrelatedExport } from "./d1-caller.js";',
				"export function useUnrelated(): string { return unrelatedExport(' ok '); }",
			].join("\n"),
			"src/type-only.ts": [
				'import type { MetaInfo } from "./d0.js";',
				"export function showMeta(m: MetaInfo): string { return m.tag; }",
			].join("\n"),
			"src/d2-caller.ts": 'import { hop1 } from "./d1-caller.js";\nexport function hop2(x: number): number { return hop1(x); }\n',
			"src/d3-caller.ts": 'import { hop2 } from "./d2-caller.js";\nexport function hop3(x: number): number { return hop2(x); }\n',
			"src/d4-caller.ts": 'import { hop3 } from "./d3-caller.js";\nexport function hop4(x: number): number { return hop3(x); }\n',
			"src/d5-caller.ts": 'import { hop4 } from "./d4-caller.js";\nexport function hop5(x: number): number { return hop4(x); }\n',
			"src/d6-caller.ts": 'import { hop5 } from "./d5-caller.js";\nexport function hop6(x: number): number { return hop5(x); }\n',
			"src/ext-intra-caller.ts": 'import { intraViaTarget } from "./d0.js";\nexport function callViaIntra(x: number): number { return intraViaTarget(x); }\n',
		});

		// Full closure (no depth truncation) reaches hop 6 cleanly + intra-file indirect caller
		const full = resolveStructuralImpact({ workspacePath: dir, targetSymbol: "coreTarget", mode: "ast_only" });
		assert.equal(full.ok, true);
		assert.deepEqual(full.definitionFiles, ["src/d0.ts"]);
		assert.deepEqual(full.intraFileCallers, [{ file: "src/d0.ts", callers: ["intraViaTarget"] }]);
		assert.deepEqual(full.directExternalCallerFiles, ["src/d1-caller.ts"]);
		assert.deepEqual(full.transitiveCallerFiles, [
			"src/d2-caller.ts",
			"src/d3-caller.ts",
			"src/d4-caller.ts",
			"src/d5-caller.ts",
			"src/d6-caller.ts",
			"src/ext-intra-caller.ts",
		]);
		assert.equal(full.transitiveCallerFiles.includes("src/unrelated-consumer.ts"), false);
		assert.equal(full.transitiveCallerFiles.includes("src/type-only.ts"), false);
		assert.equal(full.ambiguities.analysisComplete, true);
		assert.equal(full.ambiguities.truncatedByDepth, false);
		assert.equal(full.provenance.maxHopReached, 6);

		// Explicit depth bounds (1, 2, 3, 5) truncate cleanly and NEVER claim analysisComplete=true
		for (const depth of [1, 2, 3, 5] as const) {
			const limited = resolveStructuralImpact({ workspacePath: dir, targetSymbol: "coreTarget", depth, mode: "ast_only" });
			assert.equal(limited.ambiguities.truncatedByDepth, true);
			assert.equal(limited.ambiguities.analysisComplete, false);
			assert.equal(limited.provenance.requestedDepth, depth);
			assert.ok(limited.ambiguities.warnings.some((w) => /truncated at explicit depth/i.test(w)));
			assert.equal(limited.transitiveCallerFiles.includes("src/d6-caller.ts"), false);
		}
		// Depth 6 reaches closure cleanly
		const exactClosure = resolveStructuralImpact({ workspacePath: dir, targetSymbol: "coreTarget", depth: 6, mode: "ast_only" });
		assert.equal(exactClosure.ambiguities.truncatedByDepth, false);
		assert.equal(exactClosure.ambiguities.analysisComplete, true);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.3 #2: AST handles cycles, self recursion, diamond DAGs, aliases, chained barrels, and local shadowing", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a3-graph-"));
	try {
		writeTsProject(dir, {
			"src/core.ts": [
				"export function calcTax(n: number): number {",
				"  if (n < 0) return calcTax(-n);",
				"  return n * 0.2;",
				"}",
			].join("\n"),
			"src/barrel-a.ts": 'export { calcTax as computeAlias } from "./core.js";\n',
			"src/barrel-b.ts": 'export { computeAlias as finalTaxFn } from "./barrel-a.js";\n',
			"src/diamond-left.ts": [
				'import { finalTaxFn } from "./barrel-b.js";',
				"export function leftPath(x: number): number { const ref = finalTaxFn; return ref(x); }",
			].join("\n"),
			"src/diamond-right.ts": [
				'import { calcTax } from "./core.js";',
				"export function rightPath(x: number): number { return calcTax(x) + 1; }",
			].join("\n"),
			"src/diamond-join.ts": [
				'import { leftPath } from "./diamond-left.js";',
				'import { rightPath } from "./diamond-right.js";',
				"export function joinPaths(x: number): number { return leftPath(x) + rightPath(x); }",
			].join("\n"),
			"src/cycle-1.ts": [
				'import { joinPaths } from "./diamond-join.js";',
				'import { cyc2 } from "./cycle-2.js";',
				"export function cyc1(n: number): number { return n <= 0 ? joinPaths(1) : cyc2(n - 1); }",
			].join("\n"),
			"src/cycle-2.ts": [
				'import { cyc1 } from "./cycle-1.js";',
				"export function cyc2(n: number): number { return n <= 0 ? 0 : cyc1(n - 1); }",
			].join("\n"),
			"src/shadow.ts": "function calcTax(v: number): number { return v; }\nexport const s = calcTax(5);\n",
		});

		const res = resolveStructuralImpact({ workspacePath: dir, targetSymbol: "calcTax", mode: "ast_only" });
		assert.deepEqual(res.definitionFiles, ["src/core.ts"]);
		assert.deepEqual(res.directExternalCallerFiles, ["src/diamond-left.ts", "src/diamond-right.ts"]);
		assert.deepEqual(res.directReexporterFiles, ["src/barrel-a.ts"]);
		assert.deepEqual(res.transitiveBarrelFiles, ["src/barrel-b.ts"]);
		assert.deepEqual(res.transitiveCallerFiles, ["src/cycle-1.ts", "src/cycle-2.ts", "src/diamond-join.ts"]);
		assert.equal(res.ambiguities.shadowedSameNameCallsIgnored, 1);
		assert.equal(res.ambiguities.analysisComplete, true);
		assert.equal(verifyStructuralImpactInvariants(res).valid, true);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.3 #3: AST enforces analysisComplete=false on dynamic dispatch, polymorphic calls, unresolved imports, parse errors, and incomplete CodeGraph", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a3-uncertain-"));
	try {
		// A. Polymorphic interface dispatch + dynamic element call
		const polyWs = join(dir, "poly");
		writeTsProject(polyWs, {
			"src/rate.ts": "export interface TaxStrategy { run(x: number): number; }\nexport function baseRate(x: number): number { return x * 0.1; }\n",
			"src/dispatch.ts": [
				'import type { TaxStrategy } from "./rate.js";',
				"export function execStrategy(s: TaxStrategy, x: number): number { return s.run(x); }",
				'export function execComputed(map: Record<string, (n: number) => number>, key: string): number { return map[key](5); }',
			].join("\n"),
		});
		const polyRes = resolveStructuralImpact({ workspacePath: polyWs, targetSymbol: "baseRate", mode: "ast_only" });
		assert.equal(polyRes.ambiguities.analysisComplete, false);
		assert.equal((polyRes.ambiguities.dynamicDispatchRefs ?? 0) >= 2, true);
		assert.equal(polyRes.provenance.selfVerificationRecommendedAction, "escalate_expose_or_specialize");

		// B. Parse error + missing relative import
		const brokenWs = join(dir, "broken");
		writeTsProject(brokenWs, {
			"src/ok.ts": "export function myOp(x: number): number { return x; }\n",
			"src/missing-imp.ts": 'import { foo } from "./nonexistent.js";\nexport const v = foo();\n',
			"src/syntax-err.ts": "export function bad( { return 1; }\n",
		});
		const brokenRes = resolveStructuralImpact({ workspacePath: brokenWs, targetSymbol: "myOp", mode: "ast_only" });
		assert.equal(brokenRes.ambiguities.analysisComplete, false);
		assert.equal((brokenRes.ambiguities.unresolvedImportsCount ?? 0) >= 1, true);
		assert.equal((brokenRes.ambiguities.syntaxErrorsCount ?? 0) >= 1, true);

		// C. CodeGraph stale index in codegraph_only stays incomplete + invariant checker rejects forged complete result
		const staleWs = join(dir, "stale");
		writeTsProject(staleWs, { "src/a.ts": "export function targetOp() { return 1; }\n" });
		mkdirSync(join(staleWs, ".codegraph"), { recursive: true });
		writeFileSync(join(staleWs, ".codegraph", "codegraph.db"), "stub", "utf8");
		const staleCg = resolveStructuralImpact({
			workspacePath: staleWs,
			targetSymbol: "targetOp",
			mode: "codegraph_only",
			runCodeGraphCli: (args) => {
				if (args[0] === "--version") return "1.6.7";
				if (args[0] === "status") {
					return JSON.stringify({
						initialized: true,
						pendingChanges: { added: 1, modified: 0, removed: 0 },
						index: { state: "incomplete", filesNeedingReindex: 1, filesWithParseErrors: 0 },
					});
				}
				return JSON.stringify({ definitions: [{ definition: { filePath: "src/a.ts" }, callers: [] }], affected: [] });
			},
		});
		assert.equal(staleCg.ambiguities.analysisComplete, false);

		// D. Invariant verifier detects disjointness & completeness tampering at $0.00
		const forged: StructuralImpactResult = {
			...polyRes,
			directExternalCallerFiles: ["src/rate.ts"],
			ambiguities: { ...polyRes.ambiguities, analysisComplete: true },
		};
		const inv = verifyStructuralImpactInvariants(forged);
		assert.equal(inv.valid, false);
		assert.ok(inv.violations.some((v) => /Disjointness violation/i.test(v)));
		assert.ok(inv.violations.some((v) => /Completeness violation/i.test(v)));
		assert.equal(inv.recommendedAction, "escalate_expose_or_specialize");

		// E. Selective cross-verify recommends trying peer engine ONLY when single-engine auto was incomplete & fresh .codegraph exists
		const selectiveCandidate: Omit<StructuralImpactResult, "compactContextArtifact" | "costs"> = {
			schemaVersion: 1,
			ok: true,
			targetSymbol: "x",
			definitions: [{ file: "src/x.ts", line: 1, kind: "declaration" }],
			definitionFiles: ["src/x.ts"],
			intraFileCallers: [],
			directExternalCallerFiles: [],
			directReexporterFiles: [],
			transitiveCallerFiles: [],
			transitiveBarrelFiles: [],
			transitiveAffectedFiles: [],
			testFilesUsingSymbol: [],
			ambiguities: {
				multipleDefinitions: false,
				shadowedSameNameCallsIgnored: 0,
				unresolvedDynamicStringRefs: 1,
				wildcardOrDynamicExports: [],
				warnings: ["dynamic dispatch"],
				analysisComplete: false,
				certaintyNote: "static only",
			},
			provenance: {
				modeRequested: "auto",
				enginesRun: ["typescript_ast_typechecker"],
				primaryEngine: "typescript_ast_typechecker",
				codegraphVersion: null,
				codegraphIndexPresent: true,
				codegraphIndexFresh: true,
				typescriptVersion: "5.0.0",
				depth: 1,
				analyzedFilesCount: 1,
				analyzedFilesDigestSha256: "abc",
				blockedOutOfBoundsPaths: [],
			},
		};
		assert.equal(verifyStructuralImpactInvariants(selectiveCandidate).recommendedAction, "selective_cross_verify");
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.3 #4: Pi telemetry contract is distinct from OpenCode and never misinfers inclusive_in_output from Pi client totalTokens", () => {
	// Pi client parseChunkUsage hardcodes totalTokens = input + output + cacheRead + cacheWrite.
	const piLine = JSON.stringify({
		type: "turn_end",
		message: {
			role: "assistant",
			usage: {
				input: 3604,
				output: 1649,
				cacheRead: 19456,
				cacheWrite: 0,
				reasoning: 509,
				totalTokens: 24709,
			},
		},
	});
	const extracted = extractUsage(piLine, "pi");
	assert.equal(extracted.tokens.inputTokens, 3604);
	assert.equal(extracted.tokens.outputTokens, 1649);
	assert.equal(extracted.tokens.reasoningTokens, 509);
	assert.equal(extracted.reasoningAccountingMode, "unknown");

	const resolvedMode = resolveReasoningAccountingMode({
		tokens: extracted.tokens,
		harness: "pi",
		streamReasoningMode: extracted.reasoningAccountingMode,
	});
	assert.equal(resolvedMode, "unknown");

	const cacheMetrics = computeCacheReuseMetrics(extracted.tokens, "pi");
	assert.equal(cacheMetrics.denominatorKind, "pi_additive");

	const inc = computeSessionIncrementalTelemetry({
		harness: "pi",
		nativeSessionId: "01a273b9-a497-747e-974f-04b7de461071",
		priorSnapshot: null,
		observedTokens: extracted.tokens,
		observedModelCalls: null,
		isResumed: false,
	});
	assert.equal(inc.provenance, "pi_per_turn_native");
	assert.equal(inc.updatedSnapshot.provenance, "pi_turn_end");
	assert.equal(inc.incrementalGrossTokens, 24709);
	assert.equal(inc.incrementalNewTokens, 5253);

	// Disjoint reasoning (> output) STILL proves additive_disjoint cleanly even on Pi
	const disjoint = extractUsage(
		JSON.stringify({
			type: "turn_end",
			message: { role: "assistant", usage: { input: 100, output: 50, reasoning: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 150 } },
		}),
		"pi",
	);
	assert.equal(disjoint.reasoningAccountingMode, "additive_disjoint");
});

test("P04.3-A.3 #5: Historical P04.3-A/A.2 stays untouched, append-only correction verifies, and upward learning separates axes", () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a3-learn-"));
	try {
		// 1. Historical P043A baseline corpus & FAIL verifier remain preserved
		const oldWs = join(dir, "old-p043a");
		createFrozenP043AD0StructuralCorpus(oldWs);
		const oldFail = verifyP043AFrozenCorpusOutput(oldWs);
		assert.equal(oldFail.verifiedPass, false);

		// 2. Append-only correction preserves FAIL untouched & verifies SHA-256
		const corr = buildP043A2PiLiveCorrectionRecord(() => "2026-12-14T09:00:00.000Z");
		assert.equal(corr.doesNotFlipFailToPass, true);
		assert.equal(corr.preservedOriginalVerdict.verifiedPass, false);
		assert.equal(verifyHistoricalEvidenceCorrectionIntegrity(corr), true);
		const corrFile = join(dir, "hcorr.jsonl");
		appendHistoricalEvidenceCorrection(corrFile, corr);
		assert.equal(readHistoricalEvidenceCorrections(corrFile).records.length, 1);

		const syntheticP1P2: ExperienceRecord[] = [
			{
				experienceId: "exp-d8b64533-b219-4264-b8fb-8a1a8a9779d9",
				recordedAt: "2026-12-14T08:44:35.420Z",
				sourceKind: "observed_production",
				task: { taskId: "P043A2-PI-LIVE-01-P1-turn-1", taskClass: "multi_module", dataClass: "D0", divisible: false, requiresWrite: true },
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
					capsuleIsolation: "stock_with_residuals",
					configHash: "c1",
					policyVersion: "p04.3-a.2",
				},
				capabilities: {
					enabledMcps: [],
					usedMcps: [],
					unverifiableMcps: [],
					enabledSkills: [],
					usedSkills: [],
					unverifiableSkills: [],
					enabledInstructions: [],
					usedInstructions: [],
					unverifiableInstructions: [],
					optionalAuditorsEnabled: [],
					optionalAuditorsUsed: [],
					unverifiableAuditors: [],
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
					quotaAttribution: "observed_account_delta_concurrent_possible",
					latencyMs: 22354,
					timeToFirstObservableEventMs: 443,
					tokens: { inputTokens: 3604, outputTokens: 1649, reasoningTokens: 509, cacheReadTokens: 19456, cacheWriteTokens: 0, grossTokens: 24709, newTokens: 5253, cacheReuseRatio: 0.8437, semantics: "pi_additive" },
					overhead: { startupMs: 1, startupUsdEq: null, sessionSwitchUsdEq: null, cacheLossUsdEq: null, toolSurfaceUsdEq: null, classificationUsdEq: 0, auditAndReviewUsdEq: null, expectedReworkUsdEq: null, coordinationIncludedInParentTelemetry: true },
				},
				outcome: { verifiedPass: false, visiblePass: false, hiddenPass: null, defectsCount: 2, reworkAttempts: 0, delegationsCompleted: 0, blockedAttempts: 0, failureClass: null, verificationExecuted: true, processTermination: "completed", missionCompleted: false, interruptionCause: null, functionalQualityStatus: "verified_fail" },
				evidence: { runId: "P043A2-PI-LIVE-01-P1-turn-1", experimentRunId: null, commitRef: null, verifierRef: "p043a-det-verifier", diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
				schemaVersion: 1,
			},
			{
				experienceId: "exp-c1b1af09-7495-4c0a-b670-218db71ea88f",
				recordedAt: "2026-12-14T08:44:58.061Z",
				sourceKind: "observed_production",
				task: { taskId: "P043A2-PI-LIVE-01-P2-turn-1", taskClass: "multi_module", dataClass: "D0", divisible: false, requiresWrite: true },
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
					capsuleIsolation: "stock_with_residuals",
					configHash: "c2",
					policyVersion: "p04.3-a.2",
				},
				capabilities: {
					enabledMcps: [],
					usedMcps: [],
					unverifiableMcps: [],
					enabledSkills: [],
					usedSkills: [],
					unverifiableSkills: [],
					enabledInstructions: [],
					usedInstructions: [],
					unverifiableInstructions: [],
					optionalAuditorsEnabled: [],
					optionalAuditorsUsed: [],
					unverifiableAuditors: [],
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
					quotaAttribution: "observed_account_delta_concurrent_possible",
					latencyMs: 15913,
					timeToFirstObservableEventMs: 434,
					tokens: { inputTokens: 3128, outputTokens: 1287, reasoningTokens: 361, cacheReadTokens: 10752, cacheWriteTokens: 0, grossTokens: 15167, newTokens: 4415, cacheReuseRatio: 0.7746, semantics: "pi_additive" },
					overhead: { startupMs: 0, startupUsdEq: null, sessionSwitchUsdEq: null, cacheLossUsdEq: null, toolSurfaceUsdEq: null, classificationUsdEq: 0, auditAndReviewUsdEq: null, expectedReworkUsdEq: null, coordinationIncludedInParentTelemetry: true },
				},
				outcome: { verifiedPass: false, visiblePass: false, hiddenPass: null, defectsCount: 1, reworkAttempts: 0, delegationsCompleted: 0, blockedAttempts: 0, failureClass: null, verificationExecuted: true, processTermination: "completed", missionCompleted: false, interruptionCause: null, functionalQualityStatus: "verified_fail" },
				evidence: { runId: "P043A2-PI-LIVE-01-P2-turn-1", experimentRunId: null, commitRef: null, verifierRef: "p043a-det-verifier", diffLinesAdded: null, diffLinesRemoved: null, evidenceRefs: [], limitations: [] },
				schemaVersion: 1,
			},
		];

		const corpus = buildSupervisedExperienceCorpus({
			includeHistoricalT01ToT02b: false,
			experiences: syntheticP1P2,
			historicalCorrections: [corr],
		});
		const p1Entry = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-d8b64533-b219-4264-b8fb-8a1a8a9779d9")!;
		const p2Entry = corpus.normalizedEntries.find((e) => e.record.experienceId === "exp-c1b1af09-7495-4c0a-b670-218db71ea88f")!;
		assert.equal(p2Entry.failureAttribution, "tool_or_resolver");
		assert.equal(p1Entry.failureAttribution, "verifier_or_spec");

		const separated = extractSeparatedUpwardLearningReport({
			experiences: syntheticP1P2,
			historicalCorrections: [corr],
		});
		assert.equal(separated.causalEconomicSuperiorityClaimAllowed, false);
		assert.equal(separated.preservesHistoricalFailuresUntouched, true);
		assert.equal(separated.entries[0].modelFormatErrors.length, 1);
		assert.equal(separated.entries[0].podaResolverFailures.length, 0);
		assert.equal(separated.entries[1].podaResolverFailures.length, 1);
		assert.equal(separated.entries[1].labSpecAmbiguities.length, 1);
		assert.equal(separated.entries[1].harnessBypassSuccesses.length, 1);
		assert.equal(separated.entries[1].predictorHonestAbstentions.length, 1);
		assert.equal(separated.entries[1].telemetryContractAudits.length, 1);
	} finally {
		safeRm(dir);
	}
});

test("P04.3-A.3 #6: Revised corpus and unseen variants pass AST + verifier checks and preparePiV2 stays strictly $0.00 / zero calls offline", async () => {
	const dir = mkdtempSync(join(tmpdir(), "p043a3-v2pilot-"));
	try {
		for (const vid of ["v2-base-tax", "v2-shipping-depth5", "v2-ledger-cycle"] as const) {
			const ws = join(dir, vid);
			materializeP043A3VariantWorkspace(ws, vid);
			assert.equal(verifyP043A3VariantOutput(ws, vid).verifiedPass, false, `${vid} baseline must fail before fix`);
			const spec = P043A3_VARIANT_REGISTRY[vid];
			const r = resolveStructuralImpact({
				workspacePath: ws,
				targetSymbol: spec.targetSymbol,
				targetFileHint: spec.targetFile,
				mode: "ast_only",
			});
			assert.equal(r.ambiguities.analysisComplete, true, `${vid} AST closure must be complete`);
			assert.deepEqual(r.definitionFiles, [spec.expectedImpactReport.targetFile]);
			assert.deepEqual(r.directExternalCallerFiles, spec.expectedImpactReport.directExternalCallerFiles);
			assert.deepEqual(r.directReexporterFiles, spec.expectedImpactReport.directReexporterFiles);
			assert.deepEqual(r.transitiveCallerFiles, spec.expectedImpactReport.transitiveCallerFiles);
			assert.deepEqual(r.transitiveBarrelFiles, spec.expectedImpactReport.transitiveBarrelFiles);
		}

		let liveCalls = 0;
		const prepDir = join(dir, "prep-out");
		const mockHome = join(dir, "mock-home");
		mkdirSync(join(mockHome, ".commandcode"), { recursive: true });
		writeFileSync(join(mockHome, ".commandcode", "auth.json"), JSON.stringify({ apiKey: "test-placeholder-key" }), "utf8");
		const prep = await prepareP043A3RevisedPiPilot({
			runId: "P043A3-OFFLINE-TEST",
			commitRef: "offline-head",
			outputDir: prepDir,
			variantId: "v2-shipping-depth5",
			preflightDeps: {
				homeDir: mockHome,
				iduHome: join(dir, "idu-home"),
				getPiVersion: () => "1.10.0",
				probeHttpStatus: async (url, _b, m) => {
					if (url.includes("/provider/v1/models")) {
						return { status: 200, json: { data: [{ id: "deepseek/deepseek-v4.1-flash" }] }, rttMs: 12 };
					}
					if (url.includes("/v1/billing/subscriptions")) {
						return { status: 200, json: { data: { planId: "individual-goat", status: "active" } } };
					}
					if (url.includes("/chat/completions") && m === "POST") {
						return { status: 400 };
					}
					if (url.includes("/v1/billing/credits")) {
						return {
							status: 200,
							json: {
								credits: { purchasedCredits: 0, monthlyCredits: 36.3, freeCredits: 0, creditThreshold: 0, belowThreshold: false },
								windowLimits: { limited: true, fiveHour: { used: 0, cap: 14 }, weekly: { used: 1, cap: 35 } },
							},
						};
					}
					return { status: 404 };
				},
				probeIsolatedPiListModels: () => ({
					status: 0,
					stdout: "provider model context max-out\ncommandcode  deepseek/deepseek-v4.1-flash  128K  32K  no  no\n",
					durationMs: 120,
				}),
			},
			executorFactory: () => ({
				adapterId: "never-called",
				harness: "pi",
				cliVersion: "1.10.0",
				dryRunSafe: true,
				canApproveSecurity: false,
				execute: async () => {
					liveCalls += 1;
					throw new Error("Must not execute during dry prep");
				},
			}),
		});
		assert.equal(liveCalls, 0);
		assert.equal(prep.preflight.eligible, true);
		assert.equal(prep.billingVerificationOk, true);
		assert.equal(prep.processesStarted, 0);
		assert.equal(prep.additionalMonetarySpendUsd, 0);
		assert.equal(prep.dryRunOnly, true);
		assert.equal(prep.offlineVariantSelfChecks.length, 3);
		assert.equal(prep.offlineVariantSelfChecks.every((c) => c.matchesExpectedReportSets && c.invariantCheck.valid), true);
		assert.equal(existsSync(join(prepDir, "SUMMARY.json")), true);

		// Missing authorization token fails closed
		await assert.rejects(
			() =>
				prepareP043A3RevisedPiPilot({
					runId: "P043A3-REJECT",
					commitRef: "head",
					outputDir: join(dir, "rej"),
					executeLive: true,
				}),
			/Refusing P04\.3-A\.3 live execution/i,
		);
	} finally {
		safeRm(dir);
	}
});
